"""将看板的场次配置作为单个事务同步到原有实盘收据账本。"""

import json
import sqlite3
import sys
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "support" /
                       "oceanengine-ad-monitor-egolite-02e" / "scripts"))
import action_log
import knowledge_bridge
import managed_book as book
import managed_grants as grants
import live_inventory
import session as ledger


def configure_switch_observations(db, cfg, prior):
    sid, revision = cfg["id"], cfg["revision"]
    if cfg.get("simpleSwitchObservations") is not True:
        return
    company, created = cfg["company"], ledger.count(cfg["createdAt"])
    if (not sid.startswith("simple-") or cfg["timeZone"] != "Asia/Shanghai" or cfg["mode"] != "auto"
            or cfg.get("planAiMember") or cfg.get("policyV1") or company not in ("orgalpha", "orgbravo")):
        raise ValueError("该观测口径仅适用于 1.01 的智擎项目启停授权")
    if prior:
        current = ledger.simple_switch_scope(db, sid, revision)
        if not current or tuple(current) != (company, created):
            raise ValueError("不能在既有场次内切换开关观测口径")
        return
    db.execute("INSERT INTO dashboard_simple_switch_scopes VALUES(?,?,?,?)", (sid, revision, company, created))


def configure(db, cfg):
    sid = cfg["id"]
    session = ledger.start(db, SimpleNamespace(session_id=sid, anchor=cfg["anchor"], accounts=cfg["accountId"],
                           time_zone=cfg["timeZone"], first_order_yuan=cfg.get("firstOrderCostYuan")))
    if not session["active"]:
        raise ValueError("实盘场次已结束")
    knowledge_bridge.remember_context(db, session, goal=cfg["goal"])
    prior = db.execute("SELECT revision FROM dashboard_config WHERE session_id=?", (sid,)).fetchone()
    if prior and prior[0] > cfg["revision"]:
        raise ValueError("场次配置已更新")
    configure_switch_observations(db, cfg, prior)
    if prior and prior[0] == cfg["revision"]:
        owner=book.row_scope(db,sid)
        if owner and owner["config_digest"] and not owner["close_grant"]:
            grants.check(owner["config_digest"]==book.policy_digest(cfg),"同一版本绑定了不同授权内容")
        if owner is None or owner["account_id"] is None:
            # Classify old configured sessions without importing any new action permissions.
            db.execute("""INSERT INTO dashboard_managed_scope(sid,revision,plan_member,account_id) VALUES(?,?,?,?)
                ON CONFLICT(sid) DO UPDATE SET revision=excluded.revision,
                    plan_member=excluded.plan_member,account_id=excluded.account_id""",
                       (sid,prior[0],int(cfg.get("planAiMember") is True),cfg["accountId"]))
        return
    aid = cfg["accountId"]
    inventory = live_inventory.view(db, session, aid)
    ranges, ceiling = book.configure(db, cfg, session, inventory)
    projects = [{"id": pid, **{field: {bound: grants.currency(fen) for bound, fen in limits.items()}
                              for field, limits in fields.items()}} for pid, fields in ranges.items()]
    live_inventory.register(db, session, aid, {"projects": projects, "expectedRevision": inventory["revision"],
        "evidence": inventory["evidence"] or "运营者在看板按完整户号、项目ID指定本场管理范围；执行器在实页复核归属。"})
    if ceiling is not None and (inventory["budgetEnvelopeFen"] or 0) > ceiling:
        # Release removed limits before lowering the session envelope.
        live_inventory.set_budget_envelope(db, session, grants.currency(ceiling))
    directions = []
    if cfg["mode"] == "auto":
        if cfg["allowEnable"]:
            directions.append("project-switch:on")
        if cfg["allowPause"]:
            directions.append("project-switch:off")
    action_log.scope(db, session, directions)
    automatic = cfg.get("automaticProjectIds", cfg["projectIds"]) if directions else []
    db.execute("""INSERT INTO dashboard_automatic_scopes VALUES(?,?) ON CONFLICT(session_id)
        DO UPDATE SET project_ids=excluded.project_ids""", (sid, json.dumps(automatic)))
    db.execute("INSERT OR REPLACE INTO dashboard_config VALUES(?,?)", (sid, cfg["revision"]))


def inspect_readonly(cmd, data):
    path = ledger.database_path()
    if not path.exists():
        return None
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=3)) as db, db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        if cmd == "inspect":
            if not live_inventory.has_table(db, "dashboard_action_intents"):
                return None
            return book.execute(db, cmd, data)
        sid = data["id"]
        if not live_inventory.has_table(db, "delivery_inventory") or not db.execute(
                "SELECT 1 FROM delivery_inventory WHERE session_id=? AND account_id=?", (sid,data["accountId"])).fetchone():
            return None
        return live_inventory.view(db, ledger.config(db, sid), data["accountId"])


def run(cmd, data):
    if cmd in ("inventory", "inspect"):
        return inspect_readonly(cmd, data)
    if cmd == "consume":
        # The browser is ready. Never wait for a writer, migrate, or synchronize another store here.
        path = ledger.database_path()
        try:
            with closing(sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=0)) as db, db:
                db.row_factory = sqlite3.Row
                db.execute("BEGIN IMMEDIATE")
                return book.execute(db, cmd, data)
        except (ValueError, sqlite3.Error):
            return False
    if cmd in ("revoke", "authorize", "prepare", "reserve", "finish", "cancel"):
        knowledge_bridge.private_files()
        with closing(action_log.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if cmd == "revoke":
                return book.revoke(db, data)
            return book.execute(db, cmd, data)
    knowledge_bridge.private_files()
    sid = data["id"]
    with closing(action_log.connect()) as db, db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("CREATE TABLE IF NOT EXISTS dashboard_config(session_id TEXT PRIMARY KEY, revision INTEGER NOT NULL)")
        db.execute("""CREATE TABLE IF NOT EXISTS dashboard_automatic_scopes(
            session_id TEXT PRIMARY KEY REFERENCES sessions(id), project_ids TEXT NOT NULL)""")
        if cmd == "configure":
            configure(db, data)
            result = {}
        else:
            if (cmd == "end" and data.get("outcome") == "handed_off" and data.get("allowMissing") is True
                    and db.execute("SELECT 1 FROM sessions WHERE id=?", (sid,)).fetchone() is None):
                return {"outcome": "handed_off", "platformStopVerified": False}
            cfg = ledger.config(db, sid)
            if cmd not in ("close", "close-readonly", "end"):
                raise ValueError("未知账本操作")
            if cmd in ("close", "close-readonly"):
                grant=data.get("closeGrant")
                grants.check(cfg["accountIds"]==[data.get("accountId")] and
                             (grant is None or isinstance(grant,dict) and grant.get("accountId")==data["accountId"]),
                             "关停批次、场次和核验户号不同")
            if not cfg["active"]:
                # A previous worker can commit the platform settlement before the
                # dashboard records its outcome. Return the immutable saved result.
                result = live_inventory.settlement(db, cfg)
                if cmd=="close-readonly":
                    return result
            elif cmd in ("close","close-readonly"):
                if not book.close_grant(db, cfg, data, readonly=cmd=="close-readonly") and not live_inventory.stopping(db, sid):
                    # The operator expressly chose to stop the listed projects. Only the off permission
                    # is visible outside this transaction.
                    action_log.scope(db, cfg, ["project-switch"])
                    action_log.stop_delivery(db, cfg, "dashboard-close")
                return live_inventory.view(db, cfg, data["accountId"])
            else:
                result = live_inventory.end(db, cfg, data["outcome"], data.get("reason"))
                db.execute("UPDATE sessions SET active=0 WHERE id=?", (sid,))
                knowledge_bridge.remember_close(db, sid, cfg["active"])
    result["knowledge"] = knowledge_bridge.synchronize(ledger.database_path(), sid)
    return result


if __name__ == "__main__":
    try:
        print(json.dumps(run(sys.argv[1], json.load(sys.stdin)), ensure_ascii=False))
    except (ValueError, OSError, KeyError, TypeError, RuntimeError, sqlite3.Error) as exc:
        sys.exit(str(exc))
