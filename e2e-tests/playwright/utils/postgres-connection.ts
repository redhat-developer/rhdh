import { Client } from "pg";

import { base64Decode } from "./helper";
import { BACKSTAGE_BACKEND_CONTAINER, KubeClient } from "./kube-client";

/** External PostgreSQL that configure_external_postgres_db deploys for the RBAC tests. */
export const EXTERNAL_POSTGRES_SERVICE = "postgress-external-db-primary";
export const EXTERNAL_POSTGRES_PORT = 5432;

/**
 * Runs inside the RHDH backend container and prints what the TLS handshake negotiated as one
 * JSON line. RHDH connects with Node.js and the `pg` driver, so only this probe reports the
 * key exchange of RHDH's own connections: an `openssl s_client` run says nothing about it.
 * `process.argv[1]` optionally sets the `ecdhCurve` (the TLS group list) of the connection.
 */
export const RHDH_POSTGRES_TLS_PROBE_SCRIPT = `
const report = (value) => console.log(JSON.stringify(value));
const fail = (error) => report({ error: String(error?.message ?? error) });
const curve = process.argv[1];
(async () => {
  // RHDH's bundled driver. Credentials come from the container's own environment, so they
  // never leave the pod.
  const pg = require(require.resolve("pg", { paths: ["/opt/app-root/src"] }));
  const client = new pg.Client({
    host: process.env.POSTGRES_HOST,
    port: Number(process.env.POSTGRES_PORT),
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
    database: "postgres",
    // No group options unless one is under test, so RHDH's default groups are offered.
    // Certificate trust is not under test here and is covered by other checks.
    ssl: { rejectUnauthorized: false, ...(curve ? { ecdhCurve: curve } : {}) },
  });
  try {
    await client.connect();
    const stream = client.connection.stream;
    report({
      node: process.version,
      openssl: process.versions.openssl,
      protocol: stream.getProtocol(),
      cipher: stream.getCipher().name,
      keyExchange: stream.getEphemeralKeyInfo(),
    });
  } catch (error) {
    fail(error);
  }
  await client.end().catch(() => {});
})().catch(fail);
`;

/** `tls.TLSSocket.getEphemeralKeyInfo()`: hybrid groups are reported with type "TLSGroup". */
export interface TlsKeyExchange {
  type: string;
  name?: string;
  size?: number;
}

/** The line printed by RHDH_POSTGRES_TLS_PROBE_SCRIPT. */
export interface RhdhPostgresTls {
  node?: string;
  openssl?: string;
  protocol?: string;
  cipher?: string;
  keyExchange?: TlsKeyExchange | null;
  /** Set instead of the fields above when the connection or the handshake failed. */
  error?: string;
}

function isProbeResult(value: unknown): value is RhdhPostgresTls {
  return typeof value === "object" && value !== null && ("error" in value || "protocol" in value);
}

/**
 * Probes the TLS hop from the RHDH pod to PostgreSQL with RHDH's own Node.js, OpenSSL and `pg`
 * driver. `ecdhCurve` narrows the offered groups, e.g. to prove a classical fallback still works.
 */
export async function probeRhdhPostgresTls(
  kubeClient: KubeClient,
  namespace: string,
  podName: string,
  ecdhCurve?: string,
): Promise<RhdhPostgresTls> {
  const { stdout, stderr } = await kubeClient.execPodCommand(
    podName,
    namespace,
    BACKSTAGE_BACKEND_CONTAINER,
    ["node", "-e", RHDH_POSTGRES_TLS_PROBE_SCRIPT, ...(ecdhCurve === undefined ? [] : [ecdhCurve])],
  );

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    parsed = undefined;
  }
  if (!isProbeResult(parsed)) {
    throw new Error(`Unexpected probe output:\n${stdout.trim()}\n${stderr.trim()}`);
  }
  return parsed;
}

/**
 * A `pg` client for the external PostgreSQL, using the postgres-cred secret of `namespace` and
 * connecting through the port-forward bound to `localPort`.
 */
export async function createExternalPostgresClient(
  kubeClient: KubeClient,
  namespace: string,
  localPort: number,
): Promise<Client> {
  const secret = await kubeClient.getSecret("postgres-cred", namespace);

  return new Client({
    host: "localhost",
    port: localPort,
    database: "postgres",
    user: base64Decode(secret.body.data?.POSTGRES_USER ?? ""),
    password: base64Decode(secret.body.data?.POSTGRES_PASSWORD ?? ""),
    // The test's own connection is not under test.
    ssl: { rejectUnauthorized: false },
  });
}
