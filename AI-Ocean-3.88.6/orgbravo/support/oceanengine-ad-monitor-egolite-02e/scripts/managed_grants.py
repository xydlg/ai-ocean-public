"""Validate the narrow dashboard grants, amounts and immutable receipt identities."""
import hashlib
import json
import re
from collections import defaultdict
from decimal import Decimal

import live_inventory

MAX_INT = (1 << 53) - 1
FIELDS = {"budget": "budget", "bid": "bid", "materialSwitch": "material-switch",
          "premiumSwitch": "premium-task-switch", "premiumRate": "premium-task-percent",
          "createPremium": "create-premium", "projectSwitch": "project-switch"}
MONEY = ("bid", "budget")
SWITCH = ("materialSwitch", "premiumSwitch", "projectSwitch")
TASK = ("premiumSwitch", "premiumRate")


def check(ok, message):
    if not ok:
        raise ValueError(message)


def integer(value, label, least=0):
    check(type(value) is int and least <= value <= MAX_INT, label + "须为范围内的安全整数")
    return value


def string(value, label, pattern=r"[ -~]{1,180}"):
    check(isinstance(value, str) and re.fullmatch(pattern, value), label + "无效")
    return value


def ident(value):
    return string(value, "完整对象 ID", r"[0-9]{1,180}")


def digest(value):
    return string(value, "摘要", r"[0-9a-f]{64}")


def key(value):
    return string(value, "操作标识", r"[a-zA-Z0-9._:/-]{1,180}")


def rate(value):
    return string(value, "规范非负十进制百分数", r"(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{0,13}[1-9])?")


def encode(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def hashed(value):
    return hashlib.sha256(encode(value).encode()).hexdigest()


def currency(fen):
    return f"{fen//100}.{fen%100:02d}"


def field_value(kind, raw, *, before=False):
    if kind in MONEY:
        return currency(integer(raw, "金额分"))
    if kind in SWITCH:
        check(type(raw) is bool, "开关实测值必须明确")
        return "on" if raw else "off"
    if kind == "premiumRate":
        return rate(raw)
    if before:
        check(raw is None, "创建前不能有平台对象 ID")
        return "absent"
    return digest(raw)


def child(r):
    return r.get("materialId", r.get("taskId", ""))


def direction(r):
    k, a, b = r["kind"], r["expected"], r["target"]
    if k == "createPremium":
        return "create"
    if k == "projectSwitch":
        return "pause"
    check(a != b, "提案原值已等于目标")
    if k in SWITCH:
        return "enable" if b else "pause"
    return "increase" if Decimal(b) > Decimal(a) else "decrease"


def bid_before(before, *, historical=False):
    check(isinstance(before,dict) and set(before)=={"bidTerms"}, "出价提交前只可登记本次计价口径")
    terms=before["bidTerms"]
    check(isinstance(terms,dict) and set(terms)=={"optimizationGoal","pricingBasis","stepFen"}, "出价计价口径字段无效")
    for k in ("optimizationGoal","pricingBasis"):
        v=terms[k]
        check(isinstance(v,str) and v==v.strip() and v.isprintable() and 0<len(v)<=180, "出价计价口径无效")
    integer(terms["stepFen"],"出价步长",1)
    if not historical:
        check(terms["optimizationGoal"] not in ("-","—","未知","待核","未设置","不限") and len(terms["optimizationGoal"])<=80
              and re.fullmatch(r"(?:目标转化出价|目标转化成本|按转化出价|按点击出价|按千次展[现示]出价|o?CP[ACM])",
                               terms["pricingBasis"],re.IGNORECASE), "项目出价的优化目标或计价口径待核")
    return before


def request(raw, read=False):
    check(isinstance(raw, dict), "缺少冻结操作")
    r = {k: key(raw.get(k)) for k in ("sessionId", "key")}
    r.update({k: ident(raw.get(k)) for k in ("accountId", "projectId")})
    kind = raw.get("kind")
    check(isinstance(kind, str) and kind in FIELDS, "不支持的操作类型")
    r.update(kind=kind, source=raw.get("source"), revision=integer(raw.get("revision"), "版本", 1),
             expiresAt=integer(raw.get("expiresAt"), "截止", 1))
    check(raw.get("edition", "standard") == "standard", "版别不在授权范围")
    check("target" in raw and "expected" in raw, "缺少不可变原值或目标值")
    r.update(expected=raw["expected"], target=raw["target"])
    if not (read and kind == "projectSwitch" and r["expected"] is None):
        field_value(kind, r["expected"], before=True)
    field_value(kind, r["target"])
    if kind == "projectSwitch":
        check(r["source"] == "close" and r["target"] is False, "关停仅授权关闭")
        r["closeId"] = key(raw.get("closeId"))
        r["inventoryRevision"] = integer(raw.get("inventoryRevision"),"冻结清单版本",1)
    else:
        check(r["source"] in ("confirm", "auto"), "动作来源未经授权")
        r.update(roundId=key(raw.get("roundId")), proposalDigest=digest(raw.get("proposalDigest")))
    for field, allowed in (("materialId", kind == "materialSwitch"), ("taskId", kind in TASK)):
        if allowed:
            r[field] = ident(raw.get(field))
        else:
            check(raw.get(field) is None, "任务、素材或父项目身份混用")
    if kind=="bid":
        if not read or raw.get("bidTerms") is not None:
            r["bidTerms"]=bid_before({"bidTerms":raw.get("bidTerms")},historical=read)["bidTerms"]
            if not read:
                check(abs(r["target"]-r["expected"])%r["bidTerms"]["stepFen"]==0,"出价变化不符合已授权的步长")
    else:
        check("bidTerms" not in raw,"只有出价可绑定计价口径")
    if kind == "createPremium":
        check(r["source"] == "confirm", "创建须按意图逐笔明确确认")
        r.update(intentId=key(raw.get("intentId")), templateDigest=digest(raw.get("templateDigest")))
        before = raw.get("before")
        check(isinstance(before, dict) and before.get("complete") is True and before.get("accountId") == r["accountId"]
              and before.get("projectId") == r["projectId"], "创建须绑定本户本项目完整的提交前清单")
        ids = before.get("ids")
        check(isinstance(ids, list) and len(ids) <= 20000 and all(ident(i) for i in ids)
              and len(set(ids)) == len(ids), "创建前任务 ID 清单无效")
        r["before"] = {"accountId": r["accountId"], "projectId": r["projectId"], "complete": True, "ids": sorted(ids),
                       "readAt": integer(before.get("readAt"), "前清单时间", 1)}
    if kind=="materialSwitch":
        e=raw.get("assetEvidence",raw.get("evidence"))
        check(read or isinstance(e,dict),"须绑定本户本项目该素材的原始实测证据")
        last=raw.get("lastMaterialDigest")
        if last is not None:
            check(r["source"]=="confirm" and not r["target"] and last==r["proposalDigest"], "最后一个可投素材需逐笔明确确认")
            r["lastMaterialDigest"]=last
        if e is not None:
            check(isinstance(e,dict) and e.get("kind")==kind and all(e.get(k)==r[k] for k in ("accountId","projectId","materialId"))
                  and e.get("observed") is r["expected"], "素材补证的父子对象或实测原值不符")
            count=e.get("enabledCount")
            if count is not None:
                check(integer(count,"可投数量")<=20000,"素材可投数量超出盘点范围")
                check(not (not r["target"] and count<=1) or last and count==1, "最后一个可投素材须另行确认")
            r["assetDigest"]=hashed(e)
        if r["target"]:
            reason=e.get("stopReason") if isinstance(e,dict) else None
            check(isinstance(reason,str) and 0<len(reason.strip())<=200 and reason.isprintable(), "恢复素材须核实原停投原因")
            if e.get("stopReceiptId"):
                r["stopReceiptId"]=key(e["stopReceiptId"])
    if kind in TASK:
        # The task drawer is sampled independently of the performance report.
        # Freeze only evidence for the exact parent, task and current value.
        e = raw.get("assetEvidence",raw.get("evidence"))
        check(isinstance(e, dict) and all(e.get(k) == r[k] for k in ("accountId", "projectId", "taskId"))
              and type(e.get("observed")) == type(r["expected"]) and e["observed"] == r["expected"],
              "溢价任务需要本户同父的两次目标观测")
        refs=e.get("refs")
        check(isinstance(refs,list) and len(refs)==2, "溢价任务需要两次可查的盘点来源")
        if all(isinstance(v,dict) for v in refs):
            for ref in refs:
                check(ref.get("source")=="oceanengine-browser" and all(ref.get(k)==r[k] for k in ("accountId","projectId","taskId"))
                      and integer(ref.get("startedAt"),"读取起点",1)<=integer(ref.get("readAt"),"盘点时间",1),
                      "溢价盘点的来源、户号、父项目或任务不符")
            check(refs[0]["readAt"]<=refs[1]["startedAt"],"溢价盘点不能重叠")
            ats=[v["readAt"] for v in refs]
        else:
            check(all(isinstance(v,str) and 0<len(v)<=300 for v in refs) and refs[0]!=refs[1],"任务盘点须可独立回查")
            ats=e.get("readAts")
        check(isinstance(ats,list) and len(ats)==2 and all(integer(i,"盘点时间",1) for i in ats) and ats[0]<ats[1],
              "缺少两次可区分的任务盘点")
        check(type(e.get("enabled")) is bool, "任务启停状态未知")
        normalized = {k:e[k] for k in ("accountId","projectId","taskId","refs","observed","enabled")}
        normalized["readAts"]=ats
        if kind == "premiumRate":
            check(e.get("pricingMode") == "percent" and rate(e.get("rate")) == r["expected"], "任务百分比计价未核实")
            normalized.update(pricingMode="percent", rate=e["rate"], parentBidFen=integer(e.get("parentBidFen"),"父项目出价",1))
        else:
            check(r["expected"] == e["enabled"], "任务启停观测不一致")
        r["assetEvidence"] = normalized
        r["assetDigest"] = hashed(e)
    derived = direction(r)
    check(raw.get("direction", derived) == derived, "方向与冻结原值和目标不符")
    return r


def validate_grants(policy):
    p = policy or {}
    check(isinstance(p,dict), "策略无效")
    grants = p.get("extraGrants", [])
    check(isinstance(grants, list) and len(grants) <= 5000, "额外授权列表超限")
    seen, budgets = set(), {}
    for g in grants:
        check(isinstance(g, dict), "授权必须是指定对象与方向")
        aid, pid = ident(g.get("accountId")), ident(g.get("projectId"))
        k, d = g.get("kind"), g.get("direction")
        check(isinstance(k,str) and k in FIELDS and k != "projectSwitch" and g.get("edition") == "standard", "额外授权动作或版别无效")
        ds = ("create",) if k == "createPremium" else ("enable","pause") if k in SWITCH else ("increase","decrease")
        check(d in ds and type(g.get("automatic")) is bool, "须明确授权方向和是否自动")
        if k == "createPremium":
            check(not g["automatic"], "创建不可自动提交")
            digest(g.get("templateDigest"))
        integer(g.get("expiresAt"), "授权截止", 1)
        integer(g.get("maxCount"), "次数上限", 1)
        integer(g.get("cooldownSec"), "冷却秒数")
        for name,required in (("materialId",k=="materialSwitch"),("taskId",k in TASK)):
            if required:
                ident(g.get(name))
            else:
                check(g.get(name) is None, "授权含不同种类的子对象")
        identity = (aid,pid,k,child(g),d,g.get("templateDigest"))
        check(identity not in seen, "同一授权重复")
        seen.add(identity)
        if k in MONEY:
            lo = integer(g.get("minFen"), "金额下限")
            hi = integer(g.get("maxFen"), "金额上限",lo)
            integer(g.get("maxDeltaFen"), "单次变动上限",1)
            integer(g.get("maxTotalDeltaFen"), "累计变动上限",1)
            if k == "budget":
                check(budgets.setdefault((aid,pid),(lo,hi)) == (lo,hi), "各方向日预算授权上下界必须一致")
        if k == "premiumRate":
            check(Decimal(rate(g.get("minRate"))) <= Decimal(rate(g.get("maxRate"))), "溢价限值无效")
    a = p.get("budgetAllocation")
    if a is None:
        check(not budgets, "预算操作须明确排期分配")
        return grants, {}
    check(isinstance(a,dict) and isinstance(a.get("accounts"),list) and len(a["accounts"])<=5000, "预算分配无效")
    limits = {}
    for item in a["accounts"]:
        check(isinstance(item,dict),"预算分户无效")
        aid=ident(item.get("accountId"))
        check(aid not in limits, "预算分户重复")
        limits[aid]=integer(item.get("limitFen"), "分户额度")
    check(sum(limits.values()) <= integer(a.get("totalFen"),"排期总额度"), "分户分配超过总额度")
    sums = {}
    for (aid,_),(_,hi) in budgets.items():
        sums[aid]=sums.get(aid,0)+hi
    check(all(aid in limits and n<=limits[aid] for aid,n in sums.items()), "项目授权上限总和超过本户额度")
    return grants, limits


def current_limits(grants):
    out = {}
    for g in grants:
        if g["kind"] in MONEY:
            obj = out.setdefault(g["projectId"],{})
            k, lo, hi = g["kind"], g["minFen"], g["maxFen"]
            old = obj.get(k)
            obj[k]={"min":min(lo,old["min"]) if old else lo,"max":max(hi,old["max"]) if old else hi}
    return out


def _material_rows(rows, key, wanted):
    matches = {}
    if not isinstance(rows, list):
        return matches
    for row in rows:
        material_id = row.get(key) if isinstance(row, dict) else None
        if isinstance(material_id, str) and material_id in wanted:
            # A duplicate is ambiguous, even if both observations agree.
            matches[material_id] = None if material_id in matches else row
    return matches


def raw_points(raw, grants):
    """Narrow independently to configured objects; never promote missing rows to a value."""
    # session.calculate has already checked complete, unique parent project IDs.
    projects={p["id"]:p for p in raw.get("projects",())}
    grants = tuple(grants)
    wanted = defaultdict(set)
    for grant in grants:
        if grant["kind"] == "materialSwitch" and grant["projectId"] in projects:
            wanted[grant["projectId"]].add(grant["materialId"])
    materials = {}
    for project_id, ids in wanted.items():
        project = projects[project_id]
        materials[project_id] = (_material_rows(project.get("materials"), "id", ids),
                                 _material_rows(project.get("controlMaterials"), "materialId", ids))
    out={}
    for g in grants:
        k,pid=g["kind"],g["projectId"]
        p=projects.get(pid)
        if p is None:
            continue
        val=None
        if k in MONEY:
            amount=p.get(k)
            if isinstance(amount,str):
                m=re.fullmatch(r"([0-9]{1,14}|[0-9]{1,3}(?:,[0-9]{3}){1,4})(\.[0-9]{1,2})?\s*元",amount.strip())
                if not m:
                    continue
                amount=m[1].replace(",","")+(m[2] or "")
            elif type(amount) not in (int,float) or amount>=2**46:
                # At this magnitude a JS Number no longer distinguishes adjacent cents.
                continue
            try:
                val=live_inventory.amount(amount)
                if k=="bid":
                    val={"expectedFen":val, "bidTerms":bid_before({"bidTerms":p.get("bidTerms")})["bidTerms"]}
            except ValueError:
                val=None
        elif k=="materialSwitch":
            observed_rows, control_rows = materials[pid]
            material_id = g["materialId"]
            row, m = observed_rows.get(material_id, {}), control_rows.get(material_id, {})
            if row is None or m is None:
                continue
            regular = row.get("switchOn")
            if m:
                if (m.get("accountId")!=raw.get("accountId") or m.get("projectId")!=pid or not raw.get("day")
                        or m.get("day")!=raw["day"] or not raw.get("updated") or m.get("platformTime")!=raw["updated"]
                        or type(m.get("enabled")) is not bool or (type(regular) is bool and regular is not m["enabled"])):
                    continue
                count=m.get("enabledCount")
                if count is not None:
                    if type(count) is not int or not 0<=count<=20000:
                        continue
                    out[point_key(g)+"/enabledCount"]=count
                val=m["enabled"]
            elif type(regular) is bool:
                val=regular
        else:
            # Parent evidence plus a separate dated drawer snapshot or creation checklist.
            val=True if type(p.get("switchOn")) is bool else None
        if val is not None:
            out[point_key(g)] = val
    return out


def point_key(g):
    return "/".join([g["kind"],g["projectId"],child(g)])
