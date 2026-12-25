export const maxAccounts = 1024;
export const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const isAccountId = value => typeof value === 'string' && /^[1-9][0-9]{0,31}$/u.test(value);
export const isAccountList = value => Array.isArray(value) && value.length <= maxAccounts &&
  Array.from(value).every(isAccountId) && new Set(value).size === value.length;
export const isFingerprint = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
export const hasFields = function hasFields(value, required, optional) {
  return isRecord(value) && required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
};
export const parseServerJson = function parseServerJson(bytes) {
  const json = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
  const value = JSON.parse(json);
  const containers = [];
  const tokens = /("(?:[^"\\]|\\[\s\S])*")\s*:|"(?:[^"\\]|\\[\s\S])*"|[{}[\]]/gu;
  for (const [token, key] of json.matchAll(tokens)) {
    if (key !== undefined) {
      const keys = containers.at(-1);
      const name = JSON.parse(key);
      if (keys.has(name)) throw new Error('JSON 字段重复');
      keys.add(name);
    } else if (token === '{' || token === '[') {
      if (containers.length >= 64) throw new Error('JSON 嵌套层数超出上限');
      containers.push(token === '{' ? new Set() : null);
    } else if (token === '}' || token === ']') {
      containers.pop();
    }
  }
  return value;
};
export const handle = function handle(value) {
  return typeof value === 'string' && /^.{1,128}$/u.test(value) && !/[\s\p{C}]/u.test(value) ? value : null;
};
export const label = function label(value) {
  return typeof value === 'string' && value.length <= 1024 && !/\p{C}/u.test(value)
    ? value.trim() || null : null;
};
