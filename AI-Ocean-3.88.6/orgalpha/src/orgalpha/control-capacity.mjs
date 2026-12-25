export const controlCapacityMessage =
  '写前核验读取容量不足，自动暂停也可能无法完成。请立即到巨量引擎平台人工核对并接管。';

const windowMs = 8_500;
const accountRecheckMs = 500;
const completionMs = 200;
const intervals = {standard: 1_072, marketing: 220, parents: 220, maxAudience: 220};

export function controlFits(readPlan) {
  if (readPlan === undefined) return true;
  if (!readPlan) return false;
  return Object.entries(intervals).every(([key, interval]) => {
    const pages = readPlan[key] ?? 0;
    return Number.isSafeInteger(pages) && pages >= 0 &&
      (pages - 1) * interval + accountRecheckMs + completionMs < windowMs;
  });
}

export function targetControlFits(account, edition, before) {
  const plan = account[Symbol.for('ai-ocean.readPlan')];
  if (edition === 'marketing') {
    const units = Math.max(account.detail.marketing.length, before.related.length + 1);
    return controlFits({marketing: Math.max(plan?.marketing ?? 0, Math.ceil(units / 20)), parents: plan?.parents});
  }
  const tasks = before.related.length + Number(edition === 'task');
  return controlFits({standard: Math.max(plan?.standard ?? 0, Math.ceil(account.detail.standard.length / 100)),
    maxAudience: Math.ceil(tasks / 100)});
}
