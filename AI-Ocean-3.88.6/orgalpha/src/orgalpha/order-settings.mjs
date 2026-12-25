import {hasFields} from './server-config.mjs';

const invalid = status => Object.assign(new Error('订单数据源配置无效'), {status});
const goal = n => n === null || Number.isSafeInteger(n) && n > 0 && n <= 1_000_000_000;

export function orderSettings(db, adScope) {
  if (!['account', 'room', 'unknown'].includes(adScope)) throw invalid(400);
  db.exec(`CREATE TABLE IF NOT EXISTS dd_order_settings (
    revision INTEGER PRIMARY KEY, changedAt INTEGER NOT NULL, device TEXT NOT NULL,
    mode TEXT NOT NULL CHECK(mode IN ('auto','crm','ad')), targetCostFen INTEGER, targetCount INTEGER
  ) STRICT`);
  const last = db.prepare('SELECT mode,targetCostFen,targetCount FROM dd_order_settings ORDER BY revision DESC LIMIT 1');
  const insert = db.prepare('INSERT INTO dd_order_settings(changedAt,device,mode,targetCostFen,targetCount) VALUES(?,?,?,?,?)');
  const read = () => ({mode:'auto', targetCostFen:null, targetCount:null, ...last.get(), adScope});
  function dispatch(request, grant, canEdit, at) {
    if (request.action === 'save') {
      if (!canEdit) throw invalid(403);
      if (!hasFields(request, ['action','mode','targetCostFen','targetCount'], []) ||
          !['auto','crm','ad'].includes(request.mode) || !goal(request.targetCostFen) || !goal(request.targetCount)) throw invalid(400);
      insert.run(at, grant.id, request.mode, request.targetCostFen, request.targetCount);
    } else if (request.action !== 'read' || !hasFields(request,['action'],[])) throw invalid(400);
    return {...read(), canEdit};
  }
  return {read, dispatch};
}
