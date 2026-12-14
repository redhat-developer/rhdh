import { test, expect } from "@support/coverage/test";

import { ocPortForward } from "../../support/harnesses/port-forward-harness";
import { CatalogBrowsePage } from "../../support/pages/catalog-browse-page";
import { HomePage } from "../../support/pages/home-page";
import { resolveInstallMethod } from "../../utils/helper";
import {
  BACKSTAGE_BACKEND_CONTAINER,
  getRhdhDeploymentName,
  KubeClient,
} from "../../utils/kube-client";
import {
  createExternalPostgresClient,
  EXTERNAL_POSTGRES_PORT,
  EXTERNAL_POSTGRES_SERVICE,
} from "../../utils/postgres-connection";

const NAMESPACE = process.env.NAME_SPACE_RBAC ?? "showcase-rbac";
const PG_NAMESPACE = process.env.NAME_SPACE_POSTGRES_DB ?? "postgress-external-db";
// Distinct from the other port-forwards used by the suite.
const POSTGRES_LOCAL_PORT = 15_434;
// Hybrid ML-KEM needs OpenSSL 3.5 in the RHDH image (RHDH 1.9 and later).
const HYBRID_GROUP = "X25519MLKEM768";
const CLASSICAL_GROUP = "prime256v1";
// Hybrid groups have no peer temp key, so OpenSSL names them in the "Negotiated TLS1.3 group"
// line, while classical EC groups appear as a temp key instead (older OpenSSL says "Server").
const NEGOTIATED_GROUP =
  /(?:Negotiated TLS1\.3 group:\s*(\S+))|(?:(?:Peer|Server) Temp Key:\s*ECDH,\s*([^,\s]+))/u;
const EXIT_CODE = /^s_client exit code: (\d+)$/mu;

function annotate() {
  test.info().annotations.push(
    {
      type: "component",
      description: "data-management",
    },
    {
      type: "namespace",
      description: NAMESPACE,
    },
  );
}

test.describe("Verify TLS configuration with external PostgreSQL DB", () => {
  test.beforeAll(annotate);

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

// Asserts the key exchange PostgreSQL 18 offers when ssl_groups starts with a hybrid ML-KEM
// group, run from the RHDH container so RHDH's own OpenSSL and network path are used.
test.describe("Verify hybrid ML-KEM key exchange with external PostgreSQL DB", () => {
  test.describe.configure({ timeout: 180_000 });
  test.beforeAll(annotate);

  const kubeClient = new KubeClient();
  // RELEASE_NAME stays "rhdh" in the RBAC runs: the RBAC release is RELEASE_NAME_RBAC (the Helm
  // release name and the operator CR name).
  const deploymentName = getRhdhDeploymentName(
    resolveInstallMethod(),
    process.env.RELEASE_NAME_RBAC ?? "rhdh-rbac",
  );

  /**
   * Runs `openssl s_client` against PostgreSQL inside the RHDH backend container and returns
   * the exit code, the negotiated group and the full output.
   */
  async function handshake(
    extraArgs: string[],
  ): Promise<{ exitCode: number; group: string | undefined; output: string }> {
    const pod = await kubeClient.findRhdhPod(NAMESPACE, deploymentName);
    const address = `${EXTERNAL_POSTGRES_SERVICE}.${PG_NAMESPACE}.svc:${EXTERNAL_POSTGRES_PORT}`;
    const groups = extraArgs.length === 0 ? "default groups" : extraArgs.join(" ");
    // stdin must be closed or s_client keeps reading after the handshake. The exit code is
    // reported in the output, because a non-zero exit would make execPodCommand fail with the
    // Kubernetes status message before the handshake output could be logged.
    // No -CAfile: RHDH's own connection and the catalog test above already exercise certificate
    // trust, and s_client continues past a verification error by default.
    const command = `out=$(openssl s_client -connect ${address} -starttls postgres -brief ${extraArgs.join(" ")} </dev/null 2>&1); rc=$?; printf '%s\\n' "$out"; echo "s_client exit code: $rc"`;
    const { stdout, stderr } = await kubeClient.execPodCommand(
      pod.name,
      NAMESPACE,
      BACKSTAGE_BACKEND_CONTAINER,
      ["sh", "-c", command],
    );
    const output = `${stdout}\n${stderr}`.trim();
    console.log(`[PQC] RHDH -> PostgreSQL (${groups}):\n${output}`);

    const group = NEGOTIATED_GROUP.exec(output);
    return {
      exitCode: Number(EXIT_CODE.exec(output)?.[1] ?? Number.NaN),
      // A failed handshake reports "<NULL>", which never equals the expected group name.
      group: group?.[1] ?? group?.[2],
      output,
    };
  }

  test("RHDH and PostgreSQL negotiate hybrid ML-KEM", async () => {
    const { exitCode, group, output } = await handshake(["-groups", HYBRID_GROUP]);

    expect(exitCode, output).toBe(0);
    expect(group, output).toBe(HYBRID_GROUP);
  });

  // The server prefers its first ssl_groups entry and the OpenSSL 3.5 client offers hybrid
  // ML-KEM by default, so no group configuration is needed on either side for this handshake.
  test("default handshake prefers hybrid ML-KEM", async () => {
    const { exitCode, group, output } = await handshake([]);

    expect(exitCode, output).toBe(0);
    expect(group, output).toBe(HYBRID_GROUP);
  });

  // A peer that cannot do ML-KEM still connects: ssl_groups ends with prime256v1.
  test("classical fallback still works", async () => {
    const { exitCode, group, output } = await handshake(["-groups", CLASSICAL_GROUP]);

    expect(exitCode, output).toBe(0);
    expect(group, output).toBe(CLASSICAL_GROUP);
  });

  // Proves RHDH's real database connections are encrypted, independently of the probes above.
  test("RHDH's own PostgreSQL connections use TLS", async () => {
    const portForward = ocPortForward(
      PG_NAMESPACE,
      `svc/${EXTERNAL_POSTGRES_SERVICE}`,
      POSTGRES_LOCAL_PORT,
      EXTERNAL_POSTGRES_PORT,
    );
    const pg = await createExternalPostgresClient(kubeClient, NAMESPACE, POSTGRES_LOCAL_PORT);
    const connections = () =>
      pg.query<{ ssl: boolean; version: string }>(
        `SELECT s.ssl, s.version
         FROM pg_stat_ssl s JOIN pg_stat_activity a USING (pid)
         WHERE a.usename = current_user AND a.pid <> pg_backend_pid()`,
      );

    await portForward.start();
    let connected = false;
    try {
      await pg.connect();
      connected = true;
      // RHDH's pool may be between connections at any instant: wait for one to show up.
      let rows: { ssl: boolean; version: string }[] = [];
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
      }
    } finally {
      if (connected) await pg.end();
      await portForward.stop();
    }
  });
});
