from pathlib import Path
import argparse, json, re, shutil, sys
root=Path(__file__).resolve().parents[1]
groups=json.loads((root/'tools/inputs.json').read_text())
groups['Center']=[x for x in groups['Center'] if '.service.d/' not in x]
groups['Center']+=['src/orgalpha/'+x+'.mjs' for x in ('order-analysis','order-settings','ad-window','ad-archive','read-service','account-scope')]
groups['Reader']=[x for x in groups['Center'] if x.startswith('deploy/orgalpha-v2/oe-') or x.endswith('/publish-scope.py')]
groups['Reader']+=['src/orgalpha/read-service.mjs','src/orgalpha/ocean-core.mjs']
groups['Demo']+=[f for f in groups['Center']+groups['Desktop'] if f.startswith('src/')]
imports=re.compile(r"""(?:from\s*|import\s*\(?\s*)['"](\.{1,2}/[^'"?]+)['"]""")
def build(kind,target):
    out=target/kind
    if out.exists(): sys.exit(str(out)+' 输出已存在')
    out.mkdir(parents=True)
    todo=set(groups[kind])
    done=set()
    while todo:
        name=todo.pop()
        if name in done: continue
        done.add(name)
        src=root/name
        if src.resolve()!=src or not src.is_relative_to(root) or not src.is_file() or src.stat().st_nlink!=1:
            raise ValueError('发布源文件必须为项目内普通文件 '+name)
        data=src.read_text()
        if kind=='Desktop':
            data=re.sub(r"from '(\./|\.\./src/orgalpha/)(?:server-config|ocean-data)\.mjs'",r"from '\1client-validation.mjs'",data)
        if src.suffix in {'.mjs','.js'}:
            for entry in imports.findall(data):
                dep=(src.parent/entry).resolve().relative_to(root).as_posix()
                if not (root/dep).is_file(): raise RuntimeError(name+' 依赖不存在 '+dep)
                if kind=='Desktop' and dep not in groups[kind] and dep in groups['Center']: raise RuntimeError('禁止桌面端引用中心模块 '+name+' -> '+dep)
                todo.add(dep)
        dest=out/name
        dest.parent.mkdir(parents=True,exist_ok=True)
        dest.write_text(data)
        dest.chmod(0o755 if name.endswith('.command') else 0o644)
    print(kind,len(done))
if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('target',type=Path)
    parser.add_argument('kinds',nargs='*',default=['Desktop','Center','Demo'])
    opts=parser.parse_args()
    for kind in opts.kinds: build(kind,opts.target.resolve())
