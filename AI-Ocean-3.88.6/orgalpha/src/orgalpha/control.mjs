import {hasFields} from './server-config.mjs';
import {ControlError, planFor, requireAccess, targetOf} from './control-evidence.mjs';
import {controlStore} from './control-store.mjs';

const fields = ['action', 'roomId', 'accountId', 'edition', 'id', 'enabled'];
const routes = {
  standard: '智擎项目通过巨量官方 API 调控。',
  marketing: '标准版项目和单元通过巨量官方 API 调控。',
  task: '定向溢价任务通过巨量官方 API 调控。',
};

function describe({identity, layers}) {
  if (!layers.length) return '目标开关已处于所选状态，无需操作。';
  if (identity.edition === 'marketing' && layers.includes('project')) {
    return '开启单元需要另行授权开启父项目，已核实兄弟单元均关闭。';
  }
  return '直播间、抖音号和开关证据已核实。';
}

export function createControl({db, now, snapshot}) {
  const store = controlStore(db);
  let closed = false;

  async function dispatch(deviceId, allowedIds, body) {
    if (closed) throw Object.assign(new ControlError('调控服务已关闭。'), {status: 503});
    if (typeof body?.action !== 'string') throw new ControlError('预演动作无效。');
    if (body.action !== 'preview') throw Object.assign(new ControlError('仅支持调控预演。'), {status: 403});
    if (!hasFields(body, fields, [])) throw new ControlError('预演字段无效。');
    const target = targetOf(body);
    requireAccess(deviceId, allowedIds, target.accountId);
    let message;
    try {
      const view = snapshot(deviceId, allowedIds, target.accountId);
      const at = now();
      const plan = planFor(view, target, at);
      const lock = store.active(target.accountId);
      message = lock?.state === 'pending' ? '本户有未决回执，请先按原请求复核。'
        : lock?.expiresAt > at ? '本户已有调控授权或操作正在执行。' : describe(plan);
    } catch (error) {
      if (error?.status === 403) throw Object.assign(new ControlError('广告户授权已变化。'), {status: 403});
      message = error instanceof ControlError ? error.message : '企业甲中心快照暂不可用，请稍后刷新。';
    }
    return {ok: true, route: 'api', executable: false, message: message + routes[target.edition] + '当前仅供预演，未开放投放写入。'};
  }

  return {dispatch, close() { closed = true; }};
}
