const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);

const ROOT = path.join(__dirname, '..');

async function bootstrapNodeDependencies(repoPath, onLog = () => {}) {
  if (!fs.existsSync(path.join(repoPath, 'package.json'))) return null;
  const isPnpm = fs.existsSync(path.join(repoPath, 'pnpm-lock.yaml')) || fs.existsSync(path.join(repoPath, 'pnpm-workspace.yaml'));
  const isYarn = fs.existsSync(path.join(repoPath, 'yarn.lock'));
  const mgr = isPnpm ? 'pnpm (workspace + build)' : isYarn ? 'yarn' : 'npm';
  if (fs.existsSync(path.join(repoPath, 'node_modules'))) {
    onLog(`Dependencies already present in workspace (node_modules via ${mgr})`);
    return { manager: mgr, cached: true, durationMs: 0 };
  }
  const started = Date.now();
  onLog(`Installing repository dependencies via ${mgr}...`);
  console.log(`[DEPS_INSTALL] Bootstrapping ${mgr} dependencies in ${repoPath}`);
  if (isPnpm) {
    await exec('sh', ['-c', '(pnpm install --no-frozen-lockfile || corepack pnpm install --no-frozen-lockfile || npx -y pnpm install --no-frozen-lockfile) && (pnpm run build || corepack pnpm run build || true)'], { cwd: repoPath, timeout: 300000, maxBuffer: 8 * 1024 * 1024 });
  } else if (isYarn) {
    await exec('sh', ['-c', 'yarn install || corepack yarn install'], { cwd: repoPath, timeout: 300000, maxBuffer: 8 * 1024 * 1024 });
  } else {
    await exec('sh', ['-c', 'npm ci --no-audit --no-fund || npm install --no-audit --no-fund'], { cwd: repoPath, timeout: 300000, maxBuffer: 8 * 1024 * 1024 });
  }
  const durationMs = Date.now() - started;
  onLog(`Installed ${mgr} dependencies in ${(durationMs / 1000).toFixed(1)}s`);
  console.log(`[DEPS_INSTALL] Completed ${mgr} install in ${durationMs}ms`);
  return { manager: mgr, cached: false, durationMs };
}

async function runDockerBaselineFallback(repository, runId, onLog = () => {}) {
  const lang = String(repository.language || '').toLowerCase();
  const dockerfile = lang === 'python'
    ? path.join(ROOT, 'runner', 'Dockerfile.python')
    : lang === 'cpp'
      ? path.join(ROOT, 'runner', 'Dockerfile.cpp')
      : path.join(ROOT, 'runner', 'Dockerfile');
  const tagSuffix = runId || repository.snapshotId || 'baseline';
  const image = lang === 'python' ? `forge-py-val:${tagSuffix}` : `forge-base-val:${tagSuffix}`;
  const buildStarted = Date.now();
  onLog(`Installing ${lang || 'repo'} dependencies & test runner inside isolated Docker image (${image})...`);
  console.log(`[DEPS_INSTALL] Building Docker dependency image ${image} from ${dockerfile}`);
  await exec('docker', ['build', '--tag', image, '--file', dockerfile, repository.path], { cwd: ROOT, timeout: 300000, maxBuffer: 8 * 1024 * 1024 });
  onLog(`Docker dependency image ${image} ready in ${((Date.now() - buildStarted) / 1000).toFixed(1)}s; running baseline test suite...`);
  const res = await exec('docker', ['run', '--rm', '--network', 'none', '--cpus', '1', '--memory', '512m', '--pids-limit', '64', image], { cwd: ROOT, timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
  return { image, stdout: res.stdout || '', stderr: res.stderr || '' };
}

async function runBaseline(repository, runId = null, onLog = () => {}) {
  const command = repository.testCommands?.[0];
  const started = Date.now();

  // Never fall back to `npm test` blindly: npm walks UP parent directories and would run an unrelated package.json
  if (!command) {
    return {
      status: 'FAIL',
      command: '(none detected)',
      exitCode: 127,
      stdout: '',
      stderr: `No supported test runner detected for this repository (language: ${repository.language || 'unknown'}). FORGE supports Node.js, Python, and CMake/Meson repositories at intake.`,
      durationMs: 0,
      environmentDigest: 'n/a'
    };
  }
  if ((command.startsWith('npm') || command.startsWith('pnpm')) && !fs.existsSync(path.join(repository.path, 'package.json'))) {
    return {
      status: 'FAIL', command, exitCode: 254, stdout: '',
      stderr: `package.json not found in ${repository.path}; refusing to run npm/pnpm (it would resolve a parent project).`,
      durationMs: 0, environmentDigest: 'n/a'
    };
  }

  const steps = command.split(/\s*&&\s*/).map(step => step.trim()).filter(Boolean);
  let stdout = '';
  let stderr = '';
  try {
    if (repository.language === 'javascript') {
      await bootstrapNodeDependencies(repository.path, onLog);
    }
    for (const step of steps) {
      const [file, ...args] = step.split(/\s+/);
      const result = await exec(file, args, { cwd: repository.path, timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
      stdout += result.stdout || '';
      stderr += result.stderr || '';
    }
    return { status: 'PASS', command, exitCode: 0, stdout, stderr, durationMs: Date.now() - started, environmentDigest: `${repository.language || 'node'}-local` };
  } catch (error) {
    // When host lacks language dependencies/test runners (e.g. pytest on macOS or pnpm/cmake), execute baseline inside isolated Docker with full dependencies installed
    try {
      const dockerRes = await runDockerBaselineFallback(repository, runId, onLog);
      return {
        status: 'PASS',
        command: `${command} (docker ${dockerRes.image})`,
        exitCode: 0,
        stdout: dockerRes.stdout,
        stderr: dockerRes.stderr,
        durationMs: Date.now() - started,
        environmentDigest: `${repository.language || 'repo'}-docker`
      };
    } catch {
      return { status: 'FAIL', command, exitCode: typeof error.code === 'number' ? error.code : 1, stdout: `${stdout}${error.stdout || ''}`, stderr: `${stderr}${error.stderr || error.message}`, durationMs: Date.now() - started, environmentDigest: `${repository.language || 'node'}-local` };
    }
  }
}

module.exports = { runBaseline, bootstrapNodeDependencies };
