import {execFileSync} from 'node:child_process';
import {test} from 'node:test';

test('独立采集器按授权页和去重后的抖音号核算最低请求数，超限时提前停止', () => {
  execFileSync('python3', ['-IB', '-c', `
import sqlite3
import sys
sys.path.insert(0, ".")
import provider

db = sqlite3.connect(":memory:")
db.execute("create table grants (seq integer primary key, handle text)")
db.executemany("insert into grants values (?, ?)", ((i, f"h{i:04}") for i in range(1200)))

def check(count, unique, accepted, consumed):
    rows = db.execute("select b.handle, a.seq from grants a join grants b on b.seq=a.seq%? where a.seq<? order by a.seq",
                      (unique, count))
    try:
        handles = provider.today_handles(rows)
    except provider.Unavailable:
        assert not accepted
    else:
        assert accepted
        assert handles == [f"h{i:04}" for i in range(unique)]
    assert len(rows.fetchall()) == count - consumed

check(0, 0, True, 0)
check(200, 200, True, 200)
check(201, 190, True, 201)
check(201, 191, False, 201)
check(201, 201, False, 201)
check(1000, 500, False, 201)
check(1150, 10, True, 1150)
check(1200, 1, False, 1151)
db.close()
`], {cwd: new URL('../orgbravo/deploy/live-room-reader/', import.meta.url)});
});
