"""Record and reconcile one live UI change. This command never operates the browser."""

import argparse
import json
import os
import re
import sqlite3
import sys
from contextlib import closing
from datetime import datetime, timezone

import live_inventory
import session as live_session
import managed_book


FIELDS = live_session.ACTION_FIELDS
PREMIUM_TASK_SWITCH = "premium-task-switch"
PREMIUM_TASK_PERCENT = "premium-task-percent"
PREMIUM_TASK_FIELDS = (PREMIUM_TASK_SWITCH, PREMIUM_TASK_PERCENT)
PROJECT_OFF_ONLY = "project-switch:off"
OPEN_STATES = "('prepared', 'dispatched', 'uncertain')"
FINAL_STATES = ("verified", "skipped")


def connect():
    db = live_session.open_db()
    try:
        db.executescript(f"""
            CREATE TABLE IF NOT EXISTS stop_requests (
                sessionId TEXT NOT NULL REFERENCES sessions(id), requestKey TEXT NOT NULL,
                PRIMARY KEY(sessionId, requestKey)
            );
            CREATE TABLE IF NOT EXISTS actions (
                sessionId TEXT NOT NULL REFERENCES sessions(id), actionKey TEXT NOT NULL,
                accountId TEXT NOT NULL, projectId TEXT NOT NULL, materialId TEXT NOT NULL,
                field TEXT NOT NULL, fieldLabel TEXT NOT NULL,
                oldValue TEXT NOT NULL, newValue TEXT NOT NULL, reason TEXT NOT NULL,
                status TEXT NOT NULL, observed TEXT, note TEXT,
                createdAt TEXT NOT NULL, dispatchedAt TEXT, updatedAt TEXT NOT NULL, roundId TEXT, evidenceScope TEXT,
                browserPermit TEXT,
                PRIMARY KEY(sessionId, actionKey)
            );
            CREATE TABLE IF NOT EXISTS browser_switch_acknowledgments (
                session_id TEXT NOT NULL, action_key TEXT NOT NULL,
                clicked INTEGER NOT NULL CHECK(clicked IN (0,1)),
                PRIMARY KEY(session_id, action_key),
                FOREIGN KEY(session_id, action_key) REFERENCES actions(sessionId, actionKey) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS actions_for_session ON actions(sessionId);
            CREATE INDEX IF NOT EXISTS last_project_write ON actions(accountId,projectId,updatedAt DESC)
                WHERE dispatchedAt IS NOT NULL;
            CREATE UNIQUE INDEX IF NOT EXISTS open_action_for_field
                ON actions(accountId, projectId, materialId, field) WHERE status IN {OPEN_STATES};
            CREATE INDEX IF NOT EXISTS open_receipts_by_session ON actions(sessionId) WHERE status IN {OPEN_STATES};
        """)
        managed_book.ensure(db)
        expected = ("roundId", "evidenceScope", "browserPermit")
        if set(expected) - {col["name"] for col in db.execute("PRAGMA table_info(actions)")}:
            with db:
                db.execute("BEGIN IMMEDIATE")
                present = {col["name"] for col in db.execute("PRAGMA table_info(actions)")}
                for column in expected:
                    if column not in present:
                        db.execute(f"ALTER TABLE actions ADD COLUMN {column} TEXT")
        # Historical duplicates stay auditable. New permits serialize on BEGIN IMMEDIATE.
        db.execute("""CREATE INDEX IF NOT EXISTS issued_scene_round_field
            ON actions(sessionId,roundId,accountId,projectId,materialId,field)
            WHERE roundId IS NOT NULL AND dispatchedAt IS NOT NULL""")
    except Exception:
        db.close()
        raise
    return db


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def scope(db, config, allow):
    key = config["sessionId"]
    if allow is not None:
        if allow and not config["active"]:
            raise ValueError("场次已结束，不能扩展自动投放范围")
        if allow and live_inventory.stopping(db, key) and set(allow) != {PROJECT_OFF_ONLY}:
            raise ValueError("收场中只能保留关闭项目的授权")
        if allow:
            live_inventory.mark_managed(db, key)
        db.execute("DELETE FROM action_scope WHERE sessionId=?", (key,))
        db.executemany("INSERT INTO action_scope VALUES(?,?)", ((key, field) for field in sorted(set(allow))))
        db.execute("""UPDATE actions SET status='skipped', observed=NULL, browserPermit=NULL,
                      note='本场已撤回该操作的权限', updatedAt=?
                      WHERE sessionId=? AND status='prepared' AND NOT EXISTS (
                          SELECT 1 FROM action_scope AS s WHERE s.sessionId=actions.sessionId AND
                          (s.field=actions.field OR
                           (actions.field='project-switch' AND s.field='project-switch:' || actions.newValue)))""",
                   (now(), key))
    return {"sessionId": key, "active": config["active"], "allowedFields": live_session.allowed_fields(db, config)}


def stop_delivery(db, config, key):
    if not config["active"]:
        raise ValueError("场次已结束，无法登记停投指令")
    key = live_session.identifier(key, "停投指令 ID")
    sid = config["sessionId"]
    if db.execute("SELECT 1 FROM stop_requests WHERE sessionId=? AND requestKey=?", (sid, key)).fetchone():
        return scope(db, config, None)
    fields = live_session.allowed_fields(db, config)
    previous_stop = live_inventory.stopping(db, sid) and db.execute(
        "SELECT 1 FROM stop_requests WHERE sessionId=? LIMIT 1", (sid,)).fetchone()
    if "project-switch" not in fields and not previous_stop:
        raise ValueError("整场停投需要当前项目开关授权；只读或已撤权场次不能自行取得停投权限")
    live_inventory.begin_stop(db, sid)
    db.execute("INSERT INTO stop_requests(sessionId, requestKey) VALUES(?,?)", (sid, key))
    return scope(db, config, [PROJECT_OFF_ONLY])


def require_scope(db, config, field, target):
    fields = live_session.allowed_fields(db, config)
    if field in fields or (field == "project-switch" and f"project-switch:{target}" in fields):
        return
    raise ValueError("该操作未获得本场所有所选户的自动投放授权")


def require_scene_evidence(db, config, account, project, field, target, round_id, evidence_scope, material_id=None,
                           *, expected=None):
    sid = config["sessionId"]
    live_inventory.require_project(db, sid, account, project, field, target)
    auth = managed_book.row_scope(db, sid)
    if managed_book.dashboard_controls(db,sid,auth) and (field != "project-switch" or live_inventory.stopping(db,sid)
            or auth and (auth["close_grant"] or (live_session.dashboard_revision(db,sid) or 0)<=auth["revoked_through"])):
        raise ValueError("整场动作须匹配独立的已确认授予和原键")
    if live_inventory.stopping(db, sid):
        if field != "project-switch" or target != "off" or PROJECT_OFF_ONLY not in live_session.allowed_fields(db, config):
            raise ValueError("收场期间只允许已授权的关闭项目操作")
        return None
    if field == "project-switch" and live_inventory.has_table(db, "dashboard_automatic_scopes"):
        scope_row = db.execute("SELECT project_ids FROM dashboard_automatic_scopes WHERE session_id=?", (sid,)).fetchone()
        if scope_row and project not in json.loads(scope_row[0]):
            raise ValueError("目标项目未在本场看板自动授权范围内")
    if not round_id:
        raise ValueError("常规场次动作需要 --round 指定本次决策依据的有效轮次")
    if field == "material-switch" and not material_id:
        raise ValueError("素材开关须绑定目标素材")
    evidence = live_session.require_decision_evidence(db, sid, account, project, round_id, basis=evidence_scope,
                                                     material_id=material_id if field == "material-switch" else None,
                                                     expected_switch=expected if field == "project-switch" else None)
    issued = db.execute("""SELECT actionKey FROM actions WHERE sessionId=? AND roundId=? AND accountId=?
        AND projectId=? AND materialId=? AND field=? AND dispatchedAt IS NOT NULL LIMIT 1""",
        (sid, round_id, account, project, material_id or "", field)).fetchone()
    if issued:
        raise ValueError(f"本轮该对象与字段已发放提交许可，请按原键 {issued[0]} 核实，下一有效轮次再决策")
    return evidence.get("switchEvidenceUntilMs")


def value_for(field, raw):
    if field in ("project-switch", "material-switch", PREMIUM_TASK_SWITCH):
        if raw in ("on", "off"):
            return raw
        raise ValueError("开关取值为 on 或 off")
    if field == PREMIUM_TASK_PERCENT:
        if not re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", raw):
            raise ValueError("定向溢价使用非负十进制百分数，5 表示 5%，请只传数值")
        whole, _, fraction = raw.partition(".")
        whole = whole.lstrip("0") or "0"
        fraction = fraction.rstrip("0")
        return f"{whole}.{fraction}" if fraction else whole
    if field == "budget" and raw == "unlimited":
        return raw
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]{1,2})?", raw):
        raise ValueError("金额以元计，最多两位小数。预算页面明确显示不限时可用 unlimited")
    whole, _, fraction = raw.partition(".")
    return (whole.lstrip("0") or "0") + "." + fraction.ljust(2, "0")


def subobject_id(args):
    task = getattr(args, "task", None)
    if args.field in PREMIUM_TASK_FIELDS:
        if args.material is not None:
            raise ValueError("定向溢价任务请用 --task 指定，不能同时指定 --material")
        return live_session.identifier(task, "完整定向溢价任务 ID（--task）", numeric=True)
    if task is not None:
        raise ValueError("--task 仅适用于定向溢价任务字段")
    material = args.material or ""
    if args.field == "material-switch":
        if material != "live" and not re.fullmatch(r"[0-9]+", material):
            raise ValueError("素材开关需要完整素材 ID，固定直播间画面用 live")
    elif material:
        raise ValueError("该字段属于广告，请核对是否误指了素材")
    return material


def require_observed_object(args, receipt):
    if not (args.account and args.project and args.field):
        raise ValueError("实页回读须提供完整对象：--account、--project、--field，素材开关另需 --material")
    identity = (args.account, args.project, args.field, subobject_id(args))
    recorded = (receipt["accountId"], receipt["projectId"], receipt["field"], receipt["materialId"] or "")
    if identity != recorded:
        raise ValueError("实页户号、项目、字段或素材与场次收据不符")


def receipt_from_row(row):
    receipt = dict(row)
    if receipt["field"] in PREMIUM_TASK_FIELDS:
        # 旧表的 materialId 与 field 共同定位项目内对象，任务对外按 taskId 返回。
        receipt["taskId"] = receipt["materialId"]
        receipt["materialId"] = ""
    if receipt["field"] == PREMIUM_TASK_PERCENT:
        receipt["valueUnit"] = "%"
    return receipt


def find(db, session_id, key):
    row = db.execute("SELECT * FROM actions WHERE sessionId=? AND actionKey=?", (session_id, key)).fetchone()
    return None if row is None else receipt_from_row(row)


def update(db, receipt, status, observed, note, *, browser_permit=None):
    stamp = now()
    db.execute("""UPDATE actions SET status=?, observed=?, note=?, updatedAt=?, dispatchedAt=?, browserPermit=?
                  WHERE sessionId=? AND actionKey=?""",
               (status, observed, note, stamp, stamp if status == "dispatched" else receipt["dispatchedAt"],
                browser_permit, receipt["sessionId"], receipt["actionKey"]))
    return find(db, receipt["sessionId"], receipt["actionKey"])


def prepare(db, args, config, *, scene=False):
    if args.account not in config["accountIds"] or not re.fullmatch(r"[0-9]+", args.account):
        raise ValueError("目标户号不在本场的户号列表内")
    if not re.fullmatch(r"[0-9]+", args.project):
        raise ValueError("项目 ID 须为完整数字字符串")
    child_id = subobject_id(args)
    label = (args.field_label or "").strip()
    if args.field in ("budget", "bid") and not label:
        raise ValueError("请用 --field-label 记录页面实际显示的预算周期或出价口径")
    if not args.reason.strip():
        raise ValueError("请记录本次操作依据")
    previous = value_for(args.field, args.old)
    target = value_for(args.field, args.new)
    identity = dict(accountId=args.account, projectId=args.project, field=args.field,
                    fieldLabel=label, oldValue=previous, newValue=target)
    identity["taskId" if args.field in PREMIUM_TASK_FIELDS else "materialId"] = child_id
    round_id = getattr(args, "round", None) if scene else None
    if scene and live_inventory.stopping(db, config["sessionId"]):
        round_id = None
    evidence_scope = getattr(args, "evidence_scope", "session") if round_id else None
    if scene:
        identity.update(roundId=round_id, evidenceScope=evidence_scope)
    existing = find(db, args.session, args.key)
    if existing:
        if any(existing.get(k) != v for k, v in identity.items()):
            raise ValueError("这个操作键已用于另一项变更，请核实原收据")
        return {"fresh": False, "receipt": existing}
    managed_book.fence_legacy(db, args.account)
    if scene:
        require_scene_evidence(db, config, args.account, args.project, args.field, target, round_id,
                               evidence_scope, child_id, expected=previous)
    pending = db.execute(f"""SELECT actions.*, sessions.active FROM actions JOIN sessions ON sessions.id=actions.sessionId
                            WHERE accountId=? AND projectId=? AND materialId=? AND field=? AND status IN {OPEN_STATES}""",
                         (args.account, args.project, child_id, args.field)).fetchone()
    if pending:
        if pending["status"] == "prepared" and not pending["active"]:
            update(db, pending, "skipped", None, "原场次已结束，这笔操作尚未提交")
        else:
            raise ValueError(f"该字段在场次 {pending['sessionId']} 还有待核实的操作，键为 {pending['actionKey']}")
    same = previous == target
    stamp = now()
    db.execute("""INSERT INTO actions
                  (sessionId, actionKey, accountId, projectId, materialId, field, fieldLabel, oldValue, newValue,
                   reason, status, observed, note, createdAt, updatedAt, roundId, evidenceScope)
                  VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
               (args.session, args.key, args.account, args.project, child_id, args.field, label, previous, target,
                args.reason.strip(), "skipped" if same else "prepared", previous if same else None,
                "实页已是目标值" if same else None, stamp, stamp, round_id, evidence_scope))
    return {"fresh": True, "receipt": find(db, args.session, args.key)}


def dispatch(db, receipt, observed, *, browser_permit=None):
    if managed_book.is_intent(db, receipt["sessionId"], receipt["actionKey"]):
        raise ValueError("批次/逐动作许可须在原看板通道消费")
    auth=managed_book.row_scope(db,receipt["sessionId"])
    if (receipt["field"]=="project-switch" and browser_permit is None and
            managed_book.dashboard_controls(db,receipt["sessionId"],auth)):
        raise ValueError("排期成员或尚未核实归属的旧看板场次必须使用一次性浏览器许可")
    if browser_permit is not None and (receipt["field"] != "project-switch" or not re.fullmatch(
            r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", browser_permit)):
        raise ValueError("浏览器提交标识须为 UUID，且仅适用于项目开关")
    if receipt["status"] != "prepared" or receipt["browserPermit"] is not None:
        return {"proceed": False, "receipt": receipt}
    if observed != receipt["oldValue"]:
        note = "实页已是目标值" if observed == receipt["newValue"] else "提交前实页旧值发生变化"
        return {"proceed": False, "receipt": update(db, receipt, "skipped", observed, note)}
    # The dashboard consumes the matching permit only after its browser is ready.
    # Until then the original key may be closed as skipped without a platform reread.
    status = "prepared" if browser_permit is not None else "dispatched"
    return {"proceed": True, "receipt": update(db, receipt, status, observed, None, browser_permit=browser_permit)}


def finish(db, receipt, args, observed, *, managed=False):
    if not managed and managed_book.is_intent(db, receipt["sessionId"], receipt["actionKey"]):
        raise ValueError("请按看板冻结的原意图和对象回读")
    status = args.status
    if receipt["status"] in FINAL_STATES:
        if status == receipt["status"] and observed == receipt["observed"]:
            return {"receipt": receipt}
        raise ValueError("已结案的收据不可改写")
    if status == "verified":
        if not receipt["dispatchedAt"] or observed != receipt["newValue"]:
            raise ValueError("只有提交后在实页回读到目标值才能核实成功")
    else:
        if not (args.note or "").strip():
            raise ValueError("请用 --note 记录跳过或待核实的原因")
        if status == "uncertain" and not receipt["dispatchedAt"]:
            raise ValueError("未提交的操作可以保留 prepared 或记为 skipped")
        if status == "skipped" and receipt["dispatchedAt"] and (observed is None or observed == receipt["newValue"]):
            raise ValueError("已提交的操作仅可根据实页回读结案。未知值请记 uncertain，目标值请记 verified")
    return {"receipt": update(db, receipt, status, observed, args.note)}


def list_receipts(db, args):
    if not 1 <= args.limit <= 500:
        raise ValueError("每页记录数范围为 1 至 500")
    clauses = ["sessionId = ?"]
    params = [args.session]
    if args.open:
        clauses.append(f"status IN {OPEN_STATES}")
    if args.before is not None:
        clauses.append("rowid < ?")
        params.append(args.before)
    sql = "SELECT rowid AS receiptId, * FROM actions WHERE " + " AND ".join(clauses) + " ORDER BY rowid DESC LIMIT ?"
    rows = db.execute(sql, (*params, args.limit + 1)).fetchall()
    return {"receipts": [receipt_from_row(row) for row in rows[:args.limit]],
            "nextBefore": rows[args.limit - 1]["receiptId"] if len(rows) > args.limit else None}


def run(args):
    with closing(connect()) as db, db:
        read_only = args.command == "list" or (args.command == "scope" and args.allow is None)
        db.execute("BEGIN" if read_only else "BEGIN IMMEDIATE")
        config = live_session.config(db, args.session)
        if args.command == "scope":
            owner = managed_book.row_scope(db,args.session)
            current=live_session.dashboard_revision(db,args.session)
            controls=managed_book.dashboard_controls(db,args.session,owner)
            if args.allow and (controls or owner and current is not None and current<=owner["revoked_through"]):
                raise ValueError("请在看板内修改本场授权")
            if controls and args.allow == [] and current is not None:
                managed_book.revoke(db, {"id":args.session,"revision":current})
            return scope(db, config, args.allow)
        if args.command == "stop-delivery":
            owner = managed_book.row_scope(db, args.session)
            if managed_book.dashboard_controls(db,args.session,owner):
                raise ValueError("整场成员的关停需要单独确认")
            return stop_delivery(db, config, args.key)
        if args.command in ("prepare", "dispatch") and not config["active"]:
            raise ValueError("场次已结束，不能准备或提交新的变更")
        if args.command == "list":
            return list_receipts(db, args)
        if not args.key.strip():
            raise ValueError("操作键不能为空")
        if args.command == "prepare":
            require_scope(db, config, args.field, args.new)
            return prepare(db, args, config, scene=True)
        receipt = find(db, args.session, args.key)
        if not receipt or receipt["accountId"] not in config["accountIds"]:
            raise ValueError("本场所选户没有匹配的操作收据")
        if receipt["field"] in PREMIUM_TASK_FIELDS:
            raise ValueError("定向溢价任务须通过单笔入口按完整任务 ID 操作和回读")
        if (args.command == "dispatch" or args.observed is not None or args.status == "verified"
                or any(value is not None for value in (args.account, args.project, args.field, args.material))):
            require_observed_object(args, receipt)
        observed = None if args.observed is None else value_for(receipt["field"], args.observed)
        if args.command == "dispatch":
            require_scope(db, config, receipt["field"], receipt["newValue"])
            deadline = None
            if receipt["status"] == "prepared" and receipt["browserPermit"] is None:
                deadline = require_scene_evidence(db, config, receipt["accountId"], receipt["projectId"],
                                                  receipt["field"], receipt["newValue"], receipt["roundId"],
                                                  receipt["evidenceScope"] or "session", receipt["materialId"],
                                                  expected=receipt["oldValue"])
            permit = getattr(args, "browser_permit", None)
            if deadline is not None and not permit:
                raise ValueError("该智擎项目观测仅适用于一次性浏览器提交")
            result = dispatch(db, receipt, observed, browser_permit=permit)
            if deadline is not None:
                result["expiresAt"] = deadline
            return result
        result = finish(db, receipt, args, observed)
        if config["active"] or not live_session.knowledge_bridge.queue_closed_update(db,args.session):
            return result
    # The late real-page receipt has committed before the read-only source adapter sees it.
    result["knowledge"] = live_session.knowledge_bridge.synchronize(live_session.database_path(),args.session)
    return result


def parser():
    cli = argparse.ArgumentParser(description="登记本场操作与实页回读结果")
    sub = cli.add_subparsers(dest="command", required=True)
    grant = sub.add_parser("scope")
    grant.add_argument("--allow", nargs="*", choices=FIELDS,
                       help="仅按用户明确的本场全户指令替换可自动操作的字段，无值即清除。省略参数只读")
    stop = sub.add_parser("stop-delivery", help="按明确的本场停投指令，仅授权关闭项目")
    stop.add_argument("--session", required=True)
    stop.add_argument("--key", default="stop-delivery", help="这次停投指令的稳定编号，重试沿用原键")
    plan = sub.add_parser("prepare")
    plan.add_argument("--account", required=True)
    plan.add_argument("--project", required=True)
    plan.add_argument("--evidence-scope", choices=("session", "project"), default="session",
                      help="session 使用对齐的整场数据；project 仅使用该项目自己的连续窗口")
    plan.add_argument("--round", help="常规决策所用的最新有效轮次 ID；已授权整场关停可省略")
    plan.add_argument("--material")
    plan.add_argument("--field", choices=FIELDS, required=True)
    plan.add_argument("--field-label")
    plan.add_argument("--old", required=True)
    plan.add_argument("--new", required=True)
    plan.add_argument("--reason", required=True)
    send = sub.add_parser("dispatch")
    send.add_argument("--observed", required=True)
    send.add_argument("--browser-permit", help="看板项目开关在最终提交前保留的单次 UUID")
    done = sub.add_parser("finish")
    done.add_argument("--status", choices=("verified", "skipped", "uncertain"), required=True)
    done.add_argument("--observed")
    done.add_argument("--note")
    for command in (send, done):
        command.add_argument("--account", help="本次实页读取的完整户号")
        command.add_argument("--project", help="本次实页读取的完整项目 ID")
        command.add_argument("--field", choices=FIELDS, help="本次实页读取的字段")
        command.add_argument("--material", help="素材开关的实页素材 ID，固定直播间画面用 live")
    history = sub.add_parser("list")
    history.add_argument("--open", action="store_true")
    history.add_argument("--limit", type=int, default=100)
    history.add_argument("--before", type=int)
    for command in (grant, plan, send, done, history):
        command.add_argument("--session", required=True)
        if command not in (history, grant):
            command.add_argument("--key", required=True)
    return cli


def run_cli(execute, argument_parser):
    os.umask(0o077)
    try:
        print(json.dumps(execute(argument_parser().parse_args()), ensure_ascii=False))
    except (ValueError, OSError, sqlite3.Error) as error:
        sys.exit(str(error))


if __name__ == "__main__":
    run_cli(run, parser)
