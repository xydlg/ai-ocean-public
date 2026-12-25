import { createHandler as createCallback, isMain, serve } from "./callback.mjs";
import { tryPublish } from "./grant-writer.mjs";

const callbackUrl = "https://center.example.invalid/api/oauth/oceanengine/orgbravo/callback/";
const profile = {
  tryPublish,
  title: "企业乙巨量引擎授权", cookieName: "__Secure-oceanengine_orgbravo_oauth", prefix: "td.",
  authorizationParams: { material_auth: "1", rid: "3na1exvccmf" }, exchangeParams: { grant_type: "auth_code" },
  codeKeys: ["auth_code", "code"], foreignPrefix: "dd.", wrongApp: "授权应用不匹配，请从企业乙入口重新发起。",
};

export function createHandler({ redirectUri = process.env.OE_CALLBACK_URL ?? callbackUrl, ...options }) {
  if (redirectUri !== callbackUrl) throw new Error("OE_CALLBACK_URL must match the Orgbravo callback");
  return createCallback({ ...options, redirectUri }, profile);
}
if (isMain(import.meta)) await serve(createHandler);
