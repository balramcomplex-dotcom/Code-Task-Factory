#!/usr/bin/env node

const { getRun, runValidationFromTerminal } = require('../src/orchestrator');

function usage() {
  console.error('Usage: node scripts/validate-run.js <run-id> [--task TASK-001]');
  process.exitCode = 2;
}

async function main() {
  const [, , runId, ...args] = process.argv;
  if (!runId || runId.startsWith('-')) return usage();
  const taskIndex = args.indexOf('--task');
  const taskId = taskIndex >= 0 ? args[taskIndex + 1] : null;
  if (taskIndex >= 0 && !taskId) return usage();

  if (!getRun(runId)) throw new Error(`Run not found: ${runId}`);
  console.log(`FORGE validation · ${runId}${taskId ? ` · ${taskId}` : ' · all tasks'}`);
  const result = await runValidationFromTerminal(runId, { taskId });
  const attempt = result.validationAttempt;

  for (const task of result.tasks || []) {
    const attemptTask = attempt?.tasks?.[task.id];
    if (!attemptTask || attemptTask.status === 'NOT_RUN') {
      console.log(`${task.displayId || task.id} · NOT RUN`);
      continue;
    }
    console.log(`${task.displayId || task.id} · ${attemptTask.status}`);
    for (const check of attemptTask.checks || []) {
      console.log(`  ${check.status.padEnd(4)} ${check.checkName} · exit ${check.exitCode} · ${check.durationMs}ms`);
      console.log(`    $ ${check.command}`);
    }
  }
  console.log(`Run status: ${result.status}`);
  if (result.status === 'BLOCKED' || result.status === 'FAILED') process.exitCode = 1;
}

main().catch(error => {
  console.error(`FORGE validation failed: ${error.message}`);
  process.exitCode = 1;
});
