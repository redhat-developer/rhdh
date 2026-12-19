#!/usr/bin/env python3
"""Stress-test RHDH on Bun AOT, Bun JIT, and Node/RHEL.

Covers dynamic-plugin startup, first-100k-request CPU, first-second throughput
after readiness, warm throughput/latency, peak RSS/cgroup memory, and idle
CPU/RSS. Set BENCH_DATABASE=postgres to run against PostgreSQL 17.
"""

import json
import os
import time
from pathlib import Path

from bench_lib import (
    BENCH,
    CONFIG,
    PLUGINS,
    ROOT,
    docker,
    ensure_bench_tools,
    get_url,
    maybe_drop_caches,
    memory_peak,
    process_cpu_usec,
    process_peak_rss_bytes,
    process_rss_bytes,
    run_load,
    write_report,
)

DATABASE = os.environ.get("BENCH_DATABASE", "sqlite")
OUT = Path(
    os.environ.get(
        "BENCH_OUTPUT",
        ROOT / f"experiments/bun-compile/dist/rhdh-stress-{DATABASE}-results.json",
    )
)
ITERATIONS = int(os.environ.get("BENCH_ITERATIONS", "5"))
IDLE_ITERATIONS = int(os.environ.get("BENCH_IDLE_ITERATIONS", "3"))
IDLE_SECONDS = int(os.environ.get("BENCH_IDLE_SECONDS", "30"))
FIRST_REQUESTS = int(os.environ.get("BENCH_FIRST_REQUESTS", "100000"))
WARM_REQUESTS = int(os.environ.get("BENCH_WARM_REQUESTS", "100000"))
MEASURE_REQUESTS = int(os.environ.get("BENCH_MEASURE_REQUESTS", "100000"))
PORT = 7100
HEALTH_URL = f"http://127.0.0.1:{PORT}/healthcheck"
READY_URL = f"http://127.0.0.1:{PORT}/.backstage/dynamic-features/remotes"

BASE_ARGS = [
    "--config", "/app/app-config.example.yaml",
    "--config", "/config/app-config.dynamic-plugins.yaml",
    "--config", "/config/custom.yaml",
]

RUNTIMES = {
    "node-rhel": {
        "image": "rhdh-node:optimized",
        "env": {"NODE_ENV": "production", "NODE_OPTIONS": "--no-node-snapshot"},
    },
    "bun-aot-optimized": {
        "image": "rhdh-bun:optimized",
        "env": {"NODE_ENV": "production"},
    },
    "bun-jit": {
        "image": "rhdh-bun:jit",
        "env": {"NODE_ENV": "production"},
    },
}

OPTIONAL_RUNTIMES = {
    "bun-aot-ubi": {
        "image": "rhdh-bun:baseline-ubi",
        "env": {"NODE_ENV": "production"},
    },
    "bun-aot-optimized-notrim": {
        "image": "rhdh-bun:optimized-notrim",
        "env": {"NODE_ENV": "production"},
    },
    "bun-aot-order": {
        "image": "rhdh-bun:aot-order",
        "env": {"NODE_ENV": "production"},
    },
}
selected = os.environ.get("BENCH_RUNTIMES")
if selected:
    names = set(selected.split(","))
    available = {**RUNTIMES, **OPTIONAL_RUNTIMES}
    RUNTIMES = {name: cfg for name, cfg in available.items() if name in names}


def config_dir(runtime):
    if DATABASE == "postgres":
        return ROOT / f"experiments/bun-compile/dist/container-postgres/{runtime}"
    return CONFIG


def ensure_postgres():
    docker("network", "create", "rhdh-bench-net", check=False)
    running = docker(
        "inspect", "-f", "{{.State.Running}}", "rhdh-postgres", check=False
    ).stdout.strip()
    if running != "true":
        docker("rm", "-f", "rhdh-postgres", check=False)
        docker(
            "run", "-d", "--name", "rhdh-postgres",
            "--network", "rhdh-bench-net",
            "-e", "POSTGRES_PASSWORD=postgres",
            "postgres:17@sha256:2c8b5bd9fc09bfde001dd6a6f7cd19294a20be098d555b64c945a1de8a233a49",
        )
    deadline = time.time() + 120
    while time.time() < deadline:
        ready = docker(
            "exec", "rhdh-postgres", "psql", "-U", "postgres", "-tAc",
            "SELECT 1", check=False,
        )
        if ready.returncode == 0 and ready.stdout.strip() == "1":
            break
        time.sleep(0.2)
    else:
        raise TimeoutError("PostgreSQL did not become ready")

    base = (CONFIG / "custom.yaml").read_text()
    for runtime in RUNTIMES:
        db_name = "rhdh_" + runtime.replace("-", "_")
        exists = docker(
            "exec", "rhdh-postgres", "psql", "-U", "postgres", "-tAc",
            f"SELECT 1 FROM pg_database WHERE datname = '{db_name}'",
        ).stdout.strip()
        if exists != "1":
            docker(
                "exec", "rhdh-postgres", "psql", "-U", "postgres", "-c",
                f"CREATE DATABASE {db_name}",
            )
        directory = config_dir(runtime)
        directory.mkdir(parents=True, exist_ok=True)
        (directory / "app-config.dynamic-plugins.yaml").write_text(
            (CONFIG / "app-config.dynamic-plugins.yaml").read_text()
        )
        custom = base.replace(
            "    client: better-sqlite3\n    connection: ':memory:'",
            "    client: pg\n"
            "    connection:\n"
            "      host: rhdh-postgres\n"
            "      port: 5432\n"
            "      user: postgres\n"
            "      password: postgres\n"
            f"      database: {db_name}",
        )
        (directory / "custom.yaml").write_text(custom)


def mounts_for(runtime):
    return [
        (PLUGINS, "/app/dynamic-plugins-root", "ro"),
        (config_dir(runtime), "/config", "ro"),
        (BENCH, "/bench", "ro"),
    ]


def wait_startup(name, started, timeout=120):
    health_ms = None
    ready_ms = None
    while time.perf_counter() - started < timeout:
        if health_ms is None:
            try:
                get_url(HEALTH_URL, timeout=0.5)
                health_ms = (time.perf_counter() - started) * 1000
            except Exception:
                pass
        if ready_ms is None:
            try:
                _, body = get_url(READY_URL, timeout=0.5)
                if b"tech-radar" in body:
                    ready_ms = (time.perf_counter() - started) * 1000
            except Exception:
                pass
        if health_ms is not None and ready_ms is not None:
            return health_ms, ready_ms
        state = docker(
            "inspect", "-f", "{{.State.Running}}", name, check=False
        ).stdout.strip()
        if state != "true":
            logs = docker("logs", name, check=False)
            raise RuntimeError(f"container stopped: {logs.stdout}\n{logs.stderr}")
        time.sleep(0.01)
    raise TimeoutError(f"{name} not ready after {timeout}s")


def run_ready_window(name):
    return run_load(
        name, PORT, "rhdh-health.req", "rhdh-health.exp",
        1000000,
        from_start=True,
        within="1,5",
        until=1,
        timeout=30,
    )


def one(runtime, config, iteration):
    name = f"rhdh-stress-{runtime}-{os.getpid()}"
    docker("rm", "-f", name, check=False)
    args = [
        "run", "-d", "--name", name,
        "-p", f"{PORT}:{PORT}",
        "--cpuset-cpus", "0",
        "--tmpfs", "/tmp:rw,exec,nosuid,nodev",
        "--tmpfs", "/run/rhdh:rw,exec,nosuid,nodev",
        "-e", f"NODE_ENV={config['env'].get('NODE_ENV', 'production')}",
    ]
    if "NODE_OPTIONS" in config["env"]:
        args += ["-e", f"NODE_OPTIONS={config['env']['NODE_OPTIONS']}"]
    for source, target, mode in mounts_for(runtime):
        args += ["-v", f"{source}:{target}:{mode}"]
    if DATABASE == "postgres":
        args += ["--network", "rhdh-bench-net"]
    args += [config["image"], *BASE_ARGS]

    maybe_drop_caches()
    started = time.perf_counter()
    try:
        docker(*args)
        health_ms, startup_ms = wait_startup(name, started)
        cpu_ready = process_cpu_usec(name)
        first = run_load(
            name, PORT, "rhdh-health.req", "rhdh-health.exp",
            FIRST_REQUESTS, timeout=600,
        )
        cpu_after = process_cpu_usec(name)
        peak_rss = process_peak_rss_bytes(name)
        cgroup_peak = memory_peak(name)
        window = run_ready_window(name)
        run_load(
            name, PORT, "rhdh-health.req", "rhdh-health.exp",
            WARM_REQUESTS, timeout=600,
        )
        warm = run_load(
            name, PORT, "rhdh-health.req", "rhdh-health.exp",
            MEASURE_REQUESTS, timeout=600,
        )
        row = {
            "runtime": runtime,
            "database": DATABASE,
            "iteration": iteration,
            "startup_ms": startup_ms,
            "health_startup_ms": health_ms,
            "first_100k_cpu_s": (
                cpu_after / 1_000_000 if cpu_after is not None else None
            ),
            "first_100k_load_cpu_s": (
                (cpu_after - cpu_ready) / 1_000_000
                if cpu_after is not None and cpu_ready is not None
                else None
            ),
            "ready_1s_requests": window.get("within", {}).get(1),
            "ready_5s_requests": window.get("within", {}).get(5),
            "peak_rss_bytes": peak_rss,
            "cgroup_peak_bytes": cgroup_peak,
            "warm_requests_per_s": warm.get("requests", 0) / warm.get("seconds", 1),
            "warm_p50_us": warm.get("p50_us"),
            "warm_p99_us": warm.get("p99_us"),
            "warm_p999_us": warm.get("p999_us"),
            "warm_longest_us": warm.get("longest_us"),
            "first_raw": first,
            "window_raw": window,
            "warm_raw": warm,
        }
        if iteration <= IDLE_ITERATIONS:
            before_cpu = process_cpu_usec(name)
            before_mem = process_rss_bytes(name)
            idle_started = time.time()
            while time.time() - idle_started < IDLE_SECONDS:
                time.sleep(10)
                run_load(
                    name, PORT, "rhdh-health.req", "rhdh-health.exp",
                    1, connections=1, threads=1, timeout=30,
                )
            after_cpu = process_cpu_usec(name)
            after_mem = process_rss_bytes(name)
            row["idle_cpu_ms"] = (
                (after_cpu - before_cpu) / 1000
                if before_cpu is not None and after_cpu is not None
                else None
            )
            row["idle_rss_bytes"] = after_mem
            row["idle_rss_delta_bytes"] = (
                after_mem - before_mem
                if before_mem is not None and after_mem is not None
                else None
            )
        return row
    finally:
        docker("rm", "-f", name, check=False)


def main():
    ensure_bench_tools()
    if DATABASE == "postgres":
        ensure_postgres()
    results = []
    for iteration in range(1, ITERATIONS + 1):
        order = list(RUNTIMES)
        if iteration % 2 == 0:
            order.reverse()
        for runtime in order:
            print(
                f"[{DATABASE} {iteration}/{ITERATIONS}] {runtime}...", flush=True
            )
            row = one(runtime, RUNTIMES[runtime], iteration)
            print(
                f"  plugin_ready={row['startup_ms']:.0f}ms "
                f"health={row['health_startup_ms']:.0f}ms "
                f"ready1s={row.get('ready_1s_requests')} "
                f"cpu100k={row.get('first_100k_cpu_s')} "
                f"peakRSS={row.get('peak_rss_bytes')} "
                f"warm={row['warm_requests_per_s']:.0f}/s "
                f"p99={row.get('warm_p99_us')}us "
                f"idle={row.get('idle_cpu_ms')}",
                flush=True,
            )
            results.append(row)
            OUT.write_text(json.dumps(results, indent=2))

    fields = [
        "startup_ms",
        "health_startup_ms",
        "first_100k_cpu_s",
        "first_100k_load_cpu_s",
        "ready_1s_requests",
        "ready_5s_requests",
        "peak_rss_bytes",
        "cgroup_peak_bytes",
        "warm_requests_per_s",
        "warm_p50_us",
        "warm_p99_us",
        "warm_p999_us",
        "idle_cpu_ms",
        "idle_rss_bytes",
        "idle_rss_delta_bytes",
    ]
    report = write_report(OUT, results, "runtime", fields)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
