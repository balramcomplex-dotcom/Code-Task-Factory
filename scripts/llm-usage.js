#!/usr/bin/env node
const { summarizeLlmUsage, readTraceById } = require('../src/llm-tracker');

const args = process.argv.slice(2);
const getArg = flag => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : null;
};

const traceId = getArg('--trace');
if (traceId) {
  const trace = readTraceById(traceId);
  if (!trace) {
    console.error(`Trace not found: ${traceId}`);
    process.exit(1);
  }
  console.log(JSON.stringify(trace, null, 2));
  process.exit(0);
}

const provider = getArg('--provider');
const limit = Number(getArg('--last') || 20);
const summary = summarizeLlmUsage({ limit, provider });

console.log(`\nFORGE LLM Request/Response & Token Tracker`);
console.log(`Log file : ${summary.logPath}`);
console.log(`Traces   : ${summary.tracesDir}\n`);

if (!summary.totals.calls) {
  console.log('No LLM calls logged yet.');
  process.exit(0);
}

console.log('=== CUMULATIVE TOTALS ===');
console.log(
  `Calls: ${summary.totals.calls} (failures: ${summary.totals.failures}) | ` +
  `Prompt: ${summary.totals.promptTokens} | Output: ${summary.totals.outputTokens} | ` +
  `Thoughts: ${summary.totals.thoughtsTokens} | Total: ${summary.totals.totalTokens} tokens | ` +
  `Time: ${(summary.totals.durationMs / 1000).toFixed(1)}s\n`
);

console.log('=== BY MODEL ===');
for (const m of Object.values(summary.totals.byModel)) {
  console.log(`- ${m.provider} (${m.model}): ${m.calls} calls · in=${m.promptTokens} out=${m.outputTokens} think=${m.thoughtsTokens} total=${m.totalTokens}`);
}

console.log(`\n=== RECENT ${summary.recent.length} CALLS ===`);
for (const r of summary.recent) {
  const u = r.usage || {};
  console.log(
    `[${r.at}] ${r.traceId} | ${r.status} | ${r.provider} (${r.model}) | ${r.agentName} | ` +
    `in=${u.promptTokens ?? '-'} out=${u.outputTokens ?? '-'} think=${u.thoughtsTokens ?? 0} total=${u.totalTokens ?? '-'} | ` +
    `${r.durationMs}ms | ${r.traceFile}`
  );
}
console.log(`\nInspect full request/response: node scripts/llm-usage.js --trace <traceId>\n`);
