# FORGE — LLM Token Consumption & Resource Budget

FORGE is engineered for responsible, bounded AI credit usage (`src/agents.js`): per-task source context is capped (`≤ 3 files × 2,500 chars`), structured JSON output is enforced, and all validation, mutation, Docker Oracle, and packaging stages execute **100% deterministically with zero LLM tokens**.

## Estimated Token Usage per Full Run (`gemini-2.5-flash`)

| Run Size | Gemini API Calls | Est. Input Tokens | Est. Output Tokens | Total Tokens | Est. Cost (`gemini-2.5-flash`) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **1 approved task** | **6 calls** *(2 discovery + 1 spec + 2 build + 1 critic)* | ~8K–10K | ~3.5K–5K | **~12K–15K** | **< \$0.01** *(~\$0.005)* |
| **5 approved tasks** | **18 calls** *(2 discovery + 5 spec + 10 build + 1 critic)* | ~30K–38K | ~12K–18K | **~45K–55K** | **~\$0.02–\$0.05** |

## Per-Station Token Consumption Breakdown

| Station | Agents Invoked | API Calls (`N` tasks) | Est. Input Tokens | Est. Output Tokens | Notes |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **01 · INTAKE** | None (Git + Baseline worker) | `0` | `0` | `0` | Pure deterministic commit pinning & baseline test run |
| **02 · DISCOVERY** | Repository Analyst + Task Planner | `2` | ~1.5K–2.5K | ~0.8K–1.2K | Inspects repo profile & proposes distinct candidates |
| **03 · SPECIFY** | Specification Writer (`× N`) | `N` | ~800 / task | ~400 / task | Freezes requirements & acceptance criteria per task |
| **04 · BUILD** | Solution Coder (`× N`) + Test Designer (`× N`) + Quality Critic (`× 1`) | `2N + 1` | ~2.5K–3K / call + ~600 critic | ~0.8K–1.5K / call + ~200 critic | Isolated per-task calls; Test Designer runs with reference hidden |
| **05 · VALIDATE** | None (6-Gate Lab + Docker Oracle) | `0` | `0` | `0` | Deterministic baseline, discrimination, reference, regression, mutation & Docker Oracle |
| **06 · PACKAGE** | None (Harbor Package Builder) | `0` | `0` | `0` | Generates `manifest.json`, task bundles & SHA-256 checksums |
| **07 · EXPORT** | None (Submission Scorecard) | `0` | `0` | `0` | Finalizes `ACCEPTED` or `PARTIAL` submission pack |

## Resource & Cost Safeguards

- **Sequential per-task execution:** Avoids burst rate-limit (RPM) spikes and keeps every prompt small and focused.
- **Bounded repair loops:** Policy-enforced `maxRepairAttempts = 5` prevents runaway retry spend while allowing enough task-scoped repair cycles for compile, collection, and validation feedback.
- **Offline / zero-cost modes:** Supports local **Ollama** (`$0` API cost) and **Local Contract** (`$0` deterministic offline verification), with explicit provider provenance recorded on every run.
