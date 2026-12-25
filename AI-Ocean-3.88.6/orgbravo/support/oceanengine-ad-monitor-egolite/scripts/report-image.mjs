import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { publishReport } from './report-file.mjs';

const require = createRequire(import.meta.url);
const timeout = 15000;

// 独立截图只需补上内嵌查看器通常提供的排版；报表自己的样式仍由 HTML 片段提供。
const printHead = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>
:root {color-scheme:light; --font-size-base:14px; --foreground:CanvasText; --background:Canvas;
  --muted-foreground:color-mix(in srgb,CanvasText 65%,Canvas); --border:color-mix(in srgb,CanvasText 18%,Canvas);}
body {margin:0; background:Canvas; color:CanvasText; font:400 14px/1.5 system-ui,"PingFang SC",sans-serif;}
main {padding:16px;}
h1,h2,h3,p {margin:0;} h1,h2,h3,th {font-weight:500;}
.text-small {font-size:12px;} .text-muted {color:var(--muted-foreground);}
.tabular-nums,.text-end {font-variant-numeric:tabular-nums;} .text-end {text-align:right;}
.table {width:100%; border-collapse:collapse;} .table th,.table td {text-align:start; padding:7px 5px; vertical-align:top;}
.table th:first-child,.table td:first-child {padding-inline-start:0;}
.table th:last-child,.table td:last-child {padding-inline-end:0;}
.table thead th,.table tbody tr + tr > * {border-color:var(--border); border-style:solid; border-width:0;}
.table thead th {border-bottom-width:1px;} .table tbody tr + tr > * {border-top-width:1px;}
.sr-only {position:absolute; width:1px; height:1px; padding:0; overflow:hidden; clip-path:inset(50%);}
</style></head><body><main id="report-image-sheet">`;

// 某些 Chromium 会给很长的整页截图填上正确的高度，却漏画末尾。
// 按可见视口截图，对齐到同一张图片，因此每一段都经过屏幕绘制。
async function captureLongPage(page, bounds, playwrightPath) {
  const packages = playwrightPath === 'playwright' ? require : createRequire(require.resolve(playwrightPath));
  let PNG;
  try {
    ({ PNG } = packages('pngjs'));
  } catch {
    try { ({ PNG } = packages('playwright-core/lib/utilsBundle')); } catch { /* 兼容仅独立安装 Playwright 的环境。 */ }
  }
  if (!PNG?.sync) throw new Error('当前渲染环境缺少长图拼接组件，可查看完整 HTML 报表。');
  const width = Math.round(bounds.width), height = Math.ceil(bounds.height);
  if (width * height * 4 > 192 * 1024 * 1024) throw new Error('报表超出单张 PNG 的内存预算，可查看完整 HTML 报表。');
  const result = new PNG({ width, height });
  const tileHeight = 1536;
  for (let top = 0; top < height; top += tileHeight) {
    const rows = Math.min(tileHeight, height - top);
    if (page.viewportSize().height !== rows) await page.setViewportSize({ width, height: rows });
    const offset = await page.evaluate(y => { window.scrollTo(0, y); return window.scrollY; }, top);
    if (Math.abs(offset - top) > 1) throw new Error('报表长图的分页位置发生变化。');
    const tile = PNG.sync.read(await page.screenshot({ type: 'png', scale: 'css', timeout }));
    if (tile.width !== width || tile.height !== rows) throw new Error('报表长图的分页尺寸发生变化。');
    tile.data.copy(result.data, top * width * 4);
  }
  return PNG.sync.write(result, { colorType: 2, deflateLevel: 3 });
}

async function capture(browser, fragment, playwrightPath) {
  // newPage 在独立的临时上下文中打开，关闭此页即释放上下文。
  const page = await browser.newPage({
    viewport: { width: 780, height: 600 }, deviceScaleFactor: 2, colorScheme: 'light',
    offline: true, javaScriptEnabled: false, serviceWorkers: 'block',
  });
  try {
    await page.setContent(printHead + fragment + '</main></body></html>', { waitUntil: 'domcontentloaded', timeout });
    const sheet = page.locator('#report-image-sheet');
    const report = sheet.locator(':scope > section[id]');
    if (await report.count() !== 1 || !await report.isVisible()) throw new Error('缺少可见的报表根节点。');
    const bounds = await sheet.boundingBox({ timeout });
    // 长报表用原始 CSS 像素截全长，避免两倍像素画布占用四倍内存。
    if (bounds.height > 8192) return await captureLongPage(page, bounds, playwrightPath);
    const png = await sheet.screenshot({ type: 'png', scale: 'device', animations: 'disabled', timeout });
    if (Math.abs(png.readUInt32BE(20) - bounds.height * 2) > 2) {
      throw new Error('PNG 高度与报表内容不符。');
    }
    return png;
  } finally {
    await page.close();
  }
}

/** browser 可传入本轮监控自有的无头浏览器。自行启动时采用本地 Playwright 和 Chrome。 */
export async function writeReportImage(htmlPath, pngPath, { browser, playwrightPath = 'playwright' } = {}) {
  const destination = resolve(pngPath);
  if (extname(destination).toLowerCase() !== '.png' || destination === resolve(htmlPath)) {
    throw new TypeError('需要独立的 .png 输出路径。');
  }
  const fragment = await readFile(htmlPath, 'utf8');
  const renderer = browser ?? await require(playwrightPath).chromium.launch({
    channel: 'chrome', headless: true, timeout, args: ['--disable-background-networking'],
  });
  let png;
  try {
    png = await capture(renderer, fragment, playwrightPath);
  } finally {
    if (!browser) await renderer.close();
  }

  await publishReport(destination, png);
  return { path: destination };
}

if (import.meta.main ?? (typeof process !== 'undefined' && process.argv?.[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)) {
  const [htmlPath, pngPath, playwrightPath] = process.argv.slice(2);
  try {
    if (!htmlPath || !pngPath || process.argv.length > 5) {
      throw new Error('用法：node report-image.mjs <HTML> <PNG> [Playwright 包路径]');
    }
    console.log(JSON.stringify(await writeReportImage(htmlPath, pngPath, { playwrightPath })));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
