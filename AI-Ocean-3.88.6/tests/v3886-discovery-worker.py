import runpy
import sys
from pathlib import Path

worker = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'discovery/sync.py'))
path = Path(sys.argv[1])
catalog = worker['decode'](path)
at = catalog['generatedAt']
before = at - 2 * worker['DAY']
state = {}
ledger = {'calls': []}


def refresh(start):
    worker['merge'](state, dict(catalog, generatedAt=start, expiresAt=start + 2_700_000, authority='a' * 64))


def absorb(row, stamp, page, count, rows):
    reply = dict(tenant=catalog['tenant'], accountId=row['accountId'], generatedAt=state['catalog']['generatedAt'],
                 page=page, pages=max(1, (count + 99) // 100), total=count, rows=rows)
    return worker['absorb'](state, row, reply, page, stamp)


def reject(row, reason, stamp):
    worker['reject_read'](state, row, ledger, reason, 300, stamp)
    assert 'partial' not in state and 'suspended' not in state
    assert row['verifiedAt'] is None and not row['awemes'] and row['failed']
    assert state['retry'][row['accountId']]['reason'] == reason


refresh(before)
old = state['catalog']['accounts'][1]
assert absorb(old, before, 1, 1, [dict(awemeId='old_directory', name='曾经关联')])
refresh(at)
timeout, limited, conflict, recovered, equal, partial = state['catalog']['accounts'][1:7]
reject(timeout, 'timeout', at + 1)
reject(limited, 'limited', at + 2)
first = [dict(awemeId=str(i), name=str(i)) for i in range(100)]
assert not absorb(conflict, at + 3, 1, 101, first)
try:
    absorb(conflict, at + 4, 2, 101, first[:1])
except worker['PageConflict']:
    reject(conflict, 'page-conflict', at + 4)
else:
    raise AssertionError('跨页重复未被拦截')
reject(recovered, 'temporary', at + 5)
assert absorb(recovered, at + 6, 1, 0, [])
worker['reject_read'](state, recovered, ledger, 'temporary', 300, at + 4)
assert recovered['accountId'] not in state['retry']
reject(equal, 'timeout', at + 7)
assert not absorb(equal, at + 7, 1, 0, [])
assert equal['accountId'] in state['retry']
reject(partial, 'timeout', at + 8)
assert not absorb(partial, at + 9, 1, 101, first)
assert ledger['cooldown'] == at + 8 + 300_000
worker['atomic'](path, state['catalog'], verification=state['verification'])
state['published'] = worker['catalog_identity'](path.lstat())
restored = dict(state)
worker['restore_verification'](restored, path, at + 10)
assert restored['verification'] == state['verification']
legacy = dict(catalog=state['catalog'])
worker['restore_verification'](legacy, path, at + 10)
worker['restore_verification'](legacy, path, at + 11)
assert legacy['verification'][timeout['accountId']] == dict(failedBefore=at + 10)
