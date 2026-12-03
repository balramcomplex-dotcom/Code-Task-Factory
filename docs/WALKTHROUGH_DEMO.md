# FORGE — End-to-End Walkthrough Demo Guide

Use this concise runbook and recording script to record the **Walkthrough Demo Video** (3–5 minutes) showing FORGE operating end-to-end on a Track 1 starter repository and grading outputs with Harbor `0.25.x`.

---

## Pre-Recording Checklist (30 seconds before hitting Record)

1. Ensure **Docker Desktop** and **PostgreSQL** (`pg_isready -h localhost -p 5432`) are running.
2. Confirm `.env` has `GEMINI_LLM_KEY` set (never display `.env` on screen during recording!).
3. Start the FORGE Web Console in Terminal 1:
   ```bash
   npm start
   ```
   Open `http://localhost:4173` in your browser.
4. Have Terminal 2 ready with `harbor` (`0.25.0`) on `PATH`:
   ```bash
   export PATH="$HOME/.cache/forge-harbor-venv/bin:$PATH"
   harbor --version
   ```

---

## 4-Minute Video Recording Script

### Scene 1: Problem & Architecture Overview (0:00 – 0:45)
- Show the **FORGE Web Console** (`http://localhost:4173`) with its 7-station stepper (`01 INTAKE` → `02 DISCOVERY` → `03 SPECIFY` → `04 BUILD` → `05 VALIDATE` → `06 PACKAGE` → `07 EXPORT`).
- **Talking point:** *"FORGE is an automated state-machine Coding Task Factory. Given a clean Track 1 GitHub repository and 40-character commit SHA, it profiles the codebase deterministically, synthesizes 5 substantively distinct feature tasks with Gemini, enforces an AST syntax gate, runs 6 deterministic validation gates including mutation testing, and exports strict Harbor 0.25.x task packages."*

### Scene 2: Launching Automated Pipeline Execution (0:45 – 2:15)
- **Option A (CLI Live Run — Recommended for speed & repeatability):**
  In Terminal 2, run:
  ```bash
  npm run factory -- --repo https://github.com/pallets/click.git --commit 08b803cf32ceb2ae6a772c62d5da42757a897d44 --count 5
  ```
- **Option B (Web UI Live Run):**
  In `01 · INTAKE`, select `pallets/click`, paste commit `08b803cf32ceb2ae6a772c62d5da42757a897d44` into the **`GIT REF / BRANCH`** box, choose **Gemini (`gemini-3.5-flash-lite`)**, and click **Pin Repo & Start Factory →**.
- Highlight in the live telemetry drawer / terminal:
  1. **Static Profiler:** Detects `pytest` + 69 existing public Click symbols to prevent upstream duplication.
  2. **Discovery & Diversity:** 5 distinct task families selected across CLI subsystems.
  3. **Build & AST Gate:** Standalone feature modules + hidden `pytest` suites verified before writing to disk.
  4. **6-Gate Validation Lab:** Show `baseline_integrity`, `discrimination_baseline_fail`, `reference_solution_pass`, `regression_pass`, **`mutation_sensitivity`**, and `harbor_oracle_docker` turning green (`PASS`).

### Scene 3: Inspecting the Exported Harbor 0.25.x Package (2:15 – 3:00)
- Switch to `06 · PACKAGE` / `07 · EXPORT` in the Web UI (or run `ls -la` in Terminal 2 on the exported task folder):
  ```bash
  ls -la samples/track1-pallets-click/tasks/TASK-001
  ```
- Show the exact 5 Harbor components:
  - `instruction.md` (the only file visible to evaluated AI agents — includes exact target file path, public signatures, requirements, and acceptance criteria)
  - `task.toml` (`schema_version = "1.4"`, full 40-char `base_commit`)
  - `environment/Dockerfile`
  - `solution/solution.patch` & `solution/solve.sh`
  - `tests/test.sh`, `tests/fail_to_pass.json`, `tests/pass_to_pass.json`, and feature test file.

### Scene 4: Official Harbor 0.25.x Grading (`nop` = 0.0 & `oracle` = 1.0) (3:00 – 4:00)
- Run the exact judge commands from the Hackathon Specification in Terminal 2:
  ```bash
  export PATH="$HOME/.cache/forge-harbor-venv/bin:$PATH"

  # 1. Baseline (nop) pass -> expected reward 0.0
  harbor run -p samples/track1-pallets-click/tasks/TASK-001 -a nop -k 1 -o /tmp/harbor-verify --no-delete -y

  # 2. Reference (oracle) pass -> expected reward 1.0
  harbor run -p samples/track1-pallets-click/tasks/TASK-001 -a oracle -k 1 -o /tmp/harbor-verify --no-delete -y
  ```
- Display Harbor's summary table showing **`nop` reward = `0.0`** and **`oracle` reward = `1.0`**, confirming end-to-end compliance.
