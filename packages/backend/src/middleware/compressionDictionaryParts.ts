import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import zlib from 'node:zlib';

import { fastCoverSelect } from './compressionDictionaryFastCover';

/**
 * The dictionary core of the Compression Dictionary Transport
 * (RFC 9842) pipeline, shaped as the upstream variant-provider model:
 * a corpus of `FrontendAsset`s goes in through the provider's `build`,
 * and out come content-addressed per-class dictionaries, a negotiator
 * deciding dcz responses per request, and the `built` result the
 * serving shell uses for its own concerns (dictionary-file routes,
 * preload contributions). This module is designed to move verbatim
 * into the upstream plugin form: it knows nothing about Express, the
 * dynamic plugins root scan, or where dictionary files are mounted —
 * the serving shell (today `compressionDictionary.ts`, the fork's
 * service stand-in) owns those.
 *
 * One parametrized, fully precomputed algorithm covers every category
 * of JavaScript remote assets that is fetched on the critical path:
 *
 * - `remote-entry` — each plugin's declared public `remoteEntry.js`;
 * - `expose-chunk` — the `__federation_expose_*` chunk of every
 *   exposed remote module;
 * - `sync-chunk` — the chunks each `mf-manifest.json` lists under
 *   `exposes[].assets.js.sync`.
 *
 * The `async-chunk` and `css` kinds are carried by the corpus (the
 * serving shell lists them) but deliberately not covered yet: browsers
 * fetch no async chunks on a cold load, and including their (highly
 * shared) content would dilute the sync dictionary's budget — building
 * them is a deferred feature, and their bytes are therefore never
 * read. Asset categories are parameters of the same pipeline: corpus
 * caps, member-local fastCover dictionary construction within a byte
 * budget, and a sampled savings gate. One dictionary is emitted per
 * asset class, each with its own match pattern (RFC 9842 §2.2.3:
 * clients offer the longest matching pattern, so the patterns route
 * every URL deterministically). Nothing is added at runtime: there is
 * no lazy capture and no runtime-created dictionary.
 *
 * Dictionaries are built eagerly at startup (content-addressed URL and
 * hash, byte-identical across replicas), but their per-URL dcz bodies
 * are computed lazily on first request and cached — both the winning
 * body and the losing comparison are deterministic, so replicas agree.
 * The savings gate therefore samples the corpus instead of compressing
 * every member eagerly: with the sample at least as large as the
 * corpus it is the exact eager inequality; beyond it, per-member
 * savings are extrapolated with a margin that fails to suppression.
 */

/** The served URL space of the Module Federation remote assets. */
export const DYNAMIC_REMOTES_PATH_PREFIX =
  '/.backstage/dynamic-features/remotes/';

/** The default serving location of dictionary files. */
export const DICTIONARIES_PATH_PREFIX =
  '/.backstage/dynamic-features/dictionaries/';

// Matches both the content-hashed entry URLs served by
// hashedRemoteEntriesMiddleware and the literal fallback URL; the two
// wildcards are spec-legal URLPattern full wildcards (RFC 9842 §2.1.1).
const REMOTE_ENTRY_MATCH = `${DYNAMIC_REMOTES_PATH_PREFIX}*/remoteEntry*`;
const EXPOSE_CHUNK_MATCH = `${DYNAMIC_REMOTES_PATH_PREFIX}*/static/__federation_expose_*`;
const STATIC_CHUNK_MATCH = `${DYNAMIC_REMOTES_PATH_PREFIX}*/static/*`;

/**
 * The single `match-dest` every dictionary advertises (RFC 9842 §2.1.2).
 * CSS shares the `/static/` URL space with the covered JavaScript but is
 * never dictionary-compressed: restricting the offer to `script` requests
 * keeps `style` fetches free of `Available-Dictionary` and `dcb, dcz`
 * headers, so the applying stylesheet link reuses the preload's cache
 * entry instead of revalidating it. Destination-restricted matches take
 * precedence over unrestricted ones (§2.2.3), so every class must carry
 * the same restriction or the broad sync pattern would shadow the longer
 * expose pattern for script requests. Clients without destination
 * support treat the list as empty and match everything; worker and bare
 * `fetch()` destinations fall back to ordinary compression.
 */
const DICTIONARY_MATCH_DEST = 'script';

/**
 * The categories of JavaScript remote assets the pipeline covers. All
 * categories run through the same build and serving path; they differ
 * only by corpus cap, budget and `Use-As-Dictionary` match pattern.
 */
export type CompressionDictionaryAssetClass =
  'remote-entry' | 'expose-chunk' | 'sync-chunk';

/** Every asset kind the corpus can carry. */
export type FrontendAssetKind =
  CompressionDictionaryAssetClass | 'async-chunk' | 'css';

/** The asset classes the dictionary build covers, in build order. */
export const COVERED_ASSET_CLASSES: CompressionDictionaryAssetClass[] = [
  'remote-entry',
  'expose-chunk',
  'sync-chunk',
];

/**
 * Mirrors the upstream corpus type: one served frontend asset, its
 * bytes lazy — providers read them at build time, or lazily at request
 * time. Uncovered kinds are listed without ever being read.
 */
export interface FrontendAsset {
  /** Absolute served URL. */
  url: string;
  packageName: string;
  kind: FrontendAssetKind;
  /** Lazy bytes; a rejection means the asset serves normally. */
  read(): Promise<Buffer>;
}

/**
 * A dictionary emitted by the build. `bodies` is the lazy dcz store:
 * every covered URL starts untouched and is computed (zstd with the
 * dictionary, against its Brotli baseline) on first request, then
 * cached — won bodies serve forever, lost comparisons decline forever
 * (both outcomes are deterministic).
 */
export interface CompressionDictionary {
  /** Content-addressed serving path. */
  url: string;
  /** SHA-256 of the dictionary bytes, base64 (unpadded `Available-Dictionary` form). */
  hash: string;
  /** `Use-As-Dictionary` match pattern for the covered URLs. */
  match: string;
  /** `match-dest` Fetch destinations that may offer this dictionary. */
  matchDest: string;
  /** Asset classes whose members the dictionary was built from. */
  classes: CompressionDictionaryAssetClass[];
  raw: Buffer;
  brotli: Buffer;
  gzip: Buffer;
  bodies: LazyDczBodyStore;
}

/**
 * One corpus member's dcz body, computed on demand: `untouched` holds
 * the lazy read, `computing` deduplicates concurrent first requests,
 * `won` caches the body, `lost` caches the decline. A read or
 * compression error resets the entry to `untouched` — the next request
 * retries.
 */
export type LazyDczBody =
  | { status: 'untouched'; read: () => Promise<Buffer> }
  | { status: 'computing'; promise: Promise<Buffer | undefined> }
  | { status: 'won'; body: Buffer }
  | { status: 'lost' };

/** Per-dictionary dcz bodies keyed by corpus member URL. */
export type LazyDczBodyStore = Map<string, LazyDczBody>;

/**
 * Diagnostics for dictionary construction, reported through the
 * serving shell's sink: an aborted asset class contributes nothing
 * and serves its normal encoding — silently, without this event.
 */
export type CompressionDictionaryDiagnostic =
  | {
      type: 'class-aborted';
      assetClass: string;
      /** The per-class corpus cap was exceeded. */
      reason: 'corpus-cap';
      corpusBytes: number;
      maxCorpusBytes: number;
      memberCount: number;
    }
  | {
      type: 'class-aborted';
      assetClass: string;
      /** Two plugin installs claimed the same URL. */
      reason: 'ambiguous-url';
      memberCount: number;
    };

/** A served alternative representation of an asset. */
export interface FrontendAssetVariant {
  body: Buffer;
  /**
   * Representation headers only (Content-Encoding); the serving shell
   * owns Vary, cache policy and ETag.
   */
  headers: Record<string, string>;
}

/**
 * The request-time dcz decision: the serving shell resolves the
 * request to a corpus asset and hands over the raw headers; undefined
 * falls through to normal serving.
 */
export type FrontendAssetNegotiator = (req: {
  asset: FrontendAsset;
  headers: IncomingHttpHeaders;
}) => Promise<FrontendAssetVariant | undefined>;

/** The provider the serving shell registers for corpus builds. */
export interface FrontendAssetVariantProvider {
  /**
   * Called once, when the corpus is final. Returns the negotiator for
   * the serving path, or undefined for no request-path participation —
   * nothing was built. A thrown build fail-opens the same way.
   */
  build(assets: FrontendAsset[]): Promise<FrontendAssetNegotiator | undefined>;
}

/** Build parameters of the dictionary core. */
export interface DictionaryPartsOptions {
  /** Uniform raw-byte budget override; otherwise each class has its own cap. */
  dictionaryBudgetBytes?: number;
  /** zstd compression level for dcz bodies. Default 14. */
  bodyCompressionLevel?: number;
  /**
   * Composes a dictionary's served URL from its file name — the
   * serving shell owns where dictionary files are mounted. Default:
   * `/.backstage/dynamic-features/dictionaries/<name>`.
   */
  dictionaryUrlFor?: (name: string) => string;
  /**
   * Per-class corpus byte cap for dictionary construction. A class
   * whose corpus exceeds it contributes nothing (an aborted class
   * serves its normal encoding, reported as a diagnostic). Bounds
   * construction memory; lazy bodies make the cap independent of
   * codec cost. Default 256 MiB (~1200 plugins at ~210 KB/entry).
   */
  maxCorpusBytes?: number;
  /**
   * Number of corpus members sampled per class for the savings gate.
   * At or above the class's member count the gate is the exact eager
   * inequality; below it, per-member savings are extrapolated with a
   * 20% margin — both directions fail to suppression. Default 32.
   */
  gateSampleSize?: number;
  /** Diagnostic sink for aborted classes. */
  diagnostics?: (event: CompressionDictionaryDiagnostic) => void;
}

/** The settled build result the serving shell awaits. */
export interface BuiltDictionaries {
  dictionaries: CompressionDictionary[];
}

export interface DictionaryParts {
  provider: FrontendAssetVariantProvider;
  built: Promise<BuiltDictionaries>;
}

/**
 * SHA-256 of the dictionary bytes, base64-encoded — the unpadded form of the
 * `Available-Dictionary` request header value.
 */
export function computeDictionaryHash(dictionary: Buffer): string {
  return createHash('sha256').update(dictionary).digest('base64');
}

/**
 * Browsers pad `Available-Dictionary` with `:` characters at randomized
 * positions (anti-fingerprinting); strip them before comparing.
 */
export function normalizeDictionaryHash(value: string): string {
  return value.replaceAll(':', '');
}

/** RFC 9842 §5 dcz stream magic (zstd skippable frame, little-endian). */
const DCZ_MAGIC = Buffer.from([0x5e, 0x2a, 0x4d, 0x18, 0x20, 0x00, 0x00, 0x00]);

/**
 * RFC 9842 §5 (dcz): the response body is a 40-byte fixed header followed
 * by a zstd stream compressed with the external dictionary. The header is a
 * zstd skippable frame (little-endian magic 0x184d2a5e, length 0x20)
 * carrying the raw 32-byte SHA-256 digest of the dictionary, letting the
 * client confirm the dictionary it offered is the one that was used.
 */
function buildDczBody(zstdBody: Buffer, dictionaryDigest: Buffer): Buffer {
  return Buffer.concat([DCZ_MAGIC, dictionaryDigest, zstdBody]);
}

/**
 * Splits a dcz response body (RFC 9842 §5) into its 32-byte dictionary
 * digest and the zstd stream; validates the skippable-frame magic.
 */
export function parseDczBody(body: Buffer): {
  dictionaryDigest: Buffer;
  zstdBody: Buffer;
} {
  if (body.length < 40 || !body.subarray(0, 8).equals(DCZ_MAGIC)) {
    throw new Error('not a dcz stream: bad skippable-frame header');
  }
  return {
    dictionaryDigest: body.subarray(8, 40),
    zstdBody: body.subarray(40),
  };
}

/**
 * The Brotli baseline every dcz body must beat: the wire encoding the
 * request would otherwise get. Async through the threadpool — the
 * request path must never block the event loop.
 */
function brotliBaseline(bytes: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zlib.brotliCompress(
      bytes,
      { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } },
      (error, result) => (error ? reject(error) : resolve(result)),
    );
  });
}

/** zstd with an external dictionary, async through the threadpool. */
function zstdWithDictionary(
  bytes: Buffer,
  dictionary: Buffer,
  compressionLevel: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zlib.zstdCompress(
      bytes,
      {
        dictionary,
        params: {
          [zlib.constants.ZSTD_c_compressionLevel]: compressionLevel,
        },
      },
      (error, result) => (error ? reject(error) : resolve(result)),
    );
  });
}

/**
 * Per-class corpus cap. A class whose members exceed the cap
 * contributes nothing at all: an incomplete corpus could build a
 * dictionary that pays for the wrong URLs.
 */
const DEFAULT_MAX_CORPUS_BYTES = 256 * 1024 * 1024;
const DEFAULT_GATE_SAMPLE_SIZE = 32;

// These cap raw bytes, not the Brotli-encoded download. Longer fastCover
// windows retain useful matches with substantially less dictionary material.
const DICTIONARY_BUDGET_BYTES = {
  'remote-entry': 320 * 1024,
  'expose-chunk': 32 * 1024,
  'sync-chunk': 144 * 1024,
} satisfies Record<CompressionDictionaryAssetClass, number>;
const DEFAULT_BODY_COMPRESSION_LEVEL = 14;

interface DictionaryBuildOptions {
  budgetBytes: number;
  bodyCompressionLevel: number;
  gateSampleSize: number;
}

function matchPatternFor(assetClass: CompressionDictionaryAssetClass): string {
  if (assetClass === 'remote-entry') return REMOTE_ENTRY_MATCH;
  if (assetClass === 'expose-chunk') return EXPOSE_CHUNK_MATCH;
  return STATIC_CHUNK_MATCH;
}

function dictionaryNameFor(classes: CompressionDictionaryAssetClass[]): string {
  if (classes.length === 1) return classes[0];
  return 'remotes';
}

/** One corpus member: its bytes for construction, its lazy read for request-time dcz bodies. */
interface CorpusMember {
  bytes: Buffer;
  read: () => Promise<Buffer>;
}

/**
 * The sampled savings gate: compress a stride sample of the corpus
 * (spread across scan order, never a prefix) and decide admission.
 * With the sample at least as large as the corpus this is the exact
 * eager inequality — the dictionary pays when its own wire cost plus
 * the sample's first-load bytes stay under the sample's Brotli
 * baseline. Beyond the sample, per-member savings are extrapolated
 * with a 20% margin; both directions fail to suppression. Sampled
 * members seed the lazy body store with their (deterministic) won or
 * lost outcome; the rest stay untouched for first-request computation.
 */
async function sampledSavingsGate(
  members: Map<string, CorpusMember>,
  raw: Buffer,
  digest: Buffer,
  dictionaryBrotliBytes: number,
  options: DictionaryBuildOptions,
): Promise<LazyDczBodyStore | undefined> {
  const memberList = [...members];
  const sampleSize = Math.max(
    1,
    Math.min(options.gateSampleSize, memberList.length),
  );
  const sampleIndices = new Set<number>();
  for (let i = 0; i < sampleSize; i++) {
    sampleIndices.add(Math.floor((i * memberList.length) / sampleSize));
  }

  const store: LazyDczBodyStore = new Map();
  const sampled: Array<[string, Buffer]> = [];
  for (const [index, [url, member]] of memberList.entries()) {
    if (sampleIndices.has(index)) {
      sampled.push([url, member.bytes]);
    } else {
      store.set(url, { status: 'untouched', read: member.read });
    }
  }

  const samples = await Promise.all(
    sampled.map(async ([, bytes]) => {
      const baseline = await brotliBaseline(bytes);
      const dcz = buildDczBody(
        await zstdWithDictionary(bytes, raw, options.bodyCompressionLevel),
        digest,
      );
      return { baseline: baseline.length, dcz };
    }),
  );
  let sampleBaselineBytes = 0;
  let sampleFirstLoadBytes = 0;
  for (const [index, { baseline, dcz }] of samples.entries()) {
    sampleBaselineBytes += baseline;
    sampleFirstLoadBytes += Math.min(dcz.length, baseline);
    store.set(
      sampled[index][0],
      dcz.length < baseline ? { status: 'won', body: dcz } : { status: 'lost' },
    );
  }

  const admits =
    sampleSize >= memberList.length
      ? dictionaryBrotliBytes + sampleFirstLoadBytes < sampleBaselineBytes
      : (sampleBaselineBytes - sampleFirstLoadBytes) *
          (memberList.length / sampleSize) >
        dictionaryBrotliBytes * 1.2;
  return admits ? store : undefined;
}

/**
 * The dictionary construction step shared by every asset class:
 * raw dictionary bytes under the class budget,
 * then the sampled savings gate and the lazy per-URL body store.
 */
async function buildDictionary(
  members: Map<string, CorpusMember>,
  classes: CompressionDictionaryAssetClass[],
  options: DictionaryBuildOptions,
  dictionaryUrlFor: (name: string) => string,
): Promise<CompressionDictionary | undefined> {
  if (members.size < 2) return undefined;

  const raw = fastCoverSelect(
    new Map([...members].map(([url, member]) => [url, member.bytes])),
    options.budgetBytes,
  );
  if (!raw) return undefined;
  // Node's encoder detects formatted Zstd dictionaries by magic. CDT always
  // uses raw bytes, so do not feed an ambiguous prefix to the encoder.
  if (raw.length < 8 || raw.readUInt32LE(0) === 0xec30a437) return undefined;

  const brotli = zlib.brotliCompressSync(raw, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
  });
  const digest = createHash('sha256').update(raw).digest();
  const bodies = await sampledSavingsGate(
    members,
    raw,
    digest,
    brotli.length,
    options,
  );
  if (!bodies) return undefined;

  return {
    url: dictionaryUrlFor(
      `${dictionaryNameFor(classes)}-${digest.toString('hex')}.dat`,
    ),
    hash: digest.toString('base64'),
    match: matchPatternFor(classes[0]),
    matchDest: DICTIONARY_MATCH_DEST,
    classes,
    raw,
    brotli,
    gzip: zlib.gzipSync(raw),
    bodies,
  };
}

function isCoveredAsset(
  asset: FrontendAsset,
): asset is FrontendAsset & { kind: CompressionDictionaryAssetClass } {
  return (COVERED_ASSET_CLASSES as string[]).includes(asset.kind);
}

/**
 * The build step: covered-class corpus read (lazy per-asset reads, in
 * parallel — an unreadable asset serves normally), per-class corpus
 * caps with first-wins URL deduplication, then one dictionary per
 * present class in `COVERED_ASSET_CLASSES` order. The async-chunk and
 * css kinds are filtered out before any read happens: uncovered kinds
 * are listed, never read.
 */
async function buildClassDictionaries(
  corpus: FrontendAsset[],
  options: {
    dictionaryBudgetBytes?: number;
    bodyCompressionLevel: number;
    gateSampleSize: number;
    maxCorpusBytes: number;
    dictionaryUrlFor: (name: string) => string;
    diagnostics?: (event: CompressionDictionaryDiagnostic) => void;
  },
): Promise<CompressionDictionary[]> {
  const selected = corpus.filter(isCoveredAsset);
  const reads = await Promise.all(
    selected.map(asset =>
      asset.read().then(
        bytes => ({ asset, bytes }),
        () => undefined,
      ),
    ),
  );

  const members = new Map<
    CompressionDictionaryAssetClass,
    Map<string, CorpusMember>
  >();
  const classBytes = new Map<CompressionDictionaryAssetClass, number>();
  const abortedClasses = new Set<CompressionDictionaryAssetClass>();
  for (const member of reads) {
    if (!member) continue;
    const assetClass = member.asset.kind;
    if (abortedClasses.has(assetClass)) continue;
    const classMembers =
      members.get(assetClass) ?? new Map<string, CorpusMember>();
    // A duplicate corpus URL keeps its first member.
    if (classMembers.has(member.asset.url)) continue;
    const bytes = classBytes.get(assetClass) ?? 0;
    if (bytes + member.bytes.length > options.maxCorpusBytes) {
      abortedClasses.add(assetClass);
      options.diagnostics?.({
        type: 'class-aborted',
        assetClass,
        reason: 'corpus-cap',
        corpusBytes: bytes + member.bytes.length,
        maxCorpusBytes: options.maxCorpusBytes,
        memberCount: classMembers.size + 1,
      });
      classMembers.clear();
      continue;
    }
    classMembers.set(member.asset.url, {
      bytes: member.bytes,
      read: member.asset.read,
    });
    members.set(assetClass, classMembers);
    classBytes.set(assetClass, bytes + member.bytes.length);
  }

  // One dictionary per asset class. Each class has its own match pattern,
  // and RFC 9842 §2.2.3 makes clients offer the longest matching pattern,
  // so expose URLs route to the expose dictionary and the remaining static
  // URLs to the sync dictionary deterministically.
  const built = await Promise.all(
    COVERED_ASSET_CLASSES.filter(
      assetClass => (members.get(assetClass)?.size ?? 0) > 0,
    ).map(assetClass =>
      buildDictionary(
        members.get(assetClass) ?? new Map<string, CorpusMember>(),
        [assetClass],
        {
          bodyCompressionLevel: options.bodyCompressionLevel,
          gateSampleSize: options.gateSampleSize,
          budgetBytes:
            options.dictionaryBudgetBytes ??
            DICTIONARY_BUDGET_BYTES[assetClass],
        },
        options.dictionaryUrlFor,
      ),
    ),
  );
  return built.filter(
    (dictionary): dictionary is CompressionDictionary =>
      dictionary !== undefined,
  );
}

/**
 * RFC 9842 §2.2: the client sends a single Available-Dictionary hash for
 * its best matching dictionary (longest match wins, §2.2.3). Ranged
 * requests, and clients that do not accept dcz, never get one.
 */
function offeredDictionaryHash(
  headers: IncomingHttpHeaders,
): string | undefined {
  const header = headers['available-dictionary'];
  if (typeof header !== 'string' || headers.range !== undefined) {
    return undefined;
  }
  if (!acceptsDcz(headers)) return undefined;
  return normalizeDictionaryHash(header);
}

/**
 * Whether the request's Accept-Encoding accepts dcz: the header must
 * name dcz with a non-zero quality, or carry the `*` wildcard; an
 * absent or empty header accepts any coding (RFC 9110 §12.5.3).
 */
function acceptsDcz(headers: IncomingHttpHeaders): boolean {
  const raw = headers['accept-encoding'];
  const value = Array.isArray(raw) ? raw.join(',') : raw;
  if (!value) return true;
  let namedQuality: number | undefined;
  let wildcardQuality: number | undefined;
  for (const entry of value.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const semicolon = trimmed.indexOf(';');
    const token = (
      semicolon === -1 ? trimmed : trimmed.slice(0, semicolon)
    ).trim();
    if (!token) continue;
    let quality = 1;
    if (semicolon !== -1) {
      const match = /q=([0-9.]+)/i.exec(trimmed.slice(semicolon + 1));
      if (match) quality = Number.parseFloat(match[1]);
    }
    if (token === 'dcz') namedQuality = quality;
    else if (token === '*') wildcardQuality = quality;
  }
  return (namedQuality ?? wildcardQuality ?? 0) > 0;
}

/**
 * One member's dcz body, computed on first request and cached: a `won`
 * body serves forever, a `lost` comparison declines forever (both
 * deterministic, so replicas agree), and a read or compression error
 * declines only the failing request — the entry resets to `untouched`
 * and the next request retries.
 */
function resolveDczBody(
  dictionary: CompressionDictionary,
  url: string,
  bodyCompressionLevel: number,
): Promise<Buffer | undefined> {
  const entry = dictionary.bodies.get(url);
  // Absent key (uncovered URLs and kinds): decline immediately.
  if (!entry) return Promise.resolve(undefined);
  if (entry.status === 'won') return Promise.resolve(entry.body);
  if (entry.status === 'lost') return Promise.resolve(undefined);
  if (entry.status === 'computing') return entry.promise;
  const promise = (async () => {
    const bytes = await entry.read();
    const baseline = await brotliBaseline(bytes);
    const dcz = buildDczBody(
      await zstdWithDictionary(bytes, dictionary.raw, bodyCompressionLevel),
      Buffer.from(dictionary.hash, 'base64'),
    );
    const wins = dcz.length < baseline.length;
    dictionary.bodies.set(
      url,
      wins ? { status: 'won', body: dcz } : { status: 'lost' },
    );
    return wins ? dcz : undefined;
  })().catch(() => {
    // Fail-open for this request; a later request retries.
    dictionary.bodies.set(url, { status: 'untouched', read: entry.read });
    return undefined;
  });
  dictionary.bodies.set(url, { status: 'computing', promise });
  return promise;
}

/**
 * The dcz decision for one request (RFC 9842): the offered dictionary
 * hash — normalized of its anti-fingerprinting padding — must match a
 * built dictionary covering the requested asset; anything else falls
 * through to normal serving (a stale hash, an uncovered URL, an
 * uncovered kind, or a lazy computation that does not pay). The
 * variant carries only the representation headers — the serving shell
 * owns Vary, cache policy and ETag.
 */
function dczNegotiator(
  dictionaries: CompressionDictionary[],
  bodyCompressionLevel: number,
): FrontendAssetNegotiator {
  return async ({ asset, headers }) => {
    const offered = offeredDictionaryHash(headers);
    if (!offered) return undefined;
    const dictionary = dictionaries.find(
      candidate => candidate.hash === offered,
    );
    if (!dictionary) return undefined;
    const body = await resolveDczBody(
      dictionary,
      asset.url,
      bodyCompressionLevel,
    );
    if (!body) return undefined;
    return { body, headers: { 'Content-Encoding': 'dcz' } };
  };
}

/**
 * Creates the dictionary parts: the variant provider consuming a
 * corpus, and the `built` promise the serving shell awaits for its own
 * concerns (dictionary-file serving, preload contributions). Both
 * always settle: a failed or empty build fail-opens to no dictionaries
 * — normal serving throughout.
 */
export function createDictionaryParts(
  options: DictionaryPartsOptions = {},
): DictionaryParts {
  let resolveBuilt!: (build: BuiltDictionaries) => void;
  const built = new Promise<BuiltDictionaries>(resolve => {
    resolveBuilt = resolve;
  });
  const dictionaryUrlFor =
    options.dictionaryUrlFor ?? (name => `${DICTIONARIES_PATH_PREFIX}${name}`);
  const bodyCompressionLevel =
    options.bodyCompressionLevel ?? DEFAULT_BODY_COMPRESSION_LEVEL;

  const provider: FrontendAssetVariantProvider = {
    async build(corpus) {
      let dictionaries: CompressionDictionary[] = [];
      try {
        dictionaries = await buildClassDictionaries(corpus, {
          dictionaryBudgetBytes: options.dictionaryBudgetBytes,
          bodyCompressionLevel,
          gateSampleSize: options.gateSampleSize ?? DEFAULT_GATE_SAMPLE_SIZE,
          maxCorpusBytes: options.maxCorpusBytes ?? DEFAULT_MAX_CORPUS_BYTES,
          dictionaryUrlFor,
          diagnostics: options.diagnostics,
        });
      } catch {
        // Fail-open: the serving shell awaits `built`, and every
        // covered asset serves normally.
        dictionaries = [];
      }
      resolveBuilt({ dictionaries });
      return dictionaries.length > 0
        ? dczNegotiator(dictionaries, bodyCompressionLevel)
        : undefined;
    },
  };
  return { provider, built };
}
