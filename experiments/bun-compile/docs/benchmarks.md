# Benchmark results

Reference for the PoC measurements. Commands and environment variables are in
[Reproduce the PoC](reproduce.md). Raw JSON and summaries are generated under
ignored `experiments/bun-compile/dist/`.

## Environment and method

All results are from linux/arm64 in a 4-vCPU Colima VM. The
[Bun 1.5 post](https://bun.com/blog/bun-v1.5) used linux/amd64 bare metal, so
absolute values and some ratios differ.

RHDH measurements use five iterations per runtime in alternating order. Bun JIT
runs the same backend source and `node_modules` with Bun's just-in-time
compiler; Bun AOT uses the compiled executable. The server is pinned to CPU 0;
the load generator runs in a separate container/cgroup on CPUs 1-3. `/tmp` and
`/run/rhdh` are exec-enabled, memory-backed temporary filesystems (`tmpfs`)
for every runtime in the benchmark. The secure run command uses `noexec`
`/tmp`.

- **Plugin-ready startup:** container start until the frontend `/remotes`
  endpoint reports Tech Radar.
- **CPU through first 100,000 requests:** process CPU from startup through the
  first 100,000 valid requests after readiness.
- **Warm throughput:** a 100,000-request measured window after a
  100,000-request warm-up.
- **Idle CPU:** a 30-second window with one health request every 10 seconds.
- **Peak process RSS:** resident set size of the server process.
- **Peak cgroup memory:** memory charged to the server's control group, the
  value a container memory limit enforces.
- **Post-ready request counters:** in the raw JSON summaries,
  `ready_1s_requests` and `ready_5s_requests` measure windows after
  plugin-ready startup, not process start.

The RHDH Node baseline uses the production Containerfile's
`NODE_OPTIONS=--no-node-snapshot`. The Express suite runs Node with default
options to match the Bun blog methodology. The two Node baselines are not
identical.

## Shipped size

`docker images` and `docker image inspect .Size` report different totals on
Docker 29. The latter is the compressed image size. Docker reports decimal
MB/GB; the runtime memory tables below report binary MiB. Compare like with
like.

| Image                                      | `docker images` | `inspect .Size` |
| ------------------------------------------ | --------------: | --------------: |
| Node 24 + RHEL UBI (`rhdh-node:optimized`) |         1.62 GB |        207.2 MB |
| Bun AOT + UBI minimal (original)           |          462 MB |        132.3 MB |
| Bun AOT + Hummingbird core-runtime         |          321 MB |        102.3 MB |
| Bun AOT + scratch (`rhdh-bun:secure`)      |      **281 MB** |     **94.4 MB** |
| Bun AOT + external assets (`minimal`)      |          387 MB |               — |

Using the `docker images` column, the secure image is 83% smaller than the
Node image and 39% smaller than the original UBI Bun image. These ratios do
not use `inspect .Size`.

The default untrimmed secure image is 94,384,897 bytes by `inspect .Size`; the
trim-enabled build is 94,281,120 bytes. Both report 281 MB by `docker images`.
The trimmed embedded executable is 178,835,184 bytes, versus 178,900,656 bytes
untrimmed. `--trim` saves 65,472 bytes (0.037%) and both produce the same
321 MB debug image. `--trim` is disabled by default; the size comparison used
an explicit `BUN_COMPILE_TRIM=1` build. Runtime-loaded plugin code, `eval`,
dynamic `require`, and native addons force Bun to retain nearly all APIs.

## RHDH runtime

### SQLite (in-memory)

| Metric                             | Node 24/RHEL | Bun AOT/UBI baseline | Bun AOT optimized |     Bun JIT |
| ---------------------------------- | -----------: | -------------------: | ----------------: | ----------: |
| Plugin-ready startup (median)      |     3,636 ms |             1,363 ms |      **1,377 ms** |    3,242 ms |
| First health response              |     3,203 ms |             1,099 ms |      **1,092 ms** |    3,232 ms |
| CPU through first 100,000 requests |      12.25 s |               7.01 s |        **6.87 s** |      7.01 s |
| Peak process RSS                   |    896.0 MiB |            383.4 MiB |     **322.2 MiB** |   509.9 MiB |
| Peak cgroup memory                 |    871.8 MiB |        **269.6 MiB** |         285.8 MiB |   523.4 MiB |
| Warm requests/s                    |       12,199 |               16,113 |            16,276 |  **27,163** |
| Warm p99 latency                   |     15.04 ms |              5.15 ms |           5.18 ms | **4.61 ms** |
| Idle CPU / 30 s                    |   **230 ms** |               350 ms |            320 ms |      620 ms |

`Bun AOT optimized` runs `rhdh-bun:optimized`, the `embedded` target built
with `BUN_COMPILE_TRIM=1` for these measurements. The `release` image is
untrimmed by default. `Bun AOT/UBI baseline` (`bun-aot-ubi`) uses the preserved
pre-optimization `rhdh-bun:baseline-ubi` image, which the current Containerfile
does not rebuild. The default benchmark matrix uses Node, optimized Bun AOT,
and Bun JIT.

- AOT starts about 2.6x faster than Node and uses about 64% less process RSS,
  but warmed Bun JIT serves this dynamic plugin workload about 67% more
  requests/s. The Bun blog reports an 11% warm AOT deficit for its Express
  fixture; RHDH's runtime-loaded plugin code shows a larger deficit here.
- Process RSS and cgroup memory answer different questions. RSS is the process
  footprint; cgroup memory is what a container limit enforces. The gap is
  larger for the UBI baseline because its larger executable's file-backed
  pages are charged differently by the kernel. The optimized image extracts
  assets to tmpfs, which is charged to the cgroup. Use a disk-backed `emptyDir`
  for `/tmp` when memory limits matter, or use the uncompressed external-asset
  layout. The load generator runs outside the server cgroup, so these numbers
  exclude it.

### PostgreSQL 17

The same matrix ran against a real `postgres:17` container with per-runtime
databases and migrations. The secure scratch image also passed a separate
PostgreSQL smoke test with a read-only root filesystem.

| Metric                        | Node 24/RHEL | Bun AOT/UBI baseline | Bun AOT optimized |     Bun JIT |
| ----------------------------- | -----------: | -------------------: | ----------------: | ----------: |
| Plugin-ready startup (median) |     3,545 ms |             1,319 ms |      **1,333 ms** |    3,174 ms |
| Peak process RSS              |    849.5 MiB |            356.1 MiB |     **309.7 MiB** |   482.5 MiB |
| Warm requests/s               |       13,873 |               15,184 |            15,751 |  **26,583** |
| Warm p99 latency              |      6.57 ms |              5.35 ms |           5.21 ms | **4.76 ms** |

PostgreSQL results are close to SQLite. The tested PostgreSQL path does not
change the startup, memory, or warm-throughput conclusions.

### Why warmed JIT wins

The likely reason is where RHDH does its work, not AOT versus JIT in the
abstract:

- **Runtime-loaded plugins are interpreted in the AOT image.** Bun's
  [compatibility documentation](https://bun.com/docs/compiler/compatibility#a-file-that-isnt-in-the-executable)
  states that Bun interprets code loaded from disk. RHDH loads dynamic plugins
  from disk through `--aot-allow-code-from-disk`, and the AOT executable has no
  JIT. The JIT image can compile those plugin hot paths after warm-up.
- **RHDH contains untyped, polymorphic JavaScript.** Bun's
  [AOT documentation](https://bun.com/docs/compiler/aot) notes that untyped code
  can run slower than under JIT: the JIT learns object shapes at runtime, while
  AOT must prove them at build time and falls back to runtime lookups where it
  cannot. Backstage and npm plugin code offers fewer static guarantees than
  typed application code.
- **The warm window favors runtime specialization.** After 100,000 warm-up
  requests, the JIT has type feedback and optimized hot functions. AOT has no
  warm-up step; its advantage is reaching full speed immediately, not achieving
  the highest steady-state throughput.

This also suggests why the RHDH gap is larger than the Bun blog's Express gap:
the Express fixture is bundled into the executable, while RHDH's dynamic
plugins remain external. Treat this as a hypothesis to confirm with
`bun compile --explain` and CPU profiles, not as a profiled root-cause result.

## Bun blog claims

The PoC tested the claims relevant to RHDH with the upstream Express fixture,
RHDH itself, and a zlib microbenchmark.

### Express AOT fixture

Fifteen iterations, 1,000,000 requests for the first-second window, 200,000
warm-up requests, and 100,000 measured requests. The server is pinned to CPU 0
and the load generator to CPUs 1-3. Idle metrics use three 60-second windows
with one health request every 10 seconds
(`experiments/bun-compile/dist/express-idle-results-summary.json`). Other metrics use
`experiments/bun-compile/dist/express-claims-results-summary.json`.

| Metric                             |      Bun AOT | Bun 1.5 JIT | Bun 1.4 JIT |  Node 24 |   Node 26 |
| ---------------------------------- | -----------: | ----------: | ----------: | -------: | --------: |
| Startup to first response          |  **40.8 ms** |     46.5 ms |     53.8 ms |  57.9 ms |   56.3 ms |
| Responses in first second          |  **108,195** |      69,558 |      50,304 |   45,269 |    45,966 |
| CPU through first 100,000 requests |  **0.918 s** |     1.299 s |     1.555 s |  1.871 s |   1.824 s |
| Peak process RSS                   | **57.8 MiB** |    74.9 MiB |    85.7 MiB | 95.7 MiB | 102.0 MiB |
| Warm requests/s                    |  **104,427** |     101,119 |      81,610 |   60,342 |    62,522 |
| Warm p99 latency                   |  **1.18 ms** |     1.25 ms |     1.88 ms |  1.97 ms |   1.91 ms |
| Idle CPU / 60 s                    |    **30 ms** |       70 ms |       90 ms |    60 ms |     50 ms |
| Idle RSS                           | **34.7 MiB** |    48.8 MiB |    66.7 MiB | 73.7 MiB |  76.6 MiB |

What reproduced and what did not:

- **CPU through the first 100,000 requests:** AOT used 29% less than Bun JIT
  and 50% less than Node 26. This supports the "less CPU" claim.
- **Peak RSS:** AOT used 23% less than Bun JIT and 43% less than Node 26. The
  direction supports the memory claim, though not the blog's exact 39%.
- **First-second throughput:** AOT served 1.55x Bun JIT and 2.35x Node 26,
  below the blog's 2.7x.
- **Startup:** AOT was 1.14x faster than Bun JIT and 1.38x faster than Node 26,
  not 3.5x. The FIFO-synchronized load generator and VM/container environment
  compress the difference.
- **Warm throughput:** AOT was about 3% faster than Bun JIT, within noise. The
  blog reports AOT 11% slower after warm-up; the RHDH suite reproduced that
  direction, with warmed JIT ahead.
- **Idle CPU (1.5 vs 1.4):** Bun 1.5 JIT used 22% less than Bun 1.4 JIT in the
  60-second window, below the blog's 75% Express figure. Bun 1.5 JIT idle RSS
  was 27% lower than 1.4, in the same direction as the blog's 19%.

### Compression

`node:zlib` on a synthetic 1 MiB JS/JSON/HTML/text/binary corpus, five runs.
AOT and JIT are broadly similar because compression is native code. Most
operations are within about 4%; Brotli q6 is 12% higher on AOT in this run.
Values are MB/s, median of per-corpus averages.

| Runtime              |    gzip | gzip level 9 | Brotli q11 | Brotli q6 |     zstd |
| -------------------- | ------: | -----------: | ---------: | --------: | -------: |
| Bun 1.5 AOT `--trim` | 8,117.2 |      6,821.5 |    2,121.1 |  27,010.0 | 27,908.1 |
| Bun 1.5 JIT          | 7,975.2 |      6,560.6 |    2,111.6 |  24,081.8 | 27,929.0 |
| Bun 1.4 JIT          | 1,902.3 |        676.4 |       82.5 |     517.5 |  7,201.7 |
| Node 24              |   538.6 |        482.6 |       80.4 |   1,548.8 |  5,613.4 |
| Node 26              |   549.6 |        481.8 |       81.2 |     771.6 |  7,257.0 |

Using the medians above, Bun 1.5 JIT versus 1.4 JIT reaches 4.2x gzip, 9.7x
gzip level 9, 25.6x Brotli q11, 46.5x Brotli q6, and 3.9x zstd. The
AOT-versus-1.4 ratios are 4.3x, 10.1x, 25.7x, 52.2x, and 3.9x. These are Bun
runtime-version gains, not AOT gains. The direction matches the blog; absolute
values depend on the corpus and CPU.

### `--aot-order`

A recorded RHDH startup profile was built with `--aot-record-order` and reused
with `--aot-order` on the SQLite fixture. Both builds used
`BUN_COMPILE_TRIM=1`; the reproduction commands set it explicitly. This
separate nine-iteration run dropped page caches between starts. Its 1,684 ms
optimized baseline is a cold-cache result and is not comparable to the 1,377 ms
SQLite median above.

| Metric               |   Optimized | `--aot-order` |
| -------------------- | ----------: | ------------: |
| Plugin-ready startup |    1,684 ms |  **1,656 ms** |
| Peak process RSS     |   327.7 MiB | **294.3 MiB** |
| Warm requests/s      |      15,808 |    **17,621** |
| Warm p99 latency     | **5.91 ms** |       6.75 ms |

The 1.7% startup difference is noise for this workload. Asset extraction and
plugin initialization dominate startup, limiting the layout benefit. The RSS
and throughput differences need a more controlled rerun before they can be
attributed to `--aot-order`. The profile is workload-specific and is not
committed.
