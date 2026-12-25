import argparse
from contextlib import contextmanager, closing
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
import time

SOURCE = Path(__file__).resolve().parents[1]
TENANTS = ('orgbravo', 'orgalpha')
BASE = Path(os.environ.get('AI_OCEAN_RECOVERY_BASE', SOURCE.parent / 'outputs/pressure3885/server/stable/deploy'))
PRIOR = {
    'orgbravo': '4a147ea745098438b5f8a5d50c8bdbc8418620e47f06497ebf636b3b474d2b2f',
    'orgalpha': '96ec7154e035d9fbc086d15ff73d1a7c8388c165012655763af0c68074428ed4',
}
FILES = ('center.sqlite', 'receipts.sqlite3', 'manifest.json')
HEX = re.compile('[a-f0-9]{64}')


class Invalid(ValueError):
    pass


def require(valid, reason):
    if not valid:
        raise Invalid(reason)


def now():
    return time.time_ns() // 1_000_000


def sha(path):
    with path.open('rb') as stream:
        h = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def private(folder):
    info = folder.lstat()
    require(folder.resolve(strict=True) == folder and stat.S_ISDIR(info.st_mode)
            and info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o700, '目录须独占且无链接')


def checked(path):
    info = path.lstat()
    require(path.resolve(strict=True) == path and stat.S_ISREG(info.st_mode)
            and info.st_nlink == 1 and not info.st_mode & 0o027
            and os.geteuid() in (0, info.st_uid), '数据文件路径或权限异常')
    return info.st_dev, info.st_ino, info.st_size, info.st_ctime_ns


def sync(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def save(path, value):
    with path.open('x') as out:
        json.dump(value, out, ensure_ascii=False, sort_keys=True, indent=2)
        out.write('\n')
        out.flush()
        os.fsync(out.fileno())


@contextmanager
def staging(target):
    private(target.parent)
    require(not os.path.lexists(target), '禁止覆盖已有目录或主库')
    with tempfile.TemporaryDirectory(dir=target.parent) as work:
        folder = Path(work) / 'data'
        folder.mkdir(mode=0o700)
        yield folder
        sync(folder)
        require(not os.path.lexists(target), '输出目录已占用')
        folder.rename(target)
        sync(target.parent)


def readonly(path):
    db = sqlite3.connect(path.as_uri() + '?mode=ro&immutable=1', uri=True)
    db.executescript('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    return db


def check_db(db, tenant, center):
    require(db.execute('PRAGMA integrity_check(1)').fetchall() == [('ok',)]
            and not db.execute('PRAGMA foreign_key_check').fetchone()
            and not db.execute("SELECT name FROM sqlite_schema WHERE type IN ('trigger','view')").fetchone(),
            '数据库完整性或结构检查失败')
    if center:
        tables = {name for name, in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        spi = {name for name in tables if name.endswith(('_spi_inbox', '_spi_nonces'))}
        require(spi == {tenant + '_spi_inbox', tenant + '_spi_nonces'}
                and db.execute('PRAGMA application_id').fetchone()[0] in (0, int.from_bytes(tenant[:4].encode(), 'big'))
                and {'td_control_receipt', 'td_control_step', 'td_managed_lease', 'td_team_operator',
                     'td_team_audit', 'td_maintenance_backup', 'td_safety_flight'} <= tables, '中心企业或架构不符')
    else:
        require(db.execute('SELECT singleton,tenant,caller FROM control_ledger_owner').fetchall() ==
                [(1, tenant, 'ai-ocean-' + tenant)], '网关账本归属不符')
        db.execute('SELECT requestId,step,state,commandHash,updatedAt FROM control_receipt LIMIT 0')
        db.execute('SELECT requestId,step,phase,approvalDigest,sentAt FROM control_receipt_detail LIMIT 0')


@contextmanager
def fence(path):
    before = checked(path)
    with path.open('r+b', buffering=0) as source:
        require(before[:2] == (os.fstat(source.fileno()).st_dev, os.fstat(source.fileno()).st_ino), '文件已替换')
        try:
            fcntl.lockf(source, fcntl.LOCK_EX | fcntl.LOCK_NB, 512, 0x40000000)
        except OSError as error:
            raise Invalid('数据库仍在使用，请先隔离中心和网关写入') from error
        sidecars = [Path(str(path) + suffix) for suffix in ('-journal', '-wal', '-shm')]
        def state():
            return {p: checked(p) for p in [path, *sidecars] if os.path.lexists(p)}
        initial = state()
        require(initial[path] == before and not (sidecars[0] in initial and sidecars[1] in initial), '数据库日志冲突')
        yield source, [p for p in sidecars[:2] if p in initial]
        require(state() == initial, '采集期间数据库发生变化')


def detach(locked, dest, tenant, center):
    source, sidecars = locked
    with dest.open('xb') as out:
        shutil.copyfileobj(source, out, 1024 * 1024)
    for side in sidecars:
        with side.open('rb') as src, Path(str(dest) + side.name[len(Path(source.name).name):]).open('xb') as out:
            shutil.copyfileobj(src, out, 1024 * 1024)
    # SQLite 在副本上恢复崩溃遗留的日志，原库仅持有文件锁。
    with closing(sqlite3.connect(dest)) as db:
        db.execute('PRAGMA trusted_schema=OFF')
        require(db.execute('PRAGMA journal_mode=DELETE').fetchone() == ('delete',), '快照日志未合并')
        check_db(db, tenant, center)
    require(not any(os.path.lexists(str(dest) + suffix) for suffix in ('-journal', '-wal', '-shm')), '快照仍有附属日志')
    sync(dest)


def settings(folder, tenant):
    policy = folder / 'project-policy.json'
    module = SOURCE / tenant / 'src' / tenant / 'project-policy.mjs'
    result = subprocess.run(['node', '--input-type=module', '-e', """
        import {hash} from 'node:crypto';
        import {readFileSync} from 'node:fs';
        import {join} from 'node:path';
        const {loadProject, versionDirectory} = await import(process.argv[1]);
        const file = process.argv[2], {projectPolicy} = loadProject(file);
        const {policyVersion} = projectPolicy, base = versionDirectory(file, policyVersion);
        const sha = path => hash('sha256', readFileSync(path));
        const data = {policyVersion, policySha256: sha(file), configSha256: sha(join(base, 'config.json')),
          publicationSha256: sha(join(base, 'publication.json'))};
        if (!projectPolicy.current()) process.exit(1);
        console.log(JSON.stringify(data));
    """, module.as_uri(), policy], capture_output=True, timeout=30)
    require(not result.returncode, '当前项目策略、授权配置或发布记录未通过中心校验')
    return json.loads(result.stdout)


def capture(args):
    with staging(args.output) as dest:
        with fence(args.ledger) as ledger, fence(args.center) as center:
            started, scope = now(), settings(args.settings, args.tenant)
            detach(center, dest / FILES[0], args.tenant, True)
            detach(ledger, dest / FILES[1], args.tenant, False)
            require(scope == settings(args.settings, args.tenant), '采集期间权限发生变化')
        manifest = dict(format=1, tenant=args.tenant, capturedAt=started, settings=scope,
                        releaseSha256=args.release_sha256, files={name: sha(dest / name) for name in FILES[:2]})
        save(dest / FILES[2], manifest)
    return dict(tenant=args.tenant, manifestSha256=sha(args.output / FILES[2]), capturedAt=started)


def snapshot(folder, tenant, expected):
    private(folder)
    require({p.name for p in folder.iterdir()} == set(FILES), '快照文件不完整')
    for name in FILES:
        checked(folder / name)
    require(sha(folder / FILES[2]) == expected, '快照清单摘要错误')
    data = json.loads((folder / FILES[2]).read_bytes())
    require(data['format'] == 1 and data['tenant'] == tenant and 0 < data['capturedAt'] <= now()
            and data['files'] == {name: sha(folder / name) for name in FILES[:2]}, '快照范围、时间或内容不符')
    for name in FILES[:2]:
        with closing(readonly(folder / name)) as db:
            check_db(db, tenant, name == FILES[0])
    return data


def old_reader(tenant, path):
    package = BASE / f's-{tenant}-center.tgz'
    if not package.exists():
        return None
    require(sha(package) == PRIOR[tenant], '回退基准包摘要不符')
    with tarfile.open(package) as tar:
        # 旧归档保留原目录名。仅在整包摘要与该租户基准一致时读取唯一的校验脚本。
        readers = [entry for entry in tar if entry.isfile() and
                   entry.name.startswith('deploy/') and entry.name.count('/') == 3 and
                   entry.name.endswith('-v2/ops/verify-state.py')]
        require(len(readers) == 1, '回退基准包校验脚本缺失或不唯一')
        source = tar.extractfile(readers[0]).read()
    namespace = {'__name__': 'previous_verifier'}
    exec(compile(source, 'pinned-verify-state.py', 'exec'), namespace)
    with closing(readonly(path)) as db:
        db.row_factory = sqlite3.Row
        try:
            namespace['table_counts'](db, now())
        except (namespace['InvalidState'], sqlite3.Error, ValueError, KeyError, TypeError):
            return False
    return True


def attach(db, path, alias):
    db.execute(f'ATTACH DATABASE ? AS {alias}', (path.as_uri() + '?mode=ro&immutable=1',))


def has_table(db, schema, name):
    return db.execute(f"SELECT 1 FROM {schema}.sqlite_schema WHERE type='table' AND name=?", (name,)).fetchone() is not None


def check_evidence(db):
    for table, change in (
        ('control_receipt_delivery', 'a.transportAt IS NOT b.transportAt'),
        ('control_receipt_review', 'a.reviewRecord IS NOT b.reviewRecord'),
        ('control_receipt_observation', """json_extract(a.observation,'$.observedAt') >
            json_extract(b.observation,'$.observedAt') OR json_extract(b.observation,'$.observedAt') IS NULL""")
    ):
        if not has_table(db, 'original', table):
            continue
        require(has_table(db, 'gateway', table) and not db.execute(f"""SELECT 1 FROM original.{table} a
            LEFT JOIN gateway.{table} b USING(requestId,step)
            WHERE b.requestId IS NULL OR {change} LIMIT 1""").fetchone(), '最新网关账本缺少送达、观察或复核证据')


def reconcile(path, latest, prior, tenant):
    with closing(readonly(path)) as db:
        check_db(db, tenant, True)
        db.row_factory = sqlite3.Row
        verifier = runpy.run_path(str(SOURCE / tenant / 'deploy' / f'{tenant}-v2/ops/verify-state.py'))
        try:
            verifier['table_counts'](db, now())
        except verifier['InvalidState'] as error:
            raise Invalid('恢复副本未通过当前版本结构校验 ' + str(error)) from error
        attach(db, latest, 'gateway')
        attach(db, prior, 'original')
        check_evidence(db)
        require(not db.execute("""SELECT 1 FROM original.control_receipt a
            LEFT JOIN gateway.control_receipt b USING(requestId,step)
            LEFT JOIN original.control_receipt_detail d USING(requestId,step)
            LEFT JOIN gateway.control_receipt_detail e USING(requestId,step)
            WHERE b.requestId IS NULL OR b.commandHash IS NOT a.commandHash OR b.createdAt IS NOT a.createdAt
              OR b.updatedAt < a.updatedAt OR (d.approvalDigest IS NOT NULL AND d.approvalDigest IS NOT e.approvalDigest)
              OR (d.requestId IS NOT NULL AND e.requestId IS NULL)
              OR (d.sentAt IS NOT NULL AND d.sentAt IS NOT e.sentAt AND e.phase IS NOT 'cancelled')
              OR (d.verification IS NOT NULL AND d.verification IS NOT e.verification)
              OR (d.submission IS NOT NULL AND d.submission IS NOT e.submission)
              OR (a.state='verified' AND b.state<>'verified') LIMIT 1""").fetchone(), '最新网关账本缺失、倒退或回执不匹配')
        counts = {}
        def count(label, sql):
            counts[label] = db.execute('SELECT count(*) FROM ' + sql).fetchone()[0]
        count('pending', "td_control_receipt WHERE state='pending'")
        count('steps', "td_control_step WHERE state IN ('unknown','pending','prepared')")
        count('gatewayPending', "gateway.control_receipt WHERE state NOT IN ('verified','rejected')")
        for name, table in [('delivered', 'control_receipt_delivery'), ('manualReviews', 'control_receipt_review')]:
            if has_table(db, 'gateway', table):
                count(name, 'gateway.' + table)
        count('sentRejections', """gateway.control_receipt JOIN gateway.control_receipt_detail USING(requestId,step)
            WHERE state='rejected' AND phase='sent'""")
        count('gatewayOnly', """gateway.control_receipt g LEFT JOIN td_control_step s USING(requestId,step)
            WHERE s.requestId IS NULL""")
        count('centerOnly', """td_control_step s LEFT JOIN gateway.control_receipt g USING(requestId,step)
            WHERE g.requestId IS NULL AND s.dispatchedAt IS NOT NULL""")
        count('mismatched', """td_control_step s JOIN gateway.control_receipt g USING(requestId,step)
            LEFT JOIN gateway.control_receipt_detail d USING(requestId,step)
            WHERE s.approvalDigest IS NOT d.approvalDigest OR d.requestId IS NULL
               OR s.state='verified' AND g.state<>'verified'
               OR s.state='cancelled' AND d.phase<>'cancelled'
               OR s.state='rejected' AND g.state<>'rejected'""")
        for table, predicate in (
            ('td_team_operator', """json_extract(policy,'$.suspended') IS NOT 1 OR
                json_array_length(policy,'$.viewIds') IS NOT 0 OR json_array_length(policy,'$.controlIds') IS NOT 0 OR
                json_array_length(policy,'$.managedIds') IS NOT 0 OR json_array_length(policy,'$.bindings') IS NOT 0"""),
            ('td_managed_lease', 'leaseUntil IS NOT NULL'), ('td_safety_policy', 'expiresAt>0'),
            ('td_safety_grant', "status IN ('armed','checking')"), ('td_selection', 'enabled=1'),
            ('td_control_receipt', "state IN ('granted','checking') OR state='pending' AND revokedAt IS NULL"),
        ):
            if db.execute("SELECT 1 FROM sqlite_schema WHERE name=?", (table,)).fetchone():
                require(not db.execute(f'SELECT 1 FROM {table} WHERE {predicate} LIMIT 1').fetchone(), '恢复副本仍含授权')
        return counts


def legacy_view(tenant, source, folder):
    folder.mkdir()
    path = folder / source.name
    shutil.copyfile(source, path)
    module = SOURCE / tenant / 'src' / tenant / 'center-store.mjs'
    result = subprocess.run(['node', '--input-type=module', '-e', """
        import {DatabaseSync} from 'node:sqlite';
        const {restoreInlineDetailPeaks} = await import(process.argv[1]);
        const db = new DatabaseSync(process.argv[2]);
        try {
          db.exec('PRAGMA trusted_schema=OFF');
          console.log(restoreInlineDetailPeaks(db));
        } finally { db.close(); }
    """, module.as_uri(), path], capture_output=True, timeout=1800)
    require(not result.returncode, '旧版副本峰值回写失败')
    with closing(sqlite3.connect(path)) as db:
        with db:
            db.execute('PRAGMA trusted_schema=OFF')
            db.execute('BEGIN IMMEDIATE')
            for name in ('td_control_attribution', 'td_safety_block_version', 'td_growth_design', 'td_knowledge_measurement'):
                if has_table(db, 'main', name) and not db.execute(f'SELECT 1 FROM {name} LIMIT 1').fetchone():
                    db.execute('DROP TABLE ' + name)
        check_db(db, tenant, True)
    path.chmod(0o400)
    sync(path)
    sync(folder)
    return dict(sha256=sha(path), inlineAccounts=int(result.stdout), previousReaderCompatible=old_reader(tenant, path),
                writesEnabled=False)


def restore(args):
    start = time.monotonic()
    started_at = now()
    data = snapshot(args.source, args.tenant, args.sha256)
    stamp = data['capturedAt']
    scope = settings(args.settings, args.tenant)
    with staging(args.output) as dest:
        latest = dest / FILES[1]
        with fence(args.ledger) as ledger:
            detach(ledger, latest, args.tenant, False)
            with tempfile.TemporaryDirectory(dir=dest) as temporary:
                backup = Path(temporary) / f"{args.tenant}-{stamp}-{data['files'][FILES[0]]}.sqlite"
                shutil.copyfile(args.source / FILES[0], backup)
                script = SOURCE / args.tenant / 'scripts' / f'{args.tenant}-restore.mjs'
                result = subprocess.run(['node', script, '--backup', backup, '--directory', dest / 'readonly'],
                                        capture_output=True, timeout=1800)
                require(not result.returncode, '隔离恢复失败，保留原库和快照')
            db = dest / 'readonly' / f'{args.tenant}-v2.sqlite'
            prior = args.source / FILES[1]
            counts = reconcile(db, latest, prior, args.tenant)
            with closing(readonly(args.source / FILES[0])) as raw:
                pending = raw.execute("SELECT count(*) FROM td_control_receipt WHERE state='pending'").fetchone()[0]
                flights = raw.execute('SELECT count(*) FROM td_safety_flight').fetchone()[0]
            require(counts['pending'] == pending, '未决回执不一致')
            require(scope == settings(args.settings, args.tenant), '恢复期间权限发生变化')
            require(snapshot(args.source, args.tenant, args.sha256) == data, '恢复期间快照变化')
            compatible = old_reader(args.tenant, db)
            legacy = legacy_view(args.tenant, db, dest / 'legacy') if args.legacy_view else None
            for file in (db, latest):
                file.chmod(0o400)
                sync(file)
            sync(db.parent)
            center_sha, gateway_sha = sha(db), sha(latest)
            elapsed = round((time.monotonic() - start) * 1000)
            age = started_at - stamp
            require(age >= 0, '快照时间晚于恢复开始时间')
            report = dict(tenant=args.tenant, capturedAt=stamp, sourceSha256=args.sha256,
                          releaseSha256=data['releaseSha256'], gatewaySha256=gateway_sha, centerSha256=center_sha,
                          legacyView=legacy, startedAt=started_at, rtoSeconds=args.rto_seconds, rpoSeconds=args.rpo_seconds,
                          mode='readOnly', previousReaderCompatible=compatible, writesEnabled=False,
                          autoRetry=False, permissionsRequireReview=True, settingsChanged=scope != data['settings'],
                          capturedSettings=data['settings'], currentSettings=scope,
                          outstanding=counts, flightsAtCapture=flights, operator='投手与管理员逐项复核平台和授权',
                          platformSpend='unknown', recoveryMs=elapsed, snapshotAgeMs=age,
                          withinRto=elapsed <= args.rto_seconds * 1000, withinRpo=age <= args.rpo_seconds * 1000)
            save(dest / 'recovery.json', report)
    return dict(report, reportSha256=sha(args.output / 'recovery.json'))


def inspect(args):
    private(args.source)
    report = args.source / 'recovery.json'
    checked(report)
    require(sha(report) == args.sha256, '恢复报告摘要不符')
    data = json.loads(report.read_bytes())
    require(data['tenant'] == args.tenant and data['mode'] == 'readOnly' and data['writesEnabled'] is False,
            '须使用本企业的只读恢复报告')
    center = args.source / 'readonly' / f'{args.tenant}-v2.sqlite'
    latest = args.source / FILES[1]
    for path, name in ((center, 'centerSha256'), (latest, 'gatewaySha256')):
        checked(path)
        require(stat.S_IMODE(path.stat().st_mode) == 0o400 and sha(path) == data[name], '只读恢复副本已变化')
    request = sys.stdin.readline(34).rstrip('\n')
    require(re.fullmatch(r'[1-9][0-9]{0,31}', request), '请从标准输入指定一条原始请求号')
    with closing(readonly(center)) as db:
        attach(db, latest, 'gateway')
        rows = []
        for number in (1, 2):
            key = (request, number)
            step = db.execute('SELECT state,approvalDigest FROM td_control_step WHERE requestId=? AND step=?', key).fetchone()
            receipt = db.execute("""SELECT state,phase,approvalDigest FROM gateway.control_receipt
                LEFT JOIN gateway.control_receipt_detail USING(requestId,step)
                WHERE requestId=? AND step=?""", key).fetchone()
            if not step and not receipt:
                continue
            state = step[0] if step else None
            status, phase, approval = receipt or (None, None, None)
            require(state in (None, 'prepared','pending','verified','cancelled','rejected','unknown','unused')
                    and status in (None, 'pending','accepted','rejected','uncertain','verified')
                    and phase in (None, 'reserved','sending','sent','cancelled','legacy'), '回执状态异常')
            def present(table):
                return has_table(db, 'gateway', table) and db.execute(
                    f'SELECT 1 FROM gateway.{table} WHERE requestId=? AND step=?', key).fetchone() is not None
            rows.append(dict(step=number, center=state, gateway=status, phase=phase,
                             approvalMatched=bool(step and approval and approval == step[1]),
                             transportRecorded=present('control_receipt_delivery'),
                             reviewRecorded=present('control_receipt_review')))
    require(rows, '没有找到该请求的步骤或回执')
    return dict(tenant=args.tenant, steps=rows, writesEnabled=False, autoRetry=False, platformSpend='unknown',
                action='由原投手核实平台在投及消耗，管理员复核权限。无送达记录时仍需核实，禁止直接补发。')


def archive(args):
    data = snapshot(args.source, args.tenant, args.sha256)
    receipt = args.output.with_name(args.output.name + '.receipt.json')
    require(not os.path.lexists(args.output) and not os.path.lexists(receipt), '离机存档或登记已存在')
    private(args.output.parent)
    require(sha(args.certificate) == args.certificate_sha256, '收件证书摘要不符')
    with tempfile.NamedTemporaryFile(dir=args.output.parent) as encrypted:
        command = [args.openssl, 'cms', '-encrypt', '-binary', '-stream', '-outform', 'DER', '-aes-256-gcm',
                   '-recip', args.certificate, '-keyopt', 'rsa_padding_mode:oaep', '-keyopt', 'rsa_oaep_md:sha256',
                   '-keyopt', 'rsa_mgf1_md:sha256']
        with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=encrypted, stderr=subprocess.DEVNULL) as process:
            with process.stdin, tarfile.open(fileobj=process.stdin, mode='w|gz') as tar:
                for name in FILES:
                    tar.add(args.source / name, arcname=name, recursive=False)
            require(process.wait() == 0 and encrypted.tell() > 0, '加密归档失败')
        require(snapshot(args.source, args.tenant, args.sha256) == data, '归档期间快照变化')
        os.fsync(encrypted.fileno())
        digest = sha(Path(encrypted.name))
        archived = now()
        record = dict(tenant=args.tenant, archiveSha256=digest, manifestSha256=args.sha256,
                      certificateSha256=args.certificate_sha256, capturedAt=data['capturedAt'], archivedAt=archived,
                      retentionDays=args.retention_days, retainUntil=archived + args.retention_days * 86400000,
                      independentDevice=args.output.parent.stat().st_dev != args.source.stat().st_dev,
                      offsiteConfirmed=False, restoreTested=False)
        os.link(encrypted.name, args.output)
        save(receipt, record)
    sync(args.output.parent)
    return dict(record, receiptSha256=sha(receipt))


def unseal(args):
    checked(args.key)
    require(sha(args.source) == args.sha256, '离机存档摘要错误')
    with staging(args.output) as dest:
        with tempfile.TemporaryFile(dir=dest) as decrypted:
            result = subprocess.run([args.openssl, 'cms', '-decrypt', '-binary', '-inform', 'DER', '-in', args.source,
                                     '-inkey', args.key, '-recip', args.certificate], stdout=decrypted,
                                    stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1800)
            require(not result.returncode, '离机存档解密或认证失败')
            decrypted.seek(0)
            with tarfile.open(fileobj=decrypted, mode='r|gz') as tar:
                seen = set()
                for member in tar:
                    require(member.name in FILES and member.name not in seen and member.isfile()
                            and 0 < member.size < 32 * 1024**3, '离机存档清单异常')
                    seen.add(member.name)
                    with (dest / member.name).open('xb') as out:
                        shutil.copyfileobj(tar.extractfile(member), out, 1024 * 1024)
                        os.fsync(out.fileno())
        data = snapshot(dest, args.tenant, args.manifest_sha256)
    return dict(tenant=args.tenant, capturedAt=data['capturedAt'], manifestSha256=args.manifest_sha256)


def positive(value):
    number = int(value)
    if number <= 0:
        raise argparse.ArgumentTypeError('须为正整数')
    return number


def main():
    parser = argparse.ArgumentParser(description='双中心离线恢复。先停写，按企业分别采集中心与最新网关账本。仅在全新目录恢复只读副本。')
    actions = parser.add_subparsers(required=True)
    for function in (capture, restore, archive, unseal, inspect):
        sub = actions.add_parser(function.__name__)
        sub.set_defaults(run=function)
        sub.add_argument('--tenant', choices=TENANTS, required=True)
        if function != inspect:
            sub.add_argument('--output', type=Path, required=True)
        if function in (capture, restore):
            sub.add_argument('--ledger', type=Path, required=True, help='当前网关最新 receipts.sqlite3')
            sub.add_argument('--settings', type=Path, required=True, help='当前 project-policy.json 和 project-releases 所在目录')
        if function == capture:
            sub.add_argument('--center', type=Path, required=True)
            sub.add_argument('--release-sha256', required=True)
        else:
            sub.add_argument('--source', type=Path, required=True)
            sub.add_argument('--sha256', required=True)
        if function == restore:
            sub.add_argument('--legacy-view', action='store_true', help='额外建立旧版只读副本并检查可读性')
            for flag in ('rto', 'rpo'):
                sub.add_argument(f'--{flag}-seconds', required=True, type=positive)
        if function in (archive, unseal):
            sub.add_argument('--openssl', default='openssl')
            sub.add_argument('--certificate', type=Path, required=True)
        if function == archive:
            sub.add_argument('--certificate-sha256', required=True)
            sub.add_argument('--retention-days', type=positive, required=True)
        if function == unseal:
            sub.add_argument('--key', type=Path, required=True)
            sub.add_argument('--manifest-sha256', required=True)
    args = parser.parse_args()
    for key, value in vars(args).items():
        if key.endswith('sha256'):
            require(HEX.fullmatch(value), '摘要格式错误')
        elif isinstance(value, Path):
            setattr(args, key, value.absolute())
    return args.run(args)


if __name__ == '__main__':
    os.umask(0o077)
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except Exception as error:
        print(json.dumps(dict(error=str(error) if isinstance(error, Invalid) else type(error).__name__),
                         ensure_ascii=False), file=sys.stderr)
        sys.exit(1)
