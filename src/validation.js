const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { query } = require('./db');
const { loadValidationChecks } = require('./db-store');
const { bootstrapNodeDependencies, bootstrapPythonVenv } = require('./baseline');

const exec = promisify(execFile);
const ROOT = path.join(__dirname, '..');

function digest(contents) { return `sha256:${crypto.createHash('sha256').update(contents).digest('hex')}`; }
function safeName(value) { return String(value).replace(/[^a-zA-Z0-9._-]/g, '_'); }
function render(value, variables) { return value.replace(/\{\{([^}]+)\}\}/g, (_, key) => variables[key] ?? ''); }

async function prepareTaskValidationWorkspace(runId, task, repository, onLog = () => {}) {
  const sourceRoot = path.resolve(repository.path);
  const workspaceRoot = path.join(ROOT, 'data', 'validation-workspaces', safeName(runId), safeName(task.id));
  fs.rmSync(workspaceRoot, { recursive: true, force: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });

  let isolatedFromCommit = false;
  try {
    // Git archive gives validation the pinned, unmodified repository rather
    // than the shared build workspace. This is the strongest isolation mode.
    const archive = await exec('git', ['archive', '--format=tar', repository.sourceCommit], {
      cwd: sourceRoot,
      encoding: 'buffer',
      maxBuffer: 512 * 1024 * 1024
    });
    const archivePath = path.join(ROOT, 'data', 'validation-workspaces', `${safeName(runId)}-${safeName(task.id)}.tar`);
    fs.writeFileSync(archivePath, archive.stdout);
    await exec('tar', ['-xf', archivePath, '-C', workspaceRoot], { cwd: ROOT, timeout: 120000 });
    fs.rmSync(archivePath, { force: true });
    isolatedFromCommit = true;
  } catch {
    // Local fixture runs may not have a usable pinned Git commit. Keep a
    // filtered copy as a safe fallback and record that fact in the log.
    fs.cpSync(sourceRoot, workspaceRoot, {
      recursive: true,
      verbatimSymlinks: true,
      filter: source => !['.git', 'node_modules', '.forge-venv', '.forge-build', 'data'].includes(path.basename(source))
    });
  }

  const generatedFiles = [...new Set([...(task.implementationFiles || []), ...(task.testFiles || [])])];
  for (const relativeFile of generatedFiles) {
    const sourceFile = path.resolve(sourceRoot, relativeFile);
    const targetFile = path.resolve(workspaceRoot, relativeFile);
    if (!targetFile.startsWith(`${workspaceRoot}${path.sep}`) || !sourceFile.startsWith(`${sourceRoot}${path.sep}`)) continue;
    if (!fs.existsSync(sourceFile)) continue;
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.copyFileSync(sourceFile, targetFile);
  }
  onLog(`Prepared isolated validation workspace for ${task.displayId || task.id}${isolatedFromCommit ? ' from pinned commit' : ' from filtered run copy'}`);
  // The intake baseline proves the source snapshot, but this workspace must
  // execute its own baseline/regression command against its own filesystem.
  return { ...repository, path: workspaceRoot, baseline: { ...(repository.baseline || {}), status: 'PENDING' }, validationWorkspace: true, isolatedFromCommit };
}

async function executeDefinition(definition, variables, timeoutSeconds) {
  const command = definition.command_json;
  const args = (command.args || []).map(arg => render(arg, variables));
  const started = Date.now();
  try {
    const result = await exec(command.file, args, { cwd: ROOT, timeout: timeoutSeconds * 1000, maxBuffer: 8 * 1024 * 1024 });
    return { checkName: definition.check_name, command: [command.file, ...args].join(' '), expectedExitCode: definition.expected_exit_code, exitCode: 0, status: definition.expected_exit_code === 0 ? 'PASS' : 'FAIL', stdout: result.stdout || '', stderr: result.stderr || '', durationMs: Date.now() - started };
  } catch (error) {
    const exitCode = typeof error.code === 'number' ? error.code : 1;
    return { checkName: definition.check_name, command: [command.file, ...args].join(' '), expectedExitCode: definition.expected_exit_code, exitCode, status: exitCode === definition.expected_exit_code ? 'PASS' : 'FAIL', stdout: error.stdout || '', stderr: error.stderr || error.message, durationMs: Date.now() - started };
  }
}

async function writeEvidence(runId, taskId, suffix, contents) {
  const file = path.join(ROOT, 'data', 'artifacts', runId, safeName(taskId), 'validation', `${suffix}.log`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents || '');
  return { artifactId: `validation-artifact-${runId}-${safeName(taskId)}-${suffix}`, path: file, checksum: digest(contents || '') };
}

async function persistValidation(runId, task, profile, results) {
  const taskDbId = `${runId}:${task.id}`;
  const validationRunId = `validation-${runId}-${task.id}`;
  const status = results.every(result => result.status === 'PASS') ? 'PASS' : 'FAIL';
  await query('INSERT INTO validation_runs(validation_run_id, task_id, profile_id, status, environment_digest) VALUES($1,$2,$3,$4,$5) ON CONFLICT (validation_run_id) DO UPDATE SET status=EXCLUDED.status, environment_digest=EXCLUDED.environment_digest', [validationRunId, taskDbId, profile.profile_id, status, 'node-v22-local']);
  const artifacts = [];
  for (const [index, result] of results.entries()) {
    const stdout = await writeEvidence(runId, task.id, `${index}-${safeName(result.checkName)}-stdout`, result.stdout);
    const stderr = await writeEvidence(runId, task.id, `${index}-${safeName(result.checkName)}-stderr`, result.stderr);
    artifacts.push(stdout, stderr);
    await query('INSERT INTO artifacts(artifact_id, run_id, task_id, kind, path, checksum, metadata_json) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (artifact_id) DO NOTHING', [stdout.artifactId, runId, taskDbId, 'validation-stdout', stdout.path, stdout.checksum, JSON.stringify({ checkName: result.checkName })]);
    await query('INSERT INTO artifacts(artifact_id, run_id, task_id, kind, path, checksum, metadata_json) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (artifact_id) DO NOTHING', [stderr.artifactId, runId, taskDbId, 'validation-stderr', stderr.path, stderr.checksum, JSON.stringify({ checkName: result.checkName })]);
    await query('INSERT INTO validation_check_runs(check_run_id, validation_run_id, check_name, command, exit_code, status, stdout_artifact_id, stderr_artifact_id, duration_ms) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (check_run_id) DO UPDATE SET exit_code=EXCLUDED.exit_code, status=EXCLUDED.status, duration_ms=EXCLUDED.duration_ms', [`check-${validationRunId}-${result.checkName}`, validationRunId, result.checkName, result.command, result.exitCode, result.status, stdout.artifactId, stderr.artifactId, result.durationMs]);
  }
  return { validationRunId, status, checks: results, artifacts };
}

async function runTaskValidation(runId, task, profile, repository) {
  const definitions = await loadValidationChecks(profile.profile_id);
  const variables = { taskId: task.id, repositoryPath: repository.path };
  const results = [];
  for (const definition of definitions) results.push(await executeDefinition(definition, variables, profile.timeout_seconds));
  return persistValidation(runId, task, profile, results);
}

async function execShellCheck(checkName, file, args, cwd, expectedExitCode, timeoutSeconds) {
  const started = Date.now();
  try {
    const result = await exec(file, args, { cwd, timeout: timeoutSeconds * 1000, maxBuffer: 8 * 1024 * 1024 });
    return { checkName, command: [file, ...args].join(' '), expectedExitCode, exitCode: 0, status: expectedExitCode === 0 ? 'PASS' : 'FAIL', stdout: result.stdout || '', stderr: result.stderr || '', durationMs: Date.now() - started };
  } catch (error) {
    const exitCode = typeof error.code === 'number' ? error.code : 1;
    const passed = expectedExitCode === 'NON_ZERO' ? exitCode !== 0 : exitCode === expectedExitCode;
    return { checkName, command: [file, ...args].join(' '), expectedExitCode: expectedExitCode === 'NON_ZERO' ? 1 : expectedExitCode, exitCode, status: passed ? 'PASS' : 'FAIL', stdout: error.stdout || '', stderr: error.stderr || error.message, durationMs: Date.now() - started };
  }
}

function mutateSourceContent(source, filePath = '') {
  if (/\.py$/i.test(filePath)) {
    if (/return\s+True\b/.test(source)) return source.replace(/return\s+True\b/, 'return False');
    if (/return\s+False\b/.test(source)) return source.replace(/return\s+False\b/, 'return True');
    if (/==/.test(source)) return source.replace(/==/, '!=');
    return `${source}\n# FORGE_MUTANT_INJECTION\nraise RuntimeError('FORGE intentional mutant failure')\n`;
  }
  if (/\.(cpp|cc|cxx|h|hpp)$/i.test(filePath)) {
    if (/return\s+true\s*;/.test(source)) return source.replace(/return\s+true\s*;/, 'return false;');
    if (/return\s+false\s*;/.test(source)) return source.replace(/return\s+false\s*;/, 'return true;');
    if (/==/.test(source)) return source.replace(/==/, '!=');
    return `${source}\n#error "FORGE intentional mutant failure"\n`;
  }
  if (/return\s+true\b/.test(source)) return source.replace(/return\s+true\b/, 'return false');
  if (/return\s+false\b/.test(source)) return source.replace(/return\s+false\b/, 'return true');
  if (/===/.test(source)) return source.replace(/===/, '!==');
  if (/>=/.test(source)) return source.replace(/>=/, '<');
  if (/<=/.test(source)) return source.replace(/<=/, '>');
  return `${source}\n// FORGE_MUTANT_INJECTION\nthrow new Error('FORGE intentional mutant failure');\n`;
}

function detectTestRunnerCommand(repoPath, testFiles, language = 'javascript', implFiles = []) {
  const relTests = testFiles.map(f => (path.isAbsolute(f) ? path.relative(repoPath, f) : f));
  const relImpls = (implFiles || []).map(f => (path.isAbsolute(f) ? path.relative(repoPath, f) : f)).filter(f => /\.(cpp|cc|cxx)$/i.test(f));
  if (language === 'python') {
    return { bin: 'python3', args: ['-m', 'pytest', '-x', '-q', ...relTests] };
  }
  if (language === 'cpp') {
    // Compile & execute the generated C++ feature test + implementation against the repo's headers and library sources
    const libSources = fs.existsSync(path.join(repoPath, 'src', 'lib_json'))
      ? fs.readdirSync(path.join(repoPath, 'src', 'lib_json')).filter(f => f.endsWith('.cpp')).map(f => path.join('src', 'lib_json', f))
      : [];
    const cppTests = relTests.filter(f => /\.(cpp|cc|cxx)$/i.test(f));
    const sources = [...new Set([...cppTests, ...relImpls, ...libSources])];
    const outBin = path.join('.forge-build', 'forge_feature_test');
    const cmd = `mkdir -p .forge-build && c++ -std=c++17 -Iinclude -Isrc -I. ${sources.join(' ')} -o ${outBin} && ./${outBin}`;
    return { bin: 'sh', args: ['-c', cmd] };
  }
  const pkgPath = path.join(repoPath, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const declaredManager = String(pkg.packageManager || '').split('@')[0].trim().toLowerCase();
      const testScript = String(pkg.scripts?.test || '');
      const testArgs = relTests.map(file => JSON.stringify(file)).join(' ');
      const localVitest = path.join(repoPath, 'node_modules', '.bin', 'vitest');
      if (fs.existsSync(localVitest)) {
        return { bin: localVitest, args: ['run', '--no-typecheck', ...relTests] };
      }
      if (declaredManager === 'nub' || deps.vitest || testScript.includes('vitest') || fs.existsSync(path.join(repoPath, 'pnpm-workspace.yaml'))) {
        return {
          bin: 'sh',
          args: ['-c', `export PATH="$HOME/.nub/bin:$HOME/.bun/bin:$PATH" COREPACK_ENABLE_STRICT=0 npm_config_package_manager_strict=false; (command -v nub >/dev/null 2>&1 && nub exec --node vitest run ${testArgs}) || (command -v pnpm >/dev/null 2>&1 && pnpm --config.package-manager-strict=false exec vitest run --no-typecheck ${testArgs}) || (npx -y pnpm@9 --config.package-manager-strict=false exec vitest run --no-typecheck ${testArgs}) || (npx --no-install vitest run --no-typecheck ${testArgs})`]
        };
      }
      if (deps.jest || testScript.includes('jest')) {
        const localJest = path.join(repoPath, 'node_modules', '.bin', 'jest');
        if (fs.existsSync(localJest)) return { bin: localJest, args: ['--runInBand', ...relTests] };
        return { bin: 'npx', args: ['--no-install', 'jest', '--runInBand', ...relTests] };
      }
    } catch { /* fall through */ }
  }
  return { bin: process.execPath, args: ['--test', ...testFiles] };
}

const builtPythonImages = new Set();

async function ensurePythonValidationImage(runId, repoPath, onLog = () => {}) {
  const image = `forge-py-val:${runId}`;
  if (builtPythonImages.has(image)) return image;
  const started = Date.now();
  onLog(`Installing Python dependencies & pytest inside Docker validation image (${image})...`);
  console.log(`[DEPS_INSTALL] Building Python validation image ${image} for ${repoPath}`);
  const dockerfile = path.join(ROOT, 'runner', 'Dockerfile.python');
  await exec('docker', ['build', '--tag', image, '--file', dockerfile, repoPath], { cwd: ROOT, timeout: 300000, maxBuffer: 8 * 1024 * 1024 });
  builtPythonImages.add(image);
  onLog(`Python dependency image (${image}) ready in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  return image;
}

function dockerPyArgs(image, repoPath, pytestArgs) {
  return ['run', '--rm', '--network', 'none', '--cpus', '1', '--memory', '512m', '--pids-limit', '64', '-v', `${repoPath}:/workspace`, '-w', '/workspace', image, 'python', '-m', 'pytest', ...pytestArgs];
}

async function runDynamicTaskValidation(runId, task, profile, repository, onGateComplete = () => {}, allGeneratedTests = [], onLog = () => {}) {
  const timeout = profile?.timeout_seconds || 120;
  const validationRepository = await prepareTaskValidationWorkspace(runId, task, repository, onLog);
  const repoPath = path.resolve(validationRepository.path);
  repository = validationRepository;
  const isPython = repository.language === 'python';
  const results = [];
  const pushCheck = check => {
    results.push(check);
    try { onGateComplete(check, [...results]); } catch { /* non-fatal */ }
    return check;
  };

  const testFiles = [...new Set((task.testFiles || []).map(f => path.resolve(repoPath, f)).filter(f => fs.existsSync(f)))];
  const implFiles = [...new Set((task.implementationFiles || []).map(f => path.resolve(repoPath, f)).filter(f => fs.existsSync(f)))];
  const relTestFiles = testFiles.map(f => path.relative(repoPath, f));
  // Ignore ALL generated task tests across the entire run during baseline & regression checks so sibling tasks never cross-contaminate
  const allIgnoreTests = [...new Set([...relTestFiles, ...(allGeneratedTests || [])].filter(f => fs.existsSync(path.resolve(repoPath, f))))];

  let pyImage = null;
  let pyVenvBin = null;
  if (isPython) {
    try {
      const venv = await bootstrapPythonVenv(repoPath, onLog);
      if (venv?.venvPy && fs.existsSync(venv.venvPy)) {
        pyVenvBin = venv.venvPy;
      }
    } catch { /* fall back to Docker image */ }
    if (!pyVenvBin) {
      try {
        pyImage = await ensurePythonValidationImage(runId, repoPath, onLog);
      } catch (err) {
        const fail = pushCheck({ checkName: 'baseline_integrity', command: 'docker build runner/Dockerfile.python', expectedExitCode: 0, exitCode: 1, status: 'FAIL', stdout: err.stdout || '', stderr: err.stderr || err.message, durationMs: 0 });
        return persistValidation(runId, task, profile, [fail]);
      }
    }
  } else if (repository.language === 'javascript') {
    try {
      await bootstrapNodeDependencies(repoPath, onLog);
    } catch (err) {
      onLog(`Dependency install warning: ${err.message}`);
    }
  }

  // 1. Baseline Integrity
  const baselineCmd = repository.baseline?.command || (isPython ? 'python -m pytest -x -q' : 'npm test');
  const [baseBin, ...baseArgs] = baselineCmd.split(/\s+/);
  const runJsBaselineCheck = (checkName, ignoredTests = []) => {
    const localVitest = path.join(repoPath, 'node_modules', '.bin', 'vitest');
    const excludeArgs = ignoredTests.flatMap(file => ['--exclude', file]);
    if (fs.existsSync(localVitest)) {
      return execShellCheck(checkName, localVitest, ['run', '--no-typecheck', ...excludeArgs], repoPath, 0, timeout);
    }
    let declaredManager = '';
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(repoPath, 'package.json'), 'utf8'));
      declaredManager = String(pkg.packageManager || '').split('@')[0].trim().toLowerCase();
    } catch { /* use detected command */ }
    if (declaredManager === 'nub') {
      const excludes = ignoredTests.map(file => ` --exclude ${JSON.stringify(file)}`).join('');
      return execShellCheck(checkName, 'sh', ['-c', `export PATH="$HOME/.nub/bin:$HOME/.bun/bin:$PATH" COREPACK_ENABLE_STRICT=0 npm_config_package_manager_strict=false; (command -v nub >/dev/null 2>&1 && nub run test) || (command -v pnpm >/dev/null 2>&1 && pnpm --config.package-manager-strict=false exec vitest run --no-typecheck${excludes}) || (npx -y pnpm@9 --config.package-manager-strict=false exec vitest run --no-typecheck${excludes})`], repoPath, 0, timeout);
    }
    if (baseBin === 'pnpm') {
      const excludes = ignoredTests.map(file => ` --exclude ${JSON.stringify(file)}`).join('');
      return execShellCheck(checkName, 'sh', ['-c', `export COREPACK_ENABLE_STRICT=0 npm_config_package_manager_strict=false; pnpm --config.package-manager-strict=false vitest run --no-typecheck${excludes} || npx -y pnpm@9 --config.package-manager-strict=false vitest run --no-typecheck${excludes}`], repoPath, 0, timeout);
    }
    return execShellCheck(checkName, baseBin, baseArgs, repoPath, 0, timeout);
  };
  if (isPython && pyVenvBin) {
    const ignoreArgs = allIgnoreTests.flatMap(f => ['--ignore', f]);
    const baseCheck = await execShellCheck('baseline_integrity', pyVenvBin, ['-m', 'pytest', '-x', '-q', ...ignoreArgs], repoPath, 0, timeout);
    pushCheck(baseCheck);
  } else if (isPython && pyImage) {
    const ignoreArgs = allIgnoreTests.flatMap(f => ['--ignore', f]);
    const baseCheck = await execShellCheck('baseline_integrity', 'docker', dockerPyArgs(pyImage, repoPath, ['-x', '-q', ...ignoreArgs]), ROOT, 0, timeout);
    pushCheck(baseCheck);
  } else if (repository.baseline && repository.baseline.status === 'PASS') {
    pushCheck({
      checkName: 'baseline_integrity',
      command: baselineCmd,
      expectedExitCode: 0,
      exitCode: repository.baseline.exitCode ?? 0,
      status: 'PASS',
      stdout: repository.baseline.stdout || 'Verified during Station 01 Intake.',
      stderr: repository.baseline.stderr || '',
      durationMs: repository.baseline.durationMs || 0
    });
  } else {
    pushCheck(await runJsBaselineCheck('baseline_integrity', allIgnoreTests));
  }

  const runner = isPython && pyVenvBin
    ? { bin: pyVenvBin, args: ['-m', 'pytest', '-x', '-q', ...relTestFiles], cwd: repoPath }
    : isPython && pyImage
      ? { bin: 'docker', args: dockerPyArgs(pyImage, repoPath, ['-x', '-q', ...relTestFiles]), cwd: ROOT }
      : { ...detectTestRunnerCommand(repoPath, testFiles, repository.language, implFiles), cwd: repoPath };

  // 2. Feature Discrimination (test suite must exist and FAIL against unmodified baseline)
  if (!testFiles.length) {
    pushCheck({ checkName: 'feature_discrimination', command: 'check materialized test files', expectedExitCode: 0, exitCode: 1, status: 'FAIL', stdout: '', stderr: 'No independent test files were materialized by the Test Designer.', durationMs: 0 });
  } else if (!implFiles.length) {
    pushCheck({ checkName: 'feature_discrimination', command: 'check materialized implementation files', expectedExitCode: 0, exitCode: 1, status: 'FAIL', stdout: '', stderr: 'No implementation files were materialized by the Solution Coder.', durationMs: 0 });
  } else {
    // Temporarily stash implementation files to verify tests fail on baseline, then restore
    const backups = implFiles.map(file => ({ file, content: fs.readFileSync(file, 'utf8') }));
    try {
      for (const { file } of backups) {
        const emptyStub = /\.py$/i.test(file)
          ? '# stashed baseline\n'
          : /\.(cpp|cc|cxx|h|hpp)$/i.test(file)
            ? '// stashed baseline\n'
            : /\.(ts|tsx|mjs)$/i.test(file)
              ? 'export {};\n'
              : 'module.exports = {};\n';
        fs.writeFileSync(file, emptyStub, 'utf8');
      }
      const disc = await execShellCheck('feature_discrimination', runner.bin, runner.args, runner.cwd, 'NON_ZERO', timeout);
      pushCheck(disc);
    } finally {
      for (const { file, content } of backups) fs.writeFileSync(file, content, 'utf8');
    }
  }

  // 3. Reference Solvability (independent tests must PASS against materialized reference solution)
  if (!testFiles.length || !implFiles.length) {
    pushCheck({ checkName: 'reference_solvability', command: `${runner.bin} ${runner.args.join(' ')}`, expectedExitCode: 0, exitCode: 1, status: 'FAIL', stdout: '', stderr: 'Cannot verify reference solvability without materialized implementation and test files.', durationMs: 0 });
  } else {
    const refCheck = await execShellCheck('reference_solvability', runner.bin, runner.args, runner.cwd, 0, timeout);
    pushCheck(refCheck);
  }

  // 4. Regression Safety (existing baseline test suite must still PASS with implementation in place)
  if (isPython && pyVenvBin) {
    const ignoreArgs = allIgnoreTests.flatMap(f => ['--ignore', f]);
    const regCheck = await execShellCheck('regression_safety', pyVenvBin, ['-m', 'pytest', '-x', '-q', ...ignoreArgs], repoPath, 0, timeout);
    pushCheck(regCheck);
  } else if (isPython && pyImage) {
    const ignoreArgs = allIgnoreTests.flatMap(f => ['--ignore', f]);
    const regCheck = await execShellCheck('regression_safety', 'docker', dockerPyArgs(pyImage, repoPath, ['-x', '-q', ...ignoreArgs]), ROOT, 0, timeout);
    pushCheck(regCheck);
  } else if (repository.language === 'cpp') {
    const regCheck = await execShellCheck('regression_safety', 'sh', ['-c', baselineCmd], repoPath, 0, timeout);
    pushCheck(regCheck);
  } else {
    const regCheck = await runJsBaselineCheck('regression_safety', allIgnoreTests);
    pushCheck(regCheck);
  }

  // 5. Mutation Sensitivity (tests must FAIL against an intentionally mutated implementation)
  if (!testFiles.length || !implFiles.length) {
    pushCheck({ checkName: 'mutation_sensitivity', command: `${runner.bin} ${runner.args.join(' ')} (mutant)`, expectedExitCode: 1, exitCode: 0, status: 'FAIL', stdout: '', stderr: 'Cannot verify mutation sensitivity without materialized implementation and test files.', durationMs: 0 });
  } else {
    const backups = implFiles.map(file => ({ file, content: fs.readFileSync(file, 'utf8') }));
    try {
      for (const { file, content } of backups) fs.writeFileSync(file, mutateSourceContent(content, file), 'utf8');
      const mutCheck = await execShellCheck('mutation_sensitivity', runner.bin, runner.args, runner.cwd, 'NON_ZERO', timeout);
      pushCheck(mutCheck);
    } finally {
      for (const { file, content } of backups) fs.writeFileSync(file, content, 'utf8');
    }
  }

  return persistValidation(runId, task, profile, results);
}

async function appendOracleResult(runId, task, validation, oracle) {
  const result = { checkName: 'harbor_oracle', command: oracle.command, expectedExitCode: 0, exitCode: oracle.exitCode, status: oracle.status === 'PASS' ? 'PASS' : oracle.status === 'NOT_RUN' ? 'NOT RUN' : 'FAIL', stdout: oracle.stdout || '', stderr: oracle.stderr || '', durationMs: oracle.durationMs || 0 };
  const stdout = await writeEvidence(runId, task.id, 'harbor-oracle-stdout', result.stdout);
  const stderr = await writeEvidence(runId, task.id, 'harbor-oracle-stderr', result.stderr);
  await query('INSERT INTO artifacts(artifact_id, run_id, task_id, kind, path, checksum, metadata_json) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (artifact_id) DO NOTHING', [stdout.artifactId, runId, `${runId}:${task.id}`, 'validation-stdout', stdout.path, stdout.checksum, JSON.stringify({ checkName: result.checkName })]);
  await query('INSERT INTO artifacts(artifact_id, run_id, task_id, kind, path, checksum, metadata_json) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (artifact_id) DO NOTHING', [stderr.artifactId, runId, `${runId}:${task.id}`, 'validation-stderr', stderr.path, stderr.checksum, JSON.stringify({ checkName: result.checkName })]);
  await query('INSERT INTO validation_check_runs(check_run_id, validation_run_id, check_name, command, exit_code, status, stdout_artifact_id, stderr_artifact_id, duration_ms) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (check_run_id) DO UPDATE SET exit_code=EXCLUDED.exit_code, status=EXCLUDED.status, duration_ms=EXCLUDED.duration_ms', [`check-${validation.validationRunId}-harbor-oracle`, validation.validationRunId, result.checkName, result.command, result.exitCode, result.status, stdout.artifactId, stderr.artifactId, result.durationMs]);
  const status = validation.status === 'PASS' && result.status === 'PASS' ? 'PASS' : 'FAIL';
  await query('UPDATE validation_runs SET status = $2 WHERE validation_run_id = $1', [validation.validationRunId, status]);
  return { ...validation, status, checks: [...validation.checks, result], artifacts: [...validation.artifacts, stdout, stderr] };
}

module.exports = { runTaskValidation, runDynamicTaskValidation, appendOracleResult };
