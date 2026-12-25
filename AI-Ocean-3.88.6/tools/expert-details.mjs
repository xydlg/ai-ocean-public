import {readFileSync, statSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {isDeepStrictEqual, parseArgs} from 'node:util';
import assert from 'node:assert/strict';

async function run() {
  const {positionals, values} = parseArgs({allowPositionals:true, options:Object.fromEntries(
    ['company','file','version','previous','isolated'].map(k=>[k,{type:'string'}]))});
  const [action] = positionals;
  const {company, file, version, previous} = values;
  assert.ok(values.isolated === undefined || action === 'verify' && company === 'orgalpha');
  const hash = /^[a-f0-9]{64}$/u;
  assert.ok(positionals.length===1 && ['plan','install','verify'].includes(action) &&
    ['orgbravo','orgalpha'].includes(company) && file && hash.test(version) &&
    (action==='install' ? previous==='empty' || hash.test(previous) : previous===undefined));
  const load = module => import('../'+company+'/src/'+company+'/'+module+'.mjs');
  const {parseServerJson, hasFields} = await load('server-config');
  const {validExpertFile} = await load('expert-catalog');
  assert.ok(statSync(file).size<=512*1024);
  const input = parseServerJson(readFileSync(file));
  const rows = input.filter(row=>row.company===company);
  assert.ok(input.every(row=>hasFields(row,['company','id','checks','stage','condition','level','detail'],['label']) &&
    ['orgbravo','orgalpha'].includes(row.company)) && rows.length);
  const entries = rows.map(({company,label,...row})=>row);
  const payload = {schema:1,company,version,entries};
  assert.ok(validExpertFile(payload));
  const data=Buffer.from(JSON.stringify(payload));
  assert.ok(data.length<=128*1024);
  const {readClientConfig,centerConnection} = await load('client-config');
  const {callCenter,centerState} = await load('client-center');
  const {centerUrl,token,storageBinding} = readClientConfig();
  const conn=centerConnection(centerUrl,token,storageBinding);
  const {createCenterClock}=await load('center-time');
  conn.clock=createCenterClock({localNow:Date.now,monotonicNow:()=>performance.now()});
  const result=await callCenter(conn,'/api/control',{action:'workspace',domain:'knowledge',
    request:{action:'expertStatus'}},AbortSignal.timeout(12000));
  assert.ok(result.data.company===company && result.data.version===version &&
    isDeepStrictEqual(result.data.entries,entries.map(({detail,...e})=>e)));
  const code=readFileSync(new URL('./expert-install.py',import.meta.url),'utf8');
  const command=code+'\nexecute('+[action,previous??'',data.toString('base64')].map(s=>JSON.stringify(s)).join(',')+')\n';
  const receipt=JSON.parse(execFileSync('ssh',['-o','BatchMode=yes','-o','ConnectTimeout=8','deploy.example.invalid',
    'nice -n 15 python3 -IB -'],{input:command,encoding:'utf8',timeout:24000,stdio:['pipe','pipe','pipe']}));
  const digest=createHash('sha256').update(data).digest('hex');
  assert.ok(receipt.company===company && receipt.version===version && receipt.sha256===digest &&
    receipt.count===entries.length && (action==='plan' || receipt.current===digest));
  if (action==='verify') {
    const view=await centerState(conn,AbortSignal.timeout(15000),'summary',undefined,'query');
    const expert=view.health?.expert;
    assert.ok(view.company===company && view.health.knowledge?.admin===true && expert?.version===version);
    const isolated=values.isolated===undefined ? [] : parseServerJson(readFileSync(values.isolated));
    Object.assign(receipt,verifyDelivery({company,expert,entries,isolated}));
  }
  return receipt;
}

export function verifyDelivery({company,expert,entries,isolated}) {
  assert.ok(Array.isArray(isolated) && new Set(isolated).size===isolated.length &&
    (!isolated.length || company==='orgalpha' && isolated.every(id=>entries.some(r=>r.id===id && r.level==='check'))));
  const seen=new Map(expert.catalog.map(row=>[row.ref,row]));
  const tokens=new Map();
  for(const item of expert.items) for(const origin of item.slots ? Object.values(item.slots).flat() : item.origins) {
    assert.ok(!tokens.has(origin.token) && seen.has(origin.ref));
    tokens.set(origin.token,origin.ref);
  }
  const id=parts=>createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0,16);
  assert.ok(seen.size===expert.catalog.length && seen.size+isolated.length===entries.length);
  const masked=[], delivered=[];
  const used=new Set();
  for(const row of entries) {
    const keys=row.checks.map(code=>id([company,row.id,[code,row.stage,row.condition,row.level].join('.')]));
    if (isolated.includes(row.id)) {
      assert.ok(keys.every(key=>!tokens.has(key)));
      continue;
    }
    const ref=tokens.get(keys[0]), item=seen.get(ref);
    assert.ok(item && keys.every(key=>tokens.get(key)===ref) && !used.has(ref));
    used.add(ref);
    assert.ok(['checks','stage','condition','level'].every(k=>isDeepStrictEqual(item[k],row[k])) &&
      item.ref===id([company,row.id,item.detail,!!item.background]));
    if (!isDeepStrictEqual(item.detail,row.detail)) {
      assert.ok(row.level==='check' && (row.detail.grade==='background' ? item.background===undefined : item.background===true));
      assert.deepEqual(item.detail,{grade:row.detail.grade==='background'?'background':'pending',scene:'baseline',
        context:[row.stage==='any'?'sameGroup':row.stage],facts:[{window:'total',change:'unknown'}],limits:['partial','noProof']});
      masked.push(row.id);
    }
    delivered.push({id:row.id,ref});
    for (const key of keys) tokens.delete(key);
  }
  assert.equal(tokens.size,0);
  assert.equal(used.size,seen.size);
  return {received:seen.size,checks:expert.catalog.reduce((n,r)=>n+r.checks.length,0),published:expert.published,
    background:expert.catalog.filter(row=>row.background||row.detail.grade==='background').length,isolated,masked,delivered};
}

if (import.meta.main) try {
  console.log(JSON.stringify(await run()));
} catch (error) {
  console.error(JSON.stringify({ok:false,status:error.status,code:error.code,
    error:'详情未核实，请检查文件格式、设备权限、目录版本、来源顺序、摘要和连接。先重新 plan，禁止盲重试。'}));
  process.exitCode=1;
}
