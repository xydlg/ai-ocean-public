import assert from 'node:assert/strict';
import test from 'node:test';
import { draftInControlledSpace } from '../scripts/amount-draft.mjs';

const request = { spaceId: 7, accountId: '0011', projectId: '102', field: 'bid' };
const manage = 'https://ad.oceanengine.com/ad/web/std/manage?aadvid=';

test('空间已交回时，试填不会重新接管', async () => {
  const api = {
    listTaskSpaces: async () => [{ id: 7, ownership: 'user' }],
    taskSpace: async () => assert.fail('无控制权时仍访问了页面'),
  };
  await assert.rejects(draftInControlledSpace(api, request), /未由 AI 控制/u);
});

test('同户多标签须指定本轮标签，错误户号和未接管标签不参与选择', async () => {
  const opened = [];
  const tabs = [
    { label: 'p1', url: manage + '0011' }, { label: 'p2', url: manage + '0011' },
    { label: 'p3', url: manage + '00110' }, { url: manage + '0011' },
  ];
  const inspected = new Error('已选中目标标签');
  const api = {
    listTaskSpaces: async () => [{ id: 7, ownership: 'agent' }],
    taskSpace: async () => ({ tabs: async () => tabs, page(label) { opened.push(label); throw inspected; } }),
  };
  await assert.rejects(draftInControlledSpace(api, request), /唯一定位/u);
  await assert.rejects(draftInControlledSpace(api, { ...request, pageLabel: 'p3' }), /唯一定位/u);
  assert.deepEqual(opened, []);
  await assert.rejects(draftInControlledSpace(api, { ...request, pageLabel: 'p2' }), e => e === inspected);
  assert.deepEqual(opened, ['p2']);
});
