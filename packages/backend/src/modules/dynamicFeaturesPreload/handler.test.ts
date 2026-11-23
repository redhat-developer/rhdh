import express from 'express';

import { createServer, type Server } from 'node:http';
import vm from 'node:vm';

import {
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
   */
  function executeServedScript(body: string) {
    const gateFetches: Array<{ url: string; resolveBody: () => void }> = [];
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
      fetch: (input: unknown) => {
        const url = String(input);
        let resolveBody!: () => void;
        const bodyReady = new Promise<void>(resolve => {
          resolveBody = resolve;
        });
        gateFetches.push({ url, resolveBody });
        return Promise.resolve({ arrayBuffer: () => bodyReady });
      },
      document: {
        createElement: () => ({}) as Record<string, unknown>,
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
    // Under jest coverage the served function source carries istanbul
    // counters referencing a module-scope cov_* binding; stub it so the
    // sandbox exercises the script logic itself. Production builds
    // inject nothing (target ES2024, importHelpers disabled,
    // unminified) — any other module-scope reference still throws here.
    const covName = body.match(/cov_[a-z0-9]+/)?.[0];
    if (covName) {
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
    addPreloadGates({
      category: 'snapshot',
      urls: ['/.backstage/dynamic-features/dictionaries/remote-entry-abc.dat'],
    });
    const body = await startEndpoint(testStore());
    const { win, gateFetches, fragments } = executeServedScript(body);

    expect(gateFetches.map(f => f.url)).toEqual([
      '/.backstage/dynamic-features/dictionaries/remote-entry-abc.dat',
    ]);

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

  it('merges contributed hint groups after the built-ins', async () => {
    addPreloadHints({
      category: 'custom',
      links: [{ href: '/custom/asset.mjs', rel: 'modulepreload' }],
    });
    const body = await startEndpoint(testStore());

    const dataStart = body.indexOf('({"remotesPath":');
    expect(dataStart).toBeGreaterThan(0);
    const data = JSON.parse(body.slice(dataStart + 1, -2));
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
