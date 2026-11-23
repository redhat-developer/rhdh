import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import zlib from 'node:zlib';

import {
  computeDictionaryHash,
  createDictionaryParts,
  parseDczBody,
  type CompressionDictionary,
  type CompressionDictionaryDiagnostic,
  type FrontendAsset,
  type FrontendAssetKind,
} from './compressionDictionaryParts';

const REMOTES = '/.backstage/dynamic-features/remotes/';
const PLUGIN_A = '@internal/plugin-a';
const PLUGIN_B = '@internal/plugin-b';

// Varied but shared code, so the unassisted Brotli payload is not
// already smaller than the dcz framing overhead.
const modules = Array.from(
  { length: 120 },
  (_, i) =>
    `__webpack_modules__[${9000 + i}]=function(e,t,n){n.r(t);const r${i}=e("/api/shared/${i * i + 19}");t.default=()=>r${i}.then(x=>x.value*${i}+${i * i * i});};`,
).join('');
const ENTRY_A = `const name="a";${modules}export var get=1,init=2;`;
const ENTRY_B = `const name="b";${modules}export var get=3,init=4;`;
const EXPOSE_CHUNK_A =
  'static/__federation_expose_default_export.aaaa1111.chunk.js';
const EXPOSE_CHUNK_B =
  'static/__federation_expose_default_export.bbbb2222.chunk.js';
const SYNC_CHUNK_A = 'static/1805.aaaa1111.chunk.js';
const SYNC_CHUNK_B = 'static/1805.bbbb2222.chunk.js';
const ASYNC_CHUNK_A = 'static/317.aaaa1111.chunk.js';
const CSS_A = 'static/style.aaaa1111.css';

/**
 * A corpus asset fixture: `read()` serves the fixed bytes (or fails)
 * and is counted, so the tests can pin that uncovered kinds are
 * listed but never read.
 */
function fixtureAsset(
  url: string,
  kind: FrontendAssetKind,
  content: string | Buffer,
  packageName: string,
): FrontendAsset & { reads(): number } {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
  let readCount = 0;
  return {
    url,
    packageName,
    kind,
    read: () => {
      readCount++;
      return Promise.resolve(bytes);
    },
    reads: () => readCount,
  };
}

/** Two packages shipping a remote entry, expose/sync/async chunks and css. */
function chunkFleet() {
  return {
    entryA: fixtureAsset(
      `${REMOTES}${PLUGIN_A}/remoteEntry.aaaa1111.js`,
      'remote-entry',
      ENTRY_A,
      PLUGIN_A,
    ),
    entryB: fixtureAsset(
      `${REMOTES}${PLUGIN_B}/remoteEntry.bbbb2222.js`,
      'remote-entry',
      ENTRY_B,
      PLUGIN_B,
    ),
    exposeA: fixtureAsset(
      `${REMOTES}${PLUGIN_A}/${EXPOSE_CHUNK_A}`,
      'expose-chunk',
      `${modules}fetch("plugin://plugin-a/expose");`,
      PLUGIN_A,
    ),
    exposeB: fixtureAsset(
      `${REMOTES}${PLUGIN_B}/${EXPOSE_CHUNK_B}`,
      'expose-chunk',
      `${modules}fetch("plugin://plugin-b/expose");`,
      PLUGIN_B,
    ),
    syncA: fixtureAsset(
      `${REMOTES}${PLUGIN_A}/${SYNC_CHUNK_A}`,
      'sync-chunk',
      `${modules}fetch("plugin://plugin-a/sync");`,
      PLUGIN_A,
    ),
    syncB: fixtureAsset(
      `${REMOTES}${PLUGIN_B}/${SYNC_CHUNK_B}`,
      'sync-chunk',
      `${modules}fetch("plugin://plugin-b/sync");`,
      PLUGIN_B,
    ),
    asyncA: fixtureAsset(
      `${REMOTES}${PLUGIN_A}/${ASYNC_CHUNK_A}`,
      'async-chunk',
      `${modules}fetch("plugin://plugin-a/async");`,
      PLUGIN_A,
    ),
    cssA: fixtureAsset(
      `${REMOTES}${PLUGIN_A}/${CSS_A}`,
      'css',
      'body{color:red}',
      PLUGIN_A,
    ),
  };
}

function corpusOf(fleet: ReturnType<typeof chunkFleet>): FrontendAsset[] {
  return Object.values(fleet);
}

function dictionaryFor(
  dictionaries: CompressionDictionary[],
  assetClass: string,
): CompressionDictionary {
  const dictionary = dictionaries.find(d => d.classes[0] === assetClass);
  if (!dictionary) throw new Error(`No ${assetClass} dictionary`);
  return dictionary;
}

function offerHeaders(hash: string): IncomingHttpHeaders {
  return {
    'accept-encoding': 'gzip, dcz',
    'available-dictionary': `:${hash}:`,
  };
}

describe('compression dictionary parts', () => {
  it('builds one dictionary per covered class, composing URLs through the shell hook', async () => {
    const fleet = chunkFleet();
    const { provider, built } = createDictionaryParts({
      dictionaryUrlFor: name => `/plugin-base/dictionaries/${name}`,
    });
    const negotiator = await provider.build(corpusOf(fleet));
    expect(negotiator).toBeDefined();

    const { dictionaries } = await built;
    expect(dictionaries.map(d => d.classes)).toEqual([
      ['remote-entry'],
      ['expose-chunk'],
      ['sync-chunk'],
    ]);
    for (const dictionary of dictionaries) {
      // URL composition is the serving shell's, not the core's.
      expect(dictionary.url).toMatch(
        new RegExp(
          `^/plugin-base/dictionaries/${dictionary.classes[0]}-[a-f0-9]+\\.dat$`,
        ),
      );
      expect(dictionary.hash).toBe(computeDictionaryHash(dictionary.raw));
    }
    const [entryDictionary, exposeDictionary, syncDictionary] = dictionaries;
    expect(entryDictionary.match).toBe(`${REMOTES}*/remoteEntry*`);
    expect(exposeDictionary.match).toBe(
      `${REMOTES}*/static/__federation_expose_*`,
    );
    expect(syncDictionary.match).toBe(`${REMOTES}*/static/*`);
    // Every class carries the same script-only destination restriction: a
    // partial restriction would let the broad sync pattern shadow the
    // longer expose pattern for script requests (RFC 9842 §2.2.3).
    for (const dictionary of dictionaries) {
      expect(dictionary.matchDest).toBe('script');
    }
    expect(exposeDictionary.bodies.has(fleet.exposeA.url)).toBe(true);
    expect(exposeDictionary.bodies.has(fleet.syncB.url)).toBe(false);
    expect(syncDictionary.bodies.has(fleet.syncB.url)).toBe(true);
    expect(syncDictionary.bodies.has(fleet.exposeA.url)).toBe(false);

    // Uncovered kinds are listed in the corpus but never read.
    expect(fleet.asyncA.reads()).toBe(0);
    expect(fleet.cssA.reads()).toBe(0);
    // Covered kinds are read exactly once.
    expect(fleet.entryA.reads()).toBe(1);
    expect(fleet.syncB.reads()).toBe(1);
  });

  it('suppresses dictionaries that do not pay for themselves', async () => {
    const { provider, built } = createDictionaryParts();
    const negotiator = await provider.build([
      fixtureAsset(
        `${REMOTES}${PLUGIN_A}/remoteEntry.aaaa1111.js`,
        'remote-entry',
        'export default 0;',
        PLUGIN_A,
      ),
      fixtureAsset(
        `${REMOTES}${PLUGIN_B}/remoteEntry.bbbb2222.js`,
        'remote-entry',
        'export default 1;',
        PLUGIN_B,
      ),
    ]);
    expect(negotiator).toBeUndefined();
    expect((await built).dictionaries).toEqual([]);
  });

  it('applies the uniform budget override to every class', async () => {
    const { provider, built } = createDictionaryParts({
      dictionaryBudgetBytes: 0,
    });
    await provider.build(corpusOf(chunkFleet()));
    expect((await built).dictionaries).toEqual([]);
  });

  it('drops assets whose bytes cannot be read', async () => {
    const fleet = chunkFleet();
    const broken: FrontendAsset = {
      url: `${REMOTES}@internal/plugin-c/static/broken.chunk.js`,
      packageName: '@internal/plugin-c',
      kind: 'sync-chunk',
      read: () => Promise.reject(new Error('gone')),
    };
    const { provider, built } = createDictionaryParts();
    await provider.build([fleet.syncA, fleet.syncB, broken]);
    const syncDictionary = dictionaryFor(
      (await built).dictionaries,
      'sync-chunk',
    );
    expect([...syncDictionary.bodies.keys()]).toEqual([
      fleet.syncA.url,
      fleet.syncB.url,
    ]);
  });

  it('negotiates dcz for offered dictionaries and falls through otherwise', async () => {
    const fleet = chunkFleet();
    const { provider, built } = createDictionaryParts();
    const negotiator = (await provider.build(corpusOf(fleet)))!;
    const { dictionaries } = await built;
    const entryDictionary = dictionaryFor(dictionaries, 'remote-entry');
    const syncDictionary = dictionaryFor(dictionaries, 'sync-chunk');

    // Offer → the dcz variant, carrying only the representation header.
    const variant = await negotiator({
      asset: fleet.entryA,
      headers: offerHeaders(entryDictionary.hash),
    });
    expect(variant).toBeDefined();
    expect(variant!.headers).toEqual({ 'Content-Encoding': 'dcz' });
    const { dictionaryDigest, zstdBody } = parseDczBody(variant!.body);
    expect(dictionaryDigest).toEqual(
      createHash('sha256').update(entryDictionary.raw).digest(),
    );
    expect(
      zlib
        .zstdDecompressSync(zstdBody, {
          dictionary: entryDictionary.raw,
        })
        .toString(),
    ).toBe(ENTRY_A);

    // Stale hash → fall through.
    expect(
      await negotiator({
        asset: fleet.entryA,
        headers: offerHeaders(computeDictionaryHash(Buffer.from('stale'))),
      }),
    ).toBeUndefined();
    // No offer → fall through.
    expect(
      await negotiator({
        asset: fleet.entryA,
        headers: { 'accept-encoding': 'gzip, dcz' },
      }),
    ).toBeUndefined();
    // Ranged request → fall through.
    expect(
      await negotiator({
        asset: fleet.entryA,
        headers: { ...offerHeaders(entryDictionary.hash), range: 'bytes=0-10' },
      }),
    ).toBeUndefined();
    // dcz not accepted (zero quality) → fall through.
    expect(
      await negotiator({
        asset: fleet.entryA,
        headers: {
          'accept-encoding': 'gzip, dcz;q=0',
          'available-dictionary': entryDictionary.hash,
        },
      }),
    ).toBeUndefined();
    // No Accept-Encoding header: any coding acceptable (RFC 9110 §12.5.3).
    expect(
      await negotiator({
        asset: fleet.entryA,
        headers: { 'available-dictionary': entryDictionary.hash },
      }),
    ).toBeDefined();
    // Uncovered kinds never negotiate, even offering a built dictionary.
    expect(
      await negotiator({
        asset: fleet.asyncA,
        headers: offerHeaders(syncDictionary.hash),
      }),
    ).toBeUndefined();
    expect(
      await negotiator({
        asset: fleet.cssA,
        headers: offerHeaders(syncDictionary.hash),
      }),
    ).toBeUndefined();
    // A covered asset with no body in the offered (wrong-class) dictionary.
    expect(
      await negotiator({
        asset: fleet.entryA,
        headers: offerHeaders(syncDictionary.hash),
      }),
    ).toBeUndefined();
  });

  it('computes unsampled members lazily, deduplicating concurrent requests', async () => {
    const fleet = chunkFleet();
    // gateSampleSize 1 samples only the first member of each class;
    // syncB stays untouched and computes on its first request.
    const { provider, built } = createDictionaryParts({ gateSampleSize: 1 });
    const negotiator = (await provider.build(corpusOf(fleet)))!;
    const { dictionaries } = await built;
    const syncDictionary = dictionaryFor(dictionaries, 'sync-chunk');
    expect(fleet.syncA.reads()).toBe(1);
    expect(fleet.syncB.reads()).toBe(1);

    const headers = offerHeaders(syncDictionary.hash);
    const [first, second] = await Promise.all([
      negotiator({ asset: fleet.syncB, headers }),
      negotiator({ asset: fleet.syncB, headers }),
    ]);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(second!.body.equals(first!.body)).toBe(true);
    // One build read plus one deduplicated lazy read.
    expect(fleet.syncB.reads()).toBe(2);
    // Cached from now on.
    const third = await negotiator({ asset: fleet.syncB, headers });
    expect(third!.body.equals(first!.body)).toBe(true);
    expect(fleet.syncB.reads()).toBe(2);
    // The lazily computed body round-trips against the dictionary.
    const { zstdBody } = parseDczBody(first!.body);
    expect(
      zlib
        .zstdDecompressSync(zstdBody, { dictionary: syncDictionary.raw })
        .toString(),
    ).toBe(`${modules}fetch("plugin://plugin-b/sync");`);
  });

  it('caches a negative outcome and declines forever', async () => {
    const fleet = chunkFleet();
    const tiny = fixtureAsset(
      `${REMOTES}${PLUGIN_B}/static/tiny.chunk.js`,
      'sync-chunk',
      'export default 1;',
      PLUGIN_B,
    );
    const { provider, built } = createDictionaryParts({ gateSampleSize: 1 });
    const negotiator = (await provider.build([
      fleet.syncA,
      fleet.syncB,
      tiny,
    ]))!;
    const syncDictionary = dictionaryFor(
      (await built).dictionaries,
      'sync-chunk',
    );
    const headers = offerHeaders(syncDictionary.hash);
    // The tiny member's dcz cannot beat its Brotli baseline: declined,
    // and the decline is cached.
    expect(await negotiator({ asset: tiny, headers })).toBeUndefined();
    expect(await negotiator({ asset: tiny, headers })).toBeUndefined();
    // One build read plus one lazy read; no re-computation afterwards.
    expect(tiny.reads()).toBe(2);
  });

  it('declines and retries after a read error', async () => {
    const fleet = chunkFleet();
    let attempts = 0;
    const flaky: FrontendAsset = {
      url: `${REMOTES}${PLUGIN_B}/static/flaky.chunk.js`,
      packageName: PLUGIN_B,
      kind: 'sync-chunk',
      read: () => {
        attempts += 1;
        if (attempts === 2) return Promise.reject(new Error('gone'));
        return Promise.resolve(
          Buffer.from(`${modules}fetch("plugin://plugin-b/flaky");`),
        );
      },
    };
    const { provider, built } = createDictionaryParts({ gateSampleSize: 1 });
    const negotiator = (await provider.build([fleet.syncA, flaky]))!;
    const syncDictionary = dictionaryFor(
      (await built).dictionaries,
      'sync-chunk',
    );
    const headers = offerHeaders(syncDictionary.hash);
    expect(attempts).toBe(1); // the build read
    // The lazy read fails: declined, and the entry resets.
    expect(await negotiator({ asset: flaky, headers })).toBeUndefined();
    expect(attempts).toBe(2);
    // The retry recomputes and wins.
    const body = await negotiator({ asset: flaky, headers });
    expect(body).toBeDefined();
    expect(attempts).toBe(3);
  });

  it('extrapolates the savings gate when the sample is smaller than the corpus', async () => {
    const bigMember = (name: string) =>
      fixtureAsset(
        `${REMOTES}${PLUGIN_A}/static/${name}.chunk.js`,
        'sync-chunk',
        `${modules}fetch("plugin://plugin-a/${name}");`,
        PLUGIN_A,
      );
    const tinyMember = (name: string) =>
      fixtureAsset(
        `${REMOTES}${PLUGIN_A}/static/${name}.chunk.js`,
        'sync-chunk',
        `export default "${name}";`,
        PLUGIN_A,
      );
    // Stride sample of 2 across 4 members takes indices 0 and 2.
    // Admits when the sampled members are the big shared ones.
    const admitting = createDictionaryParts({ gateSampleSize: 2 });
    await admitting.provider.build([
      bigMember('a'),
      tinyMember('a'),
      bigMember('b'),
      tinyMember('b'),
    ]);
    expect((await admitting.built).dictionaries.map(d => d.classes)).toEqual([
      ['sync-chunk'],
    ]);
    // Suppresses when the sampled members are the losers — even though
    // the full corpus would pay: the fail direction is suppression.
    const suppressing = createDictionaryParts({ gateSampleSize: 2 });
    const negotiator = await suppressing.provider.build([
      tinyMember('a'),
      bigMember('a'),
      tinyMember('b'),
      bigMember('b'),
    ]);
    expect(negotiator).toBeUndefined();
    expect((await suppressing.built).dictionaries).toEqual([]);
  });

  it('aborts classes over the corpus cap and reports diagnostics', async () => {
    const fleet = chunkFleet();
    const events: CompressionDictionaryDiagnostic[] = [];
    const { provider, built } = createDictionaryParts({
      maxCorpusBytes: 100,
      diagnostics: event => events.push(event),
    });
    const negotiator = await provider.build(corpusOf(fleet));
    expect(negotiator).toBeUndefined();
    expect((await built).dictionaries).toEqual([]);
    const aborts = events.filter(
      (
        event,
      ): event is Extract<
        CompressionDictionaryDiagnostic,
        { reason: 'corpus-cap' }
      > => event.type === 'class-aborted' && event.reason === 'corpus-cap',
    );
    expect(aborts.map(event => event.assetClass)).toEqual([
      'remote-entry',
      'expose-chunk',
      'sync-chunk',
    ]);
    for (const abort of aborts) {
      expect(abort.corpusBytes).toBeGreaterThan(abort.maxCorpusBytes);
      expect(abort.memberCount).toBe(1);
    }
  });

  it('builds deterministically across instances', async () => {
    const first = createDictionaryParts();
    const second = createDictionaryParts();
    await first.provider.build(corpusOf(chunkFleet()));
    await second.provider.build(corpusOf(chunkFleet()));
    const a = (await first.built).dictionaries;
    const b = (await second.built).dictionaries;
    expect(b.map(d => d.url)).toEqual(a.map(d => d.url));
    expect(b.map(d => d.hash)).toEqual(a.map(d => d.hash));
    expect(b.map(d => d.raw.length)).toEqual(a.map(d => d.raw.length));
  });
});
