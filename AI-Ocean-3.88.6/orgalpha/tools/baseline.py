from pathlib import Path
import hashlib,json
root=Path(__file__).resolve().parents[1]
project=root.parent
stages=project/'outputs'
src=project/'AI-Ocean-2.2'
pack=stages/'企业乙2.2.1-正式上线/2.2.1'
def render(s):
    for old,new in [('示例乙企业有限公司','示例甲企业有限公司'),('9000000000000102','9000000000000101'),('oe-delivery-orgalpha.sock','oe-delivery-other.sock'),('Orgbravo','Orgalpha'),('ORGBRAVO','ORGALPHA'),('orgbravo','orgalpha'),('企业乙','企业甲'),('4328','4329'),('4338','4339'),("ai-ocean', '2.0","ai-ocean', 'orgalpha', '2.0"),("ai-ocean','2.0","ai-ocean','orgalpha','2.0"),('ai-ocean/2.0','ai-ocean/orgalpha/2.0')]:
        s=s.replace(old,new)
    return s
def baseline():
    result={}
    groups={}
    def add(group,path,rel):
        if not path.is_file() or path.name.startswith('.') or '__pycache__' in path.parts: return
        key=render(str(rel))
        groups.setdefault(group,[]).append(key)
        data=render(path.read_text()).encode()
        if key in result and result[key]!=data:
            print('优先使用正式服务或客户端文件',key)
            return
        result[key]=data
    for group,d in [('Center',stages/'cutover-now/ai/Center'),('Desktop',pack/'Desktop'),('Demo',pack/'Demo')]:
        for path in sorted(d.rglob('*')): add(group,path,path.relative_to(d))
    for folder in ['mac','windows']:
        for path in sorted((src/'deploy/orgbravo-v2'/folder).rglob('*')):
            if 'test' not in path.parts: add('tools',path,path.relative_to(src))
    for f in ['mac-build','mac-session','online','update-package','release-files','release','preferences','update-key','sign-update']:
        path=src/('scripts/orgbravo-'+f+'.mjs')
        add('tools',path,path.relative_to(src))
    return result,groups
if __name__=='__main__':
    files,groups=baseline()
    for name,data in files.items():
        path=root/name
        path.parent.mkdir(exist_ok=True,parents=True)
        with path.open('xb') as f:f.write(data)
        if name.endswith('.command'):path.chmod(0o755)
    (root/'tools/inputs.json').write_text(json.dumps(groups,ensure_ascii=False,indent=2)+'\n')
