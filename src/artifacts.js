const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const ARTIFACT_ROOT = path.join(ROOT, 'data', 'artifacts');
const PACKAGE_ROOT = path.join(ROOT, 'data', 'packages');
fs.mkdirSync(ARTIFACT_ROOT, { recursive: true });
fs.mkdirSync(PACKAGE_ROOT, { recursive: true });

function checksum(contents) { return `sha256:${crypto.createHash('sha256').update(contents).digest('hex')}`; }
function write(file, contents) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, contents); return { path: file, checksum: checksum(contents) }; }

function addedFilePatch(fileName, contents) {
  const lines = contents.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return [`--- /dev/null`, `+++ b/${fileName}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map(line => `+${line}`), ''].join('\n');
}

function buildTaskArtifacts(run, task) {
  const dir = path.join(ARTIFACT_ROOT, run.id, task.id.toLowerCase());
  const instruction = { taskId: task.id, title: task.title, family: task.family, difficulty: task.difficulty, requirements: task.requirements || [task.summary], acceptanceCriteria: task.checks, sourceCommit: run.repository.sourceCommit };
  const solutionPath = path.join(ROOT, task.solutionPath);
  const testPath = path.join(ROOT, task.testPath);
  const solution = fs.readFileSync(solutionPath, 'utf8');
  const tests = fs.readFileSync(testPath, 'utf8');
  const files = [
    { kind: 'task-specification', name: 'task.json', contents: JSON.stringify(instruction, null, 2) },
    { kind: 'reference-solution', name: 'reference-solution.js', contents: solution },
    { kind: 'reference-patch', name: 'reference.patch', contents: addedFilePatch(task.solutionPath, solution) },
    { kind: 'test-suite', name: 'tests.js', contents: tests }
  ];
  return files.map(file => { const result = write(path.join(dir, file.name), file.contents); return { taskId: task.id, kind: file.kind, path: result.path, checksum: result.checksum }; });
}

function buildInstructionMd(run, task) {
  const spec = task.specification || {};
  const reqs = spec.requirements || task.requirements || [task.summary];
  const criteria = spec.acceptanceCriteria || task.checks || [];
  const symbols = Array.isArray(spec.exportedSymbols) && spec.exportedSymbols.length
    ? `\n## Public Interface\n\n- Target module: \`${spec.targetModule || (task.implementationFiles || [])[0] || 'see repository'}\`\n${spec.exportedSymbols.map(s => `- \`${s}\``).join('\n')}\n`
    : '';
  return [
    `# ${task.title}`,
    ``,
    `${task.summary || ''}`,
    ``,
    `## Repository`,
    `- Source: \`${run.repository?.source || 'repository'}\``,
    `- Base Commit: \`${run.repository?.sourceCommit || 'unknown'}\``,
    `- Difficulty: \`${task.difficulty || 'medium'}\``,
    symbols.trim(),
    `## Requirements`,
    ...reqs.map(r => `- ${r}`),
    ``,
    `## Acceptance Criteria`,
    ...criteria.map(c => `- ${c}`),
    ``,
    spec.implementationNotes ? `## Notes\n\n${spec.implementationNotes}\n` : ''
  ].filter(Boolean).join('\n') + '\n';
}

function buildTaskToml(run, task) {
  const repo = run.repository || {};
  const repoUrl = repo.sourceUrl || repo.source || 'local-fixture';
  const commit = repo.sourceCommit || '0000000000000000000000000000000000000000';
  return [
    `version = "1.0"`,
    ``,
    `[metadata]`,
    `task_id = ${JSON.stringify(task.displayId || task.id)}`,
    `title = ${JSON.stringify(task.title)}`,
    `difficulty = ${JSON.stringify(task.difficulty || 'medium')}`,
    `category = ${JSON.stringify(task.family || 'feature-development')}`,
    `repository = ${JSON.stringify(repoUrl)}`,
    `base_commit = ${JSON.stringify(commit)}`,
    `language = ${JSON.stringify(repo.language || 'javascript')}`,
    `license = "MIT"`,
    ``,
    `[verifier]`,
    `timeout_sec = 300`,
    ``,
    `[agent]`,
    `timeout_sec = 600`,
    ``
  ].join('\n');
}

function buildEnvironmentDockerfile(run) {
  const repo = run.repository || {};
  const lang = String(repo.language || 'javascript').toLowerCase();
  const repoUrl = repo.sourceUrl;
  const commit = repo.sourceCommit;
  if (lang === 'python') {
    const cloneStep = repoUrl
      ? `RUN git clone ${repoUrl} /workspace && git -C /workspace checkout ${commit}`
      : `COPY . /workspace`;
    return [
      `FROM python:3.12-slim`,
      `RUN apt-get update && apt-get install -y --no-install-recommends git less && rm -rf /var/lib/apt/lists/*`,
      `WORKDIR /workspace`,
      cloneStep,
      `RUN if [ -f requirements.txt ]; then (pip install --no-cache-dir -r requirements.txt || true); fi && pip install --no-cache-dir pytest && (pip install --no-cache-dir -e . || true)`,
      `ENV PYTHONDONTWRITEBYTECODE=1`,
      ``
    ].join('\n');
  }
  if (lang === 'cpp') {
    const cloneStep = repoUrl
      ? `RUN git clone ${repoUrl} /workspace && git -C /workspace checkout ${commit}`
      : `COPY . /workspace`;
    return [
      `FROM gcc:13-bookworm`,
      `RUN apt-get update && apt-get install -y --no-install-recommends git cmake make && rm -rf /var/lib/apt/lists/*`,
      `WORKDIR /workspace`,
      cloneStep,
      `RUN cmake -S . -B .forge-build -DCMAKE_BUILD_TYPE=Release && cmake --build .forge-build --parallel 2`,
      ``
    ].join('\n');
  }
  const cloneStep = repoUrl
    ? `RUN git clone ${repoUrl} /workspace && git -C /workspace checkout ${commit}`
    : `COPY . /workspace`;
  let declaredManager = '';
  try {
    const pkgPath = repo.path ? path.join(repo.path, 'package.json') : null;
    const pkg = pkgPath && fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : {};
    declaredManager = String(pkg.packageManager || '').split('@')[0].trim().toLowerCase();
  } catch { /* use lockfile fallback */ }
  const nodeInstall = declaredManager === 'nub'
    ? `(nub install --frozen-lockfile || pnpm install --no-frozen-lockfile --ignore-scripts --config.package-manager-strict=false --config.strict-store-pkg-content-check=false)`
    : `pnpm install --no-frozen-lockfile --ignore-scripts --config.package-manager-strict=false --config.strict-store-pkg-content-check=false`;
  const nodeBuild = declaredManager === 'nub'
    ? `(nub run build || true)`
    : `(pnpm --config.package-manager-strict=false run build || true)`;
  return [
    `FROM node:22-alpine`,
    `RUN apk add --no-cache git bash curl && npm install -g pnpm@9 && curl -fsSL https://raw.githubusercontent.com/nubjs/nub/0ae8783f1f93763c56dfc827892cfb679e8a0a77/install.sh | bash -s -- 0.8.3`,
    `ENV npm_config_package_manager_strict=false COREPACK_ENABLE_STRICT=0 HOME=/root PATH="/root/.nub/bin:${'${PATH}'}"`,
    `WORKDIR /workspace`,
    cloneStep,
    `RUN if [ "${declaredManager}" = "nub" ]; then ${nodeInstall} && ${nodeBuild}; elif [ -f pnpm-lock.yaml ] || [ -f pnpm-workspace.yaml ]; then if [ ! -f pnpm-workspace.yaml ] && [ -f package.json ]; then node -e 'const p=require("./package.json");const w=Array.isArray(p.workspaces)?p.workspaces:(p.workspaces&&p.workspaces.packages)||["packages/*"];require("fs").writeFileSync("pnpm-workspace.yaml","packages:\\n"+w.map(x=>"  - "+JSON.stringify(x)).join("\\n")+"\\n");'; fi && ${nodeInstall} && ${nodeBuild}; elif [ -f yarn.lock ]; then yarn install; elif [ ! -d node_modules ] && [ -f package.json ]; then (npm ci --no-audit --no-fund || npm install --no-audit --no-fund); fi`,
    `ENV NODE_ENV=test`,
    ``
  ].join('\n');
}

function buildUnifiedPatchForTask(run, task) {
  const repoRoot = run.repository?.path ? path.resolve(run.repository.path) : null;
  const files = [...new Set(task.implementationFiles || [])];
  const chunks = [];
  for (const rel of files) {
    if (!repoRoot) continue;
    const full = path.resolve(repoRoot, rel);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      chunks.push(addedFilePatch(rel, fs.readFileSync(full, 'utf8')));
    }
  }
  if (chunks.length) return chunks.join('\n');
  const patchArtifact = (task.artifacts || []).find(a => a.kind === 'reference-patch' && fs.existsSync(a.path));
  if (patchArtifact) return fs.readFileSync(patchArtifact.path, 'utf8');
  return '# No patch materialized\n';
}

function buildHarborTestScript(run, task, relTestFiles) {
  const lang = String(run.repository?.language || 'javascript').toLowerCase();
  const featureTargets = relTestFiles.join(' ');
  let declaredManager = '';
  try {
    const pkgPath = run.repository?.path ? path.join(run.repository.path, 'package.json') : null;
    const pkg = pkgPath && fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : {};
    declaredManager = String(pkg.packageManager || '').split('@')[0].trim().toLowerCase();
  } catch { /* use npm fallback */ }
  if (lang === 'python') {
    const ignores = relTestFiles.map(f => `--ignore=${f}`).join(' ');
    return [
      `#!/usr/bin/env bash`,
      `set -uo pipefail`,
      `mkdir -p /logs/verifier`,
      `cp -r /tests/*.py /workspace/tests/ 2>/dev/null || true`,
      `cd /workspace`,
      `if ! python -m pytest -x -q ${ignores}; then echo "0.0" > /logs/verifier/reward.txt; exit 0; fi`,
      `if python -m pytest -x -q ${featureTargets}; then echo "1.0" > /logs/verifier/reward.txt; else echo "0.0" > /logs/verifier/reward.txt; fi`,
      ``
    ].join('\n');
  }
  const baselineCommand = declaredManager === 'nub' ? 'nub run test' : 'npm test';
  return [
    `#!/usr/bin/env bash`,
    `set -uo pipefail`,
    `mkdir -p /logs/verifier`,
    `cd /workspace`,
    `if ! ${baselineCommand}; then echo "0.0" > /logs/verifier/reward.txt; exit 0; fi`,
    `if node --test ${featureTargets || 'tests.js'}; then echo "1.0" > /logs/verifier/reward.txt; else echo "0.0" > /logs/verifier/reward.txt; fi`,
    ``
  ].join('\n');
}

function buildPackage(run, tasks) {
  const packageDir = path.join(PACKAGE_ROOT, run.id); fs.mkdirSync(packageDir, { recursive: true });
  const repoRoot = run.repository?.path ? path.resolve(run.repository.path) : null;
  const taskPackages = tasks.map(task => {
    const taskDir = path.join(packageDir, 'tasks', task.id);
    fs.mkdirSync(taskDir, { recursive: true });

    // 1. Copy existing generated artifacts (backward compatibility)
    const files = (task.artifacts || []).filter(artifact => fs.existsSync(artifact.path)).map(artifact => {
      const target = path.join(taskDir, path.basename(artifact.path));
      fs.copyFileSync(artifact.path, target);
      return { kind: artifact.kind, path: target, checksum: checksum(fs.readFileSync(target)) };
    });

    // 2. Write official Harbor 0.25.x 5-component structure
    const instructionFile = write(path.join(taskDir, 'instruction.md'), buildInstructionMd(run, task));
    const tomlFile = write(path.join(taskDir, 'task.toml'), buildTaskToml(run, task));
    const envDockerFile = write(path.join(taskDir, 'environment', 'Dockerfile'), buildEnvironmentDockerfile(run));
    const patchContent = buildUnifiedPatchForTask(run, task);
    const solPatchFile = write(path.join(taskDir, 'solution', 'solution.patch'), patchContent);
    const solveShFile = write(path.join(taskDir, 'solution', 'solve.sh'), `#!/usr/bin/env bash\nset -euo pipefail\ncd /workspace\ngit apply --whitespace=nowarn /solution/solution.patch || patch -p1 < /solution/solution.patch\n`);
    try { fs.chmodSync(solveShFile.path, 0o755); } catch { /* ignore */ }

    const relTestFiles = [...new Set(task.testFiles || (task.testPath ? [task.testPath] : []))];
    for (const rel of relTestFiles) {
      if (repoRoot) {
        const src = path.resolve(repoRoot, rel);
        if (fs.existsSync(src) && fs.statSync(src).isFile()) {
          write(path.join(taskDir, 'tests', path.basename(rel)), fs.readFileSync(src, 'utf8'));
        }
      }
    }
    const failToPass = write(path.join(taskDir, 'tests', 'fail_to_pass.json'), JSON.stringify(relTestFiles, null, 2));
    const passToPass = write(path.join(taskDir, 'tests', 'pass_to_pass.json'), JSON.stringify((run.repository?.tests || []).slice(0, 50), null, 2));
    const testShFile = write(path.join(taskDir, 'tests', 'test.sh'), buildHarborTestScript(run, task, relTestFiles));
    try { fs.chmodSync(testShFile.path, 0o755); } catch { /* ignore */ }

    const harborFiles = [
      ...files,
      { kind: 'harbor-instruction', path: instructionFile.path, checksum: instructionFile.checksum },
      { kind: 'harbor-toml', path: tomlFile.path, checksum: tomlFile.checksum },
      { kind: 'harbor-dockerfile', path: envDockerFile.path, checksum: envDockerFile.checksum },
      { kind: 'harbor-patch', path: solPatchFile.path, checksum: solPatchFile.checksum },
      { kind: 'harbor-solve', path: solveShFile.path, checksum: solveShFile.checksum },
      { kind: 'harbor-test-runner', path: testShFile.path, checksum: testShFile.checksum },
      { kind: 'harbor-fail-to-pass', path: failToPass.path, checksum: failToPass.checksum },
      { kind: 'harbor-pass-to-pass', path: passToPass.path, checksum: passToPass.checksum }
    ];

    const taskManifest = write(path.join(taskDir, 'manifest.json'), JSON.stringify({ schemaVersion: 'harbor.task/v1', harborVersion: '0.25.x', taskId: task.id, sourceCommit: run.repository.sourceCommit, files: harborFiles }, null, 2));
    return { taskId: task.id, packagePath: taskDir, manifest: taskManifest, files: harborFiles };
  });
  const manifest = { format: 'harbor', harborVersion: '0.25.x', runId: run.id, sourceCommit: run.repository.sourceCommit, validationProfile: run.validationProfile, tasks: tasks.map(task => ({ taskId: task.id, title: task.title, difficulty: task.difficulty, status: task.status, packagePath: `tasks/${task.id}`, manifestChecksum: taskPackages.find(item => item.taskId === task.id)?.manifest.checksum })) };
  const manifestFile = write(path.join(packageDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const evidence = write(path.join(packageDir, 'validation-evidence.json'), JSON.stringify(tasks.map(task => ({ taskId: task.id, validation: task.validation })), null, 2));
  return { format: 'harbor', harborVersion: '0.25.x', path: packageDir, manifest: manifestFile, evidence, taskPackages, checksum: checksum(JSON.stringify(manifest)) };
}

module.exports = { buildTaskArtifacts, buildPackage };
