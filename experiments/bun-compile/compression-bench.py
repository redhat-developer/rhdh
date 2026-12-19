#!/usr/bin/env python3
"""Measure node:zlib gzip/Brotli/zstd throughput on Bun 1.4/1.5 and Node."""

import json
import os
import statistics
from pathlib import Path

from bench_lib import ROOT, docker

OUT = Path(
    os.environ.get(
        "BENCH_OUTPUT", ROOT / "experiments/bun-compile/dist/compression-results.json"
    )
)
ITERATIONS = int(os.environ.get("BENCH_ITERATIONS", "5"))
WORK = ROOT / "experiments/bun-compile/dist/compression"
SOURCE = ROOT / "experiments/bun-compile"

RUNTIMES = {
    "bun-1.5-aot-trim": {
        "image": "oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8",
        "command": ["/out/compression-aot"],
    },
    "bun-1.5-jit": {
        "image": "oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8",
        "command": ["/usr/local/bin/bun", "/src/compression-bench.cjs"],
    },
    "bun-1.4-jit": {
        "image": "oven/bun:1.4.0@sha256:5ff609364c049b54eb0ff560ec96319729a972078ef2c755d758f0c6ef89c2d6",
        "command": ["/usr/local/bin/bun", "/src/compression-bench.cjs"],
    },
    "node-24": {
        "image": "node:24-bookworm@sha256:2eff7bfe375e165896a9398f15ec98647a1882909c9fb31fca16dd3e1dfe3624",
        "command": ["/usr/local/bin/node", "/src/compression-bench.cjs"],
    },
    "node-26": {
        "image": "node:26-bookworm@sha256:6b66aa7127c32ec7d85f8848f27144d574d5a8dae9616489ade726b912329eae",
        "command": ["/usr/local/bin/node", "/src/compression-bench.cjs"],
    },
}


def build_aot():
    WORK.mkdir(parents=True, exist_ok=True)
    docker(
        "run", "--rm",
        "-v", f"{SOURCE}:/src:ro",
        "-v", f"{WORK}:/out",
        "-w", "/src",
        "oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8",
        "bun", "compile", "--trim", "--outfile", "/out/compression-aot",
        "/src/compression-bench.cjs",
    )


def run_one(runtime, config, iteration):
    result = docker(
        "run", "--rm",
        "-v", f"{WORK}:/out:ro",
        "-v", f"{SOURCE}:/src:ro",
        "--entrypoint", config["command"][0],
        config["image"],
        *config["command"][1:],
    )
    lines = [line for line in result.stdout.splitlines() if line.startswith("{")]
    if not lines:
        raise RuntimeError(f"no JSON from {runtime}: {result.stdout}\n{result.stderr}")
    payload = json.loads(lines[-1])
    return {
        **payload,
        "runtime": runtime,
        "runtime_version": payload.get("runtime"),
        "iteration": iteration,
    }


def main():
    build_aot()
    results = []
    for iteration in range(1, ITERATIONS + 1):
        for runtime, config in RUNTIMES.items():
            print(f"[{iteration}/{ITERATIONS}] {runtime}...", flush=True)
            row = run_one(runtime, config, iteration)
            results.append(row)
            OUT.write_text(json.dumps(results, indent=2))

    report = {}
    for runtime in RUNTIMES:
        rows = [row for row in results if row["runtime"] == runtime]
        operations = rows[0]["results"].keys()
        report[runtime] = {}
        for operation in operations:
            values = [row["results"][operation]["averageMbps"] for row in rows]
            report[runtime][operation] = {
                "median_average_mbps": statistics.median(values),
                "min": min(values),
                "max": max(values),
            }
    summary = OUT.with_name(f"{OUT.stem}-summary.json")
    summary.write_text(json.dumps(report, indent=2))
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
