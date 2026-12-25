const maxLeadMs = 5_000;
const maxRequestMs = 100_000;
const sampleLifetimeMs = 120_000;
const maxUncertaintyMs = 1_000;
const maxJumpMs = 250;
const marginMs = 10;
const maxSamples = 8;
const timestamp = at => Number.isSafeInteger(at) && at > 0 && at <= 8_640_000_000_000_000;
const invalid = () => Object.assign(new Error('企业乙中心时间响应头缺失或格式无效，请核对中心版本。'), {status: 502});
const excessive = () => Object.assign(new Error('本机与企业乙中心时差过大，请核对系统时间。时差超过 5 秒时无法自动校准。'), {status: 502});
const conflict = () => Object.assign(new Error('本机或企业乙中心的时间发生跳变，请核对系统时间。'), {status: 409});
const delayed = () => Object.assign(new Error('企业乙中心响应延迟过大，无法核准时间，请核对原请求结果。'), {status: 409});

function centerTime(values) {
  if (!Array.isArray(values) || values.length !== 1 || typeof values[0] !== 'string' ||
      !/^[1-9][0-9]{0,15}$/u.test(values[0])) throw invalid();
  const at = Number(values[0]);
  if (!timestamp(at)) throw invalid();
  return at;
}

function checkInterval(start, end) {
  const wall = end.wall - start.wall;
  const elapsed = end.tick - start.tick;
  if (wall < 0 || elapsed < 0 || Math.abs(wall - elapsed) > maxJumpMs) throw conflict();
  if (Math.max(wall, elapsed) >= maxRequestMs) throw delayed();
}

export function createCenterClock({localNow, monotonicNow}) {
  const marks = new WeakSet();
  let sequence = 0, latest = 0, required = false;
  let samples = [], lead = 0, anchor, last = 0;

  function read() {
    return {wall: localNow(), tick: monotonicNow()};
  }

  function mark() {
    const point = Object.freeze({...read(), sequence: ++sequence});
    marks.add(point);
    return point;
  }

  function businessTime(point) {
    anchor ??= {...point, lead};
    const elapsed = Math.max(0, Math.floor(point.tick - anchor.tick));
    const projected = anchor.wall + elapsed;
    const rollback = anchor.rollback || point.wall < anchor.wall || latest > 0 && projected - point.wall > maxJumpMs;
    // 回拨期间沿用上次业务时间和单调时长，新偏移只应用于原始本机时间。
    const floor = rollback || lead > 0 && lead >= anchor.lead ? projected + anchor.lead : last;
    const adjusted = point.wall + lead;
    if (adjusted >= floor) anchor = {...point, lead};
    else if (rollback) anchor.rollback = true;
    last = Math.max(last, adjusted, floor);
    return last;
  }

  function now() {
    return businessTime(read());
  }

  function leadMs() {
    if (!latest) return 0;
    const point = read();
    return Math.min(maxLeadMs, businessTime(point) - point.wall);
  }

  function sample(sent, received, values) {
    const at = centerTime(values);
    const current = read();
    for (const point of [sent, received, current]) {
      if (!timestamp(point.wall) || !Number.isFinite(point.tick) || point.tick < 0) throw conflict();
    }
    checkInterval(sent, received);
    checkInterval(received, current);
    checkInterval(sent, current);
    if (anchor && (current.tick < anchor.tick || current.wall < anchor.wall - maxJumpMs)) throw conflict();

    // 中心在请求发出与收到响应头之间取时，正文传输和解析耗时不计入偏移区间。
    const low = at - received.wall;
    if (low > maxLeadMs || at - sent.wall < -maxLeadMs) throw excessive();
    const high = Math.max(at - sent.wall, low + Math.ceil(received.tick - sent.tick));
    const recent = samples.filter(sample => current.tick - sample.tick < sampleLifetimeMs &&
      current.wall - sample.wall < sampleLifetimeMs);
    const bounds = [...recent, {low, high, wall: received.wall, tick: received.tick}];
    const lower = Math.max(...bounds.map(sample => sample.low));
    const ceilings = bounds.map(sample => sample.high);
    if (lower - Math.min(...ceilings) > maxJumpMs) throw conflict();
    const upper = Math.min(...ceilings.filter(value => value >= lower));
    const uncertain = (lower > 0 || lead > 0 && upper > 0) && upper - lower > maxUncertaintyMs;
    return {current, uncertain, samples: high - low <= maxUncertaintyMs ? bounds.slice(-maxSamples) : recent,
      lead: lower > 0 ? Math.min(maxLeadMs, upper + marginMs) : 0};
  }

  function validSample(sent, received, values) {
    if (!marks.has(sent) || !marks.has(received) || sent.sequence >= received.sequence) return false;
    try { return !sample(sent, received, values).uncertain; }
    catch { return false; }
  }

  function accept(sent, received, values) {
    if (!marks.has(sent) || !marks.has(received) || sent.sequence >= received.sequence) throw invalid();
    marks.delete(sent);
    marks.delete(received);
    if (!required && values === undefined) return;
    required = true;
    const next = sample(sent, received, values);
    if (received.sequence <= latest) return;
    if (next.uncertain) throw delayed();
    samples = next.samples;
    latest = received.sequence;
    lead = next.lead;
    anchor ??= {wall: received.wall, tick: received.tick, lead};
    businessTime(next.current);
  }

  return {now, mark, accept, leadMs, validSample};
}
