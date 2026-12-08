const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const factory = require('./src/factory');
const orchestrator = require('./src/orchestrator');
const { providerStatus } = require('./src/agents');
const { summarizeLlmUsage, readTraceById } = require('./src/llm-tracker');

const PORT = Number(process.env.PORT || 4173);
const ROOT = __dirname;

function json(res, status, payload) {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(payload));
}

function body(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function resolveSafePackagePath(id) {
  const run = orchestrator.getRun(id);
  if (!run) return { error: 'Run not found', status: 404 };
  const packagePath = run.package?.path ? path.resolve(run.package.path) : '';
  const packageRoot = path.resolve(ROOT, 'data', 'packages');
  if (!packagePath || !(packagePath === packageRoot || packagePath.startsWith(`${packageRoot}${path.sep}`)) || !fs.existsSync(packagePath)) {
    return { error: 'Package folder not found', status: 404 };
  }
  return { run, packagePath };
}

async function openPackageFolder(req, res, id) {
  const resolved = resolveSafePackagePath(id);
  if (resolved.error) return json(res, resolved.status, { error: resolved.error });
  const { packagePath } = resolved;
  const downloadUrl = `/api/v1/factory-runs/${encodeURIComponent(id)}/download-package`;
  if (process.platform === 'linux' && !process.env.DISPLAY) {
    return json(res, 200, { ok: true, headless: true, downloadUrl, path: packagePath });
  }
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  spawn(command, [packagePath], { detached: true, stdio: 'ignore' }).unref();
  return json(res, 200, { ok: true, headless: false, downloadUrl, path: packagePath });
}

async function downloadPackageArchive(req, res, id) {
  const resolved = resolveSafePackagePath(id);
  if (resolved.error) return json(res, resolved.status, { error: resolved.error });
  const { packagePath } = resolved;
  const safeName = String(id).replace(/[^a-zA-Z0-9._-]/g, '_');
  const parentDir = path.dirname(packagePath);
  const baseDir = path.basename(packagePath);

  res.writeHead(200, {
    'Content-Type': 'application/gzip',
    'Content-Disposition': `attachment; filename="forge-${safeName}-harbor-package.tar.gz"`,
    'Cache-Control': 'no-store'
  });

  const tar = spawn('tar', ['-czf', '-', '-C', parentDir, baseDir], { stdio: ['ignore', 'pipe', 'pipe'] });
  tar.stdout.pipe(res);
  tar.on('error', () => {
    if (!res.headersSent) json(res, 500, { error: 'Failed to create package archive' });
    else res.end();
  });
  req.on('close', () => {
    if (!tar.killed) tar.kill('SIGTERM');
  });
}

async function route(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/api/health') {
    return json(res, 200, { ok: true, service: 'forge-factory', version: '2.1.0', orchestrator: true });
  }
  if (req.method === 'GET' && url.pathname === '/api/v1/llm/providers') {
    return json(res, 200, await providerStatus());
  }
  if (req.method === 'GET' && url.pathname === '/api/v1/repositories/local-commerce-fixture/profile') {
    return json(res, 200, factory.repoProfile());
  }
  if (req.method === 'GET' && url.pathname === '/api/v1/tasks') {
    return json(res, 200, await factory.loadTaskTemplates());
  }

  // Run creation & listing (via Orchestrator)
  if (req.method === 'GET' && url.pathname === '/api/v1/factory-runs') {
    return json(res, 200, orchestrator.listRuns());
  }
  if (req.method === 'POST' && (url.pathname === '/api/v1/factory-runs' || url.pathname === '/api/v1/discovery-runs')) {
    const run = await orchestrator.startRun(await body(req));
    return json(res, 202, run);
  }

  // Orchestrator state-machine transitions
  const openMatch = url.pathname.match(/^\/api\/v1\/factory-runs\/([^/]+)\/open-package$/);
  if (req.method === 'POST' && openMatch) return openPackageFolder(req, res, openMatch[1]);

  const downloadMatch = url.pathname.match(/^\/api\/v1\/factory-runs\/([^/]+)\/download-package$/);
  if (req.method === 'GET' && downloadMatch) return downloadPackageArchive(req, res, downloadMatch[1]);

  const cleanupDockerMatch = url.pathname.match(/^\/api\/v1\/factory-runs\/([^/]+)\/cleanup-docker$/);
  if (req.method === 'POST' && cleanupDockerMatch) {
    const input = await body(req);
    if (input.confirmed !== true) return json(res, 400, { error: 'Explicit confirmation is required' });
    return json(res, 200, await orchestrator.cleanupRunDocker(cleanupDockerMatch[1], { confirmed: true }));
  }

  const proposalsMatch = url.pathname.match(/^\/api\/v1\/factory-runs\/([^/]+)\/proposals$/);
  if (req.method === 'GET' && proposalsMatch) {
    return json(res, 200, await factory.loadDiscoveryProposals(proposalsMatch[1]));
  }

  const proposalDecisionMatch = url.pathname.match(/^\/api\/v1\/factory-runs\/([^/]+)\/proposals\/decision$/);
  if (req.method === 'POST' && proposalDecisionMatch) {
    const input = await body(req);
    return json(res, 200, await orchestrator.decideProposals(proposalDecisionMatch[1], input.decisions || []));
  }

  const operatorProposalsMatch = url.pathname.match(/^\/api\/v1\/factory-runs\/([^/]+)\/proposals\/operator$/);
  if (req.method === 'POST' && operatorProposalsMatch) {
    const input = await body(req);
    return json(res, 200, await orchestrator.seedOperatorProposals(operatorProposalsMatch[1], input.proposals || [], input.analysis || null));
  }

  const operatorBuildMatch = url.pathname.match(/^\/api\/v1\/factory-runs\/([^/]+)\/build\/operator$/);
  if (req.method === 'POST' && operatorBuildMatch) {
    const input = await body(req);
    return json(res, 202, await orchestrator.seedOperatorBuild(operatorBuildMatch[1], input.bundles || []));
  }

  const advanceMatch = url.pathname.match(/^\/api\/v1\/factory-runs\/([^/]+)\/advance$/);
  if (req.method === 'POST' && advanceMatch) {
    const input = await body(req);
    return json(res, 202, await orchestrator.advance(advanceMatch[1], input));
  }

  const modeMatch = url.pathname.match(/^\/api\/v1\/factory-runs\/([^/]+)\/mode$/);
  if (req.method === 'POST' && modeMatch) {
    const input = await body(req);
    return json(res, 200, orchestrator.setExecutionMode(modeMatch[1], input.executionMode));
  }

  const recoverMatch = url.pathname.match(/^\/api\/v1\/factory-runs\/([^/]+)\/recover$/);
  if (req.method === 'POST' && recoverMatch) {
    const input = await body(req);
    return json(res, 202, await orchestrator.recover(recoverMatch[1], input.action, input));
  }

  const diagnoseMatch = url.pathname.match(/^\/api\/v1\/factory-runs\/([^/]+)\/diagnose$/);
  if (req.method === 'POST' && diagnoseMatch) {
    const input = await body(req);
    return json(res, 200, await orchestrator.diagnoseActiveBlocker(diagnoseMatch[1], { force: Boolean(input.force) }));
  }

  // Backward-compatible stage endpoints routed through Orchestrator
  const specifyMatch = url.pathname.match(/^\/api\/v1\/factory-runs\/([^/]+)\/specify$/);
  if (req.method === 'POST' && specifyMatch) {
    const input = await body(req);
    return json(res, 202, await orchestrator.advance(specifyMatch[1], { llm: input.llm }));
  }

  const resumeMatch = url.pathname.match(/^\/api\/v1\/factory-runs\/([^/]+)\/resume$/);
  if (req.method === 'POST' && resumeMatch) {
    const input = await body(req);
    const stageMap = { SPECIFYING: 'SPECIFY', CODING: 'BUILD', TESTING: 'BUILD', VALIDATING: 'VALIDATE', PACKAGING: 'PACKAGE' };
    const station = stageMap[input.fromStage] || input.fromStage || 'BUILD';
    return json(res, 202, await orchestrator.recover(resumeMatch[1], 'RESTART_FROM_STAGE', { station, llm: input.llm }));
  }

  const fileMatch = url.pathname.match(/^\/api\/v1\/factory-runs\/([^/]+)\/file$/);
  if (req.method === 'GET' && fileMatch) {
    const run = orchestrator.getRun(fileMatch[1]);
    if (!run || !run.repository?.path) return json(res, 404, { error: 'Run workspace not found' });
    const rel = String(url.searchParams.get('path') || '').replace(/^\/+/, '');
    const root = path.resolve(run.repository.path);
    const target = path.resolve(root, rel);
    if (!rel || !(target === root || target.startsWith(`${root}${path.sep}`))) {
      return json(res, 403, { error: 'Path outside run workspace' });
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      return json(res, 404, { error: 'File not found in run workspace' });
    }
    return json(res, 200, { path: rel, content: fs.readFileSync(target, 'utf8') });
  }

  const match = url.pathname.match(/^\/api\/v1\/factory-runs\/([^/]+)(?:\/(events|tasks|agents|export|cancel|artifacts))?$/);
  if (match) {
    const [, id, action] = match;
    const run = orchestrator.getRun(id);
    if (!run) return json(res, 404, { error: 'Run not found' });

    if (req.method === 'GET' && action === 'events') {
      if ((req.headers.accept || '').includes('text/event-stream')) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
        let cursor = 0;
        let lastUpdated = '';
        const push = () => {
          const current = orchestrator.getRun(id);
          if (!current) { clearInterval(timer); return res.end(); }
          const events = current.events || [];
          for (const event of events.slice(cursor)) {
            const eventName = event.type === 'ALERT' ? 'alert' : (event.stage || 'progress').toLowerCase();
            res.write(`event: ${eventName}\ndata: ${JSON.stringify(event)}\n\n`);
          }
          cursor = events.length;
          if (current.updatedAt !== lastUpdated) {
            lastUpdated = current.updatedAt || '';
            res.write(`event: snapshot\ndata: ${JSON.stringify(current)}\n\n`);
          }
          if (['ACCEPTED', 'CANCELLED'].includes(current.status) && !current.machine?.isRunning) {
            clearInterval(timer);
            return res.end();
          }
        };
        const timer = setInterval(push, 300);
        req.on('close', () => clearInterval(timer));
        push();
        return;
      }
      return json(res, 200, run.events || []);
    }

    if (req.method === 'GET' && action === 'tasks') return json(res, 200, run.tasks || []);
    if (req.method === 'GET' && action === 'agents') return json(res, 200, run.agents || []);
    if (req.method === 'GET' && action === 'artifacts') {
      const artifactRoot = path.join(ROOT, 'data', 'artifacts');
      const artifacts = (run.tasks || []).flatMap(task =>
        (task.artifacts || []).map(artifact => {
          const resolved = path.resolve(artifact.path);
          const allowed = resolved === artifactRoot || resolved.startsWith(`${artifactRoot}${path.sep}`);
          let content = '';
          try { if (allowed) content = fs.readFileSync(resolved, 'utf8'); }
          catch { content = '[Artifact content is unavailable]'; }
          return { ...artifact, taskId: task.id, content };
        })
      );
      return json(res, 200, artifacts);
    }
    if ((req.method === 'GET' || req.method === 'POST') && action === 'export') {
      return json(res, 200, { runId: id, package: run.package, artifacts: run.artifacts });
    }
    if (req.method === 'POST' && action === 'cancel') {
      return json(res, 200, await orchestrator.cancelRun(id));
    }
    if (req.method === 'GET') return json(res, 200, run);
  }

  const taskRoute = url.pathname.match(/^\/api\/v1\/tasks\/([^/]+)(?:\/(validation|artifacts|retry))?$/);
  if (taskRoute) {
    const [, taskId, action] = taskRoute;
    const task = orchestrator.listRuns().flatMap(run => run.tasks || []).find(item => item.id === taskId);
    if (!task) return json(res, 404, { error: 'Task not found' });
    if (action === 'validation') return json(res, 200, task.validation);
    if (action === 'artifacts') return json(res, 200, task.artifacts || []);
    if (action === 'retry' && req.method === 'POST') return json(res, 200, await factory.retryTask(taskId));
    return json(res, 200, task);
  }

  if (url.pathname === '/api/v1/llm-usage' && req.method === 'GET') {
    const limit = Number(url.searchParams.get('limit') || 50);
    const providerFilter = url.searchParams.get('provider') || null;
    return json(res, 200, summarizeLlmUsage({ limit, provider: providerFilter }));
  }

  const traceRoute = url.pathname.match(/^\/api\/v1\/llm-usage\/([^/]+)$/);
  if (traceRoute && req.method === 'GET') {
    const trace = readTraceById(decodeURIComponent(traceRoute[1]));
    if (!trace) return json(res, 404, { error: 'LLM trace not found' });
    return json(res, 200, trace);
  }

  if (req.method === 'GET') {
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const target = path.join(ROOT, 'public', path.normalize(file));
    if (!target.startsWith(path.join(ROOT, 'public'))) return json(res, 403, { error: 'Forbidden' });
    try {
      const contents = fs.readFileSync(target);
      const ext = path.extname(target);
      const type = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' }[ext] || 'text/plain';
      res.writeHead(200, { 'content-type': `${type}; charset=utf-8` });
      return res.end(contents);
    } catch {
      return json(res, 404, { error: 'Not found' });
    }
  }

  return json(res, 404, { error: 'Not found' });
}

if (require.main === module) {
  factory.recoverInterruptedRuns();
  http.createServer((req, res) =>
    route(req, res).catch(error => {
      console.error(`[FORGE ERROR] ${req.method} ${req.url}: ${error.stack || error.message}`);
      return json(res, 500, { error: error.message });
    })
  ).listen(PORT, () => console.log(`FORGE Factory running at http://localhost:${PORT}`));
}

module.exports = { route };
