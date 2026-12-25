"""Keep bridge inputs next to the operator's ledger and sync after its transaction commits."""
import json
import os
import sqlite3
import subprocess
import time
from contextlib import closing
from datetime import datetime
from pathlib import Path


def private_files():
    os.umask(0o077)


def now_ms():
    return time.time_ns() // 1000000


def ensure_tables(db):
    # Do not use executescript: Python's sqlite3 commits an active transaction first.
    db.execute("""CREATE TABLE IF NOT EXISTS knowledge_session_meta(
        session_id TEXT PRIMARY KEY REFERENCES sessions(id), goal TEXT, room_id TEXT,
        started_ms INTEGER NOT NULL, closed_ms INTEGER, clock_source TEXT NOT NULL)""")
    db.execute("""CREATE TABLE IF NOT EXISTS knowledge_close_clocks(
        session_id TEXT PRIMARY KEY REFERENCES sessions(id), clock_source TEXT NOT NULL)""")
    db.execute("""CREATE TABLE IF NOT EXISTS knowledge_pending(
        session_id TEXT PRIMARY KEY REFERENCES sessions(id), generation BLOB NOT NULL)""")
    db.execute("""CREATE INDEX IF NOT EXISTS knowledge_previous ON knowledge_session_meta(goal,closed_ms DESC)
        WHERE closed_ms IS NOT NULL""")
    db.execute("""CREATE TABLE IF NOT EXISTS knowledge_packets(
        session_id TEXT NOT NULL, round_id TEXT NOT NULL, reports_json TEXT NOT NULL,
        PRIMARY KEY(session_id,round_id),
        FOREIGN KEY(session_id,round_id) REFERENCES rounds(session_id,round_id))""")


def label(value):
    if value is None:
        return None
    value = value.strip()
    if not value or len(value) > 180 or not value.isprintable():
        raise ValueError("场次经营目标或直播间标识无效")
    return value


def remember_context(db, session, goal=None, room_id=None):
    ensure_tables(db)
    sid = session["sessionId"]
    goal, room_id = label(goal), label(room_id)
    existing = db.execute("SELECT goal,room_id FROM knowledge_session_meta WHERE session_id=?", (sid,)).fetchone()
    if existing:
        if (goal is not None and goal != existing[0]) or (room_id is not None and room_id != existing[1]):
            raise ValueError("同一场次的经营目标或直播间与首次登记不一致")
        return
    # Historical ledgers have no actual start time. Use the first observed platform capture
    # as a bounded proxy and explicitly preserve the source of that time.
    started, clock = now_ms(), "start-command"
    first = db.execute("SELECT result FROM rounds WHERE session_id=? ORDER BY rowid LIMIT 1", (sid,)).fetchone()
    if first:
        first_accounts = json.loads(first[0]).get("accounts", [])
        times = []
        for account in first_accounts:
            try:
                timepoint = datetime.fromisoformat(account.get("capturedAt", "").replace("Z", "+00:00"))
                if timepoint.tzinfo is not None:
                    times.append(timepoint)
            except (AttributeError,TypeError,ValueError):
                # Older unverified rows can have an invalid capture date. They still have a valid summary.
                continue
        if times:
            started, clock = int(min(times).timestamp()*1000), "first-available-capture"
        else:
            clock = "first-knowledge-sync"
    elif not session["active"] or not ("allowedFields" in session):
        clock = "first-knowledge-sync"
    db.execute("INSERT INTO knowledge_session_meta VALUES(?,?,?,?,NULL,?)", (sid,goal,room_id,started,clock))


def remember_close(db, sid, known_end):
    if db.execute("UPDATE knowledge_session_meta SET closed_ms=? WHERE session_id=? AND closed_ms IS NULL",
                  (now_ms(),sid)).rowcount:
        db.execute("INSERT INTO knowledge_close_clocks VALUES(?,?)",
                   (sid,"end-command" if known_end else "first-knowledge-sync-after-close"))
        queue_review(db, sid)


def queue_review(db, sid):
    # Versioned acknowledgement protects a late receipt committed during a review.
    db.execute("""INSERT INTO knowledge_pending VALUES(?,randomblob(16)) ON CONFLICT(session_id)
                  DO UPDATE SET generation=excluded.generation""", (sid,))


def queue_closed_update(db, sid):
    has_meta = db.execute("SELECT 1 FROM sqlite_schema WHERE name='knowledge_session_meta'").fetchone()
    if has_meta and db.execute("SELECT 1 FROM knowledge_session_meta WHERE session_id=? AND closed_ms IS NOT NULL",
                               (sid,)).fetchone():
        queue_review(db, sid)
        return True
    return False


def remember_packet(db, session, data):
    ensure_tables(db)
    reports = []
    for report in data.get("reports", []):
        if not isinstance(report, dict) or report.get("accountId") not in session["accountIds"]:
            continue
        fields = ("accountId","day","updated","capturedAt","projects","funnelColumns","listUpdates","pageUpdates")
        reports.append({k:report[k] for k in fields if k in report})
    # Workspace IDs, browser links and process timings are not needed for a performance review.
    inserted = db.execute("INSERT OR IGNORE INTO knowledge_packets VALUES(?,?,?)",
                          (session["sessionId"],data["roundId"],json.dumps(reports,ensure_ascii=False,separators=(",",":"))))
    return bool(inserted.rowcount and not session["active"] and queue_closed_update(db,session["sessionId"]))


def dashboard_directory(ledger):
    configured = os.environ.get("AI_OCEAN_DASHBOARD_DIR")
    if configured:
        return Path(configured).expanduser().resolve()
    if Path(ledger) == Path.home()/".codex"/"oceanengine-ad-monitor-public"/"0.2e"/"sessions.sqlite3":
        return Path.home()/".local"/"share"/"ai-ocean-public"/"dashboard"
    return None


def invoke_bridge(ledger, sid, dashboard_root=None):
    home = Path(os.environ.get("CODEX_HOME") or Path.home()/".codex")
    data_dir = home/"oceanengine-ad-monitor-public"
    config = data_dir/"knowledge-project.path"
    try:
        project = os.environ.get("OCEANENGINE_PROJECT_DIR")
        if project is None:
            installed = home/"oceanengine-project"
            if (installed/"scripts/session-knowledge-bridge.mjs").is_file():
                project = str(installed)
            elif config.is_file():
                project = config.read_text(encoding="utf8").strip()
        if not project:
            raise ValueError("未找到项目；请安装 oceanengine-project 或设置 OCEANENGINE_PROJECT_DIR")
        project = Path(project).expanduser()
        if not project.is_absolute():
            raise ValueError("知识库项目目录须为绝对路径")
        script = project/"scripts/session-knowledge-bridge.mjs"
        if not script.is_file():
            raise ValueError("指定项目缺少场次知识库接入脚本")
        target = Path(os.environ.get("OCEANENGINE_KNOWLEDGE_DB") or data_dir/"knowledge.sqlite3").expanduser()
        if not target.is_absolute():
            raise ValueError("知识库路径须为绝对路径")
        args = ["node",str(script),str(ledger),str(target),sid]
        if sid.startswith("desk-"):
            directory = dashboard_root or dashboard_directory(ledger)
            if directory is not None:
                args.append(str(Path(directory).resolve()))
        proc = subprocess.run(args,
                              capture_output=True,text=True,timeout=90)
        if proc.returncode:
            raise ValueError(proc.stderr.strip()[-800:] or "知识库接入脚本失败")
        return json.loads(proc.stdout)
    except (ValueError,OSError,subprocess.TimeoutExpired) as exc:
        return {"status":"pending","reason":str(exc),"retry":{"command":"sync-knowledge","sessionId":sid}}


def synchronize(ledger, sid, dashboard_root=None):
    # Resolve an interrupted previous close before the new opening freezes its references.
    # Only the three latest matching, already-closed shows can be used as opening references.
    try:
        with closing(sqlite3.connect(ledger, timeout=8)) as db:
            previous = db.execute("""SELECT p.session_id FROM knowledge_session_meta current
                JOIN sessions s ON s.id=current.session_id JOIN knowledge_session_meta old ON old.goal=current.goal
                JOIN sessions earlier ON earlier.id=old.session_id AND earlier.anchor=s.anchor
                JOIN knowledge_pending p ON p.session_id=old.session_id
                WHERE current.session_id=? AND s.active=1 AND old.closed_ms<=current.started_ms
                AND old.session_id<>current.session_id AND (current.session_id NOT GLOB 'desk-*' OR (
                    json_array_length(earlier.accounts)=1 AND json_extract(earlier.accounts,'$[0]')=json_extract(s.accounts,'$[0]')))
                ORDER BY old.started_ms DESC,old.session_id LIMIT 3""", (sid,)).fetchall()
            for (prior,) in previous:
                result = sync_one(db, ledger, prior, dashboard_root)
                if result["status"] != "reviewed":
                    return {"status":"pending","reason":"上一场复盘等待恢复：" + result.get("reason",""),
                            "retry":{"command":"sync-knowledge","sessionId":sid}}
            return sync_one(db, ledger, sid, dashboard_root)
    except (ValueError,OSError,sqlite3.Error) as exc:
        return {"status":"pending","reason":str(exc),"retry":{"command":"sync-knowledge","sessionId":sid}}


def sync_one(db, ledger, sid, dashboard_root=None):
    pending = db.execute("SELECT generation FROM knowledge_pending WHERE session_id=?", (sid,)).fetchone()
    result = invoke_bridge(ledger, sid, dashboard_root)
    if pending and result["status"] == "reviewed":
        with db:
            db.execute("DELETE FROM knowledge_pending WHERE session_id=? AND generation=?", (sid,pending[0]))
    return result
