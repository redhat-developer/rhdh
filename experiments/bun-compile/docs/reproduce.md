# Reproduce the PoC

How to build the image variants, run the benchmark suites, and locate the
experiment files. For the PoC result and scope, start with the
[README](../README.md).

## Prerequisites

- Docker on linux/arm64, or macOS arm64 with a 4-vCPU, 8-GiB Colima VM.
- Enough disk for the build stages and preserved comparison images.
- No host Bun installation for container builds. `prepare-express.sh` and the
  Containerfile use pinned container images.
- macOS or Linux for the benchmark scripts, which use POSIX `fork`/`wait4`.
  Run one benchmark at a time; the harness uses port 7100.

All generated output stays under `experiments/bun-compile/dist/`, which Git
and Docker build contexts ignore. Nothing is written to the repository root.

The benchmark harness pins the server to CPU 0 and the load generator to CPUs
1-3. It uses a separate, digest-pinned BusyBox loader container, so the runtime
images do not need `taskset` or a custom loader image.

## Build targets

Run all commands from the repository root.

```sh
# Secure image: scratch, no shell, read-only root filesystem.
docker build -f experiments/bun-compile/Containerfile --target release -t rhdh-bun:secure .

# Debug/benchmark image with a shell. Trim is enabled to match the published
# benchmark tables; omit the build arg for the untrimmed default.
docker build -f experiments/bun-compile/Containerfile --target embedded \
  --build-arg BUN_COMPILE_TRIM=1 -t rhdh-bun:optimized .

# External runtime assets instead of the embedded archive.
docker build -f experiments/bun-compile/Containerfile --target minimal -t rhdh-bun:minimal-optimized .

# Node 24 on RHEL UBI, the production-like baseline.
docker build -f experiments/bun-compile/Containerfile --target node-runtime -t rhdh-node:optimized .

# Bun JIT running the same backend source and node_modules.
docker build -f experiments/bun-compile/Containerfile --target bun-jit -t rhdh-bun:jit .

# Explicit untrimmed control for the --trim comparison.
docker build -f experiments/bun-compile/Containerfile --target embedded \
  --build-arg BUN_COMPILE_TRIM=0 -t rhdh-bun:optimized-notrim .
```

`--trim` is disabled by default. Enable it with
`--build-arg BUN_COMPILE_TRIM=1`. The published RHDH benchmark tables used the
trim-enabled `rhdh-bun:optimized` image above; the `release` image remains
untrimmed by default. To use a locally patched Bun runtime, package its binary
in an image and pass `--build-arg BUN_IMAGE=registry/bun:tag`.

The `bun-jit` image is a validation artifact, not a shipping candidate.

The preserved `rhdh-bun:baseline-ubi` image is historical; the current
Containerfile cannot rebuild it. The default RHDH benchmark matrix does not
require it.

## Secure runtime contract

Run the secure image from the repository root:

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

The command uses this mount contract:

| Mount                       | Mode                   | Purpose                                                      |
| --------------------------- | ---------------------- | ------------------------------------------------------------ |
| `/tmp`                      | Writable, `noexec`     | Extracted JavaScript, JSON, and assets.                      |
| `/run/rhdh`                 | Writable, exec allowed | `BUN_TMPDIR`; Bun writes native addons here before `dlopen`. |
| `/app/dynamic-plugins-root` | Read-only              | OCI dynamic plugin fixture.                                  |
| `/config`                   | Read-only              | Generated dynamic plugin configuration.                      |

Do not mount `/run/rhdh` with `noexec`; SQLite and other native modules will
fail to load. For Kubernetes, prefer disk-backed `emptyDir` over
`medium: Memory` for `/tmp` when memory limits matter. Extracted tmpfs pages
count against the container cgroup.

The `embedded` target retains a shell for debugging and benchmarking. The
`release` target has no shell, package manager, or coreutils. Use logs,
`docker export`, or the `embedded` target to inspect it.

## Reproduce the benchmarks

Build the `release` (`rhdh-bun:secure`), `embedded`, `node-runtime`, and
`bun-jit` targets first. Then run:

```sh
# Dynamic plugin fixture and container config.
experiments/bun-compile/scaffold.sh

# Static load generator and CPU-affinity launcher.
experiments/bun-compile/bench/build.sh

# RHDH SQLite and PostgreSQL matrices.
python3 experiments/bun-compile/rhdh-stress.py
BENCH_DATABASE=postgres python3 experiments/bun-compile/rhdh-stress.py

# Upstream Express fixture and claims. The fixture is pinned to
# oven-sh/bun@086e1593d2c1cc6bea017bb3a8760fe3983dbea3; override
# BUN_UPSTREAM_REF to test another revision.
experiments/bun-compile/prepare-express.sh
python3 experiments/bun-compile/express-claims.py

# Separate 60-second idle windows used by the idle table.
BENCH_OUTPUT=experiments/bun-compile/dist/express-idle-results.json \
BENCH_ITERATIONS=3 BENCH_IDLE_ITERATIONS=3 BENCH_IDLE_SECONDS=60 \
BENCH_START_REQUESTS=100000 BENCH_WARM_REQUESTS=100000 \
BENCH_MEASURE_REQUESTS=100000 \
python3 experiments/bun-compile/express-claims.py

# zlib throughput.
python3 experiments/bun-compile/compression-bench.py

# AOT compiler report for the shipped CommonJS entrypoint.
experiments/bun-compile/aot-explain.sh

# Compiler analysis of the TypeScript source entrypoint. This is not a
# runtime-validated build.
experiments/bun-compile/aot-explain.sh --ts

# Controlled AOT/JIT middleware ablation.
python3 experiments/bun-compile/middleware-bench.py

# Warm RHDH CPU profiles. Requires rhdh-bun:optimized and rhdh-bun:jit.
python3 experiments/bun-compile/profile-rhdh.py
```

Useful environment variables:

- `BENCH_ITERATIONS`, `BENCH_IDLE_ITERATIONS`, `BENCH_IDLE_SECONDS`: override
  iteration counts and idle window length.
- `BENCH_START_REQUESTS`, `BENCH_FIRST_REQUESTS`, `BENCH_WARM_REQUESTS`,
  `BENCH_MEASURE_REQUESTS`: set request counts for startup, warm-up, and
  measured windows.
- `BENCH_RUNTIMES`: comma-separated runtime keys. Optional `bun-aot-order`,
  `bun-aot-optimized-notrim`, and historical `bun-aot-ubi` require their
  images.
- `BENCH_OUTPUT`: raw JSON output path.
- `BENCH_DROP_CACHES_CMD`: command to run before the startup timer. On macOS
  Colima, use
  `colima ssh --profile rhdh-bun -- sudo sh -c 'sync; echo 3 > /proc/sys/vm/drop_caches'`.
- `BUN_UPSTREAM_REF`: override the pinned Express fixture revision.

Raw results and summaries are generated under ignored
`experiments/bun-compile/dist/`. The benchmark tables cite:

- `rhdh-stress-sqlite-results-summary.json`
- `rhdh-stress-postgres-results-summary.json`
- `express-claims-results-summary.json`
- `express-idle-results-summary.json`
- `compression-results-summary.json`
- `aot-order-results-summary.json`
- `aot-explain-cjs.txt` and `aot-explain-ts.txt`
- `middleware-results.json`
- `profiles/summary.json`

`aot-explain.sh --json` also writes the complete `aot-explain-cjs.jsonl` and
keeps the unfiltered compiler output in `aot-explain-cjs.raw.jsonl`.

Benchmark scripts remove their containers in `finally`. After a hard
interrupt, clean up any leftovers with:

```sh
docker rm -f $(docker ps -aq --filter name=middleware- --filter name=rhdh-prof-)
```

### Optional `--aot-order` image

```sh
docker build -f experiments/bun-compile/Containerfile --target embedded \
  --build-arg BUN_COMPILE_TRIM=1 --build-arg BUN_AOT_RECORD_ORDER=1 \
  -t rhdh-bun:aot-record .
# Run rhdh-bun:aot-record with the secure run arguments plus:
#   -e BUN_AOT_ORDER_OUT=/out/rhdh.order \
#   -v "$PWD/experiments/bun-compile/dist/aot-order:/out" \
# If UID 65532 cannot write the host directory, omit --user for this local
# profiling run or grant that UID write access. Then copy the profile into
# place for the ordered build.
cp experiments/bun-compile/dist/aot-order/rhdh.order experiments/bun-compile/aot-order.profile
docker build -f experiments/bun-compile/Containerfile --target embedded \
  --build-arg BUN_COMPILE_TRIM=1 \
  --build-arg BUN_AOT_ORDER_FILE=/app/aot-order.profile \
  -t rhdh-bun:aot-order .
# Restore the empty placeholder so normal builds do not reuse the profile.
# The recorded profile remains in experiments/bun-compile/dist/aot-order/rhdh.order.
: > experiments/bun-compile/aot-order.profile
```

The profile is workload-specific. Re-record it after significant backend
changes.

## Local non-container builds

```sh
yarn build
BUN=/path/to/bun-1.5 bash experiments/bun-compile/compile.sh
BUN=/path/to/bun-1.5 BUN_COMPILE_TRIM=1 bash experiments/bun-compile/compile.sh
bash experiments/bun-compile/run.sh
```

`compile.sh` defaults to an untrimmed build and writes
`experiments/bun-compile/dist/rhdh-backend`; `BUN_COMPILE_TRIM=1` writes
`experiments/bun-compile/dist/rhdh-backend-trim`. `run.sh` uses the untrimmed
binary by default. Set `BUN_COMPILE_TRIM=1` to prefer the trimmed binary when
both exist, or set `BUN_BACKEND` to choose explicitly. `compile-embedded.sh`
is container-specific because it consumes the `runtime-assets` archive.

## Files

```text
experiments/bun-compile/
├── .gitignore                 # ignores generated dist/
├── Containerfile              # build, runtime-asset, debug, Node, JIT, scratch targets
├── README.md                  # PoC question, pros/cons, quick start, promotion gates
├── docs/
│   ├── benchmarks.md          # methods and measured results
│   ├── reproduce.md           # build and benchmark procedures
│   └── security.md            # trust boundaries, scans, and patch paths
├── compile.sh                 # local Bun compile entry point
├── compile-embedded.sh        # container Bun compile entry point
├── run.sh                     # local launcher
├── embedded-entry.ts          # extracts runtime assets before backend startup
├── virtual-modules.ts         # runtime package resolver
├── scaffold.sh                # OCI dynamic plugin fixture and config
├── dynamic-plugins.test.yaml  # fixture plugin definitions
├── security-scan.sh           # Trivy image and lockfile scans
├── aot-explain.sh             # Bun AOT compiler slow-path report
├── rhdh-stress.py             # RHDH SQLite/PostgreSQL matrix
├── express-claims.py          # Express claim matrix
├── compression-bench.py       # compression benchmark driver
├── compression-bench.cjs      # compression workload
├── middleware-bench.py        # controlled AOT/JIT middleware ablation
├── middleware-bench.cjs       # middleware ablation workload
├── profile-rhdh.py            # AOT/JIT CPU profile capture
├── bench_lib.py               # shared benchmark orchestration
├── bench/
│   ├── build.sh               # builds static benchmark tools
│   ├── launch.c               # CPU-affinity launcher
│   └── load.c                 # upstream-attributed load generator
├── prepare-express.sh         # pinned upstream Express fixture builder
├── aot-order.profile          # empty placeholder for profile-guided builds
└── dist/                      # generated output (ignored)
```
