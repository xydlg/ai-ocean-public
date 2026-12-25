import {setTimeout as delay} from 'node:timers/promises';
import {centerState} from '../../../src/orgbravo/client-center.mjs';
import {centerConnection, readClientConfig} from '../../../src/orgbravo/client-config.mjs';
import {createCenterClock} from '../../../src/orgbravo/center-time.mjs';

const usage = '用法为 node directory-refresh.mjs --config 客户端私有配置文件。仅对有控制权限的设备执行 HTTPS 只读核验。';
const ids = rows => JSON.stringify(rows.toSorted());

async function verify(path) {
  const config = readClientConfig(path);
  const client = centerConnection(config.centerUrl, config.token);
  if (client?.url.protocol !== 'https:') throw new Error();
  const clock = createCenterClock({localNow: Date.now, monotonicNow: () => performance.now()});
  client.clock = clock;
  const signal = AbortSignal.timeout(90_000);
  async function read(mode) {
    const state = await centerState(client, signal, 'summary', undefined, mode);
    if (state.demo || !state.health.directoryReady || state.health.collectorError ||
        !Number.isSafeInteger(state.health.directoryAt)) throw new Error();
    return {at: state.health.directoryAt, accounts: ids(state.accounts.map(row => row.accountId)),
      controls: ids(state.controlAccountIds), count: state.controlAccountIds.length};
  }

  const start = await read('desktop');
  if (!start.count) throw new Error();
  await delay(Math.max(0, start.at + 59_500 - clock.now()), undefined, {signal});
  for (let attempt = 0; attempt < 16; attempt++) {
    const snapshot = await read('query');
    if (snapshot.accounts !== start.accounts || snapshot.at !== start.at) break;
    if (!snapshot.count) {
      const began = performance.now();
      const after = await read('desktop');
      if (after.at <= start.at || after.accounts !== start.accounts || after.controls !== start.controls) throw new Error();
      return {ok: true, controls: after.count, waitedMs: Math.round(performance.now() - began)};
    }
    if (snapshot.controls !== start.controls) throw new Error();
    await delay(250, undefined, {signal});
  }
  throw new Error();
}

const [flag, config, extra] = process.argv.slice(2);
if (flag === '--help') console.log(usage);
else if (flag !== '--config' || !config || extra !== undefined) {
  console.error(usage);
  process.exitCode = 2;
} else {
  try { console.log(JSON.stringify(await verify(config))); }
  catch {
    console.error('未证实桌面读取拿到新目录且授权范围一致。请核对设备权限、复核时机与中心连接。');
    process.exitCode = 1;
  }
}
