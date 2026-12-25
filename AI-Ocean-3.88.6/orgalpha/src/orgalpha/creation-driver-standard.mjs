import {fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {creationCredential, matchesScope, requireCreation} from './creation-driver-config.mjs';

const worker = fileURLToPath(new URL('../simple/standard-ad-driver-worker.mjs', import.meta.url));

function run(approval, message, signal, env, dispatch, permit) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = fork(worker, [], {cwd: approval.directory, env, signal, timeout: 15_000,
      killSignal: 'SIGKILL', execArgv: ['--permission', '--allow-fs-read=' + worker, '--max-old-space-size=96'],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']});
    let asked = false, allowed = false, done = false;
    const finish = value => {
      if (done) return;
      done = true;
      child.kill('SIGKILL');
      if (!value) reject(new Error('智擎关闭创建回执待核实'));
      else resolve(value);
    };
    const send = body => child.send(body, error => { if (error) finish(); });
    child.once('error', () => finish());
    child.once('exit', () => finish());
    child.on('message', async reply => {
      if (done) return;
      if (reply?.type === 'result' && (!permit || allowed)) return finish(reply.value);
      if (reply?.type !== 'permit' || !permit || asked) return finish();
      asked = true;
      try {
        allowed = await permit() === true && !signal.aborted;
        if (allowed && !done && child.connected) send({type: 'permit', allowed});
        else finish();
      } catch { finish(); }
    });
    child.once('spawn', async () => {
      try {
        if (dispatch && !await dispatch()) return finish();
        if (!done && !signal.aborted && child.connected) send({source: approval.source, message});
        else finish();
      } catch { finish(); }
    });
  });
}

export async function standardConnection(approval, now, signal, loopback) {
  const {scope} = approval;
  const {tokenEnv} = approval.account.verifiedDriver;
  const credential = tokenEnv && await creationCredential(loopback, now, signal);
  const env = {LANG: 'C', ...(credential && {[tokenEnv]: credential.value})};
  const catalog = await run(approval, {...scope, action: 'catalog'}, signal, env);
  const grant = catalog?.capabilities;
  const current = () => (!credential || credential.valid()) &&
    Date.parse(grant.verifiedAt) <= now() && now() < Date.parse(grant.expiresAt);
  requireCreation(matchesScope(grant, scope) && typeof grant.evidence === 'string' && grant.evidence.trim() &&
    grant.evidence.length <= 256 && current() && grant.readById === true);
  const canCreate = approval.mode === 'execute' && grant.canCreate === true && grant.closedOnCreate === true &&
    grant.reconcileByKey === true;
  const capabilities = {...scope, canCreate, canRead: true};
  async function perform(action, input, permit, checkActive) {
    const {signal, checkAllowed, ...args} = input;
    delete args.prepared;
    delete args.recordCreateReceipt;
    await approval.confirm();
    requireCreation(current() && matchesScope(input, scope) && await checkAllowed() === true);
    if (action === 'createLayer' || action === 'prepare') {
      requireCreation(canCreate && input.purpose === 'production' && input.enabled === false);
    }
    const dispatch = permit && (async () => current() && await permit() === true && current());
    const authorize = permit && (async () => {
      await approval.confirm();
      return current() && await checkAllowed() === true && (!checkActive || await checkActive() === true) && current();
    });
    const reply = await run(approval, {...args, action}, signal, env, dispatch, authorize);
    requireCreation(matchesScope(reply, scope));
    if (action === 'prepare') {
      requireCreation(reply.reconcileByKey === true && reply.enabled === false && reply.awemeId === input.awemeId &&
        reply.budgetFen === input.budgetFen && reply.bidFen === input.bidFen);
    }
    if (action === 'readLayer') {
      requireCreation(reply.awemeId === input.awemeId && (reply.enabled === true ||
        reply.bidFen === input.bidFen && reply.budgetMode === 'BUDGET_MODE_DAY'));
    }
    return reply;
  }
  return {catalog: {templates: catalog.templates, capabilities},
    prepare: input => perform('prepare', input),
    createLayer: (input, permit, checkActive) => perform('createLayer', input, permit, checkActive),
    readLayer: input => perform('readLayer', input),
    reconcileCreate: input => perform('reconcileCreate', input)};
}
