const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { query } = require('./db');

const exec = promisify(execFile);
const ROOT = path.join(__dirname, '..');

async function command(file, args, cwd) { const result = await exec(file, args, { cwd, maxBuffer: 2 * 1024 * 1024 }); return result.stdout.trim(); }
function filesIn(root) { const found = []; const walk = dir => { for (const name of fs.readdirSync(dir)) { if (['.git', 'node_modules', 'data'].includes(name)) continue; const full = path.join(dir, name); if (fs.statSync(full).isDirectory()) walk(full); else found.push(path.relative(root, full)); } }; walk(root); return found; }

function detectEcosystem(root) {
  const has = name => fs.existsSync(path.join(root, name));
  if (has('package.json')) return { language: 'javascript', testCommands: ['npm test'] };
  if (has('pytest.ini') || has('pyproject.toml') || has('setup.py') || has('setup.cfg') || has('requirements.txt')) {
    return { language: 'python', testCommands: ['python -m pytest -x -q'] };
  }
  return { language: 'unknown', testCommands: [] };
}

async function intakeRepository(input = {}, runId) {
  const sourceUrl = input.repository_url || null;
  const ref = input.ref || 'main';
  const fixturePath = path.join(ROOT, 'fixture-repo');
  const requestedPath = input.local_path ? path.resolve(input.local_path) : fixturePath;
  let localPath = requestedPath;
  if (sourceUrl && !sourceUrl.startsWith('local://')) {
    const cloneRoot = path.join(ROOT, 'data', 'workspaces', runId);
    fs.mkdirSync(path.dirname(cloneRoot), { recursive: true });
    await command('git', ['clone', '--depth', '1', '--branch', ref, sourceUrl, cloneRoot], ROOT);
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
  let commit = `local-${crypto.createHash('sha256').update(requestedPath).digest('hex').slice(0, 12)}`;
  try { commit = await command('git', ['rev-parse', 'HEAD'], sourceUrl ? localPath : requestedPath); } catch { /* local checkout may not have commits yet */ }
  const files = filesIn(localPath);
  const eco = detectEcosystem(localPath);
  const language = eco.language;
  const testCommands = eco.testCommands;
  const repositoryId = 'repo-' + crypto.createHash('sha256').update(requestedPath).digest('hex').slice(0, 12);
  const displayName = path.basename(requestedPath);
  await query('INSERT INTO repositories(repository_id, name, source_url, local_path) VALUES($1,$2,$3,$4) ON CONFLICT (repository_id) DO UPDATE SET source_url=EXCLUDED.source_url, local_path=EXCLUDED.local_path', [repositoryId, displayName, sourceUrl, requestedPath]);
  const snapshotId = 'snapshot-' + crypto.randomUUID().slice(0, 8);
  await query('INSERT INTO repository_snapshots(snapshot_id, repository_id, source_url, ref_name, source_commit_sha, local_path, language, test_commands, file_count) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)', [snapshotId, repositoryId, sourceUrl, ref, commit, localPath, language, JSON.stringify(testCommands), files.length]);
  return { repositoryId, snapshotId, source: sourceUrl || (requestedPath === fixturePath ? 'local fixture' : displayName), path: localPath, sourcePath: requestedPath, sourceCommit: commit, language, testCommands, files, tests: files.filter(f => /(^|\/)(test|tests|__tests__)\/|(\.test|\.spec)\./i.test(f)), baseline: 'pending' };
}

module.exports = { intakeRepository };
