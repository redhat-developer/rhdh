#!/usr/bin/env node
/**
 * Upgrade data integrity from the CI shell, with no packages installed.
 *
 *   node integrity-cli.ts capture <snapshot.json>  # seed, then write the snapshot
 *   node integrity-cli.ts verify <snapshot.json>   # exit 1 when data was lost
 *
 * Capture once on the first version. Run verify after each intermediate hop;
 * the showcase-upgrade Playwright project verifies the final one.
 *
 * Reads BASE_URL, and UPGRADE_INTEGRITY_TOKEN (default: the CI static token).
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";

import {
  captureSnapshot,
  createCatalogClient,
  diffSnapshots,
  parseSnapshot,
  seedCatalog,
} from "./data-integrity.ts";

async function main(argv: string[]): Promise<number> {
  const [command, file] = argv;
  const baseUrl = process.env.BASE_URL;
  if (
    file === undefined ||
    baseUrl === undefined ||
    baseUrl === "" ||
    (command !== "capture" && command !== "verify")
  ) {
    console.error("Usage: BASE_URL=<url> node integrity-cli.ts capture|verify <snapshot.json>");
    return 2;
  }
  const client = createCatalogClient(baseUrl, process.env.UPGRADE_INTEGRITY_TOKEN ?? "test-token");

  if (command === "capture") {
    await seedCatalog(client);
    const snapshot = await captureSnapshot(client);
    // Written in one step, so a failed capture never leaves a partial snapshot.
    writeFileSync(`${file}.tmp`, `${JSON.stringify(snapshot, null, 2)}\n`);
    renameSync(`${file}.tmp`, file);
    console.log(
      `Captured ${Object.keys(snapshot.entities).length} entities and ${Object.keys(snapshot.locations).length} locations`,
    );
    return 0;
  }

  const before = parseSnapshot(readFileSync(file, "utf8"));
  const problems = diffSnapshots(before, await captureSnapshot(client));
  for (const problem of problems) {
    console.error(problem);
  }
  return problems.length > 0 ? 1 : 0;
}

process.exitCode = await main(process.argv.slice(2));
