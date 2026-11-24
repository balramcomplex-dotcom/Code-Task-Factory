const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { loadTaskTemplates } = require('./db-store');

const exec = promisify(execFile);

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
}

function fixtureRelative(root, value) {
  return path.join(root, value.replace(/^fixture-repo[\\/]/, ''));
}

async function runTests({ repo, testPath, solutionPath }) {
  const file = fixtureRelative(repo, testPath);
  const env = { ...process.env, FORGE_SOLUTION_PATH: fixtureRelative(repo, solutionPath) };
  try {
    const result = await exec(process.execPath, ['--test', file], { cwd: repo, env, timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    return { exitCode: 0, stdout: result.stdout || '', stderr: result.stderr || '' };
  } catch (error) {
    return { exitCode: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout || '', stderr: error.stderr || error.message };
  }
}

async function main() {
  const check = argument('--check');
  const taskId = argument('--task');
  const repo = path.resolve(argument('--repo') || path.join(__dirname, '..', 'fixture-repo'));
  const task = (await loadTaskTemplates()).find(item => item.id === taskId);
  if (!task) throw new Error(`Task template ${taskId} is not active in the database`);

  if (check === 'regression') {
    const result = await exec('npm', ['test'], { cwd: repo, timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    process.stdout.write(JSON.stringify({ check, taskId, exitCode: 0, stdout: result.stdout || '', stderr: result.stderr || '' }));
    return;
  }

  const solutionPath = check === 'baseline' ? task.baselinePath : check === 'mutation' ? task.mutantPath : task.solutionPath;
  const result = await runTests({ repo, testPath: task.testPath, solutionPath });
  const expectedFailure = check === 'baseline' || check === 'mutation';
  const passed = expectedFailure ? result.exitCode !== 0 : result.exitCode === 0;
  process.stdout.write(JSON.stringify({ check, taskId, expectedFailure, exitCode: result.exitCode, passed, stdout: result.stdout, stderr: result.stderr }));
  if (!passed) process.exitCode = 1;
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });

module.exports = { runTests };
