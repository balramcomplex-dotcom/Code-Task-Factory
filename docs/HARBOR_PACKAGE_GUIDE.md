# FORGE — Harbor 0.25.x Task Package Guide

Every task bundle exported by FORGE strictly conforms to the **Harbor 0.25.x (`harbor==0.25.*`)** 5-component specification for Track 1 evaluation.

## Per-Task 5-Component Directory Structure

```text
<package-dir>/
├── manifest.json                  # Top-level FORGE run manifest & SHA-256 checksums
├── validation-evidence.json       # Complete 6-gate + mutation + Docker Oracle evidence logs
├── metadata/                      # Per-task checksums stored outside Harbor task roots
│   └── TASK-001.manifest.json
└── tasks/
    ├── TASK-001/                  # Strictly the 5 Harbor 0.25.x components:
    │   ├── instruction.md         # Complete requirement & public API spec (only file visible to evaluated AI)
    │   ├── task.toml              # schema_version = "1.4", repository URL, 40-char base_commit, timeouts
    │   ├── environment/
    │   │   └── Dockerfile         # Reproducible container building repo at exact 40-char base_commit
    │   ├── solution/
    │   │   ├── solution.patch     # Unified Git patch implementing the reference solution
    │   │   └── solve.sh           # Harbor OracleAgent entry point applying solution.patch
    │   └── tests/
    │       ├── test.sh            # Harbor Verifier running regression + feature tests -> /logs/verifier/reward.txt
    │       ├── fail_to_pass.json  # SWE-bench-style list of new feature test files
    │       ├── pass_to_pass.json  # SWE-bench-style list of existing regression test files
    │       └── test_forge_*.py    # Hidden feature test suite
    ├── TASK-002/
    ├── TASK-003/
    ├── TASK-004/
    └── TASK-005/
```

## Official Harbor 0.25.x Verification Commands

```bash
# Install Harbor 0.25.x
pip install "harbor==0.25.*"

# 1. Baseline (nop) Check — leaves repository untouched -> Expected reward: 0.0
harbor run -p <task_dir> -a nop -k 1 -o /tmp/harbor-out --no-delete -y

# 2. Oracle (oracle) Check — applies solution/solve.sh -> Expected reward: 1.0
harbor run -p <task_dir> -a oracle -k 1 -o /tmp/harbor-out --no-delete -y
```

## Reward Semantics (`tests/test.sh` -> `/logs/verifier/reward.txt`)

- **`0.0`:** Written if **any** existing regression test fails, or if feature tests fail to collect/import (e.g. under `-a nop`).
- **`1.0`:** Written when **all** existing regression tests pass AND **all** new feature tests pass (e.g. under `-a oracle`).
- **`(0.0, 1.0)`:** Fractional share `(passed_feature_tests / total_feature_tests)` when all regression tests pass and a subset of feature tests pass.
