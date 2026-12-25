import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { readScheduleStatus, runSchedule } from './round-schedule.mjs';
import { createMonitorSession } from '../../oceanengine-ad-monitor-egolite/scripts/monitor.mjs';

const runFile = promisify(execFile);
const stateScript = fileURLToPath(new URL('./session.py', import.meta.url));
const controlErrors = new Set(['EGO_LOGIN_REQUIRED', 'EGO_USER_CONTROL', 'EGO_SPACE_INACTIVE', 'EGO_SPACE_UNASSIGNED']);
const recoveryErrors = new Set([...controlErrors, 'EGO_SPACE_REBIND_REQUIRED', 'EGO_SPACE_MISMATCH',
  'EGO_PAGE_GONE', 'EGO_PAGE_AMBIGUOUS', 'EGO_ACCOUNT_BUSY']);

async function sessionState(command, sessionId, input, signal) {
  const child = runFile('python3', [stateScript, command, '--session', sessionId], {
    maxBuffer: 32 * 1024 * 1024,
    timeout: 30_000, signal,
  });
  // An early validation error can close the child's input before it consumes a large snapshot.
  child.child.stdin.on('error', error => {
    if (error.code !== 'EPIPE') child.child.kill();
  });
  child.child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
  let result;
  try {
    result = await child;
  } catch (error) {
    throw new Error((error.stderr || error.stdout || error.message).trim().slice(0, 1000));
  }
  return JSON.parse(result.stdout);
}

function issue(accountId, error, spaceId) {
  return {
    accountId,
    code: error.code || 'READ_FAILED',
    error: error.message,
    spaceId: error.spaceId ?? spaceId ?? null,
  };
}

// Holding one base reader per account keeps its lock, space and page until edits have been read back.
// In single-read mode the same readers are immediately returned to the user.
export async function runRounds({
  sessionId, binding, commands, signal, emit = value => console.log(JSON.stringify(value)),
  state = sessionState, makeReader = createMonitorSession, scheduled,
}) {
  const readers = new Map();
  const toReturn = new Map();
  let status = 0;

  async function capture() {
    signal?.throwIfAborted();
    const config = await state('get', sessionId, undefined, signal);
    if (!config.active || (scheduled && config.stopping)) {
      throw Object.assign(new Error('本场正在收场或已经结束。'), {code:'SESSION_ENDED'});
    }
    if (binding && !config.accountIds.includes(binding.accountId)) throw new Error('指定的空间不属于本场所选户号。');
    const reports = [];
    const errors = [];
    let handedOff = false;
    for (const accountId of config.accountIds) {
      signal?.throwIfAborted();
      if (handedOff) {
        errors.push({ accountId, code: 'NOT_READ', error: '本轮已交给用户，尚未读取该户。' });
        continue;
      }
      let reader = readers.get(accountId);
      if (!reader) {
        const options = binding?.accountId === accountId
          ? { spaceId: binding.spaceId, resumeControl: binding.resumeControl }
          : {};
        reader = makeReader(scheduled ? {...options,scheduledRead:true} : options);
        readers.set(accountId, reader);
      }
      try {
        const report = await reader.readRound({
          accountId, anchor: config.anchor, timeZone: config.timeZone, versionLabel: '智擎版', signal,
        });
        if (scheduled) await reader.releaseScheduled();
        else toReturn.set(accountId, reader);
        if (report.accountId !== accountId) throw Object.assign(new Error('读取结果与所选户号不一致。'),{code:'EGO_ACCOUNT_MISMATCH'});
        reports.push({ ...report, capturedAt: new Date().toISOString() });
      } catch (error) {
        // The base reader releases its lease on failure. The browser may be waiting for the user.
        toReturn.delete(accountId);
        signal?.throwIfAborted();
        errors.push(issue(accountId, error, reader.spaceId));
        handedOff = controlErrors.has(error.code);
        if (scheduled && (recoveryErrors.has(error.code) || ['EGO_SPACE_GONE','EGO_ACCOUNT_MISMATCH','EGO_SPACE_LOCK_LOST','EGO_SPACE_NAME_CONFLICT'].includes(error.code))) {
          scheduled.pause(errors.at(-1));
          handedOff = true;
        }
      }
    }
    const roundId = scheduled?.roundId ?? randomUUID();
    const packet = { roundId, reports, errors };
    let summary;
    try {
      scheduled?.stage(packet);
      summary = await state('record', sessionId, packet, signal);
      scheduled?.recorded(packet);
    } catch (error) {
      emit(scheduled ? {type:'unrecorded',sessionId,roundId,error:error.message}
        : {type:'unrecorded',sessionId,error:error.message,packet});
      throw error;
    }
    if (scheduled) emit({type:'round',sessionId,roundId,observedAccounts:reports.length,failedAccounts:errors.length});
    else {
      const snapshots = reports.map(({ accountId, day, updated, capturedAt, projects, workspace }) =>
        ({ accountId, day, updated, capturedAt, projects, workspace }));
      emit({ type: 'round', summary, snapshots, errors });
    }
    status = errors.length ? 2 : 0;
    // Login/control/rebinding needs a deliberate handback for that exact account. Never retry it on a timer.
    return errors.some(item => recoveryErrors.has(item.code));
  }

  try {
    let needsRecovery = await capture();
    if (commands && !needsRecovery) {
      emit({ type: 'ready', sessionId, commands: ['next', 'finish'] });
      for await (const input of commands) {
        signal?.throwIfAborted();
        const command = input.trim();
        if (command === 'finish') break;
        if (command !== 'next') {
          emit({ type: 'input-error', error: '可用命令为 next 或 finish。' });
          continue;
        }
        needsRecovery = await capture();
        if (needsRecovery) break;
        emit({ type: 'ready', sessionId, commands: ['next', 'finish'] });
      }
    }
  } finally {
    const returned = [];
    const errors = [];
    for (const [accountId, reader] of toReturn) {
      try {
        await reader.finish();
        returned.push(accountId);
      } catch (error) {
        // Preserve any other open tab. The base reader refuses to close unrelated pages.
        errors.push(issue(accountId, error, reader.spaceId));
      }
    }
    if (!scheduled) emit({ type: 'finished', sessionId, returned, errors });
    if (errors.length) status = 2;
  }
  return status;
}

export function runScheduledRounds(options) {
  return runSchedule({...options,state:options.state ?? sessionState,
    capture:args=>runRounds({...args,makeReader:options.makeReader})});
}

async function main() {
  const { values } = parseArgs({ options: {
    session: { type: 'string' }, interactive: { type: 'boolean' },
    'interval-seconds': {type:'string'}, 'schedule-status': {type:'boolean'}, 'resume-schedule': {type:'boolean'},
    'bind-account': { type: 'string' }, 'space-id': { type: 'string' }, 'resume-control': { type: 'boolean' },
    help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('node scripts/round.mjs --session ID [--interactive | --schedule-status | --interval-seconds 1..86400 [--resume-schedule]] [--bind-account ACCOUNT --space-id ID [--resume-control]]');
    return;
  }
  if (!values.session) throw new Error('缺少 --session。');
  const periodic = values['interval-seconds'] !== undefined;
  if (values['schedule-status']) {
    if (periodic || values.interactive || values['resume-schedule'] || values['bind-account'] || values['space-id'] || values['resume-control']) {
      throw new Error('--schedule-status 仅与 --session 同用。');
    }
    console.log(JSON.stringify(readScheduleStatus(values.session)));
    return;
  }
  if ((periodic && values.interactive) || (values['resume-schedule'] && !periodic)
      || (periodic && values['resume-control'] && !values['resume-schedule'])) {
    throw new Error('定时读取与交互模式互斥。交回定时控制需明确 --resume-schedule。');
  }
  let binding;
  if (values['bind-account'] || values['space-id'] || values['resume-control']) {
    const spaceId = Number(values['space-id']);
    if (!/^\d+$/u.test(values['bind-account'] || '') || !Number.isSafeInteger(spaceId) || spaceId < 1) {
      throw new Error('恢复指定账户需要同时提供 --bind-account 完整户号和 --space-id 正整数。');
    }
    binding = { accountId: values['bind-account'], spaceId, resumeControl: Boolean(values['resume-control']) };
  }
  const controller = new AbortController();
  const input = values.interactive ? createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity }) : null;
  const stop = () => {
    controller.abort(new Error('本轮采集已停止。'));
    input?.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const commands = input?.[Symbol.asyncIterator]();
    const options = {sessionId:values.session,binding,signal:controller.signal};
    process.exitCode = periodic
      ? await runScheduledRounds({...options,intervalSeconds:Number(values['interval-seconds']),resume:values['resume-schedule']})
      : await runRounds({...options,commands});
  } finally {
    input?.close();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  });
}
