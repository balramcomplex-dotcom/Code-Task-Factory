# FORGE — Automated Coding Task Factory (Track 1)

**FORGE** is an automated, 7-station state-machine **Coding Task Factory** built for **Track 1** of the Innodata AI Hackathon. Given a clean Track 1 starter repository (`pallets/click`, `colinhacks/zod`, or `open-source-parsers/jsoncpp`) at a pinned 40-character Git commit SHA, FORGE autonomously discovers, specifies, implements, validates (including **mutation testing**), and exports **5 substantively distinct feature-development task packages** strictly adhering to **Harbor `0.25.x`**.

---

## Live GCP Deployment & Jury Quick-Start

- **Live Web Studio (Zero Setup):** [https://cofy-forge-code-factory-105433168584.us-central1.run.app](https://cofy-forge-code-factory-105433168584.us-central1.run.app)
  - Gemini API credentials are pre-wired in the server environment (if quota is exhausted, paste any valid Gemini API key in **Station 01 Intake**). Re-open the quick-start guide anytime via the **`? Help`** button in the top bar.

### Option C: GCP Terminal / API Run (Zero Setup — Works from Any Machine)

Trigger a live Auto-Pilot factory run on GCP directly from any terminal without SSH:

```bash
# 1. Start a live Auto-Pilot run on GCP
curl -s -X POST https://cofy-forge-code-factory-105433168584.us-central1.run.app/api/v1/factory-runs \
  -H "Content-Type: application/json" \
  -d '{
    "track": "track1",
    "repository_url": "https://github.com/pallets/click.git",
    "ref": "08b803cf32ceb2ae6a772c62d5da42757a897d44",
    "targetAccepted": 5,
    "difficultyMode": "mixed",
    "executionMode": "auto_pilot",
    "llm": { "provider": "gemini", "model": "gemini-3.5-flash-lite" }
  }'

# 2. Stream live stage-by-stage SSE progress (replace <RUN_ID> with the returned id)
curl -N https://cofy-forge-code-factory-105433168584.us-central1.run.app/api/v1/factory-runs/<RUN_ID>/events
```

---

## Architecture Overview

<table>
  <tr>
    <td width="70%" valign="top">
      <a href="docs/FORGE-State-Machine.svg">
        <img src="docs/FORGE-State-Machine.png" alt="FORGE 7-Station State Machine" width="100%" />
      </a>
    </td>
    <td width="30%" valign="top">
      <a href="docs/FORGE-Control-Plane-Strip.svg">
        <img src="docs/FORGE-Control-Plane-Strip.png" alt="FORGE Control Plane & Orchestrator Stack" width="100%" />
      </a>
    </td>
  </tr>
  <tr>
    <td align="center"><sub><strong>7-Station State Machine</strong> (<a href="docs/FORGE-State-Machine.svg">SVG</a> · <a href="docs/FORGE-State-Machine.png">PNG</a>)</sub></td>
    <td align="center"><sub><strong>Control Plane &amp; Orchestrator</strong> (<a href="docs/FORGE-Control-Plane-Strip.svg">SVG</a> · <a href="docs/FORGE-Control-Plane-Strip.png">PNG</a>)</sub></td>
  </tr>
</table>

---

## Key Capabilities

- **7-Station State-Machine Pipeline (`src/orchestrator.js`):** `01 INTAKE` → `02 DISCOVERY` → `03 SPECIFY` → `04 BUILD` → `05 VALIDATE` → `06 PACKAGE` → `07 EXPORT` with both a **1-command automated CLI** (`npm run factory`) and an **interactive Web Console** (`http://localhost:4173`).
- **Deterministic Static Repository Profiler (`src/repo-profiler.js`):** Inventories existing public symbols (preventing upstream duplicate features), native build/test toolchains (`pytest`, `vitest`/`zshy`, `cmake`/`ctest`), and test fixtures before invoking any LLM.
- **Compiler / AST Pre-Validation Gate (`src/syntax-gate.js`):** Blocks malformed `.py`/`.js` files from touching the workspace and resolves missing imports deterministically.
- **6-Gate Validation Lab + Mutation Testing (`src/validation.js`, `src/oracle.js`):** Isolates every task via `git archive <base_commit>` and proves:
  1. `baseline_integrity` (clean commit passes existing tests)
  2. `discrimination_baseline_fail` (feature tests fail without reference patch → `nop = 0.0`)
  3. `reference_solution_pass` (feature tests pass with reference patch → `oracle = 1.0`)
  4. `regression_pass` (existing repository suite stays green)
  5. `mutation_sensitivity` (injected code mutants cause feature tests to fail)
  6. `harbor_oracle_docker` (isolated non-root `--network none` Docker verification + automatic image cleanup)
- **Strict Harbor `0.25.x` Output (`src/artifacts.js`):** Each exported task folder contains strictly the 5 Harbor components (`instruction.md`, `task.toml`, `environment/Dockerfile`, `solution/`, `tests/` with `fail_to_pass.json`, `pass_to_pass.json`, and `test.sh` writing `/logs/verifier/reward.txt`).

---

## Prerequisites

- **Node.js** `>= 20` (tested on Node 22)
- **Docker** running locally
- **PostgreSQL** `>= 15` (`DATABASE_URL` in `.env`)
- **Python** `>= 3.10` + **Harbor CLI `0.25.x`**:
  ```bash
  pip install "harbor==0.25.*"
  ```
- **Git** installed on `PATH`

---

## Quick Start & Setup

```bash
# 1. Install Node dependencies
npm install

# 2. Configure environment variables (keep API keys strictly in .env, never in Git)
cp .env.example .env
# Edit .env and set GEMINI_LLM_KEY=<your_key> and DATABASE_URL=postgres://forge:forge_local_only@localhost:5432/forge_factory

# 3. Run PostgreSQL schema & contract seed migrations
npm run db:migrate

# 4. Run unit test suite
npm test
```

---

## Running the Task Factory

### Option A: Automated 1-Command CLI (Recommended for Judge Repeatability)

Generates 5 substantively distinct, validated Harbor `0.25.x` tasks end-to-end from a clean Track 1 commit:

```bash
npm run factory -- \
  --repo https://github.com/pallets/click.git \
  --commit 08b803cf32ceb2ae6a772c62d5da42757a897d44 \
  --count 5
```

Other supported Track 1 starter repositories:
- `https://github.com/pallets/click.git` (`pytest`)
- `https://github.com/colinhacks/zod.git` (`pnpm` + `vitest`)
- `https://github.com/open-source-parsers/jsoncpp.git` (`cmake` + `ctest`)

### Option B: Interactive 7-Station Web Console

```bash
npm start
```
Open [http://localhost:4173](http://localhost:4173) to run in **Auto-Pilot** or **Step-by-Step** mode with live SSE telemetry, per-gate validation logs, and blocker recovery controls.

![FORGE Interactive 7-Station Web Console](docs/FORGE.jpg)

---

## Grading Tasks with Official Harbor `0.25.x` Commands

Verify any single generated task folder with Harbor's official `nop` and `oracle` passes:

```bash
# 1. Baseline (nop) Check -> Expected reward: 0.0
harbor run -p samples/track1-pallets-click/tasks/TASK-001 -a nop -k 1 -o /tmp/harbor-out --no-delete -y

# 2. Reference (oracle) Check -> Expected reward: 1.0
harbor run -p samples/track1-pallets-click/tasks/TASK-001 -a oracle -k 1 -o /tmp/harbor-out --no-delete -y
```

Or batch-verify all 5 tasks in a package (and automatically prune exited Harbor containers/images afterward):

```bash
bash scripts/verify-harbor-package.sh samples/track1-pallets-click
```

---

## Submission Deliverables Index

| Deliverable | Location |
| :--- | :--- |
| **1. Runnable Source Code** | `src/`, `server.js`, `scripts/run-factory.js`, `db/`, `public/` |
| **2. Sample Outputs (5 Distinct Harbor Tasks)** | `samples/track1-pallets-click/` |
| **3. Validation & Mutation Evidence** | `samples/track1-pallets-click/validation-evidence.json` & `samples/track1-pallets-click/harbor-verification-log.txt` |
| **4. Technical Explanation** | [docs/TECHNICAL_EXPLANATION.md](docs/TECHNICAL_EXPLANATION.md) |
| **5. Walkthrough Demo Guide** | [docs/WALKTHROUGH_DEMO.md](docs/WALKTHROUGH_DEMO.md) |
