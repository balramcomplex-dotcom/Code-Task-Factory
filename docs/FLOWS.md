# Factory execution flows

## Master flow

```mermaid
flowchart TD
  A[User submits URL ref and run policy] --> B[Create FactoryRun in DB]
  B --> C[Load active policies from DB]
  C --> D[Git worker clones URL]
  D --> E[Resolve commit and create snapshot]
  E --> F[Inspect files dependencies and tests]
  F --> G[Persist RepositoryProfile]
  G --> H[Run baseline in sandbox]
  H --> I{Baseline passes?}
  I -- No --> J[Block run and store failure evidence]
  I -- Yes --> K[Repository Analyst receives prompt and context]
  K --> L[Persist analysis records]
  L --> M[Task Planner proposes candidates]
  M --> N{Schema valid and distinct?}
  N -- No --> O[Apply duplicate or malformed-output policy]
  O --> M
  N -- Yes --> P[Specification Writer]
  P --> Q[Solution Coder creates reference patch]
  Q --> R[Test Designer creates independent tests]
  R --> S[Quality Critic reviews coverage]
  S --> T[Validation worker executes DB-selected checks]
  T --> U{Mandatory checks pass?}
  U -- No --> V[Repair, reject or quarantine by policy]
  V --> P
  U -- Yes --> W[Build Harbor package]
  W --> X[Run Harbor Oracle]
  X --> Y{Oracle passes?}
  Y -- No --> Z[Quarantine package]
  Y -- Yes --> AA[Accept and persist evidence]
  AA --> AB{Five accepted?}
  AB -- No --> M
  AB -- Yes --> AC[Export reproducible submission]
```

## Repository intake and analysis

```mermaid
flowchart LR
  A[User URL/ref] --> B[DB Repository record]
  B --> C[Git clone command]
  C --> D[Commit SHA]
  D --> E[RepositorySnapshot]
  E --> F[Profile files dependencies tests]
  F --> G[Build prompt context]
  G --> H[LLM Repository Analyst]
  H --> I[RepositoryProfile and ArchitectureMap records]
```

## Task planning and specification

```mermaid
flowchart LR
  A[RepositoryProfile] --> B[Load planner prompt and diversity policy]
  B --> C[LLM Task Planner]
  C --> D[TaskCandidate records]
  D --> E[Load specification prompt]
  E --> F[LLM Specification Writer]
  F --> G[TaskSpecification record]
```

## Reference coding and tests

```mermaid
flowchart LR
  A[Frozen TaskSpecification] --> B[Create isolated worktree]
  B --> C[LLM Solution Coder]
  C --> D[reference.patch]
  A --> E[LLM Test Designer without patch]
  E --> F[Independent TestSuite]
  D --> G[Apply and compile]
  F --> H[Run against baseline]
```

## Validation and packaging

```mermaid
flowchart LR
  A[ValidationProfile from DB] --> B[Baseline]
  B --> C[Discrimination]
  C --> D[Reference solvability]
  D --> E[Regression]
  E --> F[Mutation sensitivity]
  F --> G[Build package]
  G --> H[Harbor Oracle]
  H --> I[Persist checks and checksums]
  I --> J[ACCEPTED or policy-driven recovery]
```

## Task-specific flows

Each task uses the same factory pipeline. Only the task specification, prompts, affected components, test suite and validation data differ.

### Voucher eligibility rules

```mermaid
flowchart LR
  A[Find voucher module] --> B[Plan expiry and minimum-order behavior] --> C[Write specification] --> D[Create patch] --> E[Generate expiry and threshold tests] --> F[Run validation] --> G[Package]
```

### Order cancellation

```mermaid
flowchart LR
  A[Find order state machine] --> B[Plan pending cancellation] --> C[Specify shipped rejection and idempotency] --> D[Create patch] --> E[Generate state and inventory tests] --> F[Validate] --> G[Oracle] --> H[Accept or repair]
```

### Inventory audit history

```mermaid
flowchart LR
  A[Find inventory mutation paths] --> B[Plan audit record] --> C[Specify actor reason delta timestamp] --> D[Create patch] --> E[Generate append-only tests] --> F[Validate] --> G[Package]
```

### Payment webhook idempotency

```mermaid
flowchart LR
  A[Find webhook handler] --> B[Plan event identity handling] --> C[Specify exactly-once effect] --> D[Create patch] --> E[Generate duplicate-event tests] --> F[Mutation and regression] --> G[Oracle] --> H[Accept or quarantine]
```

### Product search filtering

```mermaid
flowchart LR
  A[Find product query] --> B[Plan query/category/availability filter] --> C[Specify non-mutating behavior] --> D[Create patch] --> E[Generate query tests] --> F[Baseline and discrimination] --> G[Reference and regression] --> H[Package]
```
