"""Dashboard-scoped actions share the scene ledger. Each caller owns one short SQLite transaction."""
import json
import os
import time
from datetime import datetime, timezone
from decimal import Decimal
from types import SimpleNamespace

import live_inventory as inv
import managed_grants as g
import session

OPEN = "('prepared','dispatched','uncertain')"
WINDOW_MS = 8000
FRESH_MS = int(session.MAX_DECISION_AGE.total_seconds()*1000)


def ensure(db):
    # Called on connect, outside caller's transaction. Plain CREATEs also permit concurrent upgrades.
    db.executescript("""
        CREATE TABLE IF NOT EXISTS dashboard_managed_scope(
          sid TEXT PRIMARY KEY,revision INTEGER NOT NULL DEFAULT 0,revoked_through INTEGER NOT NULL DEFAULT 0,
          plan_member INTEGER NOT NULL DEFAULT 0,account_id TEXT,config_digest TEXT,grants TEXT NOT NULL DEFAULT '[]',close_grant TEXT);
        CREATE TABLE IF NOT EXISTS dashboard_action_intents(
          sid TEXT NOT NULL REFERENCES sessions(id),action_key TEXT NOT NULL,account_id TEXT NOT NULL,project_id TEXT NOT NULL,
          revision INTEGER NOT NULL,kind TEXT NOT NULL,proposal_digest TEXT,intent_id TEXT,descriptor TEXT NOT NULL,
          cancelled INTEGER NOT NULL DEFAULT 0,permit_until INTEGER,created_id TEXT,permit_from INTEGER,
          permit_steady_ns INTEGER,clicked INTEGER CHECK(clicked IN (0,1)),before_json TEXT,
          duplicate_detected INTEGER NOT NULL DEFAULT 0, duplicate_id TEXT,
          PRIMARY KEY(sid,action_key));
        CREATE TABLE IF NOT EXISTS dashboard_cancelled_keys(sid TEXT NOT NULL,action_key TEXT NOT NULL,
          digest TEXT NOT NULL,PRIMARY KEY(sid,action_key));
        CREATE TABLE IF NOT EXISTS dashboard_budget_claims(
          sid TEXT PRIMARY KEY REFERENCES sessions(id),plan_scope TEXT NOT NULL,limit_fen INTEGER NOT NULL,
          pending_limit_fen INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS dashboard_claims_for_plan ON dashboard_budget_claims(plan_scope);
        CREATE UNIQUE INDEX IF NOT EXISTS dashboard_action_proposal ON dashboard_action_intents(sid,proposal_digest)
          WHERE proposal_digest IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS dashboard_creation_key ON dashboard_action_intents(account_id,project_id,intent_id)
          WHERE intent_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS dashboard_intents_account ON dashboard_action_intents(account_id,sid,action_key);
        CREATE INDEX IF NOT EXISTS dashboard_open_actions_account ON actions(accountId,sessionId,actionKey)
          WHERE status IN ('prepared','dispatched','uncertain');
        CREATE INDEX IF NOT EXISTS dashboard_action_usage ON actions(sessionId,accountId,projectId,materialId,field,dispatchedAt)
          WHERE dispatchedAt IS NOT NULL;
    """)


def milliseconds():
    return int(datetime.now(timezone.utc).timestamp()*1000)


def steady_ns():
    # macOS Python <3.10 gives monotonic_ns() a process-local epoch. A reserved
    # permit and its consumer run in different processes; use the kernel clock.
    return time.clock_gettime_ns(time.CLOCK_MONOTONIC)


def row_scope(db, sid):
    return db.execute("SELECT * FROM dashboard_managed_scope WHERE sid=?", (sid,)).fetchone()


def dashboard_controls(db,sid,owner):
    # A revocation may reach an upgraded ledger before the show is classified.
    # A watermark alone cannot prove that an old dashboard show was independent.
    if owner and owner["account_id"] is not None:
        return bool(owner["plan_member"])
    return session.dashboard_revision(db,sid) is not None


def is_intent(db, sid, key):
    return db.execute("SELECT 1 FROM dashboard_action_intents WHERE sid=? AND action_key=?", (sid,key)).fetchone() is not None


def fence_legacy(db, aid):
    conflict = db.execute(f"""SELECT a.actionKey FROM actions a JOIN dashboard_action_intents i
       ON (a.sessionId,a.actionKey)=(i.sid,i.action_key) WHERE a.accountId=? AND a.status IN {OPEN} LIMIT 1""",(aid,)).fetchone()
    g.check(not conflict, "本户有未决看板动作，须按原键核清")


def retire(db, sid, revision, *, key=None, note="未提交，原许可已撤销"):
    """Never erase an issued receipt; retirement only cancels future permission."""
    args=(sid,revision) if key is None else (sid,revision,key)
    suffix="" if key is None else " AND action_key=?"
    db.execute("UPDATE dashboard_action_intents SET cancelled=1 WHERE sid=? AND revision<=?"+suffix,args)
    db.execute("""UPDATE actions SET status='skipped',browserPermit=NULL,observed=NULL,updatedAt=?,note=?
        WHERE status='prepared' AND dispatchedAt IS NULL AND sessionId=? AND actionKey IN
        (SELECT action_key FROM dashboard_action_intents WHERE sid=? AND revision<=?"""+suffix+")",
        (inv.utc_text(inv.utc_now()),note,sid,*args))


def reserve_budget(db, cfg, current, proposed, plan_total):
    """Before expanding a ceiling, include every other worker's still usable or uncertain allocation."""
    sid = cfg["id"]
    prev = db.execute("SELECT * FROM dashboard_budget_claims WHERE sid=?",(sid,)).fetchone()
    if not prev and not proposed:
        return
    namespace = cfg.get("ledgerWorkspace") or os.getenv("AI_OCEAN_DASHBOARD_DIR") or ""
    scope = g.hashed([namespace, g.key(cfg.get("planId"))])
    g.check(not prev or prev["plan_scope"] == scope, "场次不能跨工作区转移分配")
    def pending(owner):
        return db.execute(f"""SELECT 1 FROM actions WHERE sessionId=? AND field='budget' AND status IN {OPEN} LIMIT 1""",
                          (owner,)).fetchone() is not None
    def held(claim):
        alive = not claim["close_grant"] and claim["active"] and claim["revision"]>claim["revoked_through"]
        return max(claim["limit_fen"] if alive else 0, claim["pending_limit_fen"] if pending(claim["sid"]) else 0)
    pending_hold=max(prev["limit_fen"],prev["pending_limit_fen"]) if prev and pending(sid) else 0
    new_hold=max(proposed,pending_hold)
    was = prev["limit_fen"] if prev and current and not current["close_grant"] and current["revision"]>current["revoked_through"] else 0
    if proposed and new_hold>max(was,pending_hold):
        other=db.execute("""SELECT c.*,a.revision,a.revoked_through,a.close_grant,s.active FROM dashboard_budget_claims c
                 JOIN dashboard_managed_scope a USING(sid) JOIN sessions s ON s.id=c.sid
                 WHERE c.plan_scope=? AND c.sid<>?""",(scope,sid))
        g.check(sum(held(row) for row in other)+new_hold <= plan_total,
                "其他户的有效授权或未决预算仍占用本场额度，须先撤回并核清")
    db.execute("""INSERT INTO dashboard_budget_claims VALUES(?,?,?,?) ON CONFLICT(sid) DO UPDATE SET
        limit_fen=excluded.limit_fen,pending_limit_fen=excluded.pending_limit_fen""",(sid,scope,proposed,new_hold))


def policy_digest(cfg):
    return g.hashed({k:cfg.get(k) for k in ("planId","planAiMember","mode","aiOff","projectIds","automaticProjectIds",
        "observedProjectIds","allowEnable","allowPause","policyV1","policyGeneration","sampleSource","dualSource")})


def configure(db, cfg, session_cfg, inventory):
    """Return exact per-project ranges; historical registration itself remains monotonic."""
    sid,aid,rev=cfg["id"],cfg["accountId"],g.integer(cfg["revision"],"场次版本",1)
    grants,alloc=g.validate_grants(cfg.get("policyV1"))
    active=(cfg.get("planAiMember") is True and cfg.get("mode")=="auto" and cfg.get("aiOff") is not True
            and cfg.get("sampleSource","browser")=="browser" and cfg.get("dualSource",True) is True)
    local=[x for x in grants if x["accountId"]==aid] if active else []
    own=row_scope(db,sid)
    g.check(not inv.stopping(db,sid) and not (own and own["close_grant"]), "收场期间不能同步常规授权")
    if own:
        g.check(not (local or cfg.get("mode")=="auto" and (cfg.get("allowEnable") or cfg.get("allowPause"))) or rev>own["revoked_through"], "旧版本的额外许可已撤销")
        g.check(rev>=own["revision"], "账本已有更新版本")
    allowed=set(cfg.get("observedProjectIds",[]))|set(cfg["projectIds"])
    g.check(all(x["projectId"] in allowed for x in local), "额外授权的父项目未在本户观测清单")
    managed=cfg.get("planAiMember") is True or bool(own and own["plan_member"])
    # Non-dashboard scenes and unmodified legacy registration retain their prior amount limits.
    ranges={k:dict(v) for k,v in inventory["projectLimitsFen"].items()}
    if managed:
        # Remove only prior ranges installed by this policy. Retain unrelated inventory fields and receipts.
        for grant in json.loads(own["grants"]) if own else []:
            if grant["kind"] in g.MONEY:
                ranges.get(grant["projectId"],{}).pop(grant["kind"],None)
        for pid,limits in g.current_limits(local).items():
            ranges.setdefault(pid,{}).update(limits)
    cfg_ids=set(cfg["projectIds"])|({x["projectId"] for x in local})
    for pid in cfg_ids:
        ranges.setdefault(g.ident(pid),{})
    ceiling=alloc.get(aid,0) if managed and (aid in alloc or inventory["budgetEnvelopeFen"] is not None) else None
    if ceiling is not None and (inventory["budgetEnvelopeFen"] is None or ceiling>=inventory["budgetEnvelopeFen"]):
        inv.set_budget_envelope(db,session_cfg,g.currency(ceiling))
    retire(db,sid,rev-1)
    if managed:
        plan_total=(cfg.get("policyV1") or {}).get("budgetAllocation") or {}
        reserve_budget(db,cfg,own,alloc.get(aid,0) if any(x["kind"]=="budget" for x in local) else 0,
                       plan_total.get("totalFen",0))
    db.execute("""INSERT INTO dashboard_managed_scope(sid,revision,plan_member,account_id,grants,config_digest) VALUES(?,?,?,?,?,?)
      ON CONFLICT(sid) DO UPDATE SET revision=excluded.revision,plan_member=excluded.plan_member,
      account_id=excluded.account_id,grants=excluded.grants,config_digest=excluded.config_digest""",
        (sid,rev,int(managed),aid,g.encode(local),policy_digest(cfg) if managed else None))
    return ranges,ceiling


def close_grant(db, cfg, data, *, readonly=False):
    import action_log as log
    sid,aid=cfg["sessionId"],data["accountId"]
    auth=row_scope(db,sid)
    grant=data.get("closeGrant")
    if grant is None:
        g.check(not readonly and not data.get("planAiMember") and
                not (auth and (auth["plan_member"] or auth["close_grant"] or auth["account_id"] is None)),
                "整场关停缺少冻结批次的独立授权")
        return False
    g.check(readonly or os.getenv("AI_OCEAN_PLAN_SHUTDOWN")=="1","整场关停尚未独立放行")
    g.check(isinstance(grant,dict) and data.get("planAiMember") is True and cfg["accountIds"]==[aid]
            and grant.get("accountId")==aid, "关停授权户号或场次归属不符")
    rev=g.integer(grant.get("revision"),"关停版本",1)
    g.check(type(data.get("revision")) is int and (rev==data["revision"] or readonly and rev<=data["revision"]),"关停版本与冻结场次不符")
    close_id=g.key(grant.get("closeId")); expires=g.integer(grant.get("expiresAt"),"独立截止",1)
    g.check(readonly or expires>milliseconds(),"本批关停授权已到期")
    ids=grant.get("projectIds")
    g.check(isinstance(ids,list) and 0<len(ids)<=5000 and all(g.ident(i) for i in ids)
            and len(set(ids))==len(ids) and set(ids)==set(inv.owned(db,sid,aid)), "冻结确认与历史登记清单不一致")
    iv=g.integer(grant.get("inventoryRevision"),"冻结清单版本",1)
    inv.require_inventory_revision(db,sid,aid,iv)
    body=g.encode(dict(closeId=close_id,revision=rev,inventoryRevision=iv,accountId=aid,expiresAt=expires,projectIds=sorted(ids)))
    config_revision=session.dashboard_revision(db,sid)
    g.check(config_revision is not None and rev>=config_revision and
            (not auth or rev>=auth["revision"] and (readonly or rev>auth["revoked_through"])), "关停版本已过期或已撤销")
    if auth and auth["close_grant"]:
        g.check(body==auth["close_grant"],"已有不同的冻结关停批次，不能扩大或重启")
        if readonly and rev>auth["revoked_through"]:
            revoke(db,{"id":sid,"revision":rev,"closeId":close_id})
        return True
    g.check(not inv.stopping(db,sid),"场次已进入其他关停流程")
    retire(db,sid,rev)
    log.scope(db,cfg,[])  # No generic off permission for this independent batch.
    inv.begin_stop(db,sid)
    db.execute("""INSERT INTO dashboard_managed_scope(sid,revision,plan_member,account_id,close_grant) VALUES(?,?,1,?,?)
        ON CONFLICT(sid) DO UPDATE SET revision=excluded.revision,plan_member=1,account_id=excluded.account_id,
        grants='[]',close_grant=excluded.close_grant""",(sid,rev,aid,body))
    db.execute("UPDATE dashboard_config SET revision=? WHERE session_id=?",(rev,sid))
    db.execute("INSERT OR IGNORE INTO stop_requests(sessionId,requestKey) VALUES(?,?)",(sid,close_id))
    if readonly:
        revoke(db,{"id":sid,"revision":rev,"closeId":close_id})
    return True


def revoke(db, data):
    import action_log as log
    sid=g.key(data.get("id")); rev=g.integer(data.get("revision"),"撤销版本",1)
    auth=row_scope(db,sid)
    if data.get("closeId") is not None:
        close_id=g.key(data["closeId"])
        if auth and auth["close_grant"]:
            frozen=json.loads(auth["close_grant"])
            g.check(frozen["closeId"]==close_id and rev>=frozen["revision"],"撤销目标与冻结关停批次不同")
    db.execute("""INSERT INTO dashboard_managed_scope(sid,revoked_through) VALUES(?,?) ON CONFLICT(sid)
        DO UPDATE SET revoked_through=max(revoked_through,excluded.revoked_through)""",(sid,rev))
    retire(db,sid,rev)
    live_revision=session.dashboard_revision(db,sid)
    if (live_revision is not None and live_revision<=rev and (not auth or auth["revision"]<=rev)
            and db.execute("SELECT 1 FROM sessions WHERE id=? AND active=1",(sid,)).fetchone()):
        log.scope(db,session.config(db,sid),[])
        if inv.has_table(db,"dashboard_automatic_scopes"):
            db.execute("UPDATE dashboard_automatic_scopes SET project_ids='[]' WHERE session_id=?",(sid,))
    return {"revokedThrough":row_scope(db,sid)["revoked_through"]}


def binding(db,r, *, optional=False,read=False):
    row=db.execute("SELECT * FROM dashboard_action_intents WHERE sid=? AND action_key=?",(r["sessionId"],r["key"])).fetchone()
    if not row:
        g.check(optional,"未找到该动作的独立授权")
        return None
    saved=json.loads(row["descriptor"])
    if read and r["kind"]=="projectSwitch" and r["expected"] is None:
        r={**r,"expected":saved["expected"]}
    g.check(g.encode(r)==row["descriptor"],"原键绑定的动作、对象、版本或参数不同")
    return row


def legacy_free(db,r):
    a=db.execute(f"""SELECT actionKey FROM actions WHERE accountId=? AND status IN {OPEN}
        AND (sessionId<>? OR actionKey<>?) LIMIT 1""",(r["accountId"],r["sessionId"],r["key"])).fetchone()
    g.check(not a, "同户已有未核清的场次或单笔收据")


def check_usage(db,r,grant,at):
    k,sid=r["kind"],r["sessionId"]
    args=(sid,r["accountId"],r["projectId"],g.child(r),g.FIELDS[k])
    # The count is bounded by the grant. Sum exact integer deltas, never floating-point yuan.
    q=""" FROM actions WHERE sessionId=? AND accountId=? AND projectId=? AND materialId=? AND field=? AND dispatchedAt IS NOT NULL"""
    count,last=db.execute("SELECT COUNT(*), MAX(dispatchedAt)"+q,args).fetchone()
    g.check(count<grant["maxCount"],"场次动作次数达到授权上限")
    if last:
        last_ms=int(datetime.fromisoformat(last).timestamp()*1000)
        g.check(at>=last_ms+grant["cooldownSec"]*1000, "动作尚在冷却期")
    if k in g.MONEY:
        old,new=r["expected"],r["target"]
        g.check(grant["minFen"]<=new<=grant["maxFen"] and abs(new-old)<=grant["maxDeltaFen"],"目标或单次变化越过金额授权范围")
        spent=abs(new-old)
        for a,b in db.execute("SELECT oldValue,newValue"+q,args):
            spent+=abs(inv.amount(a)-inv.amount(b))
            g.check(spent<=grant["maxTotalDeltaFen"],"累计变动超过授权")
        g.check(spent<=grant["maxTotalDeltaFen"],"累计变动超过授权")
    if k=="premiumRate":
        g.check(Decimal(grant["minRate"])<=Decimal(r["target"])<=Decimal(grant["maxRate"]), "目标百分比超过授权范围")


def verify(db,r):
    """Used at authorization, preparation, reservation AND final single-use consumption."""
    sid,aid,pid,rev=r["sessionId"],r["accountId"],r["projectId"],r["revision"]
    cfg=session.config(db,sid)
    auth=row_scope(db,sid); at=milliseconds()
    g.check(cfg["active"] and cfg["accountIds"]==[aid] and auth and auth["account_id"]==aid and auth["plan_member"]
            and rev==auth["revision"]==session.dashboard_revision(db,sid) and rev>auth["revoked_through"],"本户授权版本已撤销或发生变化")
    deadline=r["expiresAt"]
    g.check(at<deadline,"动作授权已到期")
    kind=r["kind"]
    inv.require_project(db,sid,aid,pid,g.FIELDS[kind],g.field_value(kind,r["target"]))
    legacy_free(db,r)
    if kind=="projectSwitch":
        g.check(os.getenv("AI_OCEAN_PLAN_SHUTDOWN")=="1" and auth["close_grant"] and inv.stopping(db,sid), "缺少已放行的批次授权")
        close=json.loads(auth["close_grant"])
        g.check(close["closeId"]==r["closeId"] and close["revision"]==rev and close["accountId"]==aid
                and close.get("inventoryRevision")==r["inventoryRevision"] and close["expiresAt"]==deadline and pid in close["projectIds"]
                and set(close["projectIds"])==set(inv.owned(db,sid,aid)), "关停授权范围或截止已变化")
        inv.require_inventory_revision(db,sid,aid,r["inventoryRevision"])
        return deadline
    g.check(not inv.stopping(db,sid),"收场期间仅可按独立授权关停")
    d=g.direction(r); release=kind+"."+d
    env=lambda name:{w.strip() for w in os.getenv(name,"").split(",")}
    g.check(release in env("AI_OCEAN_MANAGED_CONFIRM") and (r["source"]!="auto" or release in env("AI_OCEAN_MANAGED_AUTO")),
            "动作和方向尚未独立放行")
    grant=next((x for x in json.loads(auth["grants"]) if x["edition"]=="standard" and x["accountId"]==aid
                and x["kind"]==kind and x["direction"]==d and x["projectId"]==pid and g.child(x)==g.child(r)
                and x.get("templateDigest")==r.get("templateDigest")),None)
    g.check(grant and (r["source"]!="auto" or grant["automatic"] is True),"动作、对象、方向或自动模式未获授权")
    deadline=min(deadline,grant["expiresAt"]); check_usage(db,r,grant,at)
    round_id=r["roundId"]
    # Only the Python-validated original window (including same-point echoes with the same digest) can issue.
    session.require_decision_evidence(db,sid,aid,pid,round_id,basis="project")
    evidence=db.execute("SELECT result FROM rounds WHERE session_id=? AND round_id=?",(sid,round_id)).fetchone()
    result=json.loads(evidence[0])
    g.check(result.get("dashboardEvidenceRoundId")==round_id and result.get("dashboardRevision")==rev,
            "动作证据不属于已确认的本户、原轮次和版本")
    val=result.get("dashboardActionValues",{}).get(g.point_key(r))
    expected=({"expectedFen":r["expected"],"bidTerms":r["bidTerms"]} if kind=="bid" else
              r["expected"] if kind in ("budget","materialSwitch") else True)
    g.check(type(val)==type(expected) and val==expected, "两次有效观测未核实该动作、父子对象或原值")
    deadline=min(deadline,result["dashboardEvidenceUntilMs"])
    if kind=="materialSwitch" and r["target"] is False:
        # A final count from the original complete material drawer wins over a proposal's claim.
        count=result.get("dashboardActionPoint",{}).get(g.point_key(r)+"/enabledCount")
        if count is not None and count<=1:
            g.check(count==1 and r["source"]=="confirm" and r.get("lastMaterialDigest")==r["proposalDigest"],
                    "原始盘点未证明其他可投素材，最后一个可投素材需要专门确认")
    if kind=="materialSwitch" and r.get("stopReceiptId"):
        pause=db.execute("""SELECT 1 FROM actions a JOIN dashboard_action_intents i ON (a.sessionId,a.actionKey)=(i.sid,i.action_key)
            WHERE a.sessionId=? AND a.actionKey=? AND a.accountId=? AND a.projectId=? AND a.materialId=? AND a.field='material-switch'
              AND a.status='verified' AND a.observed='off' AND a.newValue='off' AND a.dispatchedAt IS NOT NULL AND i.clicked=1""",
            (sid,r["stopReceiptId"],aid,pid,r["materialId"])).fetchone()
        g.check(pause, "原素材停投收据并未核实实际点击")
    if kind in g.TASK:
        e=r["assetEvidence"]
        g.check(e["readAts"][0]<=e["readAts"][1]<=at and e["readAts"][1]-e["readAts"][0]<=FRESH_MS,"溢价任务盘点时间不连续")
        deadline=min(deadline,e["readAts"][1]+FRESH_MS)
    if kind=="createPremium":
        g.check(r["before"]["readAt"]<=at,"创建前清单时间在未来")
        deadline=min(deadline,r["before"]["readAt"]+FRESH_MS)
    g.check(at<deadline,"原观测、盘点或独立授权已过期")
    issued=db.execute("""SELECT 1 FROM actions WHERE sessionId=? AND roundId=? AND accountId=? AND projectId=?
        AND materialId=? AND field=? AND dispatchedAt IS NOT NULL LIMIT 1""",
        (sid,round_id,aid,pid,g.child(r),g.FIELDS[kind])).fetchone()
    g.check(not issued,"同轮该对象字段已交付，一律按原键核实")
    return deadline


def insert_binding(db,r):
    g.check(not db.execute("SELECT 1 FROM actions WHERE sessionId=? AND actionKey=?",(r["sessionId"],r["key"])).fetchone(),
            "此原键已用于其他收据")
    db.execute("""INSERT INTO dashboard_action_intents(sid,action_key,account_id,project_id,revision,kind,
        proposal_digest,intent_id,descriptor) VALUES(?,?,?,?,?,?,?,?,?)""",
        (r["sessionId"],r["key"],r["accountId"],r["projectId"],r["revision"],r["kind"],r.get("proposalDigest"),r.get("intentId"),g.encode(r)))


def receipt(db,r,intent=None):
    import action_log as log
    row=log.find(db,r["sessionId"],r["key"])
    if row:
        if intent is None:
            intent=db.execute("SELECT * FROM dashboard_action_intents WHERE sid=? AND action_key=?", (r["sessionId"],r["key"])).fetchone()
        row["clicked"] = None if intent["clicked"] is None else bool(intent["clicked"])
        if intent["created_id"]:
            row["createdId"]=intent["created_id"]
        if intent["duplicate_detected"]:
            row["duplicateDetected"]=True
            row["duplicateId"]=intent["duplicate_id"]
        if intent["before_json"]:
            row["before"]=json.loads(intent["before_json"])
    return row


def execute(db,cmd,data):
    import action_log as log
    read=cmd in ("inspect","finish","cancel")
    r=g.request(data["request"],read=read)
    i=binding(db,r,optional=cmd in ("authorize","inspect","cancel") or r["kind"]=="projectSwitch" and cmd=="prepare",read=read)
    if cmd=="inspect":
        if i is None:
            g.check(not db.execute("SELECT 1 FROM actions WHERE sessionId=? AND actionKey=?",(r["sessionId"],r["key"])).fetchone(),
                    "原收据存在但缺少动作绑定，须按原键核对")
            return None
        return receipt(db,r,i)
    if cmd not in ("inspect","finish"):
        cancelled = db.execute("SELECT digest FROM dashboard_cancelled_keys WHERE sid=? AND action_key=?",
                               (r["sessionId"],r["key"])).fetchone()
        if cancelled:
            g.check(cmd=="cancel" and g.hashed(r)==cancelled[0],"原操作已撤销，不可用同键更改内容或重新派发")
    if cmd=="authorize":
        g.check(r["source"]!="close","批次授权必须单独同步")
        if not i:
            verify(db,r);insert_binding(db,r)
        else:
            g.check(not i["cancelled"],"原提案已撤销")
        return {"authorized":True}
    if cmd=="cancel":
        db.execute("INSERT OR IGNORE INTO dashboard_cancelled_keys VALUES(?,?,?)",(r["sessionId"],r["key"],g.hashed(r)))
        retire(db,r["sessionId"],r["revision"],key=r["key"])
        return {"receipt":receipt(db,r,i) if i else None}
    if cmd=="finish":
        row=receipt(db,r,i)
        g.check(row,"未找到待核原收据")
        status=data.get("status");g.check(status in ("verified","skipped","uncertain"),"收据状态无效")
        if r["kind"]=="bid" and row["dispatchedAt"] and status!="uncertain" and row["status"] not in log.FINAL_STATES:
            # A price alone cannot settle an issued legacy bid with an unknown pricing basis.
            g.check(r.get("bidTerms") and row.get("before")=={"bidTerms":r["bidTerms"]},
                    "出价原计价口径与就绪实测不全，请保留原键待核")
        clicked=data.get("clicked")
        if clicked is not None:
            g.check(type(clicked) is bool and (not clicked or row["dispatchedAt"]) and
                    (row["clicked"] is None or row["clicked"] is clicked), "浏览器点击回执矛盾或缺少已派发记录")
            db.execute("UPDATE dashboard_action_intents SET clicked=? WHERE sid=? AND action_key=?",
                       (int(clicked),r["sessionId"],r["key"]))
        duplicate_id=i["duplicate_id"]
        duplicate=bool(i["duplicate_detected"])
        if data.get("duplicateDetected") is True or data.get("duplicateId") is not None:
            reported=data.get("duplicateId")
            g.check(r["kind"]=="createPremium" and row["dispatchedAt"] and row["status"]!="verified" and not i["created_id"],
                    "只有已派发且尚未核实创建的原键可登记判重")
            if reported is not None:
                reported=g.ident(reported)
                g.check(duplicate_id is None or duplicate_id==reported,"平台判重 ID 与原键已保存证据冲突")
                duplicate_id=reported
            duplicate=True
            db.execute("UPDATE dashboard_action_intents SET duplicate_detected=1,duplicate_id=? WHERE sid=? AND action_key=?",
                       (duplicate_id,r["sessionId"],r["key"]))
        g.check(not duplicate or (status!="verified" and data.get("createdId") is None and data.get("observed") is None),
                "平台已判重，原意图不能认领之后出现的其他任务")
        no_new=data.get("absenceVerified") is True or data.get("noCreationVerified") is True
        rejected=(duplicate and duplicate_id in r["before"]["ids"] and no_new and "observed" in data and data["observed"] is None)
        if status=="skipped" and row["dispatchedAt"]:
            g.check(rejected or clicked is False or row["clicked"] is False, "已派发的指令缺少明确未点击回执，请按原键复核")
        raw=data.get("observed"); observed=None
        if r["kind"]=="createPremium":
            if raw is not None:
                created=g.ident(raw)
                g.check(created==data.get("createdId") and created not in r["before"]["ids"], "未唯一核实新的平台任务")
                if status=="verified":
                    g.check(not i["created_id"] or i["created_id"]==created,"已绑定其他新任务")
                    # Original actions.newValue stays the frozen proposal digest. Keep the real ID separately.
                    db.execute("UPDATE dashboard_action_intents SET created_id=? WHERE sid=? AND action_key=?",
                               (created,r["sessionId"],r["key"]))
                    observed=r["target"]
            elif status=="skipped" and row["dispatchedAt"]:
                # "absent" is the typed, independently verified pre-create state. A lost or partial read stays unknown.
                g.check("observed" in data and no_new and (clicked is False or row["clicked"] is False or rejected),
                        "创建结果未知，须明确未点击且完整回读前后无新增")
                observed="absent"
        elif raw is not None:
            observed=g.field_value(r["kind"],raw)
        log.finish(db,row,SimpleNamespace(status=status,note=data.get("note")),observed,managed=True)
        return {"receipt":receipt(db,r)}
    if i:
        g.check(not i["cancelled"],"原动作许可已撤回")
    if cmd=="prepare":
        if i:
            prior=receipt(db,r,i)
            if prior:
                return {"fresh":False,"receipt":prior}
        verify(db,r)
        if not i:
            insert_binding(db,r)
        old=g.field_value(r["kind"],r["expected"],before=True); new=g.field_value(r["kind"],r["target"])
        same=old==new; stamp=log.now()
        db.execute("""INSERT INTO actions(sessionId,actionKey,accountId,projectId,materialId,field,fieldLabel,
          oldValue,newValue,reason,status,observed,note,createdAt,updatedAt,roundId,evidenceScope)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (r["sessionId"],r["key"],r["accountId"],r["projectId"],g.child(r),
          g.FIELDS[r["kind"]],r["kind"],old,new,"冻结批次或逐动作提案","skipped" if same else "prepared",old if same else None,
          "实页已是目标值" if same else None,stamp,stamp,r.get("roundId"),"managed"))
        return {"fresh":True,"receipt":receipt(db,r)}
    row=receipt(db,r,i); g.check(row,"缺少已准备的收据")
    ticket=g.string(data.get("ticket"),"一次性许可",r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
    if cmd=="reserve":
        if row["status"]!="prepared" or row["browserPermit"] or row["dispatchedAt"]:
            return {"proceed":False,"receipt":row,"expiresAt":None}
        deadline=verify(db,r)
        start,steady=milliseconds(),steady_ns()
        deadline=min(deadline,start+WINDOW_MS)
        before=data.get("before")
        if r["kind"]=="bid":
            before=g.bid_before(before)
            g.check(before["bidTerms"]==r["bidTerms"],"就绪页面的计价口径与冻结提案不同")
        else:
            g.check(before is None,"只有出价允许登记计价口径")
        obs=g.field_value(r["kind"],data.get("observed"),before=True)
        if obs!=row["oldValue"]:
            return {"proceed":False,"receipt":log.update(db,row,"skipped",obs,"实测旧值已变化"),"expiresAt":None}
        db.execute("""UPDATE dashboard_action_intents SET permit_until=?,permit_from=?,permit_steady_ns=?,before_json=?
                 WHERE sid=? AND action_key=?""",(deadline,start,steady,g.encode(before) if before else None,r["sessionId"],r["key"]))
        log.update(db,row,"prepared",obs,None,browser_permit=ticket)
        return {"proceed":True,"receipt":receipt(db,r),"expiresAt":deadline}
    g.check(cmd=="consume","未知许可动作")
    if row["status"]!="prepared" or row["dispatchedAt"] or row["browserPermit"]!=ticket:
        return False
    try:
        deadline=min(verify(db,r),i["permit_until"] or 0)
        if r["kind"]=="bid":
            g.check(g.bid_before(row.get("before"))["bidTerms"]==r["bidTerms"],"出价原计价口径与就绪实测不同")
        # Recheck after validation and while holding the exclusive writer slot.
        g.check(i["permit_from"] is not None and i["permit_steady_ns"] is not None
                and i["permit_from"]<=milliseconds()<deadline and
                0<=steady_ns()-i["permit_steady_ns"]<(deadline-i["permit_from"])*1_000_000,
                "一次性许可已到期或墙钟发生回拨")
    except ValueError as error:
        # A failed check for the exact reserved identity permanently retires that ticket.
        # A malformed request or another key/ticket cannot invalidate its owner's reservation.
        retire(db,r["sessionId"],r["revision"],key=r["key"],note="未交付点击："+str(error)[:450])
        return False
    stamp=log.now()
    changed=db.execute("""UPDATE actions SET status='dispatched',dispatchedAt=?,updatedAt=?,browserPermit=NULL
        WHERE sessionId=? AND actionKey=? AND status='prepared' AND dispatchedAt IS NULL AND browserPermit=?
          AND observed=oldValue AND field=? AND accountId=? AND projectId=? AND materialId=? AND oldValue=? AND newValue=?""",
        (stamp,stamp,r["sessionId"],r["key"],ticket,g.FIELDS[r["kind"]],r["accountId"],r["projectId"],g.child(r),
         g.field_value(r["kind"],r["expected"],before=True),g.field_value(r["kind"],r["target"]))).rowcount
    return changed==1
