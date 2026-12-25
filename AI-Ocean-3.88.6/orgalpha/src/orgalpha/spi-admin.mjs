import {randomInt} from 'node:crypto';
import {AdminError as SpiAdminError, publish, readConfig, readPrivate, writeCandidate} from './admin-files.mjs';
import {hasFields, normalizeSpiTasks} from './server-config.mjs';
import {spiPath, spiServices, orgalphaAppId} from './spi-protocol.mjs';

const taskLimit = 64 * 1024;
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const fields = ['appId', 'callbackPath', 'service', 'secret', 'id', 'accountIds'];

export {SpiAdminError};

export async function generateCallback(service, output) {
  if (!spiServices.includes(service)) throw new SpiAdminError('订阅服务类型无效。');
  const secret = Array.from({length: 32}, () => alphabet[randomInt(alphabet.length)]).join('');
  const task = {appId: orgalphaAppId, callbackPath: spiPath, service, secret, id: null, accountIds: []};
  await publish(output, JSON.stringify(task, null, 2) + '\n', new Map(), false, null);
}

async function readTask(path, inputs) {
  const value = await readPrivate(path, taskLimit, inputs);
  if (!hasFields(value, fields, []) || value.appId !== orgalphaAppId || value.callbackPath !== spiPath) {
    throw new SpiAdminError('任务资料字段、企业甲应用 ID 或回调路径无效。');
  }
  const {service, secret, id, accountIds} = value;
  return {id, service, secret, accountIds};
}

function validateTasks(tasks, collectionAccountIds) {
  try {
    normalizeSpiTasks(tasks);
  } catch {
    throw new SpiAdminError('请核对订阅服务、任务和广告户完整 ID、任务数量及密钥是否重复。');
  }
  const collection = new Set(collectionAccountIds);
  const subscriptions = new Set();
  for (const {service, secret, accountIds} of tasks) {
    if (!/^[a-zA-Z0-9]{6,32}$/u.test(secret)) throw new SpiAdminError('验证密钥须为 6 至 32 位英文字母或数字。');
    for (const id of accountIds) {
      if (!collection.has(id)) throw new SpiAdminError('订阅广告户须在中心的 collectionAccountIds 范围内。');
      const key = service + '/' + id;
      if (subscriptions.has(key)) throw new SpiAdminError('同一广告户的同一服务只能订阅一次。');
      subscriptions.add(key);
    }
  }
}

export async function prepareSubscriptions(configPath, taskPaths, output) {
  const inputs = new Map();
  const config = await readConfig(configPath, inputs);
  const existing = config.spiTasks ?? [];
  if (taskPaths.length + existing.length > 512 || (output !== null && !taskPaths.length)) {
    throw new SpiAdminError('追加时须提供任务资料，订阅总数上限为 512。');
  }
  const spiTasks = [...existing];
  for (const path of taskPaths) spiTasks.push(await readTask(path, inputs));
  validateTasks(spiTasks, config.collectionAccountIds);
  await writeCandidate({...config, spiTasks}, output, inputs, null);
  return {added: taskPaths.length, total: spiTasks.length};
}
