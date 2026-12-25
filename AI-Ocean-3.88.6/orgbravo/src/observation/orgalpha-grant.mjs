import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

const orgalphaAppId = '9000000000000101';

/** Read the current grant on each invocation so the callback service can rotate it. */
export async function orgalphaAccessToken(env = process.env) {
  const { OE_ACCESS_TOKEN: token, OE_GRANT_FILE: path } = env;
  if (token && path) throw new Error('请只配置 OE_GRANT_FILE 或 OE_ACCESS_TOKEN 其中一项');
  if (token) return token;
  if (!path) throw new Error('企业甲 API 需要配置 OE_GRANT_FILE 或 OE_ACCESS_TOKEN');
  if (!isAbsolute(path)) throw new Error('OE_GRANT_FILE 需要指定授权文件的绝对路径');

  let file;
  let grant;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 1024 * 1024) {
      throw new Error();
    }
    grant = JSON.parse(await file.readFile('utf8'));
  } catch {
    throw new Error('无法读取企业甲授权，请核对文件路径、私有权限和 JSON 格式');
  } finally {
    await file?.close();
  }
  if (String(grant?.app_id) !== orgalphaAppId) throw new Error('所选授权文件的应用 ID 与企业甲不符');
  if (grant.access_token_expires_at != null) {
    const expiry = Number(grant.access_token_expires_at);
    if (!Number.isSafeInteger(expiry) || expiry <= Date.now()) {
      throw new Error('企业甲访问令牌已过期或有效期无效，请核对现有续期服务');
    }
  }
  if (typeof grant.access_token !== 'string' || !grant.access_token.trim()) {
    throw new Error('企业甲授权文件缺少访问令牌');
  }
  return grant.access_token;
}
