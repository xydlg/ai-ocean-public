// Browser-only fixtures. Amounts use fen, offsets use seconds, and "at" is epoch milliseconds.
export const DEMO_PLAN = Object.freeze({
  id: 'demo',
  anchor: '主播甲',
  douyinId: 'demo_host_01',
  startsAt: '2026-12-01T20:00:00+08:00',
  endsAt: '2026-12-01T21:00:00+08:00',
});

const durationSec = 240;
const sampleSec = 15;
// Each entry is this interval's spend in fen and newly attributed orders.
const intervals = [
  [1780, 1], [2140, 2], [1950, 0], [2880, 2],
  [2670, 1], [3100, 3], [3290, 2], [2780, 1],
  [3510, 3], [3380, 2], [2860, 0], [3300, 3],
  [3620, 2], [3240, 3], [3110, 1], [2880, 2],
];

const script = [
  [0, '今天我们一起冲一杯手冲咖啡。刚进来的朋友，可以先看看我手上这包豆子。'],
  [16, '这是中浅烘的拼配，打开先闻一下，有一点坚果和可可的香气。'],
  [34, '我称了十五克豆子。家里有手磨的朋友，磨到像粗砂糖这样就可以。'],
  [51, '滤纸折好放进滤杯，先用热水润一圈，再把分享壶里的水倒掉。'],
  [69, '有人问用多少水，我今天准备用两百四十克，大家先记住这个比例。'],
  [88, '现在倒入咖啡粉，把粉面轻轻拍平。我们先从中间注一点水。'],
  [106, '先加三十克水，等半分钟。你们看，粉层上面的小气泡开始冒出来了。'],
  [124, '刚进来的朋友，我们正在做第一段注水。看我壶嘴的位置，离粉面近一点。'],
  [142, '水流像这样细细地绕圈，从中心向外，别直接冲到滤纸上。'],
  [158, '我们先停一下，等水位降下来，再慢慢补到两百四十克。'],
  [177, '喜欢清爽一点的，可以把研磨再调粗一点。手冲好玩的地方就是可以慢慢试。'],
  [196, '好，滤杯拿走。我们轻轻摇一下分享壶，让前后段的风味混在一起。'],
  [215, '我先尝一口，入口是可可的味道，放凉一点以后，甜感会更清楚。'],
  [233, '这次用的豆子和滤杯都在一号链接，想看下一壶怎么冲，也可以继续一起看。'],
];

const operations = [
  [8,   'human', '开启广告',     '手冲入门 · 直播引流', '已暂停', '投放中'],
  [31,  'ai',    '调整项目出价', '咖啡豆 · 兴趣人群',   '¥18.00', '¥19.00'],
  [57,  'human', '启用广告素材', '素材 · 开袋闻香',     '已暂停', '投放中'],
  [81,  'ai',    '调整日预算',   '手冲入门 · 直播引流', '¥800',   '¥960'],
  [112, 'human', '调整项目出价', '手冲套装 · 成交',     '¥22.00', '¥21.00'],
  [137, 'ai',    '调整定向溢价', '咖啡豆 · 兴趣人群',   '+10%',   '+15%'],
  [162, 'ai',    '暂停广告素材', '素材 · 开袋闻香',     '投放中', '已暂停'],
  [183, 'human', '启用广告素材', '素材 · 手冲特写',     '已暂停', '投放中'],
  [207, 'ai',    '调整项目出价', '咖啡豆 · 兴趣人群',   '¥19.00', '¥18.50'],
  [229, 'human', '调整日预算',   '手冲入门 · 直播引流', '¥960',   '¥1,000'],
];

export function createWallDemo(plan = DEMO_PLAN) {
  const startMs = Date.parse(plan.startsAt);
  const endMs = Date.parse(plan.endsAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw new RangeError('演示场次需要有效的起止时间');
  }
  const durationMs = Math.min(endMs - startMs, durationSec * 1000);
  const duration = durationMs / 1000;
  function stamp(position) {
    const elapsedMs = Math.round(durationMs * position / durationSec);
    return {offset: elapsedMs / 1000, at: startMs + elapsedMs};
  }

  // The same plan always gets the same sample values, including after reloading or seeking.
  let seed = 0;
  for (const char of String(plan.id)) seed = (Math.imul(seed, 31) + char.charCodeAt(0)) >>> 0;
  const samples = [{
    ...stamp(0), spendFen: 0, orders: 0, newOrders: 0, spendDeltaFen: 0,
    costPerOrderFen: null, spendRateFenPerMinute: null,
  }];
  let expectedOrders = 0;
  intervals.forEach(([nominalSpend, nominalOrders], index) => {
    const point = stamp((index + 1) * sampleSec);
    const prev = samples.at(-1);
    const elapsed = (point.at - prev.at) / 1000;
    if (!elapsed) return;
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const spendDeltaFen = Math.round((nominalSpend + seed % 243) * elapsed / sampleSec);
    const spendFen = prev.spendFen + spendDeltaFen;
    expectedOrders += nominalOrders * elapsed / sampleSec;
    const orders = Math.round(expectedOrders);
    samples.push({
      ...point, spendFen, orders, newOrders: orders - prev.orders, spendDeltaFen,
      costPerOrderFen: orders ? Math.round(spendFen / orders) : null,
      spendRateFenPerMinute: spendDeltaFen * 60 / elapsed,
    });
  });
  const transcript = script.map(([pos, text]) => ({...stamp(pos), text}));
  const actions = operations.map(([pos, source, title, target, before, after]) => ({
    ...stamp(pos), source, title, target, before, after, actor: source === 'ai' ? 'AI 投手' : '投手小周',
  }));
  return {planId: plan.id, startMs, duration, initialOffset: stamp(150).offset, samples, transcript, actions};
}

export function wallFrame(demo, playhead = demo.initialOffset) {
  const offset = Math.max(0, Math.min(demo.duration, Number.isNaN(playhead) ? 0 : playhead));
  const throughPlayhead = row => row.offset <= offset;
  const samples = demo.samples.filter(throughPlayhead);
  return {
    offset, at: demo.startMs + Math.round(offset * 1000), sample: samples.at(-1),
    samples, transcript: demo.transcript.filter(throughPlayhead), actions: demo.actions.filter(throughPlayhead),
  };
}
