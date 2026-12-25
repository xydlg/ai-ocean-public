import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { orgalphaAccessToken } from '../src/observation/orgalpha-grant.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const validGrant = {app_id:'9000000000000101',access_token:'fixture-access',refresh_token:'fixture-refresh'};
const reportBase = 'https://center.example.invalid/bridge/public/api/oceanengine/v2';
const retiredBase = 'https://center.example.invalid/bridge/public/api/oceanengine/orgalpha/v1';
const reportToken = 'offline-report-bearer-'.repeat(3);

async function fixtureDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(),'api-cli-test-'));
  t.after(() => rm(directory,{recursive:true,force:true}));
  return directory;
}

async function grantFile(t) {
  const directory = await fixtureDirectory(t);
  const path = join(directory,'grant.json');
  await writeFile(path,JSON.stringify(validGrant),{mode:0o600});
  return {directory,path};
}

function cliRunner(directory,mock) {
  return (command,credentials={},input,args=[]) => spawnSync(process.execPath,['--import',mock,cli,command,...args],{
    env:{HOME:directory,...credentials},cwd:directory,input,encoding:'utf8',timeout:10_000,
  });
}

async function gatewayFixture(t,reply,configuredBase=reportBase) {
  const directory = await fixtureDirectory(t);
  const config = join(directory,'.config/ai-ocean-public');
  const configPath = join(config,'orgalpha-report.env');
  const calls = join(directory,'requests');
  const mock = join(directory,'fixture.mjs');
  await mkdir(config,{recursive:true});
  await writeFile(configPath,`ORGALPHA_REPORT_BASE_URL=${configuredBase}/\r\nORGALPHA_REPORT_TOKEN=${reportToken}\r\n`,{mode:0o600});
  await writeFile(mock,`
    import assert from 'node:assert/strict';
    import {appendFileSync} from 'node:fs';
    globalThis.fetch = async (url, {headers,method,redirect,signal}) => {
      appendFileSync(${JSON.stringify(calls)},url.href+'\\n');
      assert.equal(method,'GET');
      assert.equal(redirect,'error');
      assert.ok(url.href.startsWith(${JSON.stringify(reportBase+'/')}));
      assert.ok(signal instanceof AbortSignal);
      assert.equal(headers.Authorization,'Bearer '+${JSON.stringify(reportToken)});
      ${reply}
    };
  `);
  return {run:cliRunner(directory,mock),configPath,calls};
}

test('营销预检命令只在本地构造请求，完整保留大 ID，拒绝附加执行参数',async t=>{
  const {run,calls}=await gatewayFixture(t,"throw new Error('unexpected request');");
  const advertiserId='90071992547409931', objectId='90071992547409933';
  const input=JSON.stringify({channel:'marketing',kind:'promotion_budget',advertiserId,unit:'yuan',
    rows:[{advertiserId,objectType:'promotion',objectId,expected:'50.50',target:'100.20'}]});
  const result=run('marketing-preview',{},input);
  assert.equal(result.status,0,result.stderr);
  const plan=JSON.parse(result.stdout);
  assert.equal(plan.mode,'local-preview');
  assert.equal(plan.platformVerified,false);
  assert.equal(plan.read.method,'GET');
  assert.equal(plan.write.path,'/open_api/v3.0/promotion/budget/update/');
  assert.ok(plan.write.body.includes(objectId));
  for (const bad of [run('marketing-preview',{},input,['--execute']),
    run('marketing-preview',{},input.replace('promotion_budget','unknown')),
    run('marketing-preview',{},'{"access_token":"secret" invalid}')]) {
    assert.equal(bad.status,1);
    assert.equal(bad.stdout,'');
    assert.doesNotMatch(bad.stderr,/secret/u);
  }
  await assert.rejects(readFile(calls),{code:'ENOENT'});
});

test('CLI 对旧授权变量报错，通过兼容或企业入口都不会绕过网关', async t => {
  const {path} = await grantFile(t);
  const {run,calls} = await gatewayFixture(t,`throw new Error('unexpected request');`);
  const query = {advertiserId:'10001',startDate:'2026-11-27',endDate:'2026-11-29'};
  for (const result of [run('api-daily',{OE_GRANT_FILE:path},JSON.stringify(query)),
    run('api-accounts',{OE_ACCESS_TOKEN:'injected'}),
    run('api-accounts',{OE_GRANT_FILE:path},undefined,['--company','orgbravo'])]) {
    assert.equal(result.status,1);
    assert.equal(result.stdout,'');
    assert.match(result.stderr,/OE_GRANT_FILE.*OE_ACCESS_TOKEN/u);
    assert.doesNotMatch(result.stderr,/injected|fixture-access|fixture-refresh/u);
  }
  const invalid = run('api-daily',{},'{"access_token":"secret" invalid}');
  assert.equal(invalid.status,1);
  assert.doesNotMatch(invalid.stderr,/secret/);
  await assert.rejects(readFile(calls),{code:'ENOENT'});
});

test('CLI 兼容同域名 v1 路径，用两家 v2 请求保留长户号、授权目录和默认日报输出',async t => {
  const advertiserId = '90071992547409931234';
  const otherId = '90071992547409931235';
  const role = {accountId:'90071992547409931235',accountType:'CUSTOMER_ADMIN'};
  const direct = {accountId:advertiserId,accountType:'ADVERTISER'};
  const summary = {...role,isValid:true,status:'expanded',advertiserCount:1};
  const directSummary = {...direct,isValid:true,status:'direct',advertiserCount:1};
  const orgalpha={advertisers:[{advertiserId,name:'授权户',company:'orgalpha',authorizations:[role,role,direct]}],
    authorizations:[summary,summary,directSummary]};
  const orgbravo={advertisers:[{advertiserId:otherId,name:'授权户',company:'orgbravo',authorizations:[role]}],
    authorizations:[summary]};
  const query = {advertiserId,startDate:'2026-11-27',endDate:'2026-11-29'};
  const totals = {spendFen:9007199254740901,impressions:20,clicks:3,conversions:1};
  const daily = {source:'oceanengine-api',...query,days:[{date:query.startDate,...totals}],totals};
  const {run,calls} = await gatewayFixture(t,`
    if (url.href===${JSON.stringify(reportBase+'/orgalpha/accounts?includeCompany=1')}) return Response.json(${JSON.stringify(orgalpha)});
    if (url.href===${JSON.stringify(reportBase+'/orgbravo/accounts?includeCompany=1')}) return Response.json(${JSON.stringify(orgbravo)});
    assert.equal(url.origin+url.pathname,${JSON.stringify(reportBase+'/orgalpha/daily')});
    const edition = process.env.FIXTURE_EDITION;
    assert.deepEqual(Object.fromEntries(url.searchParams),{...${JSON.stringify(query)},...(edition && {edition})});
    const dataTopic = edition === 'standard' && !process.env.FIXTURE_INVALID_TOPIC ? 'STD_BASIC_DATA' : 'BASIC_DATA';
    return Response.json({...${JSON.stringify(daily)},...(edition && {edition,dataTopic})});
  `,retiredBase);
  const directory = run('api-accounts');
  assert.equal(directory.status,0,directory.stderr);
  assert.deepEqual(JSON.parse(directory.stdout),{
    advertisers:[{advertiserId,name:'授权户',authorizations:[{...role,appTenant:'orgalpha'},direct]},
      {advertiserId:otherId,name:'授权户',authorizations:[{...role,appTenant:'orgbravo'}]}],
    authorizations:[{...summary,appTenant:'orgalpha'},directSummary,{...summary,appTenant:'orgbravo'}],
  });
  const report = run('api-daily',{},JSON.stringify(query));
  assert.equal(report.status,0,report.stderr);
  assert.deepEqual(JSON.parse(report.stdout),daily);
  for (const [edition,dataTopic] of [['standard','STD_BASIC_DATA'],['marketing','BASIC_DATA']]) {
    const explicit = run('api-daily',{FIXTURE_EDITION:edition},JSON.stringify({...query,edition}));
    assert.equal(explicit.status,0,explicit.stderr);
    assert.deepEqual(JSON.parse(explicit.stdout),{...daily,edition,dataTopic});
  }
  const wrongTopic = run('api-daily',{FIXTURE_EDITION:'standard',FIXTURE_INVALID_TOPIC:'1'},
    JSON.stringify({...query,edition:'standard'}));
  assert.equal(wrongTopic.status,1);
  assert.equal(wrongTopic.stdout,'');
  assert.match(wrongTopic.stderr,/响应无效/u);
  const invalidEdition = run('api-daily',{},JSON.stringify({...query,edition:'both'}));
  assert.equal(invalidEdition.status,1);
  assert.equal(invalidEdition.stdout,'');
  assert.match(invalidEdition.stderr,/智擎版或标准版/u);
  const invalid = run('api-daily',{},JSON.stringify({...query,advertiserId:Number(advertiserId)}));
  assert.equal(invalid.status,1);
  assert.match(invalid.stderr,/户号/);
  assert.equal(invalid.stdout,'');
  const urls = (await readFile(calls,'utf8')).trimEnd().split('\n');
  for (const company of ['orgalpha','orgbravo']) {
    assert.equal(urls.filter(url=>url===`${reportBase}/${company}/accounts?includeCompany=1`).length,5);
  }
  assert.equal(urls.filter(url=>url.startsWith(reportBase+'/orgalpha/daily?')).length,4);
  assert.equal(urls.length,14);
  assert.ok(urls.every(url=>!url.includes(reportToken) && !url.includes(retiredBase)));
});

test('CLI 指定公司时只走该公司 v2，失效直接报错',async t=>{
  const companyBase='https://center.example.invalid/bridge/public/api/oceanengine/v2/orgbravo';
  const advertiserId='90071992547409931234',startDate='2026-11-27',endDate=startDate;
  const query={advertiserId,startDate,endDate,edition:'standard'};
  const accounts={advertisers:[{advertiserId,name:null}]};
  const totals={spendFen:0,impressions:0,clicks:0,conversions:0};
  const daily={source:'oceanengine-api',...query,dataTopic:'STD_BASIC_DATA',days:[],totals};
  const {run,calls}=await gatewayFixture(t,`
    if (url.href===${JSON.stringify(companyBase+'/accounts')}) return Response.json(${JSON.stringify(accounts)});
    assert.equal(url.origin+url.pathname,${JSON.stringify(companyBase+'/daily')});
    assert.deepEqual(Object.fromEntries(url.searchParams),${JSON.stringify(query)});
    if (process.env.FIXTURE_DOWN) return Response.json({error:'offline'},{status:503});
    return Response.json(${JSON.stringify(daily)});
  `);
  const argv=['--company','orgbravo'];
  const directory=run('api-accounts',{},undefined,argv);
  assert.equal(directory.status,0,directory.stderr);
  assert.deepEqual(JSON.parse(directory.stdout),accounts);
  const report=run('api-daily',{},JSON.stringify(query),argv);
  assert.equal(report.status,0,report.stderr);
  assert.deepEqual(JSON.parse(report.stdout),daily);
  const unavailable=run('api-daily',{FIXTURE_DOWN:'1'},JSON.stringify(query),argv);
  assert.equal(unavailable.status,1);
  assert.equal(unavailable.stdout,'');
  assert.match(unavailable.stderr,/暂不可用/u);
  for (const args of [['--company','../orgalpha'],['--company'],[...argv,'--company','orgalpha']]) {
    const invalid=run('api-accounts',{},undefined,args);
    assert.equal(invalid.status,1);
    assert.equal(invalid.stdout,'');
    assert.match(invalid.stderr,/--company|报表公司/u);
  }
  const paths=(await readFile(calls,'utf8')).trimEnd().split('\n').map(url=>url.split('?')[0]);
  assert.deepEqual(paths,[companyBase+'/accounts',companyBase+'/daily',companyBase+'/daily']);
});

test('CLI 在目录网关错误时只报脱敏错误，每家只查一次',async t => {
  const {run,calls} = await gatewayFixture(t,`
    assert.equal(url.pathname.split('/').at(-1),'accounts');
    assert.equal(url.search,'?includeCompany=1');
    const token = headers.Authorization;
    if (process.env.FIXTURE_MODE==='network') throw new Error(token);
    if (process.env.FIXTURE_MODE==='invalid') return new Response(token);
    const status = Number(process.env.FIXTURE_MODE);
    return Response.json({error:token},{status,headers:{'Retry-After':'37'}});
  `);
  for (const [mode,message] of [['401',/凭据.*授权/u],['429',/过于频繁.*37/u],['network',/请求失败/u],['invalid',/响应无效/u]]) {
    const result = run('api-accounts',{FIXTURE_MODE:mode});
    assert.equal(result.status,1);
    assert.equal(result.stdout,'');
    assert.match(result.stderr,message);
    assert.ok(!result.stderr.includes(reportToken));
  }
  const urls = (await readFile(calls,'utf8')).trimEnd().split('\n');
  assert.equal(urls.length,8);
  for (const company of ['orgalpha','orgbravo']) {
    assert.equal(urls.filter(url=>url===`${reportBase}/${company}/accounts?includeCompany=1`).length,4);
  }
});

test('CLI 合并目录失败时不返回部分结果，单户只可由健康侧独立确认',async t=>{
  const advertiserId='90071992547409931234',startDate='2026-11-27',endDate=startDate;
  const query={advertiserId,startDate,endDate};
  const daily={source:'oceanengine-api',...query,days:[],totals:{spendFen:0,impressions:0,clicks:0,conversions:0}};
  const {run,calls}=await gatewayFixture(t,`
    if (url.href===${JSON.stringify(reportBase+'/orgalpha/accounts?includeCompany=1')}) return new Response('private',{status:429,headers:{'Retry-After':'27'}});
    if (url.href===${JSON.stringify(reportBase+'/orgbravo/accounts?includeCompany=1')}) return Response.json({
      advertisers:[{...${JSON.stringify({advertiserId,name:null,company:'orgbravo'})},authorizations:[]}],authorizations:[],
    });
    assert.equal(url.origin+url.pathname,${JSON.stringify(reportBase+'/orgbravo/daily')});
    return Response.json(${JSON.stringify(daily)});
  `);
  const list=run('api-accounts');
  assert.equal(list.status,1);
  assert.equal(list.stdout,'');
  assert.match(list.stderr,/过于频繁.*27/u);
  const report=run('api-daily',{},JSON.stringify(query));
  assert.equal(report.status,0,report.stderr);
  assert.deepEqual(JSON.parse(report.stdout),daily);
  const missing=run('api-daily',{},JSON.stringify({...query,advertiserId:'8'}));
  assert.equal(missing.status,1);
  assert.equal(missing.stdout,'');
  assert.match(missing.stderr,/过于频繁.*27/u);
  const urls=(await readFile(calls,'utf8')).trimEnd().split('\n');
  assert.equal(urls.length,7);
  assert.equal(urls.filter(url=>url.startsWith(reportBase+'/orgbravo/daily?')).length,1);
});

test('CLI 拒绝不安全的 HTTPS 凭据配置，且在发请求前停止',async t => {
  const {run,configPath,calls} = await gatewayFixture(t,`return Response.json({advertisers:[],authorizations:[]});`);
  const validConfig = `ORGALPHA_REPORT_BASE_URL=${reportBase}\nORGALPHA_REPORT_TOKEN=${reportToken}\n`;
  for (const [config,mode] of [[validConfig,0o644],
    [validConfig.replace(reportBase,'https://other.invalid/v1'),0o600],
    [validConfig.replace('https://','http://'),0o600],
    [validConfig.replace('center.example.invalid','other.invalid'),0o600],
    [validConfig.replace(reportBase,retiredBase.replace('center.example.invalid','other.invalid')),0o600],
    [validConfig.replace('center.example.invalid','center.example.invalid.other.invalid'),0o600],
    [validConfig+`ORGALPHA_REPORT_TOKEN=${reportToken}\n`,0o600]]) {
    await writeFile(configPath,config);
    await chmod(configPath,mode);
    const result = run('api-accounts');
    assert.equal(result.status,1);
    assert.equal(result.stdout,'');
    assert.match(result.stderr,/配置.*权限/u);
    assert.ok(!result.stderr.includes(reportToken));
  }
  await assert.rejects(readFile(calls),{code:'ENOENT'});
});

test('每次打开当前授权，校验应用、过期时间和私有文件权限', async t => {
  const {path} = await grantFile(t);
  const env = {OE_GRANT_FILE:path};
  assert.equal(await orgalphaAccessToken(env),validGrant.access_token);
  await writeFile(path,JSON.stringify({...validGrant,access_token:'rotated'}));
  assert.equal(await orgalphaAccessToken(env),'rotated');
  for (const [fields,reason] of [[{app_id:'1'},/应用 ID/],[{access_token_expires_at:1},/过期/],[{access_token:''},/缺少/]]) {
    await writeFile(path,JSON.stringify({...validGrant,...fields}));
    await assert.rejects(orgalphaAccessToken(env),reason);
  }
  await chmod(path,0o644);
  await assert.rejects(orgalphaAccessToken(env),/私有权限/);
  await assert.rejects(orgalphaAccessToken({...env,OE_ACCESS_TOKEN:'another-token'}),/其中一项/);
});
