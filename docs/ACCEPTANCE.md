# Acceptance and final demo

## Fresh-run acceptance

- [x] A real URL or local fixture is accepted.
- [x] Exact Git commit SHA is recorded.
- [x] Baseline build/tests run and the Harbor Oracle runs in an isolated, bounded container.
- [x] Repository analysis and agent input/output artifacts are persisted.
- [x] Six structured agents run; the provider mode is explicitly recorded (`local-contract` when `GEMINI_LLM_KEY` is absent, Gemini when configured).
- [x] The DB policy generates 15 candidate records, retaining rejected candidates as evidence.
- [x] Exactly five accepted tasks are produced with 2 easy, 2 medium and 1 hard.
- [x] Requirements and acceptance criteria are persisted from `task_templates`.
- [x] A real add-file unified reference patch exists for each accepted task.
- [x] Independent executable Node test suites exist for each accepted task.
- [x] Baseline, discrimination, reference, regression, mutation and Oracle checks pass and are persisted.
- [x] Failure evidence and rejected candidates remain queryable in PostgreSQL.
- [x] Harbor package manifests, per-task manifests, copied task files and checksums exist.
- [x] Export creates real package directories.
- [x] A fresh run is reproducible from the documented commands below.

## Demo sequence

1. Open Factory Overview.
2. Enter repository URL/ref and DB-backed run policy.
3. Start the run.
4. Open Pipeline Monitor and show agent executions.
5. Open Task Explorer and inspect all five task specifications.
6. Open Validation Laboratory.
7. Show feature tests failing against the baseline.
8. Show reference implementation passing.
9. Show regression, mutation and Oracle evidence.
10. Export the five Harbor packages.
11. Verify package checksums and rerun from the README commands.

## Submission evidence

The final submission must include the fresh run ID, commit SHA, environment digest, model/provider mode, accepted task count, validation report, package manifest, checksums, screenshots and reproducibility commands.

## Verified fresh-run evidence

- Run: `run-mwt0ynxh`
- Fixture commit: `ee888218ef755745209c35e0e3ddfad8ea83e7c7`
- Provider: `local-contract` (no `.env`/`GEMINI_LLM_KEY` was present during verification; no external Gemini call was made)
- Result: 15 candidates, 5 accepted, 10 rejected candidates retained, 30/30 validation checks passing, Harbor Oracle `PASS`
- Packages: `data/packages/run-mwt0ynxh/`, with five `tasks/<task-id>/` package directories

## Reproducibility commands

```sh
docker compose up -d postgres
DATABASE_URL=postgres://forge:forge_local_only@localhost:5432/forge_factory npm run db:migrate
npm test
DATABASE_URL=postgres://forge:forge_local_only@localhost:5432/forge_factory npm start
```

To enable real Gemini agent calls, copy `.env.example` to `.env`, set `GEMINI_LLM_KEY` (and optionally `GEMINI_MODEL`), then start a new run. The run record will identify `gemini-generate-content`; secrets are never written to artifacts or logs.
