"""管理本机的主播投放账户档案，供 Skill 在加载和保存配置时调用。"""

import argparse
from contextlib import closing
from decimal import Decimal
import json
import math
import os
from pathlib import Path
import re
import sqlite3


SKILL_DIR = Path(__file__).resolve().parents[1]
SETTINGS = json.loads((SKILL_DIR / "defaults.json").read_text(encoding="utf-8"))
DATA_ROOT = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
DEFAULT_DB = DATA_ROOT / "oceanengine-ad-monitor-public" / "accounts.sqlite3"
PROFILE_FILTER = " WHERE anchor = ? AND account_id = ? AND version = ?"


def interval_minutes(value):
    minutes = float(value)
    if not math.isfinite(minutes) or minutes <= 0:
        raise argparse.ArgumentTypeError("监控间隔必须是大于零的分钟数")
    return minutes


def yuan_amount(cents):
    whole, fraction = divmod(cents, 100)
    return cents / 100 if fraction else whole


def cost_cents(value):
    value = value.strip()
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]{1,2})?", value):
        raise argparse.ArgumentTypeError("成本上限须为非负金额，最多两位小数，单位为元")
    amount = Decimal(value)
    if amount > Decimal("92233720368547758.07"):
        raise argparse.ArgumentTypeError("成本上限超出可保存的金额范围")
    cents = int(amount * 100)
    if Decimal(str(yuan_amount(cents))) != amount:
        raise argparse.ArgumentTypeError("该金额无法在档案输出中精确表示到分")
    return cents


def metric_name(value):
    value = value.strip()
    if not value or not value.isprintable():
        raise argparse.ArgumentTypeError("成本指标名称须为非空的单行文字")
    return value


def table_exists(db, name):
    return db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)).fetchone() is not None


def read_profiles(db, where="", params=()):
    profiles = [dict(row, cost_limits_yuan={}) for row in db.execute(
        "SELECT anchor, account_id, version, interval_minutes, manage_url "
        "FROM accounts" + where + " ORDER BY anchor, account_id, version", params
    )]
    if profiles and table_exists(db, "account_cost_limits"):
        by_key = {(p["anchor"], p["account_id"], p["version"]): p["cost_limits_yuan"] for p in profiles}
        for anchor, account_id, version, metric, cents in db.execute(
            "SELECT anchor, account_id, version, metric, max_cents FROM account_cost_limits" + where
            + " ORDER BY metric", params
        ):
            key = (anchor, account_id, version)
            if key in by_key:
                by_key[key][metric] = yuan_amount(cents)
    return profiles


def list_accounts(db_path, account_id=None):
    profiles = []
    if db_path.exists():
        db_uri = db_path.resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(db_uri, uri=True)) as db:
            db.row_factory = sqlite3.Row
            db.execute("BEGIN")
            where, params = (" WHERE account_id = ?", (account_id,)) if account_id is not None else ("", ())
            profiles = read_profiles(db, where, params)
    return {
        "default_version": SETTINGS["default_version"],
        "versions": list(SETTINGS["versions"]),
        "accounts": profiles,
    }


def load_profile(db_path, new=False):
    if not new:
        local = list_accounts(db_path)
        if local["accounts"]:
            return {"view": "accounts", **local}
    preferred = SETTINGS["default_version"]
    versions = [preferred, *(item for item in SETTINGS["versions"] if item != preferred)]
    return {
        "view": "setup",
        "card": {"questions": [
            {"title": "主播名称"},
            {"title": "投放户号（完整数字）"},
            {"title": "投放版本", "options": versions},
            {"title": "每隔多少分钟获取一次投放数据？"},
        ]},
    }


def save_account(args):
    key = (args.anchor.strip(), args.account_id, args.version)
    if args.minutes is None:
        # 兼容旧调用：已存档案可沿用本人设置，新档案必须先填写。
        for profile in list_accounts(args.db, args.account_id)["accounts"]:
            if (profile["anchor"], profile["account_id"], profile["version"]) == key:
                return profile
        raise ValueError("首次登记请填写监控间隔（分钟）")
    url = SETTINGS["versions"][args.version]["manage_url"].format(account_id=args.account_id)
    args.db.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with closing(sqlite3.connect(args.db, timeout=5)) as db, db:
        db.row_factory = sqlite3.Row
        db.execute("""
            CREATE TABLE IF NOT EXISTS accounts (
                anchor TEXT NOT NULL,
                account_id TEXT NOT NULL,
                version TEXT NOT NULL,
                interval_minutes REAL NOT NULL CHECK (interval_minutes > 0),
                manage_url TEXT NOT NULL,
                PRIMARY KEY (anchor, account_id, version)
            )
        """)
        db.execute("""
            INSERT INTO accounts (anchor, account_id, version, interval_minutes, manage_url)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (anchor, account_id, version) DO UPDATE SET
                interval_minutes = excluded.interval_minutes,
                manage_url = excluded.manage_url
        """, (*key, args.minutes, url))
        return read_profiles(db, PROFILE_FILTER, key)[0]


def set_cost_limit(args):
    key = (args.anchor.strip(), args.account_id, args.version)
    if not args.db.is_file():
        raise ValueError("请先登记这组主播、户号和版本")
    db_uri = args.db.resolve().as_uri() + "?mode=rw"
    with closing(sqlite3.connect(db_uri, uri=True, timeout=5)) as db, db:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        db.execute("BEGIN IMMEDIATE")
        if not table_exists(db, "accounts") or not db.execute("SELECT 1 FROM accounts" + PROFILE_FILTER, key).fetchone():
            raise ValueError("请先登记这组主播、户号和版本")
        db.execute("""
            CREATE TABLE IF NOT EXISTS account_cost_limits (
                anchor TEXT NOT NULL,
                account_id TEXT NOT NULL,
                version TEXT NOT NULL,
                metric TEXT NOT NULL,
                max_cents INTEGER NOT NULL CHECK (max_cents >= 0),
                PRIMARY KEY (account_id, anchor, version, metric),
                FOREIGN KEY (anchor, account_id, version) REFERENCES accounts (anchor, account_id, version)
                    ON DELETE CASCADE
            )
        """)
        db.execute("""
            INSERT INTO account_cost_limits (anchor, account_id, version, metric, max_cents)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (account_id, anchor, version, metric) DO UPDATE SET max_cents = excluded.max_cents
        """, (*key, args.metric, args.max_cents))
        return read_profiles(db, PROFILE_FILTER, key)[0]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB, help="指定账户档案库路径")
    actions = parser.add_subparsers(dest="action", required=True)
    load = actions.add_parser("load", help="首次显示填写卡，之后列出当前使用者的本机档案")
    load.add_argument("--new", action="store_true", help="显示空白新增卡")
    listing = actions.add_parser("list", help="列出本机已存账户和可选版本")
    listing.add_argument("--account-id", help="只列出这个投放户号")
    save = actions.add_parser("save", help="新增账户，或更新这组主播、户号、版本的间隔")
    save.add_argument("--minutes", type=interval_minutes, help="填写的监控间隔（分钟），新档案必填")
    limit = actions.add_parser("set-limit", help="给已登记的主播档案保存指定指标可接受的成本上限")
    limit.add_argument("--metric", type=metric_name, required=True, help="成本指标名称，例如单次付费成本")
    limit.add_argument("--max-yuan", type=cost_cents, dest="max_cents", required=True, help="可接受的最高成本（含），单位元")
    for command in (save, limit):
        command.add_argument("--anchor", required=True, help="主播名称")
        command.add_argument("--account-id", required=True, help="投放户号，按原始数字字符串保存")
        command.add_argument("--version", choices=SETTINGS["versions"], default=SETTINGS["default_version"])
    args = parser.parse_args()
    if args.action in ("save", "set-limit"):
        args.account_id = args.account_id.strip()
        if not args.anchor.strip() or not re.fullmatch(r"[0-9]+", args.account_id):
            parser.error("请提供主播名称和只含数字的完整投放户号")
        try:
            result = set_cost_limit(args) if args.action == "set-limit" else save_account(args)
        except (ValueError, sqlite3.Error) as error:
            parser.error(str(error))
    elif args.action == "load":
        result = load_profile(args.db, new=args.new)
    else:
        result = list_accounts(args.db, args.account_id)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
