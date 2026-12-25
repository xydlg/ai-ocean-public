import json
import runpy
import sys
import tempfile
import unittest
from pathlib import Path

engine = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'discovery/sync.py'))
merge, due, absorb,fail,can_send = (engine[k] for k in ['merge','due','absorb','fail','can_send'])
day = engine['DAY']


def example(tenant, base, renamed):
    at = engine['now']() - 10_000
    ids = [str(base + i) for i in range(5)]
    names = {key: '样本户' + key for key in ids}
    archive = dict(tenant=tenant, generatedAt=at-day, expiresAt=at-day+2_700_000, authority=tenant,
                   accounts=[dict(accountId=key, name=names[key]) for key in ids])
    current = dict(archive, generatedAt=at, expiresAt=at+2_700_000,
                   accounts=[dict(accountId=key, name=names[key]+('新' if key in renamed else ''),
                                  verifiedAt=at-1, awemes=[dict(awemeId='sample'+key, name='样本昵称')])
                             for key in ids])
    return dict(archive=archive, current=current, selected=ids[:1], last={ids[1]: at-1},
                expectedRenames={key: names[key] for key in renamed})


if len(sys.argv) > 1 and not sys.argv[1].startswith('-'):
    data = json.loads(Path(sys.argv.pop(1)).read_bytes())
else:
    data = {'orgbravo': example('orgbravo', 10, ()), 'orgalpha': example('orgalpha', 20, ('22', '23'))}


class Discovery(unittest.TestCase):
    def test_clock_and_budget(self):
        times = [day + i * 60000 for i in range(900)]
        self.assertTrue(can_send(dict(calls=times[:-1]), times[-1]))
        self.assertFalse(can_send(dict(calls=times[:-1]), times[-1]-1))
        self.assertFalse(can_send(dict(calls=times), times[0]+day-1))
        self.assertTrue(can_send(dict(calls=times), times[0]+day))
        self.assertFalse(can_send(dict(calls=[],cooldown=times[-1]),times[-1]-1))
        with self.assertRaises(ValueError):
            can_send(dict(calls=times),times[-1]-1)

    def test_identity(self):
        self.assertEqual(set(data), set(engine['TENANTS']))
        self.assertTrue(data['orgalpha']['expectedRenames'])
        self.assertEqual(data['orgbravo']['expectedRenames'], {})
        known=set()
        for t,item in data.items():
            current=item['current']
            self.assertEqual(current['tenant'], t)
            state={}
            merge(state,item['archive'])
            merge(state,current)
            after=state['catalog']['accounts']
            self.assertEqual([x['name'] for x in after],[x['name'] for x in current['accounts']])
            self.assertFalse(known.intersection(x['accountId'] for x in after))
            known.update(x['accountId'] for x in after)
            changed={r['accountId']:r['previousName'] for r in after if r['changedAt']}
            print(t, 'total',len(after),'changed',len(changed),'selected',len(item['selected']))
            self.assertEqual(changed, item['expectedRenames'])
            if changed:
                first,page=due(state,set(item['selected']),item['last'],current['generatedAt']+1)
                self.assertIn(first['accountId'],changed)
                self.assertEqual(page,1)
            with self.assertRaises(ValueError):
                merge(state,item['archive'])
            with self.assertRaises(ValueError):
                merge(state,data['orgalpha' if t=='orgbravo' else 'orgbravo']['current'])

    def test_new_removed_selected(self):
        for item in data.values():
            old,current=item['archive'],item['current']
            exists={r['accountId'] for r in current['accounts']}
            missing=next(k for k in sorted(exists) if k not in item['selected'] and k not in item['last'])
            state={}
            removed=dict(old,accounts=[r for r in old['accounts'] if r['accountId']!=missing])
            merge(state,removed)
            merge(state,current)
            row=next(r for r in state['catalog']['accounts'] if r['accountId']==missing)
            self.assertEqual(row['changedAt'],current['generatedAt'])
            self.assertIsNone(row['previousName'])
            self.assertIsNone(due(state,exists,item['last'],current['generatedAt']))
            self.assertEqual(due(state,exists-{missing},item['last'],current['generatedAt'])[0],row)
            state={}
            merge(state,old)
            merge(state,dict(current,accounts=[r for r in current['accounts'] if r['accountId']!=missing]))
            self.assertFalse(any(r['accountId']==missing for r in state['catalog']['accounts']))

    def test_twelve_pages_with_epoch_change(self):
        for item in data.values():
            current=item['current']
            state={}
            merge(state,current)
            at=current['generatedAt']
            row=next(x for x in state['catalog']['accounts'] if x['accountId'] not in item['selected'])
            key=row['accountId']
            row['changedAt']=at
            for page in range(1,13):
                start=at+page*128000
                if page==7:
                    merge(state,dict(current,generatedAt=start,expiresAt=start+2700000))
                selected=set(item['selected'])
                if page>1:
                    self.assertEqual(due(state,selected,item['last'],start)[1],page)
                reply=dict(tenant=current['tenant'],generatedAt=state['catalog']['generatedAt'],accountId=key,
                           page=page,pages=12,total=1200,
                           rows=[dict(awemeId=str(10000000+page*100+i),name=str(i)) for i in range(100)])
                self.assertEqual(absorb(state,row,reply,page,start),page==12)
                if page<12:
                    self.assertIsNone(row['verifiedAt'])
                    self.assertFalse(row['awemes'])
            self.assertEqual(len(row['awemes']),1200)
            self.assertNotIn('partial',state)
            with self.assertRaises(ValueError):
                absorb(state,row,dict(reply,pages=13,total=1201),12,start)

    def test_restart_partial_rollback(self):
        for item in data.values():
            current=item['current']
            state={}
            merge(state,current)
            a=next(x for x in current['accounts'] if x['verifiedAt'] and x['awemes'])
            row=next(x for x in state['catalog']['accounts'] if x['accountId']==a['accountId'])
            base=dict(tenant=current['tenant'],generatedAt=current['generatedAt'],
                      accountId=row['accountId'],page=1,rows=a['awemes'],pages=1,total=len(a['awemes']))
            self.assertTrue(absorb(state,row,base,1,a['verifiedAt']))
            self.assertEqual(row['awemes'],a['awemes'])
            with self.assertRaises(ValueError):
                absorb(state,row,dict(base,rows=[]),1,engine['now']())
            failed_at = max(engine['now'](), a['verifiedAt'] + 1)
            fail(state,row,'malformed',600,failed_at)
            self.assertEqual(row['awemes'],a['awemes'])
            self.assertEqual(row['verifiedAt'],a['verifiedAt'])
            self.assertTrue(row['failed'])
            with tempfile.TemporaryDirectory() as d:
                path=Path(d).resolve()/'state.json'
                engine['atomic'](path,state)
                self.assertEqual(engine['decode'](path),state)
                other=path.parent/'link'
                other.symlink_to(path)
                with self.assertRaises(ValueError):engine['decode'](other)
            self.assertFalse(absorb(state,row,dict(base,rows=[],total=0),1,failed_at))
            self.assertTrue(row['failed'])
            self.assertTrue(absorb(state,row,dict(base,rows=[],total=0),1,failed_at+1))
            self.assertEqual(row['awemes'],[])
            self.assertFalse(row['failed'])
            self.assertFalse(state['retry'])


if __name__=='__main__':
    unittest.main()
