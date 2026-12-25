import { randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { publishReport } from '../../oceanengine-ad-monitor-egolite/scripts/report-file.mjs';
import { readLegacyRound } from './read-legacy.mjs';
import { renderLegacyReport } from './legacy-report.mjs';

export async function collectAndReport(page, { accountId, accountName, timeZone, outputDir, includeFunnel = false }) {
  if (typeof outputDir !== 'string' || !isAbsolute(outputDir)) throw new Error('报告目录需要绝对路径。');
  const collectStartAt = new Date().toISOString();
  const report = await readLegacyRound(page, { accountId, timeZone, includeAllMaterials: true, includeFunnel });
  const collectedAt = new Date().toISOString();
  const started = performance.now();
  const { formatFunnel } = includeFunnel ? await import('../../oceanengine-ad-monitor-egolite/scripts/funnel-columns.mjs') : {};
  const markdown = renderLegacyReport(report, { accountName, timeZone, formatFunnel });
  const slug = accountName.replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 40) || accountId;
  const reportPath = join(outputDir, slug + '-旧版单元和素材-' + report.date + '-' + randomUUID() + '.md');
  await publishReport(reportPath, markdown);
  const reportReadyAt = new Date().toISOString();
  const reportMs = Math.round(performance.now() - started);
  return {
    reportPath, collectStartAt, collectedAt, reportReadyAt, reportMs, timing: report.timing,
    accountId, accountName, updated: report.updated, accountSpend: report.accountSpend,
    summary: report.summary, unitCount: report.totalCount,
    ...(includeFunnel ? { funnelColumns: report.funnelColumns } : {}),
    materialCount: report.units.reduce((n,u) => n + (u.material.totalCount ?? 0), 0),
    selectedCount: report.units.reduce((n,u) => n + u.material.rows.length, 0),
    liveCount: report.units.filter(u => u.material.kind === 'live').length,
  };
}
