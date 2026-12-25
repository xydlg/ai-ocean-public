import json
import re
from pathlib import Path


def _registry():
    path = Path(__file__).resolve().parents[1] / "config" / "applications.json"
    entries = json.loads(path.read_bytes())
    if set(entries) != {"orgalpha", "orgbravo"}:
        raise ValueError("巨量应用登记无效")
    apps = {}
    for tenant, entry in entries.items():
        if set(entry) != {"appId", "callback"}:
            raise ValueError("巨量应用登记仅允许应用编号和回调地址")
        app = entry["appId"]
        if not isinstance(app, str) or not re.fullmatch(r"[1-9][0-9]{0,18}", app) or app in apps.values():
            raise ValueError("巨量应用登记冲突")
        if entry["callback"] != f"https://center.example.invalid/api/oauth/oceanengine/{tenant}/callback/":
            raise ValueError("巨量回调登记无效")
        apps[tenant] = app
    return apps


_APPS = _registry()


def require_application(tenant, app_id):
    if not isinstance(app_id, str) or _APPS.get(tenant) != app_id:
        raise ValueError("巨量应用与企业不匹配")
    return app_id
