"""为用户点名的一笔智擎调控绑定对象、目标值和收据，只记账。"""

import argparse
import hashlib
import json
import subprocess
import sys
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace

# 和既有场次共用同一个待核实字段索引。支持代码从本仓库读取。
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "support" / "oceanengine-ad-monitor-egolite-02e" / "scripts"))
import action_log
import session as ledger


def parser():
    cli = argparse.ArgumentParser(description=__doc__)
    sub = cli.add_subparsers(dest="command", required=True)
    prepare = sub.add_parser("prepare", help="根据本次明确指令绑定一个对象、一个字段及其目标值")
    dispatch = sub.add_parser("dispatch", help="校验同一对象的实测旧值，发放一次提交机会")
    finish = sub.add_parser("finish", help="记录同一对象的刷新回读，或标记待核实")
    inspect = sub.add_parser("inspect", help="按请求键恢复原收据")
    for cmd in (prepare, dispatch, finish, inspect):
        cmd.add_argument("--key", required=True)
    for cmd in (prepare, dispatch, finish):
        cmd.add_argument("--dashboard-session", help="看板登记的来源场次 ID，同一单笔指令沿用该归属")
        cmd.add_argument("--dashboard-directory", help="核对升级前操作记录使用的本机看板数据根目录")
        cmd.add_argument("--account", required=True)
        cmd.add_argument("--project", required=True)
        cmd.add_argument("--material")
        cmd.add_argument("--task", help="定向溢价任务的完整 ID")
        cmd.add_argument("--field", required=True, choices=(*ledger.ACTION_FIELDS, *action_log.PREMIUM_TASK_FIELDS),
                         help="premium-task-percent 的原值、目标值和实测值均传百分数，5 表示百分之五")
    prepare.add_argument("--anchor", required=True, help="已核实的主播或账户名称，用于原账本的归属记录")
    prepare.add_argument("--field-label")
    prepare.add_argument("--old", required=True)
    prepare.add_argument("--new", required=True)
    prepare.add_argument("--reason", required=True)
    dispatch.add_argument("--observed", required=True)
    dispatch.add_argument("--browser-permit", help="看板项目开关在最终提交前保留的单次 UUID")
    finish.add_argument("--status", choices=("verified", "skipped", "uncertain"), required=True)
    finish.add_argument("--observed")
    finish.add_argument("--note")
    return cli


def require_dashboard_project(db, sid, account, project, field, anchor):
    if field != "project-switch" or not ledger.live_inventory.has_table(db, "dashboard_config"):
        raise ValueError("缺少看板场次的项目开关归属")
    row = db.execute("""SELECT s.active, s.anchor, s.accounts FROM dashboard_config c
        JOIN sessions s ON s.id=c.session_id JOIN delivery_projects p ON p.session_id=c.session_id
        WHERE c.session_id=? AND p.account_id=? AND p.project_id=?""", (sid, account, project)).fetchone()
    if not row or not row["active"] or json.loads(row["accounts"]) != [account] or row["anchor"] != anchor:
        raise ValueError("看板场次、主播、户号或项目与当前登记范围不符")


def link_dashboard_receipt(db, receipt, owner):
    # BEGIN IMMEDIATE covers the receipt, its origin and the existing global field lock.
    if "dashboardSessionId" not in receipt:
        db.execute("ALTER TABLE actions ADD COLUMN dashboardSessionId TEXT REFERENCES sessions(id)")
    db.execute("""CREATE INDEX IF NOT EXISTS actions_for_dashboard ON actions(dashboardSessionId)
                  WHERE dashboardSessionId IS NOT NULL""")
    db.execute("UPDATE actions SET dashboardSessionId=? WHERE sessionId=? AND actionKey=?",
               (owner, receipt["sessionId"], receipt["actionKey"]))
    receipt["dashboardSessionId"] = owner


def historical_origin(db, requested, args):
    if requested is None:
        return False
    existing = action_log.find(db, args.session, args.key)
    if not existing or existing.get("dashboardSessionId") is not None:
        return False
    directory = args.dashboard_directory or ledger.knowledge_bridge.dashboard_directory(ledger.database_path())
    if directory is None:
        return False
    script = Path(__file__).resolve().parents[3]/"scripts"/"dashboard-manual-history.mjs"
    try:
        result = subprocess.run(["node", str(script), str(ledger.database_path()), str(Path(directory).resolve()),
                                 requested, args.key], capture_output=True, text=True, timeout=8, check=True)
        return json.loads(result.stdout).get("matched") is True
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        raise ValueError("无法核验旧单笔收据在看板中的原场次") from exc


def run(args):
    args.key = ledger.identifier(args.key, "单笔指令键")
    args.session = "control-once-" + hashlib.sha256(args.key.encode("utf-8")).hexdigest()
    requested = getattr(args, "dashboard_session", None)
    if requested is not None:
        requested = ledger.identifier(requested, "看板场次 ID")
    with closing(action_log.connect()) as db, db:
        # Check historical queue evidence before taking the ledger write lock.
        recover_origin = historical_origin(db, requested, args)
        db.execute("BEGIN" if args.command == "inspect" else "BEGIN IMMEDIATE")
        prior = action_log.find(db, args.session, args.key)
        if args.command == "inspect":
            if prior is None:
                raise ValueError("找不到单笔指令键对应的收据")
            return {"receipt": prior}
        owner = prior.get("dashboardSessionId") if prior else None
        if prior and requested is not None and owner != requested:
            if owner is not None or not recover_origin:
                raise ValueError("原单笔收据没有绑定本看板场次")
            link_dashboard_receipt(db, prior, requested)
            owner = requested
        if args.command == "prepare":
            anchor = ledger.identifier(args.anchor, "已核实的主播或账户名称")
            if prior is None:
                if requested is not None:
                    require_dashboard_project(db, requested, args.account, args.project, args.field, anchor)
                # 专用记录仅作为旧账本的外键父行，不为账户或场次授予任何字段权限。
                if db.execute("SELECT 1 FROM sessions WHERE id=?", (args.session,)).fetchone():
                    raise ValueError("单笔指令编号已被其他场次占用")
                config = ledger.start(db, SimpleNamespace(session_id=args.session, anchor=anchor,
                    accounts=args.account, time_zone="UTC", first_order_yuan=None))
            else:
                config = ledger.config(db, args.session)
                if config["anchor"] != anchor:
                    raise ValueError("此指令已绑定另一主播或账户名称")
                if (prior["field"] == args.field and args.field in ("material-switch", *action_log.PREMIUM_TASK_FIELDS)
                        and prior["reason"] != args.reason.strip()):
                    raise ValueError("同一子对象的单笔键已绑定原操作依据，不能改写原停投原因")
            result = action_log.prepare(db, args, config)
            if result["fresh"] and requested is not None:
                owner = requested
                link_dashboard_receipt(db, result["receipt"], owner)
        else:
            if prior is None:
                raise ValueError("须先按用户的指定操作登记单笔收据")
            identity = (args.account, args.project, args.field, action_log.subobject_id(args))
            recorded = (prior["accountId"], prior["projectId"], prior["field"], prior.get("taskId", prior["materialId"]))
            if identity != recorded:
                raise ValueError("实页户号、项目、素材、定向溢价任务或字段与单笔收据不符")
            observed = None if args.observed is None else action_log.value_for(prior["field"], args.observed)
            if args.command == "dispatch":
                if prior["status"] == "prepared":
                    config = ledger.config(db, args.session)
                    if not config["active"]:
                        raise ValueError("此笔调控已撤回")
                    if owner:
                        require_dashboard_project(db, owner, args.account, args.project, args.field, config["anchor"])
                result = action_log.dispatch(db, prior, observed, browser_permit=getattr(args, "browser_permit", None))
            else:
                result = action_log.finish(db, prior, args, observed)
        if result["receipt"]["status"] in action_log.FINAL_STATES:
            db.execute("UPDATE sessions SET active=0 WHERE id=?", (args.session,))
        if not (owner and (args.command == "finish" or recover_origin)
                and ledger.knowledge_bridge.queue_closed_update(db, owner)):
            return result
    result["knowledge"] = ledger.knowledge_bridge.synchronize(ledger.database_path(), owner, args.dashboard_directory)
    return result


if __name__ == "__main__":
    action_log.run_cli(run, parser)
