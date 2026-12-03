const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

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

function extractInterfaceSignatures(repoRoot, implFiles, lang) {
  if (!repoRoot || !Array.isArray(implFiles) || !implFiles.length) return [];
  const extracted = [];
  for (const rel of implFiles) {
    const full = path.resolve(repoRoot, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
    const raw = fs.readFileSync(full, 'utf8');
    if (lang === 'python' && /\.py$/i.test(rel)) {
      try {
        const pyScript = [
          'import ast, json, sys',
          'tree = ast.parse(sys.stdin.read())',
          'out = []',
          'for node in tree.body:',
          '    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and not node.name.startswith("_"):',
          '        out.append(f"def {node.name}({ast.unparse(node.args)})" + (f" -> {ast.unparse(node.returns)}" if node.returns else ""))',
          '    elif isinstance(node, ast.ClassDef) and not node.name.startswith("_"):',
          '        bases = ", ".join(ast.unparse(b) for b in node.bases)',
          '        cls_sig = f"class {node.name}" + (f"({bases})" if bases else "")',
          '        methods = []',
          '        for item in node.body:',
          '            if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and (item.name == "__init__" or not item.name.startswith("_")):',
          '                methods.append(f"{item.name}({ast.unparse(item.args)})")',
          '        out.append(cls_sig + (f" — methods: {\', \'.join(methods)}" if methods else ""))',
          'print(json.dumps(out))'
        ].join('\n');
        const stdout = execFileSync('python3', ['-c', pyScript], { input: raw, encoding: 'utf8', timeout: 5000 });
        const parsed = JSON.parse(stdout.trim() || '[]');
        extracted.push(...parsed);
        continue;
      } catch { /* fallback to line scan */ }
    }
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (lang === 'cpp') {
        if (/^(?:class|struct)\s+[A-Za-z_]\w*/.test(trimmed) || /^(?:inline\s+|static\s+)?[A-Za-z_][\w:<>,\s*&]+\s+[A-Za-z_]\w*\s*\([^;{}]*\)\s*(?:const\s*)?(?:\{|;)/.test(trimmed)) {
          extracted.push(trimmed.replace(/\s*\{.*$/, '').replace(/;$/, '').trim());
        }
      } else {
        const m = line.match(/^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class|const)\s+([A-Za-z_]\w*[^\n{;]*)/);
        if (m) extracted.push(m[0].replace(/\s*\{.*$/, '').trim());
      }
    }
  }
  return [...new Set(extracted)].slice(0, 20);
}

function buildInstructionMd(run, task) {
  const repo = run.repository || {};
  const repoRoot = repo.path ? path.resolve(repo.path) : null;
  const lang = String(repo.language || 'javascript').toLowerCase();
  const spec = task.specification || {};
  const reqs = spec.requirements || task.requirements || [task.summary];
  const criteria = spec.acceptanceCriteria || task.checks || [];
  const implFiles = [...new Set([...(task.implementationFiles || []), ...(spec.targetModule ? [spec.targetModule] : []), ...(task.solutionPath ? [task.solutionPath] : [])])];
  const targetModule = spec.targetModule || implFiles[0] || 'see repository';
  const discoveredSigs = extractInterfaceSignatures(repoRoot, implFiles, lang);
  const declaredSymbols = Array.isArray(spec.exportedSymbols) ? spec.exportedSymbols : [];
  const mergedSymbols = [...new Set([...declaredSymbols, ...discoveredSigs])];

  const interfaceBlock = [
    `## Public Interface`,
    ``,
    `- **Target file to create/update:** \`${targetModule}\``,
    ...(mergedSymbols.length
      ? mergedSymbols.map(s => `- \`${s}\``)
      : [`- Export the public API for **${task.title}** from \`${targetModule}\`.`])
  ].join('\n');

  return [
    `# ${task.title}`,
    ``,
    `${task.summary || ''}`,
    ``,
    `## Repository Context`,
    `- **Repository:** \`${repo.source || 'repository'}\``,
    `- **Base Commit:** \`${repo.sourceCommit || 'unknown'}\``,
    `- **Language:** \`${lang}\``,
    `- **Difficulty:** \`${task.difficulty || 'medium'}\``,
    ``,
    interfaceBlock,
    ``,
    `## Functional Requirements`,
    ...reqs.map(r => `- ${r}`),
    ``,
    `## Acceptance Criteria`,
    ...criteria.map(c => `- ${c}`),
    ``,
    `## Constraints`,
    `- Preserve all existing repository behavior and ensure the existing regression test suite continues to pass.`,
    `- Do not rely on external network access or credentials at runtime or during test execution.`,
    spec.implementationNotes ? `\n## Implementation Notes\n\n${spec.implementationNotes}\n` : ''
  ].filter(v => v !== undefined && v !== null).join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

function buildTaskToml(run, task) {
  const repo = run.repository || {};
  const repoUrl = repo.sourceUrl || repo.source || 'local-fixture';
  const commit = repo.sourceCommit || '0000000000000000000000000000000000000000';
  return [
    `schema_version = "1.4"`,
    ``,
    `[metadata]`,
    `task_id = ${JSON.stringify(task.displayId || task.id)}`,
    `title = ${JSON.stringify(task.title)}`,
    `difficulty = ${JSON.stringify(task.difficulty || 'medium')}`,
    `category = ${JSON.stringify(task.family || 'feature-development')}`,
    `repository = ${JSON.stringify(repoUrl)}`,
    `base_commit = ${JSON.stringify(commit)}`,
    `language = ${JSON.stringify(repo.language || 'javascript')}`,
    `license = "BSD-3-Clause / MIT"`,
    ``,
    `[verifier]`,
    `timeout_sec = 600.0`,
    ``,
    `[agent]`,
    `timeout_sec = 900.0`,
    ``,
    `[environment]`,
    `build_timeout_sec = 600.0`,
    `cpus = 2`,
    `memory_mb = 2048`,
    `workdir = "/workspace"`,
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
      ? `RUN git init /workspace && git -C /workspace remote add origin ${repoUrl} && git -C /workspace fetch --depth 1 origin ${commit} && git -C /workspace checkout FETCH_HEAD`
      : `COPY . /workspace`;
    return [
      `FROM python:3.12-slim`,
      `RUN apt-get update && apt-get install -y --no-install-recommends git patch less && rm -rf /var/lib/apt/lists/*`,
      `WORKDIR /workspace`,
      cloneStep,
      `RUN if [ -f requirements.txt ]; then (pip install --no-cache-dir -r requirements.txt || true); fi && pip install --no-cache-dir pytest && (pip install --no-cache-dir -e . || true)`,
      `ENV PYTHONDONTWRITEBYTECODE=1`,
      ``
    ].join('\n');
  }
  if (lang === 'cpp') {
    const cloneStep = repoUrl
      ? `RUN git init /workspace && git -C /workspace remote add origin ${repoUrl} && git -C /workspace fetch --depth 1 origin ${commit} && git -C /workspace checkout FETCH_HEAD`
      : `COPY . /workspace`;
    return [
      `FROM gcc:13-bookworm`,
      `RUN apt-get update && apt-get install -y --no-install-recommends git patch cmake make ninja-build python3 && rm -rf /var/lib/apt/lists/*`,
      `WORKDIR /workspace`,
      cloneStep,
      `RUN cmake -S . -B .forge-build -DCMAKE_BUILD_TYPE=Release && cmake --build .forge-build --parallel 2`,
      ``
    ].join('\n');
  }
  const cloneStep = repoUrl
    ? `RUN git init /workspace && git -C /workspace remote add origin ${repoUrl} && git -C /workspace fetch --depth 1 origin ${commit} && git -C /workspace checkout FETCH_HEAD`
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
    : `(pnpm --config.package-manager-strict=false run build || ( [ -x node_modules/.bin/zshy ] && (cd packages/zod && ../../node_modules/.bin/zshy --project tsconfig.build.json) && (cd packages/mini && ../../node_modules/.bin/zshy --project tsconfig.build.json || true) ) || true)`;
  return [
    `FROM node:22-alpine`,
    `RUN apk add --no-cache git patch bash curl && npm install -g pnpm@9 && curl -fsSL https://raw.githubusercontent.com/nubjs/nub/0ae8783f1f93763c56dfc827892cfb679e8a0a77/install.sh | bash -s -- 0.8.3`,
    `ENV npm_config_package_manager_strict=false COREPACK_ENABLE_STRICT=0 HOME=/root PATH="/root/.nub/bin:${'${PATH}'}"`,
    `WORKDIR /workspace`,
    cloneStep,
    `RUN if [ "${declaredManager}" = "nub" ]; then ${nodeInstall} && ${nodeBuild}; elif [ -f pnpm-lock.yaml ] || [ -f pnpm-workspace.yaml ] || node -e 'process.exit(require("./package.json").workspaces ? 0 : 1)' 2>/dev/null; then if [ ! -f pnpm-workspace.yaml ] && [ -f package.json ]; then node -e 'const p=require("./package.json");const w=Array.isArray(p.workspaces)?p.workspaces:(p.workspaces&&p.workspaces.packages)||["packages/*"];require("fs").writeFileSync("pnpm-workspace.yaml","packages:\\n"+w.map(x=>"  - "+JSON.stringify(x)).join("\\n")+"\\n");'; fi && ${nodeInstall} && ${nodeBuild}; elif [ -f yarn.lock ]; then yarn install; elif [ ! -d node_modules ] && [ -f package.json ]; then (npm ci --no-audit --no-fund || npm install --no-audit --no-fund); fi`,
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

function buildHarborTestScript(run, task, relTestFiles, passToPassList) {
  const lang = String(run.repository?.language || 'javascript').toLowerCase();
  const stageTestCopies = relTestFiles.map(rel => {
    const base = path.basename(rel);
    return `if [ -f "/tests/${base}" ]; then mkdir -p "/workspace/${path.posix.dirname(rel.replace(/\\/g, '/'))}" && cp "/tests/${base}" "/workspace/${rel.replace(/\\/g, '/')}"; fi`;
  }).join('\n');
  const featureTargets = relTestFiles.map(f => `"${f.replace(/\\/g, '/')}"`).join(' ');

  if (lang === 'python') {
    const ignores = relTestFiles.map(f => `--ignore="${f.replace(/\\/g, '/')}"`).join(' ');
    return [
      `#!/usr/bin/env bash`,
      `set -uo pipefail`,
      `mkdir -p /logs/verifier`,
      `cd /workspace`,
      stageTestCopies,
      `# 1. Regression suite: if any existing test fails, reward is strictly 0.0`,
      `if ! python -m pytest -x -q ${ignores}; then`,
      `  echo "0.0" > /logs/verifier/reward.txt`,
      `  exit 0`,
      `fi`,
      `# 2. Feature suite: compute 1.0 if all pass, 0.0 on collection/import failure, or fractional share passed`,
      `python -m pytest -q --junitxml=/tmp/forge_feature_junit.xml ${featureTargets} || true`,
      `python - <<'PY'`,
      `import xml.etree.ElementTree as ET`,
      `from pathlib import Path`,
      `reward = 0.0`,
      `xml_path = Path("/tmp/forge_feature_junit.xml")`,
      `if xml_path.exists():`,
      `    root = ET.parse(xml_path).getroot()`,
      `    suites = list(root.findall("testsuite")) if root.tag == "testsuites" else [root]`,
      `    tests = sum(int(s.attrib.get("tests", 0)) for s in suites)`,
      `    failures = sum(int(s.attrib.get("failures", 0)) for s in suites)`,
      `    errors = sum(int(s.attrib.get("errors", 0)) for s in suites)`,
      `    skipped = sum(int(s.attrib.get("skipped", 0)) for s in suites)`,
      `    effective = tests - skipped`,
      `    if errors > 0 or effective <= 0:`,
      `        reward = 0.0`,
      `    elif failures == 0:`,
      `        reward = 1.0`,
      `    else:`,
      `        reward = round(max(0.0, (effective - failures) / effective), 4)`,
      `Path("/logs/verifier/reward.txt").write_text(f"{reward}\\n")`,
      `print(f"Harbor verifier reward: {reward}")`,
      `PY`,
      ``
    ].join('\n');
  }

  if (lang === 'cpp') {
    const implCpp = (task.implementationFiles || []).filter(f => /\.(cpp|cc|cxx)$/i.test(f)).map(f => `"${f.replace(/\\/g, '/')}"`).join(' ');
    return [
      `#!/usr/bin/env bash`,
      `set -uo pipefail`,
      `mkdir -p /logs/verifier`,
      `cd /workspace`,
      stageTestCopies,
      `# 1. Regression suite via CTest`,
      `if ! ctest --test-dir .forge-build --output-on-failure; then`,
      `  echo "0.0" > /logs/verifier/reward.txt`,
      `  exit 0`,
      `fi`,
      `# 2. Standalone C++17 feature test suite`,
      `mkdir -p .forge-build`,
      `if c++ -std=c++17 -Iinclude -Isrc -I. ${featureTargets} ${implCpp} src/lib_json/*.cpp -o .forge-build/forge_feature_test && ./.forge-build/forge_feature_test; then`,
      `  echo "1.0" > /logs/verifier/reward.txt`,
      `else`,
      `  echo "0.0" > /logs/verifier/reward.txt`,
      `fi`,
      ``
    ].join('\n');
  }

  // JavaScript / TypeScript (Zod Vitest, Nub, or Node --test)
  const regressionSample = (passToPassList || []).slice(0, 15).map(f => `"${f.replace(/\\/g, '/')}"`).join(' ');
  return [
    `#!/usr/bin/env bash`,
    `set -uo pipefail`,
    `mkdir -p /logs/verifier`,
    `cd /workspace`,
    stageTestCopies,
    `# Rebuild TypeScript workspaces if zshy is present so newly added modules are compiled`,
    `if [ -x node_modules/.bin/zshy ]; then`,
    `  (cd packages/zod && ../../node_modules/.bin/zshy --project tsconfig.build.json >/dev/null 2>&1 || true)`,
    `fi`,
    `# 1. Regression suite`,
    `if [ -x node_modules/.bin/vitest ]; then`,
    `  if ! ./node_modules/.bin/vitest run --no-typecheck ${regressionSample}; then echo "0.0" > /logs/verifier/reward.txt; exit 0; fi`,
    `  if ./node_modules/.bin/vitest run --no-typecheck ${featureTargets}; then echo "1.0" > /logs/verifier/reward.txt; else echo "0.0" > /logs/verifier/reward.txt; fi`,
    `elif command -v nub >/dev/null 2>&1 && node -e 'process.exit(require("./package.json").packageManager?.startsWith("nub@") ? 0 : 1)' 2>/dev/null; then`,
    `  if ! nub run test; then echo "0.0" > /logs/verifier/reward.txt; exit 0; fi`,
    `  if nub exec --node vitest run ${featureTargets}; then echo "1.0" > /logs/verifier/reward.txt; else echo "0.0" > /logs/verifier/reward.txt; fi`,
    `else`,
    `  if ! npm test; then echo "0.0" > /logs/verifier/reward.txt; exit 0; fi`,
    `  if node --test ${featureTargets || 'tests/tests.js'}; then echo "1.0" > /logs/verifier/reward.txt; else echo "0.0" > /logs/verifier/reward.txt; fi`,
    `fi`,
    ``
  ].join('\n');
}

function buildPackage(run, tasks) {
  const packageDir = path.join(PACKAGE_ROOT, run.id);
  fs.rmSync(packageDir, { recursive: true, force: true });
  fs.mkdirSync(packageDir, { recursive: true });
  const repoRoot = run.repository?.path ? path.resolve(run.repository.path) : null;
  const allGeneratedTests = new Set(tasks.flatMap(t => t.testFiles || (t.testPath ? [t.testPath] : [])));
  const baselinePassToPass = (run.repository?.tests || []).filter(f => !allGeneratedTests.has(f)).slice(0, 50);

  const taskPackages = tasks.map(task => {
    const taskDir = path.join(packageDir, 'tasks', task.id);
    fs.mkdirSync(taskDir, { recursive: true });

    // Strictly emit ONLY the 5 Harbor 0.25.x core components inside each task folder:
    // 1. instruction.md  2. task.toml  3. environment/  4. solution/  5. tests/
    const instructionFile = write(path.join(taskDir, 'instruction.md'), buildInstructionMd(run, task));
    const tomlFile = write(path.join(taskDir, 'task.toml'), buildTaskToml(run, task));
    const envDockerFile = write(path.join(taskDir, 'environment', 'Dockerfile'), buildEnvironmentDockerfile(run));
    const patchContent = buildUnifiedPatchForTask(run, task);
    const solPatchFile = write(path.join(taskDir, 'solution', 'solution.patch'), patchContent);
    const solveShFile = write(
      path.join(taskDir, 'solution', 'solve.sh'),
      `#!/usr/bin/env bash\nset -euo pipefail\ncd /workspace\ngit apply --whitespace=nowarn /solution/solution.patch || patch -p1 < /solution/solution.patch\n`
    );
    try { fs.chmodSync(solveShFile.path, 0o755); } catch { /* ignore */ }

    const relTestFiles = [...new Set(task.testFiles || (task.testPath ? [task.testPath] : []))];
    const copiedTestFiles = [];
    for (const rel of relTestFiles) {
      if (repoRoot) {
        const src = path.resolve(repoRoot, rel);
        if (fs.existsSync(src) && fs.statSync(src).isFile()) {
          copiedTestFiles.push(write(path.join(taskDir, 'tests', path.basename(rel)), fs.readFileSync(src, 'utf8')));
        }
      } else if (task.testPath && fs.existsSync(path.join(ROOT, task.testPath))) {
        copiedTestFiles.push(write(path.join(taskDir, 'tests', path.basename(rel)), fs.readFileSync(path.join(ROOT, task.testPath), 'utf8')));
      }
    }
    const failToPass = write(path.join(taskDir, 'tests', 'fail_to_pass.json'), JSON.stringify(relTestFiles, null, 2) + '\n');
    const passToPass = write(path.join(taskDir, 'tests', 'pass_to_pass.json'), JSON.stringify(baselinePassToPass, null, 2) + '\n');
    const testShFile = write(path.join(taskDir, 'tests', 'test.sh'), buildHarborTestScript(run, task, relTestFiles, baselinePassToPass));
    try { fs.chmodSync(testShFile.path, 0o755); } catch { /* ignore */ }

    const harborFiles = [
      { kind: 'harbor-instruction', path: instructionFile.path, checksum: instructionFile.checksum },
      { kind: 'harbor-toml', path: tomlFile.path, checksum: tomlFile.checksum },
      { kind: 'harbor-dockerfile', path: envDockerFile.path, checksum: envDockerFile.checksum },
      { kind: 'harbor-patch', path: solPatchFile.path, checksum: solPatchFile.checksum },
      { kind: 'harbor-solve', path: solveShFile.path, checksum: solveShFile.checksum },
      { kind: 'harbor-test-runner', path: testShFile.path, checksum: testShFile.checksum },
      { kind: 'harbor-fail-to-pass', path: failToPass.path, checksum: failToPass.checksum },
      { kind: 'harbor-pass-to-pass', path: passToPass.path, checksum: passToPass.checksum },
      ...copiedTestFiles.map(f => ({ kind: 'harbor-feature-test', path: f.path, checksum: f.checksum }))
    ];

    // Store per-task FORGE metadata outside the Harbor task directory (under packageRoot/metadata/) so taskDir has strictly the 5 Harbor components
    const taskManifest = write(
      path.join(packageDir, 'metadata', `${task.id}.manifest.json`),
      JSON.stringify({ schemaVersion: 'harbor.task/v1', harborVersion: '0.25.x', taskId: task.id, sourceCommit: run.repository.sourceCommit, files: harborFiles }, null, 2)
    );
    return { taskId: task.id, packagePath: taskDir, manifest: taskManifest, files: harborFiles };
  });

  const manifest = {
    format: 'harbor',
    harborVersion: '0.25.x',
    runId: run.id,
    sourceCommit: run.repository.sourceCommit,
    validationProfile: run.validationProfile,
    tasks: tasks.map(task => ({
      taskId: task.id,
      title: task.title,
      difficulty: task.difficulty,
      status: task.status,
      packagePath: `tasks/${task.id}`,
      manifestChecksum: taskPackages.find(item => item.taskId === task.id)?.manifest.checksum
    }))
  };
  const manifestFile = write(path.join(packageDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const evidence = write(path.join(packageDir, 'validation-evidence.json'), JSON.stringify(tasks.map(task => ({ taskId: task.id, validation: task.validation })), null, 2));
  return { format: 'harbor', harborVersion: '0.25.x', path: packageDir, manifest: manifestFile, evidence, taskPackages, checksum: checksum(JSON.stringify(manifest)) };
}

module.exports = { buildTaskArtifacts, buildPackage };
