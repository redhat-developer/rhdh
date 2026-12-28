# Bun 1.5 AOT backend: proof of concept

> Experimental. This is a proof of concept (PoC), not a supported RHDH runtime.

## Question

Can RHDH run its backend as one ahead-of-time (AOT) compiled executable,
without Node.js, npm, yarn, or a `node_modules` tree at rest, and still:

- load dynamic backend and frontend plugins from OCI artifacts at runtime;
- run on a minimal Red Hat-based or scratch image;
- use a read-only root filesystem and an unprivileged user;
- support SQLite and PostgreSQL;
- improve startup and memory use without hiding the operational and security
  costs?

## Answer

For the tested linux/arm64 environment and three-plugin fixture, the PoC met
the runtime gates. It is not ready for production promotion.

| Gate                | Evidence                                                                                                           | Result |
| ------------------- | ------------------------------------------------------------------------------------------------------------------ | ------ |
| AOT backend         | Bun 1.5 compiles the backend and embedded runtime assets into one executable.                                      | Met    |
| Dynamic plugins     | Guest auth, Tech Radar backend, and Tech Radar frontend load at runtime.                                           | Met    |
| Minimal image       | Scratch image has no shell, Node.js, npm, yarn, package manager, or `node_modules` at rest.                        | Met    |
| Hardened runtime    | Read-only root filesystem, UID/GID 65532, all capabilities dropped, and `no-new-privileges`.                       | Met    |
| Databases           | In-memory SQLite and PostgreSQL 17 pass the runtime fixture.                                                       | Met    |
| Runtime benefit     | Startup, startup CPU, and memory improve; warmed Bun just-in-time (JIT) mode serves more RHDH requests/s than AOT. | Mixed  |
| Production coverage | linux/amd64, the full plugin catalog, TechDocs, RBAC, Extensions, and OpenTelemetry remain untested.               | Open   |

## Pros

- **Smaller runtime image.** The secure image is **281 MB**, versus 1.62 GB for
  Node 24 on Red Hat Universal Base Image (UBI), an 83% reduction by
  `docker images`.
- **Faster startup and lower footprint.** The benchmark image
  (`rhdh-bun:optimized`, built with `BUN_COMPILE_TRIM=1` to match the published
  measurements) has a median plugin-ready startup of **1,377 ms** and
  **322.2 MiB** peak process resident set size (RSS) on SQLite, versus 3,636 ms
  and 896.0 MiB for Node. Startup CPU through the first 100,000 requests falls
  from 12.25 s to 6.87 s. The default `rhdh-bun:secure` image is untrimmed.
- **Smaller runtime attack surface.** The image has no Node.js, npm, yarn,
  shell, package manager, or RPM database. Node/npm executable CVEs no longer
  apply. The read-only, unprivileged runtime is validated.

## Cons

- **Lower warm throughput than Bun JIT.** JIT serves **27,163 requests/s**,
  versus 16,276 for AOT, a 67% advantage for JIT. AOT still exceeds
  Node's 12,199 requests/s on SQLite, so this is a JIT-versus-AOT tradeoff,
  not a regression from Node. Two findings: Bun's compiler cannot use most
  RHDH types in the CommonJS artifact, and RHDH-style middleware reverses AOT's
  initial advantage in controlled tests. See the
  [compiler report, middleware ablation, and CPU profiles](docs/benchmarks.md#why-warmed-jit-wins).
- **More runtime setup.** Archive extraction adds startup work and tmpfs
  memory. `/run/rhdh` must be exec-writable for native addons. Use disk-backed
  `/tmp` when memory limits matter.
- **Harder debugging.** The scratch image has no shell or tzdata. Use the
  `embedded` target for a shell and add tzdata if the deployment needs local
  timezone data.
- **Weaker image-scan visibility.** Trivy cannot see npm dependencies inside
  the Bun binary. A zero image-scan result is not evidence of zero
  vulnerabilities; build-time software bill of materials (SBOM) and dependency
  scanning are required.
- **A new runtime patch path.** Bun/JavaScriptCore fixes require an internal
  Bun rebuild, RHDH recompilation, and redeployment. Digest-pinned base images
  need their own update process.
- **Optional `--trim` compatibility risk.** `--trim` is disabled by default.
  When enabled, runtime plugins can call removed APIs and fail with
  `ERR_FEATURE_REMOVED`. Test the target plugin matrix before enabling it.

### Warm-throughput evidence

Median of three 1,000,000-request runs per cell, using the same Bun 1.5.0
image, CPU pinning, and 100,000-request warm-up. The fixture has no dynamic
plugins.

| Workload                  | AOT requests/s | JIT requests/s | AOT vs JIT |
| ------------------------- | -------------: | -------------: | ---------: |
| Bare `node:http`          |        189,281 |        179,215 |      +5.6% |
| Express                   |         99,332 |         98,169 |      +1.2% |
| Express + cors            |         84,834 |        100,849 |     -15.9% |
| Express + compression     |         82,358 |         94,633 |     -13.0% |
| Express + per-request log |         52,735 |         58,891 |     -10.5% |

Bun's compiler report puts 29.2% of RHDH-owned property accesses at full speed
in the shipped CommonJS artifact. In the RHDH CPU profile, 38.37% of AOT
self-time is Bun's `endInFullBehindHead` HTTP path and 12.28% is `writeFast`.
The [full evidence](docs/benchmarks.md#why-warmed-jit-wins) includes the
TypeScript-source comparison, fix candidates, and reproduction commands.

## What does not change

- **Tested runtime behavior.** OCI backend and frontend plugins still load at
  runtime, guest auth issues tokens, frontend remote entries are served, and
  SQLite/PostgreSQL migrations run.
- **The plugin trust model.** Dynamic plugins still run with full backend
  privileges. `--aot-allow-code-from-disk` is not a sandbox. This is an
  existing RHDH risk, not an AOT regression.
- **Application and dependency risk.** Auth, server-side request forgery
  (SSRF), injection, plugin configuration, and bundled npm dependency CVEs
  remain. Moving packages into a binary does not patch them.
- **Patching responsibility.** Runtime and native components still need
  updates. The CVE set changes from Node/UBI packages to Bun/JavaScriptCore,
  SQLite, glibc, libstdc++, zlib, and certificate authority (CA) certificates;
  the operational responsibility does not.
- **Compression behavior.** AOT and JIT are broadly similar because compression
  is native code. Bun 1.5's compression gains come from the runtime version,
  not AOT.
- **Source-map availability.** The Containerfile deletes frontend `*.map`
  files for both the Node baseline and Bun images, saving 37.5 MB in the Bun
  asset tree. The build produces no backend external source maps, so neither
  image includes them.

See [Benchmark results](docs/benchmarks.md) for methods, tables, and
claim-by-claim comparisons, and [Security model and patching](docs/security.md)
for runtime controls, unchanged risks, new security tradeoffs, and the
Bun/JavaScriptCore patch path.

## Scope and limits

These are scope boundaries and test-coverage gaps, not observed regressions:

- This is a backend-only comparison. TechDocs, Skopeo, and the dynamic plugin
  installer belong in separate images or init containers.
- Tests cover linux/arm64 and macOS arm64 with three OCI dynamic plugins,
  in-memory SQLite, and PostgreSQL 17. linux/amd64, multi-arch builds, the full
  plugin catalog, TechDocs, RBAC, Extensions, and OpenTelemetry
  auto-instrumentation remain unvalidated.
- External HTTPS and private CA trust were not exercised. The scratch image
  includes CA certificates.

## Promotion gates

Before treating this as a product candidate:

1. Validate linux/amd64 and the target plugin matrix, including TechDocs, RBAC,
   Extensions, and OpenTelemetry.
2. Add build-time SBOM and dependency scanning for the embedded npm graph and
   dynamic plugins. Image scanning alone cannot see inside the Bun executable.
3. Establish a Bun/JavaScriptCore patch and rebuild pipeline, plus an update
   process for digest-pinned base images.
4. Test external HTTPS/CA trust, timezone requirements, disk-backed `/tmp`, and
   representative production traffic. Choose AOT or JIT from those measurements.

## What the PoC builds

```mermaid
flowchart LR
  subgraph Build
    A[RHDH backend and production dependencies] --> B[runtime-assets.tar.gz]
    A --> C[bun compile --aot]
    B --> C
    C --> D["Secure image (release target)"]
  end
  subgraph Runtime
    D --> E["Extract assets to /tmp (noexec)"]
    E --> F[Install virtual module resolver]
    F --> G[Start RHDH]
    H[OCI dynamic plugins] --> G
    I["/run/rhdh (exec, BUN_TMPDIR)"] --> G
  end
```

The `runtime-assets` stage allowlists package manifests, migrations, config
schemas, TypeScript libraries, the target-architecture `better-sqlite3` addon,
frontend assets without source maps, plugin metadata, and translations. By
default, `compile-embedded.sh` embeds that archive with `--asset` and compiles
with `--aot-allow-code-from-disk`, leaving `--trim` disabled. Set
`BUN_COMPILE_TRIM=1` to enable it. The output is
`/usr/local/bin/rhdh-backend`.

At startup, `embedded-entry.ts` extracts the archive to
`/tmp/rhdh-runtime-assets`. Read-only `/app` symlinks preserve the build-time
paths recorded in `import.meta.url`. `virtual-modules.ts` resolves runtime
package lookups against the extracted tree, including `app`, `backend`, and
`@internal/plugin-*`. `BUN_TMPDIR=/run/rhdh` gives Bun an exec-capable location
for native addons while `/tmp` remains `noexec`.

The `minimal` target keeps the same runtime files on disk instead of using the
archive and resolver. It is a fallback if the embedded resolver breaks.

## Run the PoC

Prerequisites: Docker on linux/arm64, or macOS arm64 with a 4-vCPU, 8-GiB
Colima VM. The build uses container images; the host does not need Bun.

Build the secure image and create the local dynamic plugin fixture:

```sh
docker build -f experiments/bun-compile/Containerfile \
  --target release -t rhdh-bun:secure .
experiments/bun-compile/scaffold.sh
```

Run it with a read-only root filesystem:

```sh
docker run --rm -p 7100:7100 \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,nodev \
  --tmpfs /run/rhdh:rw,exec,nosuid,nodev \
  --user 65532:65532 \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  -v "$PWD/experiments/bun-compile/dist/test-plugins:/app/dynamic-plugins-root:ro" \
  -v "$PWD/experiments/bun-compile/dist/container:/config:ro" \
  rhdh-bun:secure \
  --config /app/app-config.example.yaml \
  --config /config/app-config.dynamic-plugins.yaml \
  --config /config/custom.yaml
```

Verify the backend and frontend plugin paths:

```sh
curl -fsS http://localhost:7100/healthcheck
curl -fsS http://localhost:7100/api/tech-radar/health
curl -fsS http://localhost:7100/.backstage/dynamic-features/remotes
curl -fsS -X POST http://localhost:7100/api/auth/guest/refresh
```

The first three commands return HTTP 200. The `/remotes` response includes the
Tech Radar frontend, and guest refresh returns a token. Container logs should
include `loaded dynamic backend plugin` for both backend plugins and
`Exposed dynamic frontend plugin` for Tech Radar. The `release` image has no
shell; use the `embedded` target for debugging.

`scaffold.sh` enables `dangerouslyAllowOutsideDevelopment` for local tests
only. Never deploy that configuration.

For build variants, benchmark commands, local non-container builds, and the
file reference, see [Reproduce the PoC](docs/reproduce.md).

## Documentation

- [Reproduce the PoC](docs/reproduce.md): build targets, secure runtime
  contract, benchmark commands, local builds, and files.
- [Benchmark results](docs/benchmarks.md): image sizes, RHDH results, Bun blog
  comparisons, compression, and `--aot-order`.
- [Security model and patching](docs/security.md): trust boundaries, runtime
  controls, scan results, and component patch paths.
