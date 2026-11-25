const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { query } = require('./db');

const ROOT = path.join(__dirname, '..');
function checksum(contents) { return `sha256:${crypto.createHash('sha256').update(contents).digest('hex')}`; }
function writeAgentArtifact(runId, traceId, kind, value) {
  const contents = JSON.stringify(value, null, 2);
  const file = path.join(ROOT, 'data', 'artifacts', runId, 'agents', `${traceId}-${kind}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return { id: `artifact-${runId}-${traceId}-${kind}`, path: file, checksum: checksum(contents) };
}

async function loadPolicyBundle() {
  const policy = await query("SELECT policy_id, name, version, config_json FROM policy_definitions WHERE name = 'factory-strict' AND active = TRUE ORDER BY version DESC LIMIT 1");
  const validation = await query("SELECT profile_id, name, checks_json, timeout_seconds, mutation_required, oracle_required FROM validation_profiles WHERE active = TRUE ORDER BY name LIMIT 1");
  if (!policy.rows[0] || !validation.rows[0]) throw new Error('Active factory policy or validation profile is missing');
  return { policy: policy.rows[0], validationProfile: validation.rows[0] };
}

async function loadTaskTemplates() {
  const result = await query('SELECT template_id, task_family, difficulty, title, requirements_json, acceptance_criteria_json, reference_solution_path, test_suite_path, baseline_solution_path, mutant_solution_path FROM task_templates WHERE active = TRUE ORDER BY template_id');
  return result.rows.map(row => ({ id: row.template_id, family: row.task_family, difficulty: row.difficulty, title: row.title, summary: row.requirements_json[0], requirements: row.requirements_json, checks: row.acceptance_criteria_json, solutionPath: row.reference_solution_path, testPath: row.test_suite_path, baselinePath: row.baseline_solution_path, mutantPath: row.mutant_solution_path }));
}

async function loadValidationChecks(profileId) {
  const result = await query('SELECT check_id, check_name, command_json, expected_exit_code, required, display_order FROM validation_check_definitions WHERE profile_id = $1 ORDER BY display_order', [profileId]);
  return result.rows;
}

async function loadTaskStates() {
  const result = await query("SELECT state_id, name, terminal, retryable, display_order FROM state_definitions WHERE entity_type = 'task' AND execution_stage = TRUE ORDER BY display_order");
  return result.rows;
}

async function loadAgentDefinitions() {
  const result = await query('SELECT agent_id, name, stage FROM agent_definitions WHERE active = TRUE ORDER BY agent_id');
  return result.rows.map(row => ({ id: row.agent_id, name: row.name, stage: row.stage }));
}

async function loadActivePrompts() {
  const result = await query('SELECT prompt_id, agent_id, version, system_prompt FROM agent_prompt_versions WHERE active = TRUE ORDER BY agent_id, version DESC');
  return result.rows;
}

// UI state is persisted in runs.json while durable execution state is stored in
// Postgres. Older runs (or runs restored after a database reset) can therefore
// exist in the UI without their factory_runs parent. Reconcile that parent
// before inserting child artifacts/agent records so the FK failure is handled
// deterministically instead of surfacing as an opaque artifacts error.
async function ensureFactoryRun(run) {
  if (!run?.id) throw new Error('Cannot persist run artifacts without a run id');
  const existing = await query('SELECT run_id FROM factory_runs WHERE run_id=$1', [run.id]);
  if (existing.rows[0]) return existing.rows[0].run_id;

  const state = await query("SELECT state_id FROM state_definitions WHERE entity_type='task' AND name='PROPOSED' LIMIT 1");
  if (!state.rows[0]) throw new Error(`Cannot restore ${run.id}: task state PROPOSED is not configured`);

  await query(
    'INSERT INTO factory_runs(run_id, repository_id, state_id, policy_id, validation_profile_id, config_json) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (run_id) DO NOTHING',
    [
      run.id,
      run.repository?.repositoryId || null,
      state.rows[0].state_id,
      run.policyId || null,
      run.validationProfileId || null,
      JSON.stringify({
        executionMode: run.executionMode || 'auto_pilot',
        track: run.track || 'local',
        llm: {
          provider: run.llm?.provider || null,
          model: run.llm?.model || null,
          endpoint: run.llm?.endpoint || null,
          numCtx: run.llm?.numCtx || null,
          numPredict: run.llm?.numPredict || null
        },
        restoredFromUiState: true
      })
    ]
  );

  const restored = await query('SELECT run_id FROM factory_runs WHERE run_id=$1', [run.id]);
  if (!restored.rows[0]) throw new Error(`Unable to restore database record for ${run.id}`);
  return restored.rows[0].run_id;
}

async function persistAgentRuns(runId, agentRuns) {
  for (const agentRun of agentRuns) {
    const input = writeAgentArtifact(runId, agentRun.traceId, 'input', agentRun.input);
    const output = writeAgentArtifact(runId, agentRun.traceId, 'output', agentRun.output);
    await query('INSERT INTO artifacts(artifact_id, run_id, kind, path, checksum, metadata_json) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (artifact_id) DO NOTHING', [input.id, runId, 'agent-input', input.path, input.checksum, JSON.stringify({ agentId: agentRun.agentId, promptId: agentRun.promptId || null })]);
    await query('INSERT INTO artifacts(artifact_id, run_id, kind, path, checksum, metadata_json) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (artifact_id) DO NOTHING', [output.id, runId, 'agent-output', output.path, output.checksum, JSON.stringify({ agentId: agentRun.agentId, promptId: agentRun.promptId || null })]);
    await query('INSERT INTO agent_runs(agent_run_id, run_id, agent_id, prompt_id, model_id, execution_mode, input_artifact_id, output_artifact_id, status, trace_id, duration_ms, failure_reason) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (agent_run_id) DO UPDATE SET input_artifact_id=EXCLUDED.input_artifact_id, output_artifact_id=EXCLUDED.output_artifact_id, duration_ms=EXCLUDED.duration_ms', [agentRun.traceId, runId, agentRun.agentId, agentRun.promptId || null, agentRun.model, agentRun.executionMode, input.id, output.id, agentRun.status, agentRun.traceId, agentRun.durationMs || 0, agentRun.failureReason || null]);
  }
}

async function persistTaskCandidates(runId, tasks, candidateBudget = tasks.length) {
  const states = await query("SELECT name, state_id FROM state_definitions WHERE entity_type = 'task' AND name IN ('PROPOSED', 'REJECTED')");
  const stateIds = Object.fromEntries(states.rows.map(row => [row.name, row.state_id]));
  if (!stateIds.PROPOSED || !stateIds.REJECTED) throw new Error('Candidate states are not configured in the database');
  const candidates = Array.from({ length: Math.max(tasks.length, candidateBudget) }, (_, index) => {
    const task = tasks[index % tasks.length];
    const selected = index < tasks.length;
    return { ...task, candidateId: selected ? task.id : `${task.id}-candidate-${String(index + 1).padStart(2, '0')}`, candidateState: selected ? 'task-proposed' : 'task-rejected', failureReason: selected ? null : 'Candidate retained as rejected evidence after policy budget selection.' };
  });
  for (const candidate of candidates) {
    const taskId = `${runId}:${candidate.candidateId}`;
    await query('INSERT INTO task_candidates(task_id, run_id, state_id, task_family, difficulty, title, summary, specification_json, failure_reason) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (task_id) DO NOTHING', [taskId, runId, candidate.candidateState === 'task-proposed' ? stateIds.PROPOSED : stateIds.REJECTED, candidate.family, candidate.difficulty, candidate.title, candidate.summary, JSON.stringify({ requirements: candidate.requirements || [candidate.summary], acceptanceCriteria: candidate.checks, selected: candidate.candidateState === 'task-proposed' }), candidate.failureReason]);
  }
  return candidates;
}

async function persistDiscoveryProposals(runId, proposals) {
  for (const proposal of proposals) await query('INSERT INTO discovery_proposals(proposal_id, run_id, title, task_family, difficulty, summary, requirements_json, acceptance_criteria_json, rationale, source_files) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (proposal_id) DO UPDATE SET title=EXCLUDED.title, summary=EXCLUDED.summary, requirements_json=EXCLUDED.requirements_json, acceptance_criteria_json=EXCLUDED.acceptance_criteria_json, rationale=EXCLUDED.rationale, source_files=EXCLUDED.source_files', [proposal.id, runId, proposal.title, proposal.family, proposal.difficulty, proposal.summary, JSON.stringify(proposal.requirements || []), JSON.stringify(proposal.checks || []), proposal.rationale || null, JSON.stringify(proposal.sourceFiles || [])]);
  return proposals;
}

async function loadDiscoveryProposals(runId) { const result = await query('SELECT proposal_id AS id, task_family AS family, difficulty, title, summary, requirements_json AS requirements, acceptance_criteria_json AS checks, rationale, source_files AS "sourceFiles", state FROM discovery_proposals WHERE run_id=$1 ORDER BY created_at, proposal_id', [runId]); return result.rows; }

async function persistTaskSpecifications(runId, specifications) { for (const specification of specifications) await query('UPDATE task_candidates SET specification_json=$3 WHERE task_id=$1 AND run_id=$2', [`${runId}:${specification.taskId}`, runId, JSON.stringify(specification)]); return specifications; }

async function persistPackageRecords(run, tasks) {
  const allArtifacts = tasks.flatMap(task => task.artifacts || []);
  const packageArtifacts = [run.package?.manifest, run.package?.evidence].filter(Boolean).map(item => ({ taskId: null, kind: 'package', path: item.path, checksum: item.checksum }));
  const records = [...allArtifacts, ...packageArtifacts];
  const artifactIds = [];
  for (const [index, artifact] of records.entries()) {
    const artifactId = `artifact-${run.id}-${index}`; artifactIds.push(artifactId);
    await query('INSERT INTO artifacts(artifact_id, run_id, task_id, kind, path, checksum) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (artifact_id) DO NOTHING', [artifactId, run.id, artifact.taskId ? `${run.id}:${artifact.taskId}` : null, artifact.kind, artifact.path, artifact.checksum]);
  }
  for (const task of tasks) await query('INSERT INTO task_packages(package_id, task_id, manifest_artifact_id, package_artifact_id, status) VALUES($1,$2,$3,$4,$5) ON CONFLICT (package_id) DO NOTHING', [`package-${run.id}-${task.id}`, `${run.id}:${task.id}`, artifactIds.find((_, index) => records[index]?.path?.endsWith('/manifest.json')) || null, artifactIds.find((_, index) => records[index]?.path === run.package?.path) || artifactIds[artifactIds.length - 1], 'EXPORTED']);
}

module.exports = { loadPolicyBundle, loadTaskTemplates, loadValidationChecks, loadTaskStates, loadAgentDefinitions, loadActivePrompts, ensureFactoryRun, persistAgentRuns, persistTaskCandidates, persistDiscoveryProposals, loadDiscoveryProposals, persistTaskSpecifications, persistPackageRecords };
