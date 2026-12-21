import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  type CatalogClient,
  type CatalogEntity,
  captureSnapshot,
  createCatalogClient,
  diffSnapshots,
  parseSnapshot,
  type IntegritySnapshot,
  SEED_ENTITY_REF,
  SEED_LOCATION_TARGET,
  seedCatalog,
} from "../playwright/support/upgrade/data-integrity";

const cli = fileURLToPath(
  new URL("../playwright/support/upgrade/integrity-cli.ts", import.meta.url),
);

const seedEntity: CatalogEntity = {
  kind: "Component",
  metadata: { name: "wayback-archive", namespace: "default", uid: "seed-uid", description: "d" },
  spec: { type: "service", owner: "team-a" },
};

function snapshot(overrides: Partial<IntegritySnapshot> = {}): IntegritySnapshot {
  return {
    version: 1,
    capturedAt: "2026-12-08T00:00:00.000Z",
    entities: { "component:default/a": "uid-a", [SEED_ENTITY_REF]: "seed-uid" },
    locations: { "loc-1": "https://example.com/a.yaml" },
    seed: { ref: SEED_ENTITY_REF, uid: "seed-uid", description: "d", spec: { type: "service" } },
    ...overrides,
  };
}

function fakeClient(entities: CatalogEntity[], seed = true): CatalogClient {
  return {
    listEntities: () => Promise.resolve(entities),
    listLocations: () => Promise.resolve([{ id: "loc-1", target: "https://example.com/a.yaml" }]),
    getEntity: () => Promise.resolve(seed ? seedEntity : undefined),
    registerLocation: () => Promise.resolve(),
  };
}

describe("diffSnapshots", () => {
  it("accepts identical snapshots and data added afterwards", () => {
    const after = snapshot({
      entities: { ...snapshot().entities, "component:default/new": "uid-new" },
      locations: { ...snapshot().locations, "loc-2": "https://example.com/b.yaml" },
    });
    expect(diffSnapshots(snapshot(), after)).toEqual([]);
  });

  it("reports missing entities, recreated entities and lost locations", () => {
    const after = snapshot({
      entities: { [SEED_ENTITY_REF]: "other-uid" },
      locations: {},
    });
    expect(diffSnapshots(snapshot(), after)).toEqual([
      "1 entities missing: component:default/a",
      `1 entities recreated with a new uid: ${SEED_ENTITY_REF}`,
      "1 locations missing: loc-1 (https://example.com/a.yaml)",
    ]);
  });

  it("reports a changed seed entity", () => {
    const after = snapshot({ seed: { ...snapshot().seed, spec: { type: "website" } } });
    const problems = diffSnapshots(snapshot(), after);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("Seed entity changed");
  });

  it("caps how many refs a problem lists", () => {
    const entities = Object.fromEntries(
      Array.from({ length: 25 }, (_, index) => [`component:default/e${index}`, `uid-${index}`]),
    );
    const [problem] = diffSnapshots(
      snapshot({ entities }),
      snapshot({ entities: {}, seed: snapshot().seed }),
    );
    expect(problem).toMatch(/^25 entities missing: .* and 5 more$/u);
  });

  it("refuses to compare different snapshot versions", () => {
    expect(diffSnapshots(snapshot(), snapshot({ version: 2 }))).toEqual([
      "Snapshot version 1 cannot be compared with 2",
    ]);
  });
});

describe("captureSnapshot", () => {
  it("keys entities by lower-case ref and defaults the namespace", async () => {
    const result = await captureSnapshot(
      fakeClient([{ kind: "User", metadata: { name: "Guest", uid: "u1" } }, seedEntity]),
      () => new Date("2026-12-08T00:00:00Z"),
    );
    expect(result.entities).toEqual({ "user:default/guest": "u1", [SEED_ENTITY_REF]: "seed-uid" });
    expect(result.locations).toEqual({ "loc-1": "https://example.com/a.yaml" });
    expect(result.seed).toEqual({
      ref: SEED_ENTITY_REF,
      uid: "seed-uid",
      description: "d",
      spec: seedEntity.spec,
    });
    expect(result.capturedAt).toBe("2026-12-08T00:00:00.000Z");
  });

  it("fails when the seed entity is absent", async () => {
    await expect(captureSnapshot(fakeClient([], false))).rejects.toThrow(
      /seeding failed or the upgrade lost it/u,
    );
  });
});

describe("seedCatalog", () => {
  it("registers the pinned location and polls until the entity appears", async () => {
    const registered: string[] = [];
    let lookups = 0;
    const client: CatalogClient = {
      ...fakeClient([]),
      registerLocation: (target) => {
        registered.push(target);
        return Promise.resolve();
      },
      getEntity: () => Promise.resolve(++lookups >= 3 ? seedEntity : undefined),
    };
    await seedCatalog(client, { attempts: 5, intervalMs: 1 });
    expect(registered).toEqual([SEED_LOCATION_TARGET]);
    expect(lookups).toBe(3);
  });

  it("gives up after the last attempt", async () => {
    await expect(
      seedCatalog(fakeClient([], false), { attempts: 2, intervalMs: 1 }),
    ).rejects.toThrow(/did not appear/u);
  });
});

type Route = (url: URL, method: string) => { status: number; body?: unknown };

let server: Server | undefined;
const tempDirs: string[] = [];

afterEach(() => {
  server?.close();
  server = undefined;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function serve(route: Route): Promise<{ baseUrl: string; requests: string[] }> {
  const requests: string[] = [];
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    requests.push(`${req.method} ${url.pathname}${url.search} ${req.headers.authorization}`);
    const { status, body } = route(url, req.method ?? "GET");
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(body === undefined ? "" : JSON.stringify(body));
  });
  const listening = server;
  await new Promise<void>((resolve) => {
    listening.listen(0, "127.0.0.1", resolve);
  });
  const address = listening.address();
  if (address === null || typeof address === "string") {
    throw new Error("Test server has no port");
  }
  const { port } = address;
  return { baseUrl: `http://127.0.0.1:${port}/`, requests };
}

function catalogRoute(entities: CatalogEntity[]): Route {
  return (url, method) => {
    if (url.pathname === "/api/catalog/entities/by-query") {
      // Two pages, to exercise the cursor.
      const cursor = url.searchParams.get("cursor");
      return cursor === null
        ? { status: 200, body: { items: entities.slice(0, 1), pageInfo: { nextCursor: "c2" } } }
        : { status: 200, body: { items: entities.slice(1), pageInfo: {} } };
    }
    if (url.pathname === "/api/catalog/locations") {
      return method === "POST"
        ? { status: 409 }
        : { status: 200, body: [{ data: { id: "loc-1", target: "https://example.com/a.yaml" } }] };
    }
    if (url.pathname === "/api/catalog/entities/by-name/component/default/wayback-archive") {
      return { status: 200, body: seedEntity };
    }
    return { status: 404 };
  };
}

describe("createCatalogClient", () => {
  it("follows the cursor, sends the token and tolerates an existing location", async () => {
    const entities = [{ kind: "User", metadata: { name: "a", uid: "u" } }, seedEntity];
    const { baseUrl, requests } = await serve(catalogRoute(entities));
    const client = createCatalogClient(baseUrl, "secret");

    await client.registerLocation(SEED_LOCATION_TARGET);
    expect(await client.listEntities()).toEqual(entities);
    expect(await client.getEntity("component:default/missing")).toBeUndefined();
    expect(requests.every((line) => line.endsWith("Bearer secret"))).toBe(true);
    expect(requests.some((line) => line.includes("limit=500") && line.includes("cursor=c2"))).toBe(
      true,
    );
  });

  it("throws on an error status", async () => {
    const { baseUrl } = await serve(() => ({ status: 401 }));
    await expect(createCatalogClient(baseUrl, "t").listLocations()).rejects.toThrow(
      "GET /locations returned 401",
    );
  });

  it("fails registration on any error other than an existing location", async () => {
    const { baseUrl } = await serve(() => ({ status: 403 }));
    await expect(
      createCatalogClient(baseUrl, "t").registerLocation(SEED_LOCATION_TARGET),
    ).rejects.toThrow(/returned 403/u);
  });
});

function runCli(args: string[], baseUrl: string): Promise<{ code: number | null; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: { PATH: process.env.PATH, BASE_URL: baseUrl },
    });
    let err = "";
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString();
    });
    child.on("close", (code) => {
      resolve({ code, err });
    });
  });
}

describe("integrity-cli", () => {
  it("captures a snapshot, then fails verify when an entity is gone", async () => {
    const entities: CatalogEntity[] = [
      { kind: "User", metadata: { name: "a", uid: "u" } },
      seedEntity,
    ];
    const { baseUrl } = await serve(catalogRoute(entities));
    const dir = mkdtempSync(join(tmpdir(), "integrity-"));
    tempDirs.push(dir);
    const file = join(dir, "snapshot.json");

    expect((await runCli(["capture", file], baseUrl)).code).toBe(0);
    const saved = parseSnapshot(readFileSync(file, "utf8"));
    expect(Object.keys(saved.entities)).toEqual(["user:default/a", SEED_ENTITY_REF]);
    expect((await runCli(["verify", file], baseUrl)).code).toBe(0);

    entities.shift();
    const verify = await runCli(["verify", file], baseUrl);
    expect(verify.code).toBe(1);
    expect(verify.err).toContain("1 entities missing: user:default/a");
  });

  it("prints usage without a command", async () => {
    expect((await runCli([], "http://127.0.0.1:1")).code).toBe(2);
  });
});
