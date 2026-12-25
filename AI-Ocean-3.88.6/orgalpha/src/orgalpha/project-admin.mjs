import {randomUUID} from 'node:crypto';
import {chmodSync, closeSync, constants, existsSync, fchmodSync, fchownSync, fsyncSync, lstatSync, mkdirSync,
  openSync, realpathSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual, parseArgs} from 'node:util';
import {hasFields, isFingerprint} from './server-config.mjs';
import {checkProtected, digest, loadProject, policyBody, projectFilename, readProtected, releaseVersion, sameIds, tenant,
  validateProject, verifyPublication, versionDirectory} from './project-policy.mjs';

const selectedRoot = '/etc/ai-ocean-orgalpha-v2';
const sourceRoot = '/etc/oceanengine-core/orgalpha';
const actionFields = ['controlAccountIds','actions','maxBudgetFen','maxBidFen'];
const difference = (before,after) => [...new Set(before).difference(new Set(after))];
const impact = (before,after) => ({added:difference(after,before),removed:difference(before,after)});
const sha = value => digest(JSON.stringify(value));

function inspectRoot(root) {
  const directory = lstatSync(root);
  if (realpathSync(root) !== root || !directory.isDirectory() || (directory.mode & 0o022) || directory.uid !== process.getuid()) {
    throw new Error('项目目录必须由发布者独占写入');
  }
}

function seed({configDir,legacyDir,watched}) {
  const read = (dir,name) => {
    const path = join(dir,name);
    return readProtected(path,[process.getuid(),lstatSync(path).uid],[0o400,0o600],watched);
  };
  const config = read(configDir,'config.json');
  const active = read(legacyDir,'collection.json');
  const control = read(legacyDir,'control.json');
  const original = read(configDir,'collection.json');
  if (!hasFields(active,['collectionAccountIds'],[]) || !hasFields(control,actionFields,[]) ||
      !hasFields(original,['collectionAccountIds'],[]) || !sameIds(original.collectionAccountIds,active.collectionAccountIds)) {
    throw new Error('企业甲采集来源或网关调控配置不一致');
  }
  const baseline = {...active,...control};
  const policy = policyBody({tenant,collectionPaused:false,...baseline});
  if (!sameIds(config.collectionAccountIds,policy.collectionAccountIds)) {
    const diff = impact(config.collectionAccountIds,policy.collectionAccountIds);
    throw new Error('中心与网关选户不一致 ' + JSON.stringify(diff));
  }
  return {config,policy};
}

function privileges(config, device, policy) {
  const admin = config.adminDeviceIds?.includes(device.id) === true;
  const grant = config.adminManagedGrants?.find(row => row.deviceId === device.id);
  const manual = admin ? grant?.manualAccountIds ?? [] : device.controlAccountIds ?? [];
  const stopLoss = manual.filter(id => policy.stopLossAccountIds?.includes(id));
  const coldTrial = stopLoss.filter(id => policy.coldTrial?.accountIds.includes(id));
  return {admin,visible:device.accountIds,manual,managed:admin ? grant?.accountIds ?? [] : manual,stopLoss,coldTrial};
}

function unchangedSettings(config) {
  const {devices,collectionAccountIds,adminManagedGrants,adminDeviceIds,stopLossAccountIds,...settings} = config;
  return settings;
}

function changes(previous, policy, config) {
  if (previous && !isDeepStrictEqual(unchangedSettings(previous.config), unchangedSettings(config))) {
    throw new Error('选户发布不可改变运行目录、监听端口、订单映射及读取配额等设置');
  }
  const before = previous?.projectPolicy ?? policy;
  const collection = impact(before.collectionAccountIds,policy.collectionAccountIds);
  const controls = impact(before.controlAccountIds,policy.controlAccountIds);
  const added = new Set(collection.added);
  if (policy.controlAccountIds.some(id => added.has(id))) throw new Error('新增采集户首版只读');
  const devices = config.devices.map(device => {
    const old = previous?.config.devices.find(other => other.id === device.id);
    const original = old ? privileges(previous.config,old,before) : {visible:[],manual:[],managed:[],admin:false,stopLoss:[],coldTrial:[]};
    const after = privileges(config,device,policy);
    if (previous && !after.admin && after.visible.some(id => added.has(id))) throw new Error('新增采集户不得自动扩大普通设备范围');
    if (previous && old?.tokenHash !== device.tokenHash && (after.manual.length || after.managed.length)) {
      throw new Error('新增或更换设备须先发布只读身份，再逐项授权');
    }
    return {id:device.id,admin:after.admin,adminChanged:old && after.admin !== original.admin,
      identityChanged:old && device.tokenHash !== old.tokenHash, expiresAt:device.expiresAt,
      permissions:Object.fromEntries(['visible','manual','managed','stopLoss','coldTrial'].map(key =>
        [key,previous ? impact(original[key],after[key]) : {count:after[key].length}]))};
  });
  return {collection,controls,devices,
    removedDevices:difference(previous?.config.devices.map(d=>d.id) ?? [],config.devices.map(d=>d.id)),
    collectionCount:policy.collectionAccountIds.length, controlCount:policy.controlAccountIds.length,
    administrators:config.adminDeviceIds?.length ?? 0, managedGrants:config.adminManagedGrants?.length ?? 0,
    paused:policy.collectionPaused,actions:policy.actions,maxBudgetFen:policy.maxBudgetFen,maxBidFen:policy.maxBidFen,
    managedLimits:policy.managedLimits ?? null, previousManagedLimits:before.managedLimits ?? null,
    ...(policy.fundAccountMode || before.fundAccountMode ?
      {fundAccountMode:policy.fundAccountMode ?? null, previousFundAccountMode:before.fundAccountMode ?? null} : {}),
    ...(policy.manualLimits || before.manualLimits ?
      {manualLimits:policy.manualLimits ?? null, previousManualLimits:before.manualLimits ?? null} : {}),
    ...(policy.manualAccountLimits || before.manualAccountLimits ?
      {manualAccountLimits:policy.manualAccountLimits ?? null, previousManualAccountLimits:before.manualAccountLimits ?? null} : {}),
    ...(policy.accountLimits || before.accountLimits ?
      {accountLimits:policy.accountLimits ?? null, previousAccountLimits:before.accountLimits ?? null} : {}),
    stopLoss:impact(before.stopLossAccountIds ?? [], policy.stopLossAccountIds ?? []),
    coldTrial:policy.coldTrial ?? null, previousColdTrial:before.coldTrial ?? null};
}

export function prepareProject({configDir,legacyDir,candidate,actor,at}) {
  inspectRoot(configDir);
  const path = join(configDir,projectFilename);
  const watched = new Map();
  const previous = existsSync(path) ? loadProject(path) : null;
  const previousPolicyVersion = previous?.projectPolicy.policyVersion ?? null;
  if (!!candidate !== !!previous) throw new Error('首版只接受原始同源配置，后续发布须明确提供候选版本');
  if (previous && (!hasFields(candidate,['previousPolicyVersion','policy','config'],[]) ||
      candidate.previousPolicyVersion !== previousPolicyVersion || Object.hasOwn(candidate.policy,'policyVersion'))) {
    throw new Error('候选配置缺少同版依据或已经过期');
  }
  const {config,policy:raw} = candidate ?? seed({configDir,legacyDir,watched});
  const policy = policyBody(raw);
  validateProject(policy,config,at);
  const report = changes(previous,policy,config);
  const previewDigest = sha({actor,previousPolicyVersion,policy,config,report});
  const publication = {actor,publishedAt:at,previousPolicyVersion,previewDigest};
  const policyVersion = releaseVersion(policy,config,publication);
  const output = {...policy,policyVersion};
  verifyPublication(output,config,publication);
  function check() {
    checkProtected(watched);
    if (previous ? !previous.projectPolicy.current() : existsSync(path)) throw new Error('发布期间项目版本已变化');
    if (releaseVersion(output,config,publication) !== policyVersion) throw new Error('候选配置已变化');
  }
  return {path,output,config,publication,check,preview:{tenant,previousPolicyVersion,previewDigest,actor,...report}};
}

function syncDirectory(directory) {
  const fd = openSync(directory,constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function save(path,value,uid,gid,mode) {
  const fd = openSync(path,'wx',0o600);
  try {
    writeFileSync(fd,JSON.stringify(value)+'\n');
    if (process.getuid() === 0) fchownSync(fd,uid,gid);
    fchmodSync(fd,mode);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

export function publishProject(plan, confirmation, identity) {
  const {path,output,config,publication,check} = plan;
  if (!isFingerprint(confirmation) || confirmation !== publication.previewDigest ||
      Date.now() - publication.publishedAt > 120_000) throw new Error('请先预览并确认本次发布摘要');
  const dir = versionDirectory(path,output.policyVersion);
  const lock = path + '.lock', tmp = path + '.' + randomUUID();
  const fd = openSync(lock,'wx',0o600);
  const owner = process.getuid();
  try {
    check();
    const releases = join(dir,'..');
    if (!existsSync(releases)) {
      mkdirSync(releases,{mode:0o700});
      chmodSync(releases,0o711);
    }
    inspectRoot(releases);
    mkdirSync(dir,{mode:0o700});
    chmodSync(dir,0o711);
    const {uid,gid} = identity;
    save(join(dir,'config.json'),config,uid,gid,0o400);
    save(join(dir,'publication.json'),publication,owner,gid,0o440);
    save(join(dir,projectFilename),output,owner,gid,0o440);
    syncDirectory(dir);
    syncDirectory(releases);
    save(tmp,output,owner,gid,0o440);
    check();
    renameSync(tmp,path);
    syncDirectory(join(path,'..'));
    return output.policyVersion;
  } finally {
    closeSync(fd);
    if (existsSync(tmp)) unlinkSync(tmp);
    unlinkSync(lock);
  }
}

async function main() {
  if (process.getuid() !== 0) throw new Error('须由项目配置发布者执行');
  process.umask(0o077);
  const {values} = parseArgs({options:{actor:{type:'string'},input:{type:'string'},confirm:{type:'string'},
    candidates:{type:'boolean'},shadow:{type:'boolean'}}});
  if (values.candidates) {
    const {candidateDirectory} = await import('./project-directory.mjs');
    return console.log(JSON.stringify(await candidateDirectory(values.shadow)));
  }
  const actor = values.actor;
  const candidate = values.input ? readProtected(values.input,[0],[0o400,0o600],new Map()) : null;
  const plan = prepareProject({configDir:selectedRoot,legacyDir:sourceRoot,candidate,actor,at:Date.now()});
  if (!values.confirm) return console.log(JSON.stringify(plan.preview));
  if (candidate) {
    const {checkSelected,requireDrained} = await import('./project-directory.mjs');
    await checkSelected(plan.output,values.shadow);
    await requireDrained(plan.publication.previousPolicyVersion,plan.config);
  }
  const identity = lstatSync(join(selectedRoot,'config.json'));
  if (identity.uid === 0 || identity.gid === 0) throw new Error('中心运行身份不可为 root');
  const policyVersion = publishProject(plan,values.confirm,identity);
  console.log(JSON.stringify({tenant,policyVersion,previewDigest:plan.publication.previewDigest}));
}

if (import.meta.main) main().catch(error => {
  console.error(error instanceof SyntaxError || error instanceof TypeError ?
    '配置字段或格式无效，发布未完成' : error.message);
  process.exitCode = 1;
});
