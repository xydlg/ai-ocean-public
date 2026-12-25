import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// Run from the repository root. The optional argument selects the source tree.
const source = resolve(process.argv[2] ?? '.', 'src/simple/anchor-orders-source.mjs');
const {readAnchorOrderWindow} = await import(pathToFileURL(source));
const from = Date.UTC(2026, 0, 1), to = from + 3_600_000;
const receivedAt = new Date(to - 1).toISOString();
const count = 2048;

for (const conflicting of [false, true]) {
  const events = Array.from({length: count}, (_, i) => {
    const order = conflicting ? 'shared' : String(i);
    return {id: String(i), received_at: receivedAt, order_time: new Date(from + i * 2).toISOString(),
      product_sn: 'SN00000001-001', source_system: 'orgbravo_crm', business_status: 0, external_user_id: 'user',
      order_no: order, order_detail: {orderSn: order, operation: {anchorName: 'anchor-' + i}}};
  });
  function fetchPage(_url, {body}) {
    const {page, page_size} = JSON.parse(body), start = (page - 1) * page_size;
    return Response.json({success: true, data: {page, page_size, total: count,
      has_more: start + page_size < count, items: events.slice(start, start + page_size)}});
  }
  const samples = [];
  for (let round = 0; round < 9; round++) {
    const started = performance.now();
    const query = await readAnchorOrderWindow({from, to, token: 'fixture', fetchImpl: fetchPage, signal: new AbortController().signal});
    if (round > 1) samples.push(performance.now() - started);
    // Every conflicting name must see every candidate time; gaps remain clear.
    for (let i = 0; i < count; i++) {
      assert.deepEqual(query('anchor-' + i, from, to), conflicting ? {count: null, partial: true} : {count: 1, partial: false});
    }
    assert.deepEqual(query('anchor-0', from + 2, from + 3), conflicting ? {count: null, partial: true} : {count: 0, partial: false});
    assert.deepEqual(query('anchor-0', from + 1, from + 2), {count: 0, partial: false});
  }
  samples.sort((a, b) => a - b);
  console.log(JSON.stringify({count, conflicting, measuredRounds: samples.length, p50Ms: +samples[3].toFixed(2)}));
}
