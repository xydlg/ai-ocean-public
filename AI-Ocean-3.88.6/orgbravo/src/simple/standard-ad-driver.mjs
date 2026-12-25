import {fork} from 'node:child_process';
import {hash} from 'node:crypto';
import {join} from 'node:path';

const worker = new URL('./standard-ad-driver-worker.mjs', import.meta.url);
const sameScope = (a, b) => a.company === b?.company && a.accountId === b.accountId && b.edition === 'standard';
const validId = value => typeof value === 'string' && /^\d{1,64}$/u.test(value);
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && value === value.trim();
const key = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const unavailable = reason => Object.assign(new Error(reason), {code: 'standard_driver_unavailable'});

function callDriver(source, message, options, env) {
  const {signal, checkAllowed} = options;
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = fork(worker, [], {execArgv: [], env, signal, timeout: 45_000, serialization: 'json',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']});
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      child.kill();
      if (error) reject(error); else resolve(value);
    };
    child.on('error', error => finish(error));
    child.on('exit', () => finish(unavailable('智擎适配器未返回有效回执')));
    child.on('message', async reply => {
      if (done) return;
      if (reply?.type === 'permit') {
        let allowed = false;
        try { allowed = !signal?.aborted && (await checkAllowed?.()) === true && !signal?.aborted; } catch {}
        if (!done && child.connected) child.send({type: 'permit', allowed}, error => { if (error) finish(error); });
      } else if (reply?.type === 'result') finish(null, reply.value);
      else finish(unavailable('智擎适配器执行失败'));
    });
    child.send({source, message}, error => { if (error) finish(error); });
  });
}

export function createStandardAdDriver({directory, loadConfig, readPrivate, env, clock, learned}) {
  async function connection(scope, options) {
    const config = await loadConfig(options.signal);
    const matches = config?.accounts.filter(row => sameScope(scope, row)) ?? [];
    if (!matches.length || matches.length === 1 && !matches[0].verifiedDriver) return null;
    if (matches.length !== 1) throw unavailable('智擎连接配置重复');
    const {verifiedDriver: driver} = matches[0];
    if (!key(driver?.sha256) || !['read', 'plan', 'execute'].includes(config.mode)) throw unavailable('智擎适配器配置无效');
    const filename = join(directory, 'closed-ad-drivers', scope.company + '-' + scope.accountId + '-standard.mjs');
    const source = await readPrivate(filename, options.signal, bytes => {
      if (hash('sha256', bytes) !== driver.sha256) throw unavailable('智擎适配器与已核实的修订不符');
      return bytes.toString('utf8');
    });
    if (!source) throw unavailable('未找到本户智擎适配器');
    const childEnv = {PATH: '/usr/bin:/bin', LANG: 'C'};
    if (driver.tokenEnv !== undefined) {
      if (!/^AI_OCEAN_CLOSED_AD_[A-Z0-9_]+_TOKEN$/u.test(driver.tokenEnv) || !env[driver.tokenEnv]) {
        throw unavailable('本户智擎适配器凭据不可用');
      }
      childEnv[driver.tokenEnv] = env[driver.tokenEnv];
    }
    const call = (action, args = {}, opts = options) => callDriver(source, {...args, ...scope, action}, opts, childEnv);
    const catalog = await call('catalog');
    const grant = catalog?.capabilities;
    if (!sameScope(scope, grant) || !text(grant.evidence) || !(Date.parse(grant.verifiedAt) <= clock() &&
        Date.parse(grant.expiresAt) > clock()) || !Array.isArray(catalog.templates)) {
      throw unavailable('本户智擎的模板与有效期内的平台能力未核实');
    }
    const canRead = grant.readById === true;
    const canDelete = config.mode === 'execute' && grant.deleteById === true && canRead;
    const canCreate = config.mode === 'execute' && canRead && grant.closedOnCreate === true && grant.canCreate === true;
    const capabilities = {...scope, layers: ['project'], available: canCreate, canRead, canDelete, canCreate, canTest: false,
      code: canCreate ? 'available' : 'standard_driver_unavailable',
      reason: canCreate ? null : '该户智擎连接尚未核实关闭发布及按新 ID 回读能力',
      testReason: '本户智擎适配器用于正式创建'};
    const templates = catalog.templates.map(row => {
      if (!sameScope(scope, row) || !text(row.id) || !text(row.name)) throw unavailable('模板所属账户或版别无法核实');
      return {...scope, id: row.id, name: row.name, revision: row.revision, ready: row.ready === true,
        budgetFen: row.budgetFen, budgetMode: row.budgetMode, bidFen: row.bidFen, materialCount: row.materialCount};
    });
    async function canDispatch() {
      if (Date.parse(grant.expiresAt) <= clock()) return false;
      const current = await loadConfig(options.signal);
      const remaining = current?.accounts.filter(row => sameScope(scope, row)) ?? [];
      return current?.mode === 'execute' && remaining.length === 1 &&
        remaining[0].verifiedDriver?.sha256 === driver.sha256 && remaining[0].verifiedDriver?.tokenEnv === driver.tokenEnv;
    }
    return {capabilities, templates, call, canDispatch};
  }

  async function catalog(scope, options) {
    let result, issue;
    try { result = await connection(scope, options); } catch (error) {
      options.signal?.throwIfAborted();
      issue = error.code === 'standard_driver_unavailable' ? error.message : '本户智擎适配器文件、配置或平台能力回执无法核实';
    }
    return result ?? {templates: [], capabilities: {...scope, layers: ['project'], available: false, canRead: false,
      canDelete: false, canCreate: false, canTest: false, code: issue ? 'standard_driver_unavailable' : 'unsupported_edition',
      reason: issue ?? '本户智擎尚无可核实的关闭发布与按新 ID 回读连接'}};
  }

  async function perform(action, input) {
    const {company, accountId, edition, signal, checkAllowed, recordCreateReceipt, prepared, ...args} = input;
    const scope = {company, accountId, edition};
    if (edition !== 'standard') throw unavailable('请选择智擎账户');
    const options = {signal, checkAllowed};
    const conn = await connection(scope, options);
    if (!conn || !conn.capabilities.canRead) throw unavailable('本户智擎连接不可用');
    if (['prepare', 'createLayer'].includes(action)) {
      if (!conn.capabilities.canCreate || args.purpose !== 'production' || args.enabled !== false ||
          !conn.templates.some(row => row.ready && row.id === args.templateId && row.revision === args.templateRevision)) {
        throw unavailable('本户当前模板或关闭发布能力尚未核实');
      }
    }
    if (action !== 'prepare' && (args.layer !== 'project' || args.parentId !== null)) throw unavailable('智擎只支持本户项目');
    if (['createLayer', 'reconcileCreate'].includes(action) && (!key(args.requestKey) || args.id != null)) {
      throw unavailable('需要本笔创建请求键');
    }
    if (['readLayer', 'deleteLayer'].includes(action) && !validId(args.id)) throw unavailable('需要完整项目 ID');
    if (action === 'deleteLayer' && (args.purpose !== 'test' || !key(args.requestKey) || !conn.capabilities.canDelete ||
        typeof checkAllowed !== 'function' || !await checkAllowed())) throw unavailable('原测试请求的回收权限待核');
    if (action === 'createLayer') {
      if (!sameScope(scope, prepared) || prepared.status !== 'ready' || prepared.closedOnCreate !== true ||
          prepared.templateId !== args.templateId || prepared.templateRevision !== args.templateRevision ||
          typeof checkAllowed !== 'function' || !await checkAllowed()) throw unavailable('本场建单授权已变化');
    }
    const write = ['createLayer', 'deleteLayer'].includes(action);
    const reply = await conn.call(action, args, write ? {...options, checkAllowed: async () =>
      await conn.canDispatch() && await checkAllowed() === true} : options);
    if (!sameScope(scope, reply)) throw unavailable('智擎回执与本户范围不符');
    if (action === 'createLayer' && reply.source === 'create_response' && reply.status === 'created' && validId(reply.id) &&
        reply.requestKey === args.requestKey && reply.layer === 'project' && reply.parentId === null) recordCreateReceipt?.(reply);
    return reply;
  }

  return {
    capabilities: async (scope, options) => (await catalog(scope, options)).capabilities,
    async listTemplates(scope, options) {
      const {templates, capabilities} = await catalog(scope, options);
      const ids = new Set(templates.map(row => row.id));
      return {templates: [...templates, ...(await learned(directory, scope, options.signal)).filter(row => !ids.has(row.id))], capabilities};
    },
    prepare: input => perform('prepare', input), createLayer: input => perform('createLayer', input),
    reconcileCreate: input => perform('reconcileCreate', input), readLayer: input => perform('readLayer', input),
    deleteLayer: input => perform('deleteLayer', input),
  };
}
