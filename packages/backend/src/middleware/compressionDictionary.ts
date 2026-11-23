import type { Request, RequestHandler, Response } from 'express';

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  addPreloadGates,
  PRELOAD_GATE_EXPOSE_CHUNKS,
  PRELOAD_GATE_SNAPSHOT,
  PRELOAD_GATE_STATIC_CHUNKS,
} from '../modules/dynamicFeaturesPreload/contributions';
import { hashedRemoteEntryName } from '../modules/dynamicFeaturesPreload/remoteEntryHash';
import { DYNAMIC_REMOTES_STATIC_CACHE_CONTROL } from './dynamicRemotesStaticCache';

/**
 * Compression Dictionary Transport (Chrome 130+, Firefox 162+) for the Module
 * Federation remote assets under `/.backstage/dynamic-features/remotes/`.
 *
 * One parametrized, fully precomputed server-side algorithm covers every
 * category of JavaScript remote assets that is fetched on the critical
 * path:
 *
 * - `remote-entry` — each plugin's declared public `remoteEntry.js`;
 * - `expose-chunk` — the `__federation_expose_*` chunk of every exposed
 *   remote module;
 * - `sync-chunk` — the chunks each `mf-manifest.json` lists under
 *   `exposes[].assets.js.sync`.
 *
 * The `assets.js.async` chunks are deliberately not covered: browsers fetch
 * none of them on a cold load, and including their (highly-shared) content
 * would dilute the sync dictionary's budget. Async requests still offer the
 * static dictionary — the offer is simply declined and they serve normally.
 *
 * Asset categories are parameters of the same pipeline: corpus scan with
 * per-class caps, content-defined-chunking dictionary construction within a
 * byte budget, and precomputed dcz bodies that are stored only where they
 * beat the file's normal Brotli encoding. One dictionary is emitted per
 * asset class, each with its own match pattern (RFC 9842 §2.2.3: clients
 * offer the longest matching pattern, so the patterns route every URL
 * deterministically). Each emitted dictionary is content-addressed,
 * bounded, advertised through a document Link preload, and only served when
 * it pays for itself. Nothing is added at runtime: there is no lazy capture
 * and no runtime-created dictionary.
 *
 * Normal serving remains available if the client has no matching dictionary.
 * The direct responses below run before the downstream HTTP middleware.
 * Note: a dynamic plugin that fully replaces `core.rootHttpRouter` (via
 * `ENABLE_CORE_ROOTHTTPROUTER_OVERRIDE`) must re-include this middleware to
 * keep the same behavior.
 */

const DYNAMIC_REMOTES_PATH_PREFIX = '/.backstage/dynamic-features/remotes/';
const REMOTE_ENTRY_FILENAME = 'remoteEntry.js';
// Matches both the content-hashed entry URLs served by
// hashedRemoteEntriesMiddleware and the literal fallback URL; the two
// wildcards are spec-legal URLPattern full wildcards (RFC 9842 §2.1.1).
const REMOTE_ENTRY_MATCH = `${DYNAMIC_REMOTES_PATH_PREFIX}*/remoteEntry*`;
const HASHED_REMOTE_ENTRY_PATTERN = /\/remoteEntry\.[0-9a-f]{16}\.js$/;
const EXPOSE_CHUNK_MATCH = `${DYNAMIC_REMOTES_PATH_PREFIX}*/static/__federation_expose_*`;
const STATIC_CHUNK_MATCH = `${DYNAMIC_REMOTES_PATH_PREFIX}*/static/*`;

const DICTIONARIES_PATH_PREFIX = '/.backstage/dynamic-features/dictionaries/';
const DICTIONARY_CACHE_CONTROL = 'public, max-age=31536000, immutable';

const VARY = 'Accept-Encoding, Available-Dictionary';

/** Largest single corpus member. */
const MAX_CORPUS_FILE_BYTES = 4 * 1024 * 1024;

/**
 * Corpus byte caps per asset class. A class whose members exceed its cap
 * (or that sees the same URL from two different plugin installs — an
 * ambiguous corpus) contributes nothing at all: an incomplete corpus could
 * build a dictionary that pays for the wrong URLs.
 */
const MAX_CORPUS_BYTES_PER_CLASS = {
  'remote-entry': 32 * 1024 * 1024,
  'expose-chunk': 32 * 1024 * 1024,
  'sync-chunk': 32 * 1024 * 1024,
} satisfies Record<CompressionDictionaryAssetClass, number>;

// Per-class dictionary budget defaults, tuned on an 80-plugin fleet:
// the entry class compresses the MF-runtime substrate every entry
// bundles and pays up to ~2 MiB, the expose class's few diverse bytes
// barely pay at all, and the sync class pays to ~1 MiB.
const DEFAULT_DICTIONARY_BUDGET_BYTES_BY_ASSET_CLASS = {
  'remote-entry': 1536 * 1024,
  'expose-chunk': 128 * 1024,
  'sync-chunk': 512 * 1024,
} satisfies Record<CompressionDictionaryAssetClass, number>;
const DEFAULT_TARGET_BLOCK_SIZE = 1024;
/**
 * Blocks shared by more members rank first regardless; single-member
 * blocks may claim leftover budget — they still compress the one member
 * that contains them.
 */
const DEFAULT_MIN_SHARED_MEMBERS = 1;
const DEFAULT_BODY_COMPRESSION_LEVEL = 14;

/**
 * The categories of JavaScript remote assets the pipeline covers. All
 * categories run through the same scan, dictionary builder and serving
 * path; they differ only by include predicate, corpus cap and
 * `Use-As-Dictionary` match pattern.
 */
export type CompressionDictionaryAssetClass =
  'remote-entry' | 'expose-chunk' | 'sync-chunk';

const ASSET_CLASSES: CompressionDictionaryAssetClass[] = [
  'remote-entry',
  'expose-chunk',
  'sync-chunk',
];

const DEFAULT_ASSET_CLASSES: CompressionDictionaryAssetClass[] = [
  'remote-entry',
  'expose-chunk',
  'sync-chunk',
];

export interface CompressionDictionaryMiddlewareOptions {
  /**
   * Asset categories included in dictionary construction. Default: every
   * category (`remote-entry`, `expose-chunk`, `sync-chunk`).
   */
  assetClasses?: CompressionDictionaryAssetClass[];
  /**
   * Uniform override of the per-class budget defaults. Default: 1536 KiB
   * for `remote-entry`, 128 KiB for `expose-chunk`, 512 KiB for
   * `sync-chunk`.
   */
  dictionaryBudgetBytes?: number;
  /** Content-defined chunking target block size. Default 1024. */
  targetBlockSize?: number;
  /**
   * Minimum number of corpus members a block must appear in to enter the
   * dictionary. Default 1 — blocks shared by more members always rank first,
   * and leftover budget is measured to pay off on single-member blocks too.
   */
  minSharedMembers?: number;
  /** zstd compression level for precomputed dcz bodies. Default 14. */
  bodyCompressionLevel?: number;
  /**
   * Directory containing the installed dynamic plugins (the
   * `dynamicPlugins.rootDirectory` value). Used to build the dictionaries at
   * startup.
   */
  pluginsRootDirectory?: string;
}

/**
 * A dictionary emitted at startup by the unified pipeline. `bodies` holds a
 * precomputed dcz response per covered URL — only where it is smaller than
 * the file's normal Brotli encoding.
 */
export interface CompressionDictionary {
  /** Content-addressed serving path. */
  url: string;
  /** SHA-256 of the dictionary bytes, base64 (unpadded `Available-Dictionary` form). */
  hash: string;
  /** `Use-As-Dictionary` match pattern for the covered URLs. */
  match: string;
  /** Asset classes whose members the dictionary was built from. */
  classes: CompressionDictionaryAssetClass[];
  raw: Buffer;
  brotli: Buffer;
  gzip: Buffer;
  bodies: Map<string, Buffer>;
}

/** Result of the dynamic plugins root scan. */
export interface PluginsRootScan {
  dictionaries: CompressionDictionary[];
}

interface DictionaryBuildOptions {
  budgetBytes: number;
  targetBlockSize: number;
  minSharedMembers: number;
  bodyCompressionLevel: number;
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

// A rolling gear hash gives content-defined boundaries that resynchronize
// after local changes, e.g. an entry's embedded plugin name changing length.
const gear = Array.from({ length: 256 }, (_, byte) => {
  let hash = Math.imul(byte + 1, 0x9e3779b1);
  hash = Math.imul(hash ^ (hash >>> 16), 0x21f0aaad);
  return hash ^ (hash >>> 15);
});

function matchPatternFor(assetClass: CompressionDictionaryAssetClass): string {
  if (assetClass === 'remote-entry') return REMOTE_ENTRY_MATCH;
  if (assetClass === 'expose-chunk') return EXPOSE_CHUNK_MATCH;
  return STATIC_CHUNK_MATCH;
}

/**
 * Cache policy for dictionary-compressed entry responses: hashed entry
 * URLs are content-addressed and cache immutable (matching
 * hashedRemoteEntriesMiddleware); the literal fallback entry URL keeps
 * revalidating.
 */
function entryCacheControl(urlPath: string): string {
  return HASHED_REMOTE_ENTRY_PATTERN.test(urlPath)
    ? 'public, max-age=31536000, immutable'
    : 'public, max-age=0';
}

function dictionaryNameFor(classes: CompressionDictionaryAssetClass[]): string {
  if (classes.length === 1) return classes[0];
  return 'remotes';
}

interface CorpusBlock {
  bytes: Buffer;
  order: number;
  memberCount: number;
  lastMember: number;
}

/**
 * Content-defined chunking of the corpus: a rolling gear hash gives
 * boundaries that resynchronize after local changes, e.g. an entry's
 * embedded plugin name changing length. Latin-1 keeps block keys
 * byte-exact, including non-ASCII plugin sources.
 */
function chunkCorpus(
  members: Map<string, Buffer>,
  targetBlockSize: number,
): Map<string, CorpusBlock> {
  const blocks = new Map<string, CorpusBlock>();
  for (const [member, bytes] of [...members.values()].entries()) {
    let hash = 0;
    let start = 0;
    for (let end = 1; end <= bytes.length; end++) {
      hash = (hash << 1) + gear[bytes[end - 1]];
      const length = end - start;
      if (
        end < bytes.length &&
        (length < targetBlockSize / 4 ||
          (length < 4 * targetBlockSize &&
            (hash & (targetBlockSize - 1)) !== 0))
      ) {
        continue;
      }
      const block = bytes.subarray(start, end);
      const key = block.toString('latin1');
      const existing = blocks.get(key);
      if (!existing) {
        blocks.set(key, {
          bytes: block,
          order: blocks.size,
          memberCount: 1,
          lastMember: member,
        });
      } else if (existing.lastMember !== member) {
        existing.memberCount++;
        existing.lastMember = member;
      }
      start = end;
      hash = 0;
    }
  }
  return blocks;
}

/**
 * Precomputed dcz bodies, stored only where they beat the file's normal
 * Brotli encoding (quality 4), plus the first-load accounting for the
 * savings gate.
 */
function precomputeDczBodies(
  members: Map<string, Buffer>,
  dictionary: Buffer,
  digest: Buffer,
  bodyCompressionLevel: number,
): {
  bodies: Map<string, Buffer>;
  firstLoadBytes: number;
  baselineBytes: number;
} {
  const bodies = new Map<string, Buffer>();
  let firstLoadBytes = 0;
  let baselineBytes = 0;
  for (const [url, bytes] of members) {
    const baseline = zlib.brotliCompressSync(bytes, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
    }).length;
    const dcz = buildDczBody(
      zlib.zstdCompressSync(bytes, {
        dictionary,
        params: {
          [zlib.constants.ZSTD_c_compressionLevel]: bodyCompressionLevel,
        },
      }),
      digest,
    );
    if (dcz.length < baseline) bodies.set(url, dcz);
    firstLoadBytes += Math.min(dcz.length, baseline);
    baselineBytes += baseline;
  }
  return { bodies, firstLoadBytes, baselineBytes };
}

/**
 * The dictionary construction step shared by every asset class and partition:
 * content-defined chunking of the corpus, block ranking by the number of
 * distinct members containing each block, budget-constrained selection
 * restored to source order (to preserve long zstd matches), then precomputed
 * dcz bodies and the first-load savings gate.
 */
function buildDictionary(
  members: Map<string, Buffer>,
  classes: CompressionDictionaryAssetClass[],
  options: DictionaryBuildOptions,
): CompressionDictionary | undefined {
  if (members.size < 2) return undefined;

  let size = 0;
  // Give blocks shared by more members first claim on the budget, then
  // restore source order to preserve long matches across adjacent blocks.
  const selected = [...chunkCorpus(members, options.targetBlockSize).values()]
    .filter(block => block.memberCount >= options.minSharedMembers)
    .sort((a, b) => b.memberCount - a.memberCount || a.order - b.order)
    .filter(block => {
      if (size + block.bytes.length > options.budgetBytes) return false;
      size += block.bytes.length;
      return true;
    })
    .sort((a, b) => a.order - b.order);
  const raw = Buffer.concat(
    selected.map(block => block.bytes),
    size,
  );
  // Node's encoder detects formatted Zstd dictionaries by magic. CDT always
  // uses raw bytes, so do not feed an ambiguous prefix to the encoder.
  if (raw.length < 8 || raw.readUInt32LE(0) === 0xec30a437) return undefined;

  const brotli = zlib.brotliCompressSync(raw, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
  });
  const digest = createHash('sha256').update(raw).digest();
  const { bodies, firstLoadBytes, baselineBytes } = precomputeDczBodies(
    members,
    raw,
    digest,
    options.bodyCompressionLevel,
  );
  if (brotli.length + firstLoadBytes >= baselineBytes) return undefined;

  return {
    url: `${DICTIONARIES_PATH_PREFIX}${dictionaryNameFor(classes)}-${digest.toString('hex')}.dat`,
    hash: digest.toString('base64'),
    match: matchPatternFor(classes[0]),
    classes,
    raw,
    brotli,
    gzip: zlib.gzipSync(raw),
    bodies,
  };
}

interface MfManifest {
  name?: string;
  exposes?: {
    name?: string;
    assets?: { js?: { sync?: unknown } };
  }[];
  metaData?: { remoteEntry?: { name?: string; path?: string } };
}

async function readJson(filePath: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return undefined;
  }
}

async function readCorpusFile(filePath: string): Promise<Buffer | undefined> {
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.size > MAX_CORPUS_FILE_BYTES) return undefined;
    return await fs.readFile(filePath);
  } catch {
    // Unreadable assets serve normally.
    return undefined;
  }
}

function isFrontendPackage(pkg: {
  name?: string;
  main?: string;
  backstage?: { role?: string };
}): boolean {
  return (
    typeof pkg.main === 'string' &&
    [
      'frontend-plugin',
      'frontend-plugin-module',
      'frontend-dynamic-container',
    ].includes(pkg.backstage?.role ?? '')
  );
}

/**
 * The manifest shape that gates the entry corpus member. Chunks are
 * scanned regardless — the two lists are independent.
 */
function declaresRemoteEntry(manifest: MfManifest): boolean {
  const remote = manifest.metaData?.remoteEntry;
  return (
    typeof manifest.name === 'string' &&
    !!manifest.name &&
    Array.isArray(manifest.exposes) &&
    manifest.exposes.every(exposure => typeof exposure?.name === 'string') &&
    remote?.name === REMOTE_ENTRY_FILENAME &&
    !remote.path
  );
}

interface ScannedAsset {
  assetClass: CompressionDictionaryAssetClass;
  url: string;
  bytes: Buffer;
}

interface ScannedPlugin {
  pluginDir: string;
  assets: ScannedAsset[];
}

/**
 * Chunk corpus members come from the manifest's sync lists: exactly the
 * files Module Federation loads with the exposed modules. Subdirectories
 * (`static/react-syntax-highlighter/…`) are allowed; anything escaping
 * the dist directory is not. The async lists are deliberately skipped —
 * those chunks are never fetched on a cold load. Expose chunks are a
 * distinct class even though they are listed in the sync assets.
 */
async function scanPlugin(
  pluginsRootDirectory: string,
  pluginDir: string,
  assetClasses: Set<CompressionDictionaryAssetClass>,
): Promise<ScannedPlugin | undefined> {
  const pluginRoot = path.join(pluginsRootDirectory, pluginDir);
  const pkg = (await readJson(path.join(pluginRoot, 'package.json'))) as
    { name?: string; main?: string; backstage?: { role?: string } } | undefined;
  if (!pkg || typeof pkg.name !== 'string' || !pkg.name) return undefined;
  if (!isFrontendPackage(pkg)) return undefined;

  const distDir = path.join(pluginRoot, 'dist');
  const manifest = (await readJson(path.join(distDir, 'mf-manifest.json'))) as
    MfManifest | undefined;
  if (!manifest) return undefined;

  const assets: ScannedAsset[] = [];
  // Only include the declared, public remote entry, not other package
  // data. An entry does not need to ship a static chunk directory.
  // Browsers request the content-hashed entry URL (the resolver rewrites
  // metaData.remoteEntry.name at serving time), so the corpus member is
  // keyed by the same hashed name; the literal fallback URL keeps normal
  // serving.
  if (assetClasses.has('remote-entry') && declaresRemoteEntry(manifest)) {
    const entryPath = path.join(distDir, REMOTE_ENTRY_FILENAME);
    const entryBytes = await readCorpusFile(entryPath);
    if (entryBytes) {
      assets.push({
        assetClass: 'remote-entry',
        url: `${DYNAMIC_REMOTES_PATH_PREFIX}${pkg.name}/${hashedRemoteEntryName(entryBytes)}`,
        bytes: entryBytes,
      });
    }
  }

  const exposures = Array.isArray(manifest.exposes) ? manifest.exposes : [];
  const chunks = await Promise.all(
    exposures.map(async exposure => {
      const syncAssets = exposure?.assets?.js?.sync;
      if (!Array.isArray(syncAssets)) return [];
      const files = await Promise.all(
        syncAssets.map(async file => {
          if (typeof file !== 'string') return undefined;
          const relative = file.replace(/^\.\//, '');
          if (
            !relative ||
            relative.includes('..') ||
            path.isAbsolute(relative)
          ) {
            return undefined;
          }
          const filePath = path.join(distDir, relative);
          if (!filePath.startsWith(`${distDir}${path.sep}`)) return undefined;
          const assetClass = path.posix
            .basename(relative)
            .startsWith('__federation_expose_')
            ? 'expose-chunk'
            : 'sync-chunk';
          if (!assetClasses.has(assetClass)) return undefined;
          const bytes = await readCorpusFile(filePath);
          return bytes
            ? {
                assetClass,
                url: `${DYNAMIC_REMOTES_PATH_PREFIX}${pkg.name}/${relative}`,
                bytes,
              }
            : undefined;
        }),
      );
      return files.filter((file): file is ScannedAsset => file !== undefined);
    }),
  );
  assets.push(...chunks.flat());
  return { pluginDir, assets };
}

interface CorpusState {
  members: Map<CompressionDictionaryAssetClass, Map<string, Buffer>>;
  memberInstall: Map<string, string>;
  classBytes: Map<CompressionDictionaryAssetClass, number>;
  abortedClasses: Set<CompressionDictionaryAssetClass>;
}

function abortClass(
  state: CorpusState,
  assetClass: CompressionDictionaryAssetClass,
): void {
  state.abortedClasses.add(assetClass);
  state.members.get(assetClass)?.clear();
}

function registerAsset(
  state: CorpusState,
  asset: ScannedAsset,
  pluginDir: string,
): void {
  if (state.abortedClasses.has(asset.assetClass)) return;
  const seenInstall = state.memberInstall.get(asset.url);
  if (seenInstall === pluginDir) return;
  // Two installs claim the same URL: the corpus is ambiguous.
  if (seenInstall !== undefined) {
    abortClass(state, asset.assetClass);
    return;
  }
  const bytes = state.classBytes.get(asset.assetClass) ?? 0;
  if (
    bytes + asset.bytes.length >
    MAX_CORPUS_BYTES_PER_CLASS[asset.assetClass]
  ) {
    abortClass(state, asset.assetClass);
    return;
  }
  if (!state.members.has(asset.assetClass)) {
    state.members.set(asset.assetClass, new Map());
  }
  state.members.get(asset.assetClass)!.set(asset.url, asset.bytes);
  state.memberInstall.set(asset.url, pluginDir);
  state.classBytes.set(asset.assetClass, bytes + asset.bytes.length);
}

/**
 * Scans a dynamic plugins root and builds the precomputed dictionaries for
 * the requested asset classes — the single pipeline every category runs
 * through. Per class, the corpus is capped and must be unambiguous (no URL
 * claimed by two plugin installs); a class that violates either contributes
 * nothing. Plugins contribute only what their `mf-manifest.json` declares:
 * the public remote entry and the chunk files listed under `exposes[]`.
 * Manifests and declared files are read in parallel; the caps and conflict
 * rules are applied afterwards, in scan order.
 */
export async function buildCompressionDictionaries(
  pluginsRootDirectory: string,
  options: CompressionDictionaryMiddlewareOptions = {},
): Promise<PluginsRootScan> {
  const assetClasses = new Set(options.assetClasses ?? DEFAULT_ASSET_CLASSES);
  const buildOptions = {
    targetBlockSize: options.targetBlockSize ?? DEFAULT_TARGET_BLOCK_SIZE,
    minSharedMembers: options.minSharedMembers ?? DEFAULT_MIN_SHARED_MEMBERS,
    bodyCompressionLevel:
      options.bodyCompressionLevel ?? DEFAULT_BODY_COMPRESSION_LEVEL,
  };

  let pluginDirs: string[];
  try {
    pluginDirs = (
      await fs.readdir(pluginsRootDirectory, { withFileTypes: true })
    )
      .filter(e => e.isDirectory())
      .map(e => e.name)
      .sort();
  } catch {
    return { dictionaries: [] };
  }

  const scanned = (
    await Promise.all(
      pluginDirs.map(pluginDir =>
        scanPlugin(pluginsRootDirectory, pluginDir, assetClasses),
      ),
    )
  ).filter((plugin): plugin is ScannedPlugin => plugin !== undefined);

  const state: CorpusState = {
    members: new Map(),
    memberInstall: new Map(),
    classBytes: new Map(),
    abortedClasses: new Set(),
  };
  for (const plugin of scanned) {
    for (const asset of plugin.assets) {
      registerAsset(state, asset, plugin.pluginDir);
    }
  }

  const presentClasses = ASSET_CLASSES.filter(
    assetClass => (state.members.get(assetClass)?.size ?? 0) > 0,
  );
  // One dictionary per asset class. Each class has its own match pattern,
  // and RFC 9842 §2.2.3 makes clients offer the longest matching pattern,
  // so expose URLs route to the expose dictionary and the remaining static
  // URLs to the sync dictionary deterministically.
  const dictionaries = presentClasses
    .map(assetClass =>
      buildDictionary(
        state.members.get(assetClass) ?? new Map<string, Buffer>(),
        [assetClass],
        {
          ...buildOptions,
          budgetBytes:
            options.dictionaryBudgetBytes ??
            DEFAULT_DICTIONARY_BUDGET_BYTES_BY_ASSET_CLASS[assetClass],
        },
      ),
    )
    .filter(
      (dictionary): dictionary is CompressionDictionary =>
        dictionary !== undefined,
    );
  return { dictionaries };
}

function isDocumentRequest(req: Request): boolean {
  return (
    req.method === 'GET' &&
    !!req.accepts('html') &&
    (req.path === '/' ||
      (path.extname(req.path) === '' &&
        !req.path.startsWith('/api/') &&
        !req.path.startsWith('/.backstage/') &&
        !req.path.startsWith('/static/')))
  );
}

function isRemotesEntryOrChunk(req: Request): {
  isEntry: boolean;
  isChunk: boolean;
} {
  if (!req.path.startsWith(DYNAMIC_REMOTES_PATH_PREFIX)) {
    return { isEntry: false, isChunk: false };
  }
  const isEntry =
    req.path.endsWith(`/${REMOTE_ENTRY_FILENAME}`) ||
    HASHED_REMOTE_ENTRY_PATTERN.test(req.path);
  return { isEntry, isChunk: !isEntry && req.path.includes('/static/') };
}

function serveDictionaryFile(
  req: Request,
  res: Response,
  dictionary: CompressionDictionary,
): void {
  res.vary('Accept-Encoding');
  const encoding =
    req.acceptsEncodings('br') || req.acceptsEncodings('gzip', 'identity');
  if (!encoding) {
    res.status(406).end();
    return;
  }
  res.setHeader('Use-As-Dictionary', `match="${dictionary.match}"`);
  res.setHeader('Cache-Control', DICTIONARY_CACHE_CONTROL);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.type('application/octet-stream');
  if (encoding !== 'identity') res.setHeader('Content-Encoding', encoding);
  let body = dictionary.raw;
  if (encoding === 'br') body = dictionary.brotli;
  if (encoding === 'gzip') body = dictionary.gzip;
  res.send(body);
}

/**
 * RFC 9842 §2.2: the client sends a single Available-Dictionary hash for
 * its best matching dictionary (longest match wins, §2.2.3).
 */
function offeredDictionaryHash(req: Request): string | undefined {
  const header = req.headers['available-dictionary'];
  if (typeof header !== 'string' || req.headers.range !== undefined) {
    return undefined;
  }
  if (!req.acceptsEncodings('dcz')) return undefined;
  return normalizeDictionaryHash(header);
}

/** Serves the precomputed dcz body when the offered dictionary matches; returns whether it did. */
function serveDczResponse(
  req: Request,
  res: Response,
  dictionaries: CompressionDictionary[],
  isEntry: boolean,
): boolean {
  const offeredHash = offeredDictionaryHash(req);
  const dcz = offeredHash
    ? dictionaries
        .find(dictionary => dictionary.hash === offeredHash)
        ?.bodies.get(req.path)
    : undefined;
  if (!dcz) return false;
  res.setHeader(
    'Cache-Control',
    isEntry
      ? entryCacheControl(req.path)
      : DYNAMIC_REMOTES_STATIC_CACHE_CONTROL,
  );
  res.setHeader('ETag', `"${createHash('sha256').update(dcz).digest('hex')}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Do not trigger Chrome's dcz decoder on a bodyless 304.
  if (req.fresh) {
    res.status(304).end();
    return true;
  }
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Content-Encoding', 'dcz');
  res.send(dcz);
  return true;
}

export function createCompressionDictionaryMiddleware(
  options: CompressionDictionaryMiddlewareOptions = {},
): RequestHandler {
  const scan: Promise<CompressionDictionary[]> = options.pluginsRootDirectory
    ? buildCompressionDictionaries(options.pluginsRootDirectory, options)
        .then(result => result.dictionaries)
        .catch(() => [])
    : Promise.resolve([]);

  // Contribute each dictionary to the preload mechanism so the browser
  // stores it before requesting the assets it covers: the entry
  // dictionary gates the "snapshot" category (all remote loading), the
  // chunk dictionaries gate their eponymous hint groups.
  const gateForClass = (assetClass: CompressionDictionaryAssetClass) =>
    scan.then(dictionaries => {
      const dictionary = dictionaries.find(entry =>
        entry.classes.includes(assetClass),
      );
      return dictionary ? [dictionary.url] : [];
    });
  addPreloadGates({
    category: PRELOAD_GATE_SNAPSHOT,
    urls: gateForClass('remote-entry'),
  });
  addPreloadGates({
    category: PRELOAD_GATE_EXPOSE_CHUNKS,
    urls: gateForClass('expose-chunk'),
  });
  addPreloadGates({
    category: PRELOAD_GATE_STATIC_CHUNKS,
    urls: gateForClass('sync-chunk'),
  });

  return (req, res, next) => {
    const { isEntry, isChunk } = isRemotesEntryOrChunk(req);
    const isDictionary = req.path.startsWith(DICTIONARIES_PATH_PREFIX);
    const isDocument = isDocumentRequest(req);
    if (
      (req.method !== 'GET' && req.method !== 'HEAD') ||
      (!isEntry && !isChunk && !isDictionary && !isDocument)
    ) {
      next();
      return;
    }

    void (async () => {
      const dictionaries = await scan;

      if (isDictionary) {
        const dictionary = dictionaries.find(d => d.url === req.path);
        if (!dictionary) {
          res.setHeader('Cache-Control', 'no-store');
          res.status(404).end();
          return;
        }
        serveDictionaryFile(req, res, dictionary);
        return;
      }

      // Preload the dictionaries as ordinary fetches so they arrive
      // before the first module imports. `crossorigin` lets the preload
      // script's gate fetch join this request instead of downloading
      // the dictionary twice.
      if (isDocument) {
        for (const dictionary of dictionaries) {
          res.append(
            'Link',
            `<${dictionary.url}>; rel=preload; as=fetch; crossorigin; fetchpriority="high"`,
          );
        }
      }

      if (isEntry || isChunk) {
        const classActive = isEntry
          ? dictionaries.some(d => d.classes.includes('remote-entry'))
          : dictionaries.some(d => d.classes.some(c => c !== 'remote-entry'));
        if (classActive) {
          res.vary(VARY);
        }
        if (serveDczResponse(req, res, dictionaries, isEntry)) return;
      }

      next();
    })().catch(() => {
      next();
    });
  };
}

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
