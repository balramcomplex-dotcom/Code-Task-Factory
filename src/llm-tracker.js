const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const USAGE_LOG_PATH = path.join(DATA_DIR, 'llm-usage.jsonl');
const TRACES_DIR = path.join(DATA_DIR, 'llm-traces');

function sanitizeName(value) {
  return String(value || 'unknown').replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'unknown';
}

function recordLlmExchange({
  traceId = `trace-${crypto.randomUUID().slice(0, 8)}`,
  provider = 'unknown',
  model = 'unknown',
  agentId = 'unknown',
  agentName = '',
  stage = '',
  durationMs = 0,
  status = 'COMPLETED',
  request = {},
  response = {},
  usage = null,
  error = null
} = {}) {
  const at = new Date().toISOString();
  const stamp = at.replace(/[:.]/g, '-');
  const traceFileName = `${stamp}_${sanitizeName(provider)}_${sanitizeName(agentId)}_${sanitizeName(traceId)}.json`;
  const traceFilePath = path.join(TRACES_DIR, traceFileName);

  const normalizedUsage = usage ? {
    inputChars: usage.inputChars ?? 0,
    outputChars: usage.outputChars ?? 0,
    promptTokens: usage.promptTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    thoughtsTokens: usage.thoughtsTokens ?? 0,
    totalTokens: usage.totalTokens ?? ((usage.promptTokens || 0) + (usage.outputTokens || 0) + (usage.thoughtsTokens || 0))
  } : null;

  const fullRecord = {
    at,
    traceId,
    provider,
    model,
    agentId,
    agentName: agentName || agentId,
    stage,
    status,
    durationMs,
    usage: normalizedUsage,
    error: error ? String(error) : null,
    request,
    response
  };

  const indexEntry = {
    at,
    traceId,
    provider,
    model,
    agentId,
    agentName: agentName || agentId,
    stage,
    status,
    durationMs,
    usage: normalizedUsage,
    error: error ? String(error) : null,
    traceFile: path.relative(path.join(__dirname, '..'), traceFilePath)
  };

  try {
    fs.mkdirSync(TRACES_DIR, { recursive: true });
    fs.writeFileSync(traceFilePath, JSON.stringify(fullRecord, null, 2), 'utf8');
    fs.appendFileSync(USAGE_LOG_PATH, `${JSON.stringify(indexEntry)}\n`, 'utf8');
  } catch { /* non-fatal */ }

  const u = normalizedUsage || {};
  const tokenLine = normalizedUsage
    ? `in=${u.promptTokens} out=${u.outputTokens}${u.thoughtsTokens ? ` think=${u.thoughtsTokens}` : ''} total=${u.totalTokens} (${u.inputChars}→${u.outputChars} chars)`
    : 'tokens=n/a';
  console.log(`[LLM_TRACKER] ${status} · ${provider} (${model}) · ${agentName || agentId} · ${tokenLine} · ${durationMs}ms · trace=${indexEntry.traceFile}`);

  return indexEntry;
}

function readUsageEntries({ limit = 50, provider = null } = {}) {
  if (!fs.existsSync(USAGE_LOG_PATH)) return [];
  const lines = fs.readFileSync(USAGE_LOG_PATH, 'utf8').split(/\r?\n/).filter(Boolean);
  const parsed = [];
  for (const line of lines) {
    try {
      const item = JSON.parse(line);
      if (provider && !String(item.provider || '').toLowerCase().includes(String(provider).toLowerCase())) continue;
      parsed.push(item);
    } catch { /* skip malformed line */ }
  }
  return limit > 0 ? parsed.slice(-limit) : parsed;
}

function summarizeLlmUsage({ limit = 50, provider = null } = {}) {
  const all = readUsageEntries({ limit: 0, provider });
  const totals = all.reduce((acc, item) => {
    const u = item.usage || {};
    acc.calls += 1;
    if (item.status === 'FAILED') acc.failures += 1;
    acc.promptTokens += Number(u.promptTokens || 0);
    acc.outputTokens += Number(u.outputTokens || 0);
    acc.thoughtsTokens += Number(u.thoughtsTokens || 0);
    acc.totalTokens += Number(u.totalTokens || 0);
    acc.durationMs += Number(item.durationMs || 0);
    const key = `${item.provider}:${item.model}`;
    if (!acc.byModel[key]) {
      acc.byModel[key] = { provider: item.provider, model: item.model, calls: 0, promptTokens: 0, outputTokens: 0, thoughtsTokens: 0, totalTokens: 0 };
    }
    acc.byModel[key].calls += 1;
    acc.byModel[key].promptTokens += Number(u.promptTokens || 0);
    acc.byModel[key].outputTokens += Number(u.outputTokens || 0);
    acc.byModel[key].thoughtsTokens += Number(u.thoughtsTokens || 0);
    acc.byModel[key].totalTokens += Number(u.totalTokens || 0);
    return acc;
  }, { calls: 0, failures: 0, promptTokens: 0, outputTokens: 0, thoughtsTokens: 0, totalTokens: 0, durationMs: 0, byModel: {} });

  return {
    logPath: path.relative(path.join(__dirname, '..'), USAGE_LOG_PATH),
    tracesDir: path.relative(path.join(__dirname, '..'), TRACES_DIR),
    totals,
    recent: limit > 0 ? all.slice(-limit).reverse() : all.reverse()
  };
}

function readTraceById(traceId) {
  if (!traceId || !fs.existsSync(TRACES_DIR)) return null;
  const clean = String(traceId).trim();
  const files = fs.readdirSync(TRACES_DIR).filter(f => f.endsWith('.json'));
  const match = files.find(f => f.includes(clean));
  if (!match) return null;
  return JSON.parse(fs.readFileSync(path.join(TRACES_DIR, match), 'utf8'));
}

module.exports = {
  USAGE_LOG_PATH,
  TRACES_DIR,
  recordLlmExchange,
  readUsageEntries,
  summarizeLlmUsage,
  readTraceById
};
