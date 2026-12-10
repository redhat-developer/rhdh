/**
 * Upgrade data integrity: capture what RHDH holds before an upgrade, then check
 * that every later version still holds it.
 *
 * The snapshot is taken once, on the first version. Each hop of an upgrade path
 * is compared against that same snapshot, so the number of hops is only the
 * number of times `verify` runs.
 *
 * No package imports: integrity-cli.ts runs this with plain `node` before the
 * upgrade, when the E2E dependencies are not installed yet.
 */

export const SNAPSHOT_VERSION = 1;

/**
 * A location registered through the API lives only in the database, unlike the
 * app-config locations, which RHDH recreates on start. It is pinned to a commit
 * so the seeded entity cannot change between capture and verify.
 */
export const SEED_LOCATION_TARGET =
  "https://github.com/backstage/backstage/blob/bcd223f7d604d01d8263023640d2c3c4f8d58f61/packages/catalog-model/examples/components/wayback-archive-component.yaml";
export const SEED_ENTITY_REF = "component:default/wayback-archive";

/** UPGRADE_INTEGRITY_TOKEN, or the static token the CI app-config accepts. */
export function integrityToken(): string {
  return process.env.UPGRADE_INTEGRITY_TOKEN ?? "test-token";
}

export type SeedEntity = {
  ref: string;
  uid: string;
  description: string | undefined;
  spec: unknown;
};

export type IntegritySnapshot = {
  version: number;
  capturedAt: string;
  /** Entity ref to uid. A uid only changes when an entity is deleted and recreated. */
  entities: Record<string, string>;
  /** Location id to target. */
  locations: Record<string, string>;
  seed: SeedEntity;
};

export type CatalogEntity = {
  kind: string;
  metadata: {
    name: string;
    namespace?: string;
    uid?: string;
    description?: string;
  };
  spec?: unknown;
};

export type CatalogLocation = { id: string; target: string };

export type CatalogClient = {
  listEntities(): Promise<CatalogEntity[]>;
  listLocations(): Promise<CatalogLocation[]>;
  getEntity(ref: string): Promise<CatalogEntity | undefined>;
  /** Registers a url location; an existing one is not an error. */
  registerLocation(target: string): Promise<void>;
};

export function entityRef(entity: CatalogEntity): string {
  const namespace = entity.metadata.namespace ?? "default";
  return `${entity.kind}:${namespace}/${entity.metadata.name}`.toLowerCase();
}

function refPath(ref: string): string {
  const match = /^([^:]+):([^/]+)\/(.+)$/u.exec(ref);
  if (!match) {
    throw new Error(`Not an entity ref: ${ref}`);
  }
  const [, kind, namespace, name] = match;
  return [kind, namespace, name].map((part) => encodeURIComponent(part)).join("/");
}

function seedFrom(entity: CatalogEntity): SeedEntity {
  return {
    ref: entityRef(entity),
    uid: entity.metadata.uid ?? "",
    description: entity.metadata.description,
    spec: entity.spec,
  };
}

export async function captureSnapshot(
  client: CatalogClient,
  now: () => Date = () => new Date(),
): Promise<IntegritySnapshot> {
  const [entityList, locationList, seed] = await Promise.all([
    client.listEntities(),
    client.listLocations(),
    client.getEntity(SEED_ENTITY_REF),
  ]);
  if (!seed) {
    throw new Error(
      `Seed entity ${SEED_ENTITY_REF} is missing: seeding failed or the upgrade lost it`,
    );
  }
  const entities: Record<string, string> = {};
  for (const entity of entityList) {
    entities[entityRef(entity)] = entity.metadata.uid ?? "";
  }
  const locations: Record<string, string> = {};
  for (const location of locationList) {
    locations[location.id] = location.target;
  }
  return {
    version: SNAPSHOT_VERSION,
    capturedAt: now().toISOString(),
    entities,
    locations,
    seed: seedFrom(seed),
  };
}

const MAX_LISTED = 20;

function listed(items: string[]): string {
  const shown = items.slice(0, MAX_LISTED).join(", ");
  return items.length > MAX_LISTED ? `${shown} and ${items.length - MAX_LISTED} more` : shown;
}

/**
 * Returns one line per integrity problem; empty means `after` kept everything
 * `before` had. Data added after the capture is not a problem.
 */
export function diffSnapshots(before: IntegritySnapshot, after: IntegritySnapshot): string[] {
  if (before.version !== after.version) {
    return [`Snapshot version ${before.version} cannot be compared with ${after.version}`];
  }
  const problems: string[] = [];

  const missing: string[] = [];
  const recreated: string[] = [];
  for (const [ref, uid] of Object.entries(before.entities)) {
    const afterUid = after.entities[ref];
    if (afterUid === undefined) {
      missing.push(ref);
    } else if (afterUid !== uid) {
      recreated.push(ref);
    }
  }
  if (missing.length > 0) {
    problems.push(`${missing.length} entities missing: ${listed(missing)}`);
  }
  if (recreated.length > 0) {
    problems.push(`${recreated.length} entities recreated with a new uid: ${listed(recreated)}`);
  }

  const lostLocations: string[] = [];
  for (const [id, target] of Object.entries(before.locations)) {
    if (after.locations[id] !== target) {
      lostLocations.push(`${id} (${target})`);
    }
  }
  if (lostLocations.length > 0) {
    problems.push(`${lostLocations.length} locations missing: ${listed(lostLocations)}`);
  }

  if (JSON.stringify(before.seed) !== JSON.stringify(after.seed)) {
    problems.push(
      `Seed entity changed: before ${JSON.stringify(before.seed)}, after ${JSON.stringify(after.seed)}`,
    );
  }
  return problems;
}

export type HttpResponse = { ok: boolean; status: number; json(): Promise<unknown> };

/** The subset of `fetch` the client uses, so a spec can pass Playwright's request context. */
export type FetchLike = (
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string },
) => Promise<HttpResponse>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toEntity(value: unknown): CatalogEntity {
  if (
    !isRecord(value) ||
    typeof value.kind !== "string" ||
    !isRecord(value.metadata) ||
    typeof value.metadata.name !== "string"
  ) {
    throw new TypeError(`Not a catalog entity: ${JSON.stringify(value)}`);
  }
  const { namespace, uid, description } = value.metadata;
  return {
    kind: value.kind,
    metadata: {
      name: value.metadata.name,
      namespace: typeof namespace === "string" ? namespace : undefined,
      uid: typeof uid === "string" ? uid : undefined,
      description: typeof description === "string" ? description : undefined,
    },
    spec: value.spec,
  };
}

function toLocations(value: unknown): CatalogLocation[] {
  if (!Array.isArray(value)) {
    throw new TypeError("Catalog location list is not an array");
  }
  return value.map((row: unknown) => {
    if (!isRecord(row) || !isRecord(row.data)) {
      throw new TypeError(`Not a catalog location: ${JSON.stringify(row)}`);
    }
    const { id, target } = row.data;
    if (typeof id !== "string" || typeof target !== "string") {
      throw new TypeError(`Not a catalog location: ${JSON.stringify(row)}`);
    }
    return { id, target };
  });
}

function stringValues(record: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record).map(([key, item]) => [key, typeof item === "string" ? item : ""]),
  );
}

/** Reads a snapshot file's content, rejecting anything that is not a snapshot. */
export function parseSnapshot(text: string): IntegritySnapshot {
  const value: unknown = JSON.parse(text);
  if (
    !isRecord(value) ||
    typeof value.version !== "number" ||
    typeof value.capturedAt !== "string" ||
    !isRecord(value.entities) ||
    !isRecord(value.locations) ||
    !isRecord(value.seed) ||
    typeof value.seed.ref !== "string" ||
    typeof value.seed.uid !== "string"
  ) {
    throw new TypeError("Not an upgrade integrity snapshot");
  }
  const { description } = value.seed;
  return {
    version: value.version,
    capturedAt: value.capturedAt,
    entities: stringValues(value.entities),
    locations: stringValues(value.locations),
    seed: {
      ref: value.seed.ref,
      uid: value.seed.uid,
      description: typeof description === "string" ? description : undefined,
      spec: value.seed.spec,
    },
  };
}

const PAGE_SIZE = 500;
const FIELDS = "kind,metadata.name,metadata.namespace,metadata.uid";

export function createCatalogClient(
  baseUrl: string,
  token: string,
  fetchImpl: FetchLike = fetch,
): CatalogClient {
  const api = `${baseUrl.replace(/\/+$/u, "")}/api/catalog`;
  const headers = { Accept: "application/json", Authorization: `Bearer ${token}` };

  async function getJson(path: string): Promise<unknown> {
    const response = await fetchImpl(`${api}${path}`, { headers });
    if (!response.ok) {
      throw new Error(`GET ${path} returned ${response.status}`);
    }
    return response.json();
  }

  return {
    async listEntities() {
      const entities: CatalogEntity[] = [];
      let cursor = "";
      do {
        // A cursor replaces the filters only; limit and fields apply to every page.
        const next = cursor === "" ? "" : `&cursor=${encodeURIComponent(cursor)}`;
        const page = await getJson(`/entities/by-query?limit=${PAGE_SIZE}&fields=${FIELDS}${next}`);
        if (!isRecord(page) || !Array.isArray(page.items)) {
          throw new TypeError("Catalog query returned no items");
        }
        entities.push(...page.items.map((item: unknown) => toEntity(item)));
        const nextCursor = isRecord(page.pageInfo) ? page.pageInfo.nextCursor : undefined;
        cursor = typeof nextCursor === "string" ? nextCursor : "";
      } while (cursor !== "");
      return entities;
    },
    async listLocations() {
      return toLocations(await getJson("/locations"));
    },
    async getEntity(ref) {
      const response = await fetchImpl(`${api}/entities/by-name/${refPath(ref)}`, { headers });
      if (response.status !== 404 && !response.ok) {
        throw new Error(`GET entity ${ref} returned ${response.status}`);
      }
      return response.status === 404 ? undefined : toEntity(await response.json());
    },
    async registerLocation(target) {
      const response = await fetchImpl(`${api}/locations`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ type: "url", target }),
      });
      // 409: the location is already registered, e.g. on a re-run.
      if (!response.ok && response.status !== 409) {
        throw new Error(`Registering ${target} returned ${response.status}`);
      }
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Registers the seed location and waits until the catalog has ingested it. */
export async function seedCatalog(
  client: CatalogClient,
  { attempts = 36, intervalMs = 5000 }: { attempts?: number; intervalMs?: number } = {},
): Promise<void> {
  await client.registerLocation(SEED_LOCATION_TARGET);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if ((await client.getEntity(SEED_ENTITY_REF)) !== undefined) {
      return;
    }
    if (attempt < attempts) {
      await delay(intervalMs);
    }
  }
  throw new Error(`Seed entity ${SEED_ENTITY_REF} did not appear in the catalog`);
}
