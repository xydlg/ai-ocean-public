import argparse
import hashlib
import json
from pathlib import Path
import re
import sys

STAGES = ('client', 'center', 'control', 'material', 'query')
TENANTS = ('orgbravo', 'orgalpha')
ROUTES = {'/api/state', '/api/managed', '/api/operation', '/api/workspace', '/api/modes', '/api/safety',
          '/read', '/write', '/control', '/status', '/preview', 'other'}
ERRORS = {'http', 'business', 'authorization', 'directoryChange', 'cooldown', 'timeout', 'transport',
          'cancelled', 'unavailable', 'uncertain', 'capacity', 'disconnected', 'rejected', 'service', None}
RISKS = {
    '托管在途': ('source/tests/v33-lease.test.mjs', 'source/tests/v387-15-long-recovery.test.mjs',
                 'source/tests/v3886-managed-authorization.test.mjs'),
    '交接和撤权': ('source/tests/v3886-team.test.mjs', 'source/tests/v3886-team-web.e2e.mjs'),
    '停止和未决任务': ('source/tests/v387-11-managed.test.mjs', 'source/tests/v3886-managed-data-wait.test.mjs'),
    '异常退出与只读恢复': ('source/tests/g02-recovery.test.mjs', 'source/tests/g03-maintenance.test.mjs'),
    '回执与重连': ('oceanengine-core/tests/control-ledger.test.mjs', 'source/tests/v382-receipt.test.mjs',
                   'source/tests/v3884-polling.e2e.mjs', 'source/tests/v3886-receipt-attribution.test.mjs'),
    '限流': ('source/tests/v3886-detail-interrupt.test.mjs', 'source/tests/v3886-read-capacity.test.mjs'),
    '受控写入': ('oceanengine-core/tests/control-evidence.test.mjs', 'source/tests/v3886-amount-confirmation.test.mjs'),
    '跨端追踪': ('source/tests/v3886-traffic.test.mjs', 'source/tests/g08-operations.test.mjs'),
    '四端打包和兼容性': ('source/tools/clients/clients.test.mjs', 'source/tests/g05-windows.test.mjs'),
}
RESTRICTED = {'mock-dependency','windows','linux-systemd','unrelated'}


def require(test, message):
    if not test:
        raise ValueError(message)


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load(path):
    return json.loads(path.read_bytes())


def duration(value):
    return type(value) is int and 0 <= value <= 86_400_000


def trace(tenant, identifier, logs):
    require(re.fullmatch('[0-9a-f]{32}', identifier) and tenant in TENANTS, '关联编号或企业无效')
    stages, traffic = [], {}
    for path in logs:
        with path.open(encoding='utf8') as stream:
            for line in stream:
                if identifier not in line:
                    continue
                try:
                    row = json.loads(line.strip().removeprefix('# '))
                except ValueError:
                    continue
                if not isinstance(row, dict) or row.get('tenant') != tenant:
                    continue
                build = row.get('build')
                require(isinstance(build, str) and re.fullmatch(r'\d{1,3}\.\d{1,3}\.\d{1,4}', build), '构建号无效')
                if row.get('type') == 'oceanTraffic':
                    service, source = row['service'], row['source']
                    require(service in STAGES[2:] and re.fullmatch('[0-9a-f]{16}', source), '出站来源无效')
                    for event in row['events']:
                        if event.get('traceId') != identifier:
                            continue
                        number, wait, outbound = event['n'], event['waitMs'], event['outbound']
                        require(type(number) is int and number > 0 and duration(wait) and type(outbound) is bool
                                and event.get('errorKind') in ERRORS and event.get('attempt') in (1, 2), '出站记录无效')
                        item = dict(stage=service, build=build, waitMs=wait, outbound=outbound,
                                    errorKind=event.get('errorKind'), attempt=event['attempt'])
                        require(traffic.setdefault((source,number), item) == item, '重复出站记录冲突')
                    continue
                if row.get('traceId') != identifier:
                    continue
                stage, elapsed, route = row['stage'], row['elapsedMs'], row['route']
                status, kind, outbound = row['status'], row['errorKind'], row['outbound']
                require(stage in STAGES and duration(elapsed) and route in ROUTES and kind in ERRORS
                        and type(status) is int and 100 <= status < 600 and type(outbound) is bool, '阶段记录无效')
                stages.append(dict(stage=stage, build=build, route=route, status=status, errorKind=kind,
                                   elapsedMs=elapsed, outbound=outbound))
    require(stages or traffic, '未找到本企业对应的关联记录')
    stages.sort(key=lambda row: STAGES.index(row['stage']))
    gateway = [r for r in stages if r['stage'] in STAGES[2:]] + list(traffic.values())
    failed = [r['stage'] for r in stages if r['status'] >= 400 or r['errorKind']]
    write = any(r['route'] in ('/api/operation','/control','/write','/api/managed','/api/safety') for r in stages)
    return dict(tenant=tenant, traceId=identifier, stages=stages, upstreamErrors=list(traffic.values()),
                affectedStages=sorted(set(failed) | {r['stage'] for r in traffic.values()}),
                missingStages=[key for key in ('client','center') if not any(r['stage'] == key for r in stages)]
                + ([] if gateway else ['gateway']), upstreamAttempted=any(r['outbound'] for r in gateway) if gateway else None,
                controlPathObserved=write, platformSpend='unknown', autoRetry=False,
                action='原投手核对平台在投状态和原请求回执，管理员复核调控权限' if write else
                       '运维核对异常阶段，投手独立确认在投状态')


def release_evidence(base, identifier, root, checksum, rehearsal):
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import release
    plan, phase = release.verify(root.absolute(), checksum)
    record = load(rehearsal)
    require(phase == 0 and plan['build'] == identifier == record['build']
            and plan['generatedManifestSha256'] == sha(base / 'source/profiles/generated.json')
            and plan['rules'] == sha(base / 'source/profiles/production/center.json')
            and record['releaseSha256'] == checksum and record['mode'] == 'offline'
            and record['liveSwitch'] is False and record['wrongOrderDenied'] is True
            and record['wrongDigestDenied'] is True, '演练记录、发行清单或构建版本不匹配')
    versions = sorted(plan['supervisors']['manifests'])
    require(versions == record['supervisorBuilds'], '监督版本缺失')
    post = ('post', None, 0)
    cycle = [('apply','orgbravo',1), ('apply','orgalpha',2), ('post',None,2),
             ('rollback','orgalpha',1), ('rollback','orgbravo',0), post]
    expected = [dict(action=action, tenant=tenant, phase=phase, supervisor=version)
                for version in versions for action,tenant,phase in [post, *cycle, *cycle]]
    require(record['transitions'] == expected, '未按各监督版本完成两轮升降级')
    return dict(mode='offline', releaseSha256=checksum, evidenceSha256=sha(rehearsal),
                supervisorBuilds=versions, transitions=len(expected), liveSwitch=False)


def coverage(base, release_check=None):
    manifest = base / 'sha256.json'
    snapshot = sha(manifest)
    inventory = load(base / 'inventory.json')
    versions = load(manifest)
    build = (base / 'source/core/src/company/version.mjs')
    require(sha(build) == versions['source']['core/src/company/version.mjs'][0], '构建号文件已变化')
    identifier, = re.findall(r"^export const releaseBuild = '(\d+\.\d+\.\d+)';$", build.read_text(), re.M)
    rows = {}
    for group, suite in inventory.items():
        for case in suite['files']:
            key = suite['folder'] + '/' + case
            require('..' not in Path(key).parts and not Path(key).is_absolute(), '验收入口冲突')
            tree, path = key.split('/', 1)
            variants = rows.setdefault(key, dict(variants={}))['variants']
            require(group not in variants, '验收组存在重复入口')
            if suite['engine'] == 'clients' and case == 'clients.test.mjs':
                variants[group] = dict(engine=suite['engine'], state='external', attempts=[])
                continue
            require(sha(base / key) == versions[tree][path][0], '验收入口摘要异常')
            variants[group] = dict(engine=suite['engine'], state='restricted'
                             if suite['engine'] in RESTRICTED else 'unrun', attempts=[])
    for file in sorted((base / 'logs').glob('*.json')):
        entry = load(file)
        require(entry['manifest'] == snapshot and entry['build'] == identifier, '报告不属于本构建快照')
        suite = inventory[entry['name']]
        require(set(entry['files']) <= set(suite['files']), '验收范围异常')
        finished = entry['state'] == 'finished'
        log = entry['log']
        require(log == Path(log).name and log == f"{entry['name']}.{entry['attempt']}.log", '日志名称异常')
        if finished:
            require(sha(file.parent / log) == entry['logSha256'], '验收日志被替换')
        clean = (finished and entry['ok'] and entry['tests'] == entry['pass'] > 0 and entry['status'] == 0
                 and not any(entry[k] for k in ('fail','skipped','cancelled','todo','failed','skips')))
        for case in entry['files']:
            key = suite['folder'] + '/' + case
            rows[key]['variants'][entry['name']]['attempts'].append(dict(log=log, sha256=entry.get('logSha256'), number=entry['attempt'],
               scope='full' if entry['files'] == suite['files'] else 'partial',
               state='passed' if clean else 'needsReview' if finished else 'unfinished'))
    for item in rows.values():
        for variant in item['variants'].values():
            if variant['attempts'] and variant['state'] != 'external':
                variant['attempts'].sort(key=lambda attempt: attempt['number'])
                variant['state'] = variant['attempts'][-1]['state']
        states = {variant['state'] for variant in item['variants'].values()}
        item['state'] = next(s for s in ('needsReview','unfinished','external','restricted','unrun','passed') if s in states)
    risks = {name: {path:rows.get(path,{}).get('state','notRegistered') for path in paths} for name,paths in RISKS.items()}
    counts = {state:sum(item['state'] == state for item in rows.values())
              for state in ('passed','needsReview','unfinished','restricted','unrun','external')}
    outstanding = ['原生 Windows x64', '异机恢复', '平台结果']
    evidence = None
    if release_check:
        evidence = release_evidence(base, identifier, *release_check)
    else:
        outstanding.insert(0, '双中心逆序回退与重升')
    return dict(build=identifier, snapshot=snapshot, unit='uniqueTestFile', counts=counts, evidence=rows,
                risks=risks, rehearsal=evidence, requiresSeparateEvidence=outstanding,
                releaseAuthorized=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='按关联编号定位跨阶段故障，或按冻结快照汇总验收覆盖。')
    actions = parser.add_subparsers(dest='action', required=True)
    inspect = actions.add_parser('trace')
    inspect.add_argument('--tenant', required=True, choices=TENANTS)
    inspect.add_argument('--trace-id', required=True)
    inspect.add_argument('logs', nargs='+', type=Path)
    audit = actions.add_parser('coverage')
    audit.add_argument('snapshot', type=Path)
    audit.add_argument('--release', type=Path)
    audit.add_argument('--sha256')
    audit.add_argument('--rehearsal', type=Path)
    args = parser.parse_args()
    try:
        if args.action == 'trace':
            result = trace(args.tenant, args.trace_id, args.logs)
        else:
            release_check = args.release, args.sha256, args.rehearsal
            require(not any(release_check) or all(release_check), '须同时提供发行目录、摘要及演练报告')
            result = coverage(args.snapshot, release_check if all(release_check) else None)
        print(json.dumps(result, ensure_ascii=False, indent=2))
    except Exception:
        print('未找到匹配记录，或记录格式、来源和摘要未通过核验。', file=sys.stderr)
        sys.exit(1)
