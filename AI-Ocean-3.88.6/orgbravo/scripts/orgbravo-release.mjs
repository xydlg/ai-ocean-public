import {createHash, randomBytes} from 'node:crypto';
import {parseArgs} from 'node:util';
import {desktopFiles, readReleaseVersion, readSources, writeRelease} from './orgbravo-release-files.mjs';

const centerPath = '/orgbravo/v2/';
const options = {
  device: {type: 'string'}, accounts: {type: 'string'}, expires: {type: 'string'},
  center: {type: 'string'}, out: {type: 'string'}, help: {type: 'boolean'},
};
const help = releaseVersion => `企业乙 ${releaseVersion} 离线分发（兼容 2.0）

用法
  node scripts/orgbravo-release.mjs --device 设备编号 --accounts 户号1,户号2 \\
    --expires 2030-12-31T23:59:59+08:00 --center https://center.example.invalid/orgbravo/v2/ --out 新目录
  node scripts/orgbravo-release.mjs --help

--device   设备编号以字母或数字开头，最多 128 位，可含点、下划线和连字符。
--accounts 逗号分隔的完整十进制企业乙广告户 ID，最多 1024 个，每个 1 至 32 位，首位非零且不可重复。
--expires  将来的 ISO 8601 日期时间，精确到秒，可附毫秒，须带 Z 或 ±HH:MM 时区。
--center   使用上方完整的生产中心地址。本机测试可用 HTTPS 回环地址，路径固定为 /orgbravo/v2/。
--out      新建的私有输出目录，父目录须已存在。支持绝对路径和相对路径。

输出目录权限为 700。client/ 是通用分发目录，client.json 是客户端配置，
device.json 将设备权限限定为只读。两个 JSON 文件权限为 600，请分别交给对应的接收方。

在 macOS 使用 Node.js 24 启动客户端
  node "<输出目录>/client/scripts/orgbravo-release-launch.mjs" --config "<输出目录>/client.json"
`;

function parseOptions(args) {
  let parsed;
  try {
    parsed = parseArgs({args, options, tokens: true});
  } catch {
    throw new Error('参数格式无效，请使用 --help 查看用法。');
  }
  const {values, tokens} = parsed;
  if (values.help && tokens.length === 1) return null;
  const required = ['device', 'accounts', 'expires', 'center', 'out'];
  if (tokens.length !== required.length || required.some(key => !values[key])) {
    throw new Error('五项参数均须指定一次，请使用 --help 查看用法。');
  }
  if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(values.out) || values.out.trim() === '') {
    throw new Error('--out 须指定有效的新目录路径。');
  }
  return values;
}

function parseExpiry(value, now) {
  const dateError = () => new Error('--expires 须为带时区的有效 ISO 8601 日期时间。');
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/u.exec(value);
  if (!match) throw dateError();
  const [, seconds, fraction = '0'] = match;
  const calendar = `${seconds}.${fraction.padEnd(3, '0')}Z`;
  const date = new Date(calendar);
  const expiresAt = Date.parse(value);
  if (!Number.isFinite(expiresAt) || !Number.isFinite(date.getTime()) || date.toISOString() !== calendar) throw dateError();
  if (expiresAt <= now) throw new Error('--expires 须晚于当前时间。');
  return expiresAt;
}

function parseCenterUrl(value, productionCenter) {
  if (value === productionCenter) return value;
  const url = URL.parse(value);
  if (url?.protocol !== 'https:' || url.port === '0' || value !== url.origin + centerPath ||
      !(url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/u.test(url.hostname))) {
    throw new Error('--center 仅允许指定的生产中心或本机 HTTPS 回环测试地址，请使用 --help 查看用法。');
  }
  return value;
}

async function main(args) {
  const values = parseOptions(args);
  if (!values) {
    process.stdout.write(help(await readReleaseVersion()));
    return;
  }

  const expiresAt = parseExpiry(values.expires, Date.now());
  const sources = await readSources([]);
  const {productionCenter} = await import('../src/orgbravo/client-config.mjs');
  const centerUrl = parseCenterUrl(values.center, productionCenter);
  const {isAccountList, normalizeDevices} = await import('../src/orgbravo/server-config.mjs').catch(() => {
    throw new Error('设备配置校验模块无法加载。');
  });
  const accountIds = values.accounts.split(',');
  if (!isAccountList(accountIds)) throw new Error('--accounts 须提供逗号分隔且互不重复的完整广告户 ID。');
  const token = randomBytes(32).toString('base64url');
  const id = values.device;
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const device = {id, tokenHash, expiresAt, accountIds};
  normalizeDevices([device], true);

  const files = (await desktopFiles(sources)).map(([path, bytes]) => ['client/' + path, bytes]);
  files.push(['client.json', JSON.stringify({centerUrl, token}, null, 2) + '\n']);
  files.push(['device.json', JSON.stringify(device, null, 2) + '\n']);
  process.umask(0o077);
  await writeRelease(values.out, files);
  console.log('已生成通用客户端 client/、客户端配置 client.json 和中心只读授权记录 device.json。');
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
