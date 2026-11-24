# Database-driven states, policies and rules

No state, policy, rule, prompt or validation profile may be embedded as an application constant.

## Required tables

```text
state_definitions
state_transitions
policy_definitions
policy_versions
validation_profiles
validation_checks
agent_definitions
agent_prompt_versions
task_templates
repositories
repository_snapshots
factory_runs
jobs
agent_runs
task_candidates
task_specifications
reference_solutions
test_suites
validation_runs
validation_check_runs
artifacts
task_packages
failure_policies
```

## State flow

```mermaid
stateDiagram-v2
  [*] --> PROPOSED
  PROPOSED --> SPECIFIED
  SPECIFIED --> CODING
  CODING --> TESTING
  TESTING --> VALIDATING
  VALIDATING --> PACKAGING
  PACKAGING --> ACCEPTED
  CODING --> REPAIR_PENDING
  TESTING --> REPAIR_PENDING
  VALIDATING --> REPAIR_PENDING
  REPAIR_PENDING --> CODING
  REPAIR_PENDING --> REJECTED
  VALIDATING --> QUARANTINED
  PROPOSED --> CANCELLED
```

The visual state names above are seeded database data. The state engine loads them and evaluates `state_transitions` and `guard_expression` records.

## Policy ownership

Database policies define:

- Candidate budget
- Difficulty distribution
- Retry and repair limits
- Timeout and resource limits
- Required validation checks
- Duplicate-task similarity threshold
- Package requirements
- Failure-to-state mapping
- Prompt version selection

Application code owns only generic evaluation, schema validation, adapters and safe execution primitives.
