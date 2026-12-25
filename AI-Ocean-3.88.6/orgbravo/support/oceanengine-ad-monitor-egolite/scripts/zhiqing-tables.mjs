const metrics = { spend: '消耗(元)', impr: '展示数', clicks: '点击数', pay: '付费次数' };
export const tableFields = {
  projects: { name: '项目名称', settings: '投放设置', status: '项目状态', ...metrics },
  materials: { name: '素材名称和ID', ...metrics },
};
const decimal = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/u;
const projectId = /(?:^|\s)ID\s*[:：]\s*(\d+)(?=\s|$)/iu;
const materialId = /素材\s*ID\s*[:：]\s*(\d+)(?=\s|$)/iu;
const statusDecorations = new Set(['保', 'AI过审', '查看建议']);
const compact = value => value.normalize('NFKC').replace(/\s+/gu, '');

function numberIn(cell, field, identity) {
  const text = cell.join(' ').normalize('NFKC').trim().replace(/\s*([.,])\s*/gu, '$1');
  const raw = field === 'spend' ? text.replace(/\s*元$/u, '') : text;
  const value = Number(raw.replaceAll(',', ''));
  if (!decimal.test(raw) || !Number.isFinite(value) || (field !== 'spend' && !Number.isSafeInteger(value))) {
    throw new Error('「' + identity + '」的「' + metrics[field] + '」还没有有效数值。');
  }
  return value;
}

function setting(cell, field) {
  const text = cell.join(' ').normalize('NFKC');
  const pattern = field === 'budget' ? /预算\s*:?\s*(.*?)(?=出价|$)/u : /出价\s*:?\s*(.*?)(?=预算|$)/u;
  const raw = pattern.exec(text)?.[1].trim();
  if (!raw) return null;
  const amount = raw.replace(/\s*元$/u, '').trim();
  const value = Number(amount.replaceAll(',', ''));
  return decimal.test(amount) && Number.isFinite(value) ? value : raw;
}

function statusOf(cell) {
  const labels = cell.map(line => line.split(/\s+/u).filter(token => !statusDecorations.has(token)).join(' ')).filter(Boolean);
  const states = labels.filter(line => /投放|暂停|审核|预算不足|余额不足|未开始|已结束/u.test(line));
  return (states.length ? states : labels).join(' ');
}

function identityIn(words, kind) {
  const pattern = kind === 'projects' ? projectId : materialId;
  for (let i = words.length - 1; i >= 0; i--) {
    const match = pattern.exec(words[i]);
    if (match && match[0] === words[i] && i > 0) return { id: match[1], name: words[0] };
  }
  const text = words.join(' ');
  const match = pattern.exec(text);
  if (match) {
    const prefix = text.slice(0, match.index).trim();
    if (prefix) return { id: match[1], name: prefix.startsWith(words[0]) ? words[0] : prefix };
  }
  if (kind === 'materials' && words[0] === '直播间画面') return { id: null, name: words[0] };
  throw new Error('当前明细的名称或完整 ID 尚未显示。');
}

// 表头和表体可能分别位于两个表格，业务列按实际表头从右侧对齐。
export function parseTable({ heads, records, summary }, kind, readFunnelRow, includePayments = true) {
  const titles = heads.map(compact);
  const positions = {};
  for (const [key, name] of Object.entries(tableFields[kind])) {
    if (!includePayments && key === 'pay') continue;
    const i = titles.indexOf(name);
    if (i < 0 || titles.lastIndexOf(name) !== i) {
      if (key === 'status') continue;
      throw new Error('表头「' + name + '」缺失或重复。');
    }
    positions[key] = i;
  }
  const cell = (cells, field) => cells[cells.length - heads.length + positions[field]] ?? [];
  const rows = records.map(record => {
    const cells = record.cells ?? record;
    const row = identityIn(cell(cells, 'name'), kind);
    row.switchOn = typeof record.switchOn === 'boolean' ? record.switchOn : null;
    for (const field of Object.keys(metrics).filter(key => key in positions)) row[field] = numberIn(cell(cells, field), field, row.id ?? row.name);
    if (kind === 'projects') {
      row.budget = setting(cell(cells, 'settings'), 'budget');
      row.bid = setting(cell(cells, 'settings'), 'bid');
      row.status = positions.status === undefined ? null : statusOf(cell(cells, 'status')) || null;
      if (readFunnelRow) row.funnel = readFunnelRow(heads, cells.slice(-heads.length));
    }
    return row;
  });
  let totals = null;
  if (kind === 'materials' && summary) {
    const label = compact(cell(summary, 'name').join(''));
    const match = /^共(\d+|\d{1,3}(?:,\d{3})+)项$/u.exec(label);
    if (match) {
      totals = {
        count: Number(match[1].replaceAll(',', '')),
        spend: numberIn(cell(summary, 'spend'), 'spend', '素材汇总'),
        ...(includePayments && {pay: numberIn(cell(summary, 'pay'), 'pay', '素材汇总')}),
      };
    }
  }
  return { rows, totals };
}
