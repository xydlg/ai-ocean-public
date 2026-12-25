import {createHash} from 'node:crypto';

const fingerprint = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex');

export function expertAudience(company, version, accountIds) {
  return fingerprint([company, version, accountIds.toSorted()]);
}

export function expertOrigin(company, version, {anchorId, awemeId, accountIds}) {
  return fingerprint([company, version, anchorId, awemeId, accountIds.toSorted()]).slice(0, 32);
}

const checks = new Set(['delay','scale','object','cooldown','budget','cost','restart','speed']);

export function validExpertFields(entry) {
  return Array.isArray(entry.checks) && entry.checks.length>=1 && entry.checks.length<=3 &&
    new Set(entry.checks).size===entry.checks.length && entry.checks.every(code=>checks.has(code)) &&
    ['any','opening','steady','late'].includes(entry.stage) && ['any','zero','positive'].includes(entry.condition) &&
    ['check','risk'].includes(entry.level);
}

const grades = {pending:'待验证', observe:'观察', counter:'反例观察', background:'仅作背景'};
const scenes = {
  pause:'暂停', enable:'开启', raise:'提价', cut:'降价', expand:'放量', budget:'增加预算', resume:'暂停后恢复',
  mixed:'多项调控', idle:'无操作对照', restart:'自然重开', baseline:'个人基线', groups:'户组对照', stages:'阶段对照'
};
const contexts = {
  opening:'开场', steady:'中段', late:'尾段', peak:'转化高峰', spent:'已有消耗', positive:'前窗有转化', zero:'前窗零转化',
  single:'单对象', multiple:'多对象', batch:'连续多笔', combined:'组合操作', sparse:'转化稀疏', weekday:'工作日',
  morning:'早场', afternoon:'午后场', evening:'晚场', weekend:'周末', sameGroup:'同号同户组', sameHandle:'同号',
  within15:'间隔15分钟内', both:'两个阶段都有转化', active:'有消耗且已有转化',
  midOpening:'中段相对开场', lateMid:'尾段相对中段', pure:'单独调整', prior:'首版样本'
};
const windows = {
  m3:'3分钟', m5:'5分钟', m10:'10分钟', m20:'20分钟', m30:'30分钟', m15:'15分钟', long:'长窗',
  nearby:'近窗', control:'无操作对照', secondControl:'另一无操作段', paused:'停后', opening:'开场',
  steady:'中段', late:'尾段', other:'另一组', later30:'后组30分钟', first:'首组', total:'全组',
  latest:'新增场', compared:'同类对照', earlier:'较早一组', after:'随后', separate:'另一场',
  openingEnable:'开场开启', latePause:'尾段暂停', lateEnable:'尾段开启', otherMid:'另一中段暂停',
  multiGroup:'多户组', first10:'首组10分钟', first20:'首组20分钟', second10:'后组10分钟'
};
const changes = {
  cheaper:'成本降低', dearer:'成本升高', costFlat:'成本持平', noSaving:'成本未改善', spendUp:'消耗增加',
  spendDown:'消耗减少', spendFlat:'消耗读数持平', faster:'耗速提高', slower:'耗速下降',
  paceDown:'转化减慢', paceUp:'转化加快', steady:'转化速度持平', similar:'转化速度近似',
  reverse:'方向反转', same:'方向一致', paid:'仍有回传', unknown:'方向不明', noPaid:'仍无转化',
  different:'方向不一', noSpeed:'转化未加快', noGain:'未见持续改善', unstable:'成本波动大', sameCount:'同量不同消耗'
};
const metrics = {
  groups:'操作组', sessions:'场次', days:'开播日', comparable:'可比组', sample:'样本', conversions:'转化数',
  support:'支持组', counter:'反例组', undecided:'观察组', saved:'成本降低', higher:'成本升高',
  weekdaySaved:'工作日降本', weekendSaved:'周末降本', slower:'转化减慢', recovery:'无操作恢复',
  absent:'无操作仍零转化', reversal:'反转组', noOperation:'无操作段', repeated:'连续操作笔数',
  reopened:'重开后降本', idle:'无转化组', multiDays:'多户组天数', eligible:'无订正场次',
  singlePaid:'单户转化', multiPaid:'多户转化', positiveSupport:'前窗有转化的支持组', zeroSupport:'前窗零转化的支持组'
};
const limits = {
  small:'样本少', one:'单场', corrected:'有订正', supplement:'归档补记', mixed:'同期多项操作',
  multiple:'多对象干扰', overlap:'窗口重叠', conflict:'长短窗反转', missing:'缺长窗', missing30:'缺30分钟',
  overlap30:'30分钟受干扰', disturbed:'长窗受干扰', noControl:'缺匹配对照', noLongControl:'缺长窗对照',
  natural:'可能自然波动', attribution:'缺对象归因', selection:'取样影响方向', opposite:'存在相反结果',
  noHistory:'缺可比操作', noBudget:'缺纯加预算对照', delayed:'可能延迟回传', phase:'跨阶段',
  differentGroup:'户组不同', sameDay:'同日非独立样本', noProof:'不能判定操作效果',
  dropCorrected:'剔除补记后反转', lowDays:'独立开播日少', noTransfer:'不可直接移用基线',
  updated:'扩样后结论有变', coverage:'需核消耗覆盖', execution:'需核实际执行', partial:'样本不齐'
};

const known = (terms, value) => typeof value==='string' && Object.hasOwn(terms,value);
const hasFields = (value,required,optional) => value!==null && typeof value==='object' && !Array.isArray(value) &&
  required.every(key=>Object.hasOwn(value,key)) && Object.keys(value).every(key=>required.includes(key) || optional.includes(key));
const list = (terms, values, max) => Array.isArray(values) && values.length>0 && values.length<=max &&
  new Set(values).size===values.length && values.every(value=>known(terms,value));
const count = value => Number.isSafeInteger(value) && value>=0 && value<=999;

function observation(row) {
  if (hasFields(row,['metric','n'],['total'])) {
    if (!known(metrics,row.metric) || !count(row.n)) return null;
    if (!Object.hasOwn(row,'total')) return metrics[row.metric]+row.n;
    if (!count(row.total) || !row.total || row.total<row.n) return null;
    return metrics[row.metric]+row.n+'/'+row.total;
  }
  if (!hasFields(row,['window'],['before','after','change']) || !known(windows,row.window)) return null;
  const pair=Object.hasOwn(row,'before') || Object.hasOwn(row,'after');
  const trend=Object.hasOwn(row,'change');
  if (!pair && !trend || pair && (!count(row.before) || !count(row.after)) ||
      trend && !known(changes,row.change)) return null;
  return windows[row.window]+(pair ? ' '+row.before+'→'+row.after : '')+
    (trend ? (pair ? '、' : '')+changes[row.change] : '');
}

export function expertDetailFields(detail) {
  if (!hasFields(detail,['grade','scene','context','facts','limits'],[]) || !known(grades,detail.grade) ||
      !known(scenes,detail.scene) || !list(contexts,detail.context,4) || !list(limits,detail.limits,5) ||
      !Array.isArray(detail.facts) || !detail.facts.length || detail.facts.length>5) return null;
  const facts=Array.from(detail.facts,observation);
  if (facts.includes(null) || new Set(facts).size!==facts.length) return null;
  const context=detail.context.map(key=>contexts[key]).join('、');
  const caveats=detail.limits.map(key=>limits[key]).join('、');
  const fields={等级:grades[detail.grade],场景:scenes[detail.scene],条件:context,证据:facts.join('，'),限制:caveats};
  return expertDetailText(fields).length<=125 ? fields : null;
}

export function expertDetailText({等级,场景,条件,证据,限制}) {
  return '【'+等级+'】'+条件+'，'+场景+'。'+证据+'。'+限制+'。';
}

export const validExpertDetail = detail => expertDetailFields(detail)!==null;
