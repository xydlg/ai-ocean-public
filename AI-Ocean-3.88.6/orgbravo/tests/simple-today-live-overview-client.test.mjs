import assert from 'node:assert/strict';
import test from 'node:test';
import {preferredTodayRoomAccounts, readCompanyTodayOverview} from '../src/simple/today-live-overview-client.mjs';

const company = 'orgalpha', date = '2026-12-09', now = Date.parse(date + 'T12:05:00+08:00');
const scopes = ['171','172','173','174'].map(accountId => ({company, accountId}));
const valid = accounts => ({company, date, authorizationGeneration: 'stable-version-1',
  accounts: accounts.map(({accountId}) => ({accountId, status: 'ready', observedAt: now})), sources: []});
const read = request => readCompanyTodayOverview({company, accounts: scopes, priorityAccountIds: ['172','174'],
  request, signal: AbortSignal.timeout(1000), clock: () => now});

test('已保存目录按不同抖音号选首查户，同一户多个身份合并、同分稳定、空目录无提示', () => {
  const ids = preferredTodayRoomAccounts([
    ['173', ['du','db']], ['174', ['dz']], ['175', []], ['172',['du','dz','dz']], ['171',['du','dz']],
  ].map(([accountId, handles]) => ({accountId, identities: handles.map(handle => ({handle}))})));
  assert.deepEqual(ids, ['171','173']);
  assert.deepEqual(preferredTodayRoomAccounts([]), []);
});

test('超大企业回执按户拆分，保留本批主查提示，同一代际方可合并', async () => {
  const calls = [];
  const split = async body => {
    calls.push(body);
    if (body.accounts.length > 2) throw Object.assign(new Error('size'), {status:413});
    return valid(body.accounts);
  };
  const result = await read(split);
  assert.deepEqual(result.accounts.map(row => row.accountId), scopes.map(row => row.accountId));
  assert.deepEqual(calls.map(body => body.priorityAccountIds), [['172','174'],['172'],['174']]);
  await assert.rejects(read(async body => {
    const result = await split(body);
    if (body.accounts.at(-1).accountId === '174') result.authorizationGeneration = 'revoked-and-restored';
    return result;
  }), {status:409});
});

test('错户、重复覆盖、未来读数、越权来源和跨日响应均不给页面', async () => {
  const source = {accountId:'171', roomId:'111', anchorId:'222', handle:'actor', nickname:null, startedAt:now-3000,
    endedAt:null, state:'LIVING', observedAt:now, firstActivityAt:now,lastActiveAt:now};
  const cases = [
    [v => {v.accounts[0].accountId = '999'}, 502],
    [v => {v.accounts[1] = v.accounts[0]}, 502],
    [v => {v.accounts[0].observedAt += 60_000}, 502],
    [v => {v.accounts[0] = {accountId:'171',status:'unverified',observedAt:null}; v.sources = [source]}, 502],
    [v => {v.sources = [{...source,accountId:'999'}]}, 502],
    [v => {v.date='2026-12-08'}, 409],
  ];
  for (const [mutate,status] of cases) await assert.rejects(read(async ({accounts}) => {
    const reply = valid(accounts);
    mutate(reply);
    return reply;
  }), {status, ...(status === 502 && {authorizationUncertain: true})});
  const temporary = Object.assign(new Error('采集器暂时不可用'), {status: 502});
  await assert.rejects(read(async () => { throw temporary; }), error => error === temporary && !error.authorizationUncertain);
});

test('超过每批 1024 户时保留整个企业的覆盖和授权代际', async () => {
  const accounts = Array.from({length: 1100}, (_, i) => ({company, accountId: String(1000 + i)}));
  const sizes = [];
  const result = await readCompanyTodayOverview({company, accounts, signal: AbortSignal.timeout(3000), clock: () => now,
    request: async ({accounts}) => { sizes.push(accounts.length); return valid(accounts); }});
  assert.deepEqual(sizes, [1024, 76]);
  assert.equal(result.accounts.length, accounts.length);
});
