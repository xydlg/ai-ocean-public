from pathlib import Path
import runpy
import unittest

worker = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'discovery/sync.py'))
at = 1_790_000_000_000
accounts = [{'accountId': str(n), 'name': str(n)} for n in (1, 2, 3)]
stamp = dict(tenant='orgalpha', generatedAt=at, expiresAt=at + 2_700_000, authority='a'*64, directoryVersion='b'*64)


class Discovery(unittest.TestCase):
    def setUp(self):
        self.state = {}
        worker['merge'](self.state, dict(stamp, accounts=accounts))
        self.row, self.watched, self.other = self.state['catalog']['accounts']
        self.reply = dict(stamp, accountId='1', page=1, ok=False, category='http')

    def test_proof(self):
        def check(reply, moment):
            worker['check_reply']('orgalpha', self.state, self.row, 1, reply, ({'2'},{}), moment)
        check(self.reply, at)
        for patch in [dict(authority='c'*64), dict(directoryVersion='c'*64), dict(generatedAt=at-1),
                      dict(expiresAt=at+100), dict(page=2), dict(tenant='orgbravo'), dict(accountId='2')]:
            with self.assertRaises(ValueError):
                check({**self.reply, **patch}, at)
        for moment in [at-1, stamp['expiresAt']]:
            with self.assertRaises(ValueError):
                check(self.reply, moment)
        for active in [None, ({'1'}, {})]:
            with self.assertRaises(ValueError):
                worker['check_reply']('orgalpha', self.state, self.row, 1, self.reply, active, at)
        self.state['suspended'] = True
        with self.assertRaises(ValueError):
            check(self.reply, at)

    def test_isolation(self):
        self.row.update(verifiedAt=at-worker['DAY'], awemes=[dict(awemeId='abc', name='old')], changedAt=at)
        self.state['partial'] = dict(id='1', startedAt=at, next=2)
        selected = {'2'}
        other = [dict(self.watched),dict(self.other)]
        self.assertEqual(worker['due'](self.state, selected, {}, at), (self.row,2))
        ledger = dict(calls=[at])
        worker['reject_read'](self.state,self.row,ledger,'temporary',600,at)
        self.assertNotIn('partial',self.state)
        self.assertNotIn('suspended',self.state)
        self.assertIsNone(self.row['verifiedAt'])
        self.assertEqual(self.row['awemes'],[])
        self.assertTrue(self.row['failed'])
        self.assertEqual([self.watched,self.other],other)
        self.assertEqual(worker['due'](self.state,selected,{},at),(self.other,1))
        self.assertFalse(worker['can_send'](ledger,at+599999))
        self.assertTrue(worker['can_send'](ledger,at+600000))
        self.assertEqual(worker['due'](self.state,selected,{},at+600000),(self.row,1))
        self.assertEqual(ledger['calls'],[at])
        worker['reject_read'](self.state,self.row,ledger,'timeout',0,at+600000)
        self.assertEqual(self.state['retry']['1']['until'],at+1200000)

    def test_page_conflict(self):
        page = dict(self.reply, ok=True, pages=1, total=2, rows=[dict(awemeId='x',name='A'),dict(awemeId='x',name='B')])
        with self.assertRaisesRegex(worker['PageConflict'], 'duplicate'):
            worker['absorb'](self.state, self.row, page, 1, at)
        self.assertIsNone(self.row['verifiedAt'])
        self.assertEqual(self.row['awemes'], [])
        page.update(pages=2, total=101, rows=[dict(awemeId=str(i),name='A') for i in range(100)])
        self.assertFalse(worker['absorb'](self.state, self.row, page, 1, at))
        part = dict(page, page=2, rows=[dict(awemeId='0',name='A')])
        with self.assertRaisesRegex(worker['PageConflict'], 'duplicate'):
            worker['absorb'](self.state, self.row, part, 2, at)
        with self.assertRaisesRegex(worker['PageConflict'], 'count-change'):
            worker['absorb'](self.state, self.row, dict(part,total=102,rows=part['rows']*2), 2, at)
        ledger = dict(calls=[at])
        worker['reject_read'](self.state,self.row,ledger,'page-conflict',0,at)
        self.assertNotIn('suspended',self.state)
        self.assertNotIn('partial',self.state)
        self.assertTrue(self.row['failed'])
        self.assertFalse(worker['can_send'](ledger,at+299999))
        self.assertEqual(worker['due'](self.state,{'2'}, {},at)[0], self.other)

    def test_global(self):
        for reason in ('changed','revoked','unavailable','malformed','unknown'):
            self.setUp()
            ledger = dict(calls=[at])
            worker['reject_read'](self.state,self.row,ledger,reason,900,at)
            self.assertFalse(worker['can_send'](ledger,at+899999))
            self.assertEqual(self.state['retry']['1']['until'],at+900000)
            self.assertTrue(self.state['suspended'])
            with self.assertRaises(ValueError):
                worker['merge'](self.state,dict(stamp,accounts=accounts))
            self.assertTrue(self.state['suspended'])


if __name__ == '__main__':
    unittest.main()
