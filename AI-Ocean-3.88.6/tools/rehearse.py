import argparse
from pathlib import Path
import json
import os
import shutil
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import release
from recovery import Invalid, require, sha


def exercise(base, checksum, clients):
    plan, phase = release.verify(base, checksum)
    require(phase == 0, '演练须从两中心旧版开始')
    supervisors = {version: release.OUTPUTS / folder / 'clients/release/stage'
                   for version, (folder, _) in release.CLIENTS.items()}
    supervisors[release.BUILD] = clients / 'stage'
    require(all(p.resolve(strict=True) == p and p.name == 'stage' for p in supervisors.values()), '仅允许隔离副本')
    cases = []
    with tempfile.TemporaryDirectory(dir=base.parent) as temp:
        root = Path(temp) / 'release'
        shutil.copytree(base, root, symlinks=True)
        def run(action, version, tenant, expected):
            args = argparse.Namespace(directory=root, sha256=checksum, action=action,
                                      supervisors=supervisors[version], tenant=tenant)
            row = release.switch(args)
            require(row['phase'] == expected and row['writesEnabled'] is False and
                    all(item['build'] == version and not item['installed'] for item in row['supervisors']),
                    '监督端构建或切换次序异常')
            cases.append(dict(action=action, tenant=tenant, phase=expected, supervisor=version))

        def rejected(fn, reason):
            try:
                fn()
            except Invalid as error:
                require(reason in str(error), '拒绝原因不匹配')
                return
            raise Invalid('错误摘要或异常切换未被拒绝')

        rejected(lambda: release.verify(root, '0' * 64), '发布清单摘要')
        for version, sha256 in plan['supervisors']['manifests'].items():
            run('post', version, None, 0)
            for _ in range(2):
                rejected(lambda: run('apply', version, 'orgalpha', 1), '切换次序')
                run('apply', version, 'orgbravo', 1)
                run('apply', version, 'orgalpha', 2)
                run('post', version, None, 2)
                rejected(lambda: run('rollback', version, 'orgbravo', 1), '切换次序')
                changed = root / 'clients' / (version + '.json')
                origin = changed.read_bytes()
                changed.write_bytes(origin + b' ')
                rejected(lambda: run('rollback', version, 'orgalpha', 1), '监督清单')
                require(sha(changed) != sha256, '验收未触发摘要变化')
                changed.write_bytes(origin)
                run('rollback', version, 'orgalpha', 1)
                run('rollback', version, 'orgbravo', 0)
                run('post', version, None, 0)
    require(release.verify(base, checksum) == (plan, phase), '演练改变了原候选包')
    return dict(build=release.BUILD, releaseSha256=checksum, supervisorBuilds=list(supervisors),
                transitions=cases, wrongOrderDenied=True, wrongDigestDenied=True, mode='offline', liveSwitch=False)


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description='在新副本中按每套监督应用复验 post、逆序回退、重升和错误摘要拒绝。')
    parser.add_argument('--directory', type=Path, required=True)
    parser.add_argument('--sha256', required=True)
    parser.add_argument('--clients', type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(exercise(args.directory.absolute(), args.sha256, args.clients.absolute()), ensure_ascii=False))
