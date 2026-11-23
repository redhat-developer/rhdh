import type { Router } from 'express';

import { createHash } from 'node:crypto';

import {
  getPreloadContributions,
  PRELOAD_GATE_EXPOSE_CHUNKS,
  PRELOAD_GATE_SNAPSHOT,
  PRELOAD_GATE_STATIC_CHUNKS,
  type PreloadCapabilityProbeMap,
  type PreloadHintGroup,
  type PreloadLinkSpec,
  type ResolvedPreloadContributions,
  type ResolvedPreloadGate,
} from './contributions';
import { DYNAMIC_FEATURES_REMOTES_PATH } from './paths';
import type { PreloadStore } from './store';

/** The fields of a moduleInfo snapshot entry the hint walk reads. */
interface SnapshotEntry {
  publicPath?: string;
  remoteEntryType?: string;
  remoteEntry?: string;
  modules?: Array<{
    assets?: { js?: { sync?: unknown }; css?: { sync?: unknown } };
  }>;
}

/**
 * One JS preload spec with the ESM/classic distinction applied: ESM
 * entries and chunks get `modulepreload` (which also pre-compiles the
 * module graph), classic ones get `preload as=script` for cache warming
 * only — execution happens later via the MF runtime.
 */
function jsLinkSpec(
  href: string,
  isEsm: boolean,
  fetchPriority?: 'low',
): PreloadLinkSpec {
  if (isEsm) {
    return fetchPriority
      ? { href, rel: 'modulepreload', fetchPriority }
      : { href, rel: 'modulepreload' };
  }
  return fetchPriority
    ? { href, rel: 'preload', as: 'script', fetchPriority }
    : { href, rel: 'preload', as: 'script' };
}

/**
 * The built-in hint groups, computed from the store in the same shape
 * the contribution API accepts:
 * - shared `.mjs` modules: modulepreload, high priority, ungated and
 *   first — ESM entries' evaluation gates on them, and they are not
 *   dictionary-covered.
 * - remote entries: gated by "snapshot" like all remote loading.
 * - sync JS chunks: low priority — consumed after the app shell mounts —
 *   split into "expose-chunks" and "static-chunks" groups so each rides
 *   the gate of the dictionary class that covers it.
 * - sync CSS: preload as=style, ungated, no crossorigin — the plugin
 *   runtime inserts its stylesheets without one, and CORS mode is part
 *   of the preload cache key, so a cors-mode preload would never match.
 * - remotes with all exposed modules filtered away are skipped: their
 *   entry would never be loaded.
 */
function builtInHintGroups(store: PreloadStore): PreloadHintGroup[] {
  const info = store.moduleInfo as unknown as Record<
    string,
    SnapshotEntry | undefined
  >;
  const seen = new Set<string>();

  const sharedLinks: PreloadLinkSpec[] = [];
  for (const href of store.sharedModuleUrls) {
    if (seen.has(href)) continue;
    seen.add(href);
    sharedLinks.push({ href, rel: 'modulepreload', fetchPriority: 'high' });
  }

  const entryLinks: PreloadLinkSpec[] = [];
  const exposeLinks: PreloadLinkSpec[] = [];
  const syncLinks: PreloadLinkSpec[] = [];
  const cssLinks: PreloadLinkSpec[] = [];
  for (const remote of store.remotes) {
    const snap = info[remote.remoteInfo.name];
    if (!snap?.publicPath) continue;
    if (!snap.modules || snap.modules.length === 0) continue;
    const isEsm =
      snap.remoteEntryType === 'module' || snap.remoteEntryType === 'esm';
    collectRemoteAssetLinks(snap, snap.publicPath, isEsm, seen, {
      entryLinks,
      exposeLinks,
      syncLinks,
      cssLinks,
    });
  }

  const groups: PreloadHintGroup[] = [];
  if (sharedLinks.length > 0) groups.push({ links: sharedLinks });
  if (entryLinks.length > 0) {
    groups.push({ category: PRELOAD_GATE_SNAPSHOT, links: entryLinks });
  }
  if (exposeLinks.length > 0) {
    groups.push({ category: PRELOAD_GATE_EXPOSE_CHUNKS, links: exposeLinks });
  }
  if (syncLinks.length > 0) {
    groups.push({ category: PRELOAD_GATE_STATIC_CHUNKS, links: syncLinks });
  }
  if (cssLinks.length > 0) groups.push({ links: cssLinks });
  return groups;
}

/**
 * Collects one remote's entry and asset links. Snapshot modules are
 * already trimmed to the filtered exposedModules by the collector; sync
 * chunks of ESM remotes are ES modules too (chunkLoading: "import") —
 * modulepreload keeps the CORS-mode fetch matching.
 */
function collectRemoteAssetLinks(
  snap: SnapshotEntry,
  publicPath: string,
  isEsm: boolean,
  seen: Set<string>,
  buckets: {
    entryLinks: PreloadLinkSpec[];
    exposeLinks: PreloadLinkSpec[];
    syncLinks: PreloadLinkSpec[];
    cssLinks: PreloadLinkSpec[];
  },
): void {
  const entryHref = `${publicPath}${snap.remoteEntry}`;
  if (!seen.has(entryHref)) {
    seen.add(entryHref);
    buckets.entryLinks.push(jsLinkSpec(entryHref, isEsm));
  }
  for (const module of snap.modules ?? []) {
    const assets = module.assets;
    if (!assets) continue;
    collectSyncChunkLinks(assets, publicPath, isEsm, seen, buckets);
    collectCssLinks(assets.css?.sync, publicPath, seen, buckets);
  }
}

/** Classify like the compression dictionary scan, so each chunk hint rides the gate of the dictionary that covers it. */
function isExposeChunkFile(file: string): boolean {
  const relative = file.replace(/^\.\//, '');
  return relative
    .slice(relative.lastIndexOf('/') + 1)
    .startsWith('__federation_expose_');
}

function collectSyncChunkLinks(
  assets: { js?: { sync?: unknown } },
  publicPath: string,
  isEsm: boolean,
  seen: Set<string>,
  buckets: { exposeLinks: PreloadLinkSpec[]; syncLinks: PreloadLinkSpec[] },
): void {
  const files = assets.js?.sync;
  if (!Array.isArray(files)) return;
  for (const file of files) {
    if (typeof file !== 'string') continue;
    const href = `${publicPath}${file}`;
    if (seen.has(href)) continue;
    seen.add(href);
    const links = isExposeChunkFile(file)
      ? buckets.exposeLinks
      : buckets.syncLinks;
    links.push(jsLinkSpec(href, isEsm, 'low'));
  }
}

function collectCssLinks(
  files: unknown,
  publicPath: string,
  seen: Set<string>,
  buckets: { cssLinks: PreloadLinkSpec[] },
): void {
  if (!Array.isArray(files)) return;
  for (const file of files) {
    if (typeof file !== 'string') continue;
    const href = `${publicPath}${file}`;
    if (seen.has(href)) continue;
    seen.add(href);
    buckets.cssLinks.push({ href, rel: 'preload', as: 'style' });
  }
}

/** The data island the served preload script operates on. */
interface PreloadScriptData {
  remotesPath: string;
  remotes: unknown[];
  info: unknown;
  gates: ResolvedPreloadGate[];
  hintGroups: PreloadHintGroup[];
}

type PreloadWindow = Window & {
  __FEDERATION__?: { moduleInfo?: Record<string, unknown> };
};

/**
 * The preload script. The served `preload.js` is this function's source
 * (`fn.toString()`) invoked with the serialized data island and the
 * contributed capability probes, so its logic is typed, compiled and
 * tested like any other backend code.
 *
 * It must stay self-contained — only its parameters and browser globals
 * (`window`, `document`, `fetch`, `Response`, `setTimeout`), never
 * module-scope bindings or syntax that compiles to external helpers —
 * because it executes in the browser with nothing else in scope. The
 * same contract applies to every contributed probe. A test runs the
 * exact served string in a fresh sandbox to enforce that.
 *
 * The fetch shim serves the remotes list without a network hop and
 * holds its response behind a barrier over every registered gate, and
 * the MF runtime snapshot publishes behind the same barrier — the
 * loader chains remote loading on both, and an early publish would let
 * the MF runtime warm every remote entry full-size before the
 * dictionaries arrive. The barrier spans all gate categories: an
 * encoding cannot know which assets the loader will request, so every
 * gating contributor's URLs must land before remote loading starts,
 * while hint groups keep their per-category release timing so asset
 * waves still pipeline as their own dictionary lands. Gates whose
 * declared browser capability the browser lacks are released
 * without fetching their URLs — the fetches would only add transfer
 * burden and delay for nothing. With no gates registered the gate
 * resolves in a microtask, so behavior is identical to the ungated
 * script. Remotes data is not placed on `window` beyond the MF
 * snapshot — nothing reads it as a global.
 */
function runPreloadScript(
  data: PreloadScriptData,
  capabilityProbes: PreloadCapabilityProbeMap,
): void {
  const remotesPath = data.remotesPath;
  const remotes = data.remotes;
  const info = data.info;
  const hintGroups = data.hintGroups;

  // --- Capability probes: a gate may declare a browser capability;
  // each is probed once, lazily, and a gate whose capability the
  // browser lacks is released without fetching its URLs. Probes are
  // contributed by the modules that declare the capabilities; an
  // unknown capability is treated as unsupported (fail-open).
  const probedCapabilities: Record<string, boolean> = {};
  function capabilitySupported(capability: string): boolean {
    if (!(capability in probedCapabilities)) {
      const probe = capabilityProbes[capability];
      try {
        probedCapabilities[capability] = probe ? !!probe() : false;
      } catch (error) {
        probedCapabilities[capability] = false;
      }
    }
    return probedCapabilities[capability];
  }

  // --- Gates: per category, Promise.all of every registered URL's
  // fail-open fetch. The fetch awaits the full body — fetch() resolves
  // on headers, but a dictionary is stored only once its body has
  // arrived — and asks for high priority since gated assets cannot
  // start before it completes. Failures and timeouts resolve, never
  // blocking the app.
  const DEFAULT_GATE_TIMEOUT_MS = 30000;
  const gatePromises: Record<string, Array<Promise<void>>> = {};
  for (const spec of data.gates) {
    if (spec.capability && !capabilitySupported(spec.capability)) {
      continue;
    }
    const timeoutMs = spec.timeoutMs || DEFAULT_GATE_TIMEOUT_MS;
    const promise = Promise.all(
      spec.urls.map(url =>
        Promise.race([
          fetch(url, { priority: 'high' })
            .then(response => response.arrayBuffer())
            .then(() => undefined)
            .catch(() => undefined),
          new Promise<void>(resolve => {
            setTimeout(resolve, timeoutMs);
          }),
        ]),
      ),
    ).then(() => undefined);
    const promises = gatePromises[spec.category] || [];
    promises.push(promise);
    gatePromises[spec.category] = promises;
  }
  function gate(category: string): Promise<void> {
    const promises = gatePromises[category];
    return promises
      ? Promise.all(promises).then(() => undefined)
      : Promise.resolve();
  }
  // The barrier: every registered gate, across all categories. The
  // loader's awaits (shim response, snapshot publication) ride the
  // barrier, so remote loading cannot start before any gating
  // contributor's URLs are fetched — an encoding cannot know which
  // assets the loader will request, so ALL prerequisites hold the loop
  // (conservative rule). Hint waves keep their per-category release
  // timing (pipelining) via gate(category) as before.
  const barrier = Promise.all(Object.values(gatePromises).flat()).then(
    () => undefined,
  );

  // --- Fetch shim: serve the remotes list without a network hop,
  // behind the barrier — the loader chains remote loading on this
  // fetch, so no remote entry can be requested before the gated
  // dictionaries are stored.
  const originalFetch = window.fetch;
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const record = input as { href?: unknown; url?: unknown };
    let url: string;
    if (typeof input === 'string') {
      url = input;
    } else if (record && typeof record.href === 'string') {
      url = record.href;
    } else if (record && typeof record.url === 'string') {
      url = record.url;
    } else {
      url = '';
    }
    if (url.endsWith(remotesPath)) {
      const response = new Response(JSON.stringify(remotes), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
      return barrier.then(() => response);
    }
    return originalFetch(input, init);
  };

  // --- Hint materialization: ungated groups inject immediately, gated
  // groups after their category's gates resolve. Elements are created
  // and href assigned inside the callback — assigning href starts the
  // fetch even on a detached fragment, so it goes last.
  for (const group of hintGroups) {
    const inject = () => {
      const frag = document.createDocumentFragment();
      for (const link of group.links) {
        const el = document.createElement('link');
        el.rel = link.rel;
        if (link.as) {
          el.as = link.as;
        }
        if (link.fetchPriority) {
          el.fetchPriority = link.fetchPriority;
        }
        el.href = link.href;
        frag.appendChild(el);
      }
      document.head.appendChild(frag);
    };
    if (!group.category) {
      inject();
      continue;
    }
    void gate(group.category).then(inject);
  }

  // --- MF runtime snapshot, behind the barrier: an early publish
  // would let the runtime warm every entry full-size. With no gates
  // this resolves in a microtask, before any later script runs.
  void barrier.then(() => {
    const w = window as PreloadWindow;
    w.__FEDERATION__ = w.__FEDERATION__ || {};
    w.__FEDERATION__.moduleInfo = Object.assign(
      w.__FEDERATION__.moduleInfo || {},
      info,
    );
  });
}

/**
 * Build the preload.js body: the preload script's source invoked with
 * the serialized data island (built-in hint groups plus any
 * contributed ones) and the contributed capability probes spliced in
 * as function expressions — plain script source, no eval, so the
 * CSP-safe contract holds. The data is an argument rather than
 * embedded script source, and the function's compiled source is what
 * executes in the browser.
 */
function buildPreloadBody(
  store: PreloadStore,
  contributions: ResolvedPreloadContributions,
): string {
  const data: PreloadScriptData = {
    remotesPath: DYNAMIC_FEATURES_REMOTES_PATH,
    remotes: store.remotes,
    info: store.moduleInfo,
    gates: contributions.gates,
    hintGroups: [...builtInHintGroups(store), ...contributions.hintGroups],
  };
  const probes = Object.entries(contributions.capabilityProbes)
    .map(([name, probe]) => `${JSON.stringify(name)}: ${probe.toString()}`)
    .join(', ');
  return `(${runPreloadScript.toString()})(${JSON.stringify(data)}, {${probes}});`;
}

/** Compute a content hash (8 hex chars) for use as an ETag. */
function contentHash(body: string): string {
  return createHash('sha256').update(body).digest('hex').slice(0, 8);
}

/**
 * Mount the preload endpoint serving `preload.js` — the URL referenced
 * in the app's `index.html` `<script defer>` tag — with revalidation
 * caching (no-cache + ETag for 304 responses). The store is populated
 * by the remotes router's startup hook, which completes before any
 * request; the registered preload contributions are awaited (bounded)
 * before the body is built and cached.
 */
export function mountPreloadEndpoint(
  router: Router,
  store: PreloadStore,
): void {
  let cachedBody: string | undefined;
  let cachedETag: string | undefined;

  router.get('/preload.js', (req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');

    void (async () => {
      if (store.remotes.length === 0) {
        res.send('// dynamic-features-preload: no preload data available\n');
        return;
      }
      if (!cachedBody) {
        const contributions = await getPreloadContributions();
        cachedBody = buildPreloadBody(store, contributions);
        cachedETag = `"${contentHash(cachedBody)}"`;
      }
      res.setHeader('ETag', cachedETag!);

      if (req.headers['if-none-match'] === cachedETag) {
        res.status(304).end();
        return;
      }

      res.send(cachedBody);
    })().catch(() => {
      if (!res.headersSent) {
        res.status(500).end();
      }
    });
  });
}
