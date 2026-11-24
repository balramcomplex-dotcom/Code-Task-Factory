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

  const packageManager = hasPnpm ? 'pnpm' : hasYarn ? 'yarn' : 'npm';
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
    testCommand: hasPnpm ? 'pnpm test' : 'npm test',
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
      testConventions: { testRunner: 'unknown', testFileCount: tests.length, testDirectory: 'tests', exemplar: null },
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
  const testDir = tests[0] ? tests[0].split('/')[0] : (language === 'python' ? 'tests' : 'test');

  const localImportPrefix = language === 'python'
    ? `from ${manifest.importRoot}.<module> import <symbol>`
    : language === 'cpp'
      ? `#include <${manifest.packageName}/...>`
      : manifest.moduleSystem === 'esm'
        ? `import { <symbol> } from './...'`
        : `const { <symbol> } = require('./...')`;

  return {
    manifest,
    publicApi,
    directoryTree: summarizeDirectoryTree(files),
    testConventions: {
      testRunner: manifest.testRunner,
      testCommand: manifest.testCommand,
      testDirectory: testDir,
      testFileCount: tests.length,
      testFilePattern: language === 'python' ? `${testDir}/test_forge_<feature>.py` : language === 'cpp' ? `${testDir}/test_forge_<feature>.cpp` : `${testDir}/forge-<feature>.test.${manifest.typescript ? 'ts' : 'js'}`,
      exemplar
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
