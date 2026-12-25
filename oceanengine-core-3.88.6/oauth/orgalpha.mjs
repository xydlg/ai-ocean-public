import { createHandler as createCallback, isMain } from "./callback.mjs";
import { tryPublish } from "./grant-writer.mjs";

export const port = 18772;
export const independentPort = 18796;
const profile = {
  tenant: "orgalpha", tryPublish,
  title: "企业甲 · 巨量引擎授权", start: "开始企业甲授权", ready: "企业甲回调已就绪。", contact: "企业甲对接人",
  saved: "企业甲授权已保存，待管理员核验后启用。可关闭此页。", cookieName: "__Secure-orgalpha_oauth",
  prefix: "dd.", codeKeys: ["auth_code"], foreignPrefix: "td.", foreignCookie: "__Secure-oceanengine_orgbravo_oauth",
  wrongApp: "授权应用不匹配，请从企业甲入口重新发起。",
};

export function createHandler(options) {
  return createCallback(options, profile);
}

if (isMain(import.meta)) throw new Error("请通过 oauth/start.mjs orgalpha 启动授权服务");
