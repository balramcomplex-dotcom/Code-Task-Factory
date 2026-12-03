const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { query } = require('./db');
const { profileRepository } = require('./repo-profiler');
const { validateTrack1Intake, validateTrack1Snapshot } = require('./track1');

const exec = promisify(execFile);
const ROOT = path.join(__dirname, '..');

async function command(file, args, cwd) { const result = await exec(file, args, { cwd, maxBuffer: 2 * 1024 * 1024 }); return result.stdout.trim(); }
function filesIn(root) { const found = []; const walk = dir => { for (const name of fs.readdirSync(dir)) { if (['.git', 'node_modules', 'data', '.forge-build', '.forge-venv'].includes(name)) continue; const full = path.join(dir, name); if (fs.statSync(full).isDirectory()) walk(full); else found.push(path.relative(root, full)); } }; walk(root); return found; }

function detectEcosystem(root) {
  const has = name => fs.existsSync(path.join(root, name));
  if (has('package.json')) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      const declared = String(pkg.packageManager || '').split('@')[0].trim().toLowerCase();
      if (declared === 'nub') return { language: 'javascript', testCommands: ['nub run test'] };
      if (declared === 'pnpm') return { language: 'javascript', testCommands: ['pnpm test'] };
      if (declared === 'yarn') return { language: 'javascript', testCommands: ['yarn test'] };
      if (declared === 'npm') return { language: 'javascript', testCommands: ['npm test'] };
    } catch { /* fall through to lockfile detection */ }
  }
  if (has('pnpm-lock.yaml') || has('pnpm-workspace.yaml')) return { language: 'javascript', testCommands: ['pnpm test'] };
  if (has('package.json')) return { language: 'javascript', testCommands: ['npm test'] };
  if (has('CMakeLists.txt')) {
    return { language: 'cpp', testCommands: ['cmake -S . -B .forge-build -DCMAKE_BUILD_TYPE=Release && cmake --build .forge-build --parallel 2 && ctest --test-dir .forge-build --output-on-failure'] };
  }
  if (has('meson.build')) {
    return { language: 'cpp', testCommands: ['meson setup .forge-build && meson test -C .forge-build --print-errorlogs'] };
  }
  if (has('go.mod')) return { language: 'go', testCommands: ['go test ./...'] };
  if (has('Cargo.toml')) return { language: 'rust', testCommands: ['cargo test --all-targets'] };
  if (has('pom.xml')) return { language: 'java', testCommands: ['mvn test -q'] };
  if (has('gradlew')) return { language: 'java', testCommands: ['sh ./gradlew test --no-daemon'] };
  if (has('pytest.ini') || has('pyproject.toml') || has('setup.py') || has('setup.cfg') || has('requirements.txt')) {
    return { language: 'python', testCommands: ['python3 -m pytest -x -q'] };
  }
  return { language: 'unknown', testCommands: [] };
}

function repoDisplayName(sourceUrl, requestedPath, fixturePath) {
  if (sourceUrl) {
    return sourceUrl.replace(/\/+$/, '').replace(/\.git$/i, '').split('/').slice(-2).join('/') || sourceUrl;
  }
  return requestedPath === fixturePath ? 'local fixture' : path.basename(requestedPath);
}

async function intakeRepository(input = {}, runId) {
  if (input.track === 'track1') validateTrack1Intake(input);
  const sourceUrl = input.repository_url ? String(input.repository_url).trim() : null;
  const ref = String(input.base_commit || input.ref || 'main').trim();
  const fixturePath = path.join(ROOT, 'fixture-repo');
  const requestedPath = input.local_path ? path.resolve(input.local_path) : fixturePath;
  let localPath = requestedPath;
  if (sourceUrl && !sourceUrl.startsWith('local://')) {
    const cloneRoot = path.join(ROOT, 'data', 'workspaces', runId);
    fs.rmSync(cloneRoot, { recursive: true, force: true });
    if (/^[0-9a-f]{40}$/i.test(ref)) {
      fs.mkdirSync(cloneRoot, { recursive: true });
      await command('git', ['init'], cloneRoot);
      await command('git', ['remote', 'add', 'origin', sourceUrl], cloneRoot);
      await command('git', ['fetch', '--depth', '1', 'origin', ref], cloneRoot);
      await command('git', ['checkout', 'FETCH_HEAD'], cloneRoot);
    } else {
      fs.mkdirSync(path.dirname(cloneRoot), { recursive: true });
      await command('git', ['clone', '--depth', '1', '--branch', ref, sourceUrl, cloneRoot], ROOT);
    }
    localPath = cloneRoot;
  } else {
    if (!fs.existsSync(requestedPath)) throw new Error(`Repository path does not exist: ${requestedPath}`);
    // Isolate local repositories into a per-run workspace copy (only keep fixture-repo in-place for read-only local-contract mode)
    const isLocalContractFixture = requestedPath === fixturePath && String(input.llm?.provider || '').toLowerCase() === 'local-contract';
    if (!isLocalContractFixture) {
      const workspaceRoot = path.join(ROOT, 'data', 'workspaces', runId);
      fs.mkdirSync(path.dirname(workspaceRoot), { recursive: true });
      fs.cpSync(requestedPath, workspaceRoot, {
        recursive: true,
        verbatimSymlinks: true,
        filter: src => path.basename(src) !== '.git'
      });
      localPath = workspaceRoot;
    }
  }
  if (!fs.existsSync(localPath)) throw new Error(`Repository path does not exist: ${localPath}`);
  const identityKey = sourceUrl || requestedPath;
  let commit = `local-${crypto.createHash('sha256').update(identityKey).digest('hex').slice(0, 12)}`;
  try { commit = await command('git', ['rev-parse', 'HEAD'], sourceUrl ? localPath : requestedPath); } catch { /* local checkout may not have commits yet */ }
  const files = filesIn(localPath);
  const eco = detectEcosystem(localPath);
  const language = eco.language;
  if (input.track === 'track1') validateTrack1Snapshot({ sourceUrl, source: sourceUrl || requestedPath, language }, commit);
  const testCommands = eco.testCommands;
  const repositoryId = 'repo-' + crypto.createHash('sha256').update(identityKey).digest('hex').slice(0, 12);
  const displayName = repoDisplayName(sourceUrl, requestedPath, fixturePath);
  await query('INSERT INTO repositories(repository_id, name, source_url, local_path) VALUES($1,$2,$3,$4) ON CONFLICT (repository_id) DO UPDATE SET name=EXCLUDED.name, source_url=EXCLUDED.source_url, local_path=EXCLUDED.local_path', [repositoryId, displayName, sourceUrl, sourceUrl ? localPath : requestedPath]);
  const snapshotId = 'snapshot-' + crypto.randomUUID().slice(0, 8);
  await query('INSERT INTO repository_snapshots(snapshot_id, repository_id, source_url, ref_name, source_commit_sha, local_path, language, test_commands, file_count) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)', [snapshotId, repositoryId, sourceUrl, ref, commit, localPath, language, JSON.stringify(testCommands), files.length]);
  const tests = files.filter(f => /(^|\/)(test|tests|__tests__)\/|(\.test|\.spec)\./i.test(f));
  const staticProfile = profileRepository({ path: localPath, source: displayName, language, files, tests });
  return { repositoryId, snapshotId, source: displayName, sourceUrl, path: localPath, sourcePath: sourceUrl || requestedPath, sourceCommit: commit, language, testCommands, files, tests, staticProfile, baseline: 'pending' };
}

module.exports = { intakeRepository, detectEcosystem };
