import {parseArgs} from 'node:util';
import {AdminError} from '../src/orgbravo/admin-files.mjs';
import {prepareDevice} from '../src/orgbravo/device-admin.mjs';
import {hasFields} from '../src/orgbravo/server-config.mjs';
import {releaseVersion} from '../src/orgbravo/version.mjs';

const help = `企业乙 ${releaseVersion} 中心管理员离线设备授权
node scripts/orgbravo-device.mjs add --config 原配置 --device-file 只读设备文件 --out 新配置
node scripts/orgbravo-device.mjs revoke --config 原配置 --id 设备编号 --expected-file 旧记录 --out 新配置
node scripts/orgbravo-device.mjs control --config 原配置 --id 设备编号 --expected-file 旧记录 --accounts 户号1,户号2 --out 新配置
node scripts/orgbravo-device.mjs rotate --config 原配置 --id 设备编号 --expected-file 旧记录 --device-file 新签发记录 [--new-id 新编号] --out 新配置
node scripts/orgbravo-device.mjs renew --config 原配置 --id 管理员编号 --expected-file 旧记录 --expires 到期时间 --out 新配置
node scripts/orgbravo-device.mjs check handover-admin --config 原配置 --id 原管理员编号 --expected-file 旧记录 --device-file 新签发记录 --new-id 接任编号
管理员交接须先按上行预检，核对后去掉 check 并追加 --confirm 确认码 --out 新配置。接任设备须只读覆盖全部采集户。
旧记录须与中心该设备的完整记录一致。撤销全部调控权限时，用 --clear 替换 --accounts 及户号列表。
普通设备换机使用新签发的只读 device.json，默认沿用编号，授权户范围仅可保持或缩小。已有投手策略的编号换证后须重新授权。
仅有效的只读管理员可保留原令牌手动续期。到期时间须晚于原期限，格式如 2030-12-31T23:59:59+08:00，支持 Z 和 1 至 3 位小数秒。
已过期设备可撤销。仅校验时在操作名前加 check 并省略 --out。所有路径使用私有目录中的绝对路径。
输入文件权限为 0400 或 0600，输出目录权限为 0700。工具仅生成候选配置。正常运行的中心保持原有授权。`;

const invalid = () => new AdminError('命令参数无效，请使用 --help 查看用法。');
const actions = {add: '新增只读设备', revoke: '撤销设备授权', control: '调整调控权限',
  rotate: '换发只读设备授权', renew: '延长管理员设备有效期', 'handover-admin': '交接管理员权限'};

function parseCommand(args) {
  const preview = args[0] === 'check';
  const [action, ...flags] = preview ? args.slice(1) : args;
  if (!Object.hasOwn(actions, action)) throw invalid();
  const text = {type: 'string'};
  const options = {config: text, out: text, 'device-file': text, 'expected-file': text, id: text,
    accounts: text, clear: {type: 'boolean'}, 'new-id': text, expires: text, confirm: text};
  let parsed;
  try {
    parsed = parseArgs({args: flags, options, tokens: true});
  } catch {
    throw invalid();
  }
  const {values, tokens} = parsed;
  const required = ['config'];
  if (!preview) required.push('out');
  if (action !== 'add') required.push('id', 'expected-file');
  if (['add', 'rotate', 'handover-admin'].includes(action)) required.push('device-file');
  if (action === 'control') required.push(values.clear ? 'clear' : 'accounts');
  if (action === 'renew') required.push('expires');
  if (action === 'handover-admin' || action === 'rotate' && Object.hasOwn(values, 'new-id')) required.push('new-id');
  if (action === 'handover-admin' && !preview) required.push('confirm');
  if (tokens.length !== required.length || !hasFields(values, required, []) || required.some(key => !values[key])) {
    throw invalid();
  }
  const request = {
    action, recordPath: values['expected-file'] ?? values['device-file'], id: values.id ?? null,
    accounts: values.accounts?.split(',') ?? null, clear: values.clear === true,
    devicePath: values['device-file'] ?? null, newId: values['new-id'] ?? null,
    expires: values.expires ?? null, confirm: values.confirm ?? null,
  };
  return {configPath: values.config, output: values.out ?? null, request};
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(help);
    return;
  }
  const options = parseCommand(args);
  const {total, challenge} = await prepareDevice({...options, now: Date.now});
  const result = options.output === null ? '校验通过' : '已生成候选配置';
  const confirmation = challenge ? ' 核对后追加 --confirm ' + challenge : '';
  console.log(`${actions[options.request.action]}，${result}，变更后共 ${total} 台设备。${confirmation}`);
}

if (import.meta.main) {
  process.umask(0o077);
  await main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof AdminError ? error.message : '设备授权处理失败，请检查文件、目录及权限。');
    process.exitCode = 1;
  });
}
