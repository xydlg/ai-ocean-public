"""Read-only administrator health report. Run with /usr/bin/python3 -ISB as root."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "oauth"))
import core
from applications import require_application

CONF = Path("/etc/oceanengine-core")
STATE = Path("/var/lib/private")
LIMIT = 1024 * 1024
ACTIONS = {
    "configuration": "核对企业应用、选定授权、续期所有权及授权人登记配置。",
    "credentials": "核对所选授权及服务用户对私有状态目录的权限。",
    "busy": "续期或维护正在持锁，稍后重新查询。",
    "retry": "等待下一次自动重试，若持续失败，核对与平台的连接。",
    "rate_limited": "等待限频退避结束后观察下一次定时检查。",
    "uncertain": "暂停人工重发，核实权威新凭据，无法确认时重新授权。",
    "provider_rejected": "核对平台拒绝原因及授权状态，确认撤权后重新授权。",
    "reauthorize": "核验可用的新授权，缺少有效授权时请授权人重新授权。",
    "pending_publication": "检查磁盘、权限和本地恢复记录，保留记录供定时任务补写。",
    "delivery": "核对选定授权的访问凭据交付与到期时间。",
    "check_stale": "核对续期定时器、最近一次运行和交付心跳。",
    "expiry_warning": "核对临近到期凭据的最近一次换发结果。",
    "timer_inactive": "核对对应 systemd 定时器是否已启用且处于活动状态。",
    "unit_inactive": "检查对应的查询、路由或凭据交付服务。",
    "renewal_conflict": "检查本企业的旧续期服务和定时器，确认只有一个续期任务持有写入权。",
    "job_failed": "核对最近一次任务退出状态与恢复记录。",
    "status_stale": "核对健康检查定时器是否按期执行。",
    "directory_incomplete": "核对企业开户主体查询和目录异常项计数。",
    "directory_throttled": "等待目录查询限频退避后重查。",
    "directory_unavailable": "核对目录分类所依赖的平台接口与运行日志。",
    "collection_failed": "核对读取权限、systemd 和 journal 可用性后重查。",
}


def require(value):
    if not value:
        raise ValueError("invalid local evidence")


def instant(ms):
    require(type(ms) is int and 0 < ms <= core.MAX_TIMESTAMP_MS)
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat(timespec="seconds")


def grant_time(record, key, now):
    value = record.get(key)
    if value is None:
        return None
    ms = int(core.r.checked_time(value).timestamp() * 1000)
    require(ms <= now + 60_000)
    return instant(ms)


@contextmanager
def directory(path, owner, *, parent=None, private=True, lock=False):
    # Only compile-time absolute parents and validated single-component names
    # reach open(). Pin each administrator/service-owned directory by descriptor.
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        st = os.fstat(fd)
        require(owner is None or st.st_uid == owner)
        require(not st.st_mode & (0o077 if private else 0o022))
        if lock:
            fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        yield fd
    finally:
        os.close(fd)


def read_file(parent, name, owner):
    fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=parent)
    with os.fdopen(fd, "rb") as stream:
        st = os.fstat(fd)
        require(stat.S_ISREG(st.st_mode) and st.st_uid == owner and st.st_nlink == 1
                and not st.st_mode & 0o077 and 0 < st.st_size <= LIMIT)
        data = stream.read(st.st_size + 1)
        require(len(data) == st.st_size)
        return data


def record(parent, name, owner):
    result = json.loads(read_file(parent, name, owner), object_pairs_hook=core.r.unique_keys)
    require(isinstance(result, dict))
    return result


def config(parent, tenant, owner):
    keep = {"OE_TENANT", "OE_APP_ID", "OE_SELECTED_GRANT", "OE_VERIFIED_GRANT", "OE_AUTHORIZED_PRINCIPAL"}
    values = {}
    for line in read_file(parent, "app.env", owner).decode().splitlines():
        key, sep, val = line.partition("=")
        if key in keep:
            require(sep and key not in values)
            values[key] = val
    app = require_application(tenant, values["OE_APP_ID"])
    name = values["OE_SELECTED_GRANT"]
    require(values.get("OE_TENANT") == tenant and core.r.GRANT_NAME.fullmatch(name))
    registered = "OE_VERIFIED_GRANT" in values or "OE_AUTHORIZED_PRINCIPAL" in values
    if registered:
        require(values.get("OE_VERIFIED_GRANT") == name and
                re.fullmatch(r"[0-9a-f]{64}", values.get("OE_AUTHORIZED_PRINCIPAL", "")))
    marker = os.stat("owns-renewal", dir_fd=parent, follow_symlinks=False)
    require(stat.S_ISREG(marker.st_mode) and marker.st_uid == owner and marker.st_nlink == 1
            and not marker.st_mode & 0o022)
    return app, name, registered


def journal(fd, owner, name, grant):
    digest = core.r.fingerprint(grant["refresh_token"])
    result = None
    with os.scandir(fd) as entries:
        journals = 0
        for count, entry in enumerate(entries, 1):
            require(count <= 100000)
            if entry.name == "spent-" + digest:
                return {"issue": "reauthorize"}
            if not core.r.GRANT_NAME.fullmatch(entry.name):
                continue
            journals += 1
            require(journals <= 256)
            data = record(fd, entry.name, owner)
            state = data["state"]
            destination = data.get("fields", {}).get("refresh_token")
            if entry.name[:-5] != digest and name not in data.get("members", ()) and destination != grant["refresh_token"]:
                continue
            require(result is None and str(data.get("app_id", grant["app_id"])) == str(grant["app_id"]))
            issue = {"ready": "pending_publication", "blocked": "provider_rejected",
                     "sending": "uncertain", "uncertain": "uncertain", "retry": "retry"}[state]
            result = {"issue": issue}
            code = data.get("code")
            if type(code) is int and 0 <= code <= 999999:
                result["provider_code"] = code
            if state == "blocked" and code in (40103, 40107) and data.get("reason") == "refresh_invalid":
                result["issue"] = "reauthorize"
            if state == "retry":
                if code == 40100 or data.get("reason") == "http_429":
                    result["issue"] = "rate_limited"
                elif code is not None:
                    result["issue"] = "uncertain"
                require(type(data["attempt"]) is int and 1 <= data["attempt"] <= 5)
                if result["issue"] != "uncertain":
                    result.update(attempt=data["attempt"], retry_after=instant(data["after"]))
    return result


def inspect_grant(out, state, name, app, now):
    issues = out["issues"]
    owner = os.fstat(state).st_uid
    grant = record(state, name, owner)
    core.checked_pair(grant)
    require(core.r.matches_application(grant, app))
    last = grant.get("last_refresh_result")
    require(last is None or last in ("renewed", "extended", "unchanged", "expiry_updated"))
    checked = grant_time(grant, "refresh_checked_at", now)
    rotated = grant_time(grant, "last_rotated_at", now)
    if last == "renewed" and checked and grant.get("refreshed_at") == grant.get("refresh_checked_at"):
        rotated = checked
    out.update(last_rotation_at=rotated, last_platform_check_at=checked, last_platform_result=last)
    deadlines = []
    for key in ("access", "refresh"):
        deadline = grant[key + "_token_expires_at"]
        out[key + "_expires_at"] = instant(deadline)
        out[key + "_minutes"] = (deadline - now) // 60_000
        deadlines.append(deadline)
    if deadlines[1] <= now:
        issues.append("reauthorize")
    if min(deadlines) < now + 30 * 60_000:
        issues.append("expiry_warning")
    try:
        with directory(".renewal", owner, parent=state) as folder:
            pending = journal(folder, owner, name, grant)
        if pending:
            out["recovery"] = pending
            issues.append(pending["issue"])
    except FileNotFoundError:
        # A missing journal file inside an existing directory is ambiguous.
        try:
            os.stat(".renewal", dir_fd=state, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise

    try:
        heart = record(state, ".checked", owner)
        ts = heart["checked_ms"]
        require(heart["selected"] == name and type(ts) is int and 0 < ts <= now)
        out["last_successful_check_at"] = instant(ts)
        if now - ts > core.MAX_AGE:
            issues.append("check_stale")
    except (ValueError, KeyError, OSError):
        issues.append("check_stale")
    try:
        with directory(".delivery", owner, parent=state) as folder:
            out["delivered"] = record(folder, "current.json", owner) == core.projection(grant, now)
    except (ValueError, OSError):
        out["delivered"] = False
    if not out["delivered"]:
        issues.append("delivery")


def credentials(out, tenant, now, config_root=CONF, state_root=STATE, admin=0):
    with directory(config_root, admin, private=False) as cfg, directory(tenant, admin, parent=cfg, private=False, lock=True) as tenant_cfg:
        try:
            app, name, registered = config(tenant_cfg, tenant, admin)
        except (ValueError, KeyError, OSError):
            out["issues"].append("configuration")
            return
        out["identity_registration"] = "registered" if registered else "unregistered"
        with directory(state_root, admin, private=False) as base:
            with directory("oceanengine-" + tenant, None, parent=base, lock=True) as state:
                inspect_grant(out, state, name, app, now)


def command(*args):
    return subprocess.run(args, check=True, capture_output=True, text=True, timeout=8,
                          env={"LANG": "C", "PATH": "/usr/bin:/bin"}).stdout


def units(out, tenant):
    legacy = {"orgalpha": "ads-daily-orgalpha-refresh", "orgbravo": "ads-daily-refresh"}[tenant]
    names = ["oe-company-router.service", "oe-company@" + tenant + ".service",
             "oe-core-grant-" + tenant + ".socket", legacy + ".timer", legacy + ".service"]
    names += [f"oe-core-{kind}@{tenant}.{ext}" for kind in ("renew", "status") for ext in ("timer", "service")]
    props = "Id,LoadState,ActiveState,UnitFileState,Result,ExecMainStatus,ExecMainStartTimestampMonotonic"
    raw = command("/usr/bin/systemctl", "show", "--property=" + props, *names)
    units_seen = {}
    for group in raw.strip().split("\n\n"):
        d = dict(line.split("=", 1) for line in group.splitlines() if "=" in line)
        name = d["Id"]
        require(name in names and name not in units_seen)
        active = d["ActiveState"]
        require(active in ("active", "inactive", "failed", "reloading", "activating", "deactivating", "maintenance", "refreshing"))
        item = {"active": active}
        units_seen[name] = item
        if name.startswith(legacy + "."):
            item["enabled"] = d.get("UnitFileState") in ("enabled", "enabled-runtime")
            if active not in ("inactive", "failed") or item["enabled"]:
                out["issues"].append("renewal_conflict")
        elif name.endswith(".timer"):
            item["enabled"] = d.get("UnitFileState") == "enabled"
            item["next_check_at"] = None
            if active != "active" or not item["enabled"]:
                out["issues"].append("timer_inactive")
        elif name.startswith("oe-core-") and name.endswith(".service"):
            started = int(d.get("ExecMainStartTimestampMonotonic") or 0)
            item["last_exit"] = int(d.get("ExecMainStatus") or 0) if started else None
            if d.get("LoadState") != "loaded" or active == "failed" or (started and d.get("Result") != "success"):
                out["issues"].append("busy" if item["last_exit"] == 2 else "job_failed")
            if name.startswith("oe-core-status@"):
                age = time.monotonic() - started / 1_000_000
                if not started or not 0 <= age <= 15 * 60:
                    out["issues"].append("status_stale")
        elif active not in ("active", "reloading"):
            out["issues"].append("unit_inactive")
    require(set(units_seen) == set(names))
    out["units"] = units_seen
    timers = [name for name in names if name.startswith("oe-core-") and name.endswith(".timer")]
    try:
        rows = json.loads(command("/usr/bin/systemctl", "list-timers", "--all", "--output=json", "--no-pager", *timers))
        require(isinstance(rows, list))
        for row in rows:
            name, next_us = row.get("unit"), row.get("next")
            if (name in timers and units_seen[name]["active"] == "active" and type(next_us) is int
                    and 0 < next_us < 253402300799999000):
                units_seen[name]["next_check_at"] = instant(next_us // 1000)
    except (ValueError, TypeError, AttributeError, subprocess.SubprocessError, OSError):
        pass  # Older systemd may not expose machine-readable timer deadlines.


EVENT = (r"^report_directory_(complete accounts=([0-9]{1,12})|incomplete missing=([0-9]{1,12})"
         r" duplicate=([0-9]{1,12}) conflicting=([0-9]{1,12}) invalid_company=([0-9]{1,12})"
         r"|throttled retry_seconds=([0-9]{1,12})|unavailable)$")


def directory_event(out, tenant):
    # journalctl exits with 1 for an empty --grep result. Any diagnostic on
    # stderr remains a collection failure rather than being reported as no data.
    args = ["/usr/bin/journalctl", "--quiet", "--no-pager", "-u", f"oe-company@{tenant}.service",
            "--since=-7days", "--grep=" + EVENT, "-n", "1", "-o", "json", "--output-fields=MESSAGE"]
    try:
        raw = command(*args)
    except subprocess.CalledProcessError as exc:
        if exc.returncode == 1 and not exc.stderr.strip() and not exc.stdout.strip():
            return
        raise
    if not raw.strip():
        return
    event = json.loads(raw)
    match = re.fullmatch(EVENT, event["MESSAGE"])
    require(match)
    counts = ("missing", "duplicate", "conflicting", "invalid_company")
    observed_ms = int(event["__REALTIME_TIMESTAMP"]) // 1000
    d = {"observed_at": instant(observed_ms)}
    if match[2] is not None:
        d.update(status="complete", accounts=int(match[2]))
    elif match[3] is not None:
        d.update(status="incomplete", **dict(zip(counts, map(int, match.groups()[2:6]))))
        out["issues"].append("directory_incomplete")
    elif match[7] is not None:
        delay = int(match[7])
        d.update(status="throttled", retry_seconds=delay, retry_after=instant(observed_ms + 1000 * delay))
        out["issues"].append("directory_throttled")
    else:
        d.update(status="unavailable")
        out["issues"].append("directory_unavailable")
    out["directory"] = d


def report(tenant, now):
    out = dict(issues=[], directory={"status": "unknown"}, last_rotation_at=None,
               last_successful_check_at=None, last_platform_check_at=None)
    try:
        credentials(out, tenant, now)
    except BlockingIOError:
        out["issues"].append("busy")
    except (ValueError, KeyError, TypeError, OverflowError, OSError, RecursionError):
        out["issues"].append("credentials")
    for collect in (units, directory_event):
        try:
            collect(out, tenant)
        except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError, OverflowError):
            out["issues"].append("collection_failed")
    out["issues"] = list(dict.fromkeys(out["issues"]))
    out["actions"] = [ACTIONS[i] for i in out["issues"]]
    out["status"] = "attention" if out["issues"] else "ok"
    return out


def summary(tenants, observed_at):
    def stamp(value):
        return value[:16].replace("T", " ") if value else "未知"

    print("巨量引擎健康检查  " + stamp(observed_at) + " UTC")
    for tenant, item in tenants.items():
        unit = item.get("units", {}).get("oe-core-renew@" + tenant + ".timer", {})
        short_name = {"orgalpha": "企业甲", "orgbravo": "企业乙"}[tenant]
        status = "需关注" if item["issues"] else "正常"
        directory_status = {"unknown": "未观测", "complete": "完整", "incomplete": "不完整",
                            "throttled": "限频", "unavailable": "不可用"}[item["directory"]["status"]]
        count = item["directory"].get("accounts")
        if count is not None:
            directory_status += f"（{count} 户）"
        print(f"{short_name}  {status}  账户目录{directory_status}")
        print("  最近检查 " + stamp(item["last_successful_check_at"]) + "  实际换发 " + stamp(item["last_rotation_at"])
              + "  下次续期检查 " + stamp(unit.get("next_check_at")))
        print("  访问令牌到期 " + stamp(item.get("access_expires_at"))
              + "  刷新令牌到期 " + stamp(item.get("refresh_expires_at")))
        if item["directory"].get("retry_after"):
            print("  目录可重试时间 " + stamp(item["directory"]["retry_after"]))
        if item.get("recovery", {}).get("retry_after"):
            print("  续期可重试时间 " + stamp(item["recovery"]["retry_after"]))
        for issue in item["issues"]:
            print("  " + issue + "  " + ACTIONS[issue])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tenant", choices=core.TENANTS)
    fmt = parser.add_mutually_exclusive_group()
    fmt.add_argument("--summary", action="store_true", help="show a compact Chinese summary, times in UTC")
    fmt.add_argument("--json", action="store_true", help="show full JSON (default)")
    args = parser.parse_args()
    if os.geteuid() != 0:
        print(json.dumps({"schema_version": 1, "error": "root_required"}))
        return 2
    now = time.time_ns() // 1_000_000
    tenants = {t: report(t, now) for t in ([args.tenant] if args.tenant else core.TENANTS)}
    if args.summary:
        summary(tenants, instant(now))
    else:
        print(json.dumps(dict(schema_version=1, observed_at=instant(now), tenants=tenants), ensure_ascii=False))
    if any("collection_failed" in t["issues"] for t in tenants.values()):
        return 2
    return int(any(t["issues"] for t in tenants.values()))


if __name__ == "__main__":
    sys.exit(main())
