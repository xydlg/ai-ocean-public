import json
import re
import sys
from collections import Counter, defaultdict


def peaks(times):
    ordered = sorted(times)
    result = {}
    for label, width in (("1s", 1000), ("60s", 60_000), ("24h", 86_400_000)):
        left = maximum = 0
        for right, stamp in enumerate(ordered):
            while stamp - ordered[left] >= width:
                left += 1
            maximum = max(maximum, right - left + 1)
        result[label] = maximum
    return result


def summarize(lines):
    seen = set()
    counts = defaultdict(Counter)
    times = defaultdict(list)
    repeated = 0
    for line in lines:
        if 'oceanTraffic' not in line:
            continue
        payload = line[line.find('{"type":"oceanTraffic"'):] if '{"type":"oceanTraffic"' in line else line
        item = json.loads(payload)
        if item.get("type") != "oceanTraffic":
            continue
        source, tenant, service = (item[k] for k in ("source", "tenant", "service"))
        if not re.fullmatch("[0-9a-f]{16}", source) or tenant not in ("orgbravo", "orgalpha") or service not in ("control", "query", "material"):
            raise ValueError("无效服务标识")
        for event in item["events"]:
            seq, path, at, outbound = (event[k] for k in ("n", "path", "at", "outbound"))
            if (type(seq) is not int or seq <= 0 or type(at) is not int or at < 0 or type(outbound) is not bool
                    or not re.fullmatch(r"other|(?:[a-z0-9_.-]{1,40}/){2,12}", path)):
                raise ValueError("无效流量事件")
            key = source, seq
            if key in seen:
                repeated += 1
                continue
            seen.add(key)
            for name in ("all", tenant, tenant+" "+service, path, tenant+" "+path, tenant+" "+service+" "+path):
                counter = counts[name]
                if not outbound:
                    counter["localReject"] += 1
                    continue
                counter["sent"] += 1
                counter["retry"] += event.get("attempt") == 2
                counter["limited"] += event.get("code") in (429, 40100, 40110, 40130)
                counter["failed"] += bool(event.get("errorKind"))
                times[name].append(at)
    return {"duplicateEvents": repeated, "groups": {key: {**counts[key], "peaks": peaks(times[key])} for key in sorted(counts)}}


if __name__ == "__main__":
    print(json.dumps(summarize(sys.stdin), ensure_ascii=False, indent=2))
