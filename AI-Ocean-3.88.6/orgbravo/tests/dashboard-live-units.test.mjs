import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {listUnitCounts, listUnitCountsForPlans, migrateLiveUnitInventory, saveUnitCounts} from '../src/dashboard/live-units.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

const legacy = {accountId:'009000000000000001', edition:'legacy', unitCount:0};
const smart = {accountId:'009000000000000002', edition:'zhiqing', projectCount:3, premiumMaterialCount:5};

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dashboard-unit-counts-'));
  let store = openDashboard(directory);
  t.after(() => {store.close(); rmSync(directory, {recursive:true, force:true});});
  function plan(accountIds) {
    return savePlan(store.db, {id:randomUUID(), anchor:'主播', douyinId:'example', accountIds,
      startsAt:'2026-12-01T10:00:00Z', endsAt:'2026-12-01T11:00:00Z'}).id;
  }
  return {plan, get db() {return store.db;}, reopen() {store.close(); store = openDashboard(directory);}};
}

test('两种版本逐户盘点，重启及跨场次批量读取保持归属和实测零值', t => {
  const f = fixture(t);
  const first = f.plan([legacy.accountId, smart.accountId]), second = f.plan([smart.accountId]);
  assert.deepEqual(listUnitCounts(f.db, first), []);
  const standard = saveUnitCounts(f.db, first.toUpperCase(), legacy), zhiqing = saveUnitCounts(f.db, first, smart);
  assert.deepEqual(standard, {...legacy, revision:1});
  assert.deepEqual(zhiqing, {...smart, targetTaskCount:null, unitCount:null, revision:1});
  f.reopen();
  assert.deepEqual(listUnitCounts(f.db, first.toUpperCase()), [standard, zhiqing]);
  assert.deepEqual(listUnitCountsForPlans(f.db, [first, second]), new Map([
    [first, [standard, zhiqing]], [second, []]
  ]));
});

test('同户两版独立保存修订号，同值重试幂等，溢价素材核实为零仍缺定向任务数', t => {
  const f = fixture(t), plan = f.plan([legacy.accountId]);
  const first = saveUnitCounts(f.db, plan, legacy);
  const next = {...legacy, unitCount:2};
  assert.deepEqual(saveUnitCounts(f.db, plan, legacy), first);
  assert.throws(() => saveUnitCounts(f.db, plan, next), {status:409});
  assert.equal(saveUnitCounts(f.db, plan, {...next, revision:1}).revision, 2);
  assert.equal(saveUnitCounts(f.db, plan, {...next, revision:1}).revision, 2);
  assert.throws(() => saveUnitCounts(f.db, plan, {...legacy, revision:1}), {status:409});
  const unknown = {...smart, accountId:legacy.accountId, premiumMaterialCount:null};
  assert.deepEqual(saveUnitCounts(f.db,plan,unknown), {...unknown,targetTaskCount:null,unitCount:null,revision:1});
  const corrected = {...unknown,premiumMaterialCount:0,revision:1};
  assert.deepEqual(saveUnitCounts(f.db,plan,corrected), {...corrected,revision:2,targetTaskCount:null,unitCount:null});
  assert.equal(listUnitCounts(f.db,plan).find(record=>record.edition==='legacy').unitCount,2);
});

test('已核实无项目即可给出零合计，保留溢价素材字段原始的未填状态', t => {
  const f=fixture(t), plan=f.plan([smart.accountId]);
  const empty={...smart,projectCount:0,premiumMaterialCount:null};
  const record={...empty,targetTaskCount:0,unitCount:0,revision:1};
  assert.deepEqual(saveUnitCounts(f.db,plan,empty),record);
  f.reopen();
  assert.deepEqual(listUnitCounts(f.db,plan),[record]);
  assert.deepEqual(saveUnitCounts(f.db,plan,record),record);
  assert.throws(()=>saveUnitCounts(f.db,plan,{...empty,premiumMaterialCount:2,revision:1}),/没有项目/);
});

test('旧定向任务只保留为历史说明，改盘溢价素材需匹配旧修订，历史单元数可回读',t=>{
  const f=fixture(t), plan=f.plan([legacy.accountId,smart.accountId]);
  const insert=f.db.prepare('INSERT INTO plan_unit_counts VALUES(?,?,?,?,?,?)');
  insert.run(plan,smart.accountId,'zhiqing',3,17,4);
  insert.run(plan,legacy.accountId,'legacy',2,null,5);
  migrateLiveUnitInventory(f.db);
  const [oldStandard,oldSmart]=listUnitCounts(f.db,plan);
  assert.deepEqual(oldStandard,{...legacy,unitCount:2,revision:5});
  assert.deepEqual(saveUnitCounts(f.db,plan,{...legacy,unitCount:2}),oldStandard);
  assert.equal(saveUnitCounts(f.db,plan,{...legacy,unitCount:7,revision:5}).revision,6);
  assert.throws(()=>saveUnitCounts(f.db,plan,oldStandard),{status:409});
  assert.deepEqual(oldSmart,{...smart,premiumMaterialCount:null,historicalTargetTaskCount:17,targetTaskCount:null,unitCount:null,revision:4});
  assert.throws(()=>saveUnitCounts(f.db,plan,{...smart,premiumCount:17}),/溢价素材/);
  assert.throws(()=>saveUnitCounts(f.db,plan,smart),{status:409});
  const rechecked={...smart,revision:5,historicalTargetTaskCount:17,targetTaskCount:null,unitCount:null};
  assert.deepEqual(saveUnitCounts(f.db,plan,{...smart,revision:4}),rechecked);
  assert.deepEqual(saveUnitCounts(f.db,plan,rechecked),rechecked);
  const other=saveUnitCounts(f.db,plan,{...legacy,accountId:smart.accountId});
  assert.equal(other.revision,1);
  f.reopen();
  assert.equal(listUnitCounts(f.db,plan).length,3);
  assert.equal(listUnitCounts(f.db,plan).find(row=>row.accountId===legacy.accountId).unitCount,7);
  assert.deepEqual(listUnitCounts(f.db,plan).find(row=>row.edition==='zhiqing'),rechecked);
  assert.equal(f.db.prepare('SELECT premium_count FROM plan_unit_counts WHERE edition=?').get('zhiqing').premium_count,17);
  const restored=saveUnitCounts(f.db,plan,{...oldStandard,revision:6});
  assert.deepEqual(restored,{...oldStandard,revision:7});
  f.reopen();
  assert.deepEqual(listUnitCounts(f.db,plan).find(row=>row.accountId===legacy.accountId),restored);
});

test('盘点验证已保存场次、所属户及整数边界，拒绝普通素材数与旧字段', t => {
  const f = fixture(t), plan = f.plan([smart.accountId]);
  assert.throws(() => saveUnitCounts(f.db, randomUUID(), smart), {status:404});
  assert.throws(() => saveUnitCounts(f.db, plan, legacy), /未关联/);
  for (const input of [
    null, {...smart, accountId:0}, {...smart, edition:'unknown'}, {...smart, projectCount:null},
    {...smart, premiumMaterialCount:-1}, {...smart, premiumMaterialCount:0.5}, {...smart, premiumMaterialCount:'5'},
    {...smart, projectCount:0}, {...smart, premiumMaterialCount:Number.MAX_SAFE_INTEGER+1},
    {...smart, targetTaskCount:3}, {...smart, projectCount:0, premiumMaterialCount:0, targetTaskCount:1},
    {...smart, edition:'legacy'}, {...smart, revision:-1}, {...smart, revision:1},
    {...smart, premiumMaterialCount:undefined, materialCount:10}, {...smart, premiumMaterialCount:undefined,premiumCount:2}
  ]) assert.throws(() => saveUnitCounts(f.db, plan, input));
  assert.deepEqual(listUnitCounts(f.db, plan), []);
  const maximum={...smart,premiumMaterialCount:Number.MAX_SAFE_INTEGER};
  assert.deepEqual(saveUnitCounts(f.db,plan,maximum),{...maximum,revision:1,targetTaskCount:null,unitCount:null});
});

test('已有人工盘点的 2 个项目和 4 个溢价素材升级后逐项保留，定向数量等待本场浏览器盘点',t=>{
  const f=fixture(t),plan=f.plan([smart.accountId]);
  f.db.prepare("INSERT INTO plan_unit_inventory VALUES(?,?,'zhiqing',2,4,3)").run(plan,smart.accountId);
  f.reopen();
  const [record]=listUnitCounts(f.db,plan);
  assert.deepEqual(record,{accountId:smart.accountId,edition:'zhiqing',projectCount:2,premiumMaterialCount:4,
    targetTaskCount:null,unitCount:null,revision:3});
  assert.deepEqual(saveUnitCounts(f.db,plan,record),record);
});
