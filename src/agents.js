const crypto = require('node:crypto');
require('dotenv').config();
const { loadAgentDefinitions, loadActivePrompts } = require('./db-store');
const { normalizeProposals } = require('./discovery');
const providerControllers = new Set();
function providerController(signal) { const controller = new AbortController(); providerControllers.add(controller); if (signal) signal.addEventListener('abort', () => controller.abort(), { once: true }); return controller; }
function abortProviderRequests() { for (const controller of providerControllers) controller.abort(); }

function normalizeConfig(config = {}) {
  const selected = String(config.provider || process.env.LLM_PROVIDER || (process.env.GEMINI_LLM_KEY ? 'gemini' : 'ollama')).toLowerCase();
  const providerName = selected.startsWith('gemini') ? 'gemini' : selected.startsWith('ollama') ? 'ollama' : 'local-contract';
  return {
    provider: providerName,
    model: config.model || (providerName === 'gemini' ? process.env.GEMINI_MODEL : process.env.OLLAMA_MODEL) || (providerName === 'ollama' ? 'qwen2.5:7b' : 'gemini-2.5-flash'),
    endpoint: (config.endpoint || process.env.OLLAMA_ENDPOINT || 'http://127.0.0.1:11434').replace(/\/$/, ''),
    apiKey: config.apiKey || process.env.GEMINI_LLM_KEY || ''
  };
}

function provider(config = {}) {
  const selected = normalizeConfig(config);
  if (selected.provider === 'ollama') return 'ollama-chat';
  if (selected.provider === 'gemini' && selected.apiKey) return 'gemini-generate-content';
  return 'local-contract';
}

function model(config = {}) { return normalizeConfig(config).model; }

async function callGemini(prompt, input, config, signal) {
  const selected = normalizeConfig(config);
  const controller = providerController(signal);
  try {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${selected.model}:generateContent?key=${encodeURIComponent(selected.apiKey)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: controller.signal, body: JSON.stringify({ systemInstruction: { parts: [{ text: prompt.system_prompt }] }, contents: [{ role: 'user', parts: [{ text: JSON.stringify(input) }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.1 } }) });
    if (!response.ok) throw new Error(`Gemini request failed with HTTP ${response.status}`);
    const payload = await response.json(); const text = payload.candidates?.[0]?.content?.parts?.map(part => part.text || '').join('') || '';
    try { return JSON.parse(text); } catch { throw new Error('Gemini returned non-JSON agent output'); }
  } finally { providerControllers.delete(controller); }
}

async function callOllama(prompt, input, config, signal) {
  const selected = normalizeConfig(config);
  const timeoutMs = Number(process.env.OLLAMA_TIMEOUT_MS || 180000);
  let response;
  let timedOut = false;
  const controller = providerController(signal);
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    response = await fetch(`${selected.endpoint}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: selected.model,
        stream: false,
        format: 'json',
        options: { temperature: 0.1, num_predict: 2048 },
        messages: [
          { role: 'system', content: prompt.system_prompt },
          { role: 'user', content: JSON.stringify(input) }
        ]
      })
    });
  } catch (error) {
    if (timedOut) throw new Error(`Ollama timed out after ${Math.round(timeoutMs / 1000)}s using ${selected.model} at ${selected.endpoint}. Try retrying, using a smaller/faster model, or switching to Gemini.`);
    if (error.name === 'AbortError') throw new Error('Execution cancelled by operator');
    throw new Error(`Ollama request failed at ${selected.endpoint}/api/chat using ${selected.model}: ${error.cause?.code || error.message}`);
  } finally {
    clearTimeout(timer);
    providerControllers.delete(controller);
  }
  if (!response.ok) throw new Error(`Ollama request failed with HTTP ${response.status}`);
  const payload = await response.json();
  const text = payload.message?.content || '';
  try { return JSON.parse(text); } catch { throw new Error(`Ollama returned non-JSON agent output (${text.slice(0, 120)}…)`); }
}

function contract(agent, prompt, input, output, executionMode = 'local-contract', selectedModel = 'local-deterministic', durationMs = 0) {
  return { agentId: agent.id, name: agent.name, stage: agent.stage, promptId: prompt?.prompt_id, promptVersion: prompt?.version, status: 'COMPLETED', executionMode, model: selectedModel, input, output, durationMs, traceId: `trace-${crypto.randomUUID().slice(0, 8)}` };
}

async function runAgent(agent, prompt, input, outputFactory, llmConfig, progress = () => {}, signal) {
  signal ||= llmConfig?.signal;
  if (agent?.id === 'spec-writer' && input?.mode === 'task-specification' && prompt) {
    prompt = { ...prompt, system_prompt: `${prompt.system_prompt} Return JSON with keys: taskId, title, requirements (non-empty array of concrete strings), acceptanceCriteria (non-empty array of testable strings), implementationNotes (string).` };
  }
  if (agent?.id === 'solution-coder' && input?.mode === 'implementation' && prompt) {
    const modRule = input.moduleSystem === 'commonjs' ? ' CRITICAL: Repository uses CommonJS (require/module.exports). NEVER use ESM import/export syntax.' : '';
    const repairRule = input.repairFeedback ? ` Previous validation failed with: ${input.repairFeedback}. Fix this exact issue.` : '';
    prompt = { ...prompt, system_prompt: `${prompt.system_prompt} Return JSON with a files array. Every item must be {path,content}; content must be the complete file contents to write into the repository. Do not return only file names or metadata.${modRule}${repairRule}` };
  }
  if (agent?.id === 'test-designer' && input?.mode === 'test-design' && prompt) {
    const modRule = input.moduleSystem === 'commonjs' ? ' CRITICAL: Repository uses CommonJS (require/module.exports). NEVER use ESM import/export syntax.' : '';
    const runnerRule = input.testRunner ? ` Use ${input.testRunner} syntax matching the repository test suite.` : '';
    const repairRule = input.repairFeedback ? ` Previous validation failed with: ${input.repairFeedback}. Fix this exact issue and avoid duplicate variable declarations.` : '';
    prompt = { ...prompt, system_prompt: `${prompt.system_prompt} Return JSON with a files array. Every item must be {path,content}; content must be the complete test file contents to write into the repository.${modRule}${runnerRule}${repairRule}` };
  }
  if (signal?.aborted) throw new Error('Execution cancelled by operator');
  const selectedProvider = provider(llmConfig); const started = Date.now();
  progress({ stage: agent.stage, agentId: agent.id, agentName: agent.name, status: 'RUNNING', message: `${agent.name} started via ${selectedProvider}` });
  try {
    let result;
    if (selectedProvider === 'gemini-generate-content') result = contract(agent, prompt, input, await callGemini(prompt, input, llmConfig, signal), selectedProvider, model(llmConfig), Date.now() - started);
    else if (selectedProvider === 'ollama-chat') result = contract(agent, prompt, input, await callOllama(prompt, input, llmConfig, signal), selectedProvider, model(llmConfig), Date.now() - started);
    else result = contract(agent, prompt, input, outputFactory(), 'local-contract', 'local-deterministic', Date.now() - started);
    if (signal?.aborted) throw new Error('Execution cancelled by operator');
    progress({ stage: agent.stage, agentId: agent.id, agentName: agent.name, status: 'COMPLETED', message: `${agent.name} completed in ${result.durationMs}ms`, durationMs: result.durationMs });
    return result;
  } catch (error) {
    progress({ stage: agent.stage, agentId: agent.id, agentName: agent.name, status: 'FAILED', message: `${agent.name} failed: ${error.message}` });
    throw error;
  }
}

async function runAgentPipeline(repo, tasks, policy = { config_json: { targetAccepted: tasks.length, candidateBudget: tasks.length, difficulty: {} } }, llmConfig = {}, progress = () => {}, signal) {
  const agents = await loadAgentDefinitions(); const prompts = await loadActivePrompts(); const get = id => agents.find(agent => agent.id === id); const prompt = id => prompts.find(item => item.agent_id === id);
  const analyst = await runAgent(get('repo-analyst'), prompt('repo-analyst'), { sourceCommit: repo.sourceCommit, files: repo.files, tests: repo.tests }, () => ({ architecture: 'local commerce fixture', languages: ['javascript'], testCommand: 'node --test', baseline: repo.baseline }), llmConfig, progress, signal);
  const planner = await runAgent(get('task-planner'), prompt('task-planner'), { repositoryProfile: analyst.output, target: policy.config_json.targetAccepted, candidateBudget: policy.config_json.candidateBudget, distribution: policy.config_json.difficulty }, () => ({ proposals: tasks.map(task => ({ taskId: task.id, family: task.family, difficulty: task.difficulty, title: task.title })), candidateBudget: policy.config_json.candidateBudget }), llmConfig, progress, signal);
  const specifications = [];
  for (const task of tasks) {
    const specification = await runAgent(get('spec-writer'), prompt('spec-writer'), { proposal: task.id, repository: repo.sourceCommit }, () => ({ taskId: task.id, requirements: [task.summary], acceptanceCriteria: task.checks, status: 'SPEC_APPROVED' }), llmConfig, progress, signal);
    specifications.push(specification);
  }
  const coding = await runAgent(get('solution-coder'), prompt('solution-coder'), { specifications: specifications.map(item => item.output.taskId), isolatedCheckout: true }, () => ({ patches: tasks.map(task => ({ taskId: task.id, path: `artifacts/${task.id.toLowerCase()}/reference.patch`, status: 'READY' })) }), llmConfig, progress, signal);
  const testing = await runAgent(get('test-designer'), prompt('test-designer'), { specifications: specifications.map(item => item.output.taskId), referenceSolutionHidden: true }, () => ({ suites: tasks.map(task => ({ taskId: task.id, tests: task.checks, status: 'READY' })) }), llmConfig, progress, signal);
  const critic = await runAgent(get('quality-critic'), prompt('quality-critic'), { validationProfile: 'strict', candidateCount: tasks.length }, () => ({ coverage: 'acceptance criteria mapped', recommendation: 'proceed to deterministic validation' }), llmConfig, progress, signal);
  return { agents: [analyst, planner, ...specifications, coding, testing, critic], provider: provider(llmConfig), model: model(llmConfig) };
}

async function runDiscoveryPipeline(repo, policy = { config_json: { targetAccepted: 5, candidateBudget: 15 } }, llmConfig = {}, progress = () => {}, signal) {
  const agents = await loadAgentDefinitions(); const prompts = await loadActivePrompts(); const get = id => agents.find(agent => agent.id === id); const prompt = id => prompts.find(item => item.agent_id === id);
  const analyst = await runAgent(get('repo-analyst'), prompt('repo-analyst'), { mode: 'repository-discovery', sourceCommit: repo.sourceCommit, path: repo.path, language: repo.language, files: repo.files, tests: repo.tests, testCommands: repo.testCommands, baseline: repo.baseline }, () => ({ architecture: 'Repository profile derived from the supplied snapshot', languages: [repo.language], files: repo.files, tests: repo.tests, baseline: repo.baseline }), llmConfig, progress, signal);
  const plannerPrompt = prompt('task-planner') || { system_prompt: 'Propose repository-specific coding opportunities as JSON.' };
  const planner = await runAgent(get('task-planner'), plannerPrompt, { mode: 'repository-discovery', repositoryProfile: analyst.output, target: policy.config_json.targetAccepted, candidateBudget: policy.config_json.candidateBudget, instruction: 'Do not reuse a catalog. Propose distinct opportunities grounded in this repository. Return {"proposals":[{"title","summary","family","difficulty","requirements":[],"acceptanceCriteria":[],"rationale","sourceFiles":[]}]}.' }, () => ({ proposals: normalizeProposals(null, repo) }), llmConfig, progress);
  return { analyst, planner, proposals: normalizeProposals(planner.output, repo), provider: provider(llmConfig), model: model(llmConfig) };
}

async function runSpecificationPipeline(repo, tasks, llmConfig = {}, progress = () => {}, signal) { const agents = await loadAgentDefinitions(); const prompts = await loadActivePrompts(); const specAgent = agents.find(agent => agent.id === 'spec-writer'); const specPrompt = prompts.find(item => item.agent_id === 'spec-writer'); const specifications = []; for (const task of tasks) { const specification = await runAgent(specAgent, specPrompt, { mode: 'task-specification', taskId: task.id, title: task.title, summary: task.summary, requirements: task.requirements || [], acceptanceCriteria: task.checks || [], sourceFiles: task.sourceFiles || [], repository: { source: repo.source, sourceCommit: repo.sourceCommit, language: repo.language } }, () => ({ taskId: task.id, title: task.title, requirements: task.requirements || [task.summary], acceptanceCriteria: task.checks || [], implementationNotes: `Implement ${task.title} within the supplied repository context.` }), llmConfig, progress, signal); specifications.push(specification); } return { agents: specifications, specifications, provider: provider(llmConfig), model: model(llmConfig) }; }

const fs = require('node:fs');
const path = require('node:path');

function readSourceContext(repo, tasks) {
  if (!repo?.path) return [];
  const root = path.resolve(repo.path);
  const paths = [...new Set(tasks.flatMap(t => t.sourceFiles || []))].slice(0, 3);
  return paths.map(raw => {
    const resolved = path.isAbsolute(raw) ? raw : path.resolve(root, raw);
    if (!(resolved === root || resolved.startsWith(`${root}${path.sep}`)) || !fs.existsSync(resolved)) return null;
    try {
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) return null;
      return { path: path.relative(root, resolved), content: fs.readFileSync(resolved, 'utf8').slice(0, 2500) };
    } catch { return null; }
  }).filter(Boolean);
}

function collectFiles(output) {
  if (!output || typeof output !== 'object') return [];
  if (Array.isArray(output.files)) return output.files;
  if (output.fileContents && typeof output.fileContents === 'object') {
    return Object.entries(output.fileContents).map(([filePath, content]) => ({ path: filePath, content }));
  }
  return [];
}

function detectRepoConventions(repo) {
  const result = { moduleSystem: 'commonjs', testRunner: 'node:test' };
  if (!repo?.path) return result;
  const pkgPath = path.join(path.resolve(repo.path), 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.type === 'module') result.moduleSystem = 'esm';
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const testScript = String(pkg.scripts?.test || '');
      if (deps.jest || testScript.includes('jest')) result.testRunner = 'jest';
      else if (deps.vitest || testScript.includes('vitest')) result.testRunner = 'vitest';
      else if (deps.mocha || testScript.includes('mocha')) result.testRunner = 'mocha';
    } catch { /* keep defaults */ }
  }
  return result;
}

async function runBuildPipeline(repo, tasks, specifications, llmConfig = {}, progress = () => {}, signal, repairFeedback = '') {
  const agents = await loadAgentDefinitions();
  const prompts = await loadActivePrompts();
  const get = id => agents.find(agent => agent.id === id);
  const prompt = id => prompts.find(item => item.agent_id === id);
  const conventions = detectRepoConventions(repo);

  const codingRuns = [];
  const codingFiles = [];
  const codingPatches = [];

  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const spec = specifications.find(s => s.output?.taskId === task.id)?.output || {
      taskId: task.id,
      title: task.title,
      requirements: task.requirements || [],
      acceptanceCriteria: task.checks || []
    };
    const existingFiles = readSourceContext(repo, [task]);
    const label = `${task.displayId || task.id} (${i + 1}/${tasks.length})`;
    const coderAgent = { ...get('solution-coder'), name: `Solution Coder · ${label}` };
    const run = await runAgent(
      coderAgent,
      prompt('solution-coder'),
      { mode: 'implementation', repository: repo.sourceCommit, repositoryLanguage: repo.language, moduleSystem: conventions.moduleSystem, testRunner: conventions.testRunner, repairFeedback, specification: spec, existingFiles },
      () => ({ patches: [{ taskId: task.id, files: task.sourceFiles || [], status: 'GENERATED' }] }),
      llmConfig,
      progress,
      signal
    );
    codingRuns.push(run);
    codingFiles.push(...collectFiles(run.output));
    codingPatches.push({ taskId: task.id, output: run.output, files: collectFiles(run.output) });
  }

  const testingRuns = [];
  const testingFiles = [];
  const testingSuites = [];

  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const spec = specifications.find(s => s.output?.taskId === task.id)?.output || {
      taskId: task.id,
      title: task.title,
      requirements: task.requirements || [],
      acceptanceCriteria: task.checks || []
    };
    const existingFiles = readSourceContext(repo, [task]);
    const label = `${task.displayId || task.id} (${i + 1}/${tasks.length})`;
    const testerAgent = { ...get('test-designer'), name: `Test Designer · ${label}` };
    const run = await runAgent(
      testerAgent,
      prompt('test-designer'),
      { mode: 'test-design', repository: repo.sourceCommit, repositoryLanguage: repo.language, moduleSystem: conventions.moduleSystem, testRunner: conventions.testRunner, repairFeedback, specification: spec, existingFiles, referenceSolutionHidden: true },
      () => ({ suites: [{ taskId: task.id, checks: task.checks || [], status: 'GENERATED' }] }),
      llmConfig,
      progress,
      signal
    );
    testingRuns.push(run);
    testingFiles.push(...collectFiles(run.output));
    testingSuites.push({ taskId: task.id, output: run.output, files: collectFiles(run.output) });
  }

  const coding = {
    ...(codingRuns[codingRuns.length - 1] || {}),
    agentId: 'solution-coder',
    output: { files: codingFiles, patches: codingPatches }
  };
  const testing = {
    ...(testingRuns[testingRuns.length - 1] || {}),
    agentId: 'test-designer',
    output: { files: testingFiles, suites: testingSuites }
  };

  const critic = await runAgent(
    get('quality-critic'),
    prompt('quality-critic'),
    { mode: 'quality-review', repository: repo.sourceCommit, taskCount: tasks.length, implementedFiles: codingFiles.map(f => f.path), testFiles: testingFiles.map(f => f.path) },
    () => ({ recommendation: 'proceed to deterministic validation', taskCount: tasks.length }),
    llmConfig,
    progress,
    signal
  );

  return {
    agents: [...codingRuns, ...testingRuns, critic],
    coding,
    testing,
    critic,
    provider: provider(llmConfig),
    model: model(llmConfig)
  };
}

async function providerStatus() {
  const ollama = normalizeConfig({ provider: 'ollama' });
  let ollamaAvailable = false;
  try { const response = await fetch(`${ollama.endpoint}/api/tags`); ollamaAvailable = response.ok; } catch { ollamaAvailable = false; }
  return { ollama: { available: ollamaAvailable, endpoint: ollama.endpoint, model: ollama.model }, gemini: { configured: Boolean(process.env.GEMINI_LLM_KEY), model: process.env.GEMINI_MODEL || 'gemini-2.5-flash' } };
}

module.exports = { runAgentPipeline, runDiscoveryPipeline, runSpecificationPipeline, runBuildPipeline, provider, providerStatus, normalizeConfig, abortProviderRequests };
