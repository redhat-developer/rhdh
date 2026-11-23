const DMER = 8;
const WINDOW = 16 * 1024;
const CELL = 128;
const PROBES = 8;
const MIX = 0x9e3779b1;

// A content-based probe survives insertions that shift an entire file. The
// fixed-size cells cap sampling even on inputs made entirely of matching pairs;
// these are *fingerprints*, not content-defined segment boundaries.
const samplePair = new Uint8Array(1 << 16);
for (let pair = 0; pair < samplePair.length; pair++) {
  const hash = Math.imul(pair ^ 217, MIX);
  if (((hash ^ (hash >>> 16)) & 15) === 0) samplePair[pair] = 1;
}

interface Window {
  bytes: Buffer;
  hashes: Uint32Array;
  capacity: number;
  selected: number;
}

/**
 * The coverage objective and round-robin epochs of zstd's fastCover, adapted
 * for raw CDT dictionaries. A fingerprint is worth the number of distinct
 * members containing it and can only score once in the whole dictionary.
 * Unlike stock fastCover's sliding windows, long disjoint windows keep near
 * clones contiguous, never straddle a member, and cannot pay twice for an
 * overlap. Selection and output depend only on the ordered corpus and budget.
 */
export function fastCoverSelect(
  members: Map<string, Buffer>,
  budgetBytes: number,
): Buffer | undefined {
  if (!Number.isSafeInteger(budgetBytes) || budgetBytes < DMER) {
    return undefined;
  }
  const sources = [...members.values()].filter(bytes => bytes.length >= DMER);
  if (sources.length < 2) return undefined;

  const size = sources.reduce((sum, bytes) => sum + bytes.length, 0);
  const bits = Math.min(20, Math.max(8, Math.ceil(Math.log2(size / 4))));
  const frequencies = new Uint32Array(1 << bits);
  const lastMember = new Uint32Array(frequencies.length);
  const lastWindow = new Uint32Array(frequencies.length);
  const windows: Window[] = [];
  for (const [member, source] of sources.entries()) {
    for (let start = 0; start + DMER <= source.length; start += WINDOW) {
      const bytes = source.subarray(start, start + WINDOW);
      const count = bytes.length - DMER + 1;
      const hashes = new Uint32Array(Math.ceil(count / CELL) * PROBES);
      let used = 0;
      const add = (pos: number) => {
        const lo = Math.imul(bytes.readUInt32LE(pos), MIX);
        const hi = Math.imul(bytes.readUInt32LE(pos + 4), 0x85ebca87);
        const hash = Math.imul(lo ^ hi, MIX) >>> (32 - bits);
        if (lastMember[hash] !== member + 1) {
          frequencies[hash]++;
          lastMember[hash] = member + 1;
        }
        if (lastWindow[hash] !== windows.length + 1) {
          hashes[used++] = hash;
          lastWindow[hash] = windows.length + 1;
        }
      };
      for (let cell = 0; cell < count; cell += CELL) {
        const end = Math.min(cell + CELL, count);
        let sampled = 0;
        for (let pos = cell; pos < end && sampled < PROBES; pos++) {
          if (samplePair[(bytes[pos] << 8) | bytes[pos + 1]]) {
            add(pos);
            sampled++;
          }
        }
      }
      if (!used) add(0); // Tiny or uniform windows can have no sampled pair.
      windows.push({
        bytes,
        hashes: hashes.subarray(0, used),
        capacity: Math.ceil(bytes.length / (CELL / PROBES)),
        selected: 0,
      });
    }
  }

  const epochs = Math.max(
    1,
    Math.min(Math.floor(budgetBytes / WINDOW), Math.floor(windows.length / 10)),
  );
  let remaining = budgetBytes;
  // Bound rescans even if a very large corpus consists of tiny members.
  for (let pass = 0; pass < 10 && remaining >= DMER; pass++) {
    const before = remaining;
    for (let epoch = 0; epoch < epochs && remaining >= DMER; epoch++) {
      const begin = Math.floor((epoch * windows.length) / epochs);
      const end = Math.floor(((epoch + 1) * windows.length) / epochs);
      let best: Window | undefined;
      let bestDensity = 0;
      for (let i = begin; i < end; i++) {
        const window = windows[i];
        let score = 0;
        for (const hash of window.hashes) score += frequencies[hash];
        const density = score / window.capacity;
        if (density > bestDensity) {
          best = window;
          bestDensity = density;
        }
      }
      if (best) {
        best.selected = Math.min(remaining, best.bytes.length);
        remaining -= best.selected;
        for (const hash of best.hashes) frequencies[hash] = 0;
      }
    }
    if (before === remaining) break;
  }
  if (remaining === budgetBytes) return undefined;
  return Buffer.concat(
    windows.filter(w => w.selected).map(w => w.bytes.subarray(0, w.selected)),
    budgetBytes - remaining,
  );
}
