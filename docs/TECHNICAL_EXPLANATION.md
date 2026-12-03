# FORGE — Technical Explanation & Engineering Design

**Track 1: Coding Task Factory — Innodata AI Hackathon**

---

## 1. System Overview & Core Design Philosophy

**FORGE** is an automated, state-machine-driven **Coding Task Factory** that ingests an unmodified open-source repository checked out at a pinned 40-character commit SHA and autonomously produces Harbor 0.25.x feature-development task packages.

Rather than relying on unconstrained one-shot LLM prompting or manual post-editing of outputs, FORGE separates **probabilistic synthesis** (LLM agents) from **deterministic verification** (static profiling, AST/compiler gates, isolated `git archive` worktrees, mutation testing, and Docker sandboxes). Every candidate task must earn `ACCEPTED` status by passing 6 deterministic validation gates before packaging.

```mermaid
flowchart LR
  S1["01 INTAKE<br/>40-char SHA + Static Profiler + Baseline"]
  S2["02 DISCOVERY<br/>Repo Analyst + Task Planner"]
  S3["03 SPECIFY<br/>Frozen Public API Contracts"]
  S4["04 BUILD<br/>Solution Coder + AST Gate + Test Designer"]
  S5["05 VALIDATE<br/>6-Gate Lab + Mutation + Docker Oracle"]
  S6["06 PACKAGE<br/>Harbor 0.25.x 5-Component Bundles"]
  S7["07 EXPORT<br/>Tamper-Evident Scorecard + Cleanup"]

  S1 --> S2 --> S3 --> S4 --> S5
  S5 -- "Task-Scoped Repair (bounded)" --> S4
  S5 -- "All Gates PASS" --> S6 --> S7
```

---

## 2. Key Architectural Decisions

### 2.1 Seven-Station State-Machine Orchestrator (`src/orchestrator.js`)
- Every factory run progresses through seven explicit stations (`INTAKE` → `DISCOVERY` → `SPECIFY` → `BUILD` → `VALIDATE` → `PACKAGE` → `EXPORT`), backed by PostgreSQL state/policy/prompt contracts (`db/`) and real-time Server-Sent Events (SSE).
- Runs can be executed **headlessly via a single CLI command** (`npm run factory`) for automated judge repeatability, or **interactively via the Web Console** (`http://localhost:4173`) in either `Auto-Pilot` or `Step-by-Step` operator mode.

### 2.2 Deterministic Repository Static Profiler (`src/repo-profiler.js`)
Before invoking any LLM agent, FORGE deterministically extracts:
- **Package & Build Manifest:** Language, package manager (`pip`, `pnpm`/`nub`, `cmake`), build steps (`zshy`, `cmake --build`), and native test runner (`pytest`, `vitest`, `ctest`).
- **Existing Public API Inventory (`alreadyImplementedSymbols`):** Scans top-level exports (e.g., 69 public symbols in `pallets/click`) so the Task Planner is explicitly barred from proposing features that already exist upstream.
- **Test Harness Exemplars & Fixtures:** Extracts real test exemplars and `conftest.py` `@pytest.fixture` definitions so generated tests match repository conventions without inventing non-existent fixtures (such as `pytest-mock` when uninstalled).

### 2.3 Compiler / AST Pre-Validation Gate (`src/syntax-gate.js`)
- During `04 · BUILD`, every generated `.py` or `.js` file must pass a real `python3` `ast.parse()` or `node --check` gate (~30ms) **before** touching the workspace filesystem.
- Syntactically invalid files are blocked from disk so one malformed candidate can never poison `pytest` collection across sibling tasks.
- Deterministic AST policy fixers resolve missing stdlib/typing imports and submodule import paths automatically.

### 2.4 Strict Per-Task Isolation & Bounded Self-Healing Repair (`src/validation.js`)
- Each task is validated inside a clean directory materialized directly from `git archive <base_commit>` plus **only** that task's implementation and test files—preventing cross-task contamination when generating 5 tasks in one run.
- Tasks that already achieved `ACCEPTED` are locked and never re-generated during repair loops; only failing tasks receive compact traceback feedback for targeted repair (capped by `maxRepairAttempts`).

### 2.5 Six-Gate Validation Matrix + Mutation Testing (`src/validation.js`, `src/oracle.js`)
Every task must pass six automated checks prior to Harbor packaging:
1. **`baseline_integrity`:** Existing repository tests pass on the clean starting commit.
2. **`discrimination_baseline_fail`:** New feature tests **fail** when the reference implementation is absent (proving Harbor `nop` = `0.0`).
3. **`reference_solution_pass`:** New feature tests **pass** when the reference patch is applied (proving Harbor `oracle` = `1.0`).
4. **`regression_pass`:** Existing repository regression suite passes alongside the reference solution.
5. **`mutation_sensitivity`:** FORGE injects a semantic code mutant (flipping boolean returns, equality operators, or raising intentional runtime faults) into the reference solution and verifies the feature test suite **fails**—proving tests assert genuine behavioral logic rather than superficial imports.
6. **`harbor_oracle_docker`:** Executes inside a non-root, `--network none`, CPU/memory-bounded Docker container, then immediately prunes temporary per-run Docker images (`src/oracle.js`, `src/docker-cleanup.js`) to prevent host disk bloat.

---

## 3. Core Assumptions & Track 1 Scope Enforcement

1. **Starter Repository Allowlist (`src/track1.js`):** Track 1 mode strictly enforces the three permitted public GitHub repositories (`pallets/click`, `colinhacks/zod`, `open-source-parsers/jsoncpp`) and validates that `base_commit` is a full 40-character hexadecimal Git SHA (`^[0-9a-f]{40}$`).
2. **Feature-Only Scope:** Agent prompts and selection filters explicitly forbid bug-fix tasks, documentation/README-only edits, configuration tweaks, security exploits/vulnerabilities, and tests requiring external network access or credentials.
3. **Regression-Safe Additive Architecture:** Generated tasks design self-contained feature modules/extensions inside the repository's source tree (`src/click/...`, `packages/zod/...`, `include/json/...`) that integrate cleanly with core library primitives (e.g., `click.ParamType`, `click.Group`, `click.Command`, `CliRunner`, `Json::Value`) while keeping existing upstream files regression-safe.
4. **Standalone `instruction.md` Solvability (`src/artifacts.js`):** Because `instruction.md` is the **only** file visible to an evaluated AI coding system in Harbor, FORGE merges declared symbols with AST-extracted public class/function signatures (without leaking implementation bodies) so the target module path, symbol names, parameter signatures, requirements, and acceptance criteria are 100% unambiguous.

---

## 4. Task Variation Strategy (5 Substantively Distinct Tasks)

To ensure 5 tasks generated from a single repository differ in **behavior, rules, and subsystem interactions** (never simple rewording or renaming):
1. **Upstream Deduplication:** `alreadyImplementedSymbols` from `src/repo-profiler.js` is injected into Discovery and Specification prompts to block upstream duplicates.
2. **Multi-Subsystem Candidate Pool:** The Task Planner generates a broader candidate pool (up to 15 proposals) spanning distinct architectural families (e.g., custom parameter types/validation, command group routing/aliases, help/output formatting, environment/config binding, execution lifecycle/callbacks) and mixed difficulty tiers (`easy`, `medium`, `hard`).
3. **Deterministic Family Diversification:** Both the Web Console and CLI selector (`selectDistinctProposals` in `scripts/run-factory.js` + `assertDistinctTrack1Proposals` in `src/track1.js`) prioritize distinct `family` categories and enforce normalized text uniqueness across all 5 selected tasks.
4. **Behavioral Proof via Mutation Gate:** Each task owns an independent test file verified against semantic mutants, confirming distinct executable assertions.

---

## 5. Declared Models, Frameworks & Tools

In accordance with the Hackathon rules requiring full declaration of models and tools:

| Category | Tool / Model | Role in Pipeline |
| :--- | :--- | :--- |
| **Primary Pipeline LLM** | **Google Gemini (`gemini-3.5-flash`)** | Powers Repository Analyst, Task Planner, Specification Writer, Solution Coder, Test Designer, and Quality Critic via `generativelanguage.googleapis.com` (`GEMINI_LLM_KEY` in env). |
| **Optional Local LLM** | **Ollama (`qwen2.5-coder:7b`)** | Supported offline local alternative via `OLLAMA_ENDPOINT` (`src/agents.js`). |
| **Evaluation Framework** | **Harbor CLI (`harbor==0.25.*`)** | Official containerized task grading (`harbor run -a nop` and `harbor run -a oracle`). |
| **Container Runtime** | **Docker Engine / BuildKit** | Isolated `--network none` Oracle verification and Harbor trial execution. |
| **Control Plane & Storage** | **Node.js 22 + PostgreSQL 15** | State-machine orchestrator (`src/`), HTTP/SSE server (`server.js`), and relational contract store (`db/`). |
| **Target Repo Toolchains** | **`pytest`, `pnpm`/`vitest`/`zshy`, `cmake`/`ctest`/`g++`** | Native build and test runners for `pallets/click`, `colinhacks/zod`, and `open-source-parsers/jsoncpp`. |
| **Development Assistance** | **Antigravity / Gemini & Claude Coding Agents** | Used during engineering of the FORGE orchestrator, profiler, syntax gate, and Harbor 0.25.x adapter. |

---

## 6. Reused Components vs. Custom Engineering

- **Reused Open-Source Dependencies:** `pg` (PostgreSQL client), `dotenv` (environment variable loader), official Docker base images (`python:3.12-slim`, `node:22-alpine`, `gcc:13-bookworm`), and `harbor==0.25.*` for benchmark execution.
- **Custom-Built FORGE Components:**
  - 7-station state-machine orchestrator & recovery engine (`src/orchestrator.js`)
  - Multi-ecosystem static repository profiler (`src/repo-profiler.js`, `src/repository-intake.js`)
  - Python/JS AST pre-validation & deterministic policy healer (`src/syntax-gate.js`)
  - 6-gate isolated `git archive` + mutation + Docker Oracle lab (`src/validation.js`, `src/oracle.js`)
  - Harbor 0.25.x 5-component package compiler with JUnit fractional reward verifier (`src/artifacts.js`)
  - LLM token/trace telemetry auditor (`src/llm-tracker.js`, `scripts/llm-usage.js`)
  - Zero-dependency interactive Web Console (`public/index.html`, `public/app.js`, `public/styles.css`) and headless CLI (`scripts/run-factory.js`).
