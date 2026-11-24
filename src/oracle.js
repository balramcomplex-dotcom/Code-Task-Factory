const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const exec = promisify(execFile);

async function runHarborOracle(repository, runId) {
  const image = `forge-oracle:${runId}`;
  const root = path.join(__dirname, '..');
  const started = Date.now();
  const isPython = repository.language === 'python';
  const dockerfile = path.join(root, 'runner', isPython ? 'Dockerfile.python' : 'Dockerfile');

  // Fail fast with a clear message instead of an opaque in-container ENOENT
  if (!isPython && !fs.existsSync(path.join(repository.path, 'package.json'))) {
    return {
      status: 'FAIL', image, command: 'preflight: package.json check', exitCode: 254, stdout: '',
      stderr: `Harbor Oracle preflight failed: ${repository.path} has no package.json (workspace is missing or empty).`,
      durationMs: Date.now() - started
    };
  }
  try {
    await exec('docker', ['build', '--tag', image, '--file', dockerfile, repository.path], { cwd: root, timeout: 300000, maxBuffer: 4 * 1024 * 1024 });
    const result = await exec('docker', ['run', '--rm', '--network', 'none', '--cpus', '1', '--memory', '512m', '--pids-limit', '64', image], { cwd: root, timeout: 180000, maxBuffer: 4 * 1024 * 1024 });
    return { status: 'PASS', image, command: 'docker run --rm --network none --cpus 1 --memory 512m --pids-limit 64', exitCode: 0, stdout: result.stdout, stderr: result.stderr, durationMs: Date.now() - started };
  } catch (error) {
    return { status: 'FAIL', image, command: 'docker build/run', exitCode: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout || '', stderr: error.stderr || error.message, durationMs: Date.now() - started };
  }
}

module.exports = { runHarborOracle };
