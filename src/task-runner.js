const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

async function runTask(taskId) {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixture-repo', 'task-manifest.json'), 'utf8'));
  const task = manifest.tasks.find(item => item.id === taskId);
  if (!task) throw new Error(`Unknown task: ${taskId}`);
  const started = Date.now();
  const validation = require(path.join(ROOT, 'fixture-repo', task.validation));
  const result = await validation.run();
  return { taskTitle: task.title, difficulty: task.difficulty, passed: result.passed, checks: result.checks, durationMs: Date.now() - started, executor: 'harbor-local-v1', evidence: { referenceSolution: task.referenceSolution, validation: task.validation } };
}

module.exports = { runTask };
