"""Hold one per-account OS file lock until the calling monitor closes stdin."""
import os
import sqlite3
import sys

os.umask(0o077)
with sqlite3.connect(sys.argv[1], timeout=0) as connection:
    try:
        # An immediate transaction takes SQLite's reserved file lock even
        # without tables or writes. Other accounts use different files.
        connection.execute("BEGIN IMMEDIATE")
    except sqlite3.OperationalError as error:
        if getattr(error, "sqlite_errorcode", None) in (5, 6) or "locked" in str(error).lower():
            sys.exit(75)
        raise
    print("locked", flush=True)
    sys.stdin.buffer.read(1)
