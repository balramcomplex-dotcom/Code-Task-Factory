# Track 1 Validation & Mutation Evidence — `pallets/click`

- **Factory Run ID:** `run-mx7fgxk8`
- **Starter Repository:** `https://github.com/pallets/click.git`
- **Pinned Base Commit (40-char SHA):** `08b803cf32ceb2ae6a772c62d5da42757a897d44`
- **Baseline Suite:** `pytest` — Clean commit passes upstream test suite (`baseline_integrity = PASS`)
- **Harbor Framework Version:** `harbor 0.25.0`
- **Primary Pipeline Model:** Google Gemini (`gemini-3.5-flash-lite` + `gemini-3-flash-preview` on targeted repair)

---

## 1. Five Substantively Distinct Tasks Generated

| Task ID | Family / Subsystem | Difficulty | Feature Title | New Module | Feature Test |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **`TASK-001`** | `ParamType` | medium | Fuzzy Choice Parameter Type (`FuzzyChoice`) | `src/click/forge_fuzzy_choice.py` | `tests/test_forge_fuzzy_choice.py` |
| **`TASK-002`** | `Command` | medium | Automatic JSON Output Decorator (`json_output`) | `src/click/forge_json_output.py` | `tests/test_forge_json_output.py` |
| **`TASK-003`** | `Group` | hard | Interactive Menu Group (`InteractiveMenuGroup`, `select_subcommand`) | `src/click/forge_menu_group.py` | `tests/test_forge_menu_group.py` |
| **`TASK-004`** | `Parameter` | medium | Environment File Option Decorator (`env_file_option`) | `src/click/forge_env_file.py` | `tests/test_forge_env_file.py` |
| **`TASK-005`** | `Termui` | medium | Enhanced Progress Bar with Speed and ETA Formatting (`ForgeProgressBar`, `forge_progressbar`) | `src/click/forge_progressbar_eta.py` | `tests/test_forge_progressbar_eta.py` |

---

## 2. 6-Gate Internal Validation & Mutation Testing Matrix (`30/30 PASS`)

Every task was validated inside an isolated workspace extracted directly from `git archive 08b803cf32ceb2ae6a772c62d5da42757a897d44`:

| Task ID | Baseline Integrity | Discrimination (No Patch → Fail) | Reference Pass (Patch → Pass) | Regression Safety | **Mutation Sensitivity** | Docker Oracle (`--network none`) | Status |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `TASK-001` | PASS | PASS | PASS | PASS | **PASS** | PASS | **ACCEPTED** |
| `TASK-002` | PASS | PASS | PASS | PASS | **PASS** | PASS | **ACCEPTED** |
| `TASK-003` | PASS | PASS | PASS | PASS | **PASS** | PASS | **ACCEPTED** |
| `TASK-004` | PASS | PASS | PASS | PASS | **PASS** | PASS | **ACCEPTED** |
| `TASK-005` | PASS | PASS | PASS | PASS | **PASS** | PASS | **ACCEPTED** |

Full raw stdout/stderr logs and exit codes for all 30 gates are archived in [validation-evidence.json](validation-evidence.json).

---

## 3. Failure Cases Encountered & Pipeline Improvements

1. **`TASK-001` (`FuzzyChoice` case sensitivity):** Initial generation failed `test_fuzzy_choice_case_sensitive` (`DID NOT RAISE BadParameter`). Automatically resolved by FORGE's bounded self-healing repair loop without human intervention.
2. **`TASK-005` (`ImportError: cannot import name 'ProgressBar' from 'click.termui'`):** Initial implementation imported `ProgressBar` from `click.termui` instead of `click._termui_impl`. Fixed in the pipeline by routing `src/`-originating `ImportError` collection failures directly to **Solution Coder** (instead of Test Designer) and handling top-level JSON array responses in `collectFiles()` (`src/agents.js`). `TASK-005` then passed all 5 task gates on the next automated repair pass.
3. **Repair Prompt Token Bloat & Thinking Budget:** Repair prompts initially sent 25 KB of raw repository context (`~10.5k` tokens) and hit `MAX_TOKENS` under Gemini 3.x thinking defaults. Fixed generically in `src/agents.js` via `compactApiContext()` (≤ 4,500 chars) and `thinkingConfig: { thinkingLevel: 'LOW' }`, cutting repair prompt tokens by ~80% and latency by ~10×.
4. **Documented Manual Fix (`TASK-003` — `InteractiveMenuGroup`):**
   - **Observed failure:** `select_subcommand` sorted `["foo", "bar"]` alphabetically (`1. bar`, `2. foo`) while `test_select_subcommand_index` expected input-order numbering (`1. foo`, `2. bar`), and `click.Group` defaulted `invoke_without_command=False, no_args_is_help=True`, causing `runner.invoke(cli, [])` to exit `2` before invoking the interactive menu.
   - **Applied 3-line fix in `src/click/forge_menu_group.py`:** Preserved passed command order (`cmd_list = list(commands)`), set `invoke_without_command=True` and `no_args_is_help=False` in `InteractiveMenuGroup.__init__`, and preserved registration order via `list(self.commands.keys())`.
   - Re-ran the full 6-gate validation suite and official Harbor `nop` + `oracle` grading after the fix.

---

## 4. Official Harbor `0.25.0` Grading Results

Executed via:
```bash
bash scripts/verify-harbor-package.sh samples/track1-pallets-click
```
See the full verbatim Harbor CLI transcript in [harbor-verification-log.txt](harbor-verification-log.txt).
