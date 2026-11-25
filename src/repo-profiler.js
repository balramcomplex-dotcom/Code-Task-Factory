const fs = require('node:fs');
const path = require('node:path');

function readTextSafe(filePath, maxBytes = 64 * 1024) {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return '';
    return fs.readFileSync(filePath, 'utf8').slice(0, maxBytes);
  } catch {
    return '';
  }
}

function parsePythonManifest(repoRoot) {
  const pyproject = readTextSafe(path.join(repoRoot, 'pyproject.toml'));
  const setupCfg = readTextSafe(path.join(repoRoot, 'setup.cfg'));
  const reqTxt = readTextSafe(path.join(repoRoot, 'requirements.txt'));

  const nameMatch = pyproject.match(/^\s*name\s*=\s*["']([^"']+)["']/m) || setupCfg.match(/^\s*name\s*=\s*([^\s#]+)/m);
  const pyVerMatch = pyproject.match(/requires-python\s*=\s*["']([^"']+)["']/);
  const deps = new Set();

  // Extract quoted package names inside dependencies = [ ... ]
  const depBlocks = pyproject.match(/(?:dependencies|dev|test|tests)\s*=\s*\[([\s\S]*?)\]/g) || [];
  for (const block of depBlocks) {
    for (const m of block.matchAll(/["']([A-Za-z0-9_.-]+)/g)) {
      deps.add(m[1]);
    }
  }
  for (const line of reqTxt.split(/\r?\n/)) {
    const clean = line.trim().replace(/#.*$/, '').trim();
    const m = clean.match(/^([A-Za-z0-9_.-]+)/);
    if (m) deps.add(m[1]);
  }

  // Detect import root (src/<pkg> vs <pkg>)
  let importRoot = '';
  let sourceDir = 'src';
  const srcDir = path.join(repoRoot, 'src');
  if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
    const pkgs = fs.readdirSync(srcDir).filter(d => {
      const full = path.join(srcDir, d);
      return fs.statSync(full).isDirectory() && fs.existsSync(path.join(full, '__init__.py'));
    });
    if (pkgs.length) {
      importRoot = pkgs[0];
      sourceDir = `src/${pkgs[0]}`;
    }
  } else {
    const pkgs = fs.readdirSync(repoRoot).filter(d => {
      if (d.startsWith('.') || ['tests', 'test', 'docs', 'examples', 'scripts'].includes(d)) return false;
      const full = path.join(repoRoot, d);
      return fs.statSync(full).isDirectory() && fs.existsSync(path.join(full, '__init__.py'));
    });
    if (pkgs.length) {
      importRoot = pkgs[0];
      sourceDir = pkgs[0];
    }
  }

  return {
    ecosystem: 'python',
    packageName: nameMatch ? nameMatch[1] : (importRoot || path.basename(repoRoot)),
    packageManager: 'pip',
    moduleSystem: 'python-package',
    typescript: false,
    pythonVersion: pyVerMatch ? pyVerMatch[1] : '>=3.10',
    importRoot: importRoot || (nameMatch ? nameMatch[1].replace(/-/g, '_') : path.basename(repoRoot)),
    sourceDir,
    testRunner: 'pytest',
    testCommand: 'python -m pytest -x -q',
    dependencies: [...deps].sort(),
    devDependencies: ['pytest'],
    workspacePackages: []
  };
}

function parseJsManifest(repoRoot) {
  const pkgRaw = readTextSafe(path.join(repoRoot, 'package.json'));
  let pkg = {};
  try { pkg = pkgRaw ? JSON.parse(pkgRaw) : {}; } catch { pkg = {}; }

  const hasPnpm = fs.existsSync(path.join(repoRoot, 'pnpm-lock.yaml')) || fs.existsSync(path.join(repoRoot, 'pnpm-workspace.yaml'));
  const hasYarn = fs.existsSync(path.join(repoRoot, 'yarn.lock'));
  const hasTs = fs.existsSync(path.join(repoRoot, 'tsconfig.json')) || Boolean(pkg.devDependencies?.typescript || pkg.dependencies?.typescript);

  const deps = new Set(Object.keys(pkg.dependencies || {}));
  const devDeps = new Set(Object.keys(pkg.devDependencies || {}));
  const workspacePackages = [];

  const packagesDir = path.join(repoRoot, 'packages');
  if (fs.existsSync(packagesDir) && fs.statSync(packagesDir).isDirectory()) {
    for (const sub of fs.readdirSync(packagesDir).slice(0, 12)) {
      const subPkgPath = path.join(packagesDir, sub, 'package.json');
      const subRaw = readTextSafe(subPkgPath);
      if (!subRaw) continue;
      try {
        const subPkg = JSON.parse(subRaw);
        workspacePackages.push({ name: subPkg.name || sub, dir: `packages/${sub}` });
        for (const k of Object.keys(subPkg.dependencies || {})) deps.add(k);
        for (const k of Object.keys(subPkg.devDependencies || {})) devDeps.add(k);
      } catch { /* ignore */ }
    }
  }

  const allDeps = new Set([...deps, ...devDeps]);
  const testScript = String(pkg.scripts?.test || '');
  let testRunner = 'node:test';
  if (allDeps.has('vitest') || testScript.includes('vitest')) testRunner = 'vitest';
  else if (allDeps.has('jest') || testScript.includes('jest')) testRunner = 'jest';
  else if (allDeps.has('mocha') || testScript.includes('mocha')) testRunner = 'mocha';

  const declaredPackageManager = String(pkg.packageManager || '').split('@')[0].trim().toLowerCase();
  const packageManager = ['nub', 'pnpm', 'yarn', 'npm'].includes(declaredPackageManager)
    ? declaredPackageManager
    : hasPnpm ? 'pnpm' : hasYarn ? 'yarn' : 'npm';
  const primaryWs = workspacePackages.find(w => w.dir === 'packages/zod' || w.name === pkg.name) || workspacePackages.find(w => !/bench|docs|playground/i.test(w.dir)) || workspacePackages[0];
  const sourceDir = primaryWs ? `${primaryWs.dir}/src` : (fs.existsSync(path.join(repoRoot, 'src')) ? 'src' : '.');

  return {
    ecosystem: hasTs ? 'typescript' : 'javascript',
    packageName: pkg.name || path.basename(repoRoot),
    packageManager,
    moduleSystem: pkg.type === 'module' || hasTs ? 'esm' : 'commonjs',
    typescript: hasTs,
    importRoot: pkg.name || path.basename(repoRoot),
    sourceDir,
    testRunner,
    testCommand: packageManager === 'nub' ? 'nub run test' : packageManager === 'pnpm' ? 'pnpm test' : packageManager === 'yarn' ? 'yarn test' : 'npm test',
    dependencies: [...deps].sort(),
    devDependencies: [...devDeps].sort(),
    workspacePackages,
    scripts: Object.keys(pkg.scripts || {}).slice(0, 15)
  };
}

function parseCppManifest(repoRoot) {
  const cmake = readTextSafe(path.join(repoRoot, 'CMakeLists.txt'));
  const projMatch = cmake.match(/project\s*\(\s*([A-Za-z0-9_.-]+)/i);
  const stdMatch = cmake.match(/CMAKE_CXX_STANDARD\s+(\d+)/);
  const targets = [];
  for (const m of cmake.matchAll(/(?:add_library|add_executable)\s*\(\s*([A-Za-z0-9_.-]+)/gi)) {
    if (!targets.includes(m[1])) targets.push(m[1]);
  }
  return {
    ecosystem: 'cpp',
    packageName: projMatch ? projMatch[1] : path.basename(repoRoot),
    packageManager: 'cmake',
    moduleSystem: 'cpp-headers',
    typescript: false,
    cxxStandard: stdMatch ? `C++${stdMatch[1]}` : 'C++17',
    importRoot: fs.existsSync(path.join(repoRoot, 'include')) ? 'include' : 'src',
    sourceDir: fs.existsSync(path.join(repoRoot, 'src')) ? 'src' : '.',
    testRunner: 'ctest',
    testCommand: 'cmake -S . -B .forge-build && cmake --build .forge-build --parallel 2 && ctest --test-dir .forge-build --output-on-failure',
    dependencies: [],
    devDependencies: ['cmake', 'ctest'],
    targets: targets.slice(0, 15),
    workspacePackages: []
  };
}

function extractPublicApi(repoRoot, language, manifest, files = []) {
  const symbols = new Set();
  const entrypoints = [];

  if (language === 'python') {
    const initCandidates = files.filter(f => /(^|\/)__init__\.py$/.test(f) && !/(^|\/)(tests?|docs?|examples?)\//.test(f)).slice(0, 5);
    for (const rel of initCandidates) {
      const content = readTextSafe(path.join(repoRoot, rel), 24 * 1024);
      if (!content) continue;
      entrypoints.push(rel);
      for (const m of content.matchAll(/from\s+\.[A-Za-z0-9_.]+\s+import\s+([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?/g)) {
        symbols.add(m[2] || m[1]);
      }
      for (const m of content.matchAll(/^(?:class|def)\s+([A-Za-z_]\w*)/gm)) {
        if (!m[1].startsWith('_')) symbols.add(m[1]);
      }
    }
  } else if (language === 'javascript') {
    const indexCandidates = files.filter(f => /(^|\/)(index|mod)\.(ts|js|cjs|mjs)$/.test(f) && !/(^|\/)(tests?|__tests__|dist|build|docs)\//.test(f)).slice(0, 6);
    for (const rel of indexCandidates) {
      const content = readTextSafe(path.join(repoRoot, rel), 24 * 1024);
      if (!content) continue;
      entrypoints.push(rel);
      for (const m of content.matchAll(/export\s+(?:async\s+)?(?:function|class|const|let|type|interface)\s+([A-Za-z_]\w*)/g)) {
        symbols.add(m[1]);
      }
      for (const m of content.matchAll(/module\.exports\s*=\s*\{([^}]+)\}/g)) {
        for (const name of m[1].split(',').map(s => s.trim().split(':')[0].trim()).filter(Boolean)) {
          if (/^[A-Za-z_]\w*$/.test(name)) symbols.add(name);
        }
      }
    }
  } else if (language === 'cpp') {
    const headers = files.filter(f => /^include\/.+\.(h|hpp)$/.test(f)).slice(0, 8);
    for (const rel of headers) {
      const content = readTextSafe(path.join(repoRoot, rel), 24 * 1024);
      if (!content) continue;
      entrypoints.push(rel);
      for (const m of content.matchAll(/^\s*(?:class|struct|namespace)\s+(?:JSON_API\s+)?([A-Za-z_]\w*)/gm)) {
        symbols.add(m[1]);
      }
    }
  }

  return {
    entrypoints,
    alreadyImplementedSymbols: [...symbols].sort().slice(0, 80)
  };
}

function pickTestExemplar(repoRoot, testFiles = [], language = 'javascript') {
  const candidates = (testFiles || []).filter(f => {
    if (language === 'python') return /\.py$/i.test(f) && !/conftest\.py$/i.test(f);
    if (language === 'cpp') return /\.(cpp|cc|cxx)$/i.test(f);
    return /\.(test|spec)\.(js|cjs|mjs|ts|tsx)$/i.test(f);
  });

  let best = null;
  for (const rel of candidates.slice(0, 25)) {
    const full = path.join(repoRoot, rel);
    const content = readTextSafe(full, 8 * 1024);
    if (!content) continue;
    const lines = content.split(/\r?\n/);
    if (lines.length >= 8 && lines.length <= 60) {
      best = { path: rel, lines: lines.length, snippet: lines.slice(0, 35).join('\n') };
      break;
    }
    if (!best) {
      best = { path: rel, lines: lines.length, snippet: lines.slice(0, 30).join('\n') };
    }
  }
  return best;
}

function buildTestConventionSamples(repoRoot, testFiles = [], language = 'javascript') {
  const allCandidates = (testFiles || []).filter(rel => {
    const normalized = String(rel).replace(/\\/g, '/');
    if (language === 'python') return /\.py$/i.test(normalized);
    if (language === 'cpp') return /\.(cpp|cc|cxx|hpp|h)$/i.test(normalized);
    return /\.(test|spec)\.(js|cjs|mjs|ts|tsx)$/i.test(normalized);
  });
  const likelyTestPath = rel => language === 'cpp'
    ? /(^|\/)(test|tests|src\/test_lib_json|src\/jsontestrunner)(\/|$)/i.test(rel)
    : language === 'python'
      ? /(^|\/)(test|tests)(\/|$)/i.test(rel)
      : /(^|\/)(test|tests|__tests__)(\/|$)/i.test(rel);
  const testPathCandidates = allCandidates.filter(likelyTestPath);
  const candidates = testPathCandidates.length ? testPathCandidates : allCandidates;
  const conftest = language === 'python'
    ? candidates.find(rel => /(^|\/)conftest\.py$/i.test(rel))
    : null;
  const pickedExemplar = pickTestExemplar(repoRoot, candidates, language)?.path;
  // Generated task tests are useful evidence only when no repository-owned
  // test exists. Prefer the upstream suite so a previous FORGE run cannot
  // teach the next run an already-generated mistake.
  const exemplar = pickedExemplar && !/(^|\/)(forge_|task[-_]|generated)/i.test(pickedExemplar)
    ? pickedExemplar
    : null;
  const ranked = [...new Set([
    exemplar,
    conftest,
    ...candidates
      .filter(rel => rel !== exemplar && rel !== conftest)
      .sort((a, b) => {
        const score = rel => {
          const text = readTextSafe(path.join(repoRoot, rel), 6000);
          let value = 0;
          if (/^\s*(from|import|#include|const .*require|import\s)/m.test(text)) value += 3;
          if (/pytest\.fixture|CliRunner|describe\s*\(|TEST\s*\(|assert\s*\(/.test(text)) value += 2;
          if (/(^|\/)(test|tests|src\/test_lib_json)(\/|$)/i.test(rel)) value += 2;
          if (/(forge_|task[-_]|generated)/i.test(rel)) value -= 8;
          return value;
        };
        return score(b) - score(a);
      })
  ].filter(Boolean))].slice(0, 3);

  const samples = [];
  for (const rel of ranked) {
    const content = readTextSafe(path.join(repoRoot, rel), 7000);
    if (!content) continue;
    const lines = content.split(/\r?\n/).slice(0, 90);
    samples.push({ path: rel, content: lines.join('\n').slice(0, 3200) });
  }
  return samples;
}

function inferTestConventionGuidance(language, manifest, samples = []) {
  const text = samples.map(sample => sample.content).join('\n');
  const guidance = [];
  if (language === 'python') {
    guidance.push('Mirror the existing Python test import paths and pytest collection style exactly.');
    if (/pytest\.fixture/.test(text)) guidance.push('Use only fixtures demonstrated by the samples or listed in availableFixtures.');
    if (/CliRunner/.test(text)) guidance.push('Invoke Click commands through CliRunner rather than calling command objects directly.');
    if (/pytest\.raises/.test(text)) guidance.push('Use pytest.raises with the repository exception style.');
    if (/from\s+[^\s]+\s+import/.test(text)) guidance.push('Prefer the same from-module import form shown in the samples.');
  } else if (language === 'cpp') {
    guidance.push('Mirror the sample include paths, namespace, test entry point, and assertion style.');
    if (/#include\s*[<"]json\/json\.h[>"]/.test(text)) guidance.push('Use the repository json/json.h include and its actual parsing APIs; do not invent convenience parse helpers.');
    if (/\bassert\s*\(/.test(text)) guidance.push('Use standalone assertions and return 0, matching the existing executable test style.');
    if (/namespace\s+Json/.test(text)) guidance.push('Keep new APIs in the namespace used by the repository tests.');
  } else {
    guidance.push(`Mirror the repository ${manifest?.moduleSystem || 'module'} imports, test blocks, and assertion library shown in the samples.`);
    if (/\bdescribe\s*\(/.test(text)) guidance.push('Keep the existing describe/it or describe/test nesting and lifecycle hooks.');
    if (/\bexpect\s*\(/.test(text)) guidance.push('Use the repository assertion API rather than introducing another test dependency.');
    if (/\brequire\s*\(/.test(text)) guidance.push('Preserve CommonJS require/module resolution where shown.');
  }
  return guidance;
}

function extractAvailableTestFixtures(repoRoot, files = [], language = 'javascript') {
  if (language === 'python') {
    const fixtures = new Set(['monkeypatch', 'capsys', 'capfd', 'caplog', 'tmp_path', 'recwarn']);
    const conftestFiles = files.filter(f => /(^|\/)conftest\.py$/i.test(f)).slice(0, 6);
    for (const rel of conftestFiles) {
      const content = readTextSafe(path.join(repoRoot, rel), 24 * 1024);
      if (!content) continue;
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (/^\s*@pytest\.fixture\b/.test(lines[i])) {
          for (let j = i + 1; j < Math.min(lines.length, i + 5); j++) {
            const fn = lines[j].match(/^\s*def\s+([A-Za-z_]\w*)\s*\(/);
            if (fn) {
              fixtures.add(fn[1]);
              break;
            }
          }
        }
      }
    }
    return [...fixtures];
  }
  return [];
}

function discoverTestDirectory(files = [], tests = [], language = 'javascript', sourceDir = 'src') {
  if (!tests.length) {
    return language === 'python' ? 'tests' : language === 'cpp' ? 'src' : sourceDir;
  }
  // Group existing test files by their parent directory and pick the most populated unit-test directory
  // preferring directories under the primary sourceDir when present (e.g. Vitest project roots)
  const dirCounts = new Map();
  for (const t of tests) {
    const dir = path.posix.dirname(t.replace(/\\/g, '/'));
    if (!dir || dir === '.') continue;
    dirCounts.set(dir, (dirCounts.get(dir) || 0) + 1);
  }
  const ranked = [...dirCounts.entries()].sort((a, b) => {
    const aInSrc = a[0].startsWith(sourceDir) ? 1 : 0;
    const bInSrc = b[0].startsWith(sourceDir) ? 1 : 0;
    if (aInSrc !== bInSrc) return bInSrc - aInSrc;
    return b[1] - a[1];
  });
  return ranked[0]?.[0] || path.posix.dirname(tests[0]);
}

function buildDynamicExecutionPlan(repoRoot, language, manifest, files = [], tests = []) {
  const testDir = discoverTestDirectory(files, tests, language, manifest.sourceDir);
  const installSteps = [];
  const compileSteps = [];
  let baselineTestCmd = manifest.testCommand;
  let singleTestCmdTemplate = '';
  let testHarnessStyle = 'standard';

  if (language === 'python') {
    installSteps.push({
      id: 'py-venv-create',
      description: 'Create isolated Python virtual environment (.forge-venv)',
      command: 'python3 -m venv .forge-venv'
    });
    if (files.includes('requirements.txt')) {
      installSteps.push({
        id: 'py-pip-requirements',
        description: 'Install requirements.txt into .forge-venv',
        command: '.forge-venv/bin/pip install -q -r requirements.txt'
      });
    }
    installSteps.push({
      id: 'py-pip-editable',
      description: `Install ${manifest.packageName} in editable mode + pytest`,
      command: '.forge-venv/bin/pip install -q pytest && .forge-venv/bin/pip install -q -e .'
    });
    const compileTarget = fs.existsSync(path.join(repoRoot, 'src')) ? 'src' : '.';
    compileSteps.push({
      id: 'py-bytecode-compile',
      description: `Compile Python modules in ${compileTarget} to bytecode`,
      command: `.forge-venv/bin/python -m compileall -q ${compileTarget}`
    });
    baselineTestCmd = '.forge-venv/bin/python -m pytest -x -q';
    singleTestCmdTemplate = '.forge-venv/bin/python -m pytest -x -q {{testFiles}}';
    testHarnessStyle = 'pytest';
  } else if (language === 'cpp') {
    installSteps.push({
      id: 'cpp-cmake-configure',
      description: 'Configure CMake build directory (.forge-build)',
      command: 'cmake -S . -B .forge-build -DCMAKE_BUILD_TYPE=Release'
    });
    compileSteps.push({
      id: 'cpp-cmake-build',
      description: 'Compile C++ targets via CMake',
      command: 'cmake --build .forge-build --parallel 4'
    });
    // Dynamically discover library implementation .cpp files (excluding test/main executables) and include dirs
    const libCppFiles = files.filter(f =>
      /\.(cpp|cc|cxx)$/i.test(f) &&
      !/(^|\/)(test|tests|example|examples|fuzz|benchmark|jsontestrunner)/i.test(f) &&
      !/main\.(cpp|cc|cxx)$/i.test(f)
    );
    const includeDirs = [...new Set([
      ...(fs.existsSync(path.join(repoRoot, 'include')) ? ['include'] : []),
      ...(fs.existsSync(path.join(repoRoot, 'src')) ? ['src'] : []),
      ...libCppFiles.map(f => path.posix.dirname(f)),
      '.'
    ])];
    const usesGtest = tests.some(t => /gtest/i.test(readTextSafe(path.join(repoRoot, t), 4096)));
    testHarnessStyle = usesGtest ? 'gtest' : 'cpp-standalone-main-cassert';
    const incFlags = includeDirs.map(d => `-I${d}`).join(' ');
    baselineTestCmd = 'ctest --test-dir .forge-build --output-on-failure';
    singleTestCmdTemplate = `mkdir -p .forge-build && c++ -std=c++17 ${incFlags} {{testFiles}} ${libCppFiles.join(' ')} -o .forge-build/forge_feature_test && ./.forge-build/forge_feature_test`;
  } else {
    // JavaScript / TypeScript: inspect package.json & workspace sub-packages dynamically
    const hasPnpmLock = files.includes('pnpm-lock.yaml');
    const hasPnpmWs = files.includes('pnpm-workspace.yaml');
    if (hasPnpmLock && !hasPnpmWs && files.includes('package.json')) {
      installSteps.push({
        id: 'js-synthesize-pnpm-workspace',
        description: 'Generate missing pnpm-workspace.yaml from package.json workspaces array',
        command: 'node -e \'const p=require("./package.json");const w=Array.isArray(p.workspaces)?p.workspaces:(p.workspaces&&p.workspaces.packages)||["packages/*"];require("fs").writeFileSync("pnpm-workspace.yaml","packages:\\n"+w.map(x=>"  - "+JSON.stringify(x)).join("\\n")+"\\n");\''
      });
    }
    if (manifest.packageManager === 'nub') {
      installSteps.push({
        id: 'js-nub-install',
        description: 'Install dependencies with the repository-declared Nub package manager',
        command: 'nub install --frozen-lockfile'
      });
    } else if (manifest.packageManager === 'pnpm') {
      const flags = '--no-frozen-lockfile --ignore-scripts --config.package-manager-strict=false --config.strict-store-pkg-content-check=false';
      installSteps.push({
        id: 'js-pnpm-install',
        description: 'Install pnpm workspace dependencies',
        command: `pnpm install ${flags} || npx -y pnpm@9 install ${flags}`
      });
    } else if (manifest.packageManager === 'yarn') {
      installSteps.push({
        id: 'js-yarn-install',
        description: 'Install yarn dependencies',
        command: 'yarn install || corepack yarn install'
      });
    } else {
      installSteps.push({
        id: 'js-npm-install',
        description: 'Install npm dependencies',
        command: 'npm ci --no-audit --no-fund || npm install --no-audit --no-fund'
      });
    }

    // Dynamically inspect build scripts across root and workspace sub-packages
    const pkgRaw = readTextSafe(path.join(repoRoot, 'package.json'));
    let rootPkg = {};
    try { rootPkg = pkgRaw ? JSON.parse(pkgRaw) : {}; } catch { rootPkg = {}; }

    if (manifest.workspacePackages?.length) {
      for (const ws of manifest.workspacePackages) {
        const wsPkgPath = path.join(repoRoot, ws.dir, 'package.json');
        const wsRaw = readTextSafe(wsPkgPath);
        if (!wsRaw) continue;
        try {
          const wsPkg = JSON.parse(wsRaw);
          const buildScript = String(wsPkg.scripts?.build || '').trim();
          if (!buildScript) continue;
          // If the workspace build script uses a wrapper like `nub exec --node <tool> <args>`, unwrap to local node_modules/.bin/<tool>
          const unwrapped = buildScript.replace(/^nub\s+exec\s+--node\s+/, '');
          const toolName = unwrapped.split(/\s+/)[0];
          const relBin = path.posix.relative(ws.dir, `node_modules/.bin/${toolName}`);
          const resolvedCmd = /^[A-Za-z0-9_.-]+$/.test(toolName)
            ? `(cd ${ws.dir} && ${unwrapped.replace(toolName, relBin)} || true)`
            : `(cd ${ws.dir} && ${unwrapped} || true)`;
          compileSteps.push({
            id: `js-build-${ws.name}`,
            description: `Compile workspace package ${ws.name} (${ws.dir})`,
            command: resolvedCmd
          });
        } catch { /* ignore */ }
      }
    } else if (rootPkg.scripts?.build) {
      const unwrapped = String(rootPkg.scripts.build).replace(/^nub\s+exec\s+--node\s+/, '');
      compileSteps.push({
        id: 'js-root-build',
        description: 'Compile root package build script',
        command: manifest.packageManager === 'pnpm'
          ? `pnpm --config.package-manager-strict=false run build || npx -y pnpm@9 --config.package-manager-strict=false run build`
          : unwrapped
      });
    }

    if (manifest.testRunner === 'vitest') {
      baselineTestCmd = './node_modules/.bin/vitest run --no-typecheck';
      singleTestCmdTemplate = './node_modules/.bin/vitest run --no-typecheck {{testFiles}}';
      testHarnessStyle = 'vitest';
    } else if (manifest.testRunner === 'jest') {
      baselineTestCmd = './node_modules/.bin/jest --runInBand';
      singleTestCmdTemplate = './node_modules/.bin/jest --runInBand {{testFiles}}';
      testHarnessStyle = 'jest';
    } else {
      baselineTestCmd = 'npm test';
      singleTestCmdTemplate = 'node --test {{testFiles}}';
      testHarnessStyle = 'node:test';
    }
  }

  const ext = language === 'python' ? 'py' : language === 'cpp' ? 'h' : (manifest.typescript ? 'ts' : 'js');
  const testExt = language === 'python' ? 'py' : language === 'cpp' ? 'cpp' : (manifest.typescript ? 'ts' : 'js');
  const targetModulePattern = language === 'cpp'
    ? `${manifest.importRoot}/json/forge_<feature>.${ext}`
    : `${manifest.sourceDir}/forge_<feature>.${ext}`;
  const testFilePattern = language === 'python'
    ? `${testDir}/test_forge_<feature>.${testExt}`
    : language === 'cpp'
      ? `${testDir}/test_forge_<feature>.${testExt}`
      : `${testDir}/forge-<feature>.test.${testExt}`;

  return {
    installSteps,
    compileSteps,
    baselineTestCmd,
    singleTestCmdTemplate,
    testHarnessStyle,
    targetLayout: {
      sourceDir: manifest.sourceDir,
      testDirectory: testDir,
      sourceExtension: `.${ext}`,
      testExtension: `.${testExt}`,
      targetModulePattern,
      testFilePattern
    }
  };
}

function summarizeDirectoryTree(files = []) {
  const counts = {};
  for (const f of files) {
    const parts = f.split('/');
    const key = parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts[0];
    counts[key] = (counts[key] || 0) + 1;
  }
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 25)
    .map(([dir, count]) => ({ path: dir, fileCount: count }));
}

function readContextExcerpt(repoRoot, relativePath, patterns = [], maxLines = 90) {
  const absolute = path.join(repoRoot, relativePath);
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) return null;
  const lines = fs.readFileSync(absolute, 'utf8').split(/\r?\n/);
  const starts = [];
  for (let i = 0; i < lines.length; i++) {
    if (patterns.some(pattern => pattern.test(lines[i]))) starts.push(i);
  }
  if (!starts.length) return null;
  const selected = new Set();
  for (const start of starts.slice(0, 8)) {
    for (let i = Math.max(0, start - 3); i < Math.min(lines.length, start + maxLines); i++) selected.add(i);
  }
  const excerpt = [...selected].sort((a, b) => a - b).map(i => `${i + 1}: ${lines[i]}`).join('\n');
  return { path: relativePath, excerpt: excerpt.slice(0, 12000) };
}

function buildApiContext(repoRoot, language, manifest, tests) {
  const candidates = [];
  if (language === 'python') {
    const source = manifest.sourceDir || 'src';
    const root = manifest.importRoot || '';
    const modulePath = source.endsWith(`/${root}`) || source === root ? source : `${source}/${root}`;
    candidates.push(
      [`${modulePath}/core.py`, [/^class\s+(Context|Command|Group)\b/, /^\s+def\s+(__init__|invoke|get_command)\b/]],
      [`${modulePath}/command.py`, [/^class\s+\w*Command\b/, /^\s+def\s+(__init__|invoke)\b/]],
      [`${modulePath}/testing.py`, [/^class\s+\w*(Runner|Context)\b/, /^\s+def\s+(invoke|isolation)\b/]]
    );
  } else if (language === 'cpp') {
    candidates.push(['include/json/json.h', [/class\s+Value\b/, /parseFromStream/, /class\s+Reader/]]);
  } else {
    const entry = manifest.main || manifest.moduleEntry || 'index.js';
    candidates.push([entry, [/class\s+\w+/, /function\s+\w+/, /module\.exports|export\s+/]]);
  }
  const excerpts = candidates.map(([file, patterns]) => readContextExcerpt(repoRoot, file, patterns)).filter(Boolean);
  const exemplar = (tests || []).find(test => fs.existsSync(path.join(repoRoot, test)));
  if (exemplar) {
    const testContext = readContextExcerpt(repoRoot, exemplar, [/^(?:def|function|describe|it|test)\b/, /fixture|CliRunner|Context\(/]);
    if (testContext) excerpts.push(testContext);
  }
  return { purpose: 'Repository API contracts captured during intake; use only for repair grounding.', excerpts };
}

function profileRepository(repo = {}) {
  const repoRoot = repo.path ? path.resolve(repo.path) : null;
  const language = String(repo.language || 'javascript').toLowerCase();
  const files = Array.isArray(repo.files) ? repo.files : [];
  const tests = Array.isArray(repo.tests) ? repo.tests : [];

  if (!repoRoot || !fs.existsSync(repoRoot)) {
    return {
      manifest: { ecosystem: language, packageName: repo.source || 'unknown', packageManager: 'unknown', moduleSystem: 'unknown', testRunner: 'unknown', dependencies: [], devDependencies: [] },
      publicApi: { entrypoints: [], alreadyImplementedSymbols: [] },
      directoryTree: summarizeDirectoryTree(files),
      testConventions: { testRunner: 'unknown', testFileCount: tests.length, testDirectory: 'tests', exemplar: null, samples: [], guidance: [] },
      dependencyGraph: { allowedRuntimeDeps: [], allowedTestDeps: [], localImportPrefix: '' }
    };
  }

  const manifest = language === 'python'
    ? parsePythonManifest(repoRoot)
    : language === 'cpp'
      ? parseCppManifest(repoRoot)
      : parseJsManifest(repoRoot);

  const publicApi = extractPublicApi(repoRoot, language, manifest, files);
  const exemplar = pickTestExemplar(repoRoot, tests, language);
  const executionPlan = buildDynamicExecutionPlan(repoRoot, language, manifest, files, tests);
  const apiContext = buildApiContext(repoRoot, language, manifest, tests);
  const testDir = executionPlan.targetLayout.testDirectory;
  const testSamples = buildTestConventionSamples(repoRoot, tests, language);

  const localImportPrefix = language === 'python'
    ? `from ${manifest.importRoot}.<module> import <symbol>`
    : language === 'cpp'
      ? `#include <json/...>`
      : manifest.moduleSystem === 'esm'
        ? `import { <symbol> } from './...'`
        : `const { <symbol> } = require('./...')`;

  return {
    manifest,
    publicApi,
    directoryTree: summarizeDirectoryTree(files),
    executionPlan,
    apiContext,
    testConventions: {
      testRunner: manifest.testRunner,
      testCommand: executionPlan.baselineTestCmd,
      testDirectory: testDir,
      testFileCount: tests.length,
      testFilePattern: executionPlan.targetLayout.testFilePattern,
      testHarnessStyle: executionPlan.testHarnessStyle,
      availableFixtures: extractAvailableTestFixtures(repoRoot, files, language),
      exemplar,
      samples: testSamples,
      guidance: inferTestConventionGuidance(language, manifest, testSamples)
    },
    dependencyGraph: {
      packageManager: manifest.packageManager,
      moduleSystem: manifest.moduleSystem,
      importRoot: manifest.importRoot,
      sourceDir: manifest.sourceDir,
      localImportPrefix,
      allowedRuntimeDeps: manifest.dependencies,
      allowedTestDeps: [...new Set([...manifest.dependencies, ...manifest.devDependencies])].sort()
    }
  };
}

module.exports = { profileRepository };
