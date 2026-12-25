import {controlStore} from './control-store.mjs';
import {conflict} from './operations-leases.mjs';
import {denied} from './safety-common.mjs';

const messages = {
  pending: '创建结果待核实，请按原请求复核，切勿重复提交。',
  unsafe: '高风险，独立回读发现新广告开启，请立即按新 ID 人工核查并暂停，勿重复提交。',
  failed: '本次创建在提交前已停止，原授权已失效。',
  notCreated: '已核实本次创建失败，未生成新项目，原授权已失效。',
  verified: '已按新 ID 独立回读，确认广告关闭。',
  projectOnly: '仅创建了关闭的父项目，已独立核实项目下无单元，单元未提交，原请求已结案。',
};

function creationTicket(row, interrupted) {
  const {requestId, createdAt, sentAt, observedAt} = row;
  const {target, template} = JSON.parse(row.plan);
  const {projectId = null, promotionId = null, enabled = null, firstSentAt} = JSON.parse(row.observed) ?? {};
  const state = row.state === 'partial' ? 'projectOnly' : row.state === 'verified' ? 'verified' :
    interrupted || ['checking', 'granted', 'pending'].includes(row.state) ? 'pending' : 'failed';
  return {ok: true, requestId, ...target, ...template, createdAt, sentAt: firstSentAt ?? sentAt, observedAt, state,
    projectId, promotionId, enabled: ['verified', 'projectOnly'].includes(state) ? false : enabled,
    message: messages[enabled ? 'unsafe' : state === 'failed' && sentAt !== null ? 'notCreated' : state]};
}

export function createCreationStore(db) {
  const store = controlStore(db);
  const history = db.prepare(`SELECT * FROM td_control_receipt WHERE owner GLOB 'creation:*'
    AND (deviceId=? OR ?) AND accountId=? AND json_extract(plan,'$.identity.roomId')=?
    AND json_extract(plan,'$.identity.edition')=? ORDER BY createdAt DESC,rowid DESC LIMIT 100`);
  const restores = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='td_maintenance_restore'").get() ?
    db.prepare('SELECT at FROM td_maintenance_restore ORDER BY at DESC').all().map(row => row.at) : [];

  function receipt(row) {
    // 恢复时撤销的预留可能在快照之后已提交，不能用撤销记录证明未提交。
    return creationTicket(row, row.state === 'revoked' && restores.includes(row.revokedAt));
  }

  function status(device, request) {
    const row = store.get(request.requestId);
    if (!row || !row.owner.startsWith('creation:') || row.accountId !== request.accountId ||
        row.deviceId !== device.principal && !device.administrator) denied();
    const {target} = JSON.parse(row.plan);
    if (Object.keys(target).some(key => target[key] !== request[key])) throw conflict('该请求号已用于其他操作。');
    return receipt(row);
  }

  return {receipt: status, rows: (device, {accountId, roomId, edition}) =>
    history.all(device.principal, Number(device.administrator), accountId, roomId, edition).map(receipt)};
}
