const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
require('dotenv').config();
const { loadAgentDefinitions, loadActivePrompts } = require('./db-store');
const { normalizeProposals } = require('./discovery');
const { recordLlmExchange } = require('./llm-tracker');
const { verifyAndHealGeneratedSource } = require('./syntax-gate');
const { profileRepository } = require('./repo-profiler');
const providerControllers = new Set();
function providerController(signal) { const controller = new AbortController(); providerControllers.add(controller); if (signal) signal.addEventListener('abort', () => controller.abort(), { once: true }); return controller; }
function abortProviderRequests() { for (const controller of providerControllers) controller.abort(); }

function normalizeConfig(config = {}) {
  const selected = String(config.provider || process.env.LLM_PROVIDER || (process.env.GEMINI_LLM_KEY ? 'gemini' : 'ollama')).toLowerCase();
  const providerName = selected.startsWith('gemini') ? 'gemini' : selected.startsWith('ollama') ? 'ollama' : 'local-contract';
  return {
    provider: providerName,
    model: config.model || (providerName === 'gemini' ? process.env.GEMINI_MODEL : process.env.OLLAMA_MODEL) || (providerName === 'ollama' ? 'qwen2.5-coder:7b' : 'gemini-3.5-flash'),
    endpoint: (config.endpoint || process.env.OLLAMA_ENDPOINT || 'http://127.0.0.1:11434').replace(/\/$/, ''),
    apiKey: config.apiKey || process.env.GEMINI_LLM_KEY || '',
    numCtx: Number(config.numCtx || process.env.OLLAMA_NUM_CTX || 8192),
    numPredict: Number(config.numPredict || process.env.OLLAMA_NUM_PREDICT || 3072)
  };
}

function provider(config = {}) {
  const selected = normalizeConfig(config);
  if (selected.provider === 'ollama') return 'ollama-chat';
  if (selected.provider === 'gemini' && selected.apiKey) return 'gemini-generate-content';
  return 'local-contract';
}

function model(config = {}) { return normalizeConfig(config).model; }

function postOllamaJson(endpoint, body, signal) {
  return new Promise((resolve, reject) => {
    const target = new URL(endpoint);
    const transport = target.protocol === 'https:' ? https : http;
    const request = transport.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body)
      }
    }, response => {
      const chunks = [];
      response.setEncoding('utf8');
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = chunks.join('');
        let payload;
        try {
          payload = JSON.parse(text);
        } catch {
          reject(new Error(`Ollama returned invalid JSON (HTTP ${response.statusCode})`));
          return;
        }
        resolve({ ok: (response.statusCode || 500) >= 200 && (response.statusCode || 500) < 300, status: response.statusCode || 500, json: async () => payload });
      });
    });
    const abort = () => request.destroy(Object.assign(new Error('Execution cancelled by operator'), { name: 'AbortError' }));
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    request.on('error', error => {
      signal?.removeEventListener('abort', abort);
      reject(error);
    });
    request.write(body);
    request.end();
  });
}

async function callGemini(prompt, input, config, signal) {
  const selected = normalizeConfig(config);
  const controller = providerController(signal);
  const systemText = String(prompt?.system_prompt || '');
  const userText = JSON.stringify(input);
  const inputChars = systemText.length + userText.length;
  const maxOutputTokens = Number(config.maxOutputTokens || process.env.GEMINI_MAX_OUTPUT_TOKENS || 16384);
  const thinkingBudget = Number(config.thinkingBudget ?? process.env.GEMINI_THINKING_BUDGET ?? 2048);
  const generationConfig = {
    responseMimeType: 'application/json',
    temperature: 0.1,
    maxOutputTokens,
    ...(selected.model.includes('2.5') && thinkingBudget >= 0
      ? { thinkingConfig: { thinkingBudget } }
      : /gemini-(3|4)/i.test(selected.model)
        ? { thinkingConfig: { thinkingLevel: 'LOW' } }
        : {})
  };
  const timeoutMs = Number(config.timeoutMs || process.env.GEMINI_TIMEOUT_MS || 90000);
  const sendRequest = async m => {
    const reqController = new AbortController();
    const onParentAbort = () => reqController.abort();
    controller.signal.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeout(() => reqController.abort(new Error(`Gemini request timed out after ${Math.round(timeoutMs / 1000)}s (${m})`)), timeoutMs);
    try {
      return await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${encodeURIComponent(selected.apiKey)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          signal: reqController.signal,
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemText }] },
            contents: [{ role: 'user', parts: [{ text: userText }] }],
            generationConfig
          })
        }
      );
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onParentAbort);
    }
  };
  try {
    let targetModel = selected.model;
    let response;
    try {
      response = await sendRequest(targetModel);
    } catch (err) {
      if (signal?.aborted) throw new Error('Execution cancelled by operator');
      // On socket timeout / network stall on primary model, immediately fail over to gemini-3.5-flash-lite
      if (targetModel !== 'gemini-3.5-flash-lite') {
        targetModel = 'gemini-3.5-flash-lite';
        response = await sendRequest(targetModel);
      } else {
        throw err;
      }
    }
    if (response.status === 404 && targetModel === 'gemini-2.5-flash') {
      targetModel = (process.env.GEMINI_MODEL && process.env.GEMINI_MODEL !== 'gemini-2.5-flash') ? process.env.GEMINI_MODEL : 'gemini-3.5-flash-lite';
      response = await sendRequest(targetModel);
    }
    const transientStatuses = new Set([429, 500, 502, 503, 504]);
    for (let retry = 1; retry <= 4 && transientStatuses.has(response.status); retry++) {
      const waitMs = Math.min(8000, 1000 * (2 ** (retry - 1))) + Math.floor(Math.random() * 300);
      await new Promise(resolve => setTimeout(resolve, waitMs));
      if (controller.signal.aborted) throw Object.assign(new Error('Execution cancelled by operator'), { name: 'AbortError' });
      const retryModel = (response.status === 503 && targetModel !== 'gemini-3.5-flash-lite')
        ? 'gemini-3.5-flash-lite'
        : targetModel;
      targetModel = retryModel;
      response = await sendRequest(retryModel);
    }
    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      throw new Error(`Gemini request failed with HTTP ${response.status}${errBody ? `: ${errBody.slice(0, 200)}` : ''}`);
    }
    const payload = await response.json();
    const candidate = payload.candidates?.[0] || {};
    const finishReason = candidate.finishReason || '';
    const text = candidate.content?.parts?.map(part => part.text || '').join('') || '';
    const meta = payload.usageMetadata || {};
    const usage = {
      inputChars,
      outputChars: text.length,
      promptTokens: meta.promptTokenCount ?? Math.ceil(inputChars / 4),
      outputTokens: meta.candidatesTokenCount ?? Math.ceil(text.length / 4),
      thoughtsTokens: meta.thoughtsTokenCount ?? 0,
      totalTokens: meta.totalTokenCount ?? ((meta.promptTokenCount || 0) + (meta.candidatesTokenCount || 0) + (meta.thoughtsTokenCount || 0))
    };
    try {
      return {
        output: parseAgentJson(text, 'Gemini', finishReason),
        rawText: text,
        usage,
        usageMetadata: { ...meta, finishReason }
      };
    } catch (parseErr) {
      parseErr.rawText = text;
      parseErr.usage = usage;
      parseErr.usageMetadata = { ...meta, finishReason };
      throw parseErr;
    }
  } finally { providerControllers.delete(controller); }
}

function extractFilesFromMalformedJson(text) {
  // Recover {"files":[{"path":"...","content":"..."}]} when an LLM leaves unescaped quotes (e.g. Python """ docstrings) inside "content"
  const pathRe = /"path"\s*:\s*"([^"]+)"\s*,\s*"content"\s*:\s*"/g;
  const matches = [...text.matchAll(pathRe)];
  if (!matches.length) return null;
  const files = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const filePath = m[1];
    const contentStart = m.index + m[0].length;
    const searchLimit = i + 1 < matches.length ? matches[i + 1].index : text.length;
    const chunk = text.slice(contentStart, searchLimit);
    // Find the closing `"` of the content value right before `}` (and `,` or `]`)
    const closeMatch = chunk.match(/"\s*\}\s*(?:,\s*\{|\s*\])[^]*$/);
    if (!closeMatch) continue;
    const rawContent = chunk.slice(0, closeMatch.index);
    const decoded = rawContent.replace(/\\([nrt"\\/bf]|u[0-9a-fA-F]{4})/g, (_, esc) => {
      if (esc === 'n') return '\n';
      if (esc === 'r') return '\r';
      if (esc === 't') return '\t';
      if (esc === 'b') return '\b';
      if (esc === 'f') return '\f';
      if (esc === '"') return '"';
      if (esc === '\\') return '\\';
      if (esc === '/') return '/';
      if (esc.startsWith('u')) return String.fromCharCode(parseInt(esc.slice(1), 16));
      return `\\${esc}`;
    });
    if (decoded.trim().length > 0) {
      files.push({ path: filePath, content: decoded });
    }
  }
  return files.length ? { files } : null;
}

function parseAgentJson(rawText, providerLabel, doneReason = '') {
  const trimmed = String(rawText || '').trim();
  const unwrapped = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const tryParse = candidate => {
    try { return JSON.parse(candidate); } catch { /* next */ }
    // Repair common invalid backslash escapes inside strings (e.g. \`, \x, \s, \d) without breaking valid \\ pairs
    try {
      const repaired = candidate
        .replace(/,\s*([}\]])/g, '$1')
        .replace(/\\(?:(["\\/bfnrt]|u[0-9a-fA-F]{4})|([^]))/g, (m, valid, invalid) => (valid ? m : `\\\\${invalid}`));
      return JSON.parse(repaired);
    } catch { return null; }
  };
  const direct = tryParse(unwrapped);
  if (direct !== null) return direct;
  const first = unwrapped.indexOf('{');
  const last = unwrapped.lastIndexOf('}');
  if (first >= 0 && last > first) {
    const sliced = tryParse(unwrapped.slice(first, last + 1));
    if (sliced !== null) return sliced;
  }
  const recoveredFiles = extractFilesFromMalformedJson(unwrapped);
  if (recoveredFiles) return recoveredFiles;
  if (doneReason === 'length' || doneReason === 'MAX_TOKENS') {
    throw new Error(`${providerLabel} output was truncated at token limit (${doneReason}) before closing JSON (${unwrapped.slice(0, 120)}…)`);
  }
  throw new Error(`${providerLabel} returned non-JSON agent output (${unwrapped.slice(0, 120)}…)`);
}

async function callOllama(prompt, input, config, signal) {
  const selected = normalizeConfig(config);
  const timeoutMs = Number(process.env.OLLAMA_TIMEOUT_MS || 180000);
  const numCtx = selected.numCtx;
  const numPredict = selected.numPredict;
  const inputChars = String(prompt?.system_prompt || '').length + JSON.stringify(input).length;
  const estimatedInputTokens = Math.ceil(inputChars / 4);
  // Leave room for the prompt inside num_ctx while allowing a truncated file
  // response one automatic retry with a larger output budget. This is bounded
  // by the configured context window and never silently changes the user's
  // context-window setting.
  const retryPredict = Math.min(
    Math.max(numPredict * 2, 4096),
    Math.max(1024, numCtx - estimatedInputTokens - 256)
  );
  let response;
  let timedOut = false;
  const controller = providerController(signal);
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const request = outputBudget => postOllamaJson(`${selected.endpoint}/api/chat`, JSON.stringify({
        model: selected.model,
        stream: false,
        format: 'json',
        options: { temperature: 0.1, num_ctx: numCtx, num_predict: outputBudget },
        messages: [
          { role: 'system', content: prompt.system_prompt },
          { role: 'user', content: JSON.stringify(input) }
        ]
      }), controller.signal);
    response = await request(numPredict);
  } catch (error) {
    if (timedOut) {
      if (!config?._timeoutRetry) {
        const compactInput = { ...input };
        if (compactInput.priorBundle) {
          compactInput.priorBundle = {
            implementationFiles: (compactInput.priorBundle.implementationFiles || []).map(file => ({ ...file, content: String(file.content || '').slice(0, 2200) })),
            testFiles: (compactInput.priorBundle.testFiles || []).map(file => ({ ...file, content: String(file.content || '').slice(0, 3200) }))
          };
        }
        compactInput.fileList = (compactInput.fileList || []).slice(0, 20);
        compactInput.existingFiles = (compactInput.existingFiles || []).slice(0, 2).map(file => ({ ...file, content: String(file.content || '').slice(0, 1800) }));
        const compactPrompt = {
          ...prompt,
          system_prompt: `${prompt.system_prompt}\nTIMEOUT RETRY: Work only on this task. Return the smallest complete valid JSON file bundle; do not include unrelated repository files or commentary.`
        };
        return callOllama(compactPrompt, compactInput, { ...config, _timeoutRetry: true, numPredict: Math.min(numPredict, 2048) }, signal);
      }
      throw new Error(`Ollama timed out after ${Math.round(timeoutMs / 1000)}s and one compact task retry using ${selected.model} at ${selected.endpoint}. The task produced no response.`);
    }
    if (error.name === 'AbortError') throw new Error('Execution cancelled by operator');
    throw new Error(`Ollama request failed at ${selected.endpoint}/api/chat using ${selected.model}: ${error.cause?.code || error.message}`);
  } finally {
    clearTimeout(timer);
    providerControllers.delete(controller);
  }
  if (!response.ok) throw new Error(`Ollama request failed with HTTP ${response.status}`);
  let payload = await response.json();
  if (payload.done_reason === 'length' && retryPredict > numPredict) {
    response = await postOllamaJson(`${selected.endpoint}/api/chat`, JSON.stringify({
        model: selected.model,
        stream: false,
        format: 'json',
        options: { temperature: 0.1, num_ctx: numCtx, num_predict: retryPredict },
        messages: [
          { role: 'system', content: prompt.system_prompt },
          { role: 'user', content: JSON.stringify(input) }
        ]
      }), controller.signal);
    if (!response.ok) throw new Error(`Ollama retry failed with HTTP ${response.status}`);
    payload = await response.json();
  }
  const text = payload.message?.content || '';
  const usage = {
    inputChars,
    outputChars: text.length,
    promptTokens: payload.prompt_eval_count ?? Math.ceil(inputChars / 4),
    outputTokens: payload.eval_count ?? Math.ceil(text.length / 4),
    thoughtsTokens: 0,
    totalTokens: (payload.prompt_eval_count || 0) + (payload.eval_count || 0)
  };
  let output;
  try {
    output = parseAgentJson(text, 'Ollama', payload.done_reason);
  } catch (error) {
    error.message = `${error.message} (num_ctx=${numCtx}, num_predict=${numPredict}, retry_num_predict=${retryPredict}, input_chars=${inputChars})`;
    error.usage = usage;
    error.usageMetadata = { prompt_eval_count: payload.prompt_eval_count, eval_count: payload.eval_count, done_reason: payload.done_reason };
    throw error;
  }
  return { output, rawText: text, usage, usageMetadata: { prompt_eval_count: payload.prompt_eval_count, eval_count: payload.eval_count, done_reason: payload.done_reason } };
}

function contract(agent, prompt, input, output, executionMode = 'local-contract', selectedModel = 'local-deterministic', durationMs = 0, usage = null) {
  return { agentId: agent.id, name: agent.name, stage: agent.stage, promptId: prompt?.prompt_id, promptVersion: prompt?.version, status: 'COMPLETED', executionMode, model: selectedModel, input, output, durationMs, usage, traceId: `trace-${crypto.randomUUID().slice(0, 8)}` };
}

async function runAgent(agent, prompt, input, outputFactory, llmConfig, progress = () => {}, signal) {
  signal ||= llmConfig?.signal;
  if (agent?.id === 'repo-analyst' && input?.mode === 'repository-discovery' && prompt) {
    prompt = {
      ...prompt,
      system_prompt: `${prompt.system_prompt} Use the provided staticProfile (manifest, publicApi, directoryTree, testConventions, dependencyGraph, baseline) to produce a grounded RepositoryProfile & ArchitectureMap. Return strict JSON with keys: architecture (concise overview), packageName, importRoot, packageManager, testRunner, keyModules (array of {path, role}), extensionPoints (array of base classes, hooks, or subsystems suitable for NEW additive features), alreadyImplemented (array of existing public features/symbols that MUST NOT be duplicated), and testabilityNotes (how isolated unit tests run with zero network access).`
    };
  }
  if (agent?.id === 'task-planner' && input?.mode === 'repository-discovery' && prompt) {
    const desiredCount = Math.min(Number(input.candidateBudget || 15), Math.max(Number(input.target || 5) + 3, 8));
    prompt = {
      ...prompt,
      system_prompt: `${prompt.system_prompt} Use repositoryProfile and staticProfile (manifest, alreadyImplementedSymbols, testConventions, dependencyGraph) to propose AT LEAST ${desiredCount} substantively distinct, realistic NEW feature-development tasks spanning diverse architectural families/subsystems (so backup candidates are available if any task fails validation). HARD RULES: (1) NEVER propose features already present in alreadyImplementedSymbols or existing modules; (2) NEVER propose bug fixes, docs-only, README-only, or config-only tasks; (3) NEVER require external network calls or real credentials; (4) Every proposal must target a distinct subsystem/extension point with verifiable behavior in isolated Docker using the repository's own testRunner and installed dependencies. Return strict JSON: {"proposals":[{"title","summary","family","difficulty","requirements":[],"acceptanceCriteria":[],"rationale","sourceFiles":[]}]}.`
    };
  }
  if (agent?.id === 'spec-writer' && input?.mode === 'task-specification' && prompt) {
    const dep = input.dependencyGraph || {};
    const tc = input.testConventions || {};
    const lang = input.repository?.language;
    const langHint = lang === 'python'
      ? ` For Python repositories, set targetModule to a NEW standalone module inside "${dep.sourceDir || 'src'}" (e.g. "${dep.sourceDir || 'src/click'}/forge_<short_name>.py") and testFile to "${tc.testDirectory || 'tests'}/test_forge_<short_name>.py". CRITICAL: Design the entire feature as NEW exported functions/classes/subclasses in targetModule — NEVER require adding parameters or modifying existing built-in repository functions because existing files remain untouched for regression safety.`
      : lang === 'cpp'
        ? ` For C++ repositories, set targetModule to a NEW standalone header-only module inside "${dep.importRoot || 'include'}/json/forge_<short_name>.h" and testFile to "${tc.testDirectory || 'src/test_lib_json'}/test_forge_<short_name>.cpp". Design the feature as NEW inline C++17 classes/functions in namespace Json inside targetModule without modifying existing files.`
        : (() => {
            const jsTargetExample = tc.testFilePattern
              ? tc.testFilePattern.replace(/(^|\/)(__tests__|tests|test)\//g, '$1').replace(/\.(test|spec)\./, '.')
              : `${dep.sourceDir || 'src'}/forge-feature.js`;
            return ` Set targetModule to a NEW standalone source file inside "${dep.sourceDir || 'src'}" (e.g. "${jsTargetExample}") — NEVER place targetModule inside any tests/, __tests__/, or test/ directory — and set testFile matching "${tc.testFilePattern || 'test/forge-feature.test.js'}". Design the feature as NEW exported symbols in targetModule without modifying existing repository files.`;
          })();
    prompt = { ...prompt, system_prompt: `${prompt.system_prompt} Return JSON with keys: taskId, title, targetModule (new source file path to create), testFile (new test file path to create), exportedSymbols (array of exact function/class names and signatures to implement and test), requirements (non-empty array of concrete strings), acceptanceCriteria (non-empty array of testable strings), implementationNotes (string).${langHint}` };
  }
  if (agent?.id === 'solution-coder' && input?.mode === 'implementation' && prompt) {
    const isJs = input.repositoryLanguage === 'javascript';
    const isPy = input.repositoryLanguage === 'python';
    const isCpp = input.repositoryLanguage === 'cpp';
    const dep = input.dependencyGraph || {};
    const tc = input.testConventions || {};
    const sampleRule = Array.isArray(tc.samples) && tc.samples.length
      ? ` Repository test exemplars are authoritative for file headers, imports/includes, namespaces, fixtures, and assertion style. Inspect testConventions.samples before writing code and follow the matching sample; do not invent a new harness or import path. Convention guidance: ${(tc.guidance || []).join(' ')}`
      : '';
    const modRule = isJs && input.moduleSystem === 'commonjs' ? ' CRITICAL: Repository uses CommonJS (require/module.exports). NEVER use ESM import/export syntax.' : '';
    const depsRule = Array.isArray(dep.allowedRuntimeDeps) && dep.allowedRuntimeDeps.length
      ? ` Allowed third-party runtime dependencies: [${dep.allowedRuntimeDeps.join(', ')}]. NEVER import any unlisted external package.`
      : (isJs && Array.isArray(input.installedDependencies) ? ` Only import Node built-ins, files from fileList, or these installed packages: [${input.installedDependencies.join(', ')}].` : '');
    const pyRule = isPy ? ` CRITICAL FOR PYTHON: Implement the feature in the EXACT path given by specification.targetModule using ONLY Python stdlib and the repository package ("${dep.importRoot || 'click'}"). Include EVERY stdlib import you reference (e.g. textwrap, re, json, os, pathlib). Export every exact name and signature listed in specification.exportedSymbols. If implementing a function/decorator that wraps a Python function, return a plain callable wrapper function (def wrapper(*args, **kwargs): return func(*args, **kwargs)) unless the spec explicitly requires returning a click.Command object. Give optional context/parameter arguments default values (e.g. param=None, ctx=None) so methods work whether called with 1 argument or full Click arguments. Do NOT modify existing large files.` : '';
    const cppRule = isCpp ? ' CRITICAL FOR C++: Implement the feature as a self-contained C++17 header file at specification.targetModule using standard C++17 headers and #include <json/json.h>. Define every class/function in specification.exportedSymbols inline (with header guards / #pragma once) so it compiles cleanly without modifying CMakeLists.txt.' : '';
    const additiveRule = ' CRITICAL SAFETY RULE: NEVER overwrite or truncate existing large repository files. Create the NEW self-contained feature module specified in specification.targetModule. NEVER emit any file whose path contains tests/, __tests__/, test/, .test., or .spec. — if specification.targetModule contains a tests/ directory segment, place the implementation one directory up outside tests/.';
    const repairRule = input.repairFeedback ? ' A compact validationFailure is included in the input. Use it as the sole failure trace and fix that exact issue; do not expect duplicated traceback text in the instructions. A repositoryContext pack may contain authoritative base-class, constructor, and test-harness excerpts captured during intake; inspect it before changing an implementation contract.' : '';
    prompt = { ...prompt, system_prompt: `${prompt.system_prompt} Return JSON with taskId equal to specification.taskId and a files array containing ONLY files for this task. Every item must be {path,content}; content must be complete, syntactically valid source code. Do not include tests, files for another task, commentary, markdown fences, or patch fragments.${additiveRule}${pyRule}${cppRule}${modRule}${depsRule}${sampleRule}${repairRule}` };
  }
  if (agent?.id === 'test-designer' && input?.mode === 'test-design' && prompt) {
    const isJs = input.repositoryLanguage === 'javascript';
    const isPy = input.repositoryLanguage === 'python';
    const isCpp = input.repositoryLanguage === 'cpp';
    const dep = input.dependencyGraph || {};
    const tc = input.testConventions || {};
    const sampleRule = Array.isArray(tc.samples) && tc.samples.length
      ? ` REPOSITORY TEST EXEMPLARS: The files in testConventions.samples are the authoritative reference for headers, imports/includes, namespaces, fixtures, command setup, test blocks, and assertion semantics. Read them before writing the test. Match the applicable sample instead of inventing syntax. Convention guidance: ${(tc.guidance || []).join(' ')}`
      : '';
    const depAnalysisRule = ` MANDATORY DEPENDENCY ANALYSIS BEFORE WRITING TESTS: First verify (a) the exact import statement for specification.targetModule using "${dep.localImportPrefix || 'local import'}", (b) the exact test runner "${tc.testRunner || input.testRunner || 'pytest'}" matching testConventions.exemplar, and (c) that EVERY third-party import is in allowedTestDeps: [${(dep.allowedTestDeps || input.installedDependencies || []).join(', ')}] (or language stdlib). NEVER invent uninstalled packages, fixtures, or helpers. Include a "dependencyAnalysis": {"targetImport": "...", "testRunner": "...", "thirdPartyDepsUsed": []} field alongside "files".`;
    const modRule = isJs && input.moduleSystem === 'commonjs' ? ' CRITICAL: Repository uses CommonJS (require/module.exports). NEVER use ESM import/export syntax.' : '';
    const runnerRule = (tc.testRunner || input.testRunner) ? ` Use ${tc.testRunner || input.testRunner} syntax matching the repository test suite.` : '';
    const fixturesHint = Array.isArray(tc.availableFixtures) && tc.availableFixtures.length
      ? ` Available pytest fixtures from conftest.py: [${tc.availableFixtures.join(', ')}] (NEVER use unlisted fixtures like "mocker").`
      : ' Do NOT use the "mocker" fixture (pytest-mock is not installed; use monkeypatch, capsys, or unittest.mock.patch).';
    const pyRule = isPy ? ` CRITICAL FOR PYTHON: Write pytest tests in the EXACT path given by specification.testFile. Import and test ONLY the exact NEW symbols listed in specification.exportedSymbols from the FULL submodule path of specification.targetModule (e.g. if targetModule is "${dep.sourceDir || 'src/click'}/custom_x.py", you MUST write "from ${dep.importRoot || 'click'}.custom_x import ..." — NEVER write "from ${dep.importRoot || 'click'} import ...").${fixturesHint} INVOCATION PATTERN RULE: Inspect referenceImplementation carefully — if the symbol under test returns or creates a click.Command / @click.command / @click.option CLI command, you MUST invoke it via Click's CliRunner().invoke(cmd, [...]) (or the "runner" fixture) and assert result.exit_code / result.output (NEVER call a click.Command directly like cmd() because that parses sys.argv and raises SystemExit). If it is a ParamType subclass or plain Python function/class, call its methods directly. Note that Click's ParamType.fail() raises click.BadParameter (not ValueError).` : '';
    const cppRule = isCpp ? ' CRITICAL FOR C++: Do NOT use GoogleTest (<gtest/gtest.h>) or Catch2 unless listed in allowedTestDeps. Write a standalone C++17 test file at specification.testFile that includes <cassert>, <iostream>, <sstream>, <json/json.h>, and specification.targetModule, defines an int main() function with assert(...) checks covering referenceImplementation, and returns 0 on success. Use only APIs actually present in the supplied jsoncpp headers and referenceImplementation: jsoncpp has no Json::parse(...) or Json::Value::parse(...); parse JSON text with Json::CharReaderBuilder plus Json::parseFromStream(...) or Json::Reader. Keep calls in the declared namespace (normally Json::). Do not assert that a constructor or method throws unless the referenceImplementation visibly throws that exact exception. Every opening parenthesis, brace, and assertion must be closed; mentally compile the complete file before returning it.' : '';
    const newTestRule = input.repairFeedback
      ? ' REPAIR TEST FILE: Replace the exact file at specification.testFile with a complete, concise test file. This is an intentional replacement of the previous generated test, not a request for a patch fragment.'
      : ' Create a NEW dedicated, concise test file (under 120 lines, do NOT overwrite existing test files) that tests the new feature requirements independently.';
    const referenceMatchRule = ' CRITICAL: Inspect only the implementation files in referenceImplementation and ensure every test call, argument list, return value assertion, and expected exception matches the implementation and frozen specification so the tests pass against referenceImplementation and fail when referenceImplementation is stashed or mutated.';
    const repairRule = input.repairFeedback ? ' A compact validationFailure is included in the input. Use it as the sole failure trace and fix that exact issue; do not expect duplicated traceback text in the instructions. A repositoryContext pack may contain authoritative base-class, constructor, and test-harness excerpts captured during intake; inspect it before changing the test contract.' : '';
    const collectionSetupRule = input.repairFeedback && /ERROR collecting|at setup of|during collection|fixture/i.test(String(input.repairFeedback))
      ? ' COLLECTION/SETUP FAILURE REPAIR: The previous test file failed before test execution. Rewrite the complete test file now; do not preserve its decorators, fixture setup, imports, or invocation pattern merely because they were present. The replacement must import only the specified feature and must collect successfully before asserting behavior.'
      : '';
    prompt = { ...prompt, system_prompt: `${prompt.system_prompt} Return JSON with taskId equal to specification.taskId, "dependencyAnalysis", and a "files" array containing ONLY tests for this task. Every item in files must be {path,content}; content must be complete, syntactically valid test code. Do not include implementation files, files for another task, commentary, markdown fences, or patch fragments.${sampleRule}${depAnalysisRule}${newTestRule}${referenceMatchRule}${pyRule}${cppRule}${modRule}${runnerRule}${repairRule}${collectionSetupRule}` };
  }
  if (signal?.aborted) throw new Error('Execution cancelled by operator');
  const selectedProvider = provider(llmConfig); const started = Date.now();
  const requestChars = String(prompt?.system_prompt || '').length + JSON.stringify(input || {}).length;
  progress({ stage: agent.stage, agentId: agent.id, agentName: agent.name, status: 'RUNNING', message: `${agent.name} started via ${selectedProvider} · request ${requestChars} chars (~${Math.ceil(requestChars / 4)} prompt tokens)` });
  try {
    let result;
    let rawText = null;
    let usageMetadata = null;
    if (selectedProvider === 'gemini-generate-content') {
      const res = await callGemini(prompt, input, llmConfig, signal);
      rawText = res.rawText;
      usageMetadata = res.usageMetadata;
      result = contract(agent, prompt, input, res.output, selectedProvider, model(llmConfig), Date.now() - started, res.usage);
    } else if (selectedProvider === 'ollama-chat') {
      const res = await callOllama(prompt, input, llmConfig, signal);
      rawText = res.rawText;
      usageMetadata = res.usageMetadata;
      result = contract(agent, prompt, input, res.output, selectedProvider, model(llmConfig), Date.now() - started, res.usage);
    } else {
      result = contract(agent, prompt, input, outputFactory(), 'local-contract', 'local-deterministic', Date.now() - started, null);
    }
    if (signal?.aborted) throw new Error('Execution cancelled by operator');
    if (selectedProvider !== 'local-contract') {
      const trace = recordLlmExchange({
        traceId: result.traceId,
        provider: selectedProvider,
        model: result.model,
        agentId: agent.id,
        agentName: agent.name,
        stage: agent.stage,
        durationMs: result.durationMs,
        status: 'COMPLETED',
        usage: result.usage,
        request: { systemPrompt: prompt?.system_prompt || '', userInput: input },
        response: { rawText, parsedJson: result.output, usageMetadata }
      });
      result.traceFile = trace.traceFile;
    }
    const tokenSuffix = result.usage
      ? ` · tokens: in=${result.usage.promptTokens} out=${result.usage.outputTokens}${result.usage.thoughtsTokens ? ` think=${result.usage.thoughtsTokens}` : ''} total=${result.usage.totalTokens}`
      : '';
    progress({ stage: agent.stage, agentId: agent.id, agentName: agent.name, status: 'COMPLETED', message: `${agent.name} completed in ${result.durationMs}ms${tokenSuffix}`, durationMs: result.durationMs, usage: result.usage, traceFile: result.traceFile });
    return result;
  } catch (error) {
    if (selectedProvider !== 'local-contract') {
      const systemText = String(prompt?.system_prompt || '');
      const userText = JSON.stringify(input || {});
      recordLlmExchange({
        provider: selectedProvider,
        model: model(llmConfig),
        agentId: agent.id,
        agentName: agent.name,
        stage: agent.stage,
        durationMs: Date.now() - started,
        status: 'FAILED',
        usage: error.usage || { inputChars: systemText.length + userText.length, outputChars: (error.rawText || '').length, promptTokens: Math.ceil((systemText.length + userText.length) / 4), outputTokens: 0, thoughtsTokens: 0, totalTokens: Math.ceil((systemText.length + userText.length) / 4) },
        request: { systemPrompt: systemText, userInput: input },
        response: { rawText: error.rawText || null, usageMetadata: error.usageMetadata || null },
        error: error.message
      });
    }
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
  const staticProfile = repo.staticProfile || profileRepository(repo);
  const selectedDifficulty = ['easy', 'medium', 'hard'].includes(String(repo.difficultyMode || '').toLowerCase())
    ? String(repo.difficultyMode).toLowerCase()
    : null;
  // API excerpts are reserved for targeted Build repairs. Discovery needs the
  // compact repository profile only; sending source excerpts here inflates
  // the analyst/planner context and can trigger model token limits.
  const discoveryProfile = { ...staticProfile };
  delete discoveryProfile.apiContext;
  const fileList = (repo.files || []).slice(0, 120);
  const analyst = await runAgent(
    get('repo-analyst'),
    prompt('repo-analyst'),
    {
      mode: 'repository-discovery',
      sourceCommit: repo.sourceCommit,
      language: repo.language,
      fileCount: (repo.files || []).length,
      staticProfile: discoveryProfile,
      files: fileList,
      testCommands: repo.testCommands,
      baseline: repo.baseline
    },
    () => ({ architecture: 'Repository profile derived from the supplied snapshot', languages: [repo.language], staticProfile: discoveryProfile, files: fileList, tests: repo.tests, baseline: repo.baseline }),
    llmConfig,
    progress,
    signal
  );
  const plannerPrompt = prompt('task-planner') || { system_prompt: 'Propose repository-specific coding opportunities as JSON.' };
  const planner = await runAgent(
    get('task-planner'),
    plannerPrompt,
    {
      mode: 'repository-discovery',
      repositoryProfile: analyst.output,
      staticProfile: {
        manifest: staticProfile.manifest,
        alreadyImplementedSymbols: staticProfile.publicApi?.alreadyImplementedSymbols || [],
        testConventions: { testRunner: staticProfile.testConventions?.testRunner, testDirectory: staticProfile.testConventions?.testDirectory, testFilePattern: staticProfile.testConventions?.testFilePattern },
        dependencyGraph: staticProfile.dependencyGraph
      },
      difficultyMode: selectedDifficulty || 'mixed',
      target: policy.config_json.targetAccepted,
      candidateBudget: policy.config_json.candidateBudget
    },
    () => ({ proposals: normalizeProposals(null, repo) }),
    llmConfig,
    progress,
    signal
  );
  return { analyst, planner, proposals: normalizeProposals(planner.output, repo), provider: provider(llmConfig), model: model(llmConfig) };
}

async function runSpecificationPipeline(repo, tasks, llmConfig = {}, progress = () => {}, signal) {
  const agents = await loadAgentDefinitions();
  const prompts = await loadActivePrompts();
  const specAgent = agents.find(agent => agent.id === 'spec-writer');
  const specPrompt = prompts.find(item => item.agent_id === 'spec-writer');
  const staticProfile = repo.staticProfile || profileRepository(repo);
  const specifications = [];
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const label = `${task.displayId || task.id} (${i + 1}/${tasks.length})`;
    const namedAgent = { ...specAgent, name: `Specification Writer · ${label}` };
    const specification = await runAgent(
      namedAgent,
      specPrompt,
      {
        mode: 'task-specification',
        taskId: task.id,
        title: task.title,
        summary: task.summary,
        requirements: task.requirements || [],
        acceptanceCriteria: task.checks || [],
        sourceFiles: task.sourceFiles || [],
        repository: { source: repo.source, sourceCommit: repo.sourceCommit, language: repo.language },
        manifest: staticProfile.manifest,
        dependencyGraph: staticProfile.dependencyGraph,
        testConventions: {
          testRunner: staticProfile.testConventions?.testRunner,
          testDirectory: staticProfile.testConventions?.testDirectory,
          testFilePattern: staticProfile.testConventions?.testFilePattern
        },
        alreadyImplementedSymbols: (staticProfile.publicApi?.alreadyImplementedSymbols || []).slice(0, 50)
      },
      () => ({ taskId: task.id, title: task.title, requirements: task.requirements || [task.summary], acceptanceCriteria: task.checks || [], implementationNotes: `Implement ${task.title} within the supplied repository context.` }),
      llmConfig,
      progress,
      signal
    );
    specifications.push(specification);
  }
  return { agents: specifications, specifications, provider: provider(llmConfig), model: model(llmConfig) };
}

function extractPublicSymbols(rawContent, filePath) {
  const lines = rawContent.split(/\r?\n/);
  const classes = [];
  const functions = [];
  for (const line of lines) {
    // Only match column-0 top-level declarations (never indented docstring prose!)
    const cls = line.match(/^(?:export\s+)?class\s+([A-Za-z_]\w*)/);
    if (cls && !classes.includes(cls[1])) classes.push(cls[1]);
    const fn = line.match(/^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:def|function)\s+([A-Za-z_]\w*)/);
    if (fn && !fn[1].startsWith('_') && !functions.includes(fn[1])) functions.push(fn[1]);
  }
  return {
    path: filePath,
    lineCount: lines.length,
    classes: classes.slice(0, 20),
    functions: functions.slice(0, 25)
  };
}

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
      const rel = path.relative(root, resolved);
      // Pass structured symbol metadata (never raw/pseudo-code chunks that small models copy verbatim into generated files)
      return extractPublicSymbols(fs.readFileSync(resolved, 'utf8'), rel);
    } catch { return null; }
  }).filter(Boolean);
}

function compactRepairFeedback(feedback, maxChars = 6000) {
  const text = String(feedback || '').trim();
  if (text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars * 0.62);
  const tailChars = maxChars - headChars;
  return `${text.slice(0, headChars)}\n...[validation trace compacted by FORGE]...\n${text.slice(-tailChars)}`;
}

function readRepairBundle(repo, task) {
  if (!repo?.path) return { implementationFiles: [], testFiles: [] };
  const root = path.resolve(repo.path);
  const readFiles = (paths, maxFileChars) => [...new Set(paths || [])].map(raw => {
    const resolved = path.isAbsolute(raw) ? raw : path.resolve(root, raw);
    if (!(resolved === root || resolved.startsWith(`${root}${path.sep}`)) || !fs.existsSync(resolved)) return null;
    try {
      if (!fs.statSync(resolved).isFile()) return null;
      return { path: path.relative(root, resolved), content: fs.readFileSync(resolved, 'utf8').slice(0, maxFileChars) };
    } catch { return null; }
  }).filter(Boolean);
  const implementationPaths = task.implementationFiles?.length
    ? task.implementationFiles
    : (task.sourceFiles || []);
  const testPaths = task.testFiles?.length
    ? task.testFiles
    : [task.testPath, task.specification?.testFile].filter(Boolean);
  return {
    // Keep the affected test complete where possible, but prevent a large
    // repository file from consuming the model's entire repair context.
    implementationFiles: readFiles(implementationPaths, 5000),
    testFiles: readFiles(testPaths, 8000)
  };
}

function validateAndHealFiles(files) {
  const healed = [];
  const errors = [];
  for (const f of files) {
    if (!f || typeof f.path !== 'string' || typeof f.content !== 'string') continue;
    const check = verifyAndHealGeneratedSource(f.path, f.content);
    if (!check.ok) {
      errors.push(`${f.path}: ${check.error}${check.snippet ? ` -> ${check.snippet}` : ''}`);
    }
    healed.push({ ...f, content: check.content });
  }
  return { files: healed, errors };
}

function compactApiContext(apiContext, maxChars = 4500) {
  if (!apiContext) return undefined;
  const raw = JSON.stringify(apiContext);
  if (raw.length <= maxChars) return apiContext;
  if (Array.isArray(apiContext)) {
    const out = [];
    let used = 0;
    for (const item of apiContext) {
      const s = JSON.stringify(item);
      if (used + s.length > maxChars) break;
      out.push(item);
      used += s.length;
    }
    return out;
  }
  if (typeof apiContext === 'object') {
    const out = {};
    let used = 0;
    for (const [k, v] of Object.entries(apiContext)) {
      const slice = typeof v === 'string' ? v.slice(0, 1200) : v;
      const s = JSON.stringify(slice);
      if (used + s.length > maxChars) continue;
      out[k] = slice;
      used += s.length;
    }
    return out;
  }
  return String(apiContext).slice(0, maxChars);
}

function compactTestConventions(tc) {
  if (!tc) return undefined;
  return {
    testRunner: tc.testRunner,
    testDirectory: tc.testDirectory,
    testFilePattern: tc.testFilePattern,
    availableFixtures: tc.availableFixtures,
    guidance: (tc.guidance || []).slice(0, 4)
  };
}

function collectFiles(output) {
  if (!output || typeof output !== 'object') return [];
  if (Array.isArray(output)) return output.filter(item => item && typeof item.path === 'string' && typeof item.content === 'string');
  if (Array.isArray(output.files)) return output.files;
  if (Array.isArray(output.implementationFiles) || Array.isArray(output.testFiles)) {
    return [...(output.implementationFiles || []), ...(output.testFiles || [])];
  }
  if (output.fileContents && typeof output.fileContents === 'object') {
    return Object.entries(output.fileContents).map(([filePath, content]) => ({ path: filePath, content }));
  }
  return [];
}

function isTestFilePath(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/');
  return /(^|\/)(test|tests)(\/|$)/i.test(normalized)
    || /(^|\/)(test_|spec_)/i.test(normalized)
    || /\.(test|spec)\.[a-z0-9]+$/i.test(normalized);
}

function detectRepoConventions(repo) {
  const result = { moduleSystem: 'commonjs', testRunner: 'node:test', installedDependencies: [] };
  if (!repo?.path) return result;
  const pkgPath = path.join(path.resolve(repo.path), 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.type === 'module') result.moduleSystem = 'esm';
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      result.installedDependencies = Object.keys(deps).sort();
      const testScript = String(pkg.scripts?.test || '');
      if (deps.jest || testScript.includes('jest')) result.testRunner = 'jest';
      else if (deps.vitest || testScript.includes('vitest')) result.testRunner = 'vitest';
      else if (deps.mocha || testScript.includes('mocha')) result.testRunner = 'mocha';
    } catch { /* keep defaults */ }
  }
  return result;
}

async function runBuildPipeline(repo, tasks, specifications, llmConfig = {}, progress = () => {}, signal, onTaskOutput = async () => {}, repairFeedback = '', onTaskCompile = async () => {}) {
  const agents = await loadAgentDefinitions();
  const prompts = await loadActivePrompts();
  const get = id => agents.find(agent => agent.id === id);
  const prompt = id => prompts.find(item => item.agent_id === id);
  const freshProfile = profileRepository(repo);
  const staticProfile = {
    ...freshProfile,
    ...(repo.staticProfile || {}),
    apiContext: repo.staticProfile?.apiContext || freshProfile.apiContext,
    // Keep newly discovered test exemplars even when a run carries an older
    // persisted static profile from before convention sampling was added.
    testConventions: {
      ...(freshProfile.testConventions || {}),
      ...(repo.staticProfile?.testConventions || {}),
      samples: repo.staticProfile?.testConventions?.samples?.length
        ? repo.staticProfile.testConventions.samples
        : freshProfile.testConventions?.samples || [],
      guidance: repo.staticProfile?.testConventions?.guidance?.length
        ? repo.staticProfile.testConventions.guidance
        : freshProfile.testConventions?.guidance || []
    }
  };
  const conventions = {
    moduleSystem: staticProfile.manifest?.moduleSystem || detectRepoConventions(repo).moduleSystem,
    testRunner: staticProfile.manifest?.testRunner || detectRepoConventions(repo).testRunner,
    installedDependencies: staticProfile.dependencyGraph?.allowedTestDeps || detectRepoConventions(repo).installedDependencies
  };
  const fileList = (repo.files || []).slice(0, 60);

  const codingRuns = [];
  const codingFiles = [];
  const codingPatches = [];
  const testingRuns = [];
  const testingFiles = [];
  const testingSuites = [];

  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const taskFeedback = compactRepairFeedback(task.repairFeedback || repairFeedback || '');
    const repairBundle = taskFeedback ? readRepairBundle(repo, task) : null;
    const repositoryContext = taskFeedback ? compactApiContext(staticProfile.apiContext, 4500) : undefined;
    const effectiveTestConventions = taskFeedback ? compactTestConventions(staticProfile.testConventions) : staticProfile.testConventions;
    const repairDirective = taskFeedback
      ? 'REPAIR MODE: Rewrite the complete implementation and test bundle from scratch. Treat the prior files below as context only; do not preserve a failing call, assertion, signature, import, or fixture merely because it already exists. Return complete replacement files for every affected implementation and test path. The replacement test file must be executable against the replacement implementation and the frozen specification.'
      : '';
    const spec = specifications.find(s => s.output?.taskId === task.id)?.output || {
      taskId: task.id,
      title: task.title,
      requirements: task.requirements || [],
      acceptanceCriteria: task.checks || []
    };
    const existingFiles = readSourceContext(repo, [task]);
    const label = `${task.displayId || task.id} (${i + 1}/${tasks.length})`;
    const coderAgent = { ...get('solution-coder'), name: `Solution Coder · ${label}` };
    let run = await runAgent(
      coderAgent,
      prompt('solution-coder'),
      { mode: 'implementation', repository: repo.sourceCommit, repositoryLanguage: repo.language, moduleSystem: conventions.moduleSystem, testRunner: conventions.testRunner, installedDependencies: conventions.installedDependencies, dependencyGraph: staticProfile.dependencyGraph, testConventions: effectiveTestConventions, repositoryContext, manifest: taskFeedback ? { ecosystem: staticProfile.manifest?.ecosystem, packageName: staticProfile.manifest?.packageName, importRoot: staticProfile.manifest?.importRoot, testRunner: staticProfile.manifest?.testRunner } : staticProfile.manifest, fileList: taskFeedback ? [] : fileList, repairFeedback: taskFeedback, repairDirective, priorBundle: repairBundle, specification: spec, existingFiles: taskFeedback ? [] : existingFiles },
      () => ({ patches: [{ taskId: task.id, files: task.sourceFiles || [], status: 'GENERATED' }] }),
      llmConfig,
      progress,
      signal
    );
    let checked = validateAndHealFiles(collectFiles(run.output));
    if (checked.errors.length && provider(llmConfig) !== 'local-contract') {
      const syntaxFeedback = `Compiler/AST pre-check failed BEFORE validation: ${checked.errors.join(' | ')}. Rewrite the file(s) from scratch as clean, syntactically valid standalone code.`;
      progress({ stage: 'CODING', agentId: 'solution-coder', agentName: coderAgent.name, status: 'RUNNING', message: `AST compiler pre-check caught syntax error in ${label}; running targeted syntax repair` });
      run = await runAgent(
        { ...coderAgent, name: `${coderAgent.name} · AST Repair` },
        prompt('solution-coder'),
        { mode: 'implementation', repository: repo.sourceCommit, repositoryLanguage: repo.language, moduleSystem: conventions.moduleSystem, testRunner: conventions.testRunner, installedDependencies: conventions.installedDependencies, dependencyGraph: staticProfile.dependencyGraph, testConventions: staticProfile.testConventions, fileList, repairFeedback: syntaxFeedback, repairDirective: 'REPAIR MODE: Rewrite the complete affected implementation and test bundle and return complete files.', priorBundle: repairBundle, specification: spec, existingFiles },
        () => ({ patches: [{ taskId: task.id, files: task.sourceFiles || [], status: 'GENERATED' }] }),
        llmConfig,
        progress,
        signal
      );
      checked = validateAndHealFiles(collectFiles(run.output));
    }
    if (checked.files.length) run.output = { ...(run.output || {}), files: checked.files };
    codingRuns.push(run);
    codingFiles.push(...checked.files);
    codingPatches.push({ taskId: task.id, output: run.output, files: checked.files });
    await onTaskOutput({
      phase: 'CODING',
      task,
      output: run.output,
      files: checked.files,
      errors: checked.errors || []
    });

    // Keep the task boundary real: compile the materialized implementation
    // before asking the model to design tests for the next artifact layer.
    // The orchestrator records the result against this task/run, so a slow or
    // failed compile cannot be mistaken for a later batch operation.
    await onTaskCompile({ task, phase: 'CODING', files: checked.files, output: run.output });

    {
    const spec = specifications.find(s => s.output?.taskId === task.id)?.output || {
      taskId: task.id,
      title: task.title,
      requirements: task.requirements || [],
      acceptanceCriteria: task.checks || []
    };
    const existingFiles = readSourceContext(repo, [task]);
    const taskFeedback = compactRepairFeedback(task.repairFeedback || repairFeedback || '');
    const repairBundle = taskFeedback ? readRepairBundle(repo, task) : null;
    const repositoryContext = taskFeedback ? compactApiContext(staticProfile.apiContext, 4500) : undefined;
    const effectiveTestConventions = taskFeedback ? compactTestConventions(staticProfile.testConventions) : staticProfile.testConventions;
    const collectionSetupFailure = taskFeedback && /ERROR collecting|at setup of|during collection|fixture/i.test(taskFeedback);
    const repairDirective = taskFeedback
      ? collectionSetupFailure
        ? 'REPAIR MODE: COLLECTION/SETUP FAILURE. Rewrite the entire test file from scratch. The previous file cannot be trusted to import, collect, construct fixtures, or invoke the API correctly. Return a complete replacement test file that collects successfully before exercising the frozen specification. Do not return a patch fragment.'
        : 'REPAIR MODE: Rewrite the entire test file, not only the failing lines. Use the prior implementation, prior test file, frozen specification, and validation trace together. Remove the failing invocation or assertion and return a complete replacement test file that is executable against the replacement implementation. Do not return a patch fragment.'
      : '';
    const label = `${task.displayId || task.id} (${i + 1}/${tasks.length})`;
    // Pass the reference implementation from solution-coder into test-designer so feature test assertions
    // align 100% with the reference solution's exact parameter defaults, format strings, and exception types
    const patchForTask = codingPatches.find(p => p.taskId === task.id);
    const referenceImplementation = (patchForTask?.files || [])
      .filter(file => !isTestFilePath(file.path))
      .map(f => ({ path: f.path, content: String(f.content || '').slice(0, 3500) }));
    const testerAgent = { ...get('test-designer'), name: `Test Designer · ${label}` };
    let run = await runAgent(
      testerAgent,
      prompt('test-designer'),
      { mode: 'test-design', repository: repo.sourceCommit, repositoryLanguage: repo.language, moduleSystem: conventions.moduleSystem, testRunner: conventions.testRunner, installedDependencies: conventions.installedDependencies, dependencyGraph: staticProfile.dependencyGraph, repositoryContext, testConventions: effectiveTestConventions, manifest: taskFeedback ? { ecosystem: staticProfile.manifest?.ecosystem, packageName: staticProfile.manifest?.packageName, importRoot: staticProfile.manifest?.importRoot, testRunner: staticProfile.manifest?.testRunner } : staticProfile.manifest, fileList: taskFeedback ? [] : fileList, repairFeedback: taskFeedback, repairDirective, priorBundle: repairBundle, specification: spec, referenceImplementation, existingFiles: taskFeedback ? [] : existingFiles },
      () => ({ suites: [{ taskId: task.id, checks: task.checks || [], status: 'GENERATED' }] }),
      llmConfig,
      progress,
      signal
    );
    let checked = validateAndHealFiles(collectFiles(run.output));
    if (checked.errors.length && provider(llmConfig) !== 'local-contract') {
      const syntaxFeedback = `Compiler/AST pre-check failed BEFORE validation: ${checked.errors.join(' | ')}. Rewrite the test file(s) from scratch as clean, syntactically valid standalone pytest/test code.`;
      progress({ stage: 'TESTING', agentId: 'test-designer', agentName: testerAgent.name, status: 'RUNNING', message: `AST compiler pre-check caught syntax error in ${label}; running targeted syntax repair` });
      run = await runAgent(
        { ...testerAgent, name: `${testerAgent.name} · AST Repair` },
        prompt('test-designer'),
        { mode: 'test-design', repository: repo.sourceCommit, repositoryLanguage: repo.language, moduleSystem: conventions.moduleSystem, testRunner: conventions.testRunner, installedDependencies: conventions.installedDependencies, dependencyGraph: staticProfile.dependencyGraph, testConventions: staticProfile.testConventions, manifest: staticProfile.manifest, fileList, repairFeedback: syntaxFeedback, repairDirective: 'REPAIR MODE: Rewrite the complete test file from scratch and return the full file content.', priorBundle: repairBundle, specification: spec, referenceImplementation, existingFiles },
        () => ({ suites: [{ taskId: task.id, checks: task.checks || [], status: 'GENERATED' }] }),
        llmConfig,
        progress,
        signal
      );
      checked = validateAndHealFiles(collectFiles(run.output));
    }
    if (checked.files.length) run.output = { ...(run.output || {}), files: checked.files };
    testingRuns.push(run);
    testingFiles.push(...checked.files);
    testingSuites.push({ taskId: task.id, output: run.output, files: checked.files });
    let testHandoff = await onTaskOutput({
      phase: 'TESTING',
      task,
      output: run.output,
      files: checked.files,
      errors: checked.errors || []
    });
    const preflightErr = String(testHandoff?.preflight?.error || '');
    const implOriginCollectionError = testHandoff?.preflight?.kind === 'TEST_COLLECTION_OR_SETUP'
      && /ImportError|ModuleNotFoundError|AttributeError|NameError/i.test(preflightErr)
      && (task.implementationFiles || []).some(f => preflightErr.includes(f));
    if ((testHandoff?.preflight?.kind === 'TEST_EXECUTION_OR_ASSERTION' || implOriginCollectionError) && provider(llmConfig) !== 'local-contract') {
      const behaviorFeedback = compactRepairFeedback([
        implOriginCollectionError
          ? 'IMPLEMENTATION IMPORT/MODULE ERROR DURING TEST COLLECTION.'
          : 'TEST EXECUTION/ASSERTION FAILED AFTER TEST FILE COLLECTED SUCCESSFULLY.',
        'Repair the implementation, not the test file. Preserve the frozen specification and existing test file.',
        testHandoff.preflight.command,
        testHandoff.preflight.error
      ].join('\n'));
      progress({ stage: 'CODING', agentId: 'solution-coder', agentName: `${coderAgent.name} · Behavior Repair`, status: 'RUNNING', message: `${label} · behavior/import failure routed to Solution Coder` });
      let behaviorRun = await runAgent(
        { ...coderAgent, name: `${coderAgent.name} · Behavior Repair` },
        prompt('solution-coder'),
        { mode: 'implementation', repository: repo.sourceCommit, repositoryLanguage: repo.language, moduleSystem: conventions.moduleSystem, testRunner: conventions.testRunner, installedDependencies: conventions.installedDependencies, dependencyGraph: staticProfile.dependencyGraph, testConventions: compactTestConventions(staticProfile.testConventions), repositoryContext: compactApiContext(staticProfile.apiContext, 4500), manifest: { ecosystem: staticProfile.manifest?.ecosystem, packageName: staticProfile.manifest?.packageName, importRoot: staticProfile.manifest?.importRoot, testRunner: staticProfile.manifest?.testRunner }, fileList: [], repairFeedback: behaviorFeedback, repairDirective: 'REPAIR MODE: Fix the implementation only based on the exact failure trace above. Return complete implementation files, never a test-file replacement.', priorBundle: readRepairBundle(repo, task), specification: spec, existingFiles: [] },
        () => ({ patches: [{ taskId: task.id, files: task.sourceFiles || [], status: 'GENERATED' }] }),
        llmConfig,
        progress,
        signal
      );
      let behaviorChecked = validateAndHealFiles(collectFiles(behaviorRun.output));
      const behaviorImplementationFiles = behaviorChecked.files.filter(file => !isTestFilePath(file.path));
      if (!behaviorImplementationFiles.length && provider(llmConfig) !== 'local-contract') {
        progress({ stage: 'CODING', agentId: 'solution-coder', agentName: `${coderAgent.name} · Behavior Repair Retry`, status: 'RUNNING', message: `${label} · coder returned no implementation file; requesting implementation-only replacement` });
        behaviorRun = await runAgent(
          { ...coderAgent, name: `${coderAgent.name} · Behavior Repair Retry` },
          prompt('solution-coder'),
          { mode: 'implementation', repository: repo.sourceCommit, repositoryLanguage: repo.language, moduleSystem: conventions.moduleSystem, testRunner: conventions.testRunner, installedDependencies: conventions.installedDependencies, dependencyGraph: staticProfile.dependencyGraph, testConventions: compactTestConventions(staticProfile.testConventions), repositoryContext: compactApiContext(staticProfile.apiContext, 4500), manifest: { ecosystem: staticProfile.manifest?.ecosystem, packageName: staticProfile.manifest?.packageName, importRoot: staticProfile.manifest?.importRoot, testRunner: staticProfile.manifest?.testRunner }, fileList: task.sourceFiles || [], repairFeedback: `${behaviorFeedback}\nThe previous coder response contained no implementation file. It returned a test file, which is rejected.`, repairDirective: `REPAIR MODE: Return implementation files ONLY. Modify only these implementation paths: ${(task.sourceFiles || []).join(', ') || '(the target implementation path from the specification)'}. Do not return any tests, test fixtures, or test paths. The existing test file is preserved and will be run after your implementation is materialized.`, priorBundle: readRepairBundle(repo, task), specification: spec, existingFiles: [] },
          () => ({ patches: [{ taskId: task.id, files: task.sourceFiles || [], status: 'GENERATED' }] }),
          llmConfig,
          progress,
          signal
        );
        behaviorChecked = validateAndHealFiles(collectFiles(behaviorRun.output));
      }
      if (behaviorChecked.files.length) behaviorRun.output = { ...(behaviorRun.output || {}), files: behaviorChecked.files };
      codingRuns.push(behaviorRun);
      codingFiles.push(...behaviorChecked.files);
      codingPatches.push({ taskId: task.id, output: behaviorRun.output, files: behaviorChecked.files });
      await onTaskOutput({ phase: 'CODING', task, output: behaviorRun.output, files: behaviorChecked.files, errors: behaviorChecked.errors || [] });
      await onTaskCompile({ task, phase: 'CODING', files: behaviorChecked.files, output: behaviorRun.output });
      progress({ stage: 'CODING', agentId: 'solution-coder', agentName: `${coderAgent.name} · Behavior Repair`, status: 'COMPLETED', message: `${label} · implementation behavior repair materialized ${behaviorChecked.files.length} file(s); preserving existing tests` });
      testHandoff = { preflight: { ok: true, repairedBy: 'solution-coder', kind: 'TEST_EXECUTION_OR_ASSERTION' } };
    }
    if (testHandoff?.preflight && !testHandoff.preflight.ok && testHandoff.preflight.kind === 'TEST_COLLECTION_OR_SETUP' && provider(llmConfig) !== 'local-contract') {
      const preflightFeedback = compactRepairFeedback([
        'PRE-FLIGHT TEST COLLECTION FAILED before validation.',
        testHandoff.preflight.command,
        testHandoff.preflight.error,
        'Rewrite the complete test file so it imports, collects, constructs fixtures, and exercises the real repository API.'
      ].join('\n'));
      progress({ stage: 'TESTING', agentId: 'test-designer', agentName: `${testerAgent.name} · Preflight Repair`, status: 'RUNNING', message: `Test collection preflight failed for ${label}; requesting a complete replacement` });
      run = await runAgent(
        { ...testerAgent, name: `${testerAgent.name} · Preflight Repair` },
        prompt('test-designer'),
        { mode: 'test-design', repository: repo.sourceCommit, repositoryLanguage: repo.language, moduleSystem: conventions.moduleSystem, testRunner: conventions.testRunner, installedDependencies: conventions.installedDependencies, dependencyGraph: staticProfile.dependencyGraph, testConventions: staticProfile.testConventions, manifest: staticProfile.manifest, fileList, repairFeedback: preflightFeedback, repairDirective: 'REPAIR MODE: TEST PREFLIGHT FAILED. Rewrite the complete test file from scratch. Do not preserve the failing fixture, constructor, decorator, import, or invocation. Return the full replacement file only, and ensure it passes test collection before exercising the specification.', priorBundle: readRepairBundle(repo, task), specification: spec, referenceImplementation, existingFiles },
        () => ({ suites: [{ taskId: task.id, checks: task.checks || [], status: 'GENERATED' }] }),
        llmConfig,
        progress,
        signal
      );
      checked = validateAndHealFiles(collectFiles(run.output));
      if (checked.files.length) run.output = { ...(run.output || {}), files: checked.files };
      testingRuns.push(run);
      testingFiles.push(...checked.files);
      testingSuites.push({ taskId: task.id, output: run.output, files: checked.files });
      testHandoff = await onTaskOutput({ phase: 'TESTING', task, output: run.output, files: checked.files, errors: checked.errors || [] });
      if (testHandoff?.preflight && !testHandoff.preflight.ok) {
        // A generated test can be invalid for one task without preventing the
        // remaining approved tasks from receiving code and tests. Preserve the
        // failure as task-scoped evidence and continue the canonical task loop;
        // validation will mark this task repair-pending afterward.
        const preflightFailure = `TEST_PREFLIGHT_FAILED for ${task.id}: ${testHandoff.preflight.error}`;
        progress({
          stage: 'TESTING',
          agentId: 'test-designer',
          agentName: `${testerAgent.name} · Preflight Repair`,
          status: 'FAILED',
          message: `${label} · preflight repair exhausted; continuing with remaining tasks`
        });
        const latestSuite = testingSuites.find(suite => suite.taskId === task.id);
        if (latestSuite) {
          latestSuite.preflight = { ...testHandoff.preflight, ok: false };
          latestSuite.error = preflightFailure;
        }
        await onTaskOutput({
          phase: 'TESTING',
          task,
          output: { ...(run.output || {}), preflight: { ...testHandoff.preflight, ok: false }, error: preflightFailure },
          files: checked.files,
          errors: [preflightFailure]
        });
      }
    }
    }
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
  return { ollama: { available: ollamaAvailable, endpoint: ollama.endpoint, model: ollama.model }, gemini: { configured: Boolean(process.env.GEMINI_LLM_KEY), model: process.env.GEMINI_MODEL || 'gemini-3.5-flash' } };
}

function fallbackDiagnosis(blocker) {
  if (blocker?.code === 'OPERATOR_HANDOFF_REQUIRED') {
    return {
      provider: 'deterministic-advisor',
      summary: 'The local deterministic route completed orchestration but produced no repository files.',
      rootCause: 'Local Contract is an offline fallback and does not synthesize arbitrary repository implementations. Complete operator-produced bundles are required before validation.',
      steps: [
        'Prepare one complete implementationFiles and testFiles bundle for every approved task.',
        'POST the bundles to the operator build handoff endpoint shown in the alert.',
        'Confirm the repository compiles, then continue to Testing and Validation.'
      ],
      recommendedAction: 'DISMISS_ALERT'
    };
  }
  const text = `${blocker?.title || ''} ${blocker?.cause || ''} ${blocker?.logs || ''}`;
  if (/Cannot find module ['"]([^'"]+)['"]/.test(text)) {
    const mod = text.match(/Cannot find module ['"]([^'"]+)['"]/)?.[1] || 'module';
    return {
      provider: 'deterministic-advisor',
      summary: `A generated test or source file imported "${mod}", which could not be resolved from its folder depth or package.json.`,
      rootCause: `Relative require() path depth is off (e.g. ../ instead of ../../) or "${mod}" is not installed in the repository's dependencies.`,
      steps: [
        `Check the directory depth of the failing test file and align its require() path to match the repository's real file tree.`,
        `Verify whether "${mod}" exists in package.json; if not, replace it with an installed package or Node built-in.`,
        `Click "Trigger Policy Repair" so the Coder/Test Designer regenerates the file using this exact error feedback.`
      ],
      recommendedAction: 'TRIGGER_REPAIR'
    };
  }
  if (/is not a function/.test(text)) {
    const fn = text.match(/(\w+)\s+is not a function/)?.[1] || 'the exported function';
    return {
      provider: 'deterministic-advisor',
      summary: `Existing baseline tests failed because "${fn}" is no longer exported as a function.`,
      rootCause: `The reference implementation overwrote or renamed "${fn}" in module.exports, causing a regression caught by Harbor Oracle.`,
      steps: [
        `Preserve the original exported function signature for "${fn}" in module.exports.`,
        `Add new feature behavior alongside existing exports rather than replacing the file's public API.`,
        `Click "Trigger Policy Repair" to rebuild while keeping baseline exports intact.`
      ],
      recommendedAction: 'TRIGGER_REPAIR'
    };
  }
  if (/await is only valid in async functions|Cannot use import statement|describe is not defined|test is not defined/.test(text)) {
    return {
      provider: 'deterministic-advisor',
      summary: `The generated test file contains a JavaScript module or test-runner syntax error.`,
      rootCause: `Mismatch between generated syntax (ESM import, missing async, or Jest globals) and the repository's CommonJS / test-runner runtime.`,
      steps: [
        `Ensure CommonJS require()/module.exports is used and all test callbacks containing await are marked async.`,
        `For node:test repos, explicitly import { describe, it, test } = require('node:test').`,
        `Click "Trigger Policy Repair" — FORGE's Policy Fixer will normalize syntax and re-validate.`
      ],
      recommendedAction: 'TRIGGER_REPAIR'
    };
  }
  return {
    provider: 'deterministic-advisor',
    summary: blocker?.cause || `${blocker?.station || 'Stage'} halted because a mandatory gate failed.`,
    rootCause: `Policy "${blocker?.policyRule || 'failure-default-v1'}" blocked forward progress to prevent exporting an unverified task.`,
    steps: [
      `Inspect the failing command and error trace in Diagnostic Logs on the left.`,
      `If repair budget remains, click "Trigger Policy Repair" to feed this error back to the agents.`,
      `Otherwise restart from the previous station or switch to a stronger model (e.g. Gemini 2.5 Flash) for complex repositories.`
    ],
    recommendedAction: (blocker?.allowedActions || []).includes('TRIGGER_REPAIR') ? 'TRIGGER_REPAIR' : 'RETRY_STAGE'
  };
}

async function diagnoseBlocker(blocker, repository = {}, llmConfig = {}) {
  const selected = normalizeConfig(llmConfig);
  const resolvedProvider = provider(selected);
  if (resolvedProvider === 'local-contract') {
    return fallbackDiagnosis(blocker);
  }
  const prompt = {
    system_prompt: 'You are FORGE Diagnostic Advisor. Analyze a Coding Task Factory validation or build failure and return concise, actionable JSON: {"summary":"1 sentence what failed","rootCause":"concise technical reason","steps":["Step 1 ...","Step 2 ...","Step 3 ..."],"recommendedAction":"TRIGGER_REPAIR|RETRY_STAGE|RESTART_FROM_BUILD|QUARANTINE_AND_CONTINUE"}. Keep steps concrete and under 25 words each.'
  };
  const input = {
    station: blocker.station,
    code: blocker.code,
    title: blocker.title,
    cause: blocker.cause,
    command: blocker.command,
    exitCode: blocker.exitCode,
    repository: { source: repository.source, language: repository.language },
    allowedActions: blocker.allowedActions,
    logsTail: String(blocker.logs || '').slice(-2200)
  };
  const started = Date.now();
  try {
    const res = resolvedProvider === 'gemini-generate-content'
      ? await callGemini(prompt, input, selected)
      : await callOllama(prompt, input, selected);
    recordLlmExchange({
      provider: resolvedProvider,
      model: selected.model,
      agentId: 'diagnostic-advisor',
      agentName: 'Diagnostic Advisor',
      stage: blocker.station || 'DIAGNOSE',
      durationMs: Date.now() - started,
      status: 'COMPLETED',
      usage: res.usage,
      request: { systemPrompt: prompt.system_prompt, userInput: input },
      response: { rawText: res.rawText, parsedJson: res.output, usageMetadata: res.usageMetadata }
    });
    const raw = res.output;
    const steps = Array.isArray(raw?.steps) && raw.steps.length ? raw.steps.map(String) : fallbackDiagnosis(blocker).steps;
    return {
      provider: `${resolvedProvider} (${selected.model})`,
      summary: String(raw?.summary || blocker.cause || 'Stage blocked.'),
      rootCause: String(raw?.rootCause || blocker.cause || 'Validation gate failed.'),
      steps,
      recommendedAction: String(raw?.recommendedAction || (blocker.allowedActions || [])[0] || 'RETRY_STAGE')
    };
  } catch {
    return fallbackDiagnosis(blocker);
  }
}

module.exports = { runAgentPipeline, runDiscoveryPipeline, runSpecificationPipeline, runBuildPipeline, diagnoseBlocker, provider, providerStatus, normalizeConfig, abortProviderRequests };
