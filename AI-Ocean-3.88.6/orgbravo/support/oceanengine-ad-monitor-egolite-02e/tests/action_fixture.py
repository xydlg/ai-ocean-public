"""Synthetic, two-round observations for receipt tests using the real ledger."""

from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import live_inventory
import session


def fixture_zone():
    return "UTC" if datetime.now(timezone.utc).hour >= 1 else "Etc/GMT-8"


def observation(db, config, projects, key, observed_at, counter, *, materials=None):
    stamp = observed_at.astimezone(ZoneInfo(config["timeZone"]))
    reports = []
    for account, rows in projects.items():
        updated = stamp.strftime("%m-%d %H:%M更新")
        reports.append({
            "accountId": account, "day": stamp.date().isoformat(), "capturedAt": stamp.isoformat(),
            "updated": updated, "pageUpdates": [{"page": 1, "updated": updated}],
            "projects": [{"id": row["id"], "spend": counter, "pay": 0, "impr": counter, "clicks": 1,
                          "materials": (materials or {}).get((account, row["id"]), [])}
                         for row in rows],
        })
    return session.record(db, config, {"roundId": key, "reports": reports, "errors": []})


def seed(db, config, projects, *, at=None, materials=None):
    for aid, rows in projects.items():
        live_inventory.register(db, config, aid, {"projects": rows, "evidence": "合成全户项目清单"})
    now = at or datetime.now(timezone.utc)
    observation(db, config, projects, "baseline", now - timedelta(minutes=3), 10, materials=materials)
    observation(db, config, projects, "r1", now - timedelta(minutes=1), 20, materials=materials)
