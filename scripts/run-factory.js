#!/usr/bin/env node
require('dotenv').config();
const orchestrator = require('../src/orchestrator');

function parseArgs(argv) {
  const opts = {
    repo: 'https://github.com/pallets/click.git',
    commit: '08b803cf32ceb2ae6a772c62d5da42757a897d44',
    count: 5,
    provider: process.env.LLM_PROVIDER || (process.env.GEMINI_LLM_KEY ? 'gemini' : 'ollama'),
    model: process.env.GEMINI_MODEL || 'gemini-3.5-flash',
    difficulty: 'mixed',
    maxRepairs: 3
  };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--repo' && argv[i + 1]) opts.repo = argv[++i];
    else if ((arg === '--commit' || arg === '--ref') && argv[i + 1]) opts.commit = argv[++i];
    else if (arg === '--count' && argv[i + 1]) opts.count = Number(argv[++i]);
    else if (arg === '--provider' && argv[i + 1]) opts.provider = argv[++i];
    else if (arg === '--model' && argv[i + 1]) opts.model = argv[++i];
    else if (arg === '--difficulty' && argv[i + 1]) opts.difficulty = argv[++i];
    else if (arg === '--max-repairs' && argv[i + 1]) opts.maxRepairs = Number(argv[++i]);
  }
  return opts;
}

function selectDistinctProposals(proposals, count) {
  const selected = [];
  const usedFamilies = new Set();
  const usedTitles = new Set();
  // Pass 1: maximize distinct task families
  for (const p of proposals) {
    if (selected.length >= count) break;
    const fam = String(p.family || '').toLowerCase();
    const titleKey = String(p.title || '').toLowerCase();
    if (!usedFamilies.has(fam) && !usedTitles.has(titleKey)) {
      selected.push(p);
      usedFamilies.add(fam);
      usedTitles.add(titleKey);
    }
  }
  // Pass 2: fill up to count with remaining distinct proposals
  for (const p of proposals) {
    if (selected.length >= count) break;
    if (!selected.some(s => s.id === p.id)) {
      selected.push(p);
    }
  }
  return selected;
}

function pickBackupProposal(backupPool, acceptedTasks) {
  if (!backupPool.length) return null;
  const acceptedFamilies = new Set((acceptedTasks || []).map(t => String(t.family || '').toLowerCase()));
  const diverseIdx = backupPool.findIndex(p => !acceptedFamilies.has(String(p.family || '').toLowerCase()));
  const idx = diverseIdx >= 0 ? diverseIdx : 0;
  return backupPool.splice(idx, 1)[0];
}

async function main() {
  const opts = parseArgs(process.argv);
  const isTrack1 = /github\.com\/(pallets\/click|colinhacks\/zod|open-source-parsers\/jsoncpp)(?:\.git)?\/?$/i.test(opts.repo);
  console.log(`\n=== FORGE Automated Coding Task Factory ===`);
  console.log(`Repository : ${opts.repo}`);
  console.log(`Commit/Ref : ${opts.commit}`);
  console.log(`Track      : ${isTrack1 ? 'track1' : 'local'} (target=${opts.count} tasks)`);
  console.log(`LLM        : ${opts.provider} · ${opts.model}\n`);

  // Station 01: INTAKE (step_by_step so CLI drives every transition deterministically)
  console.log(`[01 · INTAKE] Cloning repository, running static profiler & baseline test suite...`);
  let run = await orchestrator.startRun({
    track: isTrack1 ? 'track1' : 'local',
    repository_url: opts.repo,
    ref: opts.commit,
    targetAccepted: opts.count,
    difficultyMode: opts.difficulty,
    executionMode: 'step_by_step',
    llm: {
      provider: opts.provider,
      model: opts.model,
      apiKey: process.env.GEMINI_LLM_KEY || ''
    }
  });
  const runId = run.id;
  console.log(`  -> Run ID: ${runId} · Commit: ${run.repository?.sourceCommit} · Baseline: ${run.repository?.baseline?.status}`);
  if (run.status === 'BLOCKED' || run.status === 'FAILED') {
    throw new Error(`Intake blocked: ${run.activeBlocker?.cause || run.failureReason}`);
  }

  // Station 02: DISCOVERY
  console.log(`[02 · DISCOVERY] Running Repo Analyst & Task Planner...`);
  run = await orchestrator.runStageById(runId, 'DISCOVERY', { provider: opts.provider, model: opts.model, apiKey: process.env.GEMINI_LLM_KEY || '' });
  if (run.status === 'BLOCKED' || run.status === 'FAILED') {
    throw new Error(`Discovery blocked: ${run.activeBlocker?.cause || run.failureReason}`);
  }
  const proposals = run.proposals || [];
  console.log(`  -> Discovered ${proposals.length} candidate proposals.`);
  const chosen = selectDistinctProposals(proposals, opts.count);
  const chosenIds = new Set(chosen.map(p => p.id));
  const backupPool = proposals.filter(p => !chosenIds.has(p.id));
  console.log(`  -> Selected ${chosen.length} primary + ${backupPool.length} backup candidate(s) in reserve.`);
  const decisions = proposals.map(p => ({ proposalId: p.id, state: chosenIds.has(p.id) ? 'APPROVED' : 'REJECTED' }));
  run = await orchestrator.decideProposals(runId, decisions);
  for (const t of run.tasks || []) {
    console.log(`     * [${t.displayId || t.id}] (${t.difficulty} · ${t.family}) ${t.title}`);
  }

  // Station 03: SPECIFY
  console.log(`[03 · SPECIFY] Generating frozen public-interface specifications...`);
  run = await orchestrator.runStageById(runId, 'SPECIFY', { provider: opts.provider, model: opts.model, apiKey: process.env.GEMINI_LLM_KEY || '' });
  if (run.status === 'BLOCKED' || run.status === 'FAILED') {
    throw new Error(`Specify blocked: ${run.activeBlocker?.cause || run.failureReason}`);
  }

  // Station 04 & 05: BUILD + VALIDATE (with bounded task-scoped self-healing repair loop)
  for (let attempt = 0; attempt <= opts.maxRepairs; attempt++) {
    console.log(`[04 · BUILD] Attempt ${attempt + 1}/${opts.maxRepairs + 1} — Running Solution Coder, AST Syntax Gate & Test Designer...`);
    run = await orchestrator.runStageById(runId, 'BUILD', { provider: opts.provider, model: opts.model, apiKey: process.env.GEMINI_LLM_KEY || '' });
    if (run.status === 'BLOCKED') {
      console.warn(`  ! Build blocked: ${run.activeBlocker?.cause || run.failureReason}`);
      if (attempt >= opts.maxRepairs) break;
      orchestrator.updateRun(runId, r => {
        r.activeBlocker = null;
        r.tasks = (r.tasks || []).map(t => t.status === 'ACCEPTED' ? t : { ...t, retryAttempt: (t.retryAttempt || 0) + 1, status: 'REPAIR_PENDING' });
      });
      continue;
    }

    console.log(`[05 · VALIDATE] Executing 6-gate deterministic validation + mutation + Docker Oracle...`);
    run = await orchestrator.runStageById(runId, 'VALIDATE', { provider: opts.provider, model: opts.model, apiKey: process.env.GEMINI_LLM_KEY || '' });
    const accepted = (run.tasks || []).filter(t => t.status === 'ACCEPTED' || t.status === 'VALIDATED');
    const pending = (run.tasks || []).filter(t => t.status !== 'ACCEPTED' && t.status !== 'VALIDATED');
    console.log(`  -> Validation result: ${accepted.length}/${(run.tasks || []).length} tasks ACCEPTED.`);
    for (const t of run.tasks || []) {
      const checks = (t.validation?.checks || []).map(c => `${c.checkName}=${c.status}`).join(', ');
      console.log(`     * ${t.displayId || t.id}: ${t.status} [${checks}]`);
    }
    if (!pending.length && run.status === 'VALIDATED') break;
    if (attempt >= opts.maxRepairs) break;

    console.log(`  -> Scheduling targeted repair for ${pending.map(t => t.displayId || t.id).join(', ')}...`);
    orchestrator.updateRun(runId, r => {
      r.activeBlocker = null;
      r.failureReason = null;
      r.repairTaskIds = pending.map(t => t.id);
      r.validationTaskIds = pending.map(t => t.id);
      r.tasks = (r.tasks || []).map(t => (['ACCEPTED', 'VALIDATED', 'QUARANTINED'].includes(t.status))
        ? t
        : { ...t, retryAttempt: (t.retryAttempt || 0) + 1, status: 'REPAIR_PENDING' }
      );
    });
  }

  // Additive Backup-Candidate Promotion: if any slot still failed after maxRepairs,
  // quarantine it and promote the next distinct backup proposal from Discovery until target count is reached.
  const llmCfg = { provider: opts.provider, model: opts.model, apiKey: process.env.GEMINI_LLM_KEY || '' };
  while (backupPool.length > 0) {
    run = orchestrator.getRun(runId);
    const activeTasks = (run.tasks || []).filter(t => t.status !== 'QUARANTINED');
    const validated = activeTasks.filter(t => ['ACCEPTED', 'VALIDATED'].includes(t.status));
    const failing = activeTasks.filter(t => !['ACCEPTED', 'VALIDATED'].includes(t.status));
    if (validated.length >= opts.count || !failing.length) break;

    const failedTask = failing[0];
    const backup = pickBackupProposal(backupPool, validated);
    if (!backup) break;

    console.log(`\n[BACKUP PROMOTION] Quarantining ${failedTask.displayId || failedTask.id} -> promoting backup (${backup.difficulty} · ${backup.family}): ${backup.title}`);
    const { promotedTask } = await orchestrator.promoteBackupProposal(runId, failedTask.id, backup.id);
    const pid = promotedTask.id;

    console.log(`  -> [03 · SPECIFY] Specifying replacement ${pid}...`);
    run = await orchestrator.runStageById(runId, 'SPECIFY', llmCfg);
    if (run.status === 'BLOCKED' || run.status === 'FAILED') continue;

    for (let bAttempt = 0; bAttempt <= 1; bAttempt++) {
      orchestrator.updateRun(runId, r => {
        r.activeBlocker = null;
        r.failureReason = null;
        r.repairTaskIds = [pid];
        r.validationTaskIds = [pid];
      });
      console.log(`  -> [04 · BUILD] Building ${pid} (attempt ${bAttempt + 1}/2)...`);
      run = await orchestrator.runStageById(runId, 'BUILD', llmCfg);
      if (run.status === 'BLOCKED') break;
      console.log(`  -> [05 · VALIDATE] Validating ${pid}...`);
      run = await orchestrator.runStageById(runId, 'VALIDATE', llmCfg);
      const latestTask = (run.tasks || []).find(t => t.id === pid);
      if (latestTask && ['ACCEPTED', 'VALIDATED'].includes(latestTask.status)) {
        console.log(`  -> [PASS] Replacement ${pid} validated!`);
        break;
      }
      if (bAttempt === 0) {
        orchestrator.updateRun(runId, r => {
          r.tasks = (r.tasks || []).map(t => t.id === pid ? { ...t, retryAttempt: (t.retryAttempt || 0) + 1, status: 'REPAIR_PENDING' } : t);
        });
      }
    }
  }

  // Run one final full-run validation check if we did targeted repairs or backup promotions so Harbor Oracle verifies all active tasks together
  run = orchestrator.getRun(runId);
  if (run.validationTaskIds || run.repairTaskIds) {
    orchestrator.updateRun(runId, r => { r.validationTaskIds = null; r.repairTaskIds = null; r.activeBlocker = null; });
    console.log(`[05 · VALIDATE] Final unified run validation pass across all active tasks...`);
    run = await orchestrator.runStageById(runId, 'VALIDATE', llmCfg);
  }

  // Station 06: PACKAGE
  console.log(`[06 · PACKAGE] Building Harbor 0.25.x task packages...`);
  run = await orchestrator.runStageById(runId, 'PACKAGE');

  // Station 07: EXPORT
  console.log(`[07 · EXPORT] Finalizing run & pruning temporary Docker/workspace artifacts...`);
  run = await orchestrator.runStageById(runId, 'EXPORT');

  console.log(`\n=== Run Complete: ${run.id} ===`);
  console.log(`Status       : ${run.status} (${run.accepted}/${run.targetAccepted} tasks accepted)`);
  console.log(`Harbor Output: ${run.package?.path || 'N/A'}\n`);
  if (run.status !== 'ACCEPTED') process.exitCode = 1;
  process.exit(process.exitCode || 0);
}

if (require.main === module) {
  main().catch(err => {
    console.error(`\n[FATAL] Factory run failed:`, err.message || err);
    process.exit(1);
  });
}

module.exports = { parseArgs, selectDistinctProposals, pickBackupProposal };
