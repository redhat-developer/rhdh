import { test, expect } from "@support/coverage/test";

import { ocPortForward } from "../../support/harnesses/port-forward-harness";
import { CatalogBrowsePage } from "../../support/pages/catalog-browse-page";
import { HomePage } from "../../support/pages/home-page";
import { resolveInstallMethod } from "../../utils/helper";
import { getRhdhDeploymentName, KubeClient } from "../../utils/kube-client";
import {
  createExternalPostgresClient,
  EXTERNAL_POSTGRES_PORT,
  EXTERNAL_POSTGRES_SERVICE,
  probeRhdhPostgresTls,
} from "../../utils/postgres-connection";

const NAMESPACE = process.env.NAME_SPACE_RBAC ?? "showcase-rbac";
const PG_NAMESPACE = process.env.NAME_SPACE_POSTGRES_DB ?? "postgress-external-db";
// Distinct from the other port-forwards used by the suite.
const POSTGRES_LOCAL_PORT = 15_434;
// PostgreSQL 18 on rhel10 (OpenSSL 3.5) with ssl_groups starting with a hybrid ML-KEM group.
// RHDH ships OpenSSL 3.5 too, so its own connections offer the hybrid group by default.
const HYBRID_GROUP = "X25519MLKEM768";
const CLASSICAL_GROUP = "prime256v1";
// PostgreSQL reports TLS 1.3 ciphers with their IANA names in pg_stat_ssl.
const TLS13_CIPHERS = [
  "TLS_AES_128_GCM_SHA256",
  "TLS_AES_256_GCM_SHA384",
  "TLS_CHACHA20_POLY1305_SHA256",
];

test.describe("Verify TLS configuration with external PostgreSQL DB", () => {
  test.beforeAll(({}, testInfo) => {
    testInfo.annotations.push(
      {
        type: "component",
        description: "data-management",
      },
      {
        type: "namespace",
        description: NAMESPACE,
      },
    );
  });

  test("Verify successful DB connection", async ({ page, authSession }) => {
    const homePage = new HomePage(page);
    const catalogBrowsePage = new CatalogBrowsePage(page);
    await authSession.loginWithKeycloak(
      process.env.KEYCLOAK_USER2 ?? "",
      process.env.KEYCLOAK_USER2_PASS ?? "",
    );
    await homePage.verifyWelcomeHeading();
    await page.getByLabel("Catalog").first().click();
    await catalogBrowsePage.selectKind("Component");
    await expect(async () => {
      await catalogBrowsePage.clickByDataTestId("user-picker-all");
      await catalogBrowsePage.verifyTableRows(["test-rhdh-qe-2-team-owned"]);
    }).toPass({
      intervals: [1_000, 2_000],
      timeout: 15_000,
    });
  });
});

// Asserts the key exchange of the TLS hop RHDH itself makes to PostgreSQL. The probes below run
// in the RHDH backend container with RHDH's own Node.js, OpenSSL and `pg` driver, so they report
// what RHDH's connections negotiate rather than what a separate TLS client would.
test.describe("Verify hybrid ML-KEM key exchange with external PostgreSQL DB", () => {
  test.describe.configure({ timeout: 180_000 });
  test.beforeAll(({}, testInfo) => {
    testInfo.annotations.push(
      {
        type: "component",
        description: "data-management",
      },
      {
        type: "namespace",
        description: NAMESPACE,
      },
    );
  });

  const kubeClient = new KubeClient();
  // RELEASE_NAME stays "rhdh" in the RBAC runs: the RBAC release is RELEASE_NAME_RBAC (the Helm
  // release name and the operator CR name).
  const deploymentName = getRhdhDeploymentName(
    resolveInstallMethod(),
    process.env.RELEASE_NAME_RBAC ?? "rhdh-rbac",
  );

  /** Probes the RHDH to PostgreSQL hop with the given `ecdhCurve` and logs the result. */
  async function probe(ecdhCurve?: string) {
    const pod = await kubeClient.findRhdhPod(NAMESPACE, deploymentName);
    const result = await probeRhdhPostgresTls(kubeClient, NAMESPACE, pod.name, ecdhCurve);
    console.log(
      `[PQC] RHDH -> PostgreSQL (${ecdhCurve ?? "default groups"}): ${JSON.stringify(result)}`,
    );
    return result;
  }

  // PostgreSQL prefers its first ssl_groups entry and the OpenSSL 3.5 client RHDH ships offers
  // hybrid ML-KEM by default, so no group configuration is needed on either side.
  test("RHDH negotiates hybrid ML-KEM by default", async () => {
    const result = await probe();
    const message = JSON.stringify(result);

    expect(result.error, message).toBeUndefined();
    expect(result.protocol, message).toBe("TLSv1.3");
    expect(result.keyExchange, message).toMatchObject({ type: "TLSGroup", name: HYBRID_GROUP });
  });

  // A peer that cannot do ML-KEM still connects: ssl_groups ends with prime256v1.
  test("classical fallback still works", async () => {
    const result = await probe(CLASSICAL_GROUP);
    const message = JSON.stringify(result);

    expect(result.error, message).toBeUndefined();
    expect(result.keyExchange, message).toMatchObject({ type: "ECDH", name: CLASSICAL_GROUP });
  });

  // Proves RHDH's real database connections are encrypted, independently of the probes above.
  test("RHDH's own PostgreSQL connections use TLS", async () => {
    const pod = await kubeClient.findRhdhPod(NAMESPACE, deploymentName);
    const portForward = ocPortForward(
      PG_NAMESPACE,
      `svc/${EXTERNAL_POSTGRES_SERVICE}`,
      POSTGRES_LOCAL_PORT,
      EXTERNAL_POSTGRES_PORT,
    );
    const pg = await createExternalPostgresClient(kubeClient, NAMESPACE, POSTGRES_LOCAL_PORT);
    // Only RHDH's connections: the test's own port-forward arrives from the node, not the pod IP.
    const connections = () =>
      pg.query<{ ssl: boolean; version: string; cipher: string }>(
        `SELECT s.ssl, s.version, s.cipher
         FROM pg_stat_ssl s JOIN pg_stat_activity a USING (pid)
         WHERE host(a.client_addr) = $1 AND a.pid <> pg_backend_pid()`,
        [pod.ip],
      );

    await portForward.start();
    let connected = false;
    try {
      await pg.connect();
      connected = true;
      // RHDH's pool may be between connections at any instant: wait for one to show up.
      let rows: { ssl: boolean; version: string; cipher: string }[] = [];
      await expect
        .poll(
          async () => {
            rows = (await connections()).rows;
            return rows.length;
          },
          { timeout: 30_000 },
        )
        .toBeGreaterThan(0);

      console.log("[PQC] RHDH PostgreSQL connections:", rows);
      for (const row of rows) {
        expect(row.ssl).toBe(true);
        expect(row.version).toBe("TLSv1.3");
        expect(TLS13_CIPHERS).toContain(row.cipher);
      }
    } finally {
      if (connected) await pg.end();
      await portForward.stop();
    }
  });
});
