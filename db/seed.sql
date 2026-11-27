INSERT INTO state_definitions(state_id, entity_type, name, terminal, retryable, display_order) VALUES
('task-proposed','task','PROPOSED',FALSE,TRUE,10),
('task-specified','task','SPECIFIED',FALSE,TRUE,20),
('task-coding','task','CODING',FALSE,TRUE,30),
('task-testing','task','TESTING',FALSE,TRUE,40),
('task-validating','task','VALIDATING',FALSE,TRUE,50),
('task-packaging','task','PACKAGING',FALSE,TRUE,60),
('task-accepted','task','ACCEPTED',TRUE,FALSE,70),
('task-repair-pending','task','REPAIR_PENDING',FALSE,TRUE,80),
('task-rejected','task','REJECTED',TRUE,FALSE,90),
('task-quarantined','task','QUARANTINED',TRUE,FALSE,100),
('task-cancelled','task','CANCELLED',TRUE,FALSE,110)
ON CONFLICT DO NOTHING;

ALTER TABLE state_definitions ADD COLUMN IF NOT EXISTS execution_stage BOOLEAN NOT NULL DEFAULT FALSE;
UPDATE state_definitions SET execution_stage = name IN ('SPECIFIED','CODING','TESTING','VALIDATING','PACKAGING');

INSERT INTO policy_definitions(policy_id, name, version, config_json) VALUES
('factory-strict-v1','factory-strict',1,'{"targetAccepted":5,"candidateBudget":15,"maxRepairAttempts":5,"difficulty":{"easy":2,"medium":2,"hard":1}}'),
('failure-default-v1','failure-default',1,'{"repositoryInaccessible":"FAIL_RUN","baselineFailure":"BLOCK","duplicateCandidate":"REGENERATE","timeout":"QUARANTINE","packageFailure":"REJECT"}')
ON CONFLICT DO NOTHING;

INSERT INTO validation_profiles(profile_id, name, checks_json, timeout_seconds, mutation_required, oracle_required) VALUES
('strict-v1','strict','["baseline_integrity","feature_discrimination","reference_solvability","regression_safety","mutation_sensitivity","harbor_oracle"]',120,TRUE,TRUE)
ON CONFLICT DO NOTHING;

INSERT INTO validation_check_definitions(check_id, profile_id, check_name, command_json, expected_exit_code, required, display_order) VALUES
('strict-baseline-integrity','strict-v1','baseline_integrity','{"file":"node","args":["--test","{{repositoryPath}}/baseline.test.js"]}',0,TRUE,10),
('strict-feature-discrimination','strict-v1','feature_discrimination','{"file":"node","args":["src/task-validation.js","--check","baseline","--task","{{taskId}}","--repo","{{repositoryPath}}"]}',0,TRUE,20),
('strict-reference-solvability','strict-v1','reference_solvability','{"file":"node","args":["src/task-validation.js","--check","reference","--task","{{taskId}}","--repo","{{repositoryPath}}"]}',0,TRUE,30),
('strict-regression-safety','strict-v1','regression_safety','{"file":"node","args":["src/task-validation.js","--check","regression","--task","{{taskId}}","--repo","{{repositoryPath}}"]}',0,TRUE,40),
('strict-mutation-sensitivity','strict-v1','mutation_sensitivity','{"file":"node","args":["src/task-validation.js","--check","mutation","--task","{{taskId}}","--repo","{{repositoryPath}}"]}',0,TRUE,50)
ON CONFLICT (check_id) DO UPDATE SET command_json = EXCLUDED.command_json, expected_exit_code = EXCLUDED.expected_exit_code, display_order = EXCLUDED.display_order;

INSERT INTO agent_definitions(agent_id, name, stage) VALUES
('repo-analyst','Repository Analyst','ANALYZING'),
('task-planner','Task Planner','PLANNING'),
('spec-writer','Specification Writer','SPECIFYING'),
('solution-coder','Solution Coder','CODING'),
('test-designer','Test Designer','TESTING'),
('quality-critic','Quality Critic','VALIDATING')
ON CONFLICT DO NOTHING;

INSERT INTO agent_prompt_versions(prompt_id, agent_id, version, system_prompt) VALUES
('repo-analyst-v1','repo-analyst',1,'Analyze only the supplied repository snapshot. Return a structured RepositoryProfile and ArchitectureMap.'),
('task-planner-v1','task-planner',1,'Propose distinct, feasible task candidates from the repository profile and active diversity policy.'),
('spec-writer-v1','spec-writer',1,'Write unambiguous requirements and executable acceptance criteria for one candidate.'),
('solution-coder-v1','solution-coder',1,'Implement only the frozen task specification inside the isolated checkout and return a patch.'),
('test-designer-v1','test-designer',1,'Create independent feature and regression tests without seeing the reference implementation.'),
('quality-critic-v1','quality-critic',1,'Assess acceptance-criteria coverage and evidence completeness; recommend repair or acceptance.')
ON CONFLICT DO NOTHING;

INSERT INTO task_templates(template_id, task_family, difficulty, title, requirements_json, acceptance_criteria_json) VALUES
('template-voucher','business_rules','easy','Voucher eligibility rules','["Reject expired vouchers","Preserve valid minimum-order rules"]','["Valid voucher is accepted","Expired voucher is rejected","Minimum order is enforced"]'),
('template-cancellation','state_management','medium','Order cancellation','["Cancel pending orders","Reject shipped orders","Restore inventory once"]','["Pending order transitions","Shipped order is unchanged","Cancellation is idempotent"]'),
('template-audit','data_integrity','medium','Inventory audit history','["Record quantity changes","Record actor and reason","Keep history append-only"]','["Audit entry is created","Quantity delta is exact","History is append-only"]'),
('template-webhook','integration','hard','Payment webhook idempotency','["Process each payment event once","Ignore duplicate delivery","Apply distinct events"]','["First event is applied","Duplicate event is ignored","Different event is applied"]'),
('template-search','querying','easy','Product search filtering','["Filter by query","Filter by category","Exclude unavailable products without mutation"]','["Query matches names","Category narrows results","Unavailable products are excluded"]')
ON CONFLICT DO NOTHING;

ALTER TABLE task_templates ADD COLUMN IF NOT EXISTS reference_solution_path TEXT;
ALTER TABLE task_templates ADD COLUMN IF NOT EXISTS test_suite_path TEXT;
ALTER TABLE task_templates ADD COLUMN IF NOT EXISTS baseline_solution_path TEXT;
ALTER TABLE task_templates ADD COLUMN IF NOT EXISTS mutant_solution_path TEXT;
UPDATE task_templates SET reference_solution_path = CASE template_id
  WHEN 'template-voucher' THEN 'fixture-repo/task-solutions/voucher.js'
  WHEN 'template-cancellation' THEN 'fixture-repo/task-solutions/cancellation.js'
  WHEN 'template-audit' THEN 'fixture-repo/task-solutions/audit.js'
  WHEN 'template-webhook' THEN 'fixture-repo/task-solutions/webhook.js'
  WHEN 'template-search' THEN 'fixture-repo/task-solutions/search.js'
END, test_suite_path = CASE template_id
  WHEN 'template-voucher' THEN 'fixture-repo/task-validations/voucher.test.js'
  WHEN 'template-cancellation' THEN 'fixture-repo/task-validations/cancellation.test.js'
  WHEN 'template-audit' THEN 'fixture-repo/task-validations/audit.test.js'
  WHEN 'template-webhook' THEN 'fixture-repo/task-validations/webhook.test.js'
  WHEN 'template-search' THEN 'fixture-repo/task-validations/search.test.js'
END,
baseline_solution_path = CASE template_id
  WHEN 'template-voucher' THEN 'fixture-repo/task-baselines/voucher.js'
  WHEN 'template-cancellation' THEN 'fixture-repo/task-baselines/cancellation.js'
  WHEN 'template-audit' THEN 'fixture-repo/task-baselines/audit.js'
  WHEN 'template-webhook' THEN 'fixture-repo/task-baselines/webhook.js'
  WHEN 'template-search' THEN 'fixture-repo/task-baselines/search.js'
END,
mutant_solution_path = CASE template_id
  WHEN 'template-voucher' THEN 'fixture-repo/task-mutants/voucher.js'
  WHEN 'template-cancellation' THEN 'fixture-repo/task-mutants/cancellation.js'
  WHEN 'template-audit' THEN 'fixture-repo/task-mutants/audit.js'
  WHEN 'template-webhook' THEN 'fixture-repo/task-mutants/webhook.js'
  WHEN 'template-search' THEN 'fixture-repo/task-mutants/search.js'
END;

INSERT INTO state_transitions(transition_id, entity_type, from_state, to_state, policy_id) VALUES
('task-proposed-specified','task','PROPOSED','SPECIFIED','factory-strict-v1'),
('task-specified-coding','task','SPECIFIED','CODING','factory-strict-v1'),
('task-coding-testing','task','CODING','TESTING','factory-strict-v1'),
('task-testing-validating','task','TESTING','VALIDATING','factory-strict-v1'),
('task-validating-packaging','task','VALIDATING','PACKAGING','factory-strict-v1'),
('task-packaging-accepted','task','PACKAGING','ACCEPTED','factory-strict-v1'),
('task-validating-repair','task','VALIDATING','REPAIR_PENDING','failure-default-v1'),
('task-repair-coding','task','REPAIR_PENDING','CODING','failure-default-v1'),
('task-validating-rejected','task','VALIDATING','REJECTED','failure-default-v1'),
('task-validating-quarantined','task','VALIDATING','QUARANTINED','failure-default-v1'),
('task-packaging-quarantined','task','PACKAGING','QUARANTINED','failure-default-v1')
ON CONFLICT DO NOTHING;

UPDATE state_transitions transition_row
SET from_state = from_definition.state_id
FROM state_definitions from_definition
WHERE transition_row.entity_type = 'task'
  AND transition_row.from_state = from_definition.name
  AND from_definition.entity_type = 'task';

UPDATE state_transitions transition_row
SET to_state = to_definition.state_id
FROM state_definitions to_definition
WHERE transition_row.entity_type = 'task'
  AND transition_row.to_state = to_definition.name
  AND to_definition.entity_type = 'task';
