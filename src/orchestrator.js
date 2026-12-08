const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const {
  runDiscoveryPipeline,
  runSpecificationPipeline,
  runBuildPipeline,
  diagnoseBlocker,
  normalizeConfig,
  provider: resolveProvider
} = require('./agents');
const {
  loadPolicyBundle,
  loadTaskTemplates,
  ensureFactoryRun,
  persistAgentRuns,
  persistTaskCandidates,
  persistDiscoveryProposals,
  loadDiscoveryProposals,
  persistTaskSpecifications,
  persistPackageRecords
} = require('./db-store');
const { intakeRepository } = require('./repository-intake');
const { notifyRunStarted, notifyRunCompleted, notifyRunBlocked } = require('./notify');
const { runBaseline, compileOrBuildRepository } = require('./baseline');
const { buildTaskArtifacts, buildPackage } = require('./artifacts');
const { runHarborOracle } = require('./oracle');
const { verifyAndHealGeneratedSource } = require('./syntax-gate');
const { runTaskValidation, runDynamicTaskValidation, appendOracleResult } = require('./validation');
const { query } = require('./db');
const { cleanupDockerForRun } = require('./docker-cleanup');
const { assertDistinctTrack1Proposals } = require('./track1');
const execFileAsync = promisify(execFile);

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const RUNS_FILE = path.join(DATA, 'runs.json');
fs.mkdirSync(DATA, { recursive: true });
if (!fs.existsSync(RUNS_FILE)) fs.writeFileSync(RUNS_FILE, '[]');

const STATIONS = [
  { id: 'INTAKE', index: 1, code: '01', label: 'Intake', subtitle: 'Pin repository & verify baseline' },
  { id: 'DISCOVERY', index: 2, code: '02', label: 'Discovery', subtitle: 'Analyze repo & approve proposals' },
  { id: 'SPECIFY', index: 3, code: '03', label: 'Specify', subtitle: 'Freeze task specifications' },
  { id: 'BUILD', index: 4, code: '04', label: 'Build', subtitle: 'Reference patch & independent tests' },
  { id: 'VALIDATE', index: 5, code: '05', label: 'Validate', subtitle: '6-gate lab & Harbor Oracle' },
  { id: 'PACKAGE', index: 6, code: '06', label: 'Package', subtitle: 'Harbor bundle & checksums' },
  { id: 'EXPORT', index: 7, code: '07', label: 'Export', subtitle: 'Submission scorecard & artifacts' }
];

const STATION_IDS = STATIONS.map(s => s.id);
const activeControllers = new Map();
// Keep per-run API keys in process memory only (never persisted to runs.json)
const runSecrets = new Map();

function rememberRunSecret(runId, llm = {}) {
  if (runId && llm && llm.apiKey) {
    runSecrets.set(runId, { apiKey: llm.apiKey });
  }
}

function resolveRunLlm(runId, override = {}, fallback = {}) {
  rememberRunSecret(runId, override);
  const cachedKey = runSecrets.get(runId)?.apiKey || '';
  const merged = {
    ...(fallback || {}),
    ...(override || {}),
    apiKey: override?.apiKey || cachedKey || fallback?.apiKey || ''
  };
  return normalizeConfig(merged);
}

function publicLlmConfig(llm = {}) {
  return {
    provider: resolveProvider(llm),
    model: llm.model,
    endpoint: llm.endpoint,
    numCtx: llm.numCtx,
    numPredict: llm.numPredict,
    configured: resolveProvider(llm) !== 'local-contract'
  };
}

function readRawRuns() {
  try {
    return JSON.parse(fs.readFileSync(RUNS_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function writeRawRuns(runs) {
  const tempFile = `${RUNS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(runs, null, 2));
  fs.renameSync(tempFile, RUNS_FILE);
}

function updateRun(runId, mutator) {
  const runs = readRawRuns();
  const run = runs.find(item => item.id === runId);
  if (!run) return null;
  mutator(run);
  run.updatedAt = new Date().toISOString();
  writeRawRuns(runs);
  return enrichRun(run);
}

function getRun(runId) {
  const run = readRawRuns().find(item => item.id === runId);
  return run ? enrichRun(run) : null;
}

function listRuns() {
  return readRawRuns().map(enrichRun);
}

function isCancelled(runId) {
  const run = readRawRuns().find(item => item.id === runId);
  return !run || run.status === 'CANCELLED';
}

function pushEvent(run, event) {
  const entry = { at: new Date().toISOString(), ...event };
  run.events = [...(run.events || []), entry];
  run.logs = [...(run.logs || []), entry];
  return entry;
}

function createBlocker({
  station,
  code = 'STAGE_BLOCKED',
  severity = 'BLOCKED',
  policyRule = 'failure-default-v1',
  title,
  cause,
  command = null,
  exitCode = null,
  logs = '',
  taskId = null,
  allowedActions = ['RETRY_STAGE', 'DISMISS_ALERT'],
  handoff = null
}) {
  return {
    id: `alert-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
    at: new Date().toISOString(),
    station,
    code,
    severity,
    policyRule,
    title: title || `${station} stage blocked`,
    cause: cause || 'An execution gate failed and halted the state machine.',
    command,
    exitCode,
    logs: String(logs || '').slice(-4000),
    taskId,
    allowedActions,
    ...(handoff ? { handoff } : {}),
    dismissed: false
  };
}

function emitBlocker(runId, blockerInput) {
  const blocker = createBlocker(blockerInput);
  const updated = updateRun(runId, run => {
    run.status = blocker.severity === 'PARTIAL' ? 'PARTIAL' : 'BLOCKED';
    run.stage = blocker.station;
    run.failureReason = blocker.cause;
    run.activeBlocker = blocker;
    run.alerts = [...(run.alerts || []), blocker];
    pushEvent(run, {
      type: 'ALERT',
      stage: blocker.station,
      status: blocker.severity,
      message: `${blocker.title}: ${blocker.cause}`,
      alert: blocker
    });
  });
  if (blocker.code !== 'PARTIAL_ACCEPTANCE') {
    notifyRunBlocked(updated, blocker);
  }
  return updated;
}

async function taskStateId(name) {
  const result = await query(
    'SELECT state_id FROM state_definitions WHERE entity_type = $1 AND name = $2 LIMIT 1',
    ['task', name]
  );
  if (!result.rows[0]) return null;
  return result.rows[0].state_id;
}

function inferCurrentStation(run) {
  if (!run) return 'INTAKE';
  if (run.currentStation && STATION_IDS.includes(run.currentStation)) return run.currentStation;
  const stage = String(run.stage || '').toUpperCase();
  const status = String(run.status || '').toUpperCase();
  if (status === 'ACCEPTED' || status === 'PARTIAL' || stage === 'COMPLETE' || stage === 'EXPORT') return 'EXPORT';
  if (stage === 'PACKAGING' || stage === 'PACKAGE') return 'PACKAGE';
  if (stage === 'VALIDATING' || stage === 'VALIDATE' || status === 'VALIDATED' || status === 'QUARANTINED') return 'VALIDATE';
  if (stage === 'CODING' || stage === 'TESTING' || stage === 'BUILD') return 'BUILD';
  if (stage === 'SPECIFYING' || stage === 'SPECIFY' || status === 'READY_FOR_CODING' || status === 'TASKS_CREATED') return 'SPECIFY';
  if (stage === 'ANALYZING' || stage === 'PLANNING' || stage === 'AWAITING_APPROVAL' || stage === 'DISCOVERY' || status === 'AWAITING_APPROVAL') return 'DISCOVERY';
  return 'INTAKE';
}

function computeMachineState(run) {
  const executionMode = run.executionMode === 'step_by_step' ? 'step_by_step' : 'auto_pilot';
  const currentStation = inferCurrentStation(run);
  const currentIdx = STATION_IDS.indexOf(currentStation);
  const isRunning = run.status === 'RUNNING';
  const isCancelledRun = run.status === 'CANCELLED';
  const isBlocked = run.status === 'BLOCKED' || run.status === 'FAILED' || Boolean(run.activeBlocker && !run.activeBlocker.dismissed);

  const baselinePassed = run.repository?.baseline?.status === 'PASS';
  const proposals = run.proposals || [];
  const approvedProposals = proposals.filter(p => p.state === 'APPROVED');
  const tasks = run.tasks || [];
  const specsReady = tasks.length > 0 && tasks.every(t => Boolean(t.specification || (t.requirements && t.requirements.length && ['SPECIFIED', 'READY_FOR_CODING', 'CODING', 'TESTING', 'VALIDATED', 'ACCEPTED', 'REJECTED', 'QUARANTINED'].includes(t.status))));
  const buildReady = tasks.length > 0 && tasks.every(t => Boolean((t.artifacts && t.artifacts.length) || (t.implementationFiles && t.implementationFiles.length)));
  const validatedTasks = tasks.filter(t => t.validation && (Array.isArray(t.validation.checks) ? t.validation.checks.length > 0 : Boolean(t.validation.status)));
  const acceptedTasks = tasks.filter(t => t.status === 'ACCEPTED' || t.status === 'VALIDATED');
  const packageReady = Boolean(run.package && run.package.path);
  const exported = run.status === 'ACCEPTED' || run.status === 'PARTIAL' || currentStation === 'EXPORT';

  const completionMap = {
    INTAKE: Boolean(run.repository?.sourceCommit),
    DISCOVERY: approvedProposals.length > 0 && tasks.length > 0 && run.status !== 'AWAITING_APPROVAL',
    SPECIFY: specsReady && currentIdx > 2,
    BUILD: buildReady && currentIdx > 3,
    VALIDATE: validatedTasks.length > 0 && currentIdx > 4,
    PACKAGE: packageReady && currentIdx > 5,
    EXPORT: exported && !isRunning
  };

  const stationSummaries = {
    INTAKE: baselinePassed ? 'Baseline PASS' : (run.repository?.baseline?.status === 'FAIL' ? 'Baseline WARN' : 'Pending intake'),
    DISCOVERY: proposals.length ? `${approvedProposals.length}/${proposals.length} approved` : 'Awaiting analysis',
    SPECIFY: tasks.length ? `${tasks.filter(t => t.specification || t.status !== 'PROPOSED').length}/${tasks.length} specs frozen` : 'Locked',
    BUILD: tasks.length ? `${tasks.filter(t => (t.artifacts?.length || 0) > 0 || (t.implementationFiles?.length || 0) > 0).length}/${tasks.length} built` : 'Locked',
    VALIDATE: validatedTasks.length ? `${acceptedTasks.length}/${tasks.length} passed\nOracle ${run.oracle?.status || 'PENDING'}` : 'Locked',
    PACKAGE: packageReady ? `${run.package.taskPackages?.length || acceptedTasks.length} Harbor bundles` : 'Locked',
    EXPORT: exported ? `${run.status} (${acceptedTasks.length}/${run.targetAccepted || 5})` : 'Locked'
  };

  const stations = STATIONS.map((station, idx) => {
    let status = 'LOCKED';
    if (isCancelledRun && idx >= currentIdx) {
      status = idx === currentIdx ? 'FAILED' : 'LOCKED';
    } else if (idx < currentIdx) {
      status = 'PASSED';
    } else if (idx === currentIdx) {
      if (isRunning) status = 'RUNNING';
      else if (run.status === 'BLOCKED' || run.status === 'FAILED') status = 'BLOCKED';
      else if (station.id === 'EXPORT' && (run.status === 'ACCEPTED' || run.status === 'PARTIAL')) status = run.status === 'ACCEPTED' ? 'PASSED' : 'BLOCKED';
      else if (station.id === 'DISCOVERY' && run.status === 'AWAITING_APPROVAL') status = 'ACTION_REQUIRED';
      else if (station.id === 'VALIDATE' && run.status === 'QUARANTINED') status = 'BLOCKED';
      else status = 'ACTION_REQUIRED';
    } else if (completionMap[station.id]) {
      status = 'PASSED';
    }
    return {
      ...station,
      status,
      summary: stationSummaries[station.id],
      inspectable: status === 'PASSED' || idx <= currentIdx
    };
  });

  // Compute exit gates and CTA for the current station
  let gates = [];
  let canAdvance = false;
  let nextStation = currentIdx < STATIONS.length - 1 ? STATIONS[currentIdx + 1].id : null;
  let nextActionLabel = 'Next Station →';

  if (currentStation === 'INTAKE') {
    gates = [
      { label: 'Repository pinned', passed: Boolean(run.repository?.sourceCommit), detail: run.repository?.sourceCommit || 'pending' },
      { label: 'Baseline check', passed: baselinePassed, detail: run.repository?.baseline?.status || 'pending' }
    ];
    canAdvance = Boolean(run.repository?.sourceCommit) && !isRunning;
    nextActionLabel = 'Start Discovery →';
  } else if (currentStation === 'DISCOVERY') {
    // Discovery status is represented by the proposal list and approval actions;
    // do not duplicate it as footer gate pills.
    gates = [];
    canAdvance = approvedProposals.length > 0 && !isRunning;
    nextActionLabel = executionMode === 'auto_pilot' ? 'Freeze & Run Auto-Pilot →' : 'Freeze & Generate Specs →';
  } else if (currentStation === 'SPECIFY') {
    gates = [
      { label: 'Approved tasks frozen', passed: tasks.length > 0, detail: `${tasks.length} tasks` },
      { label: 'Specifications generated', passed: specsReady, detail: specsReady ? 'All specs ready' : 'Pending' }
    ];
    canAdvance = !isRunning && tasks.length > 0;
    nextActionLabel = specsReady ? 'Proceed to Build →' : 'Generate Specifications →';
  } else if (currentStation === 'BUILD') {
    gates = [
      { label: 'Reference patches created', passed: buildReady, detail: buildReady ? 'Materialized' : 'Pending' },
      { label: 'Independent tests created', passed: buildReady, detail: buildReady ? 'Materialized' : 'Pending' }
    ];
    canAdvance = !isRunning && tasks.length > 0;
    nextActionLabel = buildReady ? 'Enter Validation Lab →' : 'Build Code & Tests →';
  } else if (currentStation === 'VALIDATE') {
    const allValidated = validatedTasks.length === tasks.length && tasks.length > 0;
    const anyAccepted = acceptedTasks.length > 0;
    const oracleDone = Boolean(run.oracle && run.oracle.status);
    gates = [
      { label: 'Task validation gates', passed: allValidated && acceptedTasks.length === tasks.length, detail: `${acceptedTasks.length}/${tasks.length} passing` },
      { label: 'Harbor Oracle', passed: run.oracle?.status === 'PASS', detail: run.oracle?.status || 'PENDING' }
    ];
    canAdvance = !isRunning && (!allValidated || anyAccepted);
    nextActionLabel = !allValidated ? 'Run 6-Gate Validation →' : (oracleDone && anyAccepted ? 'Build Harbor Package →' : 'Re-run Validation →');
  } else if (currentStation === 'PACKAGE') {
    gates = [
      { label: 'Harbor manifest built', passed: packageReady, detail: packageReady ? 'SHA-256 verified' : 'Pending' },
      { label: 'Task packages exported', passed: packageReady, detail: `${run.package?.taskPackages?.length || 0} bundles` }
    ];
    canAdvance = !isRunning;
    nextActionLabel = packageReady ? 'Finalize Submission →' : 'Build Harbor Package →';
  } else if (currentStation === 'EXPORT') {
    gates = [
      { label: 'Accepted tasks', passed: acceptedTasks.length >= (run.targetAccepted || 5), detail: `${acceptedTasks.length}/${run.targetAccepted || 5}` },
      { label: 'Package checksums', passed: packageReady, detail: run.package?.checksum ? run.package.checksum.slice(0, 18) : 'none' }
    ];
    canAdvance = false;
    nextStation = null;
    nextActionLabel = 'Completed';
  }

  return {
    executionMode,
    track: run.track || 'local',
    currentStation,
    stations,
    gates,
    canAdvance: canAdvance && !isCancelledRun,
    nextStation,
    nextActionLabel,
    isRunning,
    isBlocked,
    activeBlocker: run.activeBlocker || null,
    allowedActions: run.activeBlocker?.allowedActions || []
  };
}

function enrichRun(run) {
  if (!run) return run;
  const events = run.events || [];
  const tasks = (run.tasks || []).map(task => {
    const existing = task.pipeline || {};
    const codingFiles = task.implementationFiles?.length ? task.implementationFiles : (task.buildOutputs?.coding?.acceptedFiles || []);
    const testingFiles = task.testFiles?.length ? task.testFiles : (task.buildOutputs?.testing?.acceptedFiles || []);
    const compileEvent = events.find(event => event.stage === 'COMPILE_BUILD' && event.taskId === task.id && event.status === 'COMPLETED');
    return {
      ...task,
      pipeline: {
        ...existing,
        specification: existing.specification || (task.specification ? { status: 'COMPLETED' } : undefined),
        coding: existing.coding || (codingFiles.length ? { status: 'COMPLETED', fileCount: codingFiles.length, files: codingFiles } : undefined),
        testing: existing.testing || (testingFiles.length ? { status: 'COMPLETED', fileCount: testingFiles.length, files: testingFiles } : undefined),
        compile: existing.compile || (compileEvent ? { status: 'COMPLETED' } : undefined),
        validation: existing.validation || (task.validation?.status ? { status: task.validation.status, passedGates: (task.validation.checks || []).filter(c => c.status === 'PASS').length, totalGates: (task.validation.checks || []).length } : undefined),
        packaging: existing.packaging || (run.package && (task.status === 'ACCEPTED' || task.status === 'VALIDATED') ? { status: 'COMPLETED', packagePath: run.package.path } : undefined)
      }
    };
  });
  return { ...run, tasks, machine: computeMachineState({ ...run, tasks }) };
}

function isFixtureRepo(repository) {
  if (!repository?.path) return false;
  return path.resolve(repository.path).endsWith(`${path.sep}fixture-repo`) || repository.source === 'fixture-repo';
}

function extractFileEntries(output) {
  if (!output || typeof output !== 'object') return [];
  const entries = [];
  if (Array.isArray(output.files)) entries.push(...output.files);
  if (output.fileContents && typeof output.fileContents === 'object') {
    for (const [filePath, content] of Object.entries(output.fileContents)) {
      entries.push({ path: filePath, content });
    }
  }
  for (const collection of [output.patches, output.suites, output.tasks]) {
    if (!Array.isArray(collection)) continue;
    for (const item of collection) {
      if (Array.isArray(item?.files)) entries.push(...item.files);
      if (typeof item?.path === 'string' && typeof item?.content === 'string') entries.push(item);
    }
  }
  return entries.filter(f => f && typeof f.path === 'string' && typeof f.content === 'string' && f.content.trim().length > 0);
}

function isCommonJsRepo(repoPath) {
  const pkgPath = path.join(repoPath, 'package.json');
  if (!fs.existsSync(pkgPath)) return true;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return pkg.type !== 'module';
  } catch {
    return true;
  }
}

function normalizeToCommonJs(code) {
  let out = String(code || '');
  // Strip redundant Jest global imports (describe, it, test, expect, jest, beforeEach, afterEach)
  out = out.replace(/^\s*import\s+\{[^}]*\}\s+from\s+['"](?:jest|@jest\/globals)['"];?\s*$/gm, '');
  // Named imports: import { a, b as c } from 'mod';
  out = out.replace(/^\s*import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"];?/gm, (_, names, mod) => {
    const mapped = names.replace(/\bas\b/g, ':');
    return `const {${mapped}} = require('${mod}');`;
  });
  // Namespace imports: import * as x from 'mod';
  out = out.replace(/^\s*import\s+\*\s+as\s+(\w+)\s+from\s+['"]([^'"]+)['"];?/gm, (_, name, mod) => `const ${name} = require('${mod}');`);
  // Default imports: import x from 'mod';
  out = out.replace(/^\s*import\s+(\w+)\s+from\s+['"]([^'"]+)['"];?/gm, (_, name, mod) => `const ${name} = require('${mod}');`);
  // export default
  out = out.replace(/^\s*export\s+default\s+/gm, 'module.exports = ');
  // export const/let/var/function/async function
  const exportedNames = [];
  out = out.replace(/^\s*export\s+(async\s+function|function|const|let|var|class)\s+(\w+)/gm, (_, decl, name) => {
    exportedNames.push(name);
    return `${decl} ${name}`;
  });
  if (exportedNames.length && !/module\.exports\s*=/.test(out)) {
    out += `\nmodule.exports = { ${exportedNames.join(', ')} };\n`;
  }
  return out;
}

function applyPolicySyntaxFixes(code, { cjs = false, testRunner = 'node:test', isTestFile = false } = {}) {
  let content = String(code || '');
  const appliedFixes = [];

  if (cjs) {
    const converted = normalizeToCommonJs(content);
    if (converted !== content) {
      content = converted;
      appliedFixes.push('normalized ESM import/export to CommonJS');
    }
  }

  // Policy Fixer: fix literal `node:test(...)` label typo and inject missing `node:test` imports
  if (isTestFile && testRunner === 'node:test') {
    if (/\bnode:test\s*\(/.test(content)) {
      content = content.replace(/\bnode:test\s*\(/g, 'test(');
      appliedFixes.push('replaced invalid node:test(...) label call with test(...)');
    }
    const usesNodeTestFns = /\b(test|describe|it)\s*\(/.test(content);
    const importsNodeTest = /require\s*\(\s*['"]node:test['"]\s*\)/.test(content);
    if (usesNodeTestFns && !importsNodeTest) {
      content = `const { test, describe, it, beforeEach, afterEach } = require('node:test');\n${content}`;
      appliedFixes.push("injected missing require('node:test') imports");
    }
  }

  // Policy Fixer: add missing `async` on Jest/Node test callbacks that use `await`
  if (/\bawait\b/.test(content)) {
    const fixedAsync = content
      .replace(/(\b(?:it|test)\s*\(\s*['"`][^'"`]+['"`]\s*,\s*)(?!async\b)(\([^)]*\)\s*=>\s*\{)/g, '$1async $2')
      .replace(/(\b(?:it|test)\s*\(\s*['"`][^'"`]+['"`]\s*,\s*)(?!async\b)(function\s*\([^)]*\)\s*\{)/g, '$1async $2')
      .replace(/(\b(?:beforeEach|afterEach|beforeAll|afterAll)\s*\(\s*)(?!async\b)(\([^)]*\)\s*=>\s*\{)/g, '$1async $2');
    if (fixedAsync !== content) {
      content = fixedAsync;
      appliedFixes.push('added missing async keyword to test callback using await');
    }
  }

  return { content, appliedFixes };
}

function detectRepoTestRunner(repoPath) {
  const pkgPath = path.join(repoPath, 'package.json');
  if (!fs.existsSync(pkgPath)) return 'node:test';
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    const script = String(pkg.scripts?.test || '');
    if (deps.jest || script.includes('jest')) return 'jest';
    if (deps.vitest || script.includes('vitest')) return 'vitest';
    if (deps.mocha || script.includes('mocha')) return 'mocha';
  } catch { /* default */ }
  return 'node:test';
}

function pythonModuleName(relPath) {
  return String(relPath || '')
    .replace(/^src\//, '')
    .replace(/\.py$/, '')
    .replace(/\//g, '.');
}

function materializeAgentOutput(run, output, { protectPaths = new Set(), onPolicyFix = null, isTestBatch = false, redirectMap = new Map(), implFiles = [], returnReport = false } = {}) {
  const root = path.resolve(run.repository.path);
  const cjs = isCommonJsRepo(root);
  const testRunner = detectRepoTestRunner(root);
  const files = extractFileEntries(output);
  const written = [];
  const skipped = [];
  const skip = (filePath, reason) => skipped.push({ path: filePath, reason });
  for (const file of files) {
    let cleaned = file.path.startsWith(`${root}${path.sep}`) ? path.relative(root, file.path) : file.path.replace(/^\/+/, '');
    const looksLikeTestPath = /(^|\/)(tests?\/|__tests__\/|test_[^/]+\.py$)|(\.test|\.spec)\.(js|cjs|mjs|ts|tsx|py)$/i.test(cleaned);
    if (!isTestBatch && looksLikeTestPath) {
      if (typeof onPolicyFix === 'function') {
        onPolicyFix(cleaned, ['skipped test file emitted by solution-coder so test-designer owns test paths']);
      }
      skip(cleaned, 'test file emitted by solution-coder; test-designer owns test paths');
      continue;
    }
    if (isTestBatch && !looksLikeTestPath) {
      if (typeof onPolicyFix === 'function') {
        onPolicyFix(cleaned, ['skipped non-test source file emitted by test-designer so solution-coder owns implementation paths']);
      }
      skip(cleaned, 'non-test source file emitted by test-designer; solution-coder owns implementation paths');
      continue;
    }
    if (isTestBatch && protectPaths.has(cleaned)) {
      const dir = path.dirname(cleaned);
      const base = path.basename(cleaned);
      cleaned = cleaned.endsWith('.py')
        ? path.join(dir, `test_forge_${base.replace(/^test_/, '')}`)
        : path.join(dir, `forge-feature-${base}`);
    }
    let target = path.resolve(root, cleaned);
    if (!(target === root || target.startsWith(`${root}${path.sep}`))) {
      throw new Error(`Generated file escapes repository root: ${file.path}`);
    }
    // Guard against Python pytest import file mismatch when a generated test file collides with an existing test file or package directory (e.g. tests/test_types.py vs tests/test_types/)
    if (isTestBatch && cleaned.endsWith('.py')) {
      const stemDir = target.replace(/\.py$/, '');
      const collidesWithPkgDir = fs.existsSync(stemDir) && fs.statSync(stemDir).isDirectory();
      const collidesWithExisting = fs.existsSync(target) && protectPaths.has(cleaned);
      if (collidesWithPkgDir || collidesWithExisting) {
        const dir = path.dirname(cleaned);
        const base = path.basename(cleaned);
        const renamed = path.join(dir, base.startsWith('test_forge_') ? base : `test_forge_${base.replace(/^test_/, '')}`);
        if (typeof onPolicyFix === 'function') {
          onPolicyFix(renamed, [`renamed ${cleaned} to ${renamed} to avoid pytest import file mismatch with existing ${collidesWithPkgDir ? 'package directory' : 'test file'}`]);
        }
        cleaned = renamed;
        target = path.resolve(root, cleaned);
      }
    }
    // Guard against LLM overwriting any original repository source file (always redirect to a clean additive module so baseline/regression tests stay 100% intact, without double-prefixing our own generated files on retry)
    if (!isTestBatch && protectPaths.has(cleaned)) {
      const originalCleaned = cleaned;
      const dir = path.dirname(cleaned);
      const base = path.basename(cleaned);
      cleaned = path.join(dir, `forge_feature_${base}`);
      target = path.resolve(root, cleaned);
      redirectMap.set(originalCleaned, cleaned);
      if (typeof onPolicyFix === 'function') {
        onPolicyFix(cleaned, [`protected existing repository file ${originalCleaned}; redirected to additive module ${cleaned}`]);
      }
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let content = file.content;
    if (isTestBatch && target.endsWith('.py') && redirectMap.size > 0) {
      const rewritten = [];
      for (const [origPath, newPath] of redirectMap.entries()) {
        if (!origPath.endsWith('.py') || !newPath.endsWith('.py')) continue;
        const origMod = pythonModuleName(origPath);
        const newMod = pythonModuleName(newPath);
        if (!origMod || !newMod || origMod === newMod) continue;
        const escaped = origMod.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const next = content
          .replace(new RegExp(`\\bfrom\\s+${escaped}\\s+import\\b`, 'g'), `from ${newMod} import`)
          .replace(new RegExp(`\\bimport\\s+${escaped}\\b`, 'g'), `import ${newMod}`);
        if (next !== content) {
          content = next;
          rewritten.push(`rewrote Python import ${origMod} -> ${newMod}`);
        }
      }
      if (rewritten.length && typeof onPolicyFix === 'function') {
        onPolicyFix(path.relative(root, target), rewritten);
      }
    }
    const isTestFile = isTestBatch || /(\.test|\.spec)\.(js|cjs)$/i.test(target);
    if (/\.(js|cjs)$/.test(target)) {
      const fixed = applyPolicySyntaxFixes(content, { cjs, testRunner, isTestFile });
      content = fixed.content;
      if (fixed.appliedFixes.length && typeof onPolicyFix === 'function') {
        onPolicyFix(path.relative(root, target), fixed.appliedFixes);
      }
    }
    if (target.endsWith('.py')) {
      // Policy Fixer: in Python, a backslash followed by spaces and code on the same line (e.g. `False\    next_line`) is always a SyntaxError (missing `n` in `\n`)
      const fixedPy = content.replace(/\\([ \t]{2,})(?=\S)/g, '\n$1');
      if (fixedPy !== content) {
        content = fixedPy;
        if (typeof onPolicyFix === 'function') {
          onPolicyFix(path.relative(root, target), ['repaired Python line-continuation typo (\\ + spaces -> newline)']);
        }
      }
      // Policy Fixer for Python test files: align submodule imports (`from click import x` -> `from click.<mod> import x`),
      // strip unused `mocker` fixture when pytest-mock is not installed, and widen `pytest.raises(ValueError)` when implementation calls `self.fail(...)` (which raises click.BadParameter)
      if (isTestBatch && implFiles.length > 0) {
        const testPyFixes = [];
        for (const implRel of implFiles) {
          if (!implRel.endsWith('.py')) continue;
          const fullMod = pythonModuleName(implRel);
          const parts = fullMod.split('.');
          if (parts.length < 2) continue;
          const pkgRoot = parts[0];
          const modStem = parts[parts.length - 1];
          const implPath = path.resolve(root, implRel);
          const implSrc = fs.existsSync(implPath) ? fs.readFileSync(implPath, 'utf8') : '';
          const definedSyms = new Set([modStem]);
          for (const m of implSrc.matchAll(/^(?:def|class)\s+([A-Za-z_]\w*)/gm)) {
            definedSyms.add(m[1]);
          }
          for (const sym of definedSyms) {
            const badImportRe = new RegExp(`^(\\s*)from\\s+${pkgRoot}\\s+import\\s+${sym}\\b`, 'gm');
            if (badImportRe.test(content)) {
              content = content.replace(badImportRe, `$1from ${fullMod} import ${sym}`);
              testPyFixes.push(`rewrote top-level package import "from ${pkgRoot} import ${sym}" -> "from ${fullMod} import ${sym}"`);
            }
          }
          if (/\bself\.fail\s*\(/.test(implSrc) && /pytest\.raises\(\s*ValueError\s*\)/.test(content)) {
            content = content.replace(/pytest\.raises\(\s*ValueError\s*\)/g, 'pytest.raises((ValueError, click.BadParameter))');
            testPyFixes.push('widened pytest.raises(ValueError) to (ValueError, click.BadParameter) because implementation calls ParamType.fail()');
          }
        }
        // Strip unused `mocker` fixture parameter if pytest-mock is not used in body
        if (/\bdef\s+test_\w+\s*\(\s*mocker\s*\)/.test(content) && !/\bmocker\./.test(content)) {
          content = content.replace(/(\bdef\s+test_\w+\s*\()\s*mocker\s*(\))/g, '$1$2');
          testPyFixes.push('removed unused mocker fixture parameter (pytest-mock not installed)');
        }
        if (testPyFixes.length && typeof onPolicyFix === 'function') {
          onPolicyFix(path.relative(root, target), testPyFixes);
        }
      }
    }
    // Compiler/AST hard gate: NEVER write a syntactically invalid .py/.js file into the shared workspace
    // (otherwise pytest/node collection fails for ALL other tasks in the run).
    const syntaxCheck = verifyAndHealGeneratedSource(path.relative(root, target), content);
    if (syntaxCheck.fixes.length && typeof onPolicyFix === 'function') {
      onPolicyFix(path.relative(root, target), syntaxCheck.fixes);
    }
    if (!syntaxCheck.ok) {
      if (typeof onPolicyFix === 'function') {
        onPolicyFix(path.relative(root, target), [`blocked invalid file from workspace (${syntaxCheck.error}) so sibling tasks stay unpoisoned`]);
      }
      skip(path.relative(root, target), `syntax validation failed: ${syntaxCheck.error}`);
      continue;
    }
    content = syntaxCheck.content;
    fs.writeFileSync(target, content, 'utf8');
    written.push(path.relative(root, target));
  }
  const accepted = [...new Set(written)];
  return returnReport ? { accepted, skipped, returned: files.length } : accepted;
}

function ensureArtifactChecksums(run) {
  for (const task of run.tasks || []) {
    task.artifacts = (task.artifacts || []).map(artifact => {
      if (artifact.checksum || !artifact.path || !fs.existsSync(artifact.path)) return artifact;
      return {
        ...artifact,
        checksum: `sha256:${crypto.createHash('sha256').update(fs.readFileSync(artifact.path)).digest('hex')}`
      };
    });
  }
}

// ============================================================================
// ORCHESTRATOR STAGE EXECUTORS
// ============================================================================

async function startRun(input = {}) {
  const { policy, validationProfile } = await loadPolicyBundle();
  const runId = `run-${Date.now().toString(36)}`;
  const executionMode = input.executionMode === 'step_by_step' ? 'step_by_step' : 'auto_pilot';
  const difficultyMode = ['easy', 'medium', 'hard'].includes(String(input.difficultyMode || '').toLowerCase())
    ? String(input.difficultyMode).toLowerCase()
    : 'mixed';
  const llmConfig = resolveRunLlm(runId, input.llm || {});
  const resolvedProvider = resolveProvider(llmConfig);

  // Pre-register the run in runs.json immediately so live UI polling/SSE sees real step-by-step intake & dependency logs
  const targetLabel = input.repository_url || input.local_path || 'fixture-repo';
  const initialRunRecord = {
    id: runId,
    status: 'RUNNING',
    stage: 'INTAKE',
    currentStation: 'INTAKE',
    executionMode,
    track: input.track || 'local',
    createdAt: new Date().toISOString(),
    repository: { source: targetLabel, sourceCommit: null, baseline: { status: 'RUNNING' } },
    policyId: policy.policy_id,
    validationProfileId: validationProfile.profile_id,
    validationProfile: validationProfile.name,
    validationChecks: validationProfile.checks_json,
    targetAccepted: input.track === 'track1' ? 5 : (input.targetAccepted || policy.config_json.targetAccepted),
    candidateBudget: policy.config_json.candidateBudget,
    maxRepairAttempts: policy.config_json.maxRepairAttempts,
    difficultyMode,
    difficultyDistribution: difficultyMode === 'mixed' ? policy.config_json.difficulty : { [difficultyMode]: input.targetAccepted || policy.config_json.targetAccepted },
    llm: {
      provider: resolvedProvider,
      model: llmConfig.model,
      endpoint: llmConfig.endpoint,
      numCtx: llmConfig.numCtx,
      numPredict: llmConfig.numPredict,
      configured: resolvedProvider !== 'local-contract'
    },
    events: [
      { stage: 'INTAKE', status: 'RUNNING', message: `Cloning / isolating workspace for ${targetLabel}...`, at: new Date().toISOString() }
    ],
    logs: [
      { stage: 'INTAKE', status: 'RUNNING', message: `Cloning / isolating workspace for ${targetLabel}...`, at: new Date().toISOString() }
    ],
    proposals: [],
    tasks: [],
    accepted: 0,
    rejected: 0,
    alerts: [],
    activeBlocker: null
  };
  const preRuns = readRawRuns();
  preRuns.unshift(initialRunRecord);
  writeRawRuns(preRuns);

  let repository;
  try {
    repository = await intakeRepository(input, runId);
  } catch (error) {
    const blocker = createBlocker({
      station: 'INTAKE',
      code: 'REPOSITORY_INACCESSIBLE',
      policyRule: 'failure-default-v1 (repositoryInaccessible -> FAIL_RUN)',
      title: 'Repository Intake Failed',
      cause: error.message,
      logs: error.stack || error.message,
      allowedActions: ['DISMISS_ALERT']
    });
    return updateRun(runId, failedRun => {
      failedRun.status = 'BLOCKED';
      failedRun.activeBlocker = blocker;
      failedRun.alerts = [blocker];
      failedRun.failureReason = error.message;
      pushEvent(failedRun, { type: 'ALERT', stage: 'INTAKE', status: 'BLOCKED', message: error.message, alert: blocker });
    });
  }

  updateRun(runId, r => {
    r.repository = repository;
    const prof = repository.staticProfile;
    pushEvent(r, { stage: 'INTAKE', status: 'COMPLETED', message: `Pinned ${repository.source} @ ${repository.sourceCommit} (${repository.files?.length || 0} files, ${repository.language})` });
    if (prof?.manifest) {
      pushEvent(r, { stage: 'STATIC_PROFILE', status: 'COMPLETED', message: `Static Profiler: ${prof.manifest.packageName} · manager=${prof.manifest.packageManager} · runner=${prof.manifest.testRunner} · publicSymbols=${prof.publicApi?.alreadyImplementedSymbols?.length || 0}` });
    }
    if (prof?.executionPlan) {
      const ep = prof.executionPlan;
      pushEvent(r, {
        stage: 'STATIC_PROFILE',
        status: 'COMPLETED',
        message: `Execution Plan Identified: ${ep.installSteps?.length || 0} install step(s) [${(ep.installSteps || []).map(s => s.id).join(' → ')}], ${ep.compileSteps?.length || 0} compile step(s) [${(ep.compileSteps || []).map(s => s.id).join(' → ')}], targetLayout=${ep.targetLayout?.targetModulePattern} + ${ep.targetLayout?.testFilePattern}`
      });
    }
  });

  const intakeDepLogs = [];
  const baseline = await runBaseline(repository, runId, msg => {
    const stageTag = /Compiling|Compiled/i.test(msg) ? 'COMPILE_BUILD' : 'DEPS_INSTALL';
    const entry = { stage: stageTag, status: 'COMPLETED', message: msg, at: new Date().toISOString() };
    intakeDepLogs.push(entry);
    updateRun(runId, r => { pushEvent(r, entry); });
  });
  repository.baseline = baseline;

  const stateId = (await taskStateId('PROPOSED')) || 'task-proposed';
  await query(
    'INSERT INTO factory_runs(run_id, repository_id, state_id, policy_id, validation_profile_id, config_json) VALUES($1,$2,$3,$4,$5,$6)',
    [
      runId,
      repository.repositoryId,
      stateId,
      policy.policy_id,
      validationProfile.profile_id,
      JSON.stringify({
        ...input,
        executionMode,
        llm: { provider: llmConfig.provider, model: llmConfig.model, endpoint: llmConfig.endpoint, numCtx: llmConfig.numCtx, numPredict: llmConfig.numPredict, keyProvided: Boolean(llmConfig.apiKey) }
      })
    ]
  );

  const run = {
    id: runId,
    // Baseline is evidence for the run, not a hard intake gate. A missing
    // local test dependency must not prevent repository analysis and proposal
    // generation; later validation still records the baseline result.
    status: 'RUNNING',
    stage: 'DISCOVERY',
    currentStation: 'DISCOVERY',
    executionMode,
    track: input.track || 'local',
    createdAt: new Date().toISOString(),
    repository,
    policyId: policy.policy_id,
    validationProfileId: validationProfile.profile_id,
    validationProfile: validationProfile.name,
    validationChecks: validationProfile.checks_json,
    targetAccepted: input.track === 'track1' ? 5 : (input.targetAccepted || policy.config_json.targetAccepted),
    candidateBudget: policy.config_json.candidateBudget,
    maxRepairAttempts: policy.config_json.maxRepairAttempts,
    difficultyMode,
    difficultyDistribution: difficultyMode === 'mixed' ? policy.config_json.difficulty : { [difficultyMode]: input.targetAccepted || policy.config_json.targetAccepted },
    llm: {
      provider: resolvedProvider,
      model: llmConfig.model,
      endpoint: llmConfig.endpoint,
      numCtx: llmConfig.numCtx,
      numPredict: llmConfig.numPredict,
      configured: resolvedProvider !== 'local-contract'
    },
    events: [
      { stage: 'INTAKE', status: 'COMPLETED', message: `Pinned ${repository.sourceCommit}`, at: new Date().toISOString() },
      ...intakeDepLogs,
      { stage: 'INTAKE', status: baseline.status === 'PASS' ? 'COMPLETED' : 'WARNING', message: `Baseline ${baseline.status}: ${baseline.command}`, at: new Date().toISOString() }
    ],
    logs: [
      { stage: 'INTAKE', status: 'COMPLETED', message: `Pinned ${repository.sourceCommit}`, at: new Date().toISOString() },
      ...intakeDepLogs,
      { stage: 'INTAKE', status: baseline.status === 'PASS' ? 'COMPLETED' : 'WARNING', message: `Baseline ${baseline.status}: ${baseline.command}`, at: new Date().toISOString() }
    ],
    proposals: [],
    tasks: [],
    accepted: 0,
    rejected: 0,
    alerts: [],
    activeBlocker: null
  };

  const runs = readRawRuns().filter(r => r.id !== runId);
  runs.unshift(run);
  writeRawRuns(runs);
  notifyRunStarted(run);

  if (executionMode === 'auto_pilot') {
    // Auto-Pilot enters through the same canonical dispatcher as every later
    // advance/retry/restart. This keeps intake -> discovery behavior identical
    // to Step-by-Step; Auto-Pilot only decides whether to continue afterward.
    executeAutoPilotFrom(runId, 'DISCOVERY', llmConfig).catch(err => handleStageFailure(runId, 'DISCOVERY', err));
  } else {
    updateRun(runId, r => {
      r.status = 'READY';
      r.stage = 'INTAKE';
      r.currentStation = 'INTAKE';
    });
  }

  return getRun(runId);
}

async function runDiscoveryStage(runId, configuredLlm = {}) {
  const initial = getRun(runId);
  if (!initial || isCancelled(runId)) return initial;
  await ensureFactoryRun(initial);
  const controller = new AbortController();
  activeControllers.set(runId, controller);

  const llmConfig = normalizeConfig(configuredLlm.provider ? configuredLlm : initial.llm || {});
  const resolvedProvider = resolveProvider(llmConfig);
  const { policy } = await loadPolicyBundle();

  updateRun(runId, run => {
    run.status = 'RUNNING';
    run.stage = 'ANALYZING';
    run.currentStation = 'DISCOVERY';
    run.activeBlocker = null;
    pushEvent(run, {
      stage: 'DISCOVERY',
      status: 'RUNNING',
      message: `Analyzing repository with ${resolvedProvider} (${llmConfig.model})`
    });
  });

  const recordProgress = update => {
    updateRun(runId, run => {
      run.stage = update.stage || 'ANALYZING';
      pushEvent(run, update);
    });
  };

  try {
    let result;
    let proposals;

    if (resolvedProvider === 'local-contract' && isFixtureRepo(initial.repository)) {
      const templates = await loadTaskTemplates();
      result = await runDiscoveryPipeline({ ...initial.repository, difficultyMode: initial.difficultyMode }, policy, { ...llmConfig, provider: 'local-contract' }, recordProgress, controller.signal);
      proposals = templates.map(tpl => ({
        id: tpl.id,
        taskId: tpl.id,
        templateId: tpl.id,
        family: tpl.family,
        difficulty: tpl.difficulty,
        title: tpl.title,
        summary: tpl.summary,
        requirements: tpl.requirements || [],
        checks: tpl.checks || [],
        rationale: `Grounded in fixture-repo contract (${tpl.family}) with deterministic baseline, reference, and mutant suites.`,
        sourceFiles: [tpl.solutionPath, tpl.testPath].filter(Boolean),
        solutionPath: tpl.solutionPath,
        testPath: tpl.testPath,
        baselinePath: tpl.baselinePath,
        mutantPath: tpl.mutantPath,
        state: 'PROPOSED'
      }));
    } else {
      result = await runDiscoveryPipeline({ ...initial.repository, difficultyMode: initial.difficultyMode }, policy, llmConfig, recordProgress, controller.signal);
      proposals = (result.proposals || []).map(p => ({ ...p, state: p.state || 'PROPOSED' }));
    }

    if (isCancelled(runId)) return getRun(runId);
    if (initial.track === 'track1') {
      assertDistinctTrack1Proposals(proposals, 5);
      // Five is the maximum discovery set, not a minimum gate.
      proposals = proposals.slice(0, 5);
    }
    if (['easy', 'medium', 'hard'].includes(initial.difficultyMode)) {
      proposals = proposals.map(proposal => ({ ...proposal, difficulty: initial.difficultyMode }));
    }

    const agents = [result.analyst, result.planner].filter(Boolean);
    await persistAgentRuns(runId, agents);
    await persistDiscoveryProposals(runId, proposals);

    return updateRun(runId, run => {
      run.agents = agents;
      run.proposals = proposals;
      run.candidates = Math.max(proposals.length, policy.config_json.candidateBudget || proposals.length);
      run.status = 'AWAITING_APPROVAL';
      run.stage = 'AWAITING_APPROVAL';
      run.currentStation = 'DISCOVERY';
      run.llm = {
        ...run.llm,
        provider: result.provider,
        model: result.model,
        configured: result.provider !== 'local-contract'
      };
      pushEvent(run, {
        stage: 'DISCOVERY',
        status: 'AWAITING_APPROVAL',
        message: `${proposals.length} repository opportunities ready for operator review`
      });
    });
  } catch (error) {
    return handleStageFailure(runId, 'DISCOVERY', error, {
      code: 'DISCOVERY_FAILED',
      policyRule: 'failure-default-v1',
      allowedActions: ['RETRY_STAGE', 'DISMISS_ALERT']
    });
  } finally {
    activeControllers.delete(runId);
  }
}

async function decideProposals(runId, decisions = []) {
  const existing = getRun(runId);
  if (!existing) throw new Error('Run not found');
  const proposals = existing.proposals || (await loadDiscoveryProposals(runId));
  const byId = new Map(proposals.map(p => [p.id, { ...p }]));

  for (const decision of decisions) {
    if (!byId.has(decision.proposalId)) throw new Error(`Proposal not found: ${decision.proposalId}`);
    if (!['APPROVED', 'REJECTED', 'PROPOSED'].includes(decision.state)) {
      throw new Error('Decision must be APPROVED, REJECTED, or PROPOSED');
    }
    await query('UPDATE discovery_proposals SET state=$1 WHERE run_id=$2 AND proposal_id=$3', [
      decision.state,
      runId,
      decision.proposalId
    ]);
    byId.get(decision.proposalId).state = decision.state;
  }

  const updatedProposals = [...byId.values()];
  const approved = updatedProposals
    .filter(p => p.state === 'APPROVED')
    .map((p, index) => ({
      id: p.templateId || p.taskId || `TASK-${String(index + 1).padStart(3, '0')}`,
      displayId: p.displayId || `TASK-${String(index + 1).padStart(3, '0')}`,
      runId,
      proposalId: p.id,
      templateId: p.templateId || null,
      family: p.family,
      difficulty: p.difficulty,
      title: p.title,
      summary: p.summary,
      requirements: p.requirements || [],
      checks: p.checks || [],
      sourceFiles: p.sourceFiles || [],
      solutionPath: p.solutionPath || null,
      testPath: p.testPath || null,
      baselinePath: p.baselinePath || null,
      mutantPath: p.mutantPath || null,
      status: 'PROPOSED'
    }));

  const { policy } = await loadPolicyBundle();
  if (approved.length) {
    await persistTaskCandidates(runId, approved, Math.max(approved.length, policy.config_json.candidateBudget || approved.length));
  }

  return updateRun(runId, run => {
    run.proposals = updatedProposals;
    run.tasks = approved;
    run.rejectedCandidates = updatedProposals.filter(p => p.state === 'REJECTED').map(p => p.id);
    const states = updatedProposals.map(p => p.state || 'PROPOSED');
    if (states.length && states.every(s => s === 'REJECTED')) {
      run.status = 'REJECTED';
      run.stage = 'REJECTED';
    } else if (approved.length > 0 && states.every(s => s !== 'PROPOSED')) {
      run.status = 'TASKS_CREATED';
      run.stage = 'DISCOVERY';
    } else {
      run.status = 'AWAITING_APPROVAL';
      run.stage = 'AWAITING_APPROVAL';
    }
    run.currentStation = 'DISCOVERY';
    pushEvent(run, {
      stage: 'DISCOVERY',
      status: run.status,
      message: `${decisions.length} proposal decision(s) recorded; ${approved.length} task(s) queued`
    });
  });
}

// Accept proposals produced by an external interactive operator and place
// them into the same human-approval surface as built-in discovery.
async function seedOperatorProposals(runId, proposals = [], analysis = null) {
  const existing = getRun(runId);
  if (!existing) throw new Error('Run not found');
  if (!['READY', 'RUNNING', 'DISCOVERY', 'AWAITING_APPROVAL'].includes(existing.status) && existing.stage !== 'INTAKE') {
    throw new Error(`Run ${runId} is not at the proposal handoff point`);
  }
  const normalized = proposals.map((proposal, index) => ({
    id: proposal.id || `operator-proposal-${index + 1}`,
    taskId: proposal.taskId || null,
    family: proposal.family || 'Enhancement',
    difficulty: proposal.difficulty || 'medium',
    title: proposal.title,
    summary: proposal.summary || proposal.description || '',
    requirements: proposal.requirements || [],
    checks: proposal.checks || proposal.acceptanceCriteria || [],
    rationale: proposal.rationale || 'Repository-grounded proposal produced by the external operator.',
    sourceFiles: proposal.sourceFiles || [],
    state: 'PROPOSED',
    source: 'operator'
  }));
  if (!normalized.length) throw new Error('At least one proposal is required');
  await ensureFactoryRun(existing);
  await persistDiscoveryProposals(runId, normalized);
  return updateRun(runId, run => {
    run.repositoryProfile = analysis || run.repositoryProfile;
    run.proposals = normalized;
    run.candidates = normalized.length;
    run.status = 'AWAITING_APPROVAL';
    run.stage = 'AWAITING_APPROVAL';
    run.currentStation = 'DISCOVERY';
    pushEvent(run, { stage: 'DISCOVERY', status: 'AWAITING_APPROVAL', message: `${normalized.length} operator proposals ready for review` });
  });
}

async function seedOperatorBuild(runId, bundles = []) {
  const existing = getRun(runId);
  if (!existing) throw new Error('Run not found');
  if (!['BUILD', 'BLOCKED', 'READY_FOR_CODING'].includes(existing.currentStation) && existing.stage !== 'BUILD') {
    throw new Error(`Run ${runId} is not at the build handoff point`);
  }
  const root = path.resolve(existing.repository?.path || '');
  if (!root || !fs.existsSync(root)) throw new Error('Run workspace is not available');
  const taskMap = new Map((existing.tasks || []).map(task => [task.id, task]));
  const written = [];
  for (const bundle of bundles) {
    const task = taskMap.get(bundle.taskId);
    if (!task) throw new Error(`Task not found: ${bundle.taskId}`);
    const writeFiles = (files, kind) => {
      for (const file of files || []) {
        if (!file || typeof file.path !== 'string' || typeof file.content !== 'string') throw new Error(`Invalid ${kind} file for ${bundle.taskId}`);
        const target = path.resolve(root, file.path);
        if (!(target === root || target.startsWith(`${root}${path.sep}`))) throw new Error(`Unsafe generated path: ${file.path}`);
        if ((existing.repository.files || []).includes(path.relative(root, target))) throw new Error(`Generated file would overwrite baseline file: ${file.path}`);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, file.content, 'utf8');
        written.push({ taskId: bundle.taskId, kind, path: path.relative(root, target) });
      }
    };
    writeFiles(bundle.implementationFiles, 'implementation');
    writeFiles(bundle.testFiles, 'test');
  }
  const missing = (existing.tasks || []).filter(task => {
    const files = written.filter(file => file.taskId === task.id);
    return !files.some(file => file.kind === 'implementation') || !files.some(file => file.kind === 'test');
  }).map(task => task.displayId || task.id);
  if (missing.length) throw new Error(`Operator build is missing complete implementation/test bundles for: ${missing.join(', ')}`);
  await compileOrBuildRepository(existing.repository, message => {
    updateRun(runId, run => pushEvent(run, { stage: 'COMPILE_BUILD', status: 'COMPLETED', message }));
  });
  return updateRun(runId, run => {
    run.tasks = run.tasks.map(task => {
      const taskFiles = written.filter(file => file.taskId === task.id);
      return {
        ...task,
        implementationFiles: taskFiles.filter(file => file.kind === 'implementation').map(file => file.path),
        testFiles: taskFiles.filter(file => file.kind === 'test').map(file => file.path),
        status: 'TESTING',
        buildOutputs: { ...(task.buildOutputs || {}), operator: { written: taskFiles } }
      };
    });
    run.status = 'BUILD_READY';
    run.stage = 'TESTING';
    run.currentStation = 'BUILD';
    run.activeBlocker = null;
    pushEvent(run, { stage: 'BUILD', status: 'COMPLETED', message: `Operator materialized complete bundles for ${run.tasks.length} task(s)` });
  });
}

async function runSpecifyStage(runId, configuredLlm = {}) {
  const initial = getRun(runId);
  if (!initial || isCancelled(runId)) return initial;
  const allTasks = initial.tasks || [];
  const tasks = allTasks.filter(t =>
    t.status !== 'QUARANTINED' &&
    ((initial.proposals || []).some(p => p.id === t.proposalId && p.state === 'APPROVED') || !initial.proposals?.length)
  );
  const tasksNeedingSpec = tasks.filter(t => !(t.specification && ['SPECIFIED', 'VALIDATED', 'ACCEPTED'].includes(t.status)));
  if (!tasks.length) {
    return emitBlocker(runId, {
      station: 'DISCOVERY',
      code: 'NO_APPROVED_TASKS',
      title: 'No Approved Proposals',
      cause: 'Approve at least one proposal before advancing to Specification.',
      allowedActions: ['DISMISS_ALERT']
    });
  }

  const controller = new AbortController();
  activeControllers.set(runId, controller);
  const llmConfig = resolveRunLlm(runId, configuredLlm, initial.llm || {});

  updateRun(runId, run => {
    run.status = 'RUNNING';
    run.stage = 'SPECIFYING';
    run.currentStation = 'SPECIFY';
    run.activeBlocker = null;
    pushEvent(run, {
      stage: 'SPECIFYING',
      status: 'RUNNING',
      message: `Generating frozen specifications for ${tasks.length} approved task(s)`
    });
  });

  const recordProgress = update => {
    updateRun(runId, run => {
      run.stage = update.stage || 'SPECIFYING';
      pushEvent(run, update);
    });
  };

  try {
    const result = tasksNeedingSpec.length
      ? await runSpecificationPipeline(initial.repository, tasksNeedingSpec, llmConfig, recordProgress, controller.signal)
      : { agents: [], specifications: [] };
    if (isCancelled(runId)) return getRun(runId);

    if (result.agents.length) await persistAgentRuns(runId, result.agents);
    if (result.specifications.length) await persistTaskSpecifications(runId, result.specifications.map(item => item.output));
    const byTask = new Map(result.specifications.map(item => [item.output.taskId, item.output]));

    const specifiedTasks = allTasks.map(task => {
      if (task.status === 'QUARANTINED' || !byTask.has(task.id)) return task;
      const spec = byTask.get(task.id) || {
        taskId: task.id,
        title: task.title,
        requirements: task.requirements || [],
        acceptanceCriteria: task.checks || []
      };
      const reqs = Array.isArray(spec.requirements) && spec.requirements.length ? spec.requirements : (task.requirements || []);
      const criteria = Array.isArray(spec.acceptanceCriteria) && spec.acceptanceCriteria.length ? spec.acceptanceCriteria : (task.checks || []);
      return {
        ...task,
        requirements: reqs,
        checks: criteria,
        specification: { ...spec, requirements: reqs, acceptanceCriteria: criteria },
        pipeline: {
          ...(task.pipeline || {}),
          specification: { status: reqs.length && criteria.length ? 'COMPLETED' : 'FAILED' }
        },
        status: reqs.length && criteria.length ? 'SPECIFIED' : 'PROPOSED'
      };
    });

    const incomplete = specifiedTasks.filter(t => !t.requirements.length || !t.checks.length);

    const updated = updateRun(runId, run => {
      run.tasks = specifiedTasks;
      run.agents = [...(run.agents || []), ...result.agents];
      run.status = incomplete.length ? 'BLOCKED' : 'READY_FOR_CODING';
      run.stage = 'SPECIFYING';
      run.currentStation = 'SPECIFY';
      pushEvent(run, {
        stage: 'SPECIFYING',
        status: incomplete.length ? 'FAILED' : 'COMPLETED',
        message: incomplete.length
          ? `Specification gate blocked: ${incomplete.map(t => t.displayId || t.id).join(', ')} missing requirements or acceptance criteria`
          : `${specifiedTasks.length} task specification(s) frozen`
      });
    });

    if (incomplete.length) {
      return emitBlocker(runId, {
        station: 'SPECIFY',
        code: 'INCOMPLETE_SPECIFICATION',
        policyRule: 'factory-strict-v1 (non-empty requirements & acceptance criteria required)',
        title: 'Incomplete Task Specifications Blocked',
        cause: `${incomplete.map(t => t.displayId || t.id).join(', ')} returned empty requirements or acceptance criteria. Specifications must be complete before entering Build.`,
        logs: JSON.stringify(incomplete.map(t => ({ taskId: t.displayId || t.id, specification: t.specification })), null, 2),
        allowedActions: ['RETRY_STAGE', 'DISMISS_ALERT']
      });
    }

    return updated;
  } catch (error) {
    return handleStageFailure(runId, 'SPECIFY', error, {
      code: 'SPECIFICATION_FAILED',
      allowedActions: ['RETRY_STAGE', 'DISMISS_ALERT']
    });
  } finally {
    activeControllers.delete(runId);
  }
}

async function runBuildStage(runId, configuredLlm = {}) {
  const initial = getRun(runId);
  if (!initial || isCancelled(runId)) return initial;
  const tasks = initial.tasks || [];
  if (!tasks.length) {
    return emitBlocker(runId, {
      station: 'BUILD',
      code: 'NO_SPECIFIED_TASKS',
      title: 'No Specified Tasks to Build',
      cause: 'Complete Discovery and Specification before building code and tests.',
      allowedActions: ['DISMISS_ALERT']
    });
  }

  const controller = new AbortController();
  activeControllers.set(runId, controller);
  const llmConfig = resolveRunLlm(runId, configuredLlm, initial.llm || {});
  const resolvedProvider = resolveProvider(llmConfig);

  updateRun(runId, run => {
    run.status = 'RUNNING';
    run.stage = 'CODING';
    run.currentStation = 'BUILD';
    run.activeBlocker = null;
    pushEvent(run, {
      stage: 'CODING',
      status: 'RUNNING',
      message: `Building reference implementations and independent tests for ${tasks.length} task(s)`
    });
  });

  const recordProgress = update => {
    updateRun(runId, run => {
      run.stage = update.stage || 'CODING';
      pushEvent(run, update);
    });
  };

  try {
    const specifications = tasks.map(task => ({
      output: task.specification || {
        taskId: task.id,
        title: task.title,
        requirements: task.requirements || [],
        acceptanceCriteria: task.checks || []
      }
    }));

    const repairFeedback = initial.repairFeedback || '';
    const candidatesToBuild = tasks.filter(t => !['ACCEPTED', 'VALIDATED', 'QUARANTINED'].includes(t.status));
    const targetedTasks = initial.repairTaskIds?.length
      ? candidatesToBuild.filter(task => initial.repairTaskIds.includes(task.id))
      : candidatesToBuild;
    const tasksToBuild = targetedTasks.length ? targetedTasks : candidatesToBuild;
    const buildTargets = tasksToBuild.length ? tasksToBuild : tasks;

    // Build outputs are materialized task-by-task. This keeps the UI and workspace
    // truthful while the factory is still running instead of waiting for the
    // complete coder + test-designer batch to finish.
    const originalTests = new Set(initial.repository.tests || []);
    const originalFiles = new Set(initial.repository.files || []);
    const repoRoot = path.resolve(initial.repository.path);
    const policyFixEvents = [];
    const taskRedirectMaps = new Map();
    const onPolicyFix = (filePath, fixes) => {
      const event = {
        stage: 'POLICY_FIXER',
        status: 'COMPLETED',
        message: `Policy fixer (failure-default-v1) applied to ${filePath}: ${fixes.join('; ')}`
      };
      policyFixEvents.push(event);
      updateRun(runId, run => pushEvent(run, event));
    };

    // Remove stale generated test files before any new task output is written.
    // Never touch original baseline tests or already-accepted tasks.
    for (const prevTest of [...new Set(buildTargets.flatMap(t => t.testFiles || []))]) {
      if (originalTests.has(prevTest) || originalFiles.has(prevTest)) continue;
      if (!/((\.test|\.spec)\.(js|cjs|mjs|ts|py)|(^|\/)test_[^/]+\.py)$/i.test(prevTest)) continue;
      const target = path.resolve(repoRoot, prevTest);
      if (target.startsWith(`${repoRoot}${path.sep}`) && fs.existsSync(target)) {
        try { fs.unlinkSync(target); } catch { /* ignore */ }
      }
    }

    const onTaskOutput = async ({ phase, task, output, files, errors = [] }) => {
      const isTestBatch = phase === 'TESTING';
      const redirectMap = taskRedirectMaps.get(task.id) || new Map();
      taskRedirectMaps.set(task.id, redirectMap);
      const report = materializeAgentOutput(
        initial,
        output,
        {
          protectPaths: originalFiles,
          onPolicyFix,
          isTestBatch,
          redirectMap,
          implFiles: (getRun(runId)?.tasks || []).find(item => item.id === task.id)?.implementationFiles || [],
          returnReport: true
        }
      );
      const accepted = report.accepted || [];
      const skipped = report.skipped || [];
      updateRun(runId, run => {
        const current = run.tasks.find(item => item.id === task.id) || task;
        const phaseKey = phase.toLowerCase();
        const next = {
          ...current,
          implementationFiles: phase === 'CODING'
            ? [...new Set([...(current.implementationFiles || []), ...accepted])]
            : (current.implementationFiles || []),
          testFiles: phase === 'TESTING'
            ? [...new Set([...(current.testFiles || []), ...accepted])]
            : (current.testFiles || []),
          buildOutputs: {
            ...(current.buildOutputs || {}),
            [phase.toLowerCase()]: {
              returnedFiles: files.map(file => file.path),
              acceptedFiles: accepted,
              skippedFiles: skipped,
              errors,
              output
            }
          },
          pipeline: {
            ...(current.pipeline || {}),
            [phaseKey]: {
              status: errors.length ? 'FAILED' : 'COMPLETED',
              fileCount: accepted.length,
              files: accepted,
              errors
            }
          },
          status: phase === 'CODING' ? 'CODING' : 'TESTING'
        };
        run.tasks = run.tasks.map(item => item.id === task.id ? next : item);
        pushEvent(run, {
          stage: phase,
          status: 'COMPLETED',
          taskId: task.id,
          message: `${phase === 'CODING' ? 'Solution Coder' : 'Test Designer'} materialized ${accepted.length} file(s) for ${task.displayId || task.id}${skipped.length ? `; skipped ${skipped.length}: ${skipped.map(item => `${item.path} (${item.reason})`).join(' | ')}` : ''}`,
          details: {
            returned: report.returned,
            accepted: accepted.length,
            skipped: skipped.length,
            skippedFiles: skipped
          }
        });
      });
      if (phase === 'TESTING' && accepted.length) {
        const testFile = accepted.find(file => /(^|\/)(tests?\/|test_[^/]+\.py$)|\.(test|spec)\.(js|cjs|mjs|ts|tsx|py)$/i.test(file));
        if (testFile && /\.py$/i.test(testFile)) {
          const python = fs.existsSync(path.join(repoRoot, '.forge-venv', 'bin', 'python'))
            ? path.join(repoRoot, '.forge-venv', 'bin', 'python') : 'python3';
          // Collection alone does not instantiate pytest fixtures. Execute the
          // targeted generated file so constructor/setup failures (such as a
          // Context subclass missing its required command) reach the model
          // before the six-gate validation matrix.
          const command = `${python} -m pytest -x -q ${testFile}`;
          try {
            await execFileAsync(python, ['-m', 'pytest', '-x', '-q', testFile], { cwd: repoRoot, timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
            updateRun(runId, run => pushEvent(run, { stage: 'TEST_PREFLIGHT', status: 'COMPLETED', taskId: task.id, message: `${task.displayId || task.id} · targeted test preflight passed`, details: { command } }));
            return { preflight: { ok: true, command } };
          } catch (error) {
            const diagnostic = String(error.stderr || error.stdout || error.message || 'test collection failed');
            const collectionOrSetup = /ERROR collecting|error during collection|at setup of|ImportError|ModuleNotFoundError|SyntaxError|fixture.*(error|failed)|Interrupted:.*collection/i.test(diagnostic);
            const kind = collectionOrSetup ? 'TEST_COLLECTION_OR_SETUP' : 'TEST_EXECUTION_OR_ASSERTION';
            updateRun(runId, run => pushEvent(run, { stage: 'TEST_PREFLIGHT', status: 'FAILED', taskId: task.id, message: `${task.displayId || task.id} · ${kind === 'TEST_COLLECTION_OR_SETUP' ? 'test collection/setup failed' : 'test execution/assertion failed'} before validation`, details: { command, error: diagnostic, kind } }));
            return { preflight: { ok: false, command, error: diagnostic, kind } };
          }
        }
      }
      return { preflight: { ok: true } };
    };

    const onTaskCompile = async ({ task, files = [] }) => {
      if (!files.length) return;
      updateRun(runId, run => {
        run.tasks = (run.tasks || []).map(item => item.id === task.id
          ? { ...item, pipeline: { ...(item.pipeline || {}), compile: { status: 'RUNNING', files } } }
          : item
        );
        pushEvent(run, { stage: 'COMPILE_BUILD', status: 'RUNNING', taskId: task.id, message: `${task.displayId || task.id} · compile check started after code materialization` });
      });
      const result = await compileOrBuildRepository(initial.repository, msg => {
        updateRun(runId, run => pushEvent(run, { stage: 'COMPILE_BUILD', status: 'RUNNING', taskId: task.id, message: `${task.displayId || task.id} · ${msg}` }));
      });
      updateRun(runId, run => {
        run.tasks = (run.tasks || []).map(item => item.id === task.id
          ? { ...item, pipeline: { ...(item.pipeline || {}), compile: { status: result.status === 'WARN' ? 'WARN' : 'COMPLETED', files, command: result.command, error: result.error || null } } }
          : item
        );
        pushEvent(run, {
          stage: 'COMPILE_BUILD',
          status: result.status === 'WARN' ? 'FAILED' : 'COMPLETED',
          taskId: task.id,
          message: `${task.displayId || task.id} · compile check ${result.status === 'WARN' ? 'warning' : 'passed'}`,
          details: { command: result.command, error: result.error || null }
        });
      });
    };

    const result = await runBuildPipeline(initial.repository, buildTargets, specifications, llmConfig, recordProgress, controller.signal, onTaskOutput, repairFeedback, onTaskCompile);
    if (isCancelled(runId)) return getRun(runId);

    await persistAgentRuns(runId, result.agents);

    const templates = await loadTaskTemplates();
    const templateById = new Map(templates.map(t => [t.id, t]));

    const updatedTasks = [];
    const missingFiles = [];

    for (const task of tasks) {
      // Preserve already-ACCEPTED tasks untouched across repair cycles
      if ((task.status === 'ACCEPTED' || task.status === 'VALIDATED') && tasksToBuild.length < tasks.length) {
        updatedTasks.push(task);
        continue;
      }
      const tpl = templateById.get(task.templateId || task.id);
      if (tpl && resolvedProvider === 'local-contract' && isFixtureRepo(initial.repository)) {
        const taskArtifacts = buildTaskArtifacts(initial, tpl);
        updatedTasks.push({
          ...task,
          solutionPath: tpl.solutionPath,
          testPath: tpl.testPath,
          baselinePath: tpl.baselinePath,
          mutantPath: tpl.mutantPath,
          implementationFiles: [tpl.solutionPath],
          testFiles: [tpl.testPath],
          pipeline: {
            ...(task.pipeline || {}),
            coding: { status: 'COMPLETED', fileCount: 1, files: [tpl.solutionPath] },
            testing: { status: 'COMPLETED', fileCount: 1, files: [tpl.testPath] }
          },
          artifacts: taskArtifacts,
          status: 'TESTING'
        });
      } else {
        const artifactRoot = path.join(DATA, 'artifacts', runId, task.id);
        fs.mkdirSync(artifactRoot, { recursive: true });
        const spec = task.specification || specifications.find(item => item.output.taskId === task.id)?.output;
        const implementation = result.coding?.output?.patches?.find(item => item.taskId === task.id) || null;
        const tests = result.testing?.output?.suites?.find(item => item.taskId === task.id) || null;

        // Materialize strictly per-task so each task owns ONLY its own implementationFiles and testFiles
        const taskRedirectMap = new Map();
        const liveTask = getRun(runId)?.tasks?.find(item => item.id === task.id);
        const liveCoding = liveTask?.buildOutputs?.coding;
        const liveTesting = liveTask?.buildOutputs?.testing;
        const taskImplFiles = liveCoding
          ? (liveCoding.acceptedFiles || [])
          : materializeAgentOutput(initial, implementation?.output || implementation, { protectPaths: originalFiles, onPolicyFix, redirectMap: taskRedirectMap });
        const taskTestFiles = liveTesting
          ? (liveTesting.acceptedFiles || [])
          : materializeAgentOutput(initial, tests?.output || tests, { protectPaths: originalFiles, onPolicyFix, isTestBatch: true, redirectMap: taskRedirectMap, implFiles: taskImplFiles });

        const taskArtifacts = [];
        for (const [name, value] of [
          ['task-specification.json', spec],
          ['reference-solution.json', implementation],
          ['test-suite.json', tests]
        ]) {
          const file = path.join(artifactRoot, name);
          const content = JSON.stringify(value || {}, null, 2);
          fs.writeFileSync(file, content);
          taskArtifacts.push({
            taskId: task.id,
            kind: name.replace('.json', ''),
            path: file,
            checksum: `sha256:${crypto.createHash('sha256').update(content).digest('hex')}`
          });
        }
        if (!taskImplFiles.length) missingFiles.push(task.id);
        updatedTasks.push({
          ...task,
          implementationFiles: taskImplFiles,
          testFiles: taskTestFiles,
          buildOutputs: liveTask?.buildOutputs || task.buildOutputs,
          pipeline: liveTask?.pipeline || task.pipeline,
          artifacts: taskArtifacts,
          status: taskImplFiles.length ? 'TESTING' : 'REPAIR_PENDING'
        });
      }
    }

    if (policyFixEvents.length) {
      updateRun(runId, run => {
        for (const ev of policyFixEvents) pushEvent(run, ev);
      });
    }

    // Compile / build the repository after materializing feature code so tests never run against uncompiled artifacts
    await compileOrBuildRepository(initial.repository, msg => {
      updateRun(runId, run => {
        pushEvent(run, { stage: 'COMPILE_BUILD', status: 'COMPLETED', message: msg });
      });
    });

    const updated = updateRun(runId, run => {
      run.tasks = updatedTasks;
      // Preserve a task-scoped repair target for Station 05. Validation must
      // not re-run stale failures from unrelated tasks after a single-task repair.
      run.validationTaskIds = initial.repairTaskIds?.length ? [...initial.repairTaskIds] : null;
      run.repairTaskIds = null;
      run.agents = [...(run.agents || []), ...result.agents];
      run.stage = 'TESTING';
      run.currentStation = 'BUILD';
      run.status = 'BUILD_READY';
      pushEvent(run, {
        stage: 'TESTING',
        status: 'COMPLETED',
        message: `Built artifacts for ${updatedTasks.length} task(s)`
      });
    });

    if (missingFiles.length) {
      const materialization = updatedTasks
        .filter(task => missingFiles.includes(task.id))
        .map(task => ({
          taskId: task.id,
          returnedFiles: task.buildOutputs?.coding?.returnedFiles || [],
          acceptedFiles: task.buildOutputs?.coding?.acceptedFiles || [],
          skippedFiles: task.buildOutputs?.coding?.skippedFiles || [],
          errors: task.buildOutputs?.coding?.errors || []
        }));
      const isDeterministicRoute = resolvedProvider === 'local-contract';
      return emitBlocker(runId, {
        station: 'BUILD',
        code: isDeterministicRoute ? 'OPERATOR_HANDOFF_REQUIRED' : 'EMPTY_IMPLEMENTATION',
        policyRule: isDeterministicRoute
          ? 'operator-handoff-v1 (local-deterministic-empty -> OPERATOR_HANDOFF_REQUIRED)'
          : 'failure-default-v1 (missingImplementation -> REPAIR_PENDING)',
        title: isDeterministicRoute
          ? 'Operator Build Handoff Required'
          : 'Solution Coder Returned No Materialized Files',
        cause: isDeterministicRoute
          ? `The local deterministic route returned no repository files for: ${missingFiles.join(', ')}. This route does not invent implementation code; provide complete implementation/test bundles through the operator handoff before validation can continue.`
          : `The coder returned ${materialization.reduce((sum, item) => sum + item.returnedFiles.length, 0)} file(s), but no accepted implementation files remained for: ${missingFiles.join(', ')}. Inspect the per-file skip reasons below.`,
        logs: JSON.stringify({ materialization }, null, 2).slice(0, 6000),
        allowedActions: isDeterministicRoute
          ? ['DISMISS_ALERT']
          : ['RETRY_STAGE', 'RESTART_FROM_SPECIFY', 'DISMISS_ALERT'],
        ...(isDeterministicRoute ? {
          handoff: {
            method: 'POST',
            endpoint: `/api/v1/factory-runs/${runId}/build/operator`,
            body: '{ "bundles": [{ "taskId": "TASK-001", "implementationFiles": [], "testFiles": [] }] }',
            instruction: 'Submit one complete implementationFiles/testFiles bundle for every approved task. The handoff writes files into this run workspace, compiles the repository, and resumes at Testing.'
          }
        } : {})
      });
    }

    return updated;
  } catch (error) {
    return handleStageFailure(runId, 'BUILD', error, {
      code: 'BUILD_FAILED',
      allowedActions: ['RETRY_STAGE', 'RESTART_FROM_SPECIFY', 'DISMISS_ALERT']
    });
  } finally {
    activeControllers.delete(runId);
  }
}

async function runValidateStage(runId) {
  const initial = getRun(runId);
  if (!initial || isCancelled(runId)) return initial;
  const allTasks = initial.tasks || [];
  const activeTasks = allTasks.filter(task => task.status !== 'QUARANTINED');
  const validationTaskIds = initial.validationTaskIds?.length ? new Set(initial.validationTaskIds) : null;
  const tasks = validationTaskIds ? activeTasks.filter(task => validationTaskIds.has(task.id)) : activeTasks;
  if (!tasks.length) {
    return emitBlocker(runId, {
      station: 'VALIDATE',
      code: 'NO_TASKS_TO_VALIDATE',
      title: 'No Tasks Available for Validation',
      cause: 'Build reference implementations and independent tests before entering the Validation Lab.',
      allowedActions: ['DISMISS_ALERT']
    });
  }
  const missingBuildOutput = tasks.filter(task => {
    const implementationFiles = task.implementationFiles || task.buildOutputs?.coding?.acceptedFiles || [];
    const testFiles = task.testFiles || task.buildOutputs?.testing?.acceptedFiles || [];
    return !implementationFiles.length || !testFiles.length;
  });
  if (missingBuildOutput.length) {
    const labels = missingBuildOutput.map(task => task.displayId || task.id).join(', ');
    updateRun(runId, run => {
      run.validationAttempt = {
        id: `validation-attempt-${runId}-${Date.now().toString(36)}`,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        status: 'NOT_STARTED',
        taskIds: tasks.map(task => task.id),
        tasks: Object.fromEntries(allTasks.map(task => [task.id, { status: 'NOT_RUN', checks: [], validationRunId: null }]))
      };
    });
    return emitBlocker(runId, {
      station: 'BUILD',
      code: 'BUILD_OUTPUT_MISSING',
      title: 'Build Output Missing',
      cause: `Cannot validate ${labels}: Solution Coder and Test Designer have not materialized both implementation and test files.`,
      taskId: missingBuildOutput[0].id,
      allowedActions: ['RESTART_FROM_BUILD', 'RETRY_STAGE', 'DISMISS_ALERT']
    });
  }

  const { validationProfile } = await loadPolicyBundle();
  const templates = await loadTaskTemplates();
  const templateById = new Map(templates.map(t => [t.id, t]));
  const validationAttemptId = `validation-attempt-${runId}-${Date.now().toString(36)}`;

  updateRun(runId, run => {
    run.status = 'RUNNING';
    run.stage = 'VALIDATING';
    run.currentStation = 'VALIDATE';
    run.activeBlocker = null;
    // A validation attempt is an isolated view of this execution.  Tasks that
    // are not part of a targeted retry must never look active because they
    // retained BUILD/TESTING state from an earlier attempt.
    run.validationAttempt = {
      id: validationAttemptId,
      startedAt: new Date().toISOString(),
      taskIds: tasks.map(task => task.id),
      tasks: Object.fromEntries((run.tasks || []).map(task => [task.id, {
        status: validationTaskIds && !validationTaskIds.has(task.id) ? 'NOT_RUN' : 'RUNNING',
        checks: [],
        validationRunId: null
      }]))
    };
    run.tasks = (run.tasks || []).map(t => validationTaskIds && !validationTaskIds.has(t.id) ? t : ({
      ...t,
      status: ['ACCEPTED', 'VALIDATED'].includes(t.status) ? t.status : 'VALIDATING',
      validation: { status: 'RUNNING', checks: [] },
      pipeline: { ...(t.pipeline || {}), validation: { status: 'RUNNING' } }
    }));
    pushEvent(run, {
      stage: 'VALIDATING',
      status: 'RUNNING',
      message: `Executing 6-gate deterministic validation (${validationProfile.name}) for ${tasks.length} task(s)`
    });
  });

  try {
    const allGeneratedTests = [...new Set(allTasks.flatMap(t => t.testFiles || []))];
    const validationResults = [];
    for (const task of tasks) {
      if (isCancelled(runId)) return getRun(runId);
      const tpl = templateById.get(task.templateId || task.id);
      const onGateComplete = (check, checksSoFar) => {
        updateRun(runId, run => {
          const gatesMap = Object.fromEntries(checksSoFar.map(c => [c.checkName, c.status]));
          run.tasks = (run.tasks || []).map(t => t.id === task.id
            ? { ...t, validation: { ...gatesMap, status: 'RUNNING', checks: checksSoFar } }
            : t
          );
          if (run.validationAttempt?.id === validationAttemptId) {
            run.validationAttempt.tasks[task.id] = {
              ...(run.validationAttempt.tasks[task.id] || {}),
              status: 'RUNNING',
              checks: checksSoFar,
              validationRunId: null
            };
          }
          pushEvent(run, {
            stage: 'VALIDATING',
            status: check.status === 'PASS' ? 'COMPLETED' : 'FAILED',
            message: `${task.displayId || task.id} · ${check.checkName}: ${check.status} (${((check.durationMs || 0) / 1000).toFixed(1)}s)`
          });
        });
      };
      const onDepLog = msg => {
        updateRun(runId, run => {
          pushEvent(run, { stage: 'DEPS_INSTALL', status: 'COMPLETED', message: msg });
        });
      };
      const validation = tpl && isFixtureRepo(initial.repository)
        ? await runTaskValidation(runId, tpl, validationProfile, initial.repository)
        : await runDynamicTaskValidation(runId, task, validationProfile, initial.repository, onGateComplete, allGeneratedTests, onDepLog);

      validationResults.push({ task, validation });
      updateRun(runId, run => {
        const gatesMap = Object.fromEntries(validation.checks.map(c => [c.checkName, c.status]));
        run.tasks = (run.tasks || []).map(t => t.id === task.id
          ? {
              ...t,
              validation: { ...gatesMap, status: validation.status, checks: validation.checks, validationRunId: validation.validationRunId },
              pipeline: { ...(t.pipeline || {}), validation: { status: validation.status, passedGates: validation.checks.filter(c => c.status === 'PASS').length, totalGates: validation.checks.length } }
            }
          : t
        );
        if (run.validationAttempt?.id === validationAttemptId) {
          run.validationAttempt.tasks[task.id] = {
            ...(run.validationAttempt.tasks[task.id] || {}),
            status: validation.status,
            checks: validation.checks,
            validationRunId: validation.validationRunId
          };
        }
        pushEvent(run, {
          stage: 'VALIDATING',
          status: validation.status === 'PASS' ? 'COMPLETED' : 'FAILED',
          message: `${task.displayId || task.id}: ${validation.checks.filter(c => c.status === 'PASS').length}/${validation.checks.length} task gates passed`
        });
      });
    }

    // 6th gate: Isolated Docker Harbor Oracle. Do not spend several minutes
    // building an Oracle image when task-level gates already prove the run is
    // invalid; the operator must repair/retry those tasks first.
    const taskGatesFailed = validationResults.some(result => result.validation.status !== 'PASS');
    updateRun(runId, run => {
      pushEvent(run, {
        stage: 'VALIDATING',
        status: 'RUNNING',
        message: taskGatesFailed
          ? 'Skipping Harbor Oracle because one or more task validation gates failed'
          : 'Running isolated Docker Harbor Oracle (non-root, --network none, bounded resources)'
      });
    });
    // Exclude test files from tasks that already failed their 5 task gates so Harbor Oracle can verify passing sibling tasks cleanly
    const passingTestSet = new Set(validationResults.filter(v => v.validation.status === 'PASS').flatMap(v => v.task.testFiles || []));
    const failingOnlyTests = [...new Set([
      validationResults
        .filter(v => v.validation.status !== 'PASS')
        .flatMap(v => v.task.testFiles || []),
      ...(validationTaskIds ? allTasks.filter(task => !validationTaskIds.has(task.id) && !['ACCEPTED', 'VALIDATED'].includes(task.status)).flatMap(task => task.testFiles || []) : [])
    ].filter(f => !passingTestSet.has(f)))];
    const oracle = taskGatesFailed
      ? { status: 'NOT_RUN', exitCode: null, command: 'docker build/run (skipped)', stdout: '', stderr: 'Skipped until task validation gates pass.', durationMs: 0 }
      : await runHarborOracle(initial.repository, runId, { ignoreTestFiles: failingOnlyTests });

    const validatedTasks = [];
    const failedGates = [];

    for (const { task, validation: initialValidation } of validationResults) {
      const complete = await appendOracleResult(runId, task, initialValidation, oracle);
      const gatesMap = Object.fromEntries(complete.checks.map(check => [check.checkName, check.status]));
      const passed = complete.status === 'PASS';
      const taskGatesPassed = initialValidation.status === 'PASS';
      const oracleOnlySkipped = taskGatesPassed && oracle.status === 'NOT_RUN';
      const firstFailed = oracleOnlySkipped
        ? null
        : complete.checks.find(c => c.status !== 'PASS');
      if (firstFailed) failedGates.push({ taskId: task.id, displayId: task.displayId || task.id, check: firstFailed });

      const status = passed ? 'ACCEPTED' : (oracleOnlySkipped ? 'VALIDATED' : 'REPAIR_PENDING');
      const stateId = await taskStateId(status);
      if (stateId) {
        await query(
          'UPDATE task_candidates SET state_id=$2, failure_reason=$3 WHERE task_id=$1',
          [`${runId}:${task.id}`, stateId, (passed || oracleOnlySkipped) ? null : `${firstFailed?.checkName || 'validation'} failed`]
        );
      }

      let taskRepairFeedback = null;
      if (!passed && !oracleOnlySkipped && firstFailed) {
        const rawOut = [firstFailed.stdout, firstFailed.stderr].filter(Boolean).join('\n');
        const chainMarker = 'During handling of the above exception, another exception occurred:';
        const focusedOut = rawOut.includes(chainMarker)
          ? rawOut.slice(rawOut.lastIndexOf(chainMarker) + chainMarker.length)
          : rawOut;
        const traceTail = focusedOut.slice(-1400);
        const failureClass = /ERROR collecting|at setup of|during collection|fixture/i.test(rawOut)
          ? 'TEST_COLLECTION_OR_SETUP'
          : 'TEST_EXECUTION_OR_ASSERTION';
        const repoRoot = initial.repository?.path ? path.resolve(initial.repository.path) : null;
        let testSnippet = '';
        if (repoRoot && (task.testFiles || [])[0]) {
          const tf = path.resolve(repoRoot, task.testFiles[0]);
          if (fs.existsSync(tf)) {
            try { testSnippet = `\nCurrent failing test file (${task.testFiles[0]}):\n${fs.readFileSync(tf, 'utf8').slice(0, 1400)}`; } catch { /* ignore */ }
          }
        }
        taskRepairFeedback = `Failure class: ${failureClass}\nGate "${firstFailed.checkName}" failed (exit ${firstFailed.exitCode ?? 1}):\n${traceTail}${testSnippet}`;
      }

      validatedTasks.push({
        ...task,
        status,
        failureReason: (passed || oracleOnlySkipped) ? null : `${firstFailed?.checkName || 'Validation gate'} failed (exit ${firstFailed?.exitCode ?? 1})`,
        repairFeedback: (passed || oracleOnlySkipped) ? null : taskRepairFeedback,
        validation: {
          ...gatesMap,
          status: complete.status,
          checks: complete.checks,
          validationRunId: complete.validationRunId
        },
        pipeline: {
          ...(getRun(runId)?.tasks?.find(item => item.id === task.id)?.pipeline || task.pipeline || {}),
          validation: { status: complete.status, passedGates: complete.checks.filter(c => c.status === 'PASS').length, totalGates: complete.checks.length }
        }
      });

      updateRun(runId, run => {
        if (run.validationAttempt?.id !== validationAttemptId) return;
        run.validationAttempt.tasks[task.id] = {
          ...(run.validationAttempt.tasks[task.id] || {}),
          status,
          checks: complete.checks,
          validationRunId: complete.validationRunId
        };
      });
    }

    const mergedTasks = allTasks.map(existing => validatedTasks.find(updatedTask => updatedTask.id === existing.id) || existing);
    if (!failedGates.length) {
      const staleFailure = mergedTasks.find(task => task.status === 'REPAIR_PENDING' && task.validation?.checks?.some(check => check.status !== 'PASS'));
      const staleCheck = staleFailure?.validation?.checks?.find(check => check.status !== 'PASS');
      if (staleFailure && staleCheck) failedGates.push({ taskId: staleFailure.id, displayId: staleFailure.displayId || staleFailure.id, check: staleCheck });
    }
    updateRun(runId, run => {
      if (run.validationAttempt?.id !== validationAttemptId) return;
      run.validationAttempt.finishedAt = new Date().toISOString();
      run.validationAttempt.status = failedGates.length || oracle.status !== 'PASS' ? 'FAILED' : 'COMPLETED';
    });
    const acceptedCount = mergedTasks.filter(t => t.status === 'ACCEPTED' || t.status === 'VALIDATED').length;
    const rejectedCount = mergedTasks.length - acceptedCount;

    const updated = updateRun(runId, run => {
      run.oracle = oracle;
      run.tasks = mergedTasks;
      run.accepted = acceptedCount;
      run.rejected = rejectedCount;
      run.validationProfile = validationProfile.name;
      run.currentStation = 'VALIDATE';
      run.stage = 'VALIDATING';
      run.status = rejectedCount === 0 && oracle.status === 'PASS' ? 'VALIDATED' : 'BLOCKED';
      pushEvent(run, {
        stage: 'VALIDATING',
        status: oracle.status === 'PASS' && rejectedCount === 0 ? 'COMPLETED' : 'FAILED',
        message: `Validation finished: ${acceptedCount}/${mergedTasks.length} accepted · Harbor Oracle ${oracle.status}${validationTaskIds ? ` · repaired ${[...validationTaskIds].join(', ')}` : ''}`
      });
    });

    if (failedGates.length > 0 || oracle.status !== 'PASS') {
      const primary = failedGates[0];
      const maxRepair = initial.maxRepairAttempts ?? 5;
      const attempts = Math.max(0, ...validatedTasks.map(t => t.retryAttempt || 0));
      const canRepair = attempts < maxRepair;
      const allowedActions = [
        ...(canRepair ? ['TRIGGER_REPAIR'] : []),
        'RETRY_STAGE',
        ...(acceptedCount > 0 ? ['QUARANTINE_AND_CONTINUE'] : []),
        'RESTART_FROM_BUILD',
        'DISMISS_ALERT'
      ];
      const summarizeError = raw => {
        const lines = String(raw || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const key = lines.find(l => /SyntaxError:|TypeError:|ReferenceError:|AssertionError:|FAIL\s+/.test(l)) || lines[0] || 'Docker Harbor Oracle container exited non-zero.';
        return key.slice(0, 240);
      };
      return emitBlocker(runId, {
        station: 'VALIDATE',
        code: oracle.status !== 'PASS' ? 'HARBOR_ORACLE_FAILED' : 'VALIDATION_GATE_FAILED',
        severity: canRepair ? 'REPAIR_REQUIRED' : 'BLOCKED',
        policyRule: `failure-default-v1 (repair ${attempts}/${maxRepair})`,
        title: oracle.status !== 'PASS'
          ? 'Harbor Oracle Verification Failed'
          : `Validation Gate Failed (${primary.displayId} · ${primary.check.checkName})`,
        cause: oracle.status !== 'PASS'
          ? summarizeError(oracle.stderr || oracle.stdout)
          : `${primary.check.checkName} failed (exit ${primary.check.exitCode}): ${summarizeError(primary.check.stderr || primary.check.stdout)}`,
        command: oracle.status !== 'PASS' ? oracle.command : primary.check.command,
        exitCode: oracle.status !== 'PASS' ? oracle.exitCode : primary.check.exitCode,
        logs: oracle.status !== 'PASS'
          ? [oracle.stdout, oracle.stderr].filter(Boolean).join('\n')
          : [primary.check.stdout, primary.check.stderr].filter(Boolean).join('\n'),
        taskId: primary?.taskId || null,
        allowedActions
      });
    }

    return updated;
  } catch (error) {
    return handleStageFailure(runId, 'VALIDATE', error, {
      code: 'VALIDATION_RUNTIME_ERROR',
      allowedActions: ['RETRY_STAGE', 'RESTART_FROM_BUILD', 'DISMISS_ALERT']
    });
  }
}

async function runPackageStage(runId) {
  const initial = getRun(runId);
  if (!initial || isCancelled(runId)) return initial;
  const acceptedTasks = (initial.tasks || []).filter(t => t.status === 'ACCEPTED' || t.status === 'VALIDATED');
  if (!acceptedTasks.length) {
    return emitBlocker(runId, {
      station: 'PACKAGE',
      code: 'NO_ACCEPTED_TASKS',
      policyRule: 'failure-default-v1 (packageFailure -> REJECT)',
      title: 'Cannot Build Harbor Package',
      cause: 'Zero tasks have passed validation. At least one accepted task is required to package.',
      allowedActions: ['RESTART_FROM_BUILD', 'DISMISS_ALERT']
    });
  }

  updateRun(runId, run => {
    run.status = 'RUNNING';
    run.stage = 'PACKAGING';
    run.currentStation = 'PACKAGE';
    run.activeBlocker = null;
    pushEvent(run, {
      stage: 'PACKAGING',
      status: 'RUNNING',
      message: `Building Harbor task package for ${acceptedTasks.length} accepted task(s)`
    });
  });

  try {
    ensureArtifactChecksums(initial);
    const pkg = buildPackage(initial, acceptedTasks);
    const runWithPkg = { ...initial, package: pkg };
    await persistPackageRecords(runWithPkg, acceptedTasks);

    return updateRun(runId, run => {
      run.package = pkg;
      run.artifacts = acceptedTasks.flatMap(t => t.artifacts || []);
      run.tasks = (run.tasks || []).map(task => acceptedTasks.some(item => item.id === task.id)
        ? { ...task, pipeline: { ...(task.pipeline || {}), packaging: { status: 'COMPLETED', packagePath: pkg.path } } }
        : task
      );
      run.status = 'PACKAGED';
      run.stage = 'PACKAGING';
      run.currentStation = 'PACKAGE';
      pushEvent(run, {
        stage: 'PACKAGING',
        status: 'COMPLETED',
        message: `Package created with ${acceptedTasks.length} task bundle(s) (${pkg.checksum.slice(0, 18)}…)`
      });
    });
  } catch (error) {
    return handleStageFailure(runId, 'PACKAGE', error, {
      code: 'PACKAGE_BUILD_FAILED',
      policyRule: 'failure-default-v1 (packageFailure -> REJECT)',
      allowedActions: ['RETRY_STAGE', 'DISMISS_ALERT']
    });
  }
}

async function runExportStage(runId) {
  const initial = getRun(runId);
  if (!initial || isCancelled(runId)) return initial;
  const target = initial.targetAccepted || 5;
  const acceptedCount = (initial.tasks || []).filter(t => t.status === 'ACCEPTED' || t.status === 'VALIDATED').length;
  const finalStatus = acceptedCount >= target && initial.oracle?.status === 'PASS' ? 'ACCEPTED' : 'PARTIAL';

  const stateId = await taskStateId(finalStatus === 'ACCEPTED' ? 'ACCEPTED' : 'QUARANTINED');
  if (stateId) {
    await query('UPDATE factory_runs SET state_id=$2, updated_at=NOW() WHERE run_id=$1', [runId, stateId]);
  }

  const updated = updateRun(runId, run => {
    run.accepted = acceptedCount;
    run.rejected = (run.tasks || []).length - acceptedCount;
    run.status = finalStatus;
    run.stage = 'COMPLETE';
    run.currentStation = 'EXPORT';
    run.activeBlocker = null;
    pushEvent(run, {
      stage: 'COMPLETE',
      status: finalStatus,
      message: finalStatus === 'ACCEPTED'
        ? `Factory run ACCEPTED: ${acceptedCount}/${target} tasks verified & exported`
        : `Factory run PARTIAL: ${acceptedCount}/${target} tasks accepted (below target policy)`
    });
  });

  // Automatically clean per-run Docker validation/oracle images & temp validation workspaces so disk usage stays bounded
  await cleanupDockerForRun(runId).catch(() => {});
  try {
    fs.rmSync(path.join(ROOT, 'data', 'validation-workspaces', runId.replace(/[^a-zA-Z0-9._-]/g, '_')), { recursive: true, force: true });
  } catch { /* non-fatal */ }

  notifyRunCompleted(updated);

  if (finalStatus === 'PARTIAL') {
    return emitBlocker(runId, {
      station: 'EXPORT',
      code: 'PARTIAL_ACCEPTANCE',
      severity: 'PARTIAL',
      policyRule: 'Non-Negotiable Rule #6 (< targetAccepted is PARTIAL, never ACCEPTED)',
      title: 'Partial Run Exported',
      cause: `Only ${acceptedCount} of ${target} target tasks were accepted. Harbor package was exported with partial status.`,
      allowedActions: ['DISMISS_ALERT']
    });
  }

  return updated;
}

async function handleStageFailure(runId, station, error, options = {}) {
  const message = error?.message || String(error || 'Unexpected stage error');
  const latest = getRun(runId);
  const inferredTaskId = options.taskId
    || message.match(/TASK-\d+/i)?.[0]
    || String(error?.stack || '').match(/TASK-\d+/i)?.[0]
    || null;
  const task = inferredTaskId && latest?.tasks?.find(item => item.id === inferredTaskId || item.displayId === inferredTaskId);
  const taskRepairable = Boolean(task && (task.retryAttempt || 0) < (latest.maxRepairAttempts ?? 5));
  if (station === 'BUILD' && taskRepairable) {
    updateRun(runId, run => {
      run.tasks = (run.tasks || []).map(item => item.id === task.id
        ? { ...item, status: 'REPAIR_PENDING', repairFeedback: message }
        : item
      );
    });
  }
  return emitBlocker(runId, {
    station,
    code: options.code || `${station}_FAILED`,
    severity: options.severity || 'BLOCKED',
    policyRule: options.policyRule || 'failure-default-v1',
    title: options.title || `${station} Stage Blocked`,
    cause: message,
    command: error?.command || null,
    exitCode: typeof error?.code === 'number' ? error.code : null,
    logs: [error?.stdout, error?.stderr, error?.stack].filter(Boolean).join('\n') || message,
    taskId: taskRepairable ? task.id : (options.taskId || null),
    allowedActions: taskRepairable
      ? [...new Set([...(options.allowedActions || ['RETRY_STAGE', 'DISMISS_ALERT']), 'TRIGGER_TASK_REPAIR'])]
      : (options.allowedActions || ['RETRY_STAGE', 'DISMISS_ALERT'])
  });
}

// ============================================================================
// UNIFIED ADVANCE, MODE SWITCHING & RECOVERY
// ============================================================================

async function runStageById(runId, stationId, llmOverride = {}) {
  // Keep the database parent in sync with the UI run record before any stage
  // writes artifacts, candidates, specifications, or packages.
  await ensureFactoryRun(getRun(runId));
  switch (stationId) {
    case 'DISCOVERY': return runDiscoveryStage(runId, llmOverride);
    case 'SPECIFY': return runSpecifyStage(runId, llmOverride);
    case 'BUILD': return runBuildStage(runId, llmOverride);
    case 'VALIDATE': return runValidateStage(runId);
    case 'PACKAGE': return runPackageStage(runId);
    case 'EXPORT': return runExportStage(runId);
    default: throw new Error(`Unsupported station: ${stationId}`);
  }
}

// Terminal/operator entry point for the same canonical validation engine used
// by the browser. It only selects the scope; it does not create a second
// validation implementation.
async function runValidationFromTerminal(runId, { taskId = null } = {}) {
  const run = getRun(runId);
  if (!run) throw new Error(`Run not found: ${runId}`);
  if (run.machine?.isRunning || run.status === 'RUNNING') {
    throw new Error(`Run ${runId} is already running`);
  }
  const selected = taskId
    ? (run.tasks || []).find(task => task.id === taskId || task.displayId === taskId)
    : null;
  if (taskId && !selected) throw new Error(`Task not found: ${taskId}`);
  updateRun(runId, current => {
    current.validationTaskIds = selected ? [selected.id] : null;
    current.activeBlocker = null;
    current.failureReason = null;
    pushEvent(current, {
      stage: 'VALIDATING',
      status: 'RUNNING',
      message: `Terminal validation requested${selected ? ` for ${selected.displayId || selected.id}` : ' for all tasks'}`
    });
  });
  return runStageById(runId, 'VALIDATE', run.llm || {});
}

async function executeAutoPilotFrom(runId, startStation, llmOverride = {}) {
  const startIdx = STATION_IDS.indexOf(startStation);
  if (startIdx < 0) throw new Error(`Invalid station: ${startStation}`);

  let latest = getRun(runId);
  for (let idx = startIdx; idx < STATION_IDS.length; idx++) {
    if (!latest || isCancelled(runId)) break;
    const stationId = STATION_IDS[idx];
    latest = await runStageById(runId, stationId, llmOverride);
    if (!latest) break;
    // Bounded Auto-Pilot Self-Healing Loop: when Stage 05 (VALIDATE) fails with
    // REPAIR_REQUIRED in auto_pilot mode, automatically route ONLY the failing
    // task(s) back to Stage 04 (BUILD) within the retry budget, preserving all
    // already-VALIDATED tasks. Step-by-Step mode still pauses manually.
    if (
      stationId === 'VALIDATE' &&
      latest.executionMode !== 'step_by_step' &&
      latest.status === 'BLOCKED' &&
      latest.activeBlocker?.severity === 'REPAIR_REQUIRED'
    ) {
      const maxAutoRepairs = Math.max(0, Math.min(latest.maxRepairAttempts ?? 2, 2));
      const failingTasks = (latest.tasks || []).filter(t => !['ACCEPTED', 'VALIDATED'].includes(t.status));
      const maxRetriesUsed = failingTasks.reduce((m, t) => Math.max(m, t.retryAttempt || 0), 0);
      if (failingTasks.length > 0 && maxRetriesUsed < maxAutoRepairs) {
        const llm = resolveRunLlm(runId, llmOverride || {}, latest.llm || {});
        const prevBlocker = latest.activeBlocker;
        const feedback = prevBlocker ? `${prevBlocker.title}: ${prevBlocker.cause}` : (latest.failureReason || '');
        const failedIds = failingTasks.map(t => t.displayId || t.id).join(', ');
        latest = updateRun(runId, r => {
          r.llm = { ...(r.llm || {}), ...publicLlmConfig(llm) };
          r.activeBlocker = null;
          r.status = 'RUNNING';
          r.stage = 'BUILD';
          r.currentStation = 'BUILD';
          r.repairFeedback = feedback;
          r.tasks = (r.tasks || []).map(t =>
            ['ACCEPTED', 'VALIDATED'].includes(t.status)
              ? t
              : { ...t, retryAttempt: (t.retryAttempt || 0) + 1, status: 'REPAIR_PENDING' }
          );
          pushEvent(r, {
            stage: 'BUILD',
            status: 'RUNNING',
            message: `Auto-Pilot self-healing (round ${maxRetriesUsed + 1}/${maxAutoRepairs}): routing ${failedIds} back to 04 Build · ${llm.model}`,
            details: { provider: resolveProvider(llm), model: llm.model, failedTasks: failedIds }
          });
        });
        idx = STATION_IDS.indexOf('BUILD') - 1;
        continue;
      }
    }
    // Pause on human-in-the-loop approval or any remaining blocker/failure
    if (latest.status === 'AWAITING_APPROVAL' || latest.status === 'BLOCKED' || latest.status === 'FAILED' || latest.status === 'CANCELLED') {
      break;
    }
    // Re-read executionMode in case user toggled to Step-by-Step mid-run
    if (latest.executionMode === 'step_by_step') {
      break;
    }
  }
  return getRun(runId);
}

async function advance(runId, options = {}) {
  const run = getRun(runId);
  if (!run) throw new Error('Run not found');
  if (run.status === 'RUNNING') return run;

  const llm = resolveRunLlm(runId, options.llm || {}, run.llm || {});
  const station = run.machine.currentStation;
  let targetStation = null;

  if (station === 'INTAKE') targetStation = 'DISCOVERY';
  else if (station === 'DISCOVERY') targetStation = 'SPECIFY';
  else if (station === 'SPECIFY') targetStation = run.status === 'READY_FOR_CODING' ? 'BUILD' : 'SPECIFY';
  else if (station === 'BUILD') targetStation = run.status === 'BUILD_READY' ? 'VALIDATE' : 'BUILD';
  else if (station === 'VALIDATE') targetStation = run.status === 'VALIDATED' ? 'PACKAGE' : 'VALIDATE';
  else if (station === 'PACKAGE') targetStation = run.status === 'PACKAGED' ? 'EXPORT' : 'PACKAGE';
  else return run;

  const mode = options.executionMode || run.executionMode || 'auto_pilot';

  if (mode === 'auto_pilot') {
    executeAutoPilotFrom(runId, targetStation, llm).catch(err => handleStageFailure(runId, targetStation, err));
  } else {
    runStageById(runId, targetStation, llm).catch(err => handleStageFailure(runId, targetStation, err));
  }

  await new Promise(resolve => setImmediate(resolve));
  return getRun(runId);
}

function setExecutionMode(runId, executionMode) {
  if (!['auto_pilot', 'step_by_step'].includes(executionMode)) {
    throw new Error('executionMode must be auto_pilot or step_by_step');
  }
  const updated = updateRun(runId, run => {
    run.executionMode = executionMode;
    pushEvent(run, {
      stage: run.currentStation || run.stage || 'INTAKE',
      status: 'INFO',
      message: `Execution mode switched to ${executionMode === 'auto_pilot' ? 'Auto-Pilot' : 'Step-by-Step'}`
    });
  });
  if (!updated) throw new Error('Run not found');
  return updated;
}

async function recover(runId, action, payload = {}) {
  const run = getRun(runId);
  if (!run) throw new Error('Run not found');

  if (action === 'DISMISS_ALERT') {
    return updateRun(runId, r => {
      if (r.activeBlocker) r.activeBlocker.dismissed = true;
    });
  }

  if (action === 'RETRY_STAGE') {
    const station = payload.station || run.activeBlocker?.station || run.machine.currentStation;
    const llm = resolveRunLlm(runId, payload.llm || {}, run.llm || {});
    if (station === 'INTAKE') {
      const baseline = await runBaseline(run.repository);
      return updateRun(runId, r => {
        r.llm = { ...(r.llm || {}), ...publicLlmConfig(llm) };
        r.repository.baseline = baseline;
        if (baseline.status === 'PASS') {
          r.activeBlocker = null;
          r.status = 'READY';
          r.stage = 'INTAKE';
          pushEvent(r, { stage: 'INTAKE', status: 'COMPLETED', message: `Baseline retry passed: ${baseline.command}` });
        } else {
          r.activeBlocker = null;
          r.status = 'READY';
          r.stage = 'INTAKE';
          pushEvent(r, { stage: 'INTAKE', status: 'WARNING', message: `Baseline retry did not pass; continuing without an intake gate: ${baseline.command}` });
        }
      });
    }
    const runner = run.executionMode !== 'step_by_step'
      ? executeAutoPilotFrom(runId, station, llm)
      : runStageById(runId, station, llm);
    runner.catch(err => handleStageFailure(runId, station, err));
    await new Promise(resolve => setImmediate(resolve));
    return getRun(runId);
  }

  if (action === 'TRIGGER_REPAIR') {
    const maxRepair = run.maxRepairAttempts ?? 5;
    const llm = resolveRunLlm(runId, payload.llm || {}, run.llm || {});
    const prevBlocker = run.activeBlocker;
    const feedback = prevBlocker ? `${prevBlocker.title}: ${prevBlocker.cause}` : (run.failureReason || '');
    updateRun(runId, r => {
      r.llm = { ...(r.llm || {}), ...publicLlmConfig(llm) };
      r.activeBlocker = null;
      r.repairFeedback = feedback;
      r.tasks = (r.tasks || []).map(t => ['ACCEPTED', 'VALIDATED'].includes(t.status) ? t : { ...t, retryAttempt: (t.retryAttempt || 0) + 1, status: 'REPAIR_PENDING' });
      pushEvent(r, { stage: 'BUILD', status: 'RUNNING', message: `Policy repair triggered (limit ${maxRepair}) with diagnostic feedback · ${llm.model}` , details: { provider: resolveProvider(llm), model: llm.model } });
    });
    const runner = run.executionMode !== 'step_by_step'
      ? executeAutoPilotFrom(runId, 'BUILD', llm)
      : runStageById(runId, 'BUILD', llm);
    runner.catch(err => handleStageFailure(runId, 'BUILD', err));
    await new Promise(resolve => setImmediate(resolve));
    return getRun(runId);
  }

  if (action === 'TRIGGER_TASK_REPAIR') {
    const taskId = String(payload.taskId || '').trim();
    const task = (run.tasks || []).find(item => item.id === taskId || item.displayId === taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.status === 'ACCEPTED' || task.status === 'VALIDATED') throw new Error(`${task.displayId || task.id} is already accepted`);
    const maxRepair = run.maxRepairAttempts ?? 5;
    if ((task.retryAttempt || 0) >= maxRepair) throw new Error(`${task.displayId || task.id} has reached the repair limit`);
    const llm = resolveRunLlm(runId, payload.llm || {}, run.llm || {});
    updateRun(runId, r => {
      r.llm = { ...(r.llm || {}), ...publicLlmConfig(llm) };
      r.activeBlocker = null;
      r.failureReason = null;
      r.repairFeedback = '';
      r.repairTaskIds = [task.id];
      r.status = 'RUNNING';
      r.stage = 'CODING';
      r.currentStation = 'BUILD';
      r.tasks = (r.tasks || []).map(item => item.id === task.id
        ? {
            ...item,
            retryAttempt: (item.retryAttempt || 0) + 1,
            status: 'REPAIR_PENDING',
            pipeline: { ...(item.pipeline || {}), coding: { status: 'RUNNING' }, testing: { status: 'PENDING' } }
          }
        : item
      );
      pushEvent(r, { stage: 'BUILD', status: 'RUNNING', taskId: task.id, message: `Task-scoped repair started for ${task.displayId || task.id} · ${llm.model}`, details: { provider: resolveProvider(llm), model: llm.model } });
    });
    const runner = run.executionMode !== 'step_by_step'
      ? executeAutoPilotFrom(runId, 'BUILD', llm)
      : runStageById(runId, 'BUILD', llm);
    runner.catch(err => handleStageFailure(runId, 'BUILD', err));
    await new Promise(resolve => setImmediate(resolve));
    return getRun(runId);
  }

  if (action === 'RESTART_FROM_SPECIFY' || action === 'RESTART_FROM_BUILD' || action === 'RESTART_FROM_STAGE') {
    const station = action === 'RESTART_FROM_SPECIFY' ? 'SPECIFY' : action === 'RESTART_FROM_BUILD' ? 'BUILD' : (payload.station || 'BUILD');
    const llm = resolveRunLlm(runId, payload.llm || {}, run.llm || {});
    updateRun(runId, r => {
      r.llm = { ...(r.llm || {}), ...publicLlmConfig(llm) };
      r.activeBlocker = null;
      r.failureReason = null;
      r.package = null;
      r.resumeAttempts = [...(r.resumeAttempts || []), { stage: station, at: new Date().toISOString() }];
      pushEvent(r, { stage: station, status: 'RUNNING', message: `Orchestrator restarting run from ${station} · ${llm.model}`, details: { provider: resolveProvider(llm), model: llm.model } });
    });
    const runner = run.executionMode !== 'step_by_step'
      ? executeAutoPilotFrom(runId, station, llm)
      : runStageById(runId, station, llm);
    runner.catch(err => handleStageFailure(runId, station, err));
    await new Promise(resolve => setImmediate(resolve));
    return getRun(runId);
  }

  if (action === 'QUARANTINE_AND_CONTINUE') {
    updateRun(runId, r => {
      r.activeBlocker = null;
      r.tasks = (r.tasks || []).map(t => (t.status === 'ACCEPTED' || t.status === 'VALIDATED') ? t : { ...t, status: 'QUARANTINED' });
      r.accepted = r.tasks.filter(t => t.status === 'ACCEPTED' || t.status === 'VALIDATED').length;
      r.rejected = r.tasks.length - r.accepted;
      r.status = 'VALIDATED';
      pushEvent(r, { stage: 'VALIDATE', status: 'COMPLETED', message: `Quarantined failing tasks; continuing to PACKAGE with ${r.accepted} accepted task(s)` });
    });
    const runner = run.executionMode !== 'step_by_step'
      ? executeAutoPilotFrom(runId, 'PACKAGE', run.llm || {})
      : runStageById(runId, 'PACKAGE', run.llm || {});
    runner.catch(err => handleStageFailure(runId, 'PACKAGE', err));
    await new Promise(resolve => setImmediate(resolve));
    return getRun(runId);
  }

  throw new Error(`Unsupported recovery action: ${action}`);
}

async function cancelRun(runId) {
  const controller = activeControllers.get(runId);
  if (controller) controller.abort();
  const stateId = await taskStateId('CANCELLED');
  if (stateId) {
    await query('UPDATE factory_runs SET state_id=$2, updated_at=NOW() WHERE run_id=$1', [runId, stateId]);
  }
  const updated = updateRun(runId, run => {
    run.status = 'CANCELLED';
    run.stage = 'CANCELLED';
    if (run.activeBlocker) run.activeBlocker.dismissed = true;
    pushEvent(run, { stage: 'CANCELLED', status: 'CANCELLED', message: 'Run cancelled by operator' });
  });
  if (!updated) throw new Error(`Run ${runId} not found`);
  return updated;
}

async function cleanupRunDocker(runId, { confirmed = false } = {}) {
  const run = getRun(runId);
  if (!run) throw new Error(`Run ${runId} not found`);
  if (!confirmed) throw new Error('Docker cleanup requires explicit operator confirmation');
  if (run.machine?.isRunning || run.status === 'RUNNING') {
    throw new Error('Cannot clean Docker resources while the run is still running');
  }
  const result = await cleanupDockerForRun(runId);
  return updateRun(runId, current => {
    current.dockerCleanup = { ...result, status: 'COMPLETED', at: new Date().toISOString() };
    pushEvent(current, {
      stage: 'CLEANUP', status: 'COMPLETED',
      message: `Removed ${result.removed.length} run-scoped Docker image${result.removed.length === 1 ? '' : 's'}; ${result.missing.length} already absent`
    });
  });
}

async function diagnoseActiveBlocker(runId, { force = false } = {}) {
  const run = getRun(runId);
  if (!run) throw new Error('Run not found');
  const blocker = run.activeBlocker;
  if (!blocker) return run;
  if (blocker.diagnosis && !force) return run;

  const diagnosis = await diagnoseBlocker(blocker, run.repository || {}, resolveRunLlm(runId, {}, run.llm || {}));
  return updateRun(runId, r => {
    if (r.activeBlocker && r.activeBlocker.id === blocker.id) {
      r.activeBlocker.diagnosis = { ...diagnosis, generatedAt: new Date().toISOString() };
    }
    const existing = (r.alerts || []).find(a => a.id === blocker.id);
    if (existing) existing.diagnosis = { ...diagnosis, generatedAt: new Date().toISOString() };
  });
}

async function promoteBackupProposal(runId, failedTaskId, backupProposalId) {
  const existing = getRun(runId);
  if (!existing) throw new Error('Run not found');
  const proposal = (existing.proposals || []).find(p => p.id === backupProposalId);
  if (!proposal) throw new Error(`Backup proposal not found: ${backupProposalId}`);
  const failedTask = (existing.tasks || []).find(t => t.id === failedTaskId || t.displayId === failedTaskId);
  if (!failedTask) throw new Error(`Failed task not found: ${failedTaskId}`);

  // Remove any generated workspace files belonging solely to the quarantined task so they cannot interfere with the replacement
  const repoRoot = existing.repository?.path ? path.resolve(existing.repository.path) : null;
  if (repoRoot) {
    const otherTaskFiles = new Set(
      (existing.tasks || [])
        .filter(t => t.id !== failedTask.id && t.status !== 'QUARANTINED')
        .flatMap(t => [...(t.implementationFiles || []), ...(t.testFiles || [])])
    );
    for (const rel of [...(failedTask.implementationFiles || []), ...(failedTask.testFiles || [])]) {
      if (otherTaskFiles.has(rel)) continue;
      const full = path.resolve(repoRoot, rel);
      if (full.startsWith(`${repoRoot}${path.sep}`) && fs.existsSync(full)) {
        try { fs.rmSync(full, { force: true }); } catch { /* ignore */ }
      }
    }
  }

  await query('UPDATE discovery_proposals SET state=$1 WHERE run_id=$2 AND proposal_id=$3', ['APPROVED', runId, proposal.id]).catch(() => {});
  const quarantineStateId = await taskStateId('QUARANTINED').catch(() => null);
  if (quarantineStateId) {
    await query('UPDATE task_candidates SET state_id=$2, failure_reason=$3 WHERE task_id=$1', [
      `${runId}:${failedTask.id}`,
      quarantineStateId,
      `Quarantined and replaced by backup proposal ${proposal.id}`
    ]).catch(() => {});
  }

  const nextNum = (existing.tasks || []).length + 1;
  const newTaskId = `TASK-${String(nextNum).padStart(3, '0')}`;
  const promotedTask = {
    id: newTaskId,
    displayId: newTaskId,
    runId,
    proposalId: proposal.id,
    templateId: proposal.templateId || null,
    family: proposal.family,
    difficulty: proposal.difficulty,
    title: proposal.title,
    summary: proposal.summary,
    requirements: proposal.requirements || [],
    checks: proposal.checks || [],
    sourceFiles: proposal.sourceFiles || [],
    solutionPath: proposal.solutionPath || null,
    testPath: proposal.testPath || null,
    baselinePath: proposal.baselinePath || null,
    mutantPath: proposal.mutantPath || null,
    promotedFrom: failedTask.id,
    status: 'PROPOSED'
  };

  const { policy } = await loadPolicyBundle();
  await persistTaskCandidates(runId, [promotedTask], Math.max(nextNum, policy.config_json.candidateBudget || nextNum)).catch(() => {});

  const updated = updateRun(runId, run => {
    run.proposals = (run.proposals || []).map(p => p.id === proposal.id ? { ...p, state: 'APPROVED' } : p);
    run.tasks = [
      ...(run.tasks || []).map(t => t.id === failedTask.id ? { ...t, status: 'QUARANTINED', replacedBy: newTaskId } : t),
      promotedTask
    ];
    run.activeBlocker = null;
    run.failureReason = null;
    pushEvent(run, {
      stage: 'DISCOVERY',
      status: 'INFO',
      taskId: newTaskId,
      message: `Quarantined ${failedTask.displayId || failedTask.id} and promoted backup candidate ${newTaskId} (${promotedTask.family}): ${promotedTask.title}`
    });
  });

  return { run: updated, promotedTask };
}

module.exports = {
  STATIONS,
  STATION_IDS,
  computeMachineState,
  enrichRun,
  listRuns,
  getRun,
  startRun,
  decideProposals,
  promoteBackupProposal,
  seedOperatorProposals,
  seedOperatorBuild,
  advance,
  runStageById,
  updateRun,
  runValidationFromTerminal,
  setExecutionMode,
  recover,
  diagnoseActiveBlocker,
  cancelRun,
  cleanupRunDocker,
  createBlocker,
  emitBlocker
};
