# Security model and patching

The PoC reduces the runtime image and adds container controls. This document
separates those changes from new tradeoffs and from risks that already exist
in RHDH. A pre-existing risk is not a regression introduced by AOT.

## What changes

- Node.js, npm, yarn, and the on-disk `node_modules` tree are removed. Node/npm
  executable CVEs no longer apply.
- UBI's larger OS package set is removed. The scratch image has no shell,
  package manager, RPM database, or coreutils.
- The main backend uses the AOT path instead of Bun's normal startup JIT path.
  Runtime-loaded code still requires `--aot-allow-code-from-disk`.
- `--trim` is disabled by default. When enabled, it removes some unused
  Bun/Node APIs, although RHDH retains most.

The image includes the AOT executable, its shared libraries, certificate
authority (CA) certificates, and read-only symlinks. It runs as UID/GID 65532
and has no shell to exec into.

## New security and operational tradeoffs

- **Image-scan blind spot.** Trivy cannot see npm dependencies inside the Bun
  binary. A zero image-scan result is not evidence of zero vulnerabilities;
  build-time software bill of materials (SBOM) and dependency scanning are
  required.
- **Exec-writable temporary directory.** `/run/rhdh` must allow execution for
  native addons. A blanket `noexec` policy breaks SQLite and other native
  modules. Keep `/tmp` `noexec` and mount `/run/rhdh` separately.
- **Extraction memory.** The compressed archive adds startup work and tmpfs
  memory. Use a disk-backed `emptyDir` for `/tmp` when memory limits matter,
  or use the uncompressed external-asset layout.
- **Optional `--trim` compatibility.** When enabled, runtime plugins can call
  removed APIs and fail with `ERR_FEATURE_REMOVED`. Test the target plugin
  matrix before enabling it.
- **Runtime patch pipeline.** Bun/JavaScriptCore fixes require an internal Bun
  rebuild, RHDH recompilation, and redeployment. Digest-pinned base images need
  their own update process.
- **Reduced debug surface.** `release` has no shell, package manager, or
  tzdata. Use logs, `docker export`, or the `embedded` debug target. Add tzdata
  if the deployment needs local timezone data.

## What does not change

- **Bundled npm dependency risk.** Express, lodash, `pg`, `better-sqlite3`,
  and others are compiled into the binary, not patched. Their CVEs remain.
  Moving packages into a binary changes their location, not their risk.
- **The plugin trust model.** Dynamic plugin code and bundled dependencies
  still run with full backend privileges. `--aot-allow-code-from-disk` is not
  a sandbox. This is an existing RHDH risk, not an AOT regression. Mount plugin
  roots read-only and scan plugin artifacts.
- **Application vulnerabilities.** Auth, server-side request forgery (SSRF),
  injection, and plugin configuration risks are unchanged.
- **Patching responsibility.** Runtime and native components still need
  updates. The CVE set changes from Node/UBI packages to Bun/JavaScriptCore,
  SQLite, glibc, libstdc++, zlib, and CA certificates; the operational
  responsibility does not.

## Runtime controls

| Control                                         | Purpose                                               |
| ----------------------------------------------- | ----------------------------------------------------- |
| `readOnlyRootFilesystem` / `docker --read-only` | Prevents writes to the image filesystem.              |
| UID/GID 65532                                   | Runs without root.                                    |
| Drop all capabilities                           | Removes Linux capabilities the backend does not need. |
| `no-new-privileges`                             | Blocks privilege gains through exec.                  |
| Runtime-default seccomp                         | Filters the system-call surface.                      |
| `noexec`, `nosuid`, `nodev` `/tmp`              | Holds extracted assets without allowing execution.    |
| Exec-capable `/run/rhdh`                        | Gives Bun a writable `BUN_TMPDIR` for native addons.  |
| Read-only plugin and config mounts              | Prevents runtime modification of mounted inputs.      |

For Kubernetes, use `readOnlyRootFilesystem: true`, `runAsNonRoot: true`,
`runAsUser: 65532`, `allowPrivilegeEscalation: false`,
`capabilities.drop: ["ALL"]`, and the runtime-default seccomp profile. Mount
writable `emptyDir` volumes at `/tmp` and `/run/rhdh`. Prefer disk-backed
`emptyDir` over `medium: Memory` for `/tmp` when memory limits matter:
extracted tmpfs pages count against the container cgroup.

The local fixture enables guest auth with
`dangerouslyAllowOutsideDevelopment`. Never deploy that configuration.

## Scan results and visibility

Trivy 0.77.0, vulnerability DB from 2026-12-19:

| Target                           |                 Findings |
| -------------------------------- | -----------------------: |
| `rhdh-bun:secure` image          |                        0 |
| `rhdh-bun:optimized` debug image |                        0 |
| `rhdh-node:optimized` image      | 57 (1 critical, 25 high) |
| Repository `yarn.lock`           | 82 (2 critical, 35 high) |

Reproduce with `experiments/bun-compile/security-scan.sh` after building the
`release` (`rhdh-bun:secure`), `embedded` (`rhdh-bun:optimized`), and
`node-runtime` targets. The scan evidence used the trim-enabled secure image;
the untrimmed default has the same scanner-visibility limitation.

The zero for the scratch image is **not** proof of zero vulnerabilities. Trivy
finds no language files in the Bun binary and no OS package database in
scratch, so it cannot see the bundled npm packages. The Node image exposes its
`node_modules` to the scanner; the Bun image embeds the same class of
dependencies inside a binary. Use a build-time SBOM and dependency scan, not
only an image scan, to track these packages. The `yarn.lock` total includes
dev and optional dependencies and is not a production-exposure count.

## Patching Bun/JavaScriptCore

The embedded runtime cannot be patched in place. A Bun/JSC fix requires a new
backend executable:

1. Fork or branch `oven-sh/bun` at the pinned release.
2. For a JSC fix, apply the WebKit change to Bun's WebKit fork. Bun's
   [build docs](https://bun.com/docs/project/contributing) describe
   `bun run build:local`; update `WEBKIT_VERSION` in
   `scripts/build/deps/webkit.ts` to the patched WebKit commit.
3. Produce a release binary (`bun run build:release`) in CI. The build needs
   LLVM 23.1.1, the pinned Rust nightly, and substantial disk. Keep it out of
   the runtime image.
4. Package `/usr/local/bin/bun` in an internal image and build RHDH with
   `--build-arg BUN_IMAGE=registry/bun:patched`. `bun compile` uses that binary
   and embeds its runtime.
5. Rebuild, rerun the plugin and security tests, and redeploy.

### Other components

| Component                 | Patch path                                                         |
| ------------------------- | ------------------------------------------------------------------ |
| npm JavaScript dependency | Apply a `yarn patch`, resolution, or fork, then rebuild.           |
| `better-sqlite3`          | Rebuild the addon from patched source; it is embedded as an asset. |
| glibc, libstdc++, zlib    | Update the Hummingbird base digest and rebuild.                    |
| CA certificates           | Update the base inputs and rebuild.                                |

Maintain advisory monitoring and an internal Bun backport branch. `--trim`,
seccomp, read-only filesystems, and plugin restrictions are mitigations, not
substitutes for a patch. Digest pinning needs an update process or fixes will
not arrive.

## Test coverage

External HTTPS and private CA trust were not exercised. This is a coverage
gap, not a known failure. See the
[README scope](../README.md#scope-and-limits) for the full list of untested
configurations.
