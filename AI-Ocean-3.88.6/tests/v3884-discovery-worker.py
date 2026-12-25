import json
import runpy
import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path

engine = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'discovery/sync.py'))
monitor, snapshot = engine['monitor'], engine['read_monitor']


class CenterReceipts(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = (Path(folder.name) / 'center.sqlite').resolve()
        self.db = sqlite3.connect(self.path, check_same_thread=False)
        self.addCleanup(self.db.close)
        self.db.executescript("""
            PRAGMA page_size=1024;
            PRAGMA journal_mode=DELETE;
            PRAGMA cache_size=5;
            PRAGMA cache_spill=5;
            CREATE TABLE td_selection(awemeId TEXT PRIMARY KEY, enabled INTEGER, accountIds TEXT);
            CREATE TABLE td_center_account(accountId TEXT PRIMARY KEY, data TEXT);
            INSERT INTO td_selection VALUES ('a',1,'["1001","1002"]'),('b',1,'["1002"]'),('c',0,'["2000"]');
        """)
        self.db.executemany('INSERT INTO td_center_account VALUES(?,?)',
            [(str(i), json.dumps({'awemes': {'at': i}, 'background': 'a' * 2048})) for i in range(1001, 1265)])
        self.db.commit()

    def count(self):
        return self.db.execute('SELECT count(distinct value) FROM td_selection,json_each(accountIds) WHERE enabled=1').fetchone()[0]

    def writing(self):
        self.db.execute("""UPDATE td_selection SET accountIds='["1002","1003"]' WHERE awemeId='a'""")
        self.db.execute("UPDATE td_center_account SET data=replace(data,'aa','bb')")
        with self.assertRaises(engine['SnapshotBusy']):
            snapshot(self.path, 2, False)

    def test_commit_and_rollback(self):
        for finish, expected in [(self.db.rollback, {'1001', '1002'}), (self.db.commit, {'1002', '1003'})]:
            self.writing()
            task = threading.Timer(.08, finish)
            task.start()
            try:
                self.assertEqual(monitor(self.path, self.count, False), (expected, {}))
            finally:
                task.join()

    def test_conflict_timeout_and_scope(self):
        self.writing()
        with self.assertRaises(engine['SnapshotBusy']):
            monitor(self.path, self.count, False)
        self.db.rollback()
        with self.assertRaises(ValueError):
            snapshot(self.path, 1, False)
        for invalid in ['"12"', '{}', '["1001","1001","1002"]', '["0"]', '["123", 3]', '[]']:
            self.db.execute("UPDATE td_selection SET accountIds=? WHERE awemeId='a'", (invalid,))
            self.db.commit()
            with self.assertRaises(ValueError):
                snapshot(self.path, 2, False)

    def test_confirmation_reads_only_selection(self):
        selected, history = monitor(self.path, self.count, True)
        self.assertEqual(selected, {'1001', '1002'})
        self.assertEqual(len(history), 264)
        self.db.execute("UPDATE td_center_account SET data='incorrect' WHERE accountId='1264'")
        self.db.commit()
        self.assertEqual(monitor(self.path, self.count, False), (selected, {}))
        with self.assertRaises(sqlite3.OperationalError):
            monitor(self.path, self.count, True)

    def test_unsafe_journal(self):
        path = Path(str(self.path) + '-journal')
        path.symlink_to(self.path)
        with self.assertRaises(ValueError):
            snapshot(self.path, 2, False)
        path.unlink()
        Path(str(self.path) + '-wal').symlink_to(self.path.parent / 'absent')
        with self.assertRaises(ValueError):
            snapshot(self.path, 2, False)


if __name__ == '__main__':
    unittest.main()
