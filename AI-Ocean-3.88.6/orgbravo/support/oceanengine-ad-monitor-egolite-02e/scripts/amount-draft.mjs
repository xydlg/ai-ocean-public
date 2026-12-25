import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { controlledEgoTask, egoModuleScript, egoPageOptions, runEgoMain, runEgoScript } from '../../ego-cli.mjs';
import { matchesAccount } from '../../oceanengine-ad-monitor-egolite/scripts/zhiqing-controls.mjs';
import { positionAmountProject } from './amount-project-page.mjs';
import { draftProjectAmount } from './project-amount.mjs';

const usage = 'node scripts/amount-draft.mjs --space-id N --account ID --project ID --field budget|bid'
  + ' [--page pN] [--project-page N] [--old 元] [--value 元]';

// A live round keeps its space and account lease. This command only uses a page it already controls.
export async function draftInControlledSpace(api, request) {
  const started = performance.now();
  const { spaceId, pageLabel, accountId } = request;
  const task = await controlledEgoTask(api, spaceId, '本户空间当前未由 AI 控制，请核对本轮空间与交接状态。');
  const tabs = (await task.tabs()).filter(tab =>
    tab.label && matchesAccount(tab.url, accountId) && (!pageLabel || tab.label === pageLabel));
  if (tabs.length !== 1) throw new Error('未能唯一定位已受控的本户标签，请核对后用 --page 指定本轮的标签。');
  const page = task.page(tabs[0].label);
  await positionAmountProject(page, request);
  const draft = await draftProjectAmount(page, request);
  return { spaceId, page: page.label, accountId, projectId: request.projectId, ...draft,
    totalMs: Math.round(performance.now() - started) };
}

function positiveInteger(value, label) {
  if (!/^\d+$/u.test(value || '') || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
    throw new Error(label + '须为正整数。');
  }
  return Number(value);
}

function main() {
  const { values } = parseArgs({ options: {
    ...egoPageOptions,
    project: { type: 'string' }, 'project-page': { type: 'string' }, field: { type: 'string' },
    old: { type: 'string' }, value: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log(usage + '\n省略 --value 只打开编辑框。填写金额后保留未提交草稿。');
    return;
  }
  if (![values.account, values.project].every(id => typeof id === 'string' && /^\d+$/u.test(id))
      || !['budget', 'bid'].includes(values.field) || (values.page !== undefined && !/^p[1-9]\d*$/u.test(values.page))) {
    throw new Error(usage);
  }
  for (const value of [values.old, values.value]) {
    if (value !== undefined && !/^\d+(?:\.\d{1,2})?$/u.test(value)) throw new Error('金额以元计，最多两位小数。');
  }
  const request = {
    spaceId: positiveInteger(values['space-id'], '空间编号'), pageLabel: values.page,
    accountId: values.account, projectId: values.project, field: values.field,
    expectedOld: values.old, value: values.value,
    projectPage: values['project-page'] === undefined ? undefined : positiveInteger(values['project-page'], '项目页码'),
  };
  const source = egoModuleScript(import.meta.url, 'draftInControlledSpace', request) + 'console.log(JSON.stringify(result));';
  runEgoScript(source, {timeout:35_000, killSignal:'SIGKILL', maxBuffer:512*1024});
}

runEgoMain(import.meta, main);
