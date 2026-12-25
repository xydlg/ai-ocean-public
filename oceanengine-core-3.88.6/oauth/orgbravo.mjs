import { createHandler as createCallback, isMain } from "./callback.mjs";
import { tryPublish } from "./grant-writer.mjs";

export const port = 18773;
export const independentPort = 18797;
const profile = {
  tenant: "orgbravo", tryPublish,
  title: "企业乙巨量引擎授权", start: "开始企业乙授权", ready: "企业乙回调已就绪。", contact: "企业乙对接人",
  saved: "企业乙授权已保存，待管理员核验后启用。可关闭此页。", cookieName: "__Secure-oceanengine_orgbravo_oauth",
  prefix: "td.", codeKeys: ["auth_code", "code"], foreignPrefix: "dd.", foreignCookie: "__Secure-orgalpha_oauth",
  wrongApp: "授权应用不匹配，请从企业乙入口重新发起。",
};

export function createHandler(options) {
  return createCallback(options, profile);
}

if (isMain(import.meta)) throw new Error("请通过 oauth/start.mjs orgbravo 启动授权服务");
