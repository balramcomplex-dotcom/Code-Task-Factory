# FORGE — Coding Task Factory

## Frozen objective

Build a working factory that accepts an existing software repository, pins and profiles it, generates more than five candidates when necessary, creates five distinct assignments with mixed difficulty, produces reference implementations and independent tests, validates them in isolation, and exports reproducible Harbor-compatible task packages.

## Target run

```json
{
  "target_accepted_tasks": 5,
  "difficulty_distribution": { "easy": 2, "medium": 2, "hard": 1 },
  "candidate_budget": 15,
  "max_repair_attempts": 2,
  "validation_profile": "strict",
  "export_format": "harbor"
}
```

The sample Git URL is not assumed to exist. The system must support a real local fixture and a real Git URL when available.

## Non-negotiable rules

1. States, transitions, policies, retry budgets, validation checks, prompts, task templates and difficulty rules are database records.
2. Application code contains generic engines and adapters, not business-state literals or policy decisions.
3. LLM output is never acceptance evidence by itself.
4. Every acceptance decision requires executable evidence and artifact references.
5. Repository and generated code are untrusted and execute inside an isolated sandbox.
6. A run with fewer than five accepted tasks is `PARTIAL`, never success.
7. The UI must distinguish real LLM execution from local/replay execution.

## Scope milestones

1. Database schema, migrations, state machine and policy engine.
2. Repository intake, commit pinning and baseline execution.
3. Agent registry, prompt registry, LLM provider and structured agent runs.
4. Candidate planning, specification, reference patch and independent tests.
5. Strict validation laboratory and failure/repair policies.
6. Docker sandbox, Harbor Oracle and package export.
7. Durable PostgreSQL jobs, leases, retries, SSE and full console integration.
8. Fresh-run demo, reproducibility verification and submission pack.

## Definition of done

Exactly five accepted tasks exist in a fresh run. Each has a pinned commit, unambiguous specification, reference patch, independent executable tests, baseline/discrimination/reference/regression/mutation/Oracle evidence, valid Harbor package, checksums and reproducibility instructions. Rejected candidates and failure evidence remain queryable.
