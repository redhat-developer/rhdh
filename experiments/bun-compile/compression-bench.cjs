'use strict';

const zlib = require('node:zlib');

function makeData() {
  const size = 1 << 20;
  const js = Buffer.from(
    'function handler(req, res) { const id = req.params.id; res.json({ id, ok: true }); }\n'.repeat(
      Math.ceil(size / 70),
    ),
  ).subarray(0, size);
  const json = Buffer.from(
    JSON.stringify(
      Array.from({ length: 20000 }, (_, i) => ({
        id: i,
        name: `item-${i}`,
        active: i % 2 === 0,
      })),
    ),
  ).subarray(0, size);
  const html = Buffer.from(
    '<!doctype html><html><body><main><h1>Hello</h1><p>RHDH</p></main></body></html>\n'.repeat(
      Math.ceil(size / 80),
    ),
  ).subarray(0, size);
  const text = Buffer.from(
    'The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs.\n'.repeat(
      Math.ceil(size / 80),
    ),
  ).subarray(0, size);
  const binary = Buffer.allocUnsafe(size);
  let state = 0x12345678;
  for (let i = 0; i < size; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    binary[i] = state & 0xff;
  }
  return { js, json, html, text, binary };
}

const data = makeData();
const operations = {
  gzip: (input) => zlib.gzipSync(input),
  'gzip-level-9': (input) => zlib.gzipSync(input, { level: 9 }),
  'brotli-quality-11': (input) =>
    zlib.brotliCompressSync(input, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
    }),
  'brotli-quality-6': (input) =>
    zlib.brotliCompressSync(input, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 },
    }),
};
if (typeof zlib.zstdCompressSync === 'function') {
  operations.zstd = (input) => zlib.zstdCompressSync(input);
}

function measure(fn, input) {
  fn(input); // warm up
  const samples = [];
  let outputSize = 0;
  for (let i = 0; i < 5; i++) {
    const started = process.hrtime.bigint();
    const output = fn(input);
    const elapsed = Number(process.hrtime.bigint() - started) / 1e9;
    samples.push(input.length / elapsed / 1e6);
    outputSize = output.length;
  }
  samples.sort((a, b) => a - b);
  return { mbps: samples[2], outputSize };
}

const results = {};
for (const [operation, fn] of Object.entries(operations)) {
  results[operation] = {};
  for (const [name, input] of Object.entries(data)) {
    results[operation][name] = measure(fn, input);
  }
  const values = Object.values(results[operation]).map((row) => row.mbps);
  results[operation].averageMbps =
    values.reduce((a, b) => a + b, 0) / values.length;
}

console.log(
  JSON.stringify({
    runtime: process.versions.bun
      ? `bun-${process.versions.bun}`
      : `node-${process.versions.node}`,
    results,
  }),
);
