# FORGE — Harbor Task Package Guide

In an AI coding evaluation benchmark (such as **Harbor** / SWE-bench), each exported package is a self-contained, tamper-evident exam kit used to evaluate AI coding systems without shortcuts.

## Package Contents & Jury Verification Matrix

| File in Harbor Package | What the Jury / Evaluator Does With It | Evaluation Criterion Proved |
| :--- | :--- | :--- |
| **`manifest.json`** *(top-level & per-task)* | Reads `sourceCommit` (pinned Git SHA) to check out the exact starting repository version, and verifies **SHA-256 checksums** so artifacts cannot be tampered with after validation. | **Implementation & Repeatability (25%)** |
| **`task.json`** | Feeds **only** this specification (requirements + acceptance criteria) as the prompt to an AI coding agent under test — hiding the reference solution and hidden tests. | **Variation (20%) & Clarity (15%)** |
| **`tests.js`** | Executes this hidden, independent test suite against the AI agent's code to grade whether the AI actually solved the feature without shortcuts. | **Validity (25%)** |
| **`reference.patch` & `reference-solution.js`** | Proves the task is **genuinely solvable** (applying the gold patch passes all feature + regression tests). | **Validity (25%)** |
| **`validation-evidence.json`** | Audits the 30/30 deterministic proofs: tests **fail** on unmodified baseline (discrimination), **pass** on reference (solvability), keep existing tests green (regression safety), **fail** on broken mutants (mutation sensitivity), and **pass** inside `--network none` Docker Harbor Oracle. | **Validity (25%) & Engineering Judgement (15%)** |

## Exported Package Layout

```text
data/packages/<run-id>/
├── manifest.json                  # Top-level Harbor manifest, pinned sourceCommit & task checksums
├── validation-evidence.json       # Complete 6-gate deterministic + Docker Harbor Oracle proofs
└── tasks/
    ├── template-voucher/          # Easy  · business_rules
    ├── template-cancellation/     # Medium · state_management
    ├── template-audit/            # Medium · data_integrity
    ├── template-webhook/          # Hard  · integration
    └── template-search/           # Easy  · querying
        ├── manifest.json          # Per-task Harbor v1 manifest + SHA-256 checksums
        ├── task.json              # Frozen specification & acceptance criteria
        ├── reference.patch        # Real unified git patch
        ├── reference-solution.js  # Gold reference implementation
        └── tests.js               # Independent executable test suite
```

## 20-Second Jury Pitch

> *"Every exported Harbor bundle is a self-contained, tamper-evident AI evaluation unit: an evaluator checks out our pinned `sourceCommit`, gives only `task.json` to any AI coding model, grades its output with our hidden `tests.js`, and audits `validation-evidence.json` + SHA-256 checksums to verify the task is solvable, regression-safe, and impossible to shortcut."*
