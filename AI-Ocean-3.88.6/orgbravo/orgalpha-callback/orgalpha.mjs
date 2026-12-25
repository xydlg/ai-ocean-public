import { createHandler as createCallback, isMain, serve } from "./callback.mjs";
import { tryPublish } from "./grant-writer.mjs";

export const appId = "9000000000000101";
export const callbackUrl = new URL("https://center.example.invalid/api/oauth/oceanengine/orgalpha/callback/");
const profile = {
  tryPublish,
  title: "企业甲 · 巨量引擎授权", start: "开始企业甲授权", ready: "企业甲回调已就绪。", contact: "企业甲对接人",
  saved: "企业甲授权已接收并保存，可关闭此页。", policyName: "orgalpha", cookieName: "__Secure-orgalpha_oauth",
  foreignPrefix: "td.", wrongApp: "授权应用不匹配，请从企业甲入口重新发起。",
};

export function createHandler({ redirectUri = process.env.OE_CALLBACK_URL ?? callbackUrl.href, ...options }) {
  if (redirectUri !== callbackUrl.href) throw new Error("OE_CALLBACK_URL must match the Orgalpha callback");
  return createCallback({ ...options, appId, redirectUri }, profile);
}
if (isMain(import.meta)) {
  if (process.env.OE_APP_ID !== appId) throw new Error("Orgalpha service configuration is incomplete");
  await serve(createHandler, 18772);
}
