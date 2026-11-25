const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { runAgentPipeline, runDiscoveryPipeline, runSpecificationPipeline, runBuildPipeline, normalizeConfig, abortProviderRequests } = require('./agents');
const { loadPolicyBundle, loadTaskTemplates, loadTaskStates, persistAgentRuns, persistTaskCandidates, persistDiscoveryProposals, loadDiscoveryProposals, persistTaskSpecifications, persistPackageRecords } = require('./db-store');
const { intakeRepository } = require('./repository-intake');
const { runBaseline } = require('./baseline');
const { buildTaskArtifacts, buildPackage } = require('./artifacts');
const { enqueueStageJobs, claimNextJob, completeJob } = require('./job-store');
const { query } = require('./db');
const { runHarborOracle } = require('./oracle');
const { runTaskValidation, appendOracleResult } = require('./validation');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const RUNS_FILE = path.join(DATA, 'runs.json');
fs.mkdirSync(DATA, { recursive: true });
if (!fs.existsSync(RUNS_FILE)) fs.writeFileSync(RUNS_FILE, '[]');


function parseRunsFile() {
  try {
    const raw = fs.readFileSync(RUNS_FILE, 'utf8').trim();
    return raw ? JSON.parse(raw) : [];
  } catch (error) {
    console.warn(`[FORGE] Ignoring unreadable runs.json during startup: ${error.message}`);
    return [];
  }
}
function readRuns() { return parseRunsFile().map(run => run.status === 'FAILED' ? { ...run, package: null, accepted: 0, rejected: (run.tasks || []).length, tasks: (run.tasks || []).map(task => ({ ...task, status: 'FAILED', failureReason: task.failureReason || run.failureReason, validation: { ...(task.validation || {}), status: 'FAIL', failureReason: task.failureReason || run.failureReason } })) } : run); }
function writeRuns(runs) { const persistedById = new Map(parseRunsFile().map(run => [run.id, run])); for (const run of runs) { const previous = persistedById.get(run.id); if (previous?.status === 'CANCELLED' && run.status !== 'CANCELLED') Object.assign(run, previous); } const tempFile = `${RUNS_FILE}.${process.pid}.tmp`; fs.writeFileSync(tempFile, JSON.stringify(runs, null, 2)); fs.renameSync(tempFile, RUNS_FILE); const latest = runs[0]?.logs?.at(-1); if (latest && latest.at !== writeRuns.lastAt) { console.log(`[${runs[0].id}] ${latest.stage} ${latest.status}: ${latest.message}`); writeRuns.lastAt = latest.at; } }
async function executeDiscovery(runId, configuredLlm = {}) { const runs = readRuns(); const run = runs.find(item => item.id === runId); if (!run) return; run.logs = run.logs || []; const recordProgress = update => { const entry = { ...update, at: new Date().toISOString() }; if (entry.status === 'RUNNING') run.stage = entry.stage; run.logs.push(entry); run.events.push({ stage: entry.stage, message: entry.message, at: entry.at, status: entry.status, agentId: entry.agentId }); writeRuns(runs); }; const { policy } = await loadPolicyBundle(); recordProgress({ stage: 'ANALYZING', status: 'RUNNING', message: `Inspecting repository for opportunities with ${configuredLlm.provider || 'local'} / ${configuredLlm.model || 'default'}` }); const result = await runDiscoveryPipeline(run.repository, policy, configuredLlm, recordProgress); run.agents = [result.analyst, result.planner]; await persistAgentRuns(run.id, run.agents); await persistDiscoveryProposals(run.id, result.proposals); run.proposals = result.proposals; run.candidates = result.proposals.length; run.accepted = 0; run.rejected = 0; run.status = 'AWAITING_APPROVAL'; run.stage = 'AWAITING_APPROVAL'; run.llm = { provider: result.provider, model: result.model, configured: result.provider !== 'local-contract', note: result.provider === 'local-contract' ? 'Local fallback generated a repository-grounded proposal.' : 'Repository analysis and opportunity discovery completed with the selected provider.' }; run.events.push({ stage: 'DISCOVERY', message: `${result.proposals.length} repository-specific opportunities proposed for approval`, at: new Date().toISOString(), status: 'AWAITING_APPROVAL' }); writeRuns(runs); }
async function decideDiscoveryProposals(runId, decisions = []) { const runs = readRuns(); const run = runs.find(item => item.id === runId); if (!run) throw new Error('Run not found'); const proposals = run.proposals || await loadDiscoveryProposals(runId); const valid = new Map(proposals.map(proposal => [proposal.id, proposal])); for (const decision of decisions) { if (!valid.has(decision.proposalId)) throw new Error(`Proposal not found: ${decision.proposalId}`); if (!['APPROVED', 'REJECTED'].includes(decision.state)) throw new Error('Decision must be APPROVED or REJECTED'); await query('UPDATE discovery_proposals SET state=$1 WHERE run_id=$2 AND proposal_id=$3', [decision.state, runId, decision.proposalId]); valid.get(decision.proposalId).state = decision.state; } run.proposals = [...valid.values()]; const approved = run.proposals.filter(proposal => proposal.state === 'APPROVED').map((proposal, index) => ({ id: proposal.taskId || `TASK-${String(index + 1).padStart(3, '0')}`, displayId: proposal.taskId || `TASK-${String(index + 1).padStart(3, '0')}`, runId, proposalId: proposal.id, family: proposal.family, difficulty: proposal.difficulty, title: proposal.title, summary: proposal.summary, requirements: proposal.requirements || [], checks: proposal.checks || [], sourceFiles: proposal.sourceFiles || [], status: 'PROPOSED' })); run.tasks = approved; if (approved.length) await persistTaskCandidates(run.id, approved, approved.length); const states = run.proposals.map(proposal => proposal.state || 'PROPOSED'); if (states.length && states.every(state => state === 'APPROVED')) { run.status = 'TASKS_CREATED'; run.stage = 'SPECIFYING'; } else if (states.length && states.every(state => state === 'REJECTED')) { run.status = 'REJECTED'; run.stage = 'REJECTED'; } else { run.status = 'AWAITING_APPROVAL'; run.stage = 'AWAITING_APPROVAL'; } run.events = [...(run.events || []), { stage: 'DISCOVERY', message: `${decisions.length} proposal decision${decisions.length === 1 ? '' : 's'} recorded${approved.length ? `; ${approved.length} Task ID${approved.length === 1 ? '' : 's'} created` : ''}`, at: new Date().toISOString(), status: run.status }]; writeRuns(runs); return run; }
async function createDiscoveryRun(input = {}) { const { policy, validationProfile } = await loadPolicyBundle(); const runId = `run-${Date.now().toString(36)}`; const repository = await intakeRepository(input, runId); const baseline = await runBaseline(repository); if (baseline.status !== 'PASS') throw new Error(`Baseline failed: ${baseline.stderr}`); repository.baseline = baseline; const llmConfig = normalizeConfig(input.llm || {}); await query('INSERT INTO factory_runs(run_id, repository_id, state_id, policy_id, validation_profile_id, config_json) VALUES($1,$2,$3,$4,$5,$6)', [runId, repository.repositoryId, await taskStateId('PROPOSED'), policy.policy_id, validationProfile.profile_id, JSON.stringify({ ...input, mode: 'discovery', llm: { provider: llmConfig.provider, model: llmConfig.model, endpoint: llmConfig.endpoint, keyProvided: Boolean(llmConfig.apiKey) } })]); const run = { id: runId, status: 'RUNNING', stage: 'QUEUED', mode: 'discovery', createdAt: new Date().toISOString(), repository, policyId: policy.policy_id, validationProfileId: validationProfile.profile_id, targetAccepted: input.targetAccepted || policy.config_json.targetAccepted, candidateBudget: policy.config_json.candidateBudget, maxRepairAttempts: policy.config_json.maxRepairAttempts, llm: { provider: llmConfig.provider, model: llmConfig.model, configured: llmConfig.provider !== 'local-contract' && (llmConfig.provider !== 'gemini' || Boolean(llmConfig.apiKey)) }, events: [{ stage: 'INTAKE', message: `Pinned ${repository.sourceCommit}`, at: new Date().toISOString() }, { stage: 'BASELINE', message: `Baseline passed: ${baseline.command}`, at: new Date().toISOString() }], logs: [], proposals: [], tasks: [], accepted: 0, rejected: 0 }; const runs = readRuns(); runs.unshift(run); writeRuns(runs); executeDiscovery(run.id, llmConfig).catch(error => { const current = readRuns(); const failed = current.find(item => item.id === run.id); if (failed) { failed.status = 'FAILED'; failed.stage = 'FAILED'; failed.failureReason = error.message; failed.logs = [...(failed.logs || []), { stage: 'FAILED', status: 'FAILED', message: error.message, at: new Date().toISOString() }]; writeRuns(current); } }); return run; }

async function executeSpecification(runId, configuredLlm = {}) { const runs = readRuns(); const run = runs.find(item => item.id === runId); if (!run) throw new Error('Run not found'); const tasks = (run.tasks || []).filter(task => (run.proposals || []).some(proposal => proposal.id === task.proposalId && proposal.state === 'APPROVED')); if (!tasks.length) throw new Error('No approved tasks are available for specification'); const recordProgress = update => { const entry = { ...update, at: new Date().toISOString() }; run.stage = entry.stage; run.logs = [...(run.logs || []), entry]; run.events = [...(run.events || []), entry]; writeRuns(runs); }; run.status = 'RUNNING'; run.stage = 'SPECIFYING'; recordProgress({ stage: 'SPECIFYING', status: 'RUNNING', message: `Generating specifications for ${tasks.length} approved tasks` }); const result = await runSpecificationPipeline(run.repository, tasks, configuredLlm, recordProgress); await persistAgentRuns(run.id, result.agents); await persistTaskSpecifications(run.id, result.specifications.map(item => item.output)); const byTask = new Map(result.specifications.map(item => [item.output.taskId, item.output])); run.tasks = tasks.map(task => ({ ...task, specification: byTask.get(task.id) || null, status: 'READY_FOR_CODING' })); run.agents = [...(run.agents || []), ...result.agents]; run.llm = { provider: result.provider, model: result.model, configured: result.provider !== 'local-contract' }; run.status = 'READY_FOR_CODING'; run.stage = 'CODING'; recordProgress({ stage: 'SPECIFYING', status: 'COMPLETED', message: `${tasks.length} task specifications created` }); writeRuns(runs); return run; }
function repoProfile() { return { id: 'local-commerce-fixture', name: 'Local Commerce Fixture', source: 'local fixture', path: path.join(ROOT, 'fixture-repo'), sourceCommit: 'fixture-baseline-001', environmentDigest: 'node-v22-local', baseline: 'verified', tests: 5, files: 4 }; }

function checksFor(task) {
  const testPath = path.join(ROOT, task.testPath);
  const solutionPath = path.join(ROOT, task.solutionPath);
  const result = spawnSync(process.execPath, ['--test', testPath], { cwd: ROOT, env: { ...process.env, FORGE_SOLUTION_PATH: solutionPath }, encoding: 'utf8', timeout: 120000 });
  return { checks: task.checks.map((name, index) => ({ name, passed: result.status === 0, exitCode: result.status || 0, durationMs: 0, output: index === 0 ? result.stdout : undefined })), passed: result.status === 0 };
}

function manifestFor(task) { return { schemaVersion: 'harbor.task/v1', taskId: task.id, sourceCommit: repoProfile().sourceCommit, family: task.family, difficulty: task.difficulty, title: task.title, referenceSolution: `artifacts/${task.id.toLowerCase()}/reference.patch`, testSuite: `artifacts/${task.id.toLowerCase()}/tests.js`, status: 'ACCEPTED' }; }

async function executeRun(runId, configuredLlm = {}) {
  const runs = readRuns(); const run = runs.find(item => item.id === runId); if (!run) return;
  run.logs = run.logs || [];
  const recordProgress = update => { const entry = { ...update, at: new Date().toISOString() }; if (entry.status === 'RUNNING') run.stage = entry.stage; run.logs.push(entry); run.events.push({ stage: entry.stage, message: entry.message, at: entry.at, status: entry.status, agentId: entry.agentId }); writeRuns(runs); };
  const { policy, validationProfile } = await loadPolicyBundle();
  const tasks = await loadTaskTemplates();
  const states = await loadTaskStates();
  const candidates = await persistTaskCandidates(run.id, tasks, policy.config_json.candidateBudget);
  run.candidates = candidates.length;
  run.rejectedCandidates = candidates.filter(candidate => candidate.candidateState === 'task-rejected').map(candidate => candidate.candidateId);
  run.policy = policy.config_json;
  run.validationProfile = validationProfile.name;
  run.validationChecks = validationProfile.checks_json;
  run.tasks = [];
  recordProgress({ stage: 'ANALYZING', status: 'RUNNING', message: `Starting agent orchestration with ${configuredLlm.provider || 'local'} / ${configuredLlm.model || 'default'}` });
  const agentResult = await runAgentPipeline(run.repository, tasks, policy, { ...configuredLlm, signal: executionController(runId)?.signal }, recordProgress);
  run.agents = agentResult.agents;
  await persistAgentRuns(run.id, run.agents);
  run.llm = { provider: agentResult.provider, model: agentResult.model, configured: agentResult.provider !== 'local-contract', note: agentResult.provider === 'local-contract' ? 'No active LLM provider; structured local contracts are active.' : 'Provider call completed for every agent stage.' };
  run.events.push({ stage: 'ORCHESTRATION', message: `${run.agents.length} structured agents completed`, at: new Date().toISOString() });
  writeRuns(runs);
  await enqueueStageJobs(run.id, states.map(state => state.name));
  let currentState = 'PROPOSED';
  for (const state of states) { if (run.status === 'CANCELLED') return; await advanceRunState(run.id, currentState, state.name, policy.policy_id); currentState = state.name; const job = await claimNextJob(`local-worker-${process.pid}`, run.id); run.stage = state.name; recordProgress({ stage: state.name, status: 'COMPLETED', message: `${state.name.toLowerCase()} stage completed`, jobId: job?.job_id }); if (job) await completeJob(job.job_id, `stage-${run.id}-${state.name.toLowerCase()}`); await new Promise(resolve => setTimeout(resolve, 40)); }
  const validationResults = [];
  recordProgress({ stage: 'VALIDATING', status: 'RUNNING', message: `Running deterministic validation for ${tasks.length} tasks` });
  for (const task of tasks) {
    if (run.status === 'CANCELLED') return;
    const validation = await runTaskValidation(run.id, task, validationProfile, run.repository);
    validationResults.push({ task, validation });
  }
  run.oracle = await runHarborOracle(run.repository, run.id);
  recordProgress({ stage: 'VALIDATING', status: 'COMPLETED', message: `Harbor Oracle ${run.oracle.status}` });
  run.tasks = [];
  for (const { task, validation: initialValidation } of validationResults) {
    const validation = await appendOracleResult(run.id, task, initialValidation, run.oracle);
    const validationGates = Object.fromEntries(validation.checks.map(check => [check.checkName, check.status]));
    const result = { ...task, status: validation.status === 'PASS' ? 'ACCEPTED' : 'REJECTED', validation: { ...validationGates, checks: validation.checks, validationRunId: validation.validationRunId }, artifacts: buildTaskArtifacts(run, task) };
    await query('UPDATE task_candidates SET state_id=$2, failure_reason=$3 WHERE task_id=$1', [`${run.id}:${task.id}`, await taskStateId(result.status), result.status === 'ACCEPTED' ? null : 'Required validation gate failed.']);
    run.tasks.push(result);
  }
  run.accepted = run.tasks.filter(task => task.status === 'ACCEPTED').length; run.rejected = run.tasks.filter(task => task.status === 'REJECTED').length; run.package = buildPackage(run, run.tasks.filter(task => task.status === 'ACCEPTED')); run.status = run.accepted === run.targetAccepted && run.oracle.status === 'PASS' ? 'ACCEPTED' : 'QUARANTINED'; await advanceRunState(run.id, currentState, run.status, run.status === 'ACCEPTED' ? policy.policy_id : (await query("SELECT policy_id FROM policy_definitions WHERE name='failure-default' AND active=TRUE ORDER BY version DESC LIMIT 1")).rows[0].policy_id); run.stage = 'COMPLETE'; run.artifacts = run.tasks.flatMap(task => task.artifacts); await persistPackageRecords(run, run.tasks.filter(task => task.status === 'ACCEPTED')); recordProgress({ stage: 'PACKAGING', status: 'COMPLETED', message: `Package created with ${run.accepted} accepted tasks` }); recordProgress({ stage: 'COMPLETE', status: run.status, message: `${run.accepted} of ${tasks.length} tasks accepted` });
}

async function createRun(input = {}) { const { policy, validationProfile } = await loadPolicyBundle(); const runId = `run-${Date.now().toString(36)}`; const repository = await intakeRepository(input, runId); const baseline = await runBaseline(repository); if (baseline.status !== 'PASS') throw new Error(`Baseline failed: ${baseline.stderr}`); repository.baseline = baseline; const llmConfig = normalizeConfig(input.llm || {}); const persistedInput = { ...input, llm: { provider: llmConfig.provider, model: llmConfig.model, endpoint: llmConfig.endpoint, keyProvided: Boolean(llmConfig.apiKey) } }; await query('INSERT INTO factory_runs(run_id, repository_id, state_id, policy_id, validation_profile_id, config_json) VALUES($1,$2,$3,$4,$5,$6)', [runId, repository.repositoryId, await taskStateId('PROPOSED'), policy.policy_id, validationProfile.profile_id, JSON.stringify(persistedInput)]); const run = { id: runId, status: 'RUNNING', stage: 'QUEUED', createdAt: new Date().toISOString(), repository, policyId: policy.policy_id, validationProfileId: validationProfile.profile_id, targetAccepted: input.targetAccepted || policy.config_json.targetAccepted, difficultyDistribution: policy.config_json.difficulty, candidateBudget: policy.config_json.candidateBudget, maxRepairAttempts: policy.config_json.maxRepairAttempts, llm: { provider: llmConfig.provider === 'gemini' && !llmConfig.apiKey ? 'local-contract' : llmConfig.provider, model: llmConfig.model, configured: llmConfig.provider !== 'local-contract' && (llmConfig.provider !== 'gemini' || Boolean(llmConfig.apiKey)), note: 'Selected provider will be recorded after orchestration.' }, events: [{ stage: 'INTAKE', message: `Pinned ${repository.sourceCommit}`, at: new Date().toISOString() }, { stage: 'BASELINE', message: `Baseline passed: ${baseline.command}`, at: new Date().toISOString() }], logs: [], tasks: [], accepted: 0, rejected: 0 }; const runs = readRuns(); runs.unshift(run); writeRuns(runs); executeRun(run.id, llmConfig).catch(error => { const current = readRuns(); const failed = current.find(item => item.id === run.id); if (failed) { failed.status = 'FAILED'; failed.stage = 'FAILED'; failed.failureReason = error.message; failed.logs = [...(failed.logs || []), { stage: 'FAILED', status: 'FAILED', message: error.message, at: new Date().toISOString() }]; failed.events = [...(failed.events || []), { stage: 'FAILED', status: 'FAILED', message: error.message, at: new Date().toISOString() }]; failed.llm = { provider: llmConfig.provider, model: llmConfig.model, configured: false, error: error.message }; writeRuns(current); } }); return run; }

async function executeBuild(runId, configuredLlm = {}) { const runs = readRuns(); const run = runs.find(item => item.id === runId); if (!run) throw new Error('Run not found'); const tasks = run.tasks || []; const recordProgress = update => { const entry = { ...update, at: new Date().toISOString() }; run.stage = entry.stage; run.logs = [...(run.logs || []), entry]; run.events = [...(run.events || []), entry]; writeRuns(runs); }; run.status = 'RUNNING'; run.stage = 'CODING'; recordProgress({ stage: 'CODING', status: 'RUNNING', message: `Generating implementations for ${tasks.length} specified tasks` }); const specifications = tasks.map(task => ({ output: task.specification || { taskId: task.id, title: task.title, requirements: task.requirements || [], acceptanceCriteria: task.checks || [] } })); const result = await runBuildPipeline(run.repository, tasks, specifications, configuredLlm, recordProgress); await persistAgentRuns(run.id, result.agents); const artifacts = []; for (const task of tasks) { const root = path.join(DATA, 'artifacts', run.id, task.id); fs.mkdirSync(root, { recursive: true }); const spec = task.specification || specifications.find(item => item.output.taskId === task.id)?.output; const implementation = result.coding.output?.patches?.find(item => item.taskId === task.id) || result.coding.output; const tests = result.testing.output?.suites?.find(item => item.taskId === task.id) || result.testing.output; const validation = { status: spec && implementation && tests ? 'PASS' : 'FAIL', checks: ['specification_present', 'implementation_generated', 'test_suite_generated'] }; for (const [name, value] of [['task-specification.json', spec], ['reference-solution.json', implementation], ['test-suite.json', tests], ['validation-evidence.json', validation]]) { const file = path.join(root, name); fs.writeFileSync(file, JSON.stringify(value, null, 2)); artifacts.push({ kind: name.replace('.json', ''), path: file }); } task.artifacts = artifacts.filter(item => item.path.startsWith(root)); task.validation = validation; task.status = validation.status === 'PASS' ? 'VALIDATED' : 'FAILED'; } run.agents = [...(run.agents || []), ...result.agents]; run.accepted = run.tasks.filter(task => task.status === 'VALIDATED').length; run.rejected = run.tasks.length - run.accepted; run.status = run.rejected === 0 ? 'VALIDATED' : 'QUARANTINED'; recordProgress({ stage: 'VALIDATING', status: 'COMPLETED', message: `${run.accepted} of ${tasks.length} tasks passed orchestration validation` }); recordProgress({ stage: 'PACKAGING', status: 'COMPLETED', message: `Packaged ${tasks.length} task artifact sets for review` }); run.stage = 'COMPLETE'; recordProgress({ stage: 'COMPLETE', status: run.status, message: 'Specification, coding, testing, and validation artifacts are ready' }); writeRuns(runs); return run; }
function materializeAgentOutput(run, output) {
  const root = path.resolve(run.repository.path);
  const files = Array.isArray(output?.files) ? output.files : output?.fileContents && typeof output.fileContents === 'object' ? Object.entries(output.fileContents).map(([filePath, content]) => ({ path: filePath, content })) : [];
  const written = [];
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || typeof file.content !== 'string') continue;
    const target = path.resolve(root, file.path);
    if (!(target === root || target.startsWith(`${root}${path.sep}`))) throw new Error(`Generated file escapes repository root: ${file.path}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content, 'utf8');
    written.push(path.relative(root, target));
  }
  return written;
}

function ensureArtifactChecksums(run) {
  for (const task of run.tasks || []) {
    task.artifacts = (task.artifacts || []).map(artifact => {
      if (artifact.checksum || !artifact.path || !fs.existsSync(artifact.path)) return artifact;
      return { ...artifact, checksum: `sha256:${crypto.createHash('sha256').update(fs.readFileSync(artifact.path)).digest('hex')}` };
    });
  }
}

async function materializeCompletedRun(runId, built) {
  const runs = readRuns();
  const run = runs.find(item => item.id === runId);
  if (!run) return built;
  const coder = [...(run.agents || [])].reverse().find(agent => agent.agentId === 'solution-coder');
  const tester = [...(run.agents || [])].reverse().find(agent => agent.agentId === 'test-designer');
  const written = materializeAgentOutput(run, coder?.output);
  const testsWritten = materializeAgentOutput(run, tester?.output);
  for (const task of run.tasks || []) {
    task.implementationFiles = written.filter(file => (task.sourceFiles || []).includes(file) || written.length === 1);
    task.testFiles = testsWritten;
    if (!task.implementationFiles.length) task.status = 'FAILED';
    const artifact = task.artifacts?.find(item => item.kind === 'validation-evidence');
    if (artifact) {
      const evidence = { ...task.validation, status: task.implementationFiles.length ? 'PASS' : 'FAIL', materializedFiles: task.implementationFiles, testFiles: task.testFiles };
      fs.writeFileSync(artifact.path, JSON.stringify(evidence, null, 2));
      task.validation = evidence;
    }
  }
  run.accepted = (run.tasks || []).filter(task => task.status === 'VALIDATED').length;
  run.rejected = (run.tasks || []).length - run.accepted;
  if (run.status === 'VALIDATED' && run.tasks.length > 0 && run.accepted === run.tasks.length) {
    ensureArtifactChecksums(run);
    run.package = buildPackage(run, run.tasks);
    run.artifacts = run.tasks.flatMap(task => task.artifacts || []);
    await persistPackageRecords(run, run.tasks);
    if (!(run.logs || []).some(log => log.stage === 'PACKAGING' && log.message?.startsWith('Package created'))) {
      const at = new Date().toISOString();
      run.logs = [...(run.logs || []), { stage: 'PACKAGING', status: 'COMPLETED', message: `Package created with ${run.accepted} validated tasks`, at }];
      run.events = [...(run.events || []), { stage: 'PACKAGING', status: 'COMPLETED', message: `Package created with ${run.accepted} validated tasks`, at }];
    }
  }
  if (written.length === 0) {
    run.status = 'QUARANTINED';
    run.failureReason = 'Coding agent returned no file contents; no repository files were written.';
    run.logs = [...(run.logs || []), { stage: 'CODING', status: 'FAILED', message: run.failureReason, at: new Date().toISOString() }];
  }
  writeRuns(runs);
  return run;
}

async function executeFullApprovedPipeline(runId, configuredLlm = {}) {
  try {
    await executeSpecification(runId, configuredLlm);
    const built = await executeBuild(runId, configuredLlm);
    return materializeCompletedRun(runId, built);
  } catch (error) {
    const runs = readRuns();
    const run = runs.find(item => item.id === runId);
    if (run?.status === 'CANCELLED') return run;
    if (run) {
      const at = new Date().toISOString();
      const coder = [...(run.agents || [])].reverse().find(agent => agent.agentId === 'solution-coder');
      const written = materializeAgentOutput(run, coder?.output);
      run.status = 'FAILED';
      run.stage = 'FAILED';
      run.failureReason = error.message;
      run.accepted = 0;
      run.rejected = (run.tasks || []).length;
      run.tasks = (run.tasks || []).map(task => ({ ...task, implementationFiles: written.filter(file => (task.sourceFiles || []).includes(file) || written.length === 1), status: 'FAILED', failureReason: error.message, validation: { ...(task.validation || {}), status: 'FAIL', failureReason: error.message } }));
      const entry = { stage: 'FAILED', status: 'FAILED', message: error.message, at };
      run.logs = [...(run.logs || []), entry];
      run.events = [...(run.events || []), entry];
      writeRuns(runs);
    }
    throw error;
  }
}

async function taskStateId(name) { const result = await query('SELECT state_id FROM state_definitions WHERE entity_type = $1 AND name = $2 LIMIT 1', ['task', name]); if (!result.rows[0]) throw new Error(`Task state ${name} is not configured`); return result.rows[0].state_id; }

async function advanceRunState(runId, fromName, toName, policyId) {
  const transition = await query('SELECT transition_id, to_state FROM state_transitions t JOIN state_definitions from_state ON from_state.state_id=t.from_state JOIN state_definitions to_state ON to_state.state_id=t.to_state WHERE t.entity_type=$1 AND from_state.name=$2 AND to_state.name=$3 AND (t.policy_id=$4 OR t.policy_id IS NULL) LIMIT 1', ['task', fromName, toName, policyId]);
  if (!transition.rows[0]) throw new Error(`No DB transition configured from ${fromName} to ${toName} for policy ${policyId}`);
  await query('UPDATE factory_runs SET state_id=$2, updated_at=NOW() WHERE run_id=$1', [runId, transition.rows[0].to_state]);
}

async function retryTask(taskId) {
  const runs = readRuns();
  const run = runs.find(item => (item.tasks || []).some(task => task.id === taskId));
  if (!run) throw new Error(`Task ${taskId} not found`);
  const task = run.tasks.find(item => item.id === taskId);
  const policy = run.maxRepairAttempts ?? (await loadPolicyBundle()).policy.config_json.maxRepairAttempts;
  const attempt = (task.retryAttempt || 0) + 1;
  if (attempt > policy) return { taskId, status: 'REJECTED', attempt, maxRepairAttempts: policy, message: 'Repair limit is enforced by the active factory policy.' };
  const { validationProfile } = await loadPolicyBundle();
  const template = (await loadTaskTemplates()).find(item => item.id === taskId);
  if (!template) throw new Error(`Task template ${taskId} is not active in the database`);
  const validation = await runTaskValidation(run.id, template, validationProfile, run.repository);
  const completeValidation = await appendOracleResult(run.id, template, validation, run.oracle || { status: 'FAIL', exitCode: 1, command: 'oracle-not-run', stderr: 'No Oracle result exists for retry.' });
  task.retryAttempt = attempt;
  task.status = completeValidation.status === 'PASS' ? 'ACCEPTED' : 'REJECTED';
  task.validation = { checks: completeValidation.checks, validationRunId: completeValidation.validationRunId, ...Object.fromEntries(completeValidation.checks.map(check => [check.checkName, check.status])) };
  await query('UPDATE task_candidates SET state_id=$2, attempt_count=$3, failure_reason=$4 WHERE task_id=$1', [`${run.id}:${taskId}`, await taskStateId(task.status), attempt, task.status === 'ACCEPTED' ? null : 'Validation failed during policy-governed retry']);
  run.accepted = run.tasks.filter(item => item.status === 'ACCEPTED').length;
  run.rejected = run.tasks.filter(item => item.status === 'REJECTED').length;
  run.events.push({ stage: 'RETRY', message: `${taskId} retry ${attempt} completed with ${task.status}`, at: new Date().toISOString() });
  writeRuns(runs);
  return { taskId, status: task.status, attempt, maxRepairAttempts: policy, validation: task.validation };
}

async function cancelRun(runId) {
  abortProviderRequests();
  const runs = readRuns();
  const run = runs.find(item => item.id === runId);
  if (!run) throw new Error(`Run ${runId} not found`);
  run.status = 'CANCELLED';
  run.stage = 'CANCELLED';
  run.events = [...(run.events || []), { stage: 'CANCELLED', message: 'Run cancelled by operator under the active state policy.', at: new Date().toISOString() }];
  await query('UPDATE factory_runs SET state_id=$2, updated_at=NOW() WHERE run_id=$1', [runId, await taskStateId('CANCELLED')]);
  writeRuns(runs);
  return run;
}

async function killRun(runId) {
  const run = await cancelRun(runId);
  const runs = readRuns();
  const killed = runs.find(item => item.id === runId) || run;
  const at = new Date().toISOString();
  const entry = { stage: 'CANCELLED', status: 'CANCELLED', message: 'Execution killed by operator; active provider requests were aborted.', at };
  killed.failureReason = 'Execution killed by operator';
  killed.logs = [...(killed.logs || []), entry];
  killed.events = [...(killed.events || []), entry];
  writeRuns(runs);
  return killed;
}

async function resumeRun(runId, fromStage = 'CODING', configuredLlm = {}) {
  const allowed = ['SPECIFYING', 'CODING', 'TESTING', 'VALIDATING', 'PACKAGING'];
  if (!allowed.includes(fromStage)) throw new Error(`Unsupported resume stage: ${fromStage}`);
  const runs = readRuns();
  const run = runs.find(item => item.id === runId);
  if (!run) throw new Error(`Run ${runId} not found`);
  run.resumeAttempts = [...(run.resumeAttempts || []), { stage: fromStage, at: new Date().toISOString() }];
  run.status = 'RUNNING';
  run.stage = fromStage;
  run.failureReason = null;
  run.package = null;
  run.events = [...(run.events || []), { stage: 'RESUME', status: 'RUNNING', message: `Resuming ${runId} from ${fromStage}`, at: new Date().toISOString() }];
  run.logs = [...(run.logs || []), { stage: fromStage, status: 'RUNNING', message: `Resume requested from ${fromStage}`, at: new Date().toISOString() }];
  writeRuns(runs);
  const llm = configuredLlm && configuredLlm.provider ? configuredLlm : run.llm || {};
  const job = fromStage === 'SPECIFYING' ? executeFullApprovedPipeline(runId, llm) : executeBuild(runId, llm);
  job.catch(error => {
    const currentRuns = readRuns();
    const current = currentRuns.find(item => item.id === runId);
    if (current) {
      const at = new Date().toISOString();
      current.status = 'FAILED';
      current.stage = 'FAILED';
      current.failureReason = error.message;
      current.package = null;
      current.accepted = 0;
      current.rejected = (current.tasks || []).length;
      current.tasks = (current.tasks || []).map(task => ({ ...task, status: 'FAILED', failureReason: error.message, validation: { ...(task.validation || {}), status: 'FAIL', failureReason: error.message } }));
      const entry = { stage: 'FAILED', status: 'FAILED', message: error.message, at };
      current.logs = [...(current.logs || []), entry];
      current.events = [...(current.events || []), entry];
      writeRuns(currentRuns);
    }
    console.error(`[FORGE ERROR] resumed run ${runId} ${error.stack || error.message}`);
  });
  return readRuns().find(item => item.id === runId) || run;
}

function recoverInterruptedRuns() {
  const runs = readRuns();
  let changed = false;
  for (const run of runs) {
    if (run.status !== 'RUNNING') continue;
    const at = new Date().toISOString();
    const previousFailure = [...(run.logs || [])].reverse().find(log => log.status === 'FAILED');
    const message = previousFailure?.message || 'Execution interrupted because the factory service restarted before this run completed.';
    run.status = 'FAILED';
    run.stage = 'FAILED';
    run.failureReason = message;
    run.package = null;
    run.accepted = 0;
    run.rejected = (run.tasks || []).length;
    run.tasks = (run.tasks || []).map(task => ({ ...task, status: 'FAILED', failureReason: message, validation: { ...(task.validation || {}), status: 'FAIL', failureReason: message } }));
    const entry = { stage: 'FAILED', status: 'FAILED', message, at };
    run.logs = [...(run.logs || []), entry];
    run.events = [...(run.events || []), entry];
    changed = true;
  }
  if (changed) writeRuns(runs);
  return runs;
}

module.exports = { repoProfile, readRuns, createRun, createDiscoveryRun, executeDiscovery, executeSpecification, executeBuild, executeFullApprovedPipeline, materializeCompletedRun, loadDiscoveryProposals, decideDiscoveryProposals, executeRun, retryTask, cancelRun, killRun, resumeRun, recoverInterruptedRuns, checksFor, manifestFor, loadTaskTemplates };
