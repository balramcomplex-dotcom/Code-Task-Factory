# API and agent contracts

## API

```text
POST /api/v1/factory-runs
GET  /api/v1/factory-runs/{id}
GET  /api/v1/factory-runs/{id}/events       (SSE)
POST /api/v1/factory-runs/{id}/cancel
GET  /api/v1/repositories/{id}/profile
GET  /api/v1/factory-runs/{id}/tasks
GET  /api/v1/tasks/{id}
GET  /api/v1/tasks/{id}/validation
POST /api/v1/tasks/{id}/retry
GET  /api/v1/tasks/{id}/artifacts
POST /api/v1/factory-runs/{id}/export
```

## Agent contracts

| Agent | Input | Output |
|---|---|---|
| Repository Analyst | Commit, tree, dependencies, tests | RepositoryProfile, ArchitectureMap |
| Task Planner | RepositoryProfile, policies, candidates | TaskProposal[] |
| Specification Writer | Proposal, code context | TaskSpecification |
| Solution Coder | Frozen specification, isolated worktree | solution.patch |
| Test Designer | Specification, baseline, no reference patch | TestSuite |
| Quality Critic | Requirements, evidence, coverage | QualityAssessment |

Every call produces an `AgentRun` record containing agent ID, prompt version, model ID, input artifacts, output artifacts, execution mode, status, duration and trace ID.

## Gemini provider

When `GEMINI_LLM_KEY` is present, the agent runtime calls Gemini `generateContent` with the database-selected system prompt and structured JSON response configuration. `GEMINI_MODEL` selects the model and defaults to `gemini-2.5-flash`.

When the key is absent, the runtime uses `local-contract` mode and records that mode explicitly. Local-contract output is not represented as an LLM result.
