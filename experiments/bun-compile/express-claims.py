#!/usr/bin/env python3
"""Reproduce the Bun 1.5 AOT claims with the upstream Express fixture.

Measures process startup, first-second throughput, CPU for the first 100k
requests, peak memory, warm throughput/latency, and idle CPU/memory. The
server is pinned to CPU 0 and the load generator to CPUs 1-3.
"""

import json
import os
import time
from pathlib import Path

from bench_lib import (
    BENCH,
    ROOT,
    docker,
    ensure_bench_tools,
    process_cpu_usec,
    process_peak_rss_bytes,
    process_rss_bytes,
    run_load,
    start_with_load,
    summarize,
    write_report,
)

APP = ROOT / "experiments/bun-compile/dist/express-app"
OUT = Path(
    os.environ.get("BENCH_OUTPUT", ROOT / "experiments/bun-compile/dist/express-claims-results.json")
)
ITERATIONS = int(os.environ.get("BENCH_ITERATIONS", "15"))
IDLE_ITERATIONS = int(os.environ.get("BENCH_IDLE_ITERATIONS", "3"))
START_REQUESTS = int(os.environ.get("BENCH_START_REQUESTS", "1000000"))
WARM_REQUESTS = int(os.environ.get("BENCH_WARM_REQUESTS", "200000"))
MEASURE_REQUESTS = int(os.environ.get("BENCH_MEASURE_REQUESTS", "100000"))
IDLE_SECONDS = int(os.environ.get("BENCH_IDLE_SECONDS", "60"))

RUNTIMES = {
    "bun-aot": {
        "image": "oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8",
        "command": "/app/express-aot",
    },
    "bun-jit": {
        "image": "oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8",
        "command": "/usr/local/bin/bun /app/express-jit.js",
    },
    "bun-1.4-jit": {
        "image": "oven/bun:1.4.0@sha256:5ff609364c049b54eb0ff560ec96319729a972078ef2c755d758f0c6ef89c2d6",
        "command": "/usr/local/bin/bun /app/express-jit.js",
    },
    "node-24": {
        "image": "node:24-bookworm@sha256:2eff7bfe375e165896a9398f15ec98647a1882909c9fb31fca16dd3e1dfe3624",
        "command": "/usr/local/bin/node /app/express-node.js",
    },
    "node-26": {
        "image": "node:26-bookworm@sha256:6b66aa7127c32ec7d85f8848f27144d574d5a8dae9616489ade726b912329eae",
        "command": "/usr/local/bin/node /app/express-node.js",
    },
}

selected = os.environ.get("BENCH_RUNTIMES")
if selected:
    names = set(selected.split(","))
    RUNTIMES = {name: cfg for name, cfg in RUNTIMES.items() if name in names}


def one(runtime, config, iteration):
    name = f"express-{runtime}-{os.getpid()}"
    try:
        first = start_with_load(
            name,
            config["image"],
            config["command"],
            port=3000,
            request="express-text.req",
            expected="express-text.exp",
            requests=START_REQUESTS,
            env={"PORT": "3000"},
            mounts=[(APP, "/app", "ro"), (BENCH, "/bench", "ro")],
        )
        peak = process_peak_rss_bytes(name)
        # Warm the JIT and the server, then measure a separate request window.
        run_load(
            name,
            3000,
            "express-text.req",
            "express-text.exp",
            WARM_REQUESTS,
            timeout=600,
        )
        warm = run_load(
            name,
            3000,
            "express-text.req",
            "express-text.exp",
            MEASURE_REQUESTS,
            timeout=600,
        )
        row = {
            "runtime": runtime,
            "iteration": iteration,
            "startup_ms": first.get("first_seconds", 0) * 1000,
            "first_1s_requests": first.get("within", {}).get(1),
            "first_5s_requests": first.get("within", {}).get(5),
            "first_100k_cpu_s": first.get("marks", {})
            .get(100000, {})
            .get("cpu_seconds"),
            "peak_memory_bytes": peak,
            "warm_requests_per_s": warm.get("requests", 0) / warm.get("seconds", 1),
            "warm_p50_us": warm.get("p50_us"),
            "warm_p99_us": warm.get("p99_us"),
            "warm_p999_us": warm.get("p999_us"),
            "warm_longest_us": warm.get("longest_us"),
            "startup_raw": first,
            "warm_raw": warm,
        }
        if row["first_1s_requests"] is None:
            mark = first.get("marks", {}).get(100000)
            if mark and mark["seconds"] < 1:
                row["first_1s_requests"] = 100000
        if row["first_5s_requests"] is None:
            mark = first.get("marks", {}).get(100000)
            if mark and mark["seconds"] < 5:
                row["first_5s_requests"] = 100000

        if iteration <= IDLE_ITERATIONS:
            before_cpu = process_cpu_usec(name)
            before_mem = process_rss_bytes(name)
            started = time.time()
            while time.time() - started < IDLE_SECONDS:
                time.sleep(10)
                run_load(
                    name,
                    3000,
                    "express-text.req",
                    "express-text.exp",
                    1,
                    connections=1,
                    threads=1,
                    timeout=30,
                )
            after_cpu = process_cpu_usec(name)
            after_mem = process_rss_bytes(name)
            row["idle_cpu_ms"] = (
                (after_cpu - before_cpu) / 1000
                if before_cpu is not None and after_cpu is not None
                else None
            )
            row["idle_memory_bytes"] = after_mem
            row["idle_memory_delta_bytes"] = (
                after_mem - before_mem
                if before_mem is not None and after_mem is not None
                else None
            )
        return row
    finally:
        docker("rm", "-f", name, check=False)


def main():
    ensure_bench_tools()
    results = []
    for iteration in range(1, ITERATIONS + 1):
        order = list(RUNTIMES)
        if iteration % 2 == 0:
            order.reverse()
        for runtime in order:
            print(f"[{iteration}/{ITERATIONS}] {runtime}...", flush=True)
            row = one(runtime, RUNTIMES[runtime], iteration)
            print(
                f"  startup={row['startup_ms']:.1f}ms "
                f"first1s={row.get('first_1s_requests')} "
                f"cpu100k={row.get('first_100k_cpu_s')} "
                f"peak={row.get('peak_memory_bytes')} "
                f"warm={row['warm_requests_per_s']:.0f}/s "
                f"p99={row.get('warm_p99_us')}us "
                f"idle={row.get('idle_cpu_ms')}",
                flush=True,
            )
            results.append(row)
            OUT.write_text(json.dumps(results, indent=2))

    fields = [
        "startup_ms",
        "first_1s_requests",
        "first_5s_requests",
        "first_100k_cpu_s",
        "peak_memory_bytes",
        "warm_requests_per_s",
        "warm_p50_us",
        "warm_p99_us",
        "warm_p999_us",
        "idle_cpu_ms",
        "idle_memory_bytes",
        "idle_memory_delta_bytes",
    ]
    report = write_report(OUT, results, "runtime", fields)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
