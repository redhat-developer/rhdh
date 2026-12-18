import type { Request, RequestHandler, Response } from 'express';

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  addPreloadCapabilityProbe,
  addPreloadGates,
  PRELOAD_GATE_EXPOSE_CHUNKS,
  PRELOAD_GATE_SNAPSHOT,
  PRELOAD_GATE_STATIC_CHUNKS,
  setPreloadContributionDiagnostics,
  setPreloadContributionTimeout,
  type PreloadContributionDiagnostic,
} from '../modules/dynamicFeaturesPreload/contributions';
import { hashedRemoteEntryName } from '../modules/dynamicFeaturesPreload/remoteEntryHash';
import {
  COVERED_ASSET_CLASSES,
  createDictionaryParts,
  DICTIONARIES_PATH_PREFIX,
  DYNAMIC_REMOTES_PATH_PREFIX,
  type CompressionDictionary,
  type CompressionDictionaryAssetClass,
  type CompressionDictionaryDiagnostic,
  type DictionaryPartsOptions,
  type FrontendAsset,
  type FrontendAssetKind,
  type FrontendAssetNegotiator,
} from './compressionDictionaryParts';
import { DYNAMIC_REMOTES_STATIC_CACHE_CONTROL } from './dynamicRemotesStaticCache';

export {
  computeDictionaryHash,
  normalizeDictionaryHash,
  parseDczBody,
} from './compressionDictionaryParts';
export type {
  CompressionDictionary,
  CompressionDictionaryAssetClass,
  CompressionDictionaryDiagnostic,
  LazyDczBody,
  LazyDczBodyStore,
} from './compressionDictionaryParts';

/**
 * Compression Dictionary Transport (Chrome 130+, Firefox 162+) for the Module
 * Federation remote assets under `/.backstage/dynamic-features/remotes/`.
 *
 * This module is the fork's serving shell around the dictionary core in
 * `compressionDictionaryParts.ts` (shaped as the upstream variant-provider
 * model, moving verbatim there): it scans the dynamic plugins root into a
 * `FrontendAsset[]` corpus, hands it to the provider's build, and serves the
 * result — dictionary files from the built dictionaries, dcz variants
 * through the negotiator with the serving discipline (Vary, cache policy,
 * ETag) owned here, and the preload contributions that store dictionaries
 * before covered assets are requested. The corpus source (the plugins-root
 * scan) and the serving shell (this middleware) are exactly the deltas the
 * upstream plugin form replaces.
 *
 * The covered asset classes — `remote-entry` (each plugin's declared public
 * `remoteEntry.js`), `expose-chunk` (the `__federation_expose_*` chunk of
 * every exposed remote module) and `sync-chunk` (the chunks each
 * `mf-manifest.json` lists under `exposes[].assets.js.sync`) — are
 * parameters of the core's one pipeline. The `async-chunk` and `css` kinds
 * are listed in the corpus but deliberately not covered: browsers fetch
 * none of them on a cold load, and their bytes are never read. Async
 * requests still offer the static dictionary — the offer is simply declined
 * and they serve normally.
 *
 * Normal serving remains available if the client has no matching dictionary.
 * The direct responses below run before the downstream HTTP middleware.
 * Note: a dynamic plugin that fully replaces `core.rootHttpRouter` (via
 * `ENABLE_CORE_ROOTHTTPROUTER_OVERRIDE`) must re-include this middleware to
 * keep the same behavior.
 */

const REMOTE_ENTRY_FILENAME = 'remoteEntry.js';
const HASHED_REMOTE_ENTRY_PATTERN = /\/remoteEntry\.[0-9a-f]{16}\.js$/;
const DICTIONARY_CACHE_CONTROL = 'public, max-age=31536000, immutable';

const VARY = 'Accept-Encoding, Available-Dictionary';

/**
 * Browser capability for Compression Dictionary Transport (RFC 9842),
 * detected client-side via `link relList.supports` plus a secure
 * context. Exported so other modules can gate their own preload
 * contributions on dictionary support.
 */
export const COMPRESSION_DICTIONARY_CAPABILITY = 'compression-dictionary';

/** Largest single corpus member. */
const MAX_CORPUS_FILE_BYTES = 4 * 1024 * 1024;
export interface CompressionDictionaryMiddlewareOptions extends DictionaryPartsOptions {
  /**
   * Asset categories included in dictionary construction. Default: every
   * category (`remote-entry`, `expose-chunk`, `sync-chunk`).
   */
  assetClasses?: CompressionDictionaryAssetClass[];
  /**
   * Directory containing the installed dynamic plugins (the
   * `dynamicPlugins.rootDirectory` value). Used to build the dictionaries at
   * startup.
   */
  pluginsRootDirectory?: string;
  /**
   * Deadline the preload script waits for gate URLs (the dictionary
   * build settles them; scan time scales with fleet size). Gates not
   * settled by the deadline are dropped from the served script and
   * reported as diagnostics. Default 10_000 — a wait bound, not a
   * delay: settled gates are served immediately.
   */
  contributionTimeoutMs?: number;
  /**
   * Diagnostic sink: aborted asset classes and dropped gates. Without
   * one, both stay silent (an aborted class simply serves its normal
   * encoding).
   */
  diagnostics?: (
    event: CompressionDictionaryDiagnostic | PreloadContributionDiagnostic,
  ) => void;
}

/** Result of the dynamic plugins root scan. */
export interface PluginsRootScan {
  dictionaries: CompressionDictionary[];
}

interface MfManifest {
  name?: string;
  exposes?: {
    name?: string;
    assets?: {
      js?: { sync?: unknown; async?: unknown };
      css?: { sync?: unknown };
    };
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

/** A corpus read that rejects instead of returning undefined — the lazy `FrontendAsset.read`. */
async function readCorpusBytes(filePath: string): Promise<Buffer> {
  const bytes = await readCorpusFile(filePath);
  if (!bytes) throw new Error(`unreadable corpus file: ${filePath}`);
  return bytes;
}

/**
 * Whether a listed corpus file is readable within the size cap — the
 * emission check for covered chunks, mirroring `readCorpusFile`'s
 * validation so the corpus claims exactly the URLs an eager scan would
 * register. The bytes themselves stay lazy for the build.
 */
async function statCorpusFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(filePath);
    return stat.isFile() && stat.size <= MAX_CORPUS_FILE_BYTES;
  } catch {
    return false;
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

interface ScannedPlugin {
  pluginDir: string;
  assets: FrontendAsset[];
}

/**
 * One manifest-listed file as a lazy corpus asset. `classify` maps the
 * validated relative path to its kind — the sync lists carry both
 * expose and static chunks, distinguished by file name. Subdirectories
 * (`static/react-syntax-highlighter/…`) are allowed; anything escaping
 * the dist directory is not. Covered kinds are validated here so only
 * a readable file claims its URL; the deferred async-chunk and css
 * kinds are listed unread.
 */
async function scanListedFile(
  distDir: string,
  packageName: string,
  file: unknown,
  classify: (relative: string) => FrontendAssetKind,
): Promise<FrontendAsset | undefined> {
  if (typeof file !== 'string') return undefined;
  const relative = file.replace(/^\.\//, '');
  if (!relative || relative.includes('..') || path.isAbsolute(relative)) {
    return undefined;
  }
  const filePath = path.join(distDir, relative);
  if (!filePath.startsWith(`${distDir}${path.sep}`)) return undefined;
  const kind = classify(relative);
  if (kind !== 'async-chunk' && kind !== 'css') {
    if (!(await statCorpusFile(filePath))) return undefined;
  }
  return {
    url: `${DYNAMIC_REMOTES_PATH_PREFIX}${packageName}/${relative}`,
    packageName,
    kind,
    read: () => readCorpusBytes(filePath),
  };
}

/**
 * One plugin install's corpus assets: the declared public remote entry
 * (its served URL is content-hashed, so the bytes are read here to
 * derive it and `read()` replays them; browsers request the hashed
 * name, the resolver rewrites `metaData.remoteEntry.name` at serving
 * time, and the literal fallback URL keeps normal serving) and the
 * chunk files listed under `exposes[]` — exactly the files Module
 * Federation loads with the exposed modules, plus the listed-but-
 * uncovered async chunks and stylesheets.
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
  const packageName = pkg.name;

  const distDir = path.join(pluginRoot, 'dist');
  const manifest = (await readJson(path.join(distDir, 'mf-manifest.json'))) as
    MfManifest | undefined;
  if (!manifest) return undefined;

  const assets: FrontendAsset[] = [];
  if (assetClasses.has('remote-entry') && declaresRemoteEntry(manifest)) {
    const entryPath = path.join(distDir, REMOTE_ENTRY_FILENAME);
    const entryBytes = await readCorpusFile(entryPath);
    if (entryBytes) {
      assets.push({
        url: `${DYNAMIC_REMOTES_PATH_PREFIX}${packageName}/${hashedRemoteEntryName(entryBytes)}`,
        packageName,
        kind: 'remote-entry',
        read: () => Promise.resolve(entryBytes),
      });
    }
  }

  const exposures = Array.isArray(manifest.exposes) ? manifest.exposes : [];
  const chunkAssets = await Promise.all(
    exposures.map(async exposure => {
      const js = exposure?.assets?.js;
      const cssSync = exposure?.assets?.css?.sync;
      const listed: Array<{
        file: unknown;
        kind: 'sync-chunk-or-expose' | 'async-chunk' | 'css';
      }> = [];
      if (Array.isArray(js?.sync)) {
        for (const file of js!.sync!) {
          listed.push({ file, kind: 'sync-chunk-or-expose' });
        }
      }
      if (Array.isArray(js?.async)) {
        for (const file of js!.async!) {
          listed.push({ file, kind: 'async-chunk' });
        }
      }
      if (Array.isArray(cssSync)) {
        for (const file of cssSync) {
          listed.push({ file, kind: 'css' });
        }
      }
      const files = await Promise.all(
        listed.map(({ file, kind }) =>
          scanListedFile(
            distDir,
            packageName,
            file,
            kind === 'sync-chunk-or-expose'
              ? relative =>
                  path.posix
                    .basename(relative)
                    .startsWith('__federation_expose_')
                    ? 'expose-chunk'
                    : 'sync-chunk'
              : () => kind,
          ),
        ),
      );
      return files.filter(
        (asset): asset is FrontendAsset => asset !== undefined,
      );
    }),
  );
  assets.push(...chunkAssets.flat());
  return { pluginDir, assets };
}

/**
 * Scans a dynamic plugins root into the `FrontendAsset[]` corpus — the
 * fork's corpus source (upstream: the service hands the corpus over
 * from its own routing knowledge). The corpus must be unambiguous —
 * no URL claimed by two plugin installs — or the whole kind
 * contributes nothing: an incomplete corpus could build a dictionary
 * that pays for the wrong URLs. Plugins contribute only what their
 * `mf-manifest.json` declares; manifests and entry bytes are read in
 * parallel, and the conflict rules are applied afterwards, in scan
 * order.
 */
async function scanFrontendAssets(
  pluginsRootDirectory: string,
  assetClasses: Set<CompressionDictionaryAssetClass>,
  diagnostics?: (event: CompressionDictionaryDiagnostic) => void,
): Promise<FrontendAsset[]> {
  let pluginDirs: string[];
  try {
    pluginDirs = (
      await fs.readdir(pluginsRootDirectory, { withFileTypes: true })
    )
      .filter(e => e.isDirectory())
      .map(e => e.name)
      .sort();
  } catch {
    return [];
  }

  const scanned = (
    await Promise.all(
      pluginDirs.map(pluginDir =>
        scanPlugin(pluginsRootDirectory, pluginDir, assetClasses),
      ),
    )
  ).filter((plugin): plugin is ScannedPlugin => plugin !== undefined);

  const assets: FrontendAsset[] = [];
  const installByUrl = new Map<string, string>();
  const abortedKinds = new Set<FrontendAssetKind>();
  const register = (asset: FrontendAsset, pluginDir: string): void => {
    if (abortedKinds.has(asset.kind)) return;
    const seenInstall = installByUrl.get(asset.url);
    // One install listing a file twice keeps the first entry.
    if (seenInstall === pluginDir) return;
    // Two installs claim the same URL: the corpus is ambiguous.
    if (seenInstall !== undefined) {
      const abortedMemberCount =
        assets.filter(a => a.kind === asset.kind).length + 1;
      abortedKinds.add(asset.kind);
      for (let i = assets.length - 1; i >= 0; i--) {
        if (assets[i].kind === asset.kind) assets.splice(i, 1);
      }
      diagnostics?.({
        type: 'class-aborted',
        assetClass: asset.kind,
        reason: 'ambiguous-url',
        memberCount: abortedMemberCount,
      });
      return;
    }
    installByUrl.set(asset.url, pluginDir);
    assets.push(asset);
  };
  for (const plugin of scanned) {
    for (const asset of plugin.assets) {
      register(asset, plugin.pluginDir);
    }
  }
  return assets;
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
  res.setHeader(
    'Use-As-Dictionary',
    `match="${dictionary.match}", match-dest=("${dictionary.matchDest}")`,
  );
  res.setHeader('Cache-Control', DICTIONARY_CACHE_CONTROL);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.type('application/octet-stream');
  if (encoding !== 'identity') res.setHeader('Content-Encoding', encoding);
  let body = dictionary.raw;
  if (encoding === 'br') body = dictionary.brotli;
  if (encoding === 'gzip') body = dictionary.gzip;
  res.send(body);
}

function partsOptions(
  options: CompressionDictionaryMiddlewareOptions,
): DictionaryPartsOptions {
  return {
    dictionaryBudgetBytes: options.dictionaryBudgetBytes,
    bodyCompressionLevel: options.bodyCompressionLevel,
    maxCorpusBytes: options.maxCorpusBytes,
    gateSampleSize: options.gateSampleSize,
    diagnostics: options.diagnostics,
  };
}

/**
 * Scans a dynamic plugins root and builds the precomputed dictionaries
 * for the requested asset classes — the corpus scan plus the provider
 * build, for callers that need the dictionaries without the serving
 * shell.
 */
export async function buildCompressionDictionaries(
  pluginsRootDirectory: string,
  options: CompressionDictionaryMiddlewareOptions = {},
): Promise<PluginsRootScan> {
  const { provider, built } = createDictionaryParts(partsOptions(options));
  const corpus = await scanFrontendAssets(
    pluginsRootDirectory,
    new Set(options.assetClasses ?? COVERED_ASSET_CLASSES),
    options.diagnostics,
  );
  await provider.build(corpus);
  return built;
}

export function createCompressionDictionaryMiddleware(
  options: CompressionDictionaryMiddlewareOptions = {},
): RequestHandler {
  const { provider, built } = createDictionaryParts(partsOptions(options));
  // Gate URL promises settle with the build; fleets whose scan needs
  // longer than the default deadline configure it, and drops are
  // reported through the diagnostics sink instead of staying silent.
  setPreloadContributionTimeout(options.contributionTimeoutMs);
  setPreloadContributionDiagnostics(options.diagnostics);
  // The corpus source — the fork's plugins-root scan. A failed scan is
  // an empty corpus: every asset serves normally.
  const corpus: Promise<FrontendAsset[]> = options.pluginsRootDirectory
    ? scanFrontendAssets(
        options.pluginsRootDirectory,
        new Set(options.assetClasses ?? COVERED_ASSET_CLASSES),
        options.diagnostics,
      ).catch(() => [])
    : Promise.resolve([]);
  const corpusByUrl: Promise<Map<string, FrontendAsset>> = corpus.then(
    assets => new Map(assets.map(asset => [asset.url, asset])),
  );
  const negotiator: Promise<FrontendAssetNegotiator | undefined> = corpus.then(
    assets => provider.build(assets),
  );
  const dictionaries: Promise<CompressionDictionary[]> = built.then(
    result => result.dictionaries,
  );

  // Contribute each dictionary to the preload mechanism so the browser
  // stores it before requesting the assets it covers: the entry
  // dictionary gates the "snapshot" category (all remote loading), the
  // chunk dictionaries gate their eponymous hint groups. The gates
  // declare the compression-dictionary capability, and its probe is
  // registered here too, so browsers without the capability skip the
  // dictionary fetches entirely instead of paying transfer and delay
  // for nothing.
  addPreloadCapabilityProbe(COMPRESSION_DICTIONARY_CAPABILITY, () => {
    try {
      if (!window.isSecureContext) return false;
      const probe = document.createElement('link');
      return (
        !!probe.relList &&
        typeof probe.relList.supports === 'function' &&
        probe.relList.supports('compression-dictionary')
      );
    } catch (error) {
      return false;
    }
  });
  const gateForClass = (assetClass: CompressionDictionaryAssetClass) =>
    dictionaries.then(dicts => {
      const dictionary = dicts.find(entry =>
        entry.classes.includes(assetClass),
      );
      return dictionary ? [dictionary.url] : [];
    });
  addPreloadGates({
    category: PRELOAD_GATE_SNAPSHOT,
    capability: COMPRESSION_DICTIONARY_CAPABILITY,
    urls: gateForClass('remote-entry'),
  });
  addPreloadGates({
    category: PRELOAD_GATE_EXPOSE_CHUNKS,
    capability: COMPRESSION_DICTIONARY_CAPABILITY,
    urls: gateForClass('expose-chunk'),
  });
  addPreloadGates({
    category: PRELOAD_GATE_STATIC_CHUNKS,
    capability: COMPRESSION_DICTIONARY_CAPABILITY,
    urls: gateForClass('sync-chunk'),
  });

  return (req, res, next) => {
    const { isEntry, isChunk } = isRemotesEntryOrChunk(req);
    const isDictionary = req.path.startsWith(DICTIONARIES_PATH_PREFIX);
    if (
      (req.method !== 'GET' && req.method !== 'HEAD') ||
      (!isEntry && !isChunk && !isDictionary)
    ) {
      next();
      return;
    }

    void (async () => {
      const [neg, dicts, assetsByUrl] = await Promise.all([
        negotiator,
        dictionaries,
        corpusByUrl,
      ]);

      if (isDictionary) {
        const dictionary = dicts.find(d => d.url === req.path);
        if (!dictionary) {
          res.setHeader('Cache-Control', 'no-store');
          res.status(404).end();
          return;
        }
        serveDictionaryFile(req, res, dictionary);
        return;
      }

      // The serving discipline stays in the shell: Vary on both the
      // dcz and the pass-through path, the asset's cache policy, and
      // the ETag derived from the variant body's hash.
      const classActive = isEntry
        ? dicts.some(d => d.classes.includes('remote-entry'))
        : dicts.some(d => d.classes.some(c => c !== 'remote-entry'));
      if (classActive) {
        res.vary(VARY);
      }
      const asset = assetsByUrl.get(req.path);
      const variant =
        asset && neg ? await neg({ asset, headers: req.headers }) : undefined;
      if (variant) {
        res.setHeader(
          'Cache-Control',
          isEntry
            ? entryCacheControl(req.path)
            : DYNAMIC_REMOTES_STATIC_CACHE_CONTROL,
        );
        res.setHeader(
          'ETag',
          `"${createHash('sha256').update(variant.body).digest('hex')}"`,
        );
        res.setHeader('X-Content-Type-Options', 'nosniff');
        // Do not trigger Chrome's dcz decoder on a bodyless 304.
        if (req.fresh) {
          res.status(304).end();
          return;
        }
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        for (const [name, value] of Object.entries(variant.headers)) {
          res.setHeader(name, value);
        }
        res.send(variant.body);
        return;
      }

      next();
    })().catch(() => {
      next();
    });
  };
}
