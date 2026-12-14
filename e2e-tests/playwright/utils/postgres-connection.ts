import { Client } from "pg";

import { base64Decode } from "./helper";
import { KubeClient } from "./kube-client";

/** External PostgreSQL that configure_external_postgres_db deploys for the RBAC tests. */
export const EXTERNAL_POSTGRES_SERVICE = "postgress-external-db-primary";
export const EXTERNAL_POSTGRES_PORT = 5432;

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
