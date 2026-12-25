function confirmed(usage, expert) {
  return Array.isArray(usage?.items) && Array.isArray(expert?.items) && expert.items.length > 0 && usage.version === expert.version && typeof usage.proof === 'string' && /^[a-f0-9]{64}$/u.test(usage.proof) &&
    usage.items.length === expert.items.length &&
    usage.items.every((item, i) => item?.token === expert.items[i].token && ['used','ignored','conflict'].includes(item.status));
}

export function expertFeedbackConflict(usage, expert) {
  return confirmed(usage, expert) && usage.items.some(item => item.status === 'conflict');
}

export function expertFeedbackComplete(usage, expert) {
  return confirmed(usage, expert) && !usage.items.some(item => item.status === 'conflict');
}

export function expertResult(raw, expert) {
  if (!expert || !raw || typeof raw !== 'object' || Array.isArray(raw)) return {reply:raw,usage:null};
  const {expertUse, ...reply}=raw;
  const valid = Array.isArray(expertUse) && expertUse.length===expert.items.length &&
    expertUse.every(row=> row && Object.keys(row).length===3 && ['used','ignored','conflict'].includes(row.status) &&
      ['cost','pace','delay','risk','data','none'].includes(row.basis) && (row.status!=='used' || row.basis!=='none') &&
      expert.items.some(item=>item.token===row.token)) && new Set(expertUse.map(row=>row.token)).size===expert.items.length;
  const items=expert.items.map(({token,code,source})=>{
    const row=valid && expertUse.find(r=>r.token===token);
    return {token,code,source,status:row?.status??'unknown',basis:row?.basis??'none'};
  });
  const proof=raw[Symbol.for('ai-ocean.expert-proof')];
  return {reply,usage:{version:expert.version,items,...(proof && {proof})}};
}
