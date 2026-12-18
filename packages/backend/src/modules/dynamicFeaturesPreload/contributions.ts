/**
 * Preload contributions for the dynamic-features preload script.
 *
 * Backend features register gates — remote-asset loading waits until the
 * browser has fetched the given URLs — and hint groups of preload links.
 * The compression dictionary middleware is the consumer: it gates each
 * asset class's loading on its dictionary being downloaded first.
 *
 * A gate may declare a browser capability: the module that declares the
 * capability also registers its probe, and the preload script releases
 * such gates without fetching when the browser lacks the capability.
 *
 * Naming taxonomy: `*Contribution` types are the backend registration
 * inputs; `Resolved*` types are the settled results embedded, serialized,
 * in the served script (the browser-side contract); `PreloadHintGroup`
 * and `PreloadLinkSpec` are neutral value types that cross that boundary
 * unchanged — hints have nothing to settle, so their input shape is also
 * their serialized shape.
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

/**
 * A gate registration, the backend input of `addPreloadGates`: the
 * category's remote-asset loading waits until the browser has fetched
 * every URL. Settled by `getPreloadContributions` into a
 * `ResolvedPreloadGate`.
 */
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
  /**
   * Browser capability the gate depends on. The module that declares
   * the capability registers its probe with addPreloadCapabilityProbe.
   * The preload script probes each capability once and releases gates
   * whose declared capability the browser lacks — fetching their URLs
   * would only add transfer burden. A capability with no registered
   * probe is treated as unsupported (fail-open).
   */
  capability?: string;
}

/**
 * One preload link for the served script to inject: the browser starts
 * fetching the href early, at the given priority.
 */
export interface PreloadLinkSpec {
  href: string;
  /** The link's `rel`: `modulepreload` for ESM, `preload` otherwise. */
  rel: 'preload' | 'modulepreload';
  /** The link's `as` attribute (e.g. 'script', 'style'); omit for modulepreload. */
  as?: string;
  /** The link's `fetchpriority` attribute. */
  fetchPriority?: 'high' | 'low' | 'auto';
}

/**
 * A group of preload links, optionally held behind a gate category —
 * the registration input of `addPreloadHints` and, unchanged, part of
 * the settled result.
 */
export interface PreloadHintGroup {
  /**
   * Hint group category: when given, the links materialize only after
   * that category's gates resolve; otherwise they inject immediately.
   */
  category?: string;
  links: PreloadLinkSpec[];
}

/**
 * A gate as settled for the served script: the registration's URLs
 * resolved to plain strings — the shape serialized into the data island.
 */
export interface ResolvedPreloadGate {
  category: string;
  urls: string[];
  timeoutMs?: number;
  capability?: string;
}

/**
 * Browser-capability probes keyed by capability name. The probes'
 * compiled sources are spliced into the served script as its second
 * argument.
 */
export type PreloadCapabilityProbeMap = Record<string, () => boolean>;

/** The settled contributions the preload script is built from. */
export interface ResolvedPreloadContributions {
  gates: ResolvedPreloadGate[];
  hintGroups: PreloadHintGroup[];
  capabilityProbes: PreloadCapabilityProbeMap;
}

/**
 * A diagnostic emitted when registered gates do not settle within the
 * contribution deadline and are dropped from the served script.
 */
export interface PreloadContributionDiagnostic {
  type: 'contribution-gates-dropped';
  /** Categories whose gate URLs did not settle by the deadline. */
  droppedCategories: string[];
  /** The deadline that was exceeded. */
  timeoutMs: number;
}

let registeredGates: Array<{
  spec: PreloadGateContribution;
  urls: Promise<string[]>;
}> = [];
let registeredHints: PreloadHintGroup[] = [];
const registeredCapabilityProbes = new Map<string, () => boolean>();

/** The deadline `getPreloadContributions` waits for gate URLs. */
let contributionTimeoutMs = 10_000;
let contributionDiagnostics:
  ((event: PreloadContributionDiagnostic) => void) | undefined;

/**
 * Override the deadline `getPreloadContributions` waits for gate URLs.
 * Gate URL promises settle when their contributor's scan/build does,
 * which scales with fleet size — a contributor that needs longer sets
 * this via config. Ignored when `undefined`.
 */
export function setPreloadContributionTimeout(
  timeoutMs: number | undefined,
): void {
  if (timeoutMs !== undefined) {
    contributionTimeoutMs = timeoutMs;
  }
}

/**
 * Wires the sink receiving contribution diagnostics (gate drops), or
 * clears it with `undefined`.
 */
export function setPreloadContributionDiagnostics(
  sink: ((event: PreloadContributionDiagnostic) => void) | undefined,
): void {
  contributionDiagnostics = sink;
}

/**
 * Register a gate contribution. Multiple contributions on one category
 * compose as `Promise.all` of every registered URL's fetch. The URLs
 * settle asynchronously — registration itself is synchronous so wiring
 * never races the first preload.js build.
 */
export function addPreloadGates(spec: PreloadGateContribution): void {
  registeredGates.push({
    spec,
    // Rejection settles to no URLs: the gate is simply not served.
    urls: Promise.resolve(spec.urls).catch(() => [] as string[]),
  });
}

/** Register a hint group contribution. */
export function addPreloadHints(spec: PreloadHintGroup): void {
  registeredHints.push(spec);
}

/**
 * Register the probe for a browser capability. The probe's compiled
 * source is embedded in preload.js and executes in the browser: it must
 * be self-contained (browser globals only, no module-scope bindings),
 * must never throw, and returns whether the browser has the capability.
 * Capability names are owned by the contributing module (exported
 * constants); later registrations for the same capability win.
 */
export function addPreloadCapabilityProbe(
  capability: string,
  probe: () => boolean,
): void {
  registeredCapabilityProbes.set(capability, probe);
}

/**
 * The settled contributions for the preload script: gates whose URLs
 * resolved (bounded so a slow contributor cannot leave the script
 * gate-less) and every registered hint group. Gates not settled by the
 * deadline are dropped, never awaited past it, and reported through
 * the contribution diagnostics sink.
 */
export async function getPreloadContributions(
  timeoutMs = contributionTimeoutMs,
): Promise<ResolvedPreloadContributions> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settledUrls = new Map<(typeof registeredGates)[number], string[]>();
  try {
    await Promise.race([
      Promise.all(
        registeredGates.map(entry =>
          entry.urls.then(urls => {
            settledUrls.set(entry, urls);
          }),
        ),
      ),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  const droppedCategories = registeredGates
    .filter(entry => !settledUrls.has(entry))
    .map(entry => entry.spec.category);
  if (droppedCategories.length > 0) {
    contributionDiagnostics?.({
      type: 'contribution-gates-dropped',
      droppedCategories,
      timeoutMs,
    });
  }
  return {
    gates: registeredGates
      .filter(entry => (settledUrls.get(entry) ?? []).length > 0)
      .map(entry => ({
        // Explicit field order: the data island's serialization must
        // not depend on a contributor's literal key order.
        category: entry.spec.category,
        urls: settledUrls.get(entry) ?? [],
        timeoutMs: entry.spec.timeoutMs,
        capability: entry.spec.capability,
      })),
    hintGroups: registeredHints,
    capabilityProbes: Object.fromEntries(registeredCapabilityProbes),
  };
}

/** @internal Test-only: clear the registered contributions. */
export function resetPreloadContributionsForTest(): void {
  registeredGates = [];
  registeredHints = [];
  registeredCapabilityProbes.clear();
  contributionTimeoutMs = 10_000;
  contributionDiagnostics = undefined;
}
