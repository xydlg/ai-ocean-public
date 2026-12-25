import {dashboardKnowledge} from './knowledge.mjs';
import {dashboardDirectoryForDatabase} from '../../scripts/dashboard-manual-history.mjs';
import {execFile,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const scene = root + 'support/oceanengine-ad-monitor-egolite-02e/scripts/session.py';
const bridge = fileURLToPath(new URL('./ledger.py', import.meta.url));

async function invoke(path, args, data, signal, dashboardDirectory) {
  const ticket = run('python3', ['-B', path, ...args], {
    cwd:root, env:{...process.env,OCEANENGINE_PROJECT_DIR:root,...(dashboardDirectory && {AI_OCEAN_DASHBOARD_DIR:dashboardDirectory})}, timeout:120_000,
    maxBuffer:36 * 1024 * 1024, signal
  });
  ticket.child.stdin.on('error', () => {}); // A rejected input can close the pipe before the child exits.
  ticket.child.stdin.end(data === undefined ? undefined : JSON.stringify(data));
  try {
    return JSON.parse((await ticket).stdout);
  } catch (error) {
    throw new Error((error.stderr || error.message || '场次账本调用失败').trim().slice(-600));
  }
}

// Keep the proposal identity identical across confirmation, restart and browser handoff.
// The caller supplies only the frozen server proposal and its original evidence deadline.
export function managedRequest(request) {
  const a=request.action??request.proposal??request, k=a.kind;
  const [expected,target]=k==='createPremium'?[null,a.paramsDigest]:
    k==='budget'||k==='bid'?[a.expectedFen,a.targetFen]:k==='premiumRate'?[a.expectedRate,a.targetRate]:[a.expectedEnabled,a.targetEnabled];
  return {sessionId:request.sessionId,accountId:request.accountId,projectId:a.projectId,key:request.key,kind:k,
    source:request.source==='confirmed'?'confirm':request.source,revision:request.revision,roundId:request.roundId,
    proposalDigest:request.proposalDigest,expiresAt:request.expiresAt,edition:a.edition??'standard',
    expected:Object.hasOwn(request,'expected')?request.expected:expected,target:Object.hasOwn(request,'target')?request.target:target,
    ...(request.lastMaterialDigest!==undefined && {lastMaterialDigest:request.lastMaterialDigest}),
    ...Object.fromEntries(['direction','materialId','taskId','assetEvidence','templateDigest','intentId','before','bidTerms']
      .filter(f=>Object.hasOwn(a,f)).map(f=>[f,a[f]]))};
}

export function closeRequest(request,expected=null) {
  const c=request.closeGrant;
  if (!c || c.accountId!==request.accountId || (!request.reconcileOnly && c.revision!==request.revision) || !Number.isSafeInteger(c.inventoryRevision) || c.inventoryRevision<1 ||
    !Array.isArray(c.projectIds) || !c.projectIds.includes(request.projectId) ||
    request.source!=='close' || request.enabled!==false) throw new TypeError('关停收据与独立批次或户、项目、方向不符。');
  return {sessionId:request.sessionId,key:request.key,revision:c.revision,accountId:c.accountId,projectId:request.projectId,
    kind:'projectSwitch',source:'close',closeId:c.closeId,inventoryRevision:c.inventoryRevision,expiresAt:c.expiresAt,expected,target:false};
}

export const ledger = {
  managedRequest,closeRequest,
  inventory(s,signal) {
    return invoke(bridge,['inventory'],{id:s.id,accountId:s.accountId},signal,this.dashboardDirectory);
  },
  revokeManaged(scope,signal) { return invoke(bridge,['revoke'],scope,signal,this.dashboardDirectory); },
  authorizeManaged(request,signal) { return invoke(bridge,['authorize'],{request},signal,this.dashboardDirectory); },
  inspectManaged(request,signal) { return invoke(bridge,['inspect'],{request},signal,this.dashboardDirectory); },
  prepareManaged(request,signal) { return invoke(bridge,['prepare'],{request},signal,this.dashboardDirectory); },
  reserveManaged(request,observed,ticket,signal,before) {
    return invoke(bridge,['reserve'],{request,observed,ticket,before},signal,this.dashboardDirectory);
  },
  consumeManaged(request,ticket) {
    // Synchronous so the same JS turn can still check the engine's revocation fence before
    // replying to the ready page. This command opens the existing ledger with zero busy timeout.
    // The process startup budget can use the remaining ready window. Python still enforces
    // the original wall AND kernel deadlines; waiting here never renews a reservation.
    if (!Number.isSafeInteger(request?.expiresAt)) return false;
    const timeout=Math.max(1,Math.min(8000,request.expiresAt-Date.now()));
    const result=spawnSync('python3',['-B',bridge,'consume'],{cwd:root,env:{...process.env,OCEANENGINE_PROJECT_DIR:root},
      input:JSON.stringify({request,ticket}),encoding:'utf8',timeout,maxBuffer:64*1024});
    return !result.error && result.status===0 && result.stdout.trim()==='true';
  },
  finishManaged(request,result,signal) {
    return invoke(bridge,['finish'],{...result,request},signal,this.dashboardDirectory);
  },
  cancelManaged(request,signal) { return invoke(bridge,['cancel'],{request},signal,this.dashboardDirectory); },
  forDashboard(path) {
    return path ? {...this,dashboardDirectory:dashboardDirectoryForDatabase(path),
      ledgerWorkspace:createHash('sha256').update(path).digest('hex')} : this;
  },
  knowledge:dashboardKnowledge,
  configure(s, signal) {
    return invoke(bridge, ['configure'], {...s,ledgerWorkspace:this.ledgerWorkspace,firstOrderCostYuan:s.firstOrderCostFen == null
      ? null : (s.firstOrderCostFen / 100).toFixed(2)}, signal,this.dashboardDirectory);
  },
  record(s, packet, signal) { return invoke(scene, ['record','--session',s.id], packet, signal,this.dashboardDirectory); },
  closingReadonly(s,signal) { return invoke(bridge,['close-readonly'],s,signal,this.dashboardDirectory); },
  closingReadOnly(s,signal) { return this.closingReadonly(s,signal); },
  closing(s, signal) { return invoke(bridge, ['close'], s, signal,this.dashboardDirectory); },
  proof(s, packet, signal) {
    return invoke(scene, ['readback','--session',s.id,'--account',s.accountId], packet, signal,this.dashboardDirectory);
  },
  end(s, verified, signal, {allowMissing=false}={}) {
    return invoke(bridge, ['end'], {id:s.id,outcome:verified ? 'verified_stopped' : 'handed_off',
      allowMissing,reason:'运营者结束看板监控并接手已登记项目。'}, signal,this.dashboardDirectory);
  }
};
