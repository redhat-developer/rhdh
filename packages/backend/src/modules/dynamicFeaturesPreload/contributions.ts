/**
 * Preload contributions for the dynamic-features preload script.
 *
 * Backend features register gates — remote-asset loading waits until the
 * browser has fetched the given URLs — and hint groups of preload links.
 * The compression dictionary middleware is the consumer: it gates each
 * asset class's loading on its dictionary being downloaded first.
 */

/**
 * Reserved category gating all remote loading: the remotes fetch shim
 * response, the MF runtime snapshot publication, and the entry preload
 * hints all wait for it.
 */
export const PRELOAD_GATE_SNAPSHOT = 'snapshot';

/** Category gating the expose-chunk hint group. */
export const PRELOAD_GATE_EXPOSE_CHUNKS = 'expose-chunks';

/** Category gating the sync-chunk hint group. */
export const PRELOAD_GATE_STATIC_CHUNKS = 'static-chunks';

export interface PreloadGateContribution {
  /** Gate category; multiple contributions on one category compose. */
  category: string;
  /**
   * URLs the browser must fetch before the category's gate resolves. A
   * promise registers the eventual URLs.
   */
  urls: string[] | Promise<string[]>;
  /** Fail-open horizon per URL. Default 30_000. */
  timeoutMs?: number;
}

export interface PreloadLinkSpec {
  href: string;
  rel: 'preload' | 'modulepreload';
  as?: string;
  fetchPriority?: 'high' | 'low' | 'auto';
}

export interface PreloadHintsContribution {
  /**
   * Hint group category: when given, the links materialize only after
   * that category's gates resolve; otherwise they inject immediately.
   */
  category?: string;
  links: PreloadLinkSpec[];
}

export interface PreloadGate {
  category: string;
  urls: string[];
  timeoutMs?: number;
}

export interface PreloadContributions {
  gates: PreloadGate[];
  hintGroups: PreloadHintsContribution[];
}

interface RegisteredGate {
  category: string;
  timeoutMs?: number;
  urls: string[];
  ready: Promise<void>;
}

let registeredGates: RegisteredGate[] = [];
let registeredHints: PreloadHintsContribution[] = [];

/**
 * Register a gate contribution. Multiple contributions on one category
 * compose as `Promise.all` of every registered URL's fetch.
 */
export function addPreloadGates(spec: PreloadGateContribution): void {
  const gate: RegisteredGate = {
    category: spec.category,
    timeoutMs: spec.timeoutMs,
    urls: [],
    ready: Promise.resolve(spec.urls)
      .then(urls => {
        gate.urls = urls;
      })
      .catch(() => {}),
  };
  registeredGates.push(gate);
}

/** Register a hint group contribution. */
export function addPreloadHints(spec: PreloadHintsContribution): void {
  registeredHints.push(spec);
}

/**
 * The settled contributions for the preload script: gates whose URLs
 * resolved (bounded so a slow contributor cannot leave the script
 * gate-less) and every registered hint group.
 */
export async function getPreloadContributions(
  timeoutMs = 10_000,
): Promise<PreloadContributions> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(registeredGates.map(gate => gate.ready)),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  return {
    gates: registeredGates
      .filter(gate => gate.urls.length > 0)
      .map(gate => ({
        category: gate.category,
        urls: gate.urls,
        timeoutMs: gate.timeoutMs,
      })),
    hintGroups: registeredHints,
  };
}

/** @internal Test-only: clear the registered contributions. */
export function resetPreloadContributionsForTest(): void {
  registeredGates = [];
  registeredHints = [];
}
