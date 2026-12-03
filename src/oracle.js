const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const exec = promisify(execFile);

function selectDockerfile(repository, root) {
  const lang = String(repository.language || '').toLowerCase();
  if (lang === 'python') return { file: path.join(root, 'runner', 'Dockerfile.python'), requiredFile: null };
  if (lang === 'cpp') return { file: path.join(root, 'runner', 'Dockerfile.cpp'), requiredFile: 'CMakeLists.txt' };
  return { file: path.join(root, 'runner', 'Dockerfile'), requiredFile: 'package.json' };
}

async function runHarborOracle(repository, runId, { ignoreTestFiles = [] } = {}) {
  const image = `forge-oracle:${runId}`;
  const root = path.join(__dirname, '..');
  const started = Date.now();
  const { file: dockerfile, requiredFile } = selectDockerfile(repository, root);
  const isPython = String(repository.language || '').toLowerCase() === 'python';

  // Fail fast with a clear message instead of an opaque in-container ENOENT
  if (requiredFile && !fs.existsSync(path.join(repository.path, requiredFile))) {
    return {
      status: 'FAIL',
      image,
      command: `preflight: ${requiredFile} check`,
      exitCode: 254,
      stdout: '',
      stderr: `Harbor Oracle preflight failed: ${repository.path} has no ${requiredFile} (workspace is missing or unsupported ecosystem: ${repository.language || 'unknown'}).`,
      durationMs: Date.now() - started
    };
  }
  try {
    await exec('docker', ['build', '--tag', image, '--file', dockerfile, repository.path], { cwd: root, timeout: 300000, maxBuffer: 4 * 1024 * 1024 });
    const runArgs = ['run', '--rm', '--network', 'none', '--cpus', '1', '--memory', '512m', '--pids-limit', '64', image];
    if (isPython && ignoreTestFiles.length > 0) {
      runArgs.push('python', '-m', 'pytest', '-x', '-q', ...ignoreTestFiles.flatMap(f => ['--ignore', f]));
    }
    const result = await exec('docker', runArgs, { cwd: root, timeout: 180000, maxBuffer: 4 * 1024 * 1024 });
    return { status: 'PASS', image, command: `docker ${runArgs.join(' ')}`, exitCode: 0, stdout: result.stdout, stderr: result.stderr, durationMs: Date.now() - started };
  } catch (error) {
    return { status: 'FAIL', image, command: 'docker build/run', exitCode: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout || '', stderr: error.stderr || error.message, durationMs: Date.now() - started };
  } finally {
    // Immediately remove the per-run oracle image and dangling layers so runs never accumulate multi-GB Docker images
    await exec('docker', ['image', 'rm', '--force', image], { cwd: root, timeout: 30000 }).catch(() => {});
    await exec('docker', ['image', 'prune', '--force'], { cwd: root, timeout: 30000 }).catch(() => {});
  }
}

module.exports = { runHarborOracle };
