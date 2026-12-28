#!/usr/bin/env python3
"""Capture warm Bun AOT/JIT CPU profiles for the RHDH health endpoint.

Requires rhdh-bun:optimized (embedded, BUN_COMPILE_TRIM=1), rhdh-bun:jit,
and the scaffolded plugin/config fixtures. Writes dist/profiles/summary.json
and the raw .cpuprofile files.
"""

import collections
import json
import os
import shutil
import sys
import time
import urllib.request
from pathlib import Path

from bench_lib import CONFIG, PLUGINS, ROOT, docker, ensure_bench_tools, run_load

OUT = Path(__file__).resolve().parent / "dist/profiles"
REQUESTS = int(os.environ.get("PROFILE_REQUESTS", "2000000"))
WARMUP = int(os.environ.get("PROFILE_WARMUP", "100000"))
RUNTIMES = {"aot": "rhdh-bun:optimized", "jit": "rhdh-bun:jit"}
BASE_ARGS = [
    "--config", "/app/app-config.example.yaml",
    "--config", "/config/app-config.dynamic-plugins.yaml",
    "--config", "/config/custom.yaml",
]


def wait_ready(name, timeout=180):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(
                "http://127.0.0.1:7100/healthcheck", timeout=2
            ) as response:
                if response.status == 200:
                    return
        except Exception:
            pass
        state = docker("inspect", "-f", "{{.State.Running}}", name, check=False)
        if state.returncode == 0 and state.stdout.strip() != "true":
            logs = docker("logs", name, check=False)
            raise RuntimeError(f"{name} exited\n{logs.stdout}\n{logs.stderr}")
        time.sleep(0.2)
    raise TimeoutError(f"{name} did not become ready")


def profile_summary(path):
    data = json.loads(path.read_text())
    nodes = {node["id"]: node for node in data["nodes"]}
    samples = data.get("samples", [])
    deltas = data.get("timeDeltas", [])
    by_function = collections.Counter()
    for node_id, delta in zip(samples, deltas):
        frame = nodes[node_id]["callFrame"]
        key = (
            frame.get("functionName") or "(anonymous)",
            frame.get("url") or "(native)",
        )
        by_function[key] += delta
    total = sum(deltas)
    return [
        {
            "function": name,
            "url": url,
            "seconds": round(micros / 1_000_000, 3),
            "percent": round(100 * micros / total, 2),
        }
        for (name, url), micros in by_function.most_common(25)
    ]


def run_one(label, image):
    name = f"rhdh-prof-{label}"
    profile_dir = OUT / label
    shutil.rmtree(profile_dir, ignore_errors=True)
    profile_dir.mkdir(parents=True)
    try:
        docker(
            "run", "-d", "--name", name,
            "--cpuset-cpus", "0",
            "-p", "7100:7100",
            "--tmpfs", "/tmp:rw,noexec,nosuid,size=512m",
            "--tmpfs", "/run/rhdh:rw,exec,nosuid,size=512m",
            "-v", f"{PLUGINS}:/app/dynamic-plugins-root:ro",
            "-v", f"{CONFIG}:/config:ro",
            "-v", f"{profile_dir}:/profiles",
            "-e", "NODE_ENV=production",
            "-e", "BUN_OPTIONS=--cpu-prof --cpu-prof-dir=/profiles",
            image,
            *BASE_ARGS,
        )
        wait_ready(name)
        run_load(name, 7100, "rhdh-hc.req", "rhdh-hc.exp", WARMUP)
        measured = run_load(
            name, 7100, "rhdh-hc.req", "rhdh-hc.exp", REQUESTS
        )
    finally:
        docker("stop", "-t", "60", name, check=False)
        docker("rm", "-f", name, check=False)

    profiles = sorted(profile_dir.glob("*.cpuprofile"))
    if not profiles:
        raise RuntimeError(f"{label}: no CPU profile written")
    return {
        "image": image,
        "measured": measured,
        "requests_per_second": REQUESTS / measured["seconds"],
        "profile": str(profiles[0].relative_to(ROOT)),
        "top_functions": profile_summary(profiles[0]),
    }


def main():
    if not PLUGINS.is_dir() or not CONFIG.is_dir():
        raise SystemExit("Missing fixtures. Run experiments/bun-compile/scaffold.sh first.")
    ensure_bench_tools()
    OUT.mkdir(parents=True, exist_ok=True)
    results = {}
    for label, image in RUNTIMES.items():
        print(f"Profiling {label} ({image})...", flush=True)
        results[label] = run_one(label, image)
        (OUT / "summary.json").write_text(json.dumps(results, indent=2))
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
