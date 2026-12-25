import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

for (const tenant of ['orgbravo', 'orgalpha']) {
  test(tenant + ' 通过中心 HTTP 接口验证共享户选入、解绑、停用及再次选入', async t => {
    const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
    const {startCenter} = await load('server');
    const {createOcean} = await load('ocean');
    const {demoAccounts, demoAnchorLabels, startDemoSources} = await import('../' + tenant + '/scripts/' + tenant + '-demo-data.mjs');
    const accountIds = demoAccounts.map(row => row.accountId);
    const [a, b] = accountIds;
    const directory = await mkdtemp(join(tmpdir(), 'unified-' + tenant + '-'));
    let server, source, business;
    t.after(async () => {
      await server?.close();
      await source?.close();
      await rm(directory, {recursive:true, force:true});
    });
    source = await startDemoSources({now: Date.now, openedAt: Date.now()-600_000, standalone:true});
    const ocean = createOcean({collectionAccountIds: accountIds, businessAccountIds: () => [...business.ids()],
      scopeVersion: () => business.version(), async get(path, params, signal) {
        const url = new URL(path, source.url);
        url.searchParams.set('params', JSON.stringify(params));
        const response = await fetch(url, {signal, redirect:'error'});
        assert.equal(response.status, 200);
        return response.json();
      }});
    const tokens = {admin: randomBytes(32).toString('hex'), operator: randomBytes(32).toString('hex')};
    const devices = Object.entries(tokens).map(([id,token]) => ({id, accountIds,
      tokenHash: createHash('sha256').update(token).digest('hex'), controlAccountIds: id === 'admin' ? [] : accountIds}));
    server = await startCenter({directory, devices, adminDeviceIds:['admin'], collectionAccountIds:accountIds, ocean,
      orders:source.orders, orderNames:demoAnchorLabels, anchorLabels:demoAnchorLabels, intervalMs:3_600_000,
      bindBusiness: value => { business = value; }, liveSelection:true});
    async function api(who, path, request, detail, expected) {
      const headers = {authorization: 'Bearer '+tokens[who], 'content-type':'application/json'};
      if (detail) headers['x-'+tenant+'-detail'] = detail;
      const response = await fetch(server.url+'/api/'+path, {headers, method:request?'POST':'GET',
        body:JSON.stringify(request), signal:AbortSignal.timeout(5000)});
      const result = await response.json();
      assert.equal(response.status, expected, who+' '+path+' '+(detail ?? request?.domain ?? '')+' '+(result.error ?? ''));
      return result;
    }
    const workspace = async (who,domain,request,status) =>
      (await api(who,'control',{action:'workspace', domain, request},null,status)).data;
    const select = request => workspace('admin','selection',request,200);
    await server.center.tick();
    await select({action:'refresh', all:true});
    await server.center.tick();
    const initial = await select({action:'catalog'});
    const [first, second] = initial.accounts.find(row => row.accountId === a).awemes.map(row => row.awemeId);
    assert.ok(first && second && first !== second);
    await workspace('operator','selection',{action:'catalog'},403);
    async function verify(handles) {
      const expected = handles.length ? [a] : [];
      const catalog = await select({action:'catalog'});
      assert.deepEqual(catalog.accounts.map(row => row.accountId),accountIds);
      assert.deepEqual([...business.ids()],expected);
      for (const who of Object.keys(tokens)) {
        const overview = await workspace(who,'overview',{action:'read'},200);
        assert.deepEqual(overview.operator.viewIds,expected);
        assert.deepEqual(overview.operator.controlIds,who==='admin' ? [] : expected);
        const view = await api(who,'state',undefined,'summary',200);
        assert.deepEqual(view.accounts.map(row => row.accountId),expected);
        assert.deepEqual(new Set(view.accounts.flatMap(row => row.awemes.map(item => item.awemeId))),new Set(handles));
        assert.ok(view.rooms.every(row => handles.includes(row.awemeId) && row.accountIds.every(id => id === a)));
        await api(who,'state',undefined,b,403);
        await api(who,'state',undefined,a,handles.length ? 200 : 403);
        for (const route of ['watch','refresh']) {
          await api(who,route,{accountIds:[b]},null,403);
          await api(who,route,{accountIds:[a]},null,handles.length ? 200 : 403);
        }
      }
    }
    let version = initial.version;
    async function set(awemeId, enabled, expected) {
      const result = await select({action:'save',version,awemeId,accountIds:[a],enabled});
      assert.equal(result.version, ++version);
      await api('operator','state',undefined,a,expected.length ? 200 : 403);
      await server.center.tick();
      await verify(expected);
    }
    await verify([]);
    await set(first,true,[first]);
    await set(second,true,[first,second]);
    await set(first,false,[second]);
    await set(second,false,[]);
    await set(first,true,[first]);
  });
}
