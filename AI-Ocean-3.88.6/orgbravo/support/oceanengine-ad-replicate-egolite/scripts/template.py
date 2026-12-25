#!/usr/bin/env python3
"""从本地实页记录建立模板，或核对另一份实页读回。仅处理本地文件。"""
import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
from collections import Counter, defaultdict
from decimal import Decimal
from pathlib import Path
from urllib.parse import parse_qs, urlsplit


SCHEMA = "oceanengine-ad-template/v1"
DIFF_SCHEMA = "oceanengine-ad-comparison/v1"
STATES = {"known", "empty", "unknown", "not_applicable"}
COVERAGE = {"complete", "partial", "unknown", "not_applicable"}

# Common display names from project and ad forms. Unrecognized rows stay in their observed section.
LABELS = {
    "项目名称": "projectName", "单元名称": "adName", "广告名称": "adName", "项目类型": "projectType",
    "投放账户名称": "accountName", "投放账户 ID": "accountId", "项目 ID": "projectId",
    "广告 ID": "promotionId", "单元 ID": "promotionId", "营销目的": "marketingPurpose",
    "营销场景": "marketingScene", "事件资产名称": "eventAssetName", "投放身份": "identity", "身份授权方式": "identityAuthorization",
    "抖音号": "douyinId", "优化目标": "optimizationGoal", "竞价策略": "bidStrategy",
    "日预算": "budget", "日预算（元）": "budget", "出价": "bid", "出价（元）": "bid",
    "投放时间": "schedule", "投放时段": "timeSlots", "每日投放时长": "dailyDuration",
    "每日投放时长（小时）": "dailyDuration", "定向方式": "targetingMode", "地域划分": "regionDivision",
    "地域类型": "regionType", "已选行政区域": "regions", "性别": "gender", "年龄": "age",
    "自定义人群包": "audiencePackage", "行为兴趣": "interests", "过滤已转化用户": "convertedUsersFilter",
    "过滤自己粉丝": "followerFilter", "网络": "network", "手机价格": "devicePrice",
    "智能定向拓展": "targetingExpansion", "评论管理": "comments", "品牌名称": "brandName",
    "所属类别": "industry", "直播间画面": "liveFootage", "自选素材": "selfSelectedAssets",
    "视频素材（个）": "videoCount", "图文素材（个）": "imageTextCount", "批量素材筛选": "assetListFilter",
    "文案标题（条）": "titleCount", "审核不通过的视频（个）": "rejectedVideoCount",
    "当前主页可见性": "homepageVisibilitySummary", "产品名称": "productName", "产品主图": "productImage",
    "产品卖点": "sellingPoints", "行动号召": "callsToAction", "自定义抖音号昵称": "customNickname",
    "附加创意素材 · 设置组件": "creativeComponents", "项目编辑页": "sourceUrl",
    "单元评论": "adComments", "营销产品": "marketingProduct", "投放载体": "deliveryCarrier",
    "自定义人群": "customAudience", "地域": "regionSelection", "素材形式": "materialType",
    "自动更换高光封面": "autoHighlightCover", "行动号召 · 开启智能生成": "smartCallsToAction",
    "附加创意组件": "creativeComponents", "来源": "adSource",
}
TRACKERS = {"展示": "impression", "有效触点": "touch", "视频播放": "play", "视频播完": "complete", "视频有效播放": "effectivePlay"}
REFERENCE = {
    "accountId", "accountName", "projectId", "promotionId", "sourceUrl", "assetListFilter",
    "rejectedVideoCount", "homepageVisibilitySummary", "videoCount", "titleCount",
}
ID_KEYS = {"accountId", "projectId", "promotionId", "douyinId"}
UNKNOWN_MARKERS = {"未记录", "未读取", "未核实", "未核对", "不可读", "无法读取", "-", "—"}
EMPTY_MARKERS = {"", "未填写", "未添加"}


def ensure(ok, message):
    if not ok:
        raise ValueError(message)


def read_json(path):
    def unique_object(pairs):
        data = {}
        for field, value in pairs:
            ensure(field not in data, "JSON 中有重复的键：" + field)
            data[field] = value
        return data
    with Path(path).open(encoding="utf-8-sig") as stream:
        return json.load(stream, object_pairs_hook=unique_object)


def save_file(path, payload, replace=False):
    """Expose complete files atomically. Concurrent normal saves cannot overwrite each other."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".ocean-", delete=False) as stream:
        tmp = Path(stream.name)
        try:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise
    try:
        if replace:
            os.replace(tmp, path)
        else:
            os.link(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def write_json(path, payload, replace=False):
    data = (json.dumps(payload, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode()
    if path:
        save_file(path, data, replace)
    else:
        sys.stdout.buffer.write(data)


def stable_key(row, section):
    if row.get("key"):
        return row["key"]
    label = row["field"].strip()
    if section == "第三方监测链接" and label in TRACKERS:
        return "tracking." + TRACKERS[label]
    if re.fullmatch(r"已选行政区域[（(]\s*\d+\s*个\s*[）)]", label):
        return "regions"
    return LABELS.get(label, section + "/" + label)


def unclear(value):
    return isinstance(value, str) and value in UNKNOWN_MARKERS


def normalized_field(row, section):
    ensure(isinstance(row, dict) and isinstance(row.get("field"), str) and row["field"].strip(),
           "配置行须有原始字段名 field")
    key = stable_key(row, section)
    ensure(isinstance(key, str) and key.strip(), "字段 key 须为非空字符串")
    value = row.get("value")
    if "state" in row:
        state = row["state"]
    elif value is None or unclear(value):
        state = "unknown"
    elif isinstance(value, str) and value == "不适用":
        state = "not_applicable"
    elif isinstance(value, str) and value in EMPTY_MARKERS:
        state = "empty"
    else:
        state = "known"
    ensure(state in STATES, "未知字段状态 " + str(state))
    ensure(state != "known" or value is not None, "known 缺少实际值：" + key)
    if key in ID_KEYS and state == "known":
        ensure(isinstance(value, str), key + " 须从页面按字符串读取，以免丢位")
    role = row.get("role", "reference" if key in REFERENCE else "config")
    ensure(role in {"config", "reference"}, "未知字段 role：" + str(role))
    return {**row, "key": key, "section": section, "state": state, "role": role}


def as_coverage(value):
    if isinstance(value, dict):
        value = value.get("status", value.get("state"))
    if value is None:
        return "unknown"
    ensure(isinstance(value, str) and value in COVERAGE, "未知的覆盖状态：" + str(value))
    return value


def evidence_name(data):
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if data.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    raise ValueError("主图附件须为 PNG、JPEG 或 WebP 图片")


def local_image(base, given, expected_hash=None):
    image = (base / given).resolve()
    try:
        image.relative_to(base.resolve())
    except ValueError:
        raise ValueError("主图须位于当前采集文件目录内：" + str(given)) from None
    with image.open("rb") as stream:
        data = stream.read(32 * 1024 * 1024 + 1)
    ensure(len(data) <= 32 * 1024 * 1024, "主图超过 32 MiB")
    suffix = evidence_name(data)
    digest = hashlib.sha256(data).hexdigest()
    ensure(not expected_hash or expected_hash == digest, "主图摘要与模板记录不一致：" + str(given))
    relative = "assets/产品主图-" + digest + suffix
    return {"key": "productImagePreview", "path": relative, "sha256": digest, "bytes": len(data)}, data


def enrich_source(source, fields):
    by_key = {f["key"]: f["value"] for f in fields if "value" in f and f["state"] == "known"}
    source = dict(source)
    for dst, src in [("url", "sourceUrl"), ("accountId", "accountId"), ("projectId", "projectId"),
                     ("promotionId", "promotionId"), ("projectName", "projectName")]:
        if src in by_key:
            if dst in ("accountId", "projectId", "promotionId") and source.get(dst):
                ensure(source[dst] == by_key[src], "来源与表单标识冲突：" + dst)
            if not source.get(dst):
                source[dst] = by_key[src]
    mode = source.get("formMode") or "unknown"
    ensure(mode in {"create", "edit", "unknown"}, "formMode 须为 create、edit 或 unknown")
    if source.get("url"):
        url = urlsplit(source["url"])
        params = parse_qs(url.query)
        # A legacy edit URL is unambiguous negative evidence even for older captures.
        # A create-like URL by itself does not prove that a new form actually rendered.
        edit_url = bool(re.search(r"^/ad/web/std/(?:ad|project)/(?:edit|update)(?:/|$)", url.path)
                        or any(v not in ("0", "false") for k in ("is_update", "is_edit", "edit")
                               for v in params.get(k, [])))
        if edit_url:
            ensure(mode != "create", "来源标记为新建，但 URL 是编辑页")
            mode = "edit"
        if "1" in params.get("is_select", []):
            ensure(mode != "create", "父项目选择页不能作为已进入新建单元的证据")
        path_id = re.fullmatch(r"/ad/web/std/ad/update/([0-9]+)/?", url.path)
        if path_id:
            params.setdefault("project_id", [path_id[1]])
        for param, key in [("aadvid", "accountId"), ("project_id", "projectId"), ("promotion_id", "promotionId")]:
            ids = params.get(param)
            if ids:
                ensure(len(set(ids)) == 1 and (not source.get(key) or source[key] == ids[0]),
                       "来源与页面地址的标识冲突：" + key)
                # A query parameter on a new project route can refer to an existing parent or source.
                if not (key == "projectId" and mode == "create" and source.get("level") in {"project", "combined"}):
                    source[key] = ids[0]
    source["formMode"] = mode
    for key in ("accountId", "projectId", "promotionId", "visibleAccountId", "visibleParentProjectId"):
        if source.get(key) is not None:
            ensure(isinstance(source[key], str), "来源 " + key + " 须为字符串")
    return source


def normalize_layer(raw, inherited, base, options):
    source = {**inherited, **(raw.get("source") or {})}
    for name in ("capturedAt", "projectName", "entityName"):
        if raw.get(name):
            source[name] = raw[name]
    if options.get("version"):
        source["version"] = options["version"]
    if options.get("level"):
        source["level"] = options["level"]
    source["version"] = source.get("version") or "unknown"
    key = options.get("level") or raw.get("key") or source.get("level") or "unknown"
    ensure(isinstance(key, str) and key.strip(), "层 key 须为非空字符串")
    source["level"] = source.get("level") or key
    if "fields" in raw:
        ensure(isinstance(raw["fields"], list), "fields 须为数组")
        fields = [normalized_field(row, row.get("section", "")) for row in raw["fields"]]
    else:
        fields = [normalized_field(row, section["name"]) for section in raw.get("sections", [])
                  for row in section["rows"]]
    source = enrich_source(source, fields)
    layer = {"key": key, "source": source, "fields": fields}
    raw_coverage = raw.get("coverage") or {}
    ensure(isinstance(raw_coverage, dict), "coverage 须为对象")
    for name in ("warnings", "problems", "unmapped", "evidence", "coverageDetails"):
        if name in raw:
            layer[name] = raw[name]
    if any(isinstance(c, dict) for c in raw_coverage.values()):
        layer.setdefault("coverageDetails", raw_coverage)
    coverage = {name: as_coverage(value) for name, value in raw_coverage.items()}
    for name in options.get("complete", []):
        coverage[name] = "complete"
    extra_groups = raw.get("assetGroups") or {}
    ensure(isinstance(extra_groups, dict), "assetGroups 须为分组对象")
    groups = dict(extra_groups)
    for name in ("videos", "materials", "images"):
        if name in raw:
            ensure(name not in groups, "重复定义的素材分组：" + name)
            groups[name] = raw[name]
    if raw.get("unidentifiedVideos"):
        unknown = raw["unidentifiedVideos"]
        ensure(isinstance(unknown, list) and all(isinstance(v, dict) and not v.get("id") for v in unknown),
               "unidentifiedVideos 应为缺少 ID 的素材明细数组")
        known = groups.get("videos", [])
        ensure(isinstance(known, list), "videos 须为数组")
        merged = list(known) + [{**v, "id": None} for v in unknown]
        if known:
            positions = [v.get("position") for v in merged]
            if all(type(p) is int for p in positions) and len(set(positions)) == len(positions):
                merged.sort(key=lambda v: v["position"])
            else:
                layer.setdefault("coverageIssues", []).append("已识别和未识别视频分别采集，二者之间的原始顺序未核实")
        groups["videos"] = merged
    for name, items in groups.items():
        ensure(name not in {"fields", "titles"} and isinstance(items, list), "素材组须为独立命名的数组：" + name)
        for asset in items:
            ensure(isinstance(asset, dict), "素材须为对象：" + name)
            if asset.get("id") not in (None, ""):
                ensure(isinstance(asset["id"], str) and re.fullmatch(r"[0-9]+", asset["id"]),
                       "素材 ID 须为十进制字符串：" + str(asset.get("id")))
        if name == "videos":
            layer["videos"] = items
        else:
            layer.setdefault("assetGroups", {})[name] = items
        if any(not a.get("id") for a in items):
            coverage[name] = "partial"
            layer.setdefault("coverageIssues", []).append(f"{name} 有 {sum(not a.get('id') for a in items)} 条素材未读到 ID")
    if "titles" in raw:
        titles = raw["titles"]
        ensure(isinstance(titles, list) and all(isinstance(t, str) for t in titles), "titles 须为原文字符串数组")
        layer["titles"] = titles
    present = {"fields": ("sections" in raw or "fields" in raw), "titles": "titles" in raw,
               "videos": "videos" in groups, **{g: True for g in groups}}
    for name in sorted(set(present) | set(coverage)):
        coverage.setdefault(name, "unknown")
        if coverage[name] == "complete" and not present.get(name):
            coverage[name] = "unknown"
            layer.setdefault("coverageIssues", []).append(name + " 声明完整但未读到明细")
        if coverage[name] == "not_applicable":
            items = fields if name == "fields" else layer.get("titles", []) if name == "titles" else groups.get(name, [])
            ensure(not items, name + " 有实测数据却标为不适用")
    # A page counter and a rendered list can diverge (lazy rendering, truncation or pagination).
    for name, counter_key in (("titles", "titleCount"), ("videos", "videoCount")):
        for f in fields:
            if f["key"] == counter_key and f["state"] == "known" and name in layer:
                amount = str(f.get("value", ""))
                if re.fullmatch(r"[0-9]+", amount) and int(amount) != len(layer[name]):
                    coverage[name] = "partial"
                    layer.setdefault("coverageIssues", []).append(
                        f"{name} 页面显示 {amount}，读到 {len(layer[name])}")
    layer["coverage"] = coverage
    if "coverageIssues" in raw:
        prior = raw["coverageIssues"] if isinstance(raw["coverageIssues"], list) else [raw["coverageIssues"]]
        layer["coverageIssues"] = list(dict.fromkeys(prior + layer.get("coverageIssues", [])))
    attachments = []
    if base is None:
        ensure(not raw.get("cardImage") and not raw.get("attachments"), "内联采集不读取文件附件，请只提供平台素材 ID")
    if raw.get("cardImage"):
        attachments.append(local_image(base, raw["cardImage"]))
    for asset in raw.get("attachments", []):
        ensure(asset.get("key") == "productImagePreview", "未知附件类型：" + str(asset.get("key")))
        attachments.append(local_image(base, asset["path"], asset.get("sha256")))
    if attachments:
        layer["attachments"] = [info for info, _ in attachments]
    return layer, attachments


def read_layers(paths, options=None, *, allow_mixed_targets=False):
    return record_layers([(read_json(path), Path(path).parent) for path in paths], options,
                         allow_mixed_targets=allow_mixed_targets)


def record_layers(records, options=None, *, allow_mixed_targets=False):
    options = options or {}
    layers, attachments = [], {}
    title = None
    for raw, base in records:
        ensure(isinstance(raw, dict), "采集记录须为 JSON 对象")
        if "schema" in raw and "layers" in raw:
            ensure(raw["schema"] == SCHEMA, "不支持的模板 schema：" + str(raw["schema"]))
        local_layers = raw.get("layers", [raw])
        ensure(isinstance(local_layers, list) and local_layers, "至少需要一个采集层")
        if options.get("level"):
            ensure(len(records) == len(local_layers) == 1, "--level 仅能覆盖单页的层")
        inherited = dict(raw.get("source") or {})
        if raw.get("capturedAt"):
            inherited.setdefault("capturedAt", raw["capturedAt"])
        for entry in local_layers:
            layer, files = normalize_layer(entry, inherited, base, options)
            layers.append(layer)
            for info, data in files:
                attachments[info["path"]] = data
        title = title or raw.get("name") or raw.get("projectName")
    ensure(len({l["key"] for l in layers}) == len(layers), "输入中有同名层。为独立单元设置不同的明确 key")
    if not allow_mixed_targets:
        for field in ("accountId", "projectId"):
            ids = {l["source"][field] for l in layers if l["source"].get(field)}
            ensure(len(ids) <= 1, "不能将不同" + field + "的表单拼成同一个广告模板")
    title = title or layers[0]["source"].get("projectName") or "广告配置"
    return {"schema": SCHEMA, "name": title, "layers": layers}, attachments


def groups(layer):
    result = dict(layer.get("assetGroups") or {})
    if "videos" in layer:
        result["videos"] = layer["videos"]
    return result


def indexed(items, key):
    table = defaultdict(list)
    for pos, entry in enumerate(items, 1):
        table[key(entry)].append((pos, entry))
    return table


def missing(limits):
    return "missing" if limits == "complete" else "unknown"


def equivalent(a, b, key):
    if key in ("budget", "bid", "dailyDuration", "videoCount", "titleCount", "imageTextCount"):
        amounts = []
        for value in (a, b):
            s = str(value).strip()
            if not re.fullmatch(r"[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?", s):
                break
            amounts.append(Decimal(s.replace(",", "")))
        if len(amounts) == 2:
            return amounts[0] == amounts[1]
    if key in ("regions", "age"):
        def tokens(value):
            if isinstance(value, str):
                value = re.split(r"[、,，\n]", value)
            return sorted(t.strip() for t in value) if isinstance(value, list) and all(isinstance(t, str) for t in value) else value
        return tokens(a) == tokens(b)
    if isinstance(a, bool) or isinstance(b, bool):
        return type(a) is type(b) and a == b
    return a == b


def compare_fields(left, right, emit):
    li = indexed(left.get("fields", []), lambda r: r["key"])
    ri = indexed(right.get("fields", []), lambda r: r["key"])
    rows = []
    legacy_project = all(layer.get("source", {}).get("version") == "legacy" and
                         layer["source"].get("level") == "project" for layer in (left, right))
    wecom_labels = ("微信-添加企业微信", "微信_添加企业微信")
    for key in dict.fromkeys([*li, *ri]):
        a, b = [v for _, v in li.get(key, ())], [v for _, v in ri.get(key, ())]
        observed = (a or b)[0]
        basis = None
        if len(a) > 1 or len(b) > 1:
            status = "duplicate"
        elif not a:
            status = "extra" if left["coverage"].get("fields") == "complete" else "unknown"
        elif not b:
            status = missing(right["coverage"].get("fields"))
        elif "unknown" in (a[0]["state"], b[0]["state"]):
            status = "unknown"
        elif a[0]["state"] != b[0]["state"]:
            status = "different"
        elif a[0]["state"] == "not_applicable":
            status = "not_applicable"
        elif a[0]["state"] == "empty":
            status = "matched"
        elif (legacy_project and key == "optimizationGoal" and a[0].get("value") != b[0].get("value")
              and all(f.get("value") in wecom_labels for f in (a[0], b[0]))):
            status = "matched"
            basis = "旧版项目的「微信-添加企业微信」和「微信_添加企业微信」是已核实的显示别名，事件资产名称独立核对。"
        else:
            status = "matched" if equivalent(a[0].get("value"), b[0].get("value"), key) else "different"
        detail = {"key": key, "field": observed["field"], "role": observed["role"],
                  "status": status, "expected": a, "actual": b}
        if basis:
            detail["comparisonNote"] = basis
            events = [table.get("eventAssetName", []) for table in (li, ri)]
            if not all(len(entries) == 1 and entries[0][1]["state"] == "known"
                       and isinstance(entries[0][1].get("value"), str) and entries[0][1]["value"].strip()
                       for entries in events):
                detail["eventAssetNameStatus"] = "unknown"
                emit("unknown")
        rows.append(detail)
        emit(status, observed["role"] == "config" or key == "eventAssetName")
    return rows


def coverage_result(lim, actual, emit):
    if lim == actual == "not_applicable":
        status = "not_applicable"
    elif "not_applicable" in (lim, actual) and "unknown" not in (lim, actual):
        status = "different"
    elif lim == actual == "complete":
        status = "matched"
    else:
        status = "unknown"
    emit(status)
    return {"expected": lim, "actual": actual, "status": status}


def compare_items(left, right, name, coverage, emit):
    title_mode = name == "titles"
    a = left.get("titles", []) if title_mode else groups(left).get(name, [])
    b = right.get("titles", []) if title_mode else groups(right).get(name, [])
    get_key = (lambda s: s) if title_mode else (lambda v: v.get("id") or None)
    ia, ib = indexed(a, get_key), indexed(b, get_key)
    rows, duplicates = [], []
    unidentified = {"expected": [], "actual": []}
    for key in dict.fromkeys([*ia, *ib]):
        expected, actual = ia.get(key, []), ib.get(key, [])
        if key is None or key == "":
            for side, entries in (("expected", expected), ("actual", actual)):
                for pos, entry in entries:
                    unidentified[side].append({"position": pos, "entry": entry})
                    emit("unknown")
            continue
        if not expected:
            status = "extra" if coverage["expected"] == "complete" else "unknown"
        elif not actual:
            status = missing(coverage["actual"])
        elif len(expected) != len(actual):
            status = "different"
        else:
            status = "matched"
        if len(expected) > 1 or len(actual) > 1:
            duplicates.append({"value": key, "expectedCount": len(expected), "actualCount": len(actual)})
            # Repeated title text can be deliberate. A repeated material ID makes row-level matching ambiguous.
            emit("duplicate", not title_mode or len(expected) != len(actual))
        row = {"text" if title_mode else "id": key, "status": status,
               "expectedPositions": [p for p, _ in expected], "actualPositions": [p for p, _ in actual]}
        if not title_mode:
            row["expected"] = [v for _, v in expected]
            row["actual"] = [v for _, v in actual]
            if len(expected) == len(actual) == 1:
                asset, target = expected[0][1], actual[0][1]
                detail = {}
                for prop in dict.fromkeys([*asset, *target]):
                    if prop == "id":
                        continue
                    x, y = asset.get(prop), target.get(prop)
                    if prop not in asset or prop not in target or x is None or y is None:
                        tag = "unknown"
                    elif prop == "visibility" and (x in ("", "-", "—") or y in ("", "-", "—")):
                        tag = "unknown"
                    else:
                        tag = "matched" if x == y else "different"
                    detail[prop] = tag
                    emit(tag, prop == "visibility")
                row["properties"] = detail
        rows.append(row)
        emit(status)
    ai, bi = list(map(get_key, a)), list(map(get_key, b))
    order = "unknown"
    if coverage["status"] == "matched" and Counter(ai) == Counter(bi):
        order = "matched" if ai == bi else "reordered"
        if order == "reordered":
            emit(order, title_mode)
    return {"coverage": coverage, "expectedCount": len(a), "actualCount": len(b), "order": order,
            "duplicates": duplicates, "unidentified": unidentified, "items": rows}


def identity_check(stated, visible, verified):
    if stated and visible and stated != visible:
        return "different"
    return "matched" if stated and stated == visible and verified is True else "unknown"


def draft_evidence(source, original, emit):
    mode = source.get("formMode", "unknown")
    mode_status = {"create": "matched", "edit": "different"}.get(mode, "unknown")
    account = identity_check(source.get("accountId"), source.get("visibleAccountId"), source.get("accountIdVerified"))
    emit(mode_status)
    emit(account)
    proof = {"formMode": mode, "formModeStatus": mode_status, "accountStatus": account}
    id_field = "promotionId" if source.get("level") == "ad" else "projectId"
    if source.get(id_field) and source[id_field] == original.get(id_field):
        proof["sameObjectAsSource"] = id_field
        emit("different")
    return proof


def legacy_parent_links(expected, actual, target_parent):
    """Keep a standalone test under an existing project distinct from a new project and its child."""
    projects = [l for l in expected if l["source"].get("version") == "legacy" and l["source"].get("level") == "project"]
    ads = [l for l in expected if l["source"].get("version") == "legacy" and l["source"].get("level") == "ad"]
    links = []
    for ad in ads:
        child = actual.get(ad["key"], {}).get("source", {})
        child_id = child.get("projectId")
        visible = child.get("visibleParentProjectId")
        parent_check = identity_check(child_id, visible, child.get("parentProjectIdVerified"))
        link = {"adLayer": ad["key"], "unitParentId": child_id, "visibleParentId": visible,
                "unitParentStatus": parent_check}
        if target_parent:
            link["requestedExistingParentId"] = target_parent
            link["existingParentStatus"] = (parent_check if parent_check != "matched" else
                                            "matched" if child_id == target_parent else "different")
        if not projects:
            link.update(scope="unit_under_existing_project", status=link.get("existingParentStatus", "unknown"))
            if not target_parent:
                link["reason"] = "独立单元测试尚未指定应归属的目标父项目"
        elif len(projects) != 1:
            link.update(scope="new_project_and_unit", status="unknown", reason="无法唯一确定需要关联的项目层")
        else:
            pkey = projects[0]["key"]
            parent = actual.get(pkey, {}).get("source", {})
            project_id = parent.get("projectId")
            link.update(scope="new_project_and_unit", projectLayer=pkey, targetProjectId=project_id)
            if parent_check == "different":
                link.update(status="different", reason="单元页面可见父项目 ID 与来源定位冲突")
            elif project_id and child_id and project_id != child_id:
                link.update(status="different", reason="单元所归属的父项目与本次目标项目不同")
            elif parent.get("accountId") and child.get("accountId") and parent["accountId"] != child["accountId"]:
                link.update(status="different", reason="项目与单元的目标账户不同")
            elif not project_id:
                link.update(status="unknown", reason="目标项目没有已核实的 ID，无法证明单元属于该新项目")
            elif parent_check != "matched":
                link.update(status="unknown", reason="尚未在目标单元核实其可见父项目 ID")
            elif not parent.get("accountId") or not child.get("accountId"):
                link.update(status="unknown", reason="尚未核实两层的共同账户")
            else:
                link["status"] = "matched"
        links.append(link)
    return links


def verdict(blocking):
    return "differences" if set(blocking) - {"unknown"} else "unverified" if blocking else "matched"


def product_image_ids(layer):
    images = [f for f in layer.get("fields", []) if f["key"] == "productImage"]
    if len(images) != 1 or images[0]["state"] != "known" or not isinstance(images[0].get("value"), str):
        return None
    ids = images[0]["value"].split("、")
    return ids if all(re.fullmatch(r"tos-[A-Za-z0-9_-]+/[A-Za-z0-9_-]{16,}", value) for value in ids) else None


def compare(expected, actual, *, content_only=False, target_parent=None):
    result = {"schema": DIFF_SCHEMA, "templateName": expected["name"],
              "mode": "content_only" if content_only else "replication", "layers": []}
    stats, blocking = Counter(), Counter()

    def emit(status, required=True):
        stats[status] += 1
        if required and status not in ("matched", "not_applicable"):
            blocking[status] += 1

    lhs = {l["key"]: l for l in expected["layers"]}
    rhs = {l["key"]: l for l in actual["layers"]}
    for key in dict.fromkeys([*lhs, *rhs]):
        previous = blocking.copy()
        left = lhs.get(key, {"coverage": {}})
        right = rhs.get(key, {"coverage": {}})
        status = "matched" if key in lhs and key in rhs else ("missing" if key in lhs else "extra")
        emit(status)
        out = {"key": key, "presence": status, "expectedSource": left.get("source"), "actualSource": right.get("source")}
        if not content_only and key in rhs:
            out["targetForm"] = draft_evidence(right["source"], left.get("source", {}), emit)
        if key == "unknown" or any(l.get("source", {}).get("version") == "unknown" for l in (left, right)):
            out["identifiedScope"] = "unknown"
            emit("unknown")
        if key in lhs and key in rhs:
            for part in ("level", "version"):
                a, b = left["source"].get(part), right["source"].get(part)
                if a != b:
                    out.setdefault("scopeDifferences", {})[part] = {"expected": a, "actual": b}
                    emit("unknown")
        areas = dict.fromkeys(["fields", "titles", "videos", *left["coverage"], *right["coverage"],
                               *groups(left), *groups(right)])
        bounds = {name: coverage_result(left["coverage"].get(name, "unknown"),
                                        right["coverage"].get(name, "unknown"), emit) for name in areas}
        out["fieldCoverage"] = bounds.pop("fields")
        out["fields"] = compare_fields(left, right, emit)
        out["collections"] = {g: compare_items(left, right, g, cov, emit) for g, cov in bounds.items()}
        if left.get("attachments") or right.get("attachments"):
            a = [i["sha256"] for i in left.get("attachments", [])]
            b = [i["sha256"] for i in right.get("attachments", [])]
            s = "matched" if a == b else ("unknown" if not a or not b else "different")
            out["productImagePreview"] = {"status": s, "expectedHashes": a, "actualHashes": b}
            expected_images, actual_images = product_image_ids(left), product_image_ids(right)
            has_asset_ids = expected_images is not None and actual_images is not None
            if has_asset_ids:
                out["productImagePreview"].update(role="reference", identityBasis="productImage",
                                                  assetStatus="matched" if expected_images == actual_images else "different")
            # The field comparison already tests both platform keys. A different or absent
            # screenshot then concerns the local visual reference only.
            emit("unknown" if s == "different" else s, not has_asset_ids)
        if left.get("unmapped") or right.get("unmapped"):
            out["unmapped"] = {"expected": left.get("unmapped"), "actual": right.get("unmapped")}
            emit("unknown")
        for name in ("problems", "coverageIssues"):
            if left.get(name) or right.get(name):
                out[name] = {"expected": left.get(name), "actual": right.get(name)}
                emit("unknown")
        if key in lhs and key in rhs and not out["fields"] and not any(v["items"] for v in out["collections"].values()):
            out["noComparableItems"] = True
            emit("unknown")
        out["status"] = verdict(blocking - previous) if status == "matched" else status
        result["layers"].append(out)
    if not content_only:
        links = legacy_parent_links(expected["layers"], rhs, target_parent)
        if links:
            result["parentLinks"] = links
        for link in links:
            emit(link["status"])
            if "existingParentStatus" in link and link["scope"] == "new_project_and_unit":
                emit(link["existingParentStatus"])
    result["status"] = verdict(blocking)
    result["replicationVerified"] = not content_only and result["status"] == "matched"
    result["counts"] = dict(stats)
    result["blockingCounts"] = dict(blocking)
    return result


def apply_overrides(template, path):
    return override_values(template, read_json(path))


def override_values(template, overrides):
    ensure(isinstance(overrides, dict), "覆盖文件须为 {层 key: {字段 key: 目标值}}")
    layers = {layer["key"]: layer for layer in template["layers"]}
    for scope, changes in overrides.items():
        ensure(scope in layers and isinstance(changes, dict), "覆盖未找到层：" + str(scope))
        layer = layers[scope]
        fields = indexed(layer["fields"], lambda row: row["key"])
        for key, value in changes.items():
            if key == "titles":
                ensure(isinstance(value, list) and all(isinstance(t, str) for t in value), "标题覆盖须为原文数组")
                layer["titles"] = value
                layer["coverage"]["titles"] = "complete"
            else:
                matches = fields.get(key, [])
                ensure(len(matches) == 1 and matches[0][1]["role"] == "config", "覆盖字段不唯一、不可配置或缺失：" + key)
                target = matches[0][1]
                ensure(value is not None, "覆盖空值请明确使用空字符串：" + key)
                target.update(value=value, state="empty" if value == "" else "known")
    return overrides


def inline_packet(payload):
    """Dashboard bridge. Input is a bounded JSON packet, with no file or browser capabilities."""
    captures = payload.get("captures")
    ensure(isinstance(captures, list) and 1 <= len(captures) <= 16, "须提供 1 至 16 份表单采集记录")
    operation = payload.get("operation")
    ensure(operation in ("learn", "inspect", "diff"), "不支持的内联操作")
    record, _ = record_layers([(c, None) for c in captures], allow_mixed_targets=operation != "learn")
    if operation != "diff":
        if payload.get("name"):
            record["name"] = payload["name"]
        return record
    template = payload["template"]
    ensure(template.get("schema") == SCHEMA and template.get("layers"), "需要已学习的模板")
    overrides = override_values(template, payload.get("overrides", {}))
    parent_key = payload.get("legacyParentKey")
    parent_status = None
    if parent_key is not None:
        parent_layers = [layer for layer in template["layers"] if layer["key"] == parent_key]
        ensure(len(parent_layers) == 1 and parent_layers[0]["source"].get("version") == "legacy" and
               parent_layers[0]["source"].get("level") == "project", "恢复需要唯一旧版父项目模板")
        observed_parent = [layer for layer in record["layers"] if layer["key"] == parent_key]
        if observed_parent:
            parent_status = compare({**template, "layers": parent_layers},
                                    {**record, "layers": observed_parent}, content_only=True)["status"]
        # The caller validates and persists this saved parent before returning the child report.
        template = {**template, "layers": [layer for layer in template["layers"] if layer["key"] != parent_key]}
        record = {**record, "layers": [layer for layer in record["layers"] if layer["key"] != parent_key]}
    report = compare(template, record, content_only=payload.get("contentOnly") is True,
                     target_parent=payload.get("targetParentId"))
    report["targetOverrides"] = overrides
    if parent_key is not None:
        report["legacyParentStatus"] = parent_status
    return report


def run(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    sub.add_parser("packet", help="从标准输入处理看板的内联表单记录，禁止文件附件")
    learn = sub.add_parser("learn", help="从一份或多份实页记录生成本地模板")
    learn.add_argument("--input", type=Path, action="append", required=True)
    learn.add_argument("--out", type=Path, required=True)
    learn.add_argument("--name")
    learn.add_argument("--level", help="单页缺少来源层时补充，例如 combined、project、ad")
    learn.add_argument("--version", help="实页已确认的版本，例如 zhiqing、legacy")
    learn.add_argument("--complete", default="", help="已人工或程序核实覆盖完整的集合，以逗号分隔")
    learn.add_argument("--replace", action="store_true", help="覆盖明确指定的已有模板文件")
    diff = sub.add_parser("diff", help="比较模板与目标表单的实际读回")
    diff.add_argument("--template", type=Path, required=True)
    diff.add_argument("--actual", type=Path, action="append", required=True)
    diff.add_argument("--overrides", type=Path, help="本次明确覆盖的目标值，以层和字段 key 定位")
    diff.add_argument("--content-only", action="store_true", help="仅核对两份记录的内容，不证明新建或父子关联")
    diff.add_argument("--target-parent-id", help="用户指定的既有项目 ID，用于核对单元的独立界面测试")
    diff.add_argument("--out", type=Path, help="保存完整 JSON 报告，省略时写入标准输出")
    diff.add_argument("--replace", action="store_true", help="覆盖明确指定的已有差异报告")
    args = parser.parse_args(argv)
    if args.action == "packet":
        data = sys.stdin.buffer.read(2 * 1024 * 1024 + 1)
        ensure(len(data) <= 2 * 1024 * 1024, "内联记录超过大小限制")
        write_json(None, inline_packet(json.loads(data)))
        return 0
    if args.action == "learn":
        options = {"level": args.level, "version": args.version,
                   "complete": [s.strip() for s in args.complete.split(",") if s.strip()]}
        template, attachments = read_layers(args.input, options)
        if args.name:
            template["name"] = args.name
        ensure(not args.out.exists() or args.replace, "输出已存在：" + str(args.out))
        for rel, data in attachments.items():
            dest = args.out.parent / rel
            try:
                save_file(dest, data)
            except FileExistsError:
                ensure(dest.read_bytes() == data, "目标目录内已有不同的同名主图：" + str(dest))
        write_json(args.out, template, args.replace)
        print(args.out.resolve())
        return 0
    template, _ = read_layers([args.template])
    if args.target_parent_id is not None:
        ensure(not args.content_only and re.fullmatch(r"[0-9]+", args.target_parent_id),
               "--target-parent-id 仅用于复刻核对，且必须是完整十进制 ID")
        ensure(any(l["source"].get("version") == "legacy" and l["source"].get("level") == "ad"
                   for l in template["layers"]), "--target-parent-id 需配合包含旧版单元层的模板")
    actual, _ = read_layers(args.actual, allow_mixed_targets=True)
    overrides = apply_overrides(template, args.overrides) if args.overrides else None
    report = compare(template, actual, content_only=args.content_only, target_parent=args.target_parent_id)
    if overrides is not None:
        report["targetOverrides"] = overrides
    write_json(args.out, report, args.replace)
    if args.out:
        print(report["status"], args.out.resolve())
    return 0 if report["status"] == "matched" else 2


if __name__ == "__main__":
    try:
        sys.exit(run())
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as exc:
        print("模板处理失败：" + str(exc), file=sys.stderr)
        sys.exit(1)
