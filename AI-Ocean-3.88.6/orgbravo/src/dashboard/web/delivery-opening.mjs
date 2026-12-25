import {boundSet,btn,e,facts,form,lines,need,query,select,stamp,val} from './delivery-ui.mjs';

const modes={observe:'关闭',suggest:'分析',auto:'托管'};
const coverage={allOff:'已核实本场全部绑定户的两版广告均关闭',hasEnabled:'本场至少一户已有广告开启',unknown:'本场全关状态待核'};
const triggerOptions=[['','未选择'],['scheduled','按排期时间核对'],['operatorConfirmed','核对人工开播确认']];
const validId=id=>typeof id==='string' && /^\d{1,64}$/u.test(id);

function accountRow(row) {
  const time=row.readAt===null?'':' · 读取 '+stamp(row.readAt);
  const until=row.expiresAt===null?'':' · 有效至 '+stamp(row.expiresAt);
  const count=row.projectCount===null?'':' · 可核对智擎项目 '+row.projectCount+' 个';
  const pick=row.status==='disabled' && row.projectCount>0?btn('查看项目','account','data-account="'+e(row.accountId)+'"'):'';
  return '<li>户号 '+e(row.accountId+' · '+row.reason+count+time+until)+' '+pick+'</li>';
}

function render(result) {
  const {accounts,target,trigger,mode,modePartial,inventoryStatus,blockers}=result;
  const projects=target?accounts.find(row=>row.accountId===target.accountId).projects??[]:[];
  const modeText=result.scheduledClosing?'预约关停处理中，可关闭 AI 停止后续点击':modePartial?'本场 AI 状态或预约须逐户核对':modes[mode];
  const rows=[['本场模式',modeText],['首开许可','受阻'],
    ['计划开播',stamp(trigger.startsAt)],['排期结束',stamp(trigger.endsAt)]];
  if (target) rows.push(['核对户号',target.accountId]);
  if (target?.projectId) rows.push(['核对智擎项目',target.projectId]);
  const projectPick=projects.length?select('智擎项目','projectId',
    [['','未选择'],...projects.map(p=>[p.id,p.name===p.id?p.id:p.name+' · '+p.id])],target.projectId??''):'';
  return '<p class="note">首开就绪检查使用现有采集记录。开播条件仅供本次核对。</p>'+
    '<p><strong>'+e(coverage[inventoryStatus])+'</strong></p>'+facts(rows)+
    '<ul class="dl-lines">'+accounts.map(accountRow).join('')+'</ul>'+
    form('read',projectPick+select('开播条件','trigger',triggerOptions,trigger.kind??''),'核对现有记录')+
    '<p>'+e(trigger.reason)+'</p>'+lines(blockers.filter(b=>b.code!=='trigger').map(b=>b.reason))+
    (target?btn('返回整场盘点','open'):'');
}

export function createPanel(c) {
  let current;
  async function read(scope={}) {
    const result=await c.request(query('opening',scope));
    const {plan}=c;
    need(result?.company===plan.company && result.planId===plan.id && result.canSubmit===false &&
      boundSet(plan,result.accounts) && Object.hasOwn(coverage,result.inventoryStatus) && Object.hasOwn(modes,result.mode) &&
      result.trigger?.kind===(scope.trigger||null) && result.trigger.liveEvidence===null && Array.isArray(result.blockers) &&
      (scope.accountId?result.target?.accountId===scope.accountId && result.target.projectId===(scope.projectId||null):
        result.target===null) &&
      result.accounts.every(row=>row.projects===undefined ||
        row.accountId===scope.accountId && row.status==='disabled' && Array.isArray(row.projects) &&
        row.projects.length===row.projectCount && row.projects.every(p=>validId(p?.id) && typeof p.name==='string')));
    c.show(render(result));
    current=result;
  }
  return async function handle(action,el) {
    if (action==='open') return read();
    if (action==='account') {
      const accountId=el.dataset.account;
      need(current?.accounts.some(row=>row.accountId===accountId && row.status==='disabled' && row.projectCount>0));
      return read({accountId,trigger:current.trigger.kind});
    }
    if (action==='read') {
      need(current);
      const accountId=current.target?.accountId,projectId=val(el,'projectId'),trigger=val(el,'trigger');
      need(triggerOptions.some(([value])=>value===trigger) && (!projectId ||
        current.accounts.find(row=>row.accountId===accountId)?.projects?.some(p=>p.id===projectId)));
      return read({accountId,projectId,trigger});
    }
    throw new Error('未知首开核对操作');
  };
}
