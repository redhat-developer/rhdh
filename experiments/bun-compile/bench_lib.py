"""Shared helpers for the Bun AOT runtime-claim benchmarks."""

import json
import os
import re
import statistics
import subprocess
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BENCH = ROOT / "experiments/bun-compile/dist/bench"
PLUGINS = ROOT / "experiments/bun-compile/dist/test-plugins"
CONFIG = ROOT / "experiments/bun-compile/dist/container"
BUSYBOX_IMAGE = (
    "busybox:musl@"
    "sha256:d08c8fa1bd2ff48a2e28bab531d5076edf66eed42730a526557206210ebe529c"
)


def docker(*args, check=True, input=None, timeout=None):
    return subprocess.run(
        ["docker", *args],
        check=check,
        input=input,
        text=True,
        capture_output=True,
        timeout=timeout,
    )


def maybe_drop_caches():
    command = os.environ.get("BENCH_DROP_CACHES_CMD")
    if command:
        subprocess.run(command, shell=True, check=False)


def get_url(url, timeout=2):
    started = time.perf_counter()
    with urllib.request.urlopen(url, timeout=timeout) as response:
        body = response.read()
        if response.status != 200:
            raise RuntimeError(f"HTTP {response.status}")
    return (time.perf_counter() - started) * 1000, body


def read_cgroup(name, path):
    result = docker("exec", name, "cat", path, check=False)
    if result.returncode != 0:
        return None
    try:
        return int(result.stdout.strip())
    except ValueError:
        return None


def memory_peak(name):
    for path in (
        "/sys/fs/cgroup/memory.peak",
        "/sys/fs/cgroup/memory/memory.max_usage_in_bytes",
    ):
        value = read_cgroup(name, path)
        if value is not None:
            return value
    return None


def memory_current(name):
    for path in (
        "/sys/fs/cgroup/memory.current",
        "/sys/fs/cgroup/memory/memory.usage_in_bytes",
    ):
        value = read_cgroup(name, path)
        if value is not None:
            return value
    return None


def cpu_usage_usec(name):
    text = docker("exec", name, "cat", "/sys/fs/cgroup/cpu.stat", check=False)
    if text.returncode == 0:
        match = re.search(r"^usage_usec\s+(\d+)", text.stdout, re.M)
        if match:
            return int(match.group(1))
    value = read_cgroup(name, "/sys/fs/cgroup/cpuacct/cpuacct.usage")
    if value is not None:
        return value // 1000
    return None


def process_cpu_usec(name, pid=1):
    """CPU time of one process, excluding benchmark helper processes."""
    result = docker("exec", name, "cat", f"/proc/{pid}/stat", check=False)
    if result.returncode != 0:
        return None
    text = result.stdout
    fields = text[text.rfind(")") + 2 :].split()
    try:
        ticks = int(fields[11]) + int(fields[12])
    except (IndexError, ValueError):
        return None
    return ticks * 10000  # USER_HZ is 100 on the Linux targets


def process_status(name, pid=1):
    result = docker("exec", name, "cat", f"/proc/{pid}/status", check=False)
    if result.returncode != 0:
        return {}
    values = {}
    for line in result.stdout.splitlines():
        if ":" in line:
            key, value = line.split(":", 1)
            values[key] = value.strip()
    return values


def process_rss_bytes(name, pid=1):
    value = process_status(name, pid).get("VmRSS")
    if not value:
        return None
    return int(value.split()[0]) * 1024


def process_peak_rss_bytes(name, pid=1):
    value = process_status(name, pid).get("VmHWM")
    if not value:
        return None
    return int(value.split()[0]) * 1024


def parse_load(text):
    result = {"marks": {}, "within": {}, "windows": []}
    for line in text.splitlines():
        parts = line.split()
        if not parts:
            continue
        if parts[0] == "requests":
            values = {}
            for i in range(0, len(parts) - 1, 2):
                try:
                    values[parts[i]] = float(parts[i + 1])
                except ValueError:
                    pass
            result.update(values)
        elif parts[0] == "first":
            result["first_seconds"] = float(parts[1])
        elif parts[0] == "within":
            result["within"][int(float(parts[1]))] = int(parts[2])
        elif parts[0] == "mark":
            result["marks"][int(parts[1])] = {
                "seconds": float(parts[2]),
                "cpu_seconds": float(parts[3]),
            }
        elif parts[0] == "window":
            result["windows"].append(
                {
                    "before": int(parts[1]),
                    "requests": int(parts[2]),
                    "p50_us": float(parts[3]),
                    "p99_us": float(parts[4]),
                    "longest_us": float(parts[5]),
                }
            )
    return result


def run_load(
    name,
    port,
    request,
    expected,
    requests,
    *,
    connections=64,
    threads=4,
    from_start=False,
    within="1,5",
    until=None,
    timeout=300,
):
    """Run the load generator in its own container and cgroup.

    The loader shares the server's network namespace but not its cgroup, so
    server memory and CPU measurements exclude the load generator.
    """
    env = []
    if from_start:
        env = [
            "-e",
            "LOAD_FROM_START=1",
            "-e",
            f"LOAD_WITHIN={within}",
        ]
        if until is not None:
            env += ["-e", f"LOAD_UNTIL={until}"]

    args = [
        "run",
        "--rm",
        "--network",
        f"container:{name}",
        "--cpuset-cpus",
        "1-3",
        "-v",
        f"{BENCH}:/bench:ro",
        *env,
        BUSYBOX_IMAGE,
    ]
    load_args = (
        f"/bench/load {port} {connections} {requests} {threads} "
        f"/bench/{request} /bench/{expected}"
    )
    if from_start:
        script = (
            "read -r up _ < /proc/uptime; "
            'printf "%s 1\\n" "$up" | '
            f"{load_args}"
        )
        args += ["/bin/sh", "-c", script]
    else:
        # No shell for the normal path: pass the arguments directly.
        args += load_args.split()
    result = docker(*args, timeout=timeout)
    return parse_load(result.stdout)


def start_with_load(
    name,
    image,
    server_command,
    *,
    port,
    request,
    expected,
    requests=100000,
    env=None,
    mounts=None,
    network=None,
):
    """Start a server and a load generator together, then return load output.

    The load generator starts first and retries until the server listens. The
    server is pinned to CPU 0 and the load generator to CPUs 1-3.
    """
    docker("rm", "-f", name, check=False)
    maybe_drop_caches()
    wrapper = f"""set -e
rm -f /tmp/load.in
mkfifo /tmp/load.in
LOAD_FROM_START=1 LOAD_MARKS=1000,10000,100000 LOAD_WITHIN=1,5 \
  /bench/launch 1-3 /bench/load {port} 64 {requests} 4 \
  /bench/{request} /bench/{expected} < /tmp/load.in > /tmp/load.out 2>&1 &
read -r uptime _ < /proc/uptime
printf '%s 1\\n' "$uptime" > /tmp/load.in
exec /bench/launch 0 {server_command}
"""
    args = [
        "run",
        "-d",
        "--name",
        name,
        "--entrypoint",
        "/bin/sh",
    ]
    for key, value in (env or {}).items():
        args += ["-e", f"{key}={value}"]
    for source, target, mode in mounts or []:
        args += ["-v", f"{source}:{target}:{mode}"]
    if network:
        args += ["--network", network]
    args += [image, "-c", wrapper]
    docker(*args)

    deadline = time.time() + 180
    while time.time() < deadline:
        result = docker("exec", name, "cat", "/tmp/load.out", check=False)
        if result.returncode == 0 and re.search(r"^requests \d+", result.stdout, re.M):
            return parse_load(result.stdout)
        state = docker(
            "inspect", "-f", "{{.State.Running}}", name, check=False
        ).stdout.strip()
        if state != "true":
            logs = docker("logs", name, check=False)
            raise RuntimeError(
                f"container stopped: {logs.stdout}\n{logs.stderr}\nload: {result.stdout}"
            )
        time.sleep(0.05)
    raise TimeoutError(f"load did not finish for {name}")


def summarize(values):
    values = sorted(values)
    return {
        "n": len(values),
        "median": statistics.median(values),
        "mean": statistics.mean(values),
        "min": values[0],
        "max": values[-1],
    }


def write_report(path, results, group_key, fields):
    path = Path(path)
    path.write_text(json.dumps(results, indent=2))
    report = {}
    for group in dict.fromkeys(row[group_key] for row in results):
        rows = [row for row in results if row[group_key] == group]
        report[group] = {}
        for field in fields:
            values = [row[field] for row in rows if row.get(field) is not None]
            report[group][field] = summarize(values) if values else None
    summary_path = path.with_name(f"{path.stem}-summary.json")
    summary_path.write_text(json.dumps(report, indent=2))
    return report


def ensure_bench_tools():
    if not (BENCH / "load").exists() or not (BENCH / "launch").exists():
        subprocess.run(
            [str(ROOT / "experiments/bun-compile/bench/build.sh")], check=True
        )
    for name, path, body in (
        ("rhdh-health", "/api/tech-radar/health", b'{"status":"ok"}'),
        ("rhdh-hc", "/healthcheck", b'{"status":"ok"}'),
        ("express-text", "/text", b"Hello, World!"),
    ):
        request = BENCH / f"{name}.req"
        expected = BENCH / f"{name}.exp"
        if not request.exists():
            request.write_bytes(
                f"GET {path} HTTP/1.1\r\nHost: localhost\r\nAccept: */*\r\nConnection: keep-alive\r\n\r\n".encode()
            )
        if not expected.exists():
            expected.write_bytes(b"200\n-\nlength\n" + body)
