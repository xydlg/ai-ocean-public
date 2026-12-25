import {createHash} from 'node:crypto';
import {closeSync, constants, fstatSync, openSync, readSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {companies} from '../dashboard/company-accounts.mjs';

export const loopback = '127.0.0.1';
export const maxBindings = 1024;
export const maxRequestBytes = 128 * 1024;
export const maxFrameBytes = 4 * 1024 * 1024;
export const maxReplayBytes = 6 * 1024 * 1024;
export const maxReplayFrames = 24;
const frameSizeIssuePrefix = '本轮 API 快照超过';
const frameSizeIssueSuffix = '，未入库，等待重试';
const accountIdPattern = /^\d{1,64}$/u;
const keyPattern = /^[0-9a-f]{64}\n?$/u;
const beijingDay = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});

export const accountKey = ({company, accountId}) => `${company}/${accountId}`;
export const counter = value => Number.isSafeInteger(value) && value >= 0;
export const identifier = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value);
export const failure = (status, message) => Object.assign(new Error(message), {status});

export function frameSizeIssue(limit) {
  const description = limit === maxFrameBytes ? `单份快照上限 ${maxFrameBytes / (1024 * 1024)} MiB` : `采集库存储上限 ${limit} 字节`;
  return frameSizeIssuePrefix + description + frameSizeIssueSuffix;
}

export function isFrameSizeIssue(message) {
  return typeof message === 'string' && message.startsWith(frameSizeIssuePrefix) && message.endsWith(frameSizeIssueSuffix);
}

export function bindingAccounts(accounts) {
  if (!Array.isArray(accounts) || accounts.length > maxBindings) throw failure(400, `绑定列表至多支持 ${maxBindings} 户`);
  const ids = new Set();
  return accounts.map(account => {
    const {company, accountId} = account ?? {};
    if (!companies.includes(company) || typeof accountId !== 'string' || !accountIdPattern.test(accountId) || ids.has(accountId)) {
      throw failure(400, '绑定须使用唯一的完整字符串广告户号及有效企业');
    }
    ids.add(accountId);
    return {company, accountId};
  }).sort((a, b) => accountKey(a).localeCompare(accountKey(b)));
}

export function checkApiFrame(frame, account) {
  if (frame?.source !== 'oceanengine-api' || frame.company !== account.company || frame.accountId !== account.accountId ||
      !counter(frame.sampledAt) || !counter(frame.completedAt) || frame.sampledAt > frame.completedAt ||
      frame.completedAt > 8_640_000_000_000_000 || frame.statDate !== beijingDay.format(frame.sampledAt) ||
      !frame.editionReports || typeof frame.editionReports !== 'object' || Array.isArray(frame.editionReports)) {
    throw new Error('API 帧的账户、日期或采样时间与采集范围不符');
  }
  return frame;
}

export function loopbackPort(host) {
  const match = /^127\.0\.0\.1:([1-9]\d{0,4})$/u.exec(host ?? '');
  const port = Number(match?.[1]);
  return port <= 65_535 ? port : null;
}

export function collectorPort(endpoint) {
  const match = /^http:\/\/([^/]+)\/?$/u.exec(endpoint ?? '');
  const port = loopbackPort(match?.[1]);
  if (!port) throw new Error('采集器地址须为 http://127.0.0.1:端口');
  return port;
}

export function readCollectorKey(path) {
  let fd;
  try {
    if (typeof path !== 'string' || !isAbsolute(path)) throw new Error();
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 ||
        ![0o400, 0o600].includes(stat.mode & 0o7777) || ![64, 65].includes(stat.size)) throw new Error();
    const buffer = Buffer.alloc(66);
    const size = readSync(fd, buffer);
    if (size !== stat.size) throw new Error();
    const key = buffer.toString('utf8', 0, size);
    if (!keyPattern.test(key)) throw new Error();
    return key.trim();
  } catch {
    throw new Error('采集器密钥文件须为当前用户拥有的普通文件，权限 0400 或 0600，内容为 64 位十六进制');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export const authorizationDigest = value => createHash('sha256').update(value).digest();

export async function readCollectorJson(stream, maxBytes) {
  if (Number(stream.headers['content-length']) > maxBytes) throw failure(413, '采集器消息过大');
  const chunks = [];
  let size = 0;
  for await (const chunk of stream.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > maxBytes) throw failure(413, '采集器消息过大');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  throw failure(400, '采集器消息须为 JSON 对象');
}
