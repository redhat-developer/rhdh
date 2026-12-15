# Fullsend on RHDH core

Repo-local Fullsend agents and schedules for `redhat-developer/rhdh`.
The event shim is [`.github/workflows/fullsend.yaml`](../.github/workflows/fullsend.yaml)
(Fullsend v0.57.1); do **not** add cron there.

Migrated from the Parasol fork’s CVE schedule / `cve-bump` work, merged with
the existing upstream agents (`cve-reviewer`, `dependency-risk-rating`, `code`).

## CVE schedule (Dependabot lockfile bumps)

The [Fullsend CVE schedule](../.github/workflows/fullsend-cve-schedule.yml)
workflow plans a **per-base** matrix, runs the `cve-bump` agent per cell, and
opens `chore/cve-bumps-<base>` PRs (`chore/cve-bumps-main`,
`chore/cve-bumps-release-2.1`, …).

### Scope

**Product root lockfile only:**

- In scope: root `yarn.lock`, root `package.json`, `packages/**`, `plugins/**`
- Out of scope: `e2e-tests/`, `.ci/` (separate lockfiles; not bumped here)
- No `workspaces/<name>/` fan-out — this repo is not an `rhdh-plugins`-style monorepo

`bases` in [`.fullsend/rhdh/cve-schedule.yaml`](../.fullsend/rhdh/cve-schedule.yaml)
must exist on this remote (`release-2.1`, `main`; add future Z-stream lines
when those branches exist).

Skill pin: `rhdh-package-impact` from
[`redhat-developer/rhdh-skills`](https://github.com/redhat-developer/rhdh-skills)
at `3867ee9` (see harness `#sha256=`). The skill CLI token `rhdh` means the
product lockfile (aliases `.` / `root`) — not a plugins workspace directory.

### Trigger

| Mode   | How |
| ------ | --- |
| Schedule | Mondays `08:00` UTC (`0 8 * * 1`) |
| Manual   | Actions → **Fullsend CVE schedule** (`bases`, `issue_number`, `dry_run`) |

Concurrency group `fullsend-cve-schedule` does not cancel in-progress runs.

### Queue / work selection

[`plan-cve-matrix.cjs`](../.fullsend/rhdh/scripts/plan-cve-matrix.cjs) builds the run set from:

1. `bases` / `dependabot_repo` / `max_parallel` in [`.fullsend/rhdh/cve-schedule.yaml`](../.fullsend/rhdh/cve-schedule.yaml)
2. Open **product** Dependabot alerts (requires repo secret `RHDH_SECURITY_BOT_TOKEN` with **Dependabot alerts: read** on the alerts repo from `dependabot_repo` — default `redhat-developer/rhdh`)
3. Skip a base when an open PR already exists on `chore/cve-bumps-<base>` (or one labeled `fullsend-cve-failed`)
4. Ensure a tracking issue labeled `package-impact-report`

Product alert JSON is uploaded as `cve-schedule-alerts/product.json`.
Fan-out uses GHA `max-parallel` plus concurrency `fullsend-cve-<base>`.

### How PRs are opened

1. Each matrix cell dispatches Fullsend `cve-bump` (`role: coder`).
2. Pre-script loads the product alert artifact and checks out `chore/cve-bumps-<base>` from that base.
3. The agent installs product deps once (`ensure-cve-product-deps.sh`), runs a **single** `run-cve-workspace-bump.sh` pass (no default `yarn dedupe` on core), and writes `cve-result.json`. Sandbox sets `YARN_ENABLE_SCRIPTS=false`. Harness timeout is 90 minutes.
4. Post-script pushes with `--force-with-lease`. Labels `fullsend-cve`; **main** PRs also get `do-not-merge/hold` (fail closed if the hold label cannot be applied). Comments on the tracking issue.
5. The schedule summary job posts selected / skipped bases to the same issue.

### Ops / first enablement

1. Set secret `RHDH_SECURITY_BOT_TOKEN` (Dependabot alerts: read on the alerts repo in `cve-schedule.yaml`).
2. Confirm `dependabot_repo: redhat-developer/rhdh` (or override with repo var `CVE_DEPENDABOT_REPO` for a fork’s local alerts).
3. Actions → **Fullsend CVE schedule** with `dry_run=true`.
4. Then a single-base dispatch: `bases=release-2.1`.
5. Confirm head `chore/cve-bumps-release-2.1`; main cells use `…-main` + hold.

### Extending Z-stream bases

In [`.fullsend/rhdh/cve-schedule.yaml`](../.fullsend/rhdh/cve-schedule.yaml):

```yaml
bases:
  - release-2.1
  - release-2.2   # when supported
  - main
```

Or pass `bases=release-2.1,release-2.2` on `workflow_dispatch`.

## Other agents

| Agent | Trigger | Notes |
| ----- | ------- | ----- |
| `cve-reviewer` | `/fs-cve-pr-review` on a PR | Advisory PASS/FAIL/PARTIAL comment; forks allowed |
| `dependency-risk-rating` | `/fs-risk-rating` on a PR | Advisory risk comment; see harness |
| `code` | `/fs-code` (Backstage upgrade path) | Generic code agent |

## Layout

| Path | Purpose |
| ---- | ------- |
| `.fullsend/config.yaml` | Declares agents (code, cve-reviewer, dependency-risk-rating, cve-bump, …) |
| `.fullsend/rhdh/cve-schedule.yaml` | Bases / alerts repo for the CVE planner |
| `.github/workflows/fullsend.yaml` | Event shim (v0.57.1) |
| `.github/workflows/fullsend-cve-schedule.yml` | Weekly Dependabot CVE bump fan-out |
