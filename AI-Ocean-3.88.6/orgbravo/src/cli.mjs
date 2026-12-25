import { pathToFileURL } from 'node:url';
import { createSession, openStore, recordObservation } from './runtime/store.mjs';
import { enqueueJob } from './runtime/jobs.mjs';
import { jobKinds, requestClose, work } from './runtime/worker.mjs';
import { listShadowPlans } from './delivery/shadow.mjs';
import { alignOrder, eventsForSegment, orderSummary } from './timeline/timeline.mjs';
import { evidencePage, getReview, openingReferences } from './knowledge/library.mjs';

async function input() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) throw new Error('单次 JSON 输入超过 16 MiB');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function main([command, path, ...extra]) {
  if (command === 'marketing-preview') {
    if (path !== undefined) throw new Error('marketing-preview 仅从标准输入读取一份营销动作 JSON');
    const {buildMarketingMutation}=await import('./marketing/controls.mjs');
    let request;
    try {request=await input();}
    catch (error) {
      if (error instanceof SyntaxError) throw new Error('marketing-preview 需要有效的 JSON 对象');
      throw error;
    }
    const plan=buildMarketingMutation(request);
    console.log(JSON.stringify({mode:'local-preview',platformVerified:false,...plan}));
    return;
  }
  if (command === 'marketing-shadow-create') {
    if (!path || extra.length) throw new Error('用法：node src/cli.mjs marketing-shadow-create 本地场次数据库路径（从标准输入读取 JSON）');
    let data;
    try { data = await input(); }
    catch (error) {
      if (error instanceof SyntaxError) throw new Error('marketing-shadow-create 需要有效的 JSON 对象');
      throw error;
    }
    const { applyMarketingShadowCreate, checkMarketingShadowScope } = await import('./marketing/shadow-create.mjs');
    const reader = openStore(path, { readOnly: true });
    try { checkMarketingShadowScope(reader, data); }
    finally { reader.close(); }
    const db = openStore(path);
    try {
      const result = applyMarketingShadowCreate(db, data);
      console.log(JSON.stringify(result));
      if (result.status === 'blocked' || result.status === 'unit_failed') process.exitCode = 1;
    } finally { db.close(); }
    return;
  }
  if (command === 'api-accounts' || command === 'api-daily') {
    if (path !== undefined && (path !== '--company' || extra.length !== 1)) {
      throw new Error('API 取数命令只接受可选的 --company orgalpha|orgbravo，api-daily 从标准输入读取 JSON');
    }
    if (process.env.OE_GRANT_FILE || process.env.OE_ACCESS_TOKEN) {
      throw new Error('请清除 OE_GRANT_FILE 和 OE_ACCESS_TOKEN，API 取数统一使用本机 HTTPS 报表配置');
    }
    const { createCompanyReportClient, listReportAccountsWithAuthorizations, readReportRange } = await import('./dashboard/report-client.mjs');
    const client = path===undefined
      ? {listReportAccounts:listReportAccountsWithAuthorizations,readReportRange}
      : createCompanyReportClient(extra[0]);
    let report;
    if (command === 'api-accounts') {
      report = await client.listReportAccounts();
    } else {
      let request;
      try {
        request = await input();
      } catch (error) {
        if (error instanceof SyntaxError) throw new Error('api-daily 需要有效的 JSON 对象');
        throw error;
      }
      if (!request || typeof request !== 'object' || Array.isArray(request) ||
          Object.keys(request).some(key => !['advertiserId','startDate','endDate','edition'].includes(key))) {
        throw new Error('api-daily 只接受 advertiserId、startDate、endDate 和可选的 edition');
      }
      const {advertiserId,startDate,endDate,edition} = request;
      report = await client.readReportRange(advertiserId,startDate,endDate,{edition});
    }
    console.log(JSON.stringify(report));
    return;
  }
  const commands = ['session','enqueue','close','observe','align','events','orders','plans','decision','status','review','review-evidence','work'];
  if (!commands.includes(command) || !path || extra.length) {
    throw new Error('用法：node src/cli.mjs marketing-preview（从标准输入读取营销动作 JSON）或 api-accounts | api-daily [--company orgalpha|orgbravo]（日报从标准输入读取 JSON）；场次命令：marketing-shadow-create|' +
      commands.join('|') + ' 数据库路径，除 work 外从标准输入读取 JSON');
  }
  const queries = ['align','events','orders','plans','decision','status','review','review-evidence'];
  const db = openStore(path, {readOnly:queries.includes(command)});
  try {
    if (command === 'work') {
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once('SIGTERM',stop);
      process.once('SIGINT',stop);
      try {
        await work(db,{signal:controller.signal,onResult:row=>console.log(JSON.stringify(row))});
      } finally {
        process.removeListener('SIGTERM',stop);
        process.removeListener('SIGINT',stop);
      }
      return;
    }
    const data = await input();
    let value;
    const legacyStore = db.prepare('PRAGMA user_version').get().user_version === 1;
    if (legacyStore && ['review','review-evidence'].includes(command)) {
      throw new Error('此库沿用旧版结构，请先用本项目的 work 打开该库，完成本地升级与历史复盘');
    }
    switch (command) {
      case 'session': value=createSession(db,data); break;
      case 'close': value=requestClose(db,data); break;
      case 'enqueue':
        if (data.kind === 'session.close') throw new Error('立即收场请使用 close 入口');
        if (!jobKinds.includes(data.kind)) throw new Error('不支持的任务类型');
        value=enqueueJob(db,data); break;
      case 'observe': value=recordObservation(db,data); break;
      case 'align': value=alignOrder(db,data); break;
      case 'events': value=eventsForSegment(db,data); break;
      case 'orders': value=orderSummary(db,data); break;
      case 'plans': value=listShadowPlans(db,data); break;
      case 'review': value=getReview(db,data.sessionId,data.revision); break;
      case 'review-evidence': value=evidencePage(db,data); break;
      case 'decision': {
        const row = db.prepare(`SELECT b.ref_entity_id, b.policy_version, b.stop_loss_fen, b.max_age_ms, d.result
          FROM policy_decisions d JOIN policy_bindings b USING(session_id,account_id,edition,plan_key)
          WHERE d.session_id=? AND d.account_id=? AND d.edition=? AND d.plan_key=? AND d.sample_key=?`)
          .get(data.sessionId,data.accountId,data.edition,data.planKey,data.sampleKey);
        if (!row) throw new Error('该对象与轮次尚无策略决定');
        value={refEntityId:row.ref_entity_id,policyVersion:row.policy_version,stopLossFen:row.stop_loss_fen,
          maxAgeMs:row.max_age_ms,...JSON.parse(row.result)};
        break;
      }
      case 'status':
        value=db.prepare('SELECT id,room_id,anchor,mode,status FROM sessions WHERE id=?').get(data.sessionId);
        if (!value) throw new Error('场次不存在');
        value.jobs=db.prepare('SELECT state,COUNT(*) AS count FROM jobs WHERE session_id=? GROUP BY state').all(data.sessionId);
        if (!legacyStore) {
          value.goal=db.prepare('SELECT goal FROM sessions WHERE id=?').get(data.sessionId).goal;
          value.openingReferences=openingReferences(db,data.sessionId);
        }
        break;
    }
    console.log(JSON.stringify(value));
  } finally { db.close(); }
}

if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  main(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1;});
}
