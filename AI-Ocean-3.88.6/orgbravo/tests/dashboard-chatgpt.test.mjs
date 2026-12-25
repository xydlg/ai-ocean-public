import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createChatGPT } from '../src/dashboard/chatgpt.mjs';
import { issuer, resource, oauthScopes, readAnalysis, requestJson, verifyIdentity } from '../src/dashboard/chatgpt-protocol.mjs';

const {publicKey, privateKey} = generateKeyPairSync('rsa',{modulusLength:2048});
const jwk = {...publicKey.export({format:'jwk'}), kid:'key-1', alg:'RS256', use:'sig'};
const encoded = x => Buffer.from(JSON.stringify(x)).toString('base64url');
const token = (body, customHeader={}) => {
  const data = encoded({kid:jwk.kid, alg:'RS256', ...customHeader}) + '.' + encoded(body);
  return data + '.' + sign('RSA-SHA256',Buffer.from(data),privateKey).toString('base64url');
};
const stream = text => new Response(text,{headers:{'Content-Type':'text/event-stream'}});
const line = obj => 'data: ' + JSON.stringify(obj) + '\r\n\r\n';
const namedEvent = (message, newline = '\n') =>
  'event: ' + message.type + newline + 'data: ' + JSON.stringify(message) + newline + newline;
const completedResponse = {id:'resp_test',object:'response',status:'completed',output:[]};
const completedEvent = {type:'response.completed',response:completedResponse};
const withoutContentType = text => new Response(Buffer.from(text));

async function harness(t) {
  const directory = await mkdtemp(join(tmpdir(),'dashboard-siwc-test-'));
  t.after(() => rm(directory,{recursive:true,force:true}));
  const state = { now:1_800_000_000_000, subject:'subject', client:'oaiapp_test', scope:oauthScopes, requests:[], refreshes:0, exchanges:0 };
  function claims() { return { iss:issuer, aud:state.client, sub:state.subject, exp:state.now/1000+3600, email:'operator@example.invalid' }; }
  async function send(url, options={}) {
    assert.equal(options.redirect,'error');
    state.requests.push(url);
    if (url.endsWith('/.well-known/jwks.json')) return Response.json({keys:[jwk]});
    if (url.endsWith('/.well-known/openid-configuration')) return Response.json({issuer,revocation_endpoint:issuer+'/oauth/revoke'});
    if (url.endsWith('/oauth/revoke')) { state.revoked = options.body.get('token'); return new Response(null,{status:200}); }
    if (url.endsWith('/oauth/token')) {
      assert.equal(options.body.get('client_id'),state.client);
      assert.equal(options.body.get('resource'),resource);
      if (options.body.get('grant_type') === 'refresh_token') {
        state.refreshes++;
        assert.equal(options.body.get('refresh_token'),'refresh-1');
        assert.equal(options.body.has('scope'),false);
        if (state.refused) return Response.json({error:state.refreshError ?? 'invalid_grant'},{status:state.refreshStatus ?? 400});
        return Response.json({access_token:'access-2', refresh_token:'refresh-2', token_type:'Bearer', expires_in:3600, scope:state.scope});
      }
      state.exchanges++;
      assert.equal(options.body.get('redirect_uri'),state.auth.get('redirect_uri'));
      assert.equal(createHash('sha256').update(options.body.get('code_verifier')).digest('base64url'),state.auth.get('code_challenge'));
      return Response.json({access_token:'access-1', refresh_token: state.noRefresh ? undefined : 'refresh-1', token_type:'Bearer', expires_in:3600, scope:state.scope,
        id_token:token({...claims(), nonce:state.auth.get('nonce'), ...state.invalid})});
    }
    if (url === resource+'/models') {
      if (state.catalog) return state.catalog();
      if (state.modelError) return Response.json({error:{code:state.modelError.code}}, {status:state.modelError.status});
      state.bearer = options.headers.Authorization;
      return Response.json({models:[{visibility:'list',slug:'allowed'},{visibility:'hide',slug:'hidden'}]});
    }
    if (url === resource+'/responses') {
      if (state.responseError) return Response.json({error:state.responseError.body}, {status:state.responseError.status});
      state.inference = JSON.parse(options.body);
      if (state.analysisResponse) return state.analysisResponse(options);
      return stream(line({type:'response.output_text.delta',delta:'{"decision":'})+
        line({type:'response.output_text.delta',delta:'"hold"}'})+line({type:'response.completed'}));
    }
    throw new Error('unexpected URL');
  }
  const options = {directory,fetch:send,now:()=>state.now};
  const providers = [];
  const create = () => { const p = createChatGPT(options); providers.push(p); return p; };
  t.after(()=>providers.forEach(item=>item.close()));
  const p = create();
  const begin = async (provider=p,options) => {
    const {url} = await provider.begin(options);
    state.auth = new URL(url).searchParams;
    return state.auth;
  };
  const callback = async (params={}) => {
    const callback = new URL(state.auth.get('redirect_uri'));
    callback.search = new URLSearchParams({code:'code',state:state.auth.get('state'),client_id:state.client,...params});
    return fetch(callback);
  };
  return {state,p,create,begin,callback,directory};
}

test('首登及重启复用注册、轮换一次、流式读取、退出时撤销最近的刷新令牌', async t => {
  const {p,state,begin,callback,directory,create} = await harness(t);
  assert.equal((await p.status()).connected,false);
  const a = await begin(), host = a.get('ext_agent_host_id');
  assert.equal(a.get('client_id'),'dynamic_agent_client');
  assert.equal(a.get('agent_name_hint'),'AI-Ocean');
  assert.match(a.get('redirect_uri'),/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
  assert.equal((await callback({state:'unrelated'})).status,400);
  assert.equal(state.exchanges,0);
  assert.equal((await callback()).status,200);
  assert.deepEqual(await p.status(),{connected:true,sharing:true,pending:false,account:'operator@example.invalid'});
  assert.equal((await stat(join(directory,'chatgpt','session.sqlite'))).mode & 0o777,0o600);
  const other = create();
  assert.deepEqual(await other.models(),['allowed']);
  state.now += 3_599_000;
  await Promise.all([other.models(),other.models()]);
  assert.equal(state.refreshes,1);
  assert.equal(state.bearer,'Bearer access-2');
  assert.deepEqual(await other.analyze({model:'allowed',instructions:'only the server sets this',input:'only business data'}),{decision:'hold'});
  assert.deepEqual(state.inference,{model:'allowed',instructions:'only the server sets this',input:[{role:'user',content:'only business data'}],store:false,stream:true});
  assert.equal((await other.disconnect()).connected,false);
  assert.equal(state.revoked,'refresh-2');
  const next = await begin(other);
  assert.equal(next.get('client_id'),state.client);
  assert.equal(next.get('ext_agent_host_id'),host);
  assert.equal(next.has('agent_name_hint'),false);
  assert.equal(next.has('id_token_hint'),false);
  assert.notEqual(next.get('state'),a.get('state'));
  assert.notEqual(next.get('code_challenge'),a.get('code_challenge'));
});

test('回调中的 scope 不能替代授权，重新登录拒绝跨身份替换',async t=>{
  const {p,state,begin,callback}=await harness(t);
  state.scope='openid email';
  await begin(); assert.equal((await callback({scope:oauthScopes})).status,200);
  assert.equal((await p.status()).sharing,false);
  await assert.rejects(p.models(),/授权/);
  assert.ok(!state.requests.includes(resource+'/models'));
  await begin(); state.scope=oauthScopes; state.subject='unexpected';
  assert.equal((await callback()).status,400);
  assert.equal((await p.status()).sharing,false);
  assert.equal((await p.status()).connected,true);
});

test('拒绝授权或动态注册编号缺失时不兑换，错误状态不发起推理',async t=>{
  const {p,state,begin,callback}=await harness(t);
  await begin(); assert.equal((await callback({error:'access_denied'})).status,400);
  await begin(); assert.equal((await callback({client_id:''})).status,400);
  assert.equal(state.exchanges,0);
  assert.equal((await p.status()).connected,false);
  await assert.rejects(p.analyze({model:'test',input:'test'}),/连接/);
});

test('刷新被撤销后清空本地授权且不重复尝试',async t=>{
  const {p,state,begin,callback}=await harness(t);
  await begin(); await callback();
  state.now+=3_599_000; state.refused=true;
  await assert.rejects(p.models(),/400/);
  assert.equal((await p.status()).connected,false);
  await assert.rejects(p.models(),/先连接/);
  assert.equal(state.refreshes,1);
});

test('拒绝不匹配的身份签名、颁发者、授权接收方、过期及 nonce',async()=>{
  const now=() => 1_800_000_000_000;
  const identity={iss:issuer,aud:'client',sub:'subject',exp:now()/1000+3600,nonce:'challenge'};
  const config={client:'client',nonce:'challenge',now,send:async()=>Response.json({keys:[jwk]})};
  for (const overrides of [{iss:'https://other.invalid'},{aud:'other'},{aud:['client','other']},{exp:now()/1000},{nonce:'incorrect'},{sub:null}]) {
    await assert.rejects(verifyIdentity(token({...identity,...overrides}),config),/校验失败/);
  }
  const original=token(identity);
  const chunks=original.split('.'); chunks[1]=encoded({...identity,sub:'attacker'});
  await assert.rejects(verifyIdentity(chunks.join('.'),config),/校验失败/);
  await assert.rejects(verifyIdentity(token(identity,{alg:'none'}),config),/校验失败/);
});

test('流未结束、上游失败、JSON 非法及 UTF-8 跨数据块',async()=>{
  await assert.rejects(readAnalysis(stream(line({type:'response.output_text.delta',delta:'{}'}))),/中断/);
  await assert.rejects(readAnalysis(stream(line({type:'response.failed'}))),/未完成/);
  await assert.rejects(readAnalysis(stream(line({type:'response.output_text.delta',delta:'not json'})+line({type:'response.completed'}))),/有效的 JSON/);
  const bytes=Buffer.from(line({type:'response.output_text.delta',delta:'{"说明":"暂停"}'})+line({type:'response.completed'}));
  const body=new ReadableStream({start(ctrl){for(const byte of bytes)ctrl.enqueue(Uint8Array.of(byte));ctrl.close();}});
  assert.deepEqual(await readAnalysis(stream(body)),{说明:'暂停'});
});

test('缺失 Content-Type 时解析跨数据块的 Responses SSE',async()=>{
  const bytes=Buffer.from(': keepalive\r\n\r\n'+
    namedEvent({type:'response.created',response:{...completedResponse,status:'in_progress'}},'\r\n')+
    namedEvent({type:'response.output_text.delta',delta:'{"说明":'},'\r\n')+
    namedEvent({type:'response.output_text.delta',delta:'"暂停"}'})+
    namedEvent(completedEvent).trimEnd());
  const body=new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    }
  });
  const response=new Response(body);
  assert.equal(response.headers.get('content-type'),null);
  assert.deepEqual(await readAnalysis(response),{说明:'暂停'});
});

test('缺失 Content-Type 时可从 Responses 完成事件提取最终文本',async()=>{
  const output=[{type:'message',content:[{type:'output_text',text:'{"decision":"hold"}'}]}];
  const body=namedEvent({...completedEvent,response:{...completedResponse,output}});
  assert.deepEqual(await readAnalysis(withoutContentType(body)),{decision:'hold'});
});

test('显式错误 Content-Type 时取消响应流',async()=>{
  for (const contentType of ['text/html','application/json','text/plain','']) {
    let read=false, cancelled=false;
    const body=new ReadableStream({
      pull(controller) {
        read=true;
        controller.enqueue(Buffer.from(namedEvent({type:'response.output_text.delta',delta:'{}'})+namedEvent(completedEvent)));
        controller.close();
      },
      cancel() { cancelled=true; }
    },{highWaterMark:0});
    const response=new Response(body,{headers:{'Content-Type':contentType}});
    await assert.rejects(readAnalysis(response),/无法识别的响应格式/,contentType);
    assert.equal(read,false);
    assert.equal(cancelled,true);
  }
});

test('缺失 Content-Type 时拒绝 HTML、空数据及非 Responses 事件',async()=>{
  const delta={type:'response.output_text.delta',delta:'{}'};
  const valid=namedEvent(delta)+namedEvent(completedEvent);
  for (const [label,body] of [
    ['HTML 中的 SSE 文本','<html>\n'+valid+'</html>'],
    ['普通 JSON','{"decision":"hold"}'],
    ['Chat Completions','data: {"object":"chat.completion.chunk","choices":[]}\n\ndata: [DONE]\n\n'],
    ['缺少事件名',line(delta)+namedEvent(completedEvent)],
    ['事件名与数据类型不匹配',valid.replace('event: response.completed','event: message')],
    ['完成事件中的其他协议对象',namedEvent(delta)+
      namedEvent({...completedEvent,response:{...completedResponse,object:'realtime.response'}})],
    ['完成事件中的非数组输出',namedEvent(delta)+
      namedEvent({...completedEvent,response:{...completedResponse,output:{}}})]
  ]) {
    await assert.rejects(readAnalysis(withoutContentType(body)),/无法识别的响应格式/,label);
  }
  for (const body of ['',': keepalive\n\nevent: response.completed\ndata:\n\ndata: [DONE]\n\n']) {
    await assert.rejects(readAnalysis(withoutContentType(body)),/未收到完成事件/);
  }
});

test('缺失 Content-Type 时继续校验完成状态、JSON 和拒绝事件',async()=>{
  const delta=namedEvent({type:'response.output_text.delta',delta:'{}'});
  await assert.rejects(readAnalysis(withoutContentType(delta+'data: [DONE]\n\n')),/中断/);
  await assert.rejects(readAnalysis(withoutContentType(delta+namedEvent({type:'response.completed'}))),/分析未完成/);
  const incomplete=namedEvent({...completedEvent,response:{...completedResponse,status:'incomplete'}});
  await assert.rejects(readAnalysis(withoutContentType(delta+incomplete)),/分析未完成/);
  const malformedEvent='event: response.created\ndata: blocked-test-detail\n\n';
  await assert.rejects(readAnalysis(withoutContentType(malformedEvent)),
    error=>/无效的 JSON 事件/.test(error.message) && !error.message.includes('blocked-test-detail'));
  const invalidOutput=namedEvent({type:'response.output_text.delta',delta:'not json'})+namedEvent(completedEvent);
  await assert.rejects(readAnalysis(withoutContentType(invalidOutput)),/未返回有效的 JSON 分析结果/);
  const refusal=namedEvent({type:'response.refusal.delta',delta:'refused'});
  await assert.rejects(readAnalysis(withoutContentType(delta+refusal+namedEvent(completedEvent))),/未完成本轮分析/);
  const code='subscription_sharing_usage_limit_exceeded';
  await assert.rejects(readAnalysis(withoutContentType(namedEvent({type:'error',code}))),{status:429,oauth:code});
});

test('缺失 Content-Type 时按实际字节限制响应并停止读取',async()=>{
  const chunk=Buffer.from(':'+'界'.repeat(256*1024)+'\n\n');
  let reads=0, cancelled=false;
  const body=new ReadableStream({
    pull(controller) {
      if (++reads === 7) controller.close();
      else controller.enqueue(chunk);
    },
    cancel() { cancelled=true; }
  },{highWaterMark:0});
  await assert.rejects(readAnalysis(new Response(body)),/分析响应超过大小限制/);
  assert.equal(reads,6);
  assert.equal(cancelled,true);
  const longOutput=namedEvent({type:'response.output_text.delta',delta:'x'.repeat(256*1024+1)});
  await assert.rejects(readAnalysis(withoutContentType(longOutput+namedEvent(completedEvent))),/分析结果超过大小限制/);
});

test('额度限制通过 HTTP 或已打开的事件流返回时保留恢复所需的状态',async()=>{
  await assert.rejects(readAnalysis(new Response(null,{status:429})),{status:429});
  const rejected={type:'response.failed',response:{error:{code:'subscription_sharing_usage_limit_exceeded'}}};
  await assert.rejects(readAnalysis(stream(line(rejected))),{status:429});
});

test('response.refusal.done 使已收到有效 JSON 的分析失败',async()=>{
  const delta={type:'response.output_text.delta',delta:'{"decision":"hold"}'};
  const refusal={type:'response.refusal.done',refusal:'refused'};
  const error={message:'ChatGPT 未完成本轮分析'};
  await assert.rejects(readAnalysis(stream(line(delta)+line(refusal)+line(completedEvent))),error);
  const body=namedEvent(delta)+namedEvent(refusal)+namedEvent(completedEvent);
  await assert.rejects(readAnalysis(withoutContentType(body)),error);
});

test('完成对象含拒绝内容时不采纳流式或同一消息中的 JSON',async()=>{
  const text='{"decision":"hold"}';
  const output=[{type:'message',content:[{type:'output_text',text},{type:'refusal',refusal:'refused'}]}];
  const completed={...completedEvent,response:{...completedResponse,output}};
  const error={message:'ChatGPT 未完成本轮分析'};
  await assert.rejects(readAnalysis(stream(line(completed))),error);
  const body=namedEvent({type:'response.output_text.delta',delta:text})+namedEvent(completed);
  await assert.rejects(readAnalysis(withoutContentType(body)),error);
});

test('只授权身份后可复用原注册再次同意，完整 scopes 经兑换才启用订阅',async t=>{
  const {p,state,begin,callback}=await harness(t);
  state.scope='openid email profile';
  await begin(); await callback({scope:oauthScopes});
  await assert.rejects(p.models(),/尚未授权/);
  const second=await begin();
  assert.equal(second.get('client_id'),state.client);
  assert.equal(second.get('prompt'),'consent');
  assert.equal(second.get('scope'),oauthScopes);
  state.scope=oauthScopes;
  assert.equal((await callback()).status,200);
  assert.equal((await p.status()).sharing,true);
  assert.deepEqual(await p.models(),['allowed']);
  assert.equal((await begin()).has('prompt'),false);
});

test('状态轮询不触发续期，无可用刷新令牌过期时明确引导重连',async t=>{
  const {p,state,begin,callback}=await harness(t);
  state.scope='openid email profile resource.invoke chatgpt.tokens.use.direct';
  state.noRefresh=true;
  await begin(); await callback();
  state.now+=3_590_000;
  assert.equal((await p.status()).sharing,true);
  assert.deepEqual(await p.models(),['allowed']);
  state.now+=11_000;
  assert.equal((await p.status()).connected,false);
  assert.match((await p.status()).error,/重新连接/);
  await assert.rejects(p.models(),/重新连接/);
  assert.equal(state.refreshes,0);
  assert.equal((await begin()).get('client_id'),state.client);
});

test('刷新中临时故障保留会话，轮换令牌已撤销时清除本地授权并保留注册',async t=>{
  const {p,state,begin,callback}=await harness(t);
  await begin(); await callback();
  state.now += 3_600_000;
  assert.equal((await p.status()).connected,true);
  state.refused=true; state.refreshError='temporarily_unavailable'; state.refreshStatus=503;
  await assert.rejects(p.models(),e=>e.status===503);
  assert.equal((await p.status()).connected,true);
  state.refreshStatus=400; state.refreshError={code:'refresh_token_invalidated'};
  await assert.rejects(p.models(),e=>e.status===400 && /重新连接/.test(e.message));
  assert.equal((await p.status()).connected,false);
  assert.equal(state.refreshes,2);
  assert.equal((await begin()).get('client_id'),state.client);
});

test('模型目录拒绝已失效的权限时停用共享，临时或地域限制保留原授权',async t=>{
  const {p,state,begin,callback,create}=await harness(t);
  await begin(); await callback();
  for (const failure of [{status:503,code:'subscription_sharing_usage_unavailable'},
    {status:403,code:'subscription_sharing_route_not_supported'}]) {
    state.modelError=failure;
    await assert.rejects(p.models(),e=>e.status===failure.status);
    assert.equal((await p.status()).sharing,true);
  }
  state.modelError={status:403,code:'chatpass_v2_scope_not_authorized'};
  await assert.rejects(p.models(),e=>e.status===403);
  const other=create();
  assert.equal((await other.status()).connected,true);
  assert.equal((await other.status()).sharing,false);
  await assert.rejects(other.analyze({model:'allowed',input:'test'}),/重新授权/);
  assert.equal(state.inference,undefined);
  assert.equal((await begin(other)).get('prompt'),'consent');
  delete state.modelError;
  assert.equal((await callback()).status,200);
  assert.deepEqual(await other.models(),['allowed']);
});

test('单次推理遭拒后保留账户身份和实际授权状态，避免自动重试或换通道',async t=>{
  const {p,state,begin,callback}=await harness(t);
  await begin(); await callback();
  state.responseError={status:429,body:{code:'subscription_sharing_usage_limit_exceeded'}};
  await assert.rejects(p.analyze({model:'allowed',input:'test'}),e=>e.status===429);
  assert.equal((await p.status()).sharing,true);
  state.responseError={status:403,body:{code:'subscription_sharing_user_not_eligible'}};
  await assert.rejects(p.analyze({model:'allowed',input:'test'}),e=>e.status===403);
  assert.equal((await p.status()).sharing,false);
  assert.match((await p.status()).error,/不具备/);
  assert.equal(state.requests.filter(url=>url.endsWith('/responses')).length,2);
  assert.equal((await begin()).has('prompt'),false);
});

test('分析的连接或读流中断显示中文，每轮只发送一次',async t=>{
  const {p,state,begin,callback}=await harness(t);
  await begin(); await callback();
  const analyze=()=>p.analyze({model:'allowed',input:'test'});
  const attempts=()=>state.requests.filter(url=>url===resource+'/responses').length;
  const message='ChatGPT 网络连接中断，本轮分析未完成';
  state.analysisResponse=()=>{
    const cause=Object.assign(new Error('test socket reset'),{code:'ECONNRESET'});
    throw new TypeError('fetch failed',{cause});
  };
  await assert.rejects(analyze(),{message});
  assert.equal(attempts(),1);

  let sent=false;
  state.analysisResponse=()=>stream(new ReadableStream({
    pull(controller) {
      if (sent) {
        const cause=Object.assign(new Error('test stream reset'),{code:'UND_ERR_SOCKET'});
        controller.error(new TypeError('terminated',{cause}));
      } else {
        controller.enqueue(Buffer.from(line({type:'response.output_text.delta',delta:'{"decision":'})));
        sent=true;
      }
    }
  },{highWaterMark:0}));
  await assert.rejects(analyze(),{message});
  assert.equal(attempts(),2);
  assert.equal((await p.status()).sharing,true);

  delete state.analysisResponse;
  assert.deepEqual(await analyze(),{decision:'hold'});
  assert.equal(attempts(),3);
});

test('分析的传输超时和读流超时显示中文且不重发',async t=>{
  const {p,state,begin,callback}=await harness(t);
  await begin(); await callback();
  const analyze=()=>p.analyze({model:'allowed',input:'test'});
  const message='ChatGPT 分析请求超时，本轮分析未完成';
  state.analysisResponse=()=>{
    throw Object.assign(new Error('test transport timeout'),{code:'ETIMEDOUT'});
  };
  await assert.rejects(analyze(),{message});
  assert.equal(state.requests.filter(url=>url===resource+'/responses').length,1);

  const deadline=new AbortController();
  t.mock.method(AbortSignal,'timeout',ms=>{
    assert.equal(ms,120_000);
    return deadline.signal;
  });
  state.analysisResponse=({signal})=>stream(new ReadableStream({
    start(controller) {
      deadline.abort(new DOMException('test request deadline','TimeoutError'));
      assert.equal(signal.reason,deadline.signal.reason);
      controller.error(new DOMException('test body abort','AbortError'));
    }
  }));
  await assert.rejects(analyze(),{message});
  assert.equal(state.requests.filter(url=>url===resource+'/responses').length,2);
});

test('分析保留调用方取消和未经确证的错误',async t=>{
  const {p,state,begin,callback}=await harness(t);
  await begin(); await callback();
  const analyze=signal=>p.analyze({model:'allowed',input:'test',signal});
  const attempts=()=>state.requests.filter(url=>url===resource+'/responses').length;

  const caller=new AbortController();
  const reason=new DOMException('调用方取消','AbortError');
  state.analysisResponse=({signal})=>{
    caller.abort(reason);
    signal.throwIfAborted();
  };
  await assert.rejects(analyze(caller.signal),error=>error===reason);
  assert.equal(attempts(),1);
  await assert.rejects(analyze(caller.signal),error=>error===reason);
  assert.equal(attempts(),1);

  const unconfirmed=new TypeError('fetch failed');
  state.analysisResponse=()=>{ throw unconfirmed; };
  await assert.rejects(analyze(),error=>error===unconfirmed);
  assert.equal(attempts(),2);
});

test('分析保留官方 HTTP 和 SSE 错误以及协议校验错误',async t=>{
  const {p,state,begin,callback}=await harness(t);
  await begin(); await callback();
  const analyze=()=>p.analyze({model:'allowed',input:'test'});
  state.analysisResponse=()=>Response.json({error:{code:'server_error'}},
    {status:504,headers:{'x-request-id':'req_test_504'}});
  await assert.rejects(analyze(),{message:'OpenAI 请求失败（HTTP 504）',status:504,oauth:'server_error',requestId:'req_test_504'});

  const code='subscription_sharing_usage_limit_exceeded';
  state.analysisResponse=()=>withoutContentType(namedEvent({type:'error',code}));
  await assert.rejects(analyze(),{message:'ChatGPT 未完成本轮分析',status:429,oauth:code});

  state.analysisResponse=()=>withoutContentType(namedEvent({type:'response.output_text.delta',delta:'not json'})+namedEvent(completedEvent));
  await assert.rejects(analyze(),{message:'ChatGPT 未返回有效的 JSON 分析结果'});
  assert.equal(state.requests.filter(url=>url===resource+'/responses').length,3);
});

test('订阅目录可超过 512 KiB，仍按授权目录选择可见模型',async t=>{
  const {p,state,begin,callback}=await harness(t);
  state.catalog=()=>Response.json({models:[{visibility:'list',slug:'visible',model_instructions:'x'.repeat(1024*1024)},
    {visibility:'hide',slug:'hidden'}]});
  await assert.rejects(p.models(),e=>e.status===401);
  assert.ok(!state.requests.includes(resource+'/models'));
  await begin(); await callback();
  assert.deepEqual(await p.models(),['visible']);
  // The default still protects OAuth, discovery and JWKS responses.
  await assert.rejects(requestJson(async()=>Response.json({large:'x'.repeat(512*1024)}),issuer+'/.well-known/jwks.json'),
    /超过大小限制（512 KiB）/);
});

test('超过 16 MiB 的订阅目录在传输过程中终止，保留账户连接',async t=>{
  const {p,state,begin,callback}=await harness(t);
  await begin(); await callback();
  const chunk=new Uint8Array(256*1024);
  let cancelled=false;
  state.catalog=()=>new Response(new ReadableStream({
    pull(controller) { controller.enqueue(chunk); },
    cancel() { cancelled=true; }
  }));
  await assert.rejects(p.models(),e=>e.code==='RESPONSE_TOO_LARGE' && /16 MiB/.test(e.message));
  assert.equal(cancelled,true);
  assert.equal((await p.status()).sharing,true);
});

test('模型目录的网络、超时和格式错误显示中文，排除底层错误中的凭证片段',async t=>{
  const {p,state,begin,callback}=await harness(t);
  await begin(); await callback();
  const marker='private-test-token';
  state.catalog=()=>{ throw new TypeError('network: '+marker); };
  await assert.rejects(p.models(),e=>e.status===502 && /网络/.test(e.message) && !e.message.includes(marker));
  state.catalog=()=>{ throw new DOMException(marker,'TimeoutError'); };
  await assert.rejects(p.models(),e=>e.status===504 && /超时/.test(e.message) && !e.message.includes(marker));
  state.catalog=()=>new Response(marker);
  await assert.rejects(p.models(),e=>/无效的 JSON/.test(e.message) && !e.message.includes(marker));
  assert.equal((await p.status()).sharing,true);
});

test('模型目录传输瞬断只退避重试一次，持续超时最多请求两次',async t=>{
  const {p,state,begin,callback}=await harness(t);
  await begin(); await callback();
  let calls=0;
  state.catalog=()=>{
    calls++;
    if (calls===1) throw new TypeError('fetch failed',{cause:Object.assign(new Error(),{code:'ECONNRESET'})});
    return Response.json({models:[{visibility:'list',slug:'available'}]});
  };
  assert.deepEqual(await p.models(),['available']);
  assert.equal(calls,2);
  calls=0;
  state.catalog=()=>{calls++; throw new DOMException('timeout','TimeoutError');};
  await assert.rejects(p.models(),e=>e.status===504);
  assert.equal(calls,2);
  assert.equal(state.exchanges,1);
  assert.equal(state.refreshes,0);
});

test('目录明确被拒或服务端返回错误时不重试，在退避期间取消会阻止第二次请求',async t=>{
  const {p,state,begin,callback}=await harness(t);
  await begin(); await callback();
  for(const status of [403,429,502,504]) {
    let calls=0;
    state.catalog=()=>{calls++; return Response.json({error:'unavailable'},{status});};
    await assert.rejects(p.models(),e=>e.status===status);
    assert.equal(calls,1);
  }
  let calls=0;
  const controller=new AbortController();
  state.catalog=()=>{
    calls++;
    setTimeout(()=>controller.abort(),20);
    throw new TypeError('fetch failed');
  };
  await assert.rejects(p.models({signal:controller.signal}),/取消/);
  assert.equal(calls,1);
});

test('目录精简缓存可重启后离线读取，到 24 小时失效，其他端点保留原超时',async t=>{
  const {p,state,begin,callback,create}=await harness(t);
  const timeouts=[];
  const original=AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal,'timeout',ms=>{timeouts.push(ms);return original(ms);});
  assert.deepEqual(p.cachedModels(),[]);
  await begin(); await callback();
  assert.ok(timeouts.includes(15_000));
  assert.ok(!timeouts.includes(45_000));
  timeouts.length=0;
  assert.deepEqual(await p.models(),['allowed']);
  assert.deepEqual(timeouts,[45_000]);
  p.close();
  const reopened=create(), calls=state.requests.length;
  assert.deepEqual(reopened.cachedModels(),['allowed']);
  state.now+=24*60*60*1000-1;
  assert.deepEqual(reopened.cachedModels(),['allowed']);
  state.now+=1;
  assert.deepEqual(reopened.cachedModels(),[]);
  assert.equal(state.requests.length,calls);
});

test('登录、切换注册或退出均清空模型缓存，迟到的旧目录不能重建缓存',async t=>{
  const {p,state,begin,callback,create}=await harness(t);
  await begin(); await callback(); await p.models();
  await begin();
  assert.deepEqual(create().cachedModels(),[]);
  await callback();
  assert.deepEqual(p.cachedModels(),[]);
  await p.models();
  let sendReply,started;
  const starting=new Promise(r=>{started=r;});
  state.catalog=()=>new Promise(r=>{sendReply=r;started();});
  const old=p.models();
  await starting;
  await begin(p,{addAccount:true});
  state.client='oaiapp_other'; state.subject='second';
  await callback();
  sendReply(Response.json({models:[{visibility:'list',slug:'first-account'}]}));
  await assert.rejects(old,e=>e.status===409);
  assert.deepEqual(p.cachedModels(),[]);
  state.catalog=()=>Response.json({models:[{visibility:'list',slug:'second-account'}]});
  await p.models();
  assert.deepEqual(create().cachedModels(),['second-account']);
  await p.disconnect();
  assert.deepEqual(create().cachedModels(),[]);
});

test('共享授权失效后旧缓存无法读取，明确的暂时网络故障不会抹去最后成功目录',async t=>{
  const {p,state,begin,callback,create}=await harness(t);
  await begin(); await callback(); await p.models();
  state.modelError={status:503,code:'subscription_sharing_usage_unavailable'};
  await assert.rejects(p.models(),e=>e.status===503);
  assert.deepEqual(p.cachedModels(),['allowed']);
  state.modelError={status:403,code:'chatpass_v2_scope_not_authorized'};
  await assert.rejects(p.models(),e=>e.status===403);
  assert.deepEqual(create().cachedModels(),[]);
});

test('仅保留可见模型公开的推理强度，重启可离线读取，推理使用 Responses 请求字段',async t=>{
  const {p,state,begin,callback,create}=await harness(t);
  const entries=[
    {slug:'solver',visibility:'list',supports_reasoning_effort_updates:false,
      supported_reasoning_levels:[{effort:'low'},{effort:'max'},{effort:'ultra'},{effort:'low'},null,{effort:23}]},
    {slug:'light',visibility:'list',supported_reasoning_levels:[{effort:'none'},{effort:'max'}]},
    {slug:'silent',visibility:'list',default_reasoning_level:'high'},
    {slug:'private',visibility:'hide',supported_reasoning_levels:[{effort:'ultra'}]}
  ];
  state.catalog=()=>Response.json({models:entries});
  assert.deepEqual(p.modelEfforts(),{});
  await begin(); await callback();
  assert.deepEqual(p.modelEfforts(),{});
  assert.deepEqual(await p.models(),['solver','light','silent']);
  p.close();
  const reopened=create(), calls=state.requests.length;
  assert.deepEqual(reopened.modelEfforts(),{solver:['low','max','ultra'],light:['none','max'],silent:[]});
  assert.equal(state.requests.length,calls);
  const analyze=(model,reasoningEffort)=>reopened.analyze({model,input:'aggregate',reasoningEffort});
  for(const [model,effort] of [['solver','max'],['solver','ultra'],['light','none']]) {
    assert.deepEqual(await analyze(model,effort),{decision:'hold'});
    assert.deepEqual(state.inference.reasoning,{effort});
  }
  for(const effort of [undefined,null,'','default']) {
    await analyze('silent',effort);
    assert.equal(Object.hasOwn(state.inference,'reasoning'),false);
  }
  const afterValid=state.requests.length;
  for(const [model,effort] of [['light','ultra'],['private','ultra'],['silent','high'],['toString','max'],['solver','MAX'],['solver',true]]) {
    await assert.rejects(analyze(model,effort),/推理强度/);
  }
  assert.equal(state.requests.length,afterValid);
  await reopened.disconnect();
  assert.deepEqual(reopened.modelEfforts(),{});
});

test('旧缓存与过期目录在指定推理强度前各刷新一次，并按新目录阻止不支持的请求',async t=>{
  const {p,state,begin,callback,directory,create}=await harness(t);
  let offered=['max'];
  const count=path=>state.requests.filter(url=>url===resource+path).length;
  state.catalog=()=>Response.json({models:[{slug:'solver',visibility:'list',
    supported_reasoning_levels:offered.map(effort=>({effort}))}]});
  await begin(); await callback(); await p.models();
  p.close();
  const db=new DatabaseSync(join(directory,'chatgpt','session.sqlite'));
  try { db.exec("UPDATE registrations SET session=json_remove(session,'$.catalog.efforts')"); }
  finally { db.close(); }
  const reopened=create();
  assert.deepEqual(reopened.cachedModels(),['solver']);
  assert.deepEqual(reopened.modelEfforts(),{});
  assert.equal(count('/models'),1);
  await reopened.analyze({model:'solver',input:'aggregate',reasoningEffort:'max'});
  assert.equal(count('/models'),2);
  assert.equal(count('/responses'),1);
  assert.deepEqual(state.inference.reasoning,{effort:'max'});
  state.now+=24*60*60*1000;
  assert.deepEqual(reopened.modelEfforts(),{});
  offered=['low'];
  await assert.rejects(reopened.analyze({model:'solver',input:'aggregate',reasoningEffort:'max'}),/推理强度/);
  assert.equal(count('/models'),3);
  assert.equal(count('/responses'),1);
  assert.deepEqual(reopened.modelEfforts(),{solver:['low']});
  await reopened.analyze({model:'solver',input:'aggregate',reasoningEffort:'low'});
  assert.equal(count('/models'),3);
  assert.equal(count('/responses'),2);
  assert.deepEqual(state.inference.reasoning,{effort:'low'});
});
