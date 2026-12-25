import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { publishReport } from './report-file.mjs';

const source = await readFile(new URL('../assets/report.html', import.meta.url), 'utf8');
const [reportTemplate, projectTemplate, materialsTemplate, materialTemplate] =
  source.split(/\n<!-- (?:project|materials|material) -->\n/u);
const money = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const count = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
const measures = [
  ['spend', '消耗（元）', money], ['impr', '展现数', count],
  ['clicks', '点击数', count], ['pay', '付费次数', count],
];
const adMeasures = [['budget', '预算（元）', money], ['bid', '出价（元）', money], ...measures];
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = value => String(value).replace(/[&<>"']/gu, ch => entities[ch]);
const text = value => escape(value == null || value === '' ? '未记录' : value);
const fill = (template, fields) => template.replace(/\{\{(\w+)\}\}/gu, (_, key) => fields[key]);
const headers = columns => columns.map(([, label]) => `<th scope="col">${label}</th>`).join('');

function switchStatus(switchOn) {
  if (switchOn === true) return '<span data-switch-state="on">投放中</span>';
  if (switchOn === false) return '<span data-switch-state="off">已关闭</span>';
  return '<span data-switch-state="unknown">未记录</span>';
}

function cells(row, columns) {
  return columns.map(([key, label, format]) => {
    const value = row[key];
    let display = '未记录';
    if (Number.isFinite(value)) {
      display = `<data value="${value}">${format.format(value)}</data>`;
    } else if ((key === 'bid' || key === 'budget') && typeof value === 'string') {
      display = text(value);
    }
    return `<td data-label="${label}">${display}</td>`;
  }).join('');
}

function materialRow(row, adSpend) {
  const name = String(row.name || '未记录');
  const letters = Array.from(name);
  const truncated = letters.length > 32;
  const summary = truncated ? escape(letters.slice(0, 32).join('')) + '…' : escape(name);
  const detail = [];
  if (row.id != null || truncated) detail.push(escape(name));
  if (row.id != null) detail.push('素材 ID ' + text(row.id));
  if (Number.isFinite(row.spend) && Number.isFinite(adSpend) && adSpend > 0) {
    const percent = row.spend / adSpend * 100;
    detail.push('占广告消耗 ' + (percent > 0 && percent < 0.01 ? '&lt; 0.01%' : percent.toFixed(2) + '%'));
  }
  const tooltip = truncated ? ` data-tooltip="${escape(name)}"` : '';
  const materialName = detail.length
    ? `<details><summary class="cursor-interaction"${tooltip}>${summary}</summary><p>${detail.join('<br>')}</p></details>`
    : summary;
  return fill(materialTemplate, {
    key: escape(row.id ?? (row.name === '直播间画面' ? 'live' : row.name ?? '')),
    materialName, switchStatus: switchStatus(row.switchOn), materialCells: cells(row, measures),
  });
}

function projectSection(project, formatFunnel, funnelColumns) {
  if (!Array.isArray(project.materials)) throw new TypeError('项目缺少完整的素材数组。');
  const materialCount = Number.isSafeInteger(project.materialCount) ? `共 ${project.materialCount} 项，` : '';
  const materials = [...project.materials].sort((a, b) => (b.spend ?? -1) - (a.spend ?? -1));
  const criteria = `${materialCount}入选 ${materials.length} 项 · 消耗 &gt; 100 元或付费次数 &gt; 0，按消耗降序排列。`;
  return fill(projectTemplate, {
    name: text(project.name), projectId: text(project.id), switchStatus: switchStatus(project.switchOn),
    adHeaders: headers(adMeasures), adCells: cells(project, adMeasures), criteria,
    funnel: formatFunnel ? '<p><strong>广告五维四率</strong>　' + escape(formatFunnel(project.funnel ?? {}, funnelColumns)) + '</p>' : '',
    materials: materials.length ? fill(materialsTemplate, {
      materialHeaders: headers(measures), rows: materials.map(row => materialRow(row, project.spend)).join('\n'),
    }) : '',
  });
}

function coverageSummary({ available, missing, added, derivable = [] }) {
  const lines = ['平台已显示 ' + (available.join('、') || '无')];
  if (added.length) lines.push('本轮补选 ' + added.join('、'));
  if (missing.length) lines.push('平台缺少 ' + missing.join('、'));
  if (derivable.length) lines.push('可按相邻人数推算 ' + derivable.join('、'));
  return '<div class="text-small text-muted"><strong>广告五维四率列</strong>　' + escape(lines.join('。')) + '。</div>';
}

function snapshotTime(report) {
  const day = text(report.day);
  const stamp = /^(\d{2}-\d{2}) (\d{2}:\d{2})更新$/u.exec(report.updated ?? '');
  if (stamp && String(report.day).endsWith(stamp[1])) return `<time datetime="${day}T${stamp[2]}">${day} ${stamp[2]} 数据快照</time>`;
  return `统计日期 ${day} · 页面更新时间 ${text(report.updated)}`;
}

/** 从已完成的 readRound 结果生成可直接显示的本地报告，返回前原子发布。 */
export async function writeReport(report, { directory, anchor, versionLabel } = {}) {
  if (typeof directory !== 'string' || !isAbsolute(directory)) throw new TypeError('directory 必须是宿主指定的绝对目录。');
  if (!Array.isArray(report?.projects)) throw new TypeError('需要包含 projects 数组的完整取数结果。');
  const token = randomUUID();
  const rootId = 'oe-report-' + token;
  const account = [anchor || report.accountId, versionLabel].filter(Boolean).map(escape).join(' · ');
  const funnel = report.funnelColumns ? await import('./funnel-columns.mjs') : null;
  const html = fill(reportTemplate, {
    rootId, account, timestamp: snapshotTime(report),
    funnelCoverage: funnel ? coverageSummary(report.funnelColumns) : '',
    projects: report.projects.length ? report.projects.map(project => projectSection(project, funnel?.formatFunnel, report.funnelColumns)).join('\n')
      : '<p>今天符合项目消耗 ≥ 0.1 元的广告为 0 条。</p>',
  });
  const path = join(directory, `ad-spend-${token}.html`);
  await publishReport(path, html, 0o700);
  return { path, rootId, byteLength: Buffer.byteLength(html) };
}
