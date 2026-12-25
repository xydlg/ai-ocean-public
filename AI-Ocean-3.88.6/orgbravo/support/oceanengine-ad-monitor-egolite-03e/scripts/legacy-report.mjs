import { selectedLegacyMaterial } from './legacy-scope.mjs';

const counts = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
const money = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const measures = ['spend', 'shows', 'clicks', 'paid'];
const headings = ['消耗（元）', '展现数', '点击数', '付费次数'];

function label(value) {
  return String(value ?? '未记录').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replace(/[\\`*_\[\]|]/gu, '\\$&').replace(/\r?\n/gu, ' / ');
}

function table(head, rows) {
  return [head, head.map(() => '---'), ...rows].map(row => '| ' + row.map(label).join(' | ') + ' |').join('\n');
}

function values(row) {
  return measures.map(key => row[key] == null ? '未记录' : (key === 'spend' ? money : counts).format(row[key]));
}

function switchValue(value) {
  if (value == null) return '未记录';
  return value ? '开' : '关';
}

function checkTotals(rows, summary, source) {
  for (const key of measures) {
    const scale = key === 'spend' ? 100 : 1;
    const scaled = value => {
      if (!Number.isFinite(value) || value < 0 || (scale === 1 && !Number.isSafeInteger(value))) {
        throw new Error(source + ' 缺少有效指标 ' + key);
      }
      return Math.round(value * scale);
    };
    const sum = rows.reduce((total, row) => total + scaled(row[key]), 0);
    if (!Number.isSafeInteger(sum) || sum !== scaled(summary?.[key])) throw new Error(source + ' 汇总不符 ' + key);
  }
}

export function renderLegacyReport(report, { accountName, timeZone, formatFunnel }) {
  const units = report.units;
  if (units.length !== report.totalCount || new Set(units.map(unit => unit.id)).size !== units.length) {
    throw new Error('单元条数或 ID 不一致');
  }
  checkTotals(units, report.summary, '单元列表');
  const local = new Intl.DateTimeFormat('zh-CN', { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const stamp = value => local.format(new Date(value));
  const timing = report.timing;
  const lines = [
    '# ' + label(accountName || report.accountId) + ' · 旧版单元与素材明细',
    label(report.date) + '（' + label(timeZone) + '） · 户号 ' + label(report.accountId) + ' · 平台 ' + label(report.updated) + '。',
    '账户栏日消耗（元）' + (report.accountSpend == null ? '未记录' : money.format(report.accountSpend)) +
      '。下表汇总当日消耗 ≥ 0.1 元的 ' + units.length + ' 个通投单元。',
    table(headings, [values(report.summary)]),
    '列表读取于 ' + stamp(report.listReadAt) + '。采集共 ' + (timing.totalMs / 1000).toFixed(3) +
      ' 秒，其中列表 ' + (timing.firstPageMs / 1000).toFixed(3) + ' 秒，素材 ' + (timing.materialsMs / 1000).toFixed(3) + ' 秒。',
  ];
  if (report.funnelColumns) {
    const { available, missing, added, derivable = [] } = report.funnelColumns;
    lines.push('五维四率的平台列可读 ' + (available.join('、') || '0 项') + '。本轮补选 ' +
      (added.join('、') || '0 项') + '。平台缺列 ' + (missing.join('、') || '0 项') + '。' +
      (derivable.length ? '可由人数计算 ' + derivable.join('、') + '。' : ''));
  }
  let fullCount = 0, selectedCount = 0;
  for (const unit of units) {
    const material = unit.material;
    lines.push('## ' + label(unit.name), '单元 ID ' + label(unit.id) + ' · 项目 ID ' + label(unit.projectId) +
      ' · 素材读取于 ' + stamp(material.readAt) + '。',
      table(['单元状态', '单元开关', '项目预算（元）', '单元预算（元）', '项目出价（元）', '单元出价（元）', ...headings],
        [[unit.status, switchValue(unit.enabled), unit.projectBudget, unit.unitBudget, unit.projectBid, unit.unitBid, ...values(unit)]]));
    if (report.funnelColumns) lines.push(formatFunnel(unit.funnel,report.funnelColumns));
    if (material.kind === 'live' || material.kind === 'empty') {
      lines.push(material.kind === 'live' ? '平台仅展示直播间画面，素材级指标未记录。' : '平台素材表显示 0 条记录。');
      continue;
    }
    const rows = material.allRows;
    if (material.kind !== 'table' || !Array.isArray(rows) || rows.length !== material.totalCount) {
      throw new Error('单元 ' + unit.id + ' 缺少完整素材明细');
    }
    checkTotals(rows, material.summary, '单元 ' + unit.id + ' 素材');
    const identity = row => row.id ?? row.name;
    if (new Set(rows.map(identity)).size !== rows.length) throw new Error('单元 ' + unit.id + ' 素材 ID 重复');
    const selected = new Map(rows.filter(selectedLegacyMaterial).map(row => [identity(row), row]));
    if (selected.size !== material.rows.length || new Set(material.rows.map(identity)).size !== selected.size ||
        material.rows.some(row => measures.some(key => selected.get(identity(row))?.[key] !== row[key]))) {
      throw new Error('单元 ' + unit.id + ' 入选素材明细不符');
    }
    fullCount += rows.length;
    selectedCount += selected.size;
    const ordered = [...rows].sort((a, b) => b.spend - a.spend);
    lines.push(table(['素材名称', '素材 ID', '素材开关', '素材状态', ...headings, '符合展示条件'],
      ordered.map(row => [row.name, row.id, switchValue(row.enabled), row.status, ...values(row),
        selectedLegacyMaterial(row) ? '是' : '否'])));
  }
  lines.splice(5, 0, '共 ' + fullCount + ' 条素材明细，其中 ' + selectedCount + ' 条符合消耗超过 100 元或有付费的展示条件。');
  return lines.join('\n\n') + '\n';
}
