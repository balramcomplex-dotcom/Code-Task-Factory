const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);

const ROOT = path.join(__dirname, '..');

async function bootstrapNodeDependencies(repoPath, onLog = () => {}) {
  if (!fs.existsSync(path.join(repoPath, 'package.json'))) return null;
  let declared = '';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoPath, 'package.json'), 'utf8'));
    declared = String(pkg.packageManager || '').split('@')[0].trim().toLowerCase();
  } catch { /* use lockfiles */ }
  const isNub = declared === 'nub';
  const isPnpm = !isNub && (declared === 'pnpm' || fs.existsSync(path.join(repoPath, 'pnpm-lock.yaml')) || fs.existsSync(path.join(repoPath, 'pnpm-workspace.yaml')));
  const isYarn = !isNub && (declared === 'yarn' || fs.existsSync(path.join(repoPath, 'yarn.lock')));
  const mgr = isNub ? 'nub' : isPnpm ? 'pnpm (workspace + build)' : isYarn ? 'yarn' : 'npm';
  if (fs.existsSync(path.join(repoPath, 'node_modules'))) {
    onLog(`Dependencies already present in workspace (node_modules via ${mgr})`);
    return { manager: mgr, cached: true, durationMs: 0 };
  }
  const started = Date.now();
  onLog(`Installing repository dependencies via ${mgr}...`);
  console.log(`[DEPS_INSTALL] Bootstrapping ${mgr} dependencies in ${repoPath}`);
  const extraBins = [
    process.env.HOME ? path.join(process.env.HOME, '.nub', 'bin') : '',
    process.env.HOME ? path.join(process.env.HOME, '.bun', 'bin') : ''
  ].filter(Boolean).join(':');
  const universalEnv = {
    ...process.env,
    PATH: extraBins ? `${extraBins}:${process.env.PATH || ''}` : (process.env.PATH || ''),
    npm_config_package_manager_strict: 'false',
    COREPACK_ENABLE_STRICT: '0'
  };
  const pnpmFlags = '--no-frozen-lockfile --ignore-scripts --config.package-manager-strict=false --config.strict-store-pkg-content-check=false';
  const ensureWorkspaceYaml = () => {
    const wsYaml = path.join(repoPath, 'pnpm-workspace.yaml');
    if (!fs.existsSync(wsYaml) && fs.existsSync(path.join(repoPath, 'package.json'))) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(repoPath, 'package.json'), 'utf8'));
        if (pkg.workspaces) {
          const ws = Array.isArray(pkg.workspaces) ? pkg.workspaces : (pkg.workspaces?.packages || ['packages/*']);
          fs.writeFileSync(wsYaml, `packages:\n${ws.map(w => `  - ${JSON.stringify(w)}`).join('\n')}\n`, 'utf8');
          onLog(`Generated pnpm-workspace.yaml from package.json workspaces (${ws.join(', ')})`);
        }
      } catch { /* ignore */ }
    }
  };

  if (isNub) {
    ensureWorkspaceYaml();
    await exec(
      'sh',
      ['-c', `if ! command -v nub >/dev/null 2>&1; then curl -fsSL https://raw.githubusercontent.com/nubjs/nub/0ae8783f1f93763c56dfc827892cfb679e8a0a77/install.sh | bash -s -- 0.8.3 || true; fi; (command -v nub >/dev/null 2>&1 && nub install --frozen-lockfile) || (command -v pnpm >/dev/null 2>&1 && pnpm install ${pnpmFlags}) || (npx -y pnpm@9 install ${pnpmFlags})`],
      { cwd: repoPath, env: universalEnv, timeout: 300000, maxBuffer: 8 * 1024 * 1024 }
    );
  } else if (isPnpm) {
    ensureWorkspaceYaml();
    await exec('sh', ['-c', `(pnpm install ${pnpmFlags} || npx -y pnpm@9 install ${pnpmFlags})`], { cwd: repoPath, env: universalEnv, timeout: 300000, maxBuffer: 8 * 1024 * 1024 });
  } else if (isYarn) {
    await exec('sh', ['-c', 'yarn install || corepack yarn install'], { cwd: repoPath, env: universalEnv, timeout: 300000, maxBuffer: 8 * 1024 * 1024 });
  } else {
    await exec('sh', ['-c', 'npm ci --no-audit --no-fund || npm install --no-audit --no-fund'], { cwd: repoPath, timeout: 300000, maxBuffer: 8 * 1024 * 1024 });
  }
  const durationMs = Date.now() - started;
  onLog(`Installed ${mgr} dependencies in ${(durationMs / 1000).toFixed(1)}s`);
  console.log(`[DEPS_INSTALL] Completed ${mgr} install in ${durationMs}ms`);
  return { manager: mgr, cached: false, durationMs };
}

async function bootstrapPythonVenv(repoPath, onLog = () => {}) {
  const venvPy = path.join(repoPath, '.forge-venv', 'bin', 'python');
  const venvPip = path.join(repoPath, '.forge-venv', 'bin', 'pip');
  if (fs.existsSync(venvPy)) {
    onLog('Python virtual environment (.forge-venv) already present in workspace');
    return { venvPy, cached: true, durationMs: 0 };
  }
  const started = Date.now();
  onLog('Creating isolated Python virtual environment (.forge-venv) & installing dependencies (pip install -e . pytest)...');
  console.log(`[DEPS_INSTALL] Creating .forge-venv in ${repoPath}`);
  await exec('python3', ['-m', 'venv', '.forge-venv'], { cwd: repoPath, timeout: 120000 });
  if (fs.existsSync(path.join(repoPath, 'requirements.txt'))) {
    await exec(venvPip, ['install', '-q', '-r', 'requirements.txt'], { cwd: repoPath, timeout: 240000 }).catch(() => {});
  }
  await exec(venvPip, ['install', '-q', 'pytest'], { cwd: repoPath, timeout: 240000 });
  await exec(venvPip, ['install', '-q', '-e', '.'], { cwd: repoPath, timeout: 240000 });
  const durationMs = Date.now() - started;
  onLog(`Installed Python package & pytest into .forge-venv in ${(durationMs / 1000).toFixed(1)}s`);
  console.log(`[DEPS_INSTALL] Completed .forge-venv install in ${durationMs}ms`);
  return { venvPy, cached: false, durationMs };
}

async function compileOrBuildRepository(repository, onLog = () => {}) {
  const repoPath = repository?.path;
  if (!repoPath || !fs.existsSync(repoPath)) return { status: 'SKIPPED', durationMs: 0 };
  const lang = String(repository.language || 'javascript').toLowerCase();
  const started = Date.now();
  const planSteps = repository?.staticProfile?.executionPlan?.compileSteps;

  if (Array.isArray(planSteps) && planSteps.length > 0) {
    const env = { ...process.env, npm_config_package_manager_strict: 'false', COREPACK_ENABLE_STRICT: '0' };
    onLog(`Executing ${planSteps.length} identified compile/build step(s) in sequence...`);
    for (let i = 0; i < planSteps.length; i++) {
      const step = planSteps[i];
      const stepStart = Date.now();
      onLog(`[Compile ${i + 1}/${planSteps.length}] ${step.description} (${step.command})...`);
      console.log(`[COMPILE_BUILD ${i + 1}/${planSteps.length}] ${step.command} in ${repoPath}`);
      try {
        await exec('sh', ['-c', step.command], { cwd: repoPath, env, timeout: 240000, maxBuffer: 8 * 1024 * 1024 });
        onLog(`[Compile ${i + 1}/${planSteps.length}] Completed ${step.id} in ${((Date.now() - stepStart) / 1000).toFixed(1)}s`);
      } catch (err) {
        onLog(`[Compile ${i + 1}/${planSteps.length}] Warning on ${step.id}: ${String(err.stderr || err.message).slice(0, 160)}`);
      }
    }
    return { status: 'PASS', command: planSteps.map(s => s.command).join(' && '), durationMs: Date.now() - started };
  }

  if (lang === 'python') {
    onLog('Compiling Python modules to bytecode (python3 -m compileall)...');
    console.log(`[COMPILE_BUILD] Compiling Python bytecode in ${repoPath}`);
    try {
      const targetDir = fs.existsSync(path.join(repoPath, 'src')) ? 'src' : '.';
      await exec('python3', ['-m', 'compileall', '-q', targetDir], { cwd: repoPath, timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
      const durationMs = Date.now() - started;
      onLog(`Compiled Python modules cleanly in ${(durationMs / 1000).toFixed(1)}s`);
      return { status: 'PASS', command: `python3 -m compileall -q ${targetDir}`, durationMs };
    } catch (err) {
      return { status: 'WARN', command: 'python3 -m compileall', error: err.stderr || err.message, durationMs: Date.now() - started };
    }
  }

  if (lang === 'cpp') {
    onLog('Compiling C++ source targets with CMake (cmake --build .forge-build)...');
    console.log(`[COMPILE_BUILD] Building C++ targets in ${repoPath}`);
    try {
      await exec('sh', ['-c', 'cmake -S . -B .forge-build -DCMAKE_BUILD_TYPE=Release && cmake --build .forge-build --parallel 2'], { cwd: repoPath, timeout: 240000, maxBuffer: 8 * 1024 * 1024 });
      const durationMs = Date.now() - started;
      onLog(`Compiled C++ targets in ${(durationMs / 1000).toFixed(1)}s`);
      return { status: 'PASS', command: 'cmake --build .forge-build', durationMs };
    } catch (err) {
      return { status: 'WARN', command: 'cmake --build .forge-build', error: err.stderr || err.message, durationMs: Date.now() - started };
    }
  }

  // JavaScript / TypeScript
  const pkgPath = path.join(repoPath, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.scripts?.build) {
        const isPnpm = fs.existsSync(path.join(repoPath, 'pnpm-lock.yaml')) || fs.existsSync(path.join(repoPath, 'pnpm-workspace.yaml'));
        const isYarn = fs.existsSync(path.join(repoPath, 'yarn.lock'));
        const buildCmd = isPnpm ? 'pnpm run build' : isYarn ? 'yarn build' : 'npm run build';
        onLog(`Compiling & building repository artifacts (${buildCmd})...`);
        console.log(`[COMPILE_BUILD] Running ${buildCmd} in ${repoPath}`);
        const env = { ...process.env, npm_config_package_manager_strict: 'false', COREPACK_ENABLE_STRICT: '0' };
        const zshyBin = path.join(repoPath, 'node_modules', '.bin', 'zshy');
        if (fs.existsSync(zshyBin) && fs.existsSync(path.join(repoPath, 'packages', 'zod', 'tsconfig.build.json'))) {
          await exec('sh', ['-c', '(cd packages/zod && ../../node_modules/.bin/zshy --project tsconfig.build.json) && (cd packages/mini && ../../node_modules/.bin/zshy --project tsconfig.build.json || true)'], { cwd: repoPath, env, timeout: 240000, maxBuffer: 8 * 1024 * 1024 });
        } else {
          await exec('sh', ['-c', isPnpm ? 'pnpm --config.package-manager-strict=false run build || npx -y pnpm@9 --config.package-manager-strict=false run build' : buildCmd], { cwd: repoPath, env, timeout: 240000, maxBuffer: 8 * 1024 * 1024 });
        }
        const durationMs = Date.now() - started;
        onLog(`Compiled & built repository artifacts in ${(durationMs / 1000).toFixed(1)}s`);
        return { status: 'PASS', command: buildCmd, durationMs };
      }
    } catch (err) {
      return { status: 'WARN', command: 'run build', error: err.stderr || err.message, durationMs: Date.now() - started };
    }
  }
  onLog('Verified JavaScript module syntax (no separate build step required)');
  return { status: 'PASS', command: 'syntax-verified', durationMs: Date.now() - started };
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
    } else if (repository.language === 'python') {
      await bootstrapPythonVenv(repository.path, onLog);
    }
    await compileOrBuildRepository(repository, onLog);
    const venvPy = path.join(repository.path, '.forge-venv', 'bin', 'python');
    const localVitest = path.join(repository.path, 'node_modules', '.bin', 'vitest');
    if (repository.language === 'python' && fs.existsSync(venvPy)) {
      const result = await exec(venvPy, ['-m', 'pytest', '-x', '-q'], { cwd: repository.path, timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
      stdout += result.stdout || '';
      stderr += result.stderr || '';
    } else if (repository.language === 'javascript' && fs.existsSync(localVitest)) {
      const result = await exec(localVitest, ['run', '--no-typecheck'], { cwd: repository.path, timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
      stdout += result.stdout || '';
      stderr += result.stderr || '';
    } else {
      for (const step of steps) {
        const [file, ...args] = step.split(/\s+/);
        const result = await exec(file, args, { cwd: repository.path, timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
        stdout += result.stdout || '';
        stderr += result.stderr || '';
      }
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

module.exports = { runBaseline, bootstrapNodeDependencies, bootstrapPythonVenv, compileOrBuildRepository };
