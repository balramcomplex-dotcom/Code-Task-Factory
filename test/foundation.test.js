const test = require('node:test'); const assert = require('node:assert/strict'); const factory = require('../src/factory');
test('factory loads the configured mixed-difficulty catalog from PostgreSQL', async () => { const tasks = await factory.loadTaskTemplates(); assert.equal(tasks.length, 5); assert.deepEqual(tasks.reduce((counts, task) => { counts[task.difficulty] = (counts[task.difficulty] || 0) + 1; return counts; }, {}), { easy: 2, medium: 2, hard: 1 }); });
test('each database task produces deterministic validation evidence', async () => { const tasks = await factory.loadTaskTemplates(); for (const task of tasks) { const result = factory.checksFor(task); assert.equal(result.passed, true); assert.equal(result.checks.length, 3); } });
test('manifest is Harbor-shaped and acceptance is explicit', async () => { const tasks = await factory.loadTaskTemplates(); const manifest = factory.manifestFor(tasks.find(task => task.difficulty === 'hard')); assert.equal(manifest.schemaVersion, 'harbor.task/v1'); assert.equal(manifest.status, 'ACCEPTED'); assert.equal(manifest.difficulty, 'hard'); });
test('repository profile pins a reproducible local baseline', () => { const profile = factory.repoProfile(); assert.equal(profile.baseline, 'verified'); assert.equal(profile.sourceCommit, 'fixture-baseline-001'); assert.ok(profile.path.endsWith('fixture-repo')); });

const orchestrator = require('../src/orchestrator');

test('orchestrator computes 7-station state machine with auto_pilot default', () => {
  const sampleRun = {
    id: 'run-test-sm',
    status: 'AWAITING_APPROVAL',
    stage: 'AWAITING_APPROVAL',
    currentStation: 'DISCOVERY',
    repository: { source: 'fixture-repo', sourceCommit: 'abc12345', baseline: { status: 'PASS' } },
    proposals: [
      { id: 'p1', difficulty: 'easy', state: 'APPROVED' },
      { id: 'p2', difficulty: 'hard', state: 'PROPOSED' }
    ],
    tasks: [{ id: 'TASK-001', status: 'PROPOSED' }],
    targetAccepted: 5
  };
  const machine = orchestrator.computeMachineState(sampleRun);
  assert.equal(machine.executionMode, 'auto_pilot');
  assert.equal(machine.currentStation, 'DISCOVERY');
  assert.equal(machine.stations.length, 7);
  assert.equal(machine.stations[0].status, 'PASSED');
  assert.equal(machine.stations[1].status, 'ACTION_REQUIRED');
  assert.equal(machine.stations[2].status, 'LOCKED');
  assert.equal(machine.canAdvance, true);
});

test('orchestrator creates structured blocker alerts with policy & recovery actions', () => {
  const blocker = orchestrator.createBlocker({
    station: 'VALIDATE',
    code: 'VALIDATION_GATE_FAILED',
    severity: 'REPAIR_REQUIRED',
    title: 'Mutation Sensitivity Failed',
    cause: 'Tests passed on mutant',
    command: 'node src/task-validation.js --check mutation',
    exitCode: 1,
    logs: 'AssertionError: expected mutant to fail',
    allowedActions: ['TRIGGER_REPAIR', 'QUARANTINE_AND_CONTINUE', 'DISMISS_ALERT']
  });
  assert.equal(blocker.station, 'VALIDATE');
  assert.equal(blocker.severity, 'REPAIR_REQUIRED');
  assert.equal(blocker.exitCode, 1);
  assert.equal(blocker.dismissed, false);
  assert.deepEqual(blocker.allowedActions, ['TRIGGER_REPAIR', 'QUARANTINE_AND_CONTINUE', 'DISMISS_ALERT']);
});

const { detectEcosystem } = require('../src/repository-intake');

test('repository intake detects Node ecosystem and orchestrator does not deadlock step-by-step on baseline warning', () => {
  const eco = detectEcosystem(require('node:path').join(__dirname, '..', 'fixture-repo'));
  assert.equal(eco.language, 'javascript');
  assert.deepEqual(eco.testCommands, ['npm test']);

  const warnRun = {
    id: 'run-warn-sm',
    status: 'READY',
    stage: 'INTAKE',
    currentStation: 'INTAKE',
    executionMode: 'step_by_step',
    repository: { source: 'pallets/click', sourceCommit: 'deadbeef', baseline: { status: 'FAIL' } },
    proposals: [],
    tasks: [],
    targetAccepted: 5
  };
  const machine = orchestrator.computeMachineState(warnRun);
  assert.equal(machine.stations[0].summary, 'Baseline WARN');
  assert.equal(machine.canAdvance, true);
});

const { selectDistinctProposals, pickBackupProposal } = require('../scripts/run-factory');

test('backup-candidate promotion selects diverse primary proposals and promotes distinct family backup', () => {
  const pool = [
    { id: 'p1', family: 'ParamType', title: 'FuzzyChoice' },
    { id: 'p2', family: 'Command', title: 'JsonOutput' },
    { id: 'p3', family: 'Group', title: 'MenuGroup' },
    { id: 'p4', family: 'Parameter', title: 'EnvFile' },
    { id: 'p5', family: 'Termui', title: 'ProgressEta' },
    { id: 'p6', family: 'ParamType', title: 'DurationType' },
    { id: 'p7', family: 'Formatting', title: 'MarkdownHelp' }
  ];
  const primary = selectDistinctProposals(pool, 5);
  assert.equal(primary.length, 5);
  const backups = pool.filter(p => !primary.some(x => x.id === p.id));
  assert.equal(backups.length, 2);

  // When Group (p3) fails, pickBackupProposal prefers Formatting (p7) over duplicate ParamType (p6)
  const accepted = primary.filter(p => p.id !== 'p3');
  const promoted = pickBackupProposal(backups, accepted);
  assert.equal(promoted.id, 'p7');
  assert.equal(backups.length, 1);
});
