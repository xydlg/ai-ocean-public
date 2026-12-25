import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

const endpoint = 'https://orders.example.invalid/api/example/orders/orgbravo-data/query';
const productSns = ['SN00000001-001', 'SN00000001-002'];
const maxEvents = 100_000;
const maxReceivedSpanMs = 31 * 86_400_000;
const maxPageBytes = 8 * 1024 * 1024 + 64 * 1024;
const retryStatuses = new Set([408, 429, 500, 502, 503, 504]);
const beijing = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});
const timestamp = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})?$/u;
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const text = (value, limit) => typeof value === 'string' && value.length <= limit &&
  Boolean(value.trim()) && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);

export const anchorOrderDay = at => beijing.format(at);

export class AnchorOrderReadError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function instant(value, local = false) {
  if (typeof value !== 'string' || value.length > 32) return null;
  const match = timestamp.exec(value);
  if (!match || match[0] !== value || (!match[4] && !local)) return null;
  const [, date, time, fraction = '', zone = '+08:00'] = match;
  const wallTime = `${date}T${time}`;
  const utc = Date.parse(`${wallTime}Z`);
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 19) !== wallTime) return null;
  const result = Date.parse(`${wallTime}${fraction}${zone}`);
  return Number.isFinite(result) ? result : null;
}

function discard(response) {
  void response.body?.cancel().catch(() => {});
}

async function readJson(response, limit, parse) {
  const length = response.headers.get('content-length');
  if (length !== null && !/^\d{1,15}$/u.test(length)) {
    discard(response);
    throw new AnchorOrderReadError('incomplete_response');
  }
  if (Number(length) > limit) {
    discard(response);
    throw new AnchorOrderReadError('page_limit');
  }
  if (!response.body) throw new AnchorOrderReadError('incomplete_response');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        throw new AnchorOrderReadError('page_limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const encoding = response.headers.get('content-encoding');
  if (length !== null && (!encoding || encoding === 'identity') && size !== Number(length)) {
    throw new AnchorOrderReadError('incomplete_response');
  }
  try {
    const bytes = Buffer.concat(chunks, size);
    return parse ? parse(bytes) : JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
  } catch {
    throw new AnchorOrderReadError('incomplete_response');
  }
}

async function post({fetchImpl, token, signal, anchorDirectory}, params) {
  const body = JSON.stringify({...params, product_sns: productSns});
  let error;
  for (let attempt = 0; attempt < 3; attempt++) {
    signal.throwIfAborted();
    let waitMs = 250 * 2 ** attempt;
    try {
      const response = await fetchImpl(endpoint, {method: 'POST', redirect: 'manual', credentials: 'omit', cache: 'no-store',
        headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json'},
        body, signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)])});
      if (response.status === 200) {
        const value = await readJson(response, maxPageBytes, anchorDirectory?.parse);
        if (value?.success !== true) throw new AnchorOrderReadError('invalid_response');
        return value.data;
      }
      if (response.status === 400) {
        const value = await readJson(response, 8192, undefined).catch(() => null);
        if (value?.error?.code === 'BAD_REQUEST') throw new AnchorOrderReadError('page_limit');
        throw new AnchorOrderReadError('request_rejected');
      }
      discard(response);
      if (response.status === 401 || response.status === 403) throw new AnchorOrderReadError('access_denied');
      if (!retryStatuses.has(response.status)) throw new AnchorOrderReadError('request_rejected');
      const retryAfter = response.headers.get('retry-after');
      if (retryAfter !== null) {
        if (!/^\d{1,2}$/u.test(retryAfter) || Number(retryAfter) > 15) throw new AnchorOrderReadError('rate_limited');
        waitMs = Math.max(waitMs, Number(retryAfter) * 1000);
      }
      error = new AnchorOrderReadError('upstream_unavailable');
    } catch (failure) {
      signal.throwIfAborted();
      if (failure instanceof AnchorOrderReadError && failure.code !== 'incomplete_response') throw failure;
      error = failure instanceof AnchorOrderReadError ? failure : new AnchorOrderReadError('upstream_unavailable');
    }
    if (attempt < 2) await delay(waitMs, undefined, {signal});
  }
  throw error;
}

const blank = value => value == null || typeof value === 'string' && !value.trim();

function fact(item, anchorDirectory) {
  const {external_user_id: user, order_no: number, order_detail: detail, business_status: status} = item;
  const key = text(user, 128) && text(number, 128)
    ? createHash('sha256').update(JSON.stringify([user, number])).digest('hex') : null;
  const conflict = detail?.orderSn != null && detail.orderSn !== number;
  const at = instant(item.order_time) ?? (key && detail?.orderSn === number ? instant(detail.orderTime, true) : null);
  if (anchorDirectory && !conflict) {
    const operation = detail?.operation;
    if (blank(operation?.anchorId) && blank(operation?.anchorName)) {
      return {key, at, paid: status === 0, missingAnchor: true};
    }
    return {key, at, paid: status === 0, ...anchorDirectory.resolve(operation, at)};
  }
  const name = detail?.operation?.anchorName;
  return {key, at, anchor: !conflict && text(name, 255) ? name : null,
    paid: status === 0, conflict};
}

// Only timestamps grouped by anchor survive the scan. The order and customer
// identities used for deduplication never enter a dashboard response or disk.
function indexOrders(orders, anchorDirectory) {
  const byAnchor = new Map();
  const unassigned = [];
  const makeGroup = () => ({paid: [], pending: [], unknownTimeUntil: -1, nonPaid: []});
  const all = makeGroup();
  function forAnchor(anchor) {
    if (!byAnchor.has(anchor)) byAnchor.set(anchor, makeGroup());
    return byAnchor.get(anchor);
  }
  for (const events of orders.values()) {
    const anchors = new Set();
    for (const {anchor, claimed} of events) {
      if (anchor) anchors.add(anchor);
      if (claimed) anchors.add(claimed);
    }
    const payments = events.filter(e => e.paid);
    const times = new Set(payments.map(e => e.at).filter(at => at !== null));
    // 姓名指向的候选人只用于标记冲突，不能代替支付记录中的主播编号。
    const identified = payments.some(e => e.anchor && e.at !== null);
    const valid = times.size === 1 && anchors.size === 1 && identified && events[0].key && !events.some(e => e.conflict);
    if (valid) {
      const [at] = times;
      const group = forAnchor([...anchors][0]);
      let received = Infinity;
      for (const event of payments) {
        if (event.anchor && event.at === at && event.received < received) received = event.received;
      }
      (group.receipts ??= []).push({at, received});
      all.paid.push(at);
    } else if (payments.length) {
      // 订单身份和支付时间已核实、所有回执均无主播时，只在订单源单列，不能推定属于同期任何场次。
      if (events[0].key && times.size === 1 && events.every(e => e.missingAnchor) && payments.every(e => e.at !== null)) {
        unassigned.push(payments[0].at);
        continue;
      }
      if (!anchors.size) anchors.add(null);
      for (const at of times) all.pending.push(at);
      let unknownTimeUntil = -1;
      for (const event of payments) {
        if (event.at === null) unknownTimeUntil = Math.max(unknownTimeUntil, event.received);
      }
      all.unknownTimeUntil = Math.max(all.unknownTimeUntil, unknownTimeUntil);
      // Every candidate anchor can be affected at every candidate time of
      // this order. Keep one sorted list instead of expanding that product.
      // Small conflicts stay in each anchor's flat binary-search index. The
      // total number of copied timestamps is bounded by twice the input size.
      const shared = anchors.size * times.size > 2 * events.length ? [...times].sort((a, b) => a - b) : null;
      for (const anchor of anchors) {
        const group = forAnchor(anchor);
        group.unknownTimeUntil = Math.max(group.unknownTimeUntil, unknownTimeUntil);
        if (shared) (group.sharedPending ??= []).push(shared);
        else for (const at of times) group.pending.push(at);
      }
    } else {
      for (const event of events) {
        if (event.at === null) continue;
        all.nonPaid.push(event.at);
        forAnchor(event.anchor ?? event.claimed ?? null).nonPaid.push(event.at);
        if (event.anchor && event.claimed && event.anchor !== event.claimed) forAnchor(event.claimed).nonPaid.push(event.at);
      }
    }
  }
  unassigned.sort((a, b) => a - b);
  for (const group of [all, ...byAnchor.values()]) {
    for (const times of [group.paid, group.pending, group.nonPaid]) times.sort((a, b) => a - b);
    if (group.receipts) group.paid = group.receipts.sort((a, b) => a.at - b.at).map(row => row.at);
  }
  function before(times, boundary) {
    let left = 0, right = times.length;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      if (times[middle] < boundary) left = middle + 1;
      else right = middle;
    }
    return left;
  }
  function orderDelay(group, from, orders, endedAt) {
    const delays = [];
    let afterEnd = endedAt === null ? null : 0;
    const start = orders ? before(group.paid, from) : 0;
    for (let i = start; i < start + orders; i++) {
      const {at, received} = group.receipts[i];
      if (received < at) continue;
      delays.push(received - at);
      if (endedAt !== null && received >= endedAt) afterEnd++;
    }
    delays.sort((a, b) => a - b);
    const samples = delays.length;
    const percentile = percent => delays[Math.ceil(samples * percent / 100) - 1] ?? null;
    const atLeast = minutes => samples - before(delays, minutes * 60_000);
    return {orders, samples, clockErrors: orders - samples, p50Ms: percentile(50), p90Ms: percentile(90),
      p95Ms: percentile(95), atLeast5m: atLeast(5), atLeast10m: atLeast(10), atLeast15m: atLeast(15), afterEnd};
  }
  function between(name, from, to, room, endedAt) {
    const anchor = anchorDirectory?.lookup ? anchorDirectory.lookup(name, from, to, room) :
      anchorDirectory ? anchorDirectory.byName.get(name) : name;
    if (name !== undefined && anchor === undefined) return {count: null, partial: true};
    if (from >= to) return {count: 0, partial: false};
    const group = name === undefined ? all : byAnchor.get(anchor);
    const count = times => before(times, to) - before(times, from);
    const hasPending = item => Boolean(item && (count(item.pending) > 0 || item.unknownTimeUntil >= from ||
      (item.sharedPending && count(all.pending) > 0 && item.sharedPending.some(times => count(times) > 0)) ||
      (count(item.nonPaid) > 0 && !count(all.paid) && !count(all.pending))));
    const paid = group ? count(group.paid) : 0;
    const includeUnknown = name !== undefined && (!paid || anchorDirectory !== undefined);
    if (name === undefined && unassigned.length) {
      const start = before(unassigned, from), end = before(unassigned, to);
      if (start < end) return {count: paid || null, partial: true,
        unassignedPayments: {count: end - start, times: unassigned.slice(Math.max(start, end - 5), end)}};
    }
    const pending = hasPending(group) || (includeUnknown && hasPending(byAnchor.get(null)));
    if (name !== undefined && endedAt !== undefined && !pending) {
      return {count: paid, partial: false, orderDelay: orderDelay(group, from, paid, endedAt)};
    }
    return {count: paid || (pending ? null : 0), partial: pending};
  }
  if (anchorDirectory?.lookup) {
    const pairs = new Map();
    for (const events of orders.values()) for (const event of events) {
      if (!event.key || !event.candidate || event.at === null || pairs.size >= 4096) continue;
      pairs.set(JSON.stringify(event.candidate), event.candidate);
    }
    Object.defineProperty(between, 'candidates', {value: [...pairs.values()]});
  }
  return between;
}

async function scan(options, pageSize, retain) {
  const {from, to} = options;
  const range = {received_from: new Date(from).toISOString(), received_to: new Date(to).toISOString()};
  const seen = new Set();
  const fingerprint = createHash('sha256');
  const orders = new Map();
  let total;
  let previous = to;
  for (let page = 1; ; page++) {
    const data = await post(options, {...range, page, page_size: pageSize});
    if (!record(data) || data.page !== page || data.page_size !== pageSize || !Number.isSafeInteger(data.total) ||
        data.total < 0 || typeof data.has_more !== 'boolean' || !Array.isArray(data.items)) {
      throw new AnchorOrderReadError('invalid_response');
    }
    total ??= data.total;
    if (Math.ceil(total / pageSize) * pageSize > maxEvents || total > options.remaining) throw new AnchorOrderReadError('window_limit');
    if (data.total !== total || data.has_more !== (page * pageSize < total) ||
        data.items.length !== Math.min(pageSize, total - (page - 1) * pageSize)) {
      throw new AnchorOrderReadError('page_drift');
    }
    for (const item of data.items) {
      if (!record(item) || item.source_system !== 'orgbravo_crm' || !productSns.includes(item.product_sn)) {
        throw new AnchorOrderReadError('wrong_scope');
      }
      const received = instant(item.received_at);
      if (!text(item.id, 128) || received === null || received < from || received >= to) {
        throw new AnchorOrderReadError('invalid_response');
      }
      // Several received timestamps can fall in the same UTC millisecond. The
      // second scan also checks their exact timestamp strings and relative order.
      if (received > previous || seen.has(item.id)) throw new AnchorOrderReadError('page_drift');
      previous = received;
      seen.add(item.id);
      const normalized = fact(item, options.anchorDirectory);
      if (total > pageSize) fingerprint.update(JSON.stringify([item.id, item.received_at, normalized]));
      if (retain) {
        const identity = normalized.key ?? Symbol();
        let events = orders.get(identity);
        if (!events) orders.set(identity, events = []);
        events.push({...normalized, received});
      }
    }
    if (!data.has_more) {
      return {pages: page, total, digest: fingerprint.digest('hex'), orders};
    }
  }
}

async function stableRange(options) {
  let size = 100;
  let retriedDrift = false;
  for (;;) {
    try {
      const original = await scan(options, size, true);
      // Offset pages do not share a snapshot. Require two matching sequences
      // before publishing a scan that spans multiple requests.
      if (original.pages > 1 && original.digest !== (await scan(options, size, false)).digest) {
        throw new AnchorOrderReadError('page_drift');
      }
      return original;
    } catch (error) {
      if (error instanceof AnchorOrderReadError && error.code === 'page_limit' && size > 1) {
        size = Math.floor(size / 2);
      } else if (error instanceof AnchorOrderReadError && error.code === 'page_drift' && !retriedDrift) {
        retriedDrift = true;
      } else {
        throw error;
      }
    }
  }
}


export async function readAnchorOrderWindow(options) {
  let remaining = maxEvents;
  const orders = new Map();
  for (let from = options.from; from < options.to; from += maxReceivedSpanMs) {
    const to = Math.min(from + maxReceivedSpanMs, options.to);
    const range = await stableRange({...options, from, to, remaining});
    remaining -= range.total;
    for (const [key, events] of range.orders) {
      const previous = orders.get(key);
      if (previous) orders.set(key, previous.concat(events));
      else orders.set(key, events);
    }
  }
  return indexOrders(orders, options.anchorDirectory);
}
