#!/usr/bin/env python3
"""Isolate AOT-vs-JIT HTTP costs with small, controlled middleware stacks.

The server is pinned to CPU 0 and the load generator to CPUs 1-3. Results are
written to dist/middleware-results.json. Run one benchmark at a time.
"""

import json
import os
import statistics
import time
import urllib.request
from pathlib import Path

from bench_lib import ROOT, docker, ensure_bench_tools, run_load

SOURCE = ROOT / "experiments/bun-compile"
WORK = SOURCE / "dist/middleware"
OUT = Path(
    os.environ.get(
        "BENCH_OUTPUT", SOURCE / "dist/middleware-results.json"
    )
)
BUN_IMAGE = (
    "oven/bun:1.5.0@sha256:"
    "01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8"
)
VARIANTS = [
    "bare-http",
    "bun-serve",
    "express",
    "helmet",
    "cors",
    "compression",
    "logging",
    "all",
]
ITERATIONS = int(os.environ.get("BENCH_ITERATIONS", "3"))
REQUESTS = int(os.environ.get("BENCH_MEASURE_REQUESTS", "1000000"))
WARMUP = int(os.environ.get("BENCH_WARM_REQUESTS", "100000"))


def build_aot():
    WORK.mkdir(parents=True, exist_ok=True)
    docker(
        "run", "--rm",
        "-v", f"{ROOT}:/app",
        "-w", "/app",
        BUN_IMAGE,
        "build", "--compile", "--aot",
        "experiments/bun-compile/middleware-bench.cjs",
        "--outfile", "experiments/bun-compile/dist/middleware/middleware-aot",
    )


def wait_ready(name):
    deadline = time.time() + 30
    while True:
        try:
            with urllib.request.urlopen(
                "http://127.0.0.1:7100/healthcheck", timeout=1
            ) as response:
                if response.status == 200 and response.read() == b'{"status":"ok"}':
                    return
        except Exception:
            pass
        if time.time() > deadline:
            logs = docker("logs", name, check=False)
            raise TimeoutError(f"{name} not ready\n{logs.stdout}\n{logs.stderr}")
        time.sleep(0.05)


def run_one(variant, mode, iteration):
    label = "aot" if mode == "aot" else "jit"
    name = f"middleware-{label}-{variant}-{os.getpid()}"
    if mode == "aot":
        entrypoint = "/app/experiments/bun-compile/dist/middleware/middleware-aot"
        args = []
    else:
        entrypoint = "/usr/local/bin/bun"
        args = ["/app/experiments/bun-compile/middleware-bench.cjs"]
    try:
        docker(
            "run", "-d", "--name", name,
            "--cpuset-cpus", "0",
            "-p", "7100:7100",
            "-v", f"{ROOT}:/app",
            "-w", "/app",
            "-e", "NODE_ENV=production",
            "-e", f"VARIANT={variant}",
            "--entrypoint", entrypoint,
            BUN_IMAGE,
            *args,
        )
        wait_ready(name)
        run_load(name, 7100, "rhdh-hc.req", "rhdh-hc.exp", WARMUP)
        measured = run_load(
            name, 7100, "rhdh-hc.req", "rhdh-hc.exp", REQUESTS
        )
        return {
            "iteration": iteration,
            "variant": variant,
            "mode": mode,
            "seconds": measured["seconds"],
            "requests_per_second": REQUESTS / measured["seconds"],
            "p99_us": measured["p99_us"],
        }
    finally:
        docker("rm", "-f", name, check=False)


def main():
    ensure_bench_tools()
    build_aot()
    OUT.parent.mkdir(parents=True, exist_ok=True)
    rows = []
    for iteration in range(1, ITERATIONS + 1):
        modes = ("aot", "jit") if iteration % 2 else ("jit", "aot")
        for variant in VARIANTS:
            for mode in modes:
                row = run_one(variant, mode, iteration)
                rows.append(row)
                print(
                    f"[{iteration}/{ITERATIONS}] {variant:11s} {mode} "
                    f"{row['requests_per_second']:.0f} req/s",
                    flush=True,
                )
                OUT.write_text(json.dumps(rows, indent=2))

    summary = {}
    for variant in VARIANTS:
        pair = {}
        for mode in ("aot", "jit"):
            values = [
                row["requests_per_second"]
                for row in rows
                if row["variant"] == variant and row["mode"] == mode
            ]
            pair[mode] = statistics.median(values)
        pair["aot_vs_jit"] = pair["aot"] / pair["jit"]
        summary[variant] = pair
    OUT.write_text(json.dumps({"runs": rows, "summary": summary}, indent=2))
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
