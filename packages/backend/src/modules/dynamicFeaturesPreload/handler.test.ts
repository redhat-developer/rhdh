import express from 'express';

import { createServer, type Server } from 'node:http';
import vm from 'node:vm';

import {
  addPreloadCapabilityProbe,
  addPreloadGates,
  addPreloadHints,
  resetPreloadContributionsForTest,
} from './contributions';
import { mountPreloadEndpoint } from './handler';
import { DYNAMIC_FEATURES_REMOTES_PATH } from './paths';
import { createPreloadStore, type PreloadStore } from './store';

/**
 * The served preload.js is a self-contained function invoked with the
 * serialized data island. These tests execute the exact served string
 * in a fresh sandbox (window === globalThis, like a browser) — any
 * module-scope reference in the function throws there — and verify its
 * behavior: gate composition, the remotes shim, the MF runtime
 * snapshot publication, and hint materialization.
 */
describe('preload.js contributions', () => {
  let server: Server | undefined;

  beforeEach(() => {
    resetPreloadContributionsForTest();
  });

  afterEach(async () => {
    if (server) {
      await new Promise(resolve => server!.close(resolve));
      server = undefined;
    }
  });

  function testStore(): PreloadStore {
    const store = createPreloadStore();
    store.remotes = [
      {
        packageName: '@internal/test-plugin',
        remoteInfo: {
          name: '@internal/test-plugin',
          entry:
            '/.backstage/dynamic-features/remotes/@internal/test-plugin/remoteEntry.0123456789abcdef.js',
        },
        exposedModules: ['.'],
      },
    ];
    (store.moduleInfo as Record<string, unknown>)['@internal/test-plugin'] = {
      id: '@internal/test-plugin',
      version: '1.0.0',
      // Snapshots carry the entry file name as a string (hashed by the
      // resolver before snapshot generation).
      remoteEntry: 'remoteEntry.0123456789abcdef.js',
      publicPath: '/.backstage/dynamic-features/remotes/@internal/test-plugin/',
      remoteEntryType: 'module',
      modules: [
        {
          id: '.',
          assets: {
            js: {
              sync: [
                'static/__federation_expose_default_export.aaa.chunk.js',
                'static/1805.bbb.chunk.js',
              ],
            },
            css: { sync: ['static/style.ccc.css'] },
          },
        },
      ],
    };
    return store;
  }

  async function startEndpoint(store: PreloadStore): Promise<string> {
    const app = express();
    mountPreloadEndpoint(app, store);
    server = createServer(app);
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const port = (server!.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/preload.js`);
    return res.text();
  }

  /**
   * Run the served script in a fresh context where window is the
   * global object. Gate fetches return a controllable body promise;
   * created link elements and fragments are recorded for inspection.
   * The link-element stub doubles as the capability probe's
   * `relList.supports` stand-in, and `isSecureContext` drives the
   * probe's secure-context leg.
   */
  function executeServedScript(
    body: string,
    {
      cdtSupported = true,
      isSecureContext = true,
    }: { cdtSupported?: boolean; isSecureContext?: boolean } = {},
  ) {
    const gateFetches: Array<{
      url: string;
      init?: unknown;
      resolveBody: () => void;
    }> = [];
    const fragments: Array<Array<Record<string, unknown>>> = [];
    class FakeResponse {
      constructor(
        public bodyText: string,
        public init: unknown,
      ) {}
    }
    const sandbox: Record<string, unknown> = {
      setTimeout: (fn: () => void, ms?: number) =>
        setTimeout(fn, ms) as unknown as number,
      Response: FakeResponse,
      isSecureContext,
      fetch: (input: unknown, init?: unknown) => {
        const url = String(input);
        let resolveBody!: () => void;
        const bodyReady = new Promise<void>(resolve => {
          resolveBody = resolve;
        });
        gateFetches.push({ url, init, resolveBody });
        return Promise.resolve({ arrayBuffer: () => bodyReady });
      },
      document: {
        createElement: () =>
          ({ relList: { supports: () => cdtSupported } }) as Record<
            string,
            unknown
          >,
        createDocumentFragment: () => {
          const children: Array<Record<string, unknown>> = [];
          fragments.push(children);
          return {
            appendChild: (el: Record<string, unknown>) => {
              children.push(el);
            },
          };
        },
        head: { appendChild: () => undefined },
      },
    };
    sandbox.window = sandbox;
    // Under jest coverage the served function source — and, now, any
    // contributed probe's source — carries istanbul counters referencing
    // module-scope cov_* bindings from their defining files; stub each
    // so the sandbox exercises the script logic itself. Production
    // builds inject nothing (target ES2024, importHelpers disabled,
    // unminified) — any other module-scope reference still throws here.
    const covNames = body.match(/cov_[a-z0-9]+/g) ?? [];
    for (const covName of new Set(covNames)) {
      const counters: Record<PropertyKey, number> = {};
      const index = new Proxy(counters, {
        get: (target, prop) => target[prop] ?? 0,
        set: (target, prop, value) => {
          target[prop] = value;
          return true;
        },
      });
      const nested = new Proxy({} as Record<PropertyKey, unknown>, {
        get: () => index,
      });
      sandbox[covName] = () => ({ f: index, s: index, b: nested });
    }
    vm.createContext(sandbox);
    vm.runInContext(body, sandbox);
    const win = sandbox.window as unknown as {
      __FEDERATION__?: { moduleInfo?: Record<string, unknown> };
      fetch: (input: string) => Promise<FakeResponse>;
    };
    return { win, gateFetches, fragments, FakeResponse };
  }

  const flush = () => new Promise(resolve => setTimeout(resolve, 10));

  /**
   * The realistic compression-dictionary probe, as the middleware
   * registers it: consults the sandbox's window.isSecureContext and the
   * link-element stub's relList.supports, fail-safe to false. Its
   * source is spliced into the served body, so the stubs steer it.
   */
  function registerCdtProbe(): void {
    addPreloadCapabilityProbe('compression-dictionary', () => {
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
  }

  it('executes self-contained with no gates: hints, snapshot and shim', async () => {
    const body = await startEndpoint(testStore());
    const { win, fragments, FakeResponse } = executeServedScript(body);
    await flush();

    // CSS injects immediately; the gated groups (entries, expose and
    // sync chunks) resolve in microtasks with no gates registered.
    const links = fragments.flat();
    expect(
      links.some(
        l =>
          l.rel === 'preload' &&
          l.as === 'style' &&
          String(l.href).endsWith('style.ccc.css'),
      ),
    ).toBe(true);
    expect(
      links.some(
        l =>
          l.rel === 'modulepreload' &&
          String(l.href).includes('remoteEntry.0123456789abcdef'),
      ),
    ).toBe(true);
    expect(
      links.some(
        l =>
          l.rel === 'modulepreload' &&
          l.fetchPriority === 'low' &&
          String(l.href).includes('__federation_expose_default_export'),
      ),
    ).toBe(true);
    expect(links.some(l => String(l.href).includes('1805.bbb.chunk.js'))).toBe(
      true,
    );

    // The MF runtime snapshot publishes in a microtask.
    expect(
      win.__FEDERATION__?.moduleInfo?.['@internal/test-plugin'],
    ).toMatchObject({ remoteEntry: 'remoteEntry.0123456789abcdef.js' });

    // The fetch shim serves the remotes list without a network hop.
    const response = await win.fetch(DYNAMIC_FEATURES_REMOTES_PATH);
    expect(response).toBeInstanceOf(FakeResponse);
    expect(JSON.parse(response.bodyText)[0].packageName).toBe(
      '@internal/test-plugin',
    );
  });

  it('defers the shim, snapshot and gated hints until the dictionary body arrives', async () => {
    registerCdtProbe();
    addPreloadGates({
      category: 'snapshot',
      capability: 'compression-dictionary',
      urls: ['/.backstage/dynamic-features/dictionaries/remote-entry-abc.dat'],
    });
    const body = await startEndpoint(testStore());
    const { win, gateFetches, fragments } = executeServedScript(body);

    expect(gateFetches.map(f => f.url)).toEqual([
      '/.backstage/dynamic-features/dictionaries/remote-entry-abc.dat',
    ]);
    // The gate fetch asks for high priority: the gated assets cannot
    // start before it completes, and it races the app shell.
    expect(gateFetches[0].init).toEqual({ priority: 'high' });

    // Nothing publishes or materializes while the dictionary body is
    // in flight, and the shim's response stays pending.
    expect(win.__FEDERATION__).toBeUndefined();
    expect(
      fragments.flat().some(l => String(l.href).includes('remoteEntry')),
    ).toBe(false);
    let shimSettled = false;
    void win.fetch(DYNAMIC_FEATURES_REMOTES_PATH).then(() => {
      shimSettled = true;
    });
    await flush();
    expect(shimSettled).toBe(false);

    // The gate opens on the response body, not on its headers — the
    // arrayBuffer resolution is what releases everything.
    gateFetches[0].resolveBody();
    await flush();
    expect(shimSettled).toBe(true);
    expect(
      win.__FEDERATION__?.moduleInfo?.['@internal/test-plugin'],
    ).toMatchObject({ remoteEntry: 'remoteEntry.0123456789abcdef.js' });
    expect(
      fragments.flat().some(l => String(l.href).includes('remoteEntry')),
    ).toBe(true);
  });

  it('holds the loader loop on every gate while hint waves release per category', async () => {
    registerCdtProbe();
    addPreloadGates({
      category: 'snapshot',
      capability: 'compression-dictionary',
      urls: ['/.backstage/dynamic-features/dictionaries/remote-entry-abc.dat'],
    });
    addPreloadGates({
      category: 'expose-chunks',
      capability: 'compression-dictionary',
      urls: ['/.backstage/dynamic-features/dictionaries/expose-chunk-def.dat'],
    });
    const body = await startEndpoint(testStore());
    const { win, gateFetches, fragments } = executeServedScript(body);

    expect(gateFetches.map(f => f.url)).toEqual([
      '/.backstage/dynamic-features/dictionaries/remote-entry-abc.dat',
      '/.backstage/dynamic-features/dictionaries/expose-chunk-def.dat',
    ]);

    // While both dictionary bodies are in flight nothing publishes,
    // materializes or settles: the loop awaits every category's gate.
    expect(win.__FEDERATION__).toBeUndefined();
    let shimSettled = false;
    void win.fetch(DYNAMIC_FEATURES_REMOTES_PATH).then(() => {
      shimSettled = true;
    });
    await flush();
    expect(shimSettled).toBe(false);
    expect(
      fragments.flat().some(l => String(l.href).includes('remoteEntry')),
    ).toBe(false);
    expect(
      fragments
        .flat()
        .some(l => String(l.href).includes('__federation_expose')),
    ).toBe(false);

    // The expose dictionary landing releases only the expose hint wave
    // (pipelining); the loop still waits on the entry dictionary.
    gateFetches[1].resolveBody();
    await flush();
    expect(
      fragments
        .flat()
        .some(l => String(l.href).includes('__federation_expose')),
    ).toBe(true);
    expect(
      fragments.flat().some(l => String(l.href).includes('remoteEntry')),
    ).toBe(false);
    expect(win.__FEDERATION__).toBeUndefined();
    expect(shimSettled).toBe(false);

    // The last dictionary landing opens the barrier: the shim response
    // and the MF runtime snapshot follow.
    gateFetches[0].resolveBody();
    await flush();
    expect(shimSettled).toBe(true);
    expect(
      win.__FEDERATION__?.moduleInfo?.['@internal/test-plugin'],
    ).toMatchObject({ remoteEntry: 'remoteEntry.0123456789abcdef.js' });
    expect(
      fragments.flat().some(l => String(l.href).includes('remoteEntry')),
    ).toBe(true);

    // Symmetric direction: with only the entry dictionary landed the
    // entry wave releases, but the loop keeps waiting for the expose
    // dictionary — no chunk request can fire dictionary-less.
    const reverse = executeServedScript(body);
    let reverseShimSettled = false;
    void reverse.win.fetch(DYNAMIC_FEATURES_REMOTES_PATH).then(() => {
      reverseShimSettled = true;
    });
    reverse.gateFetches[0].resolveBody();
    await flush();
    expect(
      reverse.fragments
        .flat()
        .some(l => String(l.href).includes('remoteEntry')),
    ).toBe(true);
    expect(
      reverse.fragments
        .flat()
        .some(l => String(l.href).includes('__federation_expose')),
    ).toBe(false);
    expect(reverse.win.__FEDERATION__).toBeUndefined();
    expect(reverseShimSettled).toBe(false);
  });

  it('releases capability-marked gates without fetching when the browser lacks the capability', async () => {
    registerCdtProbe();
    addPreloadGates({
      category: 'snapshot',
      capability: 'compression-dictionary',
      urls: ['/.backstage/dynamic-features/dictionaries/remote-entry-abc.dat'],
    });
    const body = await startEndpoint(testStore());

    // No relList support: no dictionary fetch, everything resolves in
    // microtasks as if no gate were registered.
    const unsupported = executeServedScript(body, { cdtSupported: false });
    expect(unsupported.gateFetches).toEqual([]);
    await flush();
    expect(
      unsupported.win.__FEDERATION__?.moduleInfo?.['@internal/test-plugin'],
    ).toMatchObject({ remoteEntry: 'remoteEntry.0123456789abcdef.js' });
    expect(
      unsupported.fragments
        .flat()
        .some(l => String(l.href).includes('remoteEntry')),
    ).toBe(true);
    const response = await unsupported.win.fetch(DYNAMIC_FEATURES_REMOTES_PATH);
    expect(JSON.parse(response.bodyText)[0].packageName).toBe(
      '@internal/test-plugin',
    );

    // Insecure context (plain http): the probe fails safe, same skip.
    const insecure = executeServedScript(body, { isSecureContext: false });
    expect(insecure.gateFetches).toEqual([]);
  });

  it('treats a gate capability with no registered probe as unsupported', async () => {
    addPreloadGates({
      category: 'snapshot',
      capability: 'no-such-capability',
      urls: ['/.backstage/dynamic-features/dictionaries/remote-entry-abc.dat'],
    });
    const body = await startEndpoint(testStore());
    const { gateFetches, fragments } = executeServedScript(body);

    expect(gateFetches).toEqual([]);
    await flush();
    expect(
      fragments.flat().some(l => String(l.href).includes('remoteEntry')),
    ).toBe(true);
  });

  it('merges contributed hint groups after the built-ins', async () => {
    addPreloadHints({
      category: 'custom',
      links: [{ href: '/custom/asset.mjs', rel: 'modulepreload' }],
    });
    const body = await startEndpoint(testStore());

    // The served shape is `(fn)({data}, {probes});` — with no probes
    // registered the data island ends right before the empty map.
    const dataStart = body.indexOf('({"remotesPath":');
    expect(dataStart).toBeGreaterThan(0);
    expect(body.endsWith(', {});')).toBe(true);
    const data = JSON.parse(body.slice(dataStart + 1, -6));
    expect(data.hintGroups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: 'custom',
          links: [{ href: '/custom/asset.mjs', rel: 'modulepreload' }],
        }),
      ]),
    );
  });
});
