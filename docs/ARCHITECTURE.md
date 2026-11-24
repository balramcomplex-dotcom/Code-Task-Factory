# Technical architecture

```mermaid
flowchart LR
  UI[Factory Console]
  API[Control Plane API]
  DB[(PostgreSQL)]
  Q[Durable Jobs]
  O[Deterministic Orchestrator]
  A[Agent Runtime]
  L[LLM Provider]
  W[Execution Workers]
  D[Docker Sandbox]
  H[Harbor Oracle]
  S[(Artifact Storage)]
  UI --> API --> DB
  API --> Q --> O
  O --> A --> L
  O --> W --> D
  W --> H
  O --> S
  S --> API
```

## Components

- Console: overview, pipeline, task explorer, validation laboratory and export.
- Control plane: authentication, run lifecycle, API validation and event delivery.
- PostgreSQL: authoritative state, policy, prompt, job and evidence metadata.
- Orchestrator: generic state transitions and stage scheduling.
- Agent runtime: structured contracts for Repository Analyst, Task Planner, Specification Writer, Solution Coder, Test Designer and Quality Critic.
- LLM provider: OpenAI-compatible adapter plus explicit local/replay provider for offline verification.
- Execution workers: Git, baseline, validation, packaging and Oracle adapters.
- Docker sandbox: non-root, bounded, restricted and credential-free execution.
- Artifact storage: patches, logs, test suites, manifests and packages with checksums.

## Trust boundary

Repository content, generated patches, README instructions and LLM output are untrusted data. Tool permissions, filesystem access, networking and state transitions are enforced outside the model.
