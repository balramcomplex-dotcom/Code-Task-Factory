CREATE TABLE IF NOT EXISTS state_definitions (
  state_id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL,
  name TEXT NOT NULL,
  terminal BOOLEAN NOT NULL DEFAULT FALSE,
  retryable BOOLEAN NOT NULL DEFAULT FALSE,
  execution_stage BOOLEAN NOT NULL DEFAULT FALSE,
  display_order INTEGER NOT NULL DEFAULT 0,
  UNIQUE(entity_type, name)
);

CREATE TABLE IF NOT EXISTS policy_definitions (
  policy_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version INTEGER NOT NULL,
  config_json JSONB NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE(name, version)
);

CREATE TABLE IF NOT EXISTS state_transitions (
  transition_id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL,
  from_state TEXT NOT NULL,
  to_state TEXT NOT NULL,
  policy_id TEXT REFERENCES policy_definitions(policy_id),
  required_artifacts JSONB NOT NULL DEFAULT '[]',
  UNIQUE(entity_type, from_state, to_state)
);

CREATE TABLE IF NOT EXISTS validation_profiles (
  profile_id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  checks_json JSONB NOT NULL,
  timeout_seconds INTEGER NOT NULL,
  mutation_required BOOLEAN NOT NULL,
  oracle_required BOOLEAN NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS validation_check_definitions (
  check_id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES validation_profiles(profile_id),
  check_name TEXT NOT NULL,
  command_json JSONB NOT NULL,
  expected_exit_code INTEGER NOT NULL DEFAULT 0,
  required BOOLEAN NOT NULL DEFAULT TRUE,
  display_order INTEGER NOT NULL DEFAULT 0,
  UNIQUE(profile_id, check_name)
);

CREATE TABLE IF NOT EXISTS agent_definitions (
  agent_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  stage TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS agent_prompt_versions (
  prompt_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agent_definitions(agent_id),
  version INTEGER NOT NULL,
  system_prompt TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE(agent_id, version)
);

CREATE TABLE IF NOT EXISTS task_templates (
  template_id TEXT PRIMARY KEY,
  task_family TEXT NOT NULL,
  difficulty TEXT NOT NULL,
  title TEXT NOT NULL,
  requirements_json JSONB NOT NULL,
  acceptance_criteria_json JSONB NOT NULL,
  reference_solution_path TEXT,
  test_suite_path TEXT,
  baseline_solution_path TEXT,
  mutant_solution_path TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS repositories (
  repository_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source_url TEXT,
  local_path TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS repository_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  repository_id TEXT REFERENCES repositories(repository_id),
  source_url TEXT,
  ref_name TEXT,
  source_commit_sha TEXT NOT NULL,
  local_path TEXT NOT NULL,
  language TEXT,
  dependency_metadata JSONB NOT NULL DEFAULT '{}',
  test_commands JSONB NOT NULL DEFAULT '[]',
  file_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS factory_runs (
  run_id TEXT PRIMARY KEY,
  repository_id TEXT REFERENCES repositories(repository_id),
  state_id TEXT REFERENCES state_definitions(state_id),
  policy_id TEXT REFERENCES policy_definitions(policy_id),
  validation_profile_id TEXT REFERENCES validation_profiles(profile_id),
  config_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS jobs (
  job_id TEXT PRIMARY KEY,
  run_id TEXT REFERENCES factory_runs(run_id),
  job_type TEXT NOT NULL,
  state_id TEXT REFERENCES state_definitions(state_id),
  idempotency_key TEXT NOT NULL UNIQUE,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  lease_expires_at TIMESTAMPTZ,
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deadline_at TIMESTAMPTZ,
  result_artifact_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS task_candidates (
  task_id TEXT PRIMARY KEY,
  run_id TEXT REFERENCES factory_runs(run_id),
  state_id TEXT REFERENCES state_definitions(state_id),
  task_family TEXT NOT NULL,
  difficulty TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  specification_json JSONB,
  failure_reason TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS discovery_proposals (
  proposal_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES factory_runs(run_id),
  title TEXT NOT NULL,
  task_family TEXT NOT NULL,
  difficulty TEXT NOT NULL,
  summary TEXT NOT NULL,
  requirements_json JSONB NOT NULL DEFAULT '[]',
  acceptance_criteria_json JSONB NOT NULL DEFAULT '[]',
  rationale TEXT,
  source_files JSONB NOT NULL DEFAULT '[]',
  state TEXT NOT NULL DEFAULT 'PROPOSED',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent_runs (
  agent_run_id TEXT PRIMARY KEY,
  run_id TEXT REFERENCES factory_runs(run_id),
  task_id TEXT REFERENCES task_candidates(task_id),
  agent_id TEXT REFERENCES agent_definitions(agent_id),
  prompt_id TEXT REFERENCES agent_prompt_versions(prompt_id),
  model_id TEXT,
  execution_mode TEXT NOT NULL,
  input_artifact_id TEXT,
  output_artifact_id TEXT,
  status TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  duration_ms INTEGER,
  failure_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS validation_runs (
  validation_run_id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES task_candidates(task_id),
  profile_id TEXT REFERENCES validation_profiles(profile_id),
  status TEXT NOT NULL,
  environment_digest TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS validation_check_runs (
  check_run_id TEXT PRIMARY KEY,
  validation_run_id TEXT REFERENCES validation_runs(validation_run_id),
  check_name TEXT NOT NULL,
  command TEXT,
  exit_code INTEGER,
  status TEXT NOT NULL,
  stdout_artifact_id TEXT,
  stderr_artifact_id TEXT,
  duration_ms INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS artifacts (
  artifact_id TEXT PRIMARY KEY,
  run_id TEXT REFERENCES factory_runs(run_id),
  task_id TEXT REFERENCES task_candidates(task_id),
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  checksum TEXT NOT NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS task_packages (
  package_id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES task_candidates(task_id),
  manifest_artifact_id TEXT REFERENCES artifacts(artifact_id),
  package_artifact_id TEXT REFERENCES artifacts(artifact_id),
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
