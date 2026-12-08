const $ = selector => document.querySelector(selector);

async function api(url, options) {
  const response = await fetch(url, options);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request failed with HTTP ${response.status}`);
  return payload;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

const COPY_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';
const CHECK_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>';
function renderModalRunId(run) {
  if (!run?.id) return '';
  return `<span class="modal-run-id" title="Unique identifier for this factory execution"><span>FACTORY RUN ID</span><code>${escapeHtml(run.id)}</code><button type="button" class="btn-copy-mini" data-copy-run-id="${escapeHtml(run.id)}" title="Copy factory run ID" aria-label="Copy factory run ID">${COPY_SVG}</button></span>`;
}
const SOUND_ON_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path><path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path></svg>';
const SOUND_OFF_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="22" y1="9" x2="16" y2="15"></line><line x1="16" y1="9" x2="22" y2="15"></line></svg>';

// Tactile Web Audio synthesizer (zero external audio files, works 100% offline)
const soundEngine = (() => {
  let ctx = null;
  let enabled = (() => { try { return localStorage.getItem('forge-sound') !== 'off'; } catch { return true; } })();
  const ensureCtx = () => {
    if (!enabled) return null;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!ctx) ctx = new AudioCtx();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  };
  const tone = (freq, startOffset, duration, type = 'sine', peak = 0.08) => {
    const c = ensureCtx();
    if (!c) return;
    const now = c.currentTime + startOffset;
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(peak, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(c.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  };
  return {
    isEnabled: () => enabled,
    setEnabled: val => {
      enabled = Boolean(val);
      try { localStorage.setItem('forge-sound', enabled ? 'on' : 'off'); } catch { /* ignore */ }
      if (enabled) tone(660, 0, 0.09, 'sine', 0.05);
    },
    click: () => tone(520, 0, 0.045, 'sine', 0.035),
    start: () => { tone(523.25, 0, 0.11, 'triangle', 0.06); tone(783.99, 0.08, 0.16, 'sine', 0.07); },
    restart: () => { tone(440, 0, 0.09, 'triangle', 0.055); tone(587.33, 0.07, 0.1, 'triangle', 0.055); tone(783.99, 0.14, 0.15, 'sine', 0.065); },
    stepSuccess: () => { tone(659.25, 0, 0.12, 'sine', 0.075); tone(880, 0.09, 0.2, 'sine', 0.08); },
    complete: () => { tone(523.25, 0, 0.14, 'sine', 0.07); tone(659.25, 0.09, 0.16, 'sine', 0.07); tone(783.99, 0.18, 0.18, 'sine', 0.075); tone(1046.5, 0.27, 0.34, 'sine', 0.085); },
    error: () => { tone(246.94, 0, 0.16, 'sawtooth', 0.055); tone(185, 0.14, 0.28, 'triangle', 0.075); }
  };
})();

function flashCopied(btn) {
  btn.classList.add('is-copied');
  btn.innerHTML = CHECK_SVG;
  setTimeout(() => { btn.classList.remove('is-copied'); btn.innerHTML = COPY_SVG; }, 1200);
}

function highlightLine(rawLine, lang = 'js') {
  const safe = escapeHtml(rawLine);
  if (!safe.trim()) return ' ';
  const tokens = [];
  const stash = (cls, text) => {
    const id = `\u0000T${tokens.length}T\u0000`;
    tokens.push(`<span class="${cls}">${text}</span>`);
    return id;
  };
  let s = safe;
  // 1. Comments
  s = s.replace(/(\/\/.*$)/g, m => stash('tok-cm', m));
  // 2. Strings
  s = s.replace(/(&#39;(?:\\.|[^&#])*?&#39;|&quot;(?:\\.|[^&])*?&quot;|`[^`]*`)/g, m => stash('tok-str', m));
  // 3. Error / status words
  s = s.replace(/\b(SyntaxError|TypeError|ReferenceError|AssertionError|Error|FAIL|PASS)\b/g, m => stash('tok-err', m));
  // 4. JSON keys
  if (lang === 'json') {
    s = s.replace(/(\u0000T\d+T\u0000)(\s*:)/g, (_, tok, colon) => `${tok.replace('tok-str', 'tok-key')}${colon}`);
  }
  // 5. Keywords
  s = s.replace(/\b(const|let|var|function|return|async|await|if|else|for|while|try|catch|throw|new|import|from|export|default|require|module|exports|class|extends|true|false|null|undefined|in|of)\b/g, m => stash('tok-kw', m));
  // 6. Function calls
  s = s.replace(/\b([a-zA-Z_$][\w$]*)(?=\s*\()/g, m => stash('tok-fn', m));
  // 7. Numbers (never matches T<n>T placeholders)
  s = s.replace(/\b(\d+(?:\.\d+)?)\b/g, m => stash('tok-num', m));

  return s.replace(/\u0000T(\d+)T\u0000/g, (_, idx) => tokens[Number(idx)] || '');
}

function renderCodeEditor(rawText, { lang = 'js', label = '' } = {}) {
  let display = String(rawText ?? '');
  // If artifact JSON wraps `{ files: [{ path, content }] }`, extract readable source code
  if (lang === 'js' && display.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(display);
      const files = Array.isArray(parsed.files) ? parsed.files : [];
      if (files.length && files[0]?.content) {
        display = files.map(f => `// ${f.path}\n${f.content}`).join('\n\n');
      } else {
        lang = 'json';
        display = JSON.stringify(parsed, null, 2);
      }
    } catch { /* keep raw */ }
  }
  const lines = display.split(/\r?\n/);
  const rendered = lines.map((line, i) => {
    let diffCls = '';
    if (lang === 'diff') {
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) diffCls = ' diff-hdr';
      else if (line.startsWith('+')) diffCls = ' diff-add';
      else if (line.startsWith('-')) diffCls = ' diff-del';
    }
    return `<span class="code-line${diffCls}"><i class="code-line-num">${i + 1}</i><span>${highlightLine(line, lang)}</span></span>`;
  }).join('');
  return `<div class="code-editor">
    <div class="code-editor-bar">
      <span>${escapeHtml(label || lang)}</span>
      <button type="button" class="btn-copy-mini" data-copy-code title="Copy code" aria-label="Copy code">${COPY_SVG}</button>
    </div>
    <pre class="code-box" data-raw-code="${escapeHtml(display)}"><code>${rendered}</code></pre>
  </div>`;
}

const STATIONS = [
  { id: 'INTAKE', code: '01', label: 'Intake', subtitle: 'Pin repository & verify baseline' },
  { id: 'DISCOVERY', code: '02', label: 'Discovery', subtitle: 'Analyze repo & approve proposals' },
  { id: 'SPECIFY', code: '03', label: 'Specify', subtitle: 'Freeze task specifications' },
  { id: 'BUILD', code: '04', label: 'Build', subtitle: 'Reference patch & independent tests' },
  { id: 'VALIDATE', code: '05', label: 'Validate', subtitle: '6-gate lab & Harbor Oracle' },
  { id: 'PACKAGE', code: '06', label: 'Package', subtitle: 'Harbor bundle & checksums' },
  { id: 'EXPORT', code: '07', label: 'Export', subtitle: 'Submission scorecard & artifacts' }
];

const REPO_PRESETS = [
  { id: 'fixture', label: 'Local Fixture (Node)', localPath: 'fixture-repo', repositoryUrl: '', ref: 'main' },
  { id: 'click', label: 'pallets/click (Python)', localPath: '', repositoryUrl: 'https://github.com/pallets/click.git', ref: 'main' },
  { id: 'zod', label: 'colinhacks/zod (TypeScript)', localPath: '', repositoryUrl: 'https://github.com/colinhacks/zod.git', ref: 'main' },
  { id: 'jsoncpp', label: 'jsoncpp (C++)', localPath: '', repositoryUrl: 'https://github.com/open-source-parsers/jsoncpp.git', ref: 'master' }
];

const GATES = [
  { id: 'baseline_integrity', label: 'Baseline', title: 'Baseline Integrity', desc: 'Repository passes existing tests before evaluation.' },
  { id: 'feature_discrimination', label: 'Discrim.', title: 'Feature Discrimination', desc: 'Expected result: independent tests FAIL against the unmodified baseline.', expected: 'non-zero exit is a PASS' },
  { id: 'reference_solvability', label: 'Reference', title: 'Reference Solvability', desc: 'Independent tests PASS against reference implementation.' },
  { id: 'regression_safety', label: 'Regression', title: 'Regression Safety', desc: 'Existing repository test suite stays green.' },
  { id: 'mutation_sensitivity', label: 'Mutation', title: 'Mutation Sensitivity', desc: 'Expected result: independent tests FAIL against the intentionally broken mutant.', expected: 'non-zero exit is a PASS' },
  { id: 'harbor_oracle', label: 'Oracle', title: 'Harbor Oracle', desc: 'Isolated non-root, no-network Docker container verification.' }
];

const state = {
  runs: [],
  run: null,
  creatingNew: false,
  viewingStation: null,
  executionMode: 'auto_pilot',
  selectedTaskId: null,
  selectedGateCell: null,
  selectedImplFile: null,
  selectedTestFile: null,
  fileViewer: null,
  fileContentCache: new Map(),
  artifactsCache: new Map(),
  recoveryLlm: null,
  providerStatus: null,
  busyAction: false,
  intakeForm: {
    preset: 'fixture',
    localPath: 'fixture-repo',
    repositoryUrl: '',
    ref: 'main',
    provider: 'local-contract',
    model: 'local-deterministic',
    endpoint: 'http://127.0.0.1:11434',
    numCtx: 8192,
    numPredict: 3072,
    apiKey: '',
    targetAccepted: 5,
    difficultyMode: 'mixed',
    track: 'local'
  },
  eventSource: null,
  pollTimer: null,
  lastStationStatuses: new Map(),
  lastAlertId: null,
  justPassed: new Set(),
  justBlocked: new Set(),
  showWelcomeModal: !localStorage.getItem('forge_welcome_seen'),
  welcomeTerminalTab: 'gcp'
};

// ============================================================================
// REAL-TIME SSE STREAMING + RUN SYNC
// ============================================================================

function disconnectStream() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function connectStream(runId) {
  disconnectStream();
  if (!runId) return;

  try {
    const es = new EventSource(`/api/v1/factory-runs/${encodeURIComponent(runId)}/events`);
    state.eventSource = es;

    es.addEventListener('snapshot', event => {
      try {
        const updated = JSON.parse(event.data);
        applyRunUpdate(updated);
      } catch { /* ignore malformed SSE frame */ }
    });

    es.addEventListener('alert', event => {
      try {
        // Ignore replayed historical alerts for already-accepted runs; fetch authoritative run state instead
        if (state.run && state.run.id === runId && state.run.status === 'ACCEPTED') return;
        fetchRun(runId);
      } catch { /* ignore */ }
    });

    es.onerror = () => {
      // Fall back quietly to lightweight polling if SSE closes while running
      if (state.run?.machine?.isRunning && !state.pollTimer) {
        state.pollTimer = setInterval(() => fetchRun(runId), 800);
      }
    };
  } catch {
    state.pollTimer = setInterval(() => fetchRun(runId), 800);
  }
}

async function fetchRun(runId) {
  try {
    const updated = await api(`/api/v1/factory-runs/${encodeURIComponent(runId)}`);
    applyRunUpdate(updated);
    if (!updated.machine?.isRunning && state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  } catch { /* ignore transient poll errors */ }
}

function applyRunUpdate(updated) {
  if (!updated?.id) return;
  const sameRun = state.run?.id === updated.id;
  const prevStation = sameRun ? state.run?.machine?.currentStation : null;
  state.runs = [updated, ...state.runs.filter(r => r.id !== updated.id)];
  if (!state.creatingNew && (!state.run || sameRun)) {
    // Detect station transitions for live animations + sound cues
    if (sameRun && updated.machine?.stations) {
      let anyPassed = false;
      let anyBlocked = false;
      for (const st of updated.machine.stations) {
        const prev = state.lastStationStatuses.get(st.id);
        if (prev && prev !== 'PASSED' && st.status === 'PASSED') {
          state.justPassed.add(st.id);
          anyPassed = true;
          setTimeout(() => { state.justPassed.delete(st.id); }, 650);
        }
        if (prev && !['BLOCKED', 'FAILED'].includes(prev) && ['BLOCKED', 'FAILED'].includes(st.status)) {
          state.justBlocked.add(st.id);
          anyBlocked = true;
          setTimeout(() => { state.justBlocked.delete(st.id); }, 550);
        }
      }
      const alertId = updated.machine?.activeBlocker?.id || null;
      const newAlert = alertId && alertId !== state.lastAlertId && !updated.machine?.activeBlocker?.dismissed;
      if (alertId) state.lastAlertId = alertId;

      if (anyBlocked || newAlert) soundEngine.error();
      else if (anyPassed && updated.status === 'ACCEPTED' && updated.machine.currentStation === 'EXPORT') soundEngine.complete();
      else if (anyPassed) soundEngine.stepSuccess();
    } else {
      state.lastAlertId = updated.machine?.activeBlocker?.id || null;
    }

    state.lastStationStatuses = new Map((updated.machine?.stations || []).map(st => [st.id, st.status]));
    state.run = updated;
    state.executionMode = updated.executionMode || state.executionMode;
    // If the user was following the active station, auto-follow forward transitions
    if (!state.viewingStation || state.viewingStation === prevStation) {
      state.viewingStation = updated.machine?.currentStation || 'INTAKE';
    }
    if (updated.tasks?.length && !updated.tasks.some(t => t.id === state.selectedTaskId)) {
      state.selectedTaskId = updated.tasks[0].id;
    }
    state.artifactsCache.delete(updated.id);
    renderAll();
  } else {
    renderRunSwitcher();
  }
}

async function ensureArtifacts(runId) {
  if (!runId || state.artifactsCache.has(runId)) return state.artifactsCache.get(runId) || [];
  try {
    const list = await api(`/api/v1/factory-runs/${encodeURIComponent(runId)}/artifacts`);
    state.artifactsCache.set(runId, list);
    renderStageCanvas();
    return list;
  } catch {
    return [];
  }
}

// ============================================================================
// TOPBAR, STEPPER & BANNERS
// ============================================================================

function activeStationId() {
  if (state.creatingNew || !state.run) return 'INTAKE';
  return state.viewingStation || state.run.machine?.currentStation || 'INTAKE';
}

function renderRunSwitcher() {
  const select = $('#runSelect');
  if (!select) return;
  if (!state.runs.length) {
    select.innerHTML = '<option value="">No recorded runs</option>';
    return;
  }
  select.innerHTML = state.runs
    .map(r => `<option value="${escapeHtml(r.id)}" ${!state.creatingNew && state.run?.id === r.id ? 'selected' : ''}>${escapeHtml(r.id)} · ${escapeHtml(r.status)}</option>`)
    .join('');
}

function renderTopbar() {
  renderRunSwitcher();
  const run = state.creatingNew ? null : state.run;
  const statusEl = $('#ctxStatus');
  const cancelBtn = $('#cancelRunBtn');
  const badge = $('#eventCountBadge');

  if (!run) {
    statusEl.textContent = 'CONFIGURE';
    statusEl.className = 'ctx-pill ctx-status';
    cancelBtn.hidden = true;
    badge.textContent = '0';
  } else {
    statusEl.textContent = String(run.status || 'READY').replaceAll('_', ' ');
    statusEl.className = `ctx-pill ctx-status status-${String(run.status || '').toLowerCase()}`;
    cancelBtn.hidden = !run.machine?.isRunning;
    badge.textContent = String(run.events?.length || 0);
  }

  const mode = run?.executionMode || state.executionMode;
  $('#modeAutoBtn').classList.toggle('active', mode === 'auto_pilot');
  $('#modeStepBtn').classList.toggle('active', mode === 'step_by_step');
}

function renderStepper() {
  const list = $('#stepperList');
  const run = state.creatingNew ? null : state.run;
  const viewing = activeStationId();

  const nodes = run?.machine?.stations || STATIONS.map((s, idx) => ({
    ...s,
    status: idx === 0 ? 'ACTION_REQUIRED' : 'LOCKED',
    summary: idx === 0 ? 'Configure & start' : 'Locked',
    inspectable: idx === 0
  }));

  const statusSymbol = st => ({
    PASSED: '✓',
    RUNNING: '◌',
    ACTION_REQUIRED: '●',
    BLOCKED: '!',
    FAILED: '✕',
    LOCKED: '—'
  }[st] || '○');

  const nextStepperHtml = nodes.map(st => {
    const popCls = state.justPassed.has(st.id) ? ' just-passed' : state.justBlocked.has(st.id) ? ' just-blocked' : '';
    const cls = `station-node st-${st.status.toLowerCase()}${viewing === st.id ? ' is-viewing' : ''}${popCls}`;
    return `<li>
      <button type="button" class="${cls}" data-station="${st.id}" ${st.inspectable ? '' : 'disabled'}>
        <div class="station-head">
          <span class="station-code">${st.code}</span>
          <span class="station-dot">${statusSymbol(st.status)}</span>
        </div>
        <span class="station-label">${st.label}</span>
        <span class="station-summary">${escapeHtml(st.summary || st.subtitle)}</span>
      </button>
    </li>`;
  }).join('');

  if (list._lastHtml !== nextStepperHtml) {
    list.innerHTML = nextStepperHtml;
    list._lastHtml = nextStepperHtml;
    list.querySelectorAll('[data-station]').forEach(btn => {
      btn.onclick = () => {
        soundEngine.click();
        state.viewingStation = btn.dataset.station;
        renderAll();
      };
    });
  }

  positionStepperSlider();

  // Inspection banner if viewing a past station
  const banner = $('#inspectionBanner');
  const currentStation = run?.machine?.currentStation;
  if (run && currentStation && viewing !== currentStation) {
    banner.hidden = false;
    $('#inspectionBannerText').textContent = `Inspecting station ${viewing} (read-only) · Active station is ${currentStation}`;
  } else {
    banner.hidden = true;
  }

  // Dismissed alert reminder bar
  const dismissedBar = $('#dismissedAlertBar');
  const blocker = run?.machine?.activeBlocker;
  if (blocker && blocker.dismissed) {
    dismissedBar.hidden = false;
    $('#dismissedAlertText').textContent = `[${blocker.station}] ${blocker.title}: ${blocker.cause}`;
  } else {
    dismissedBar.hidden = true;
  }
}

// ============================================================================
// STATION WORKSPACE RENDERERS
// ============================================================================

function renderIntake(run) {
  const f = state.intakeForm;
  const readyText = state.providerStatus
    ? (f.provider === 'ollama'
        ? (state.providerStatus.ollama?.available ? 'Ollama online · ready' : 'Ollama offline · will fail if selected')
        : f.provider === 'gemini'
          ? (state.providerStatus.gemini?.configured || f.apiKey ? 'Gemini configured · ready' : 'Gemini API key required')
          : 'Deterministic local-contract mode · offline ready')
    : 'Checking provider…';

  if (run && !state.creatingNew) {
    const repo = run.repository || {};
    const base = repo.baseline || {};
    return `
      <div class="stage-header">
        <div>
          <small>STATION 01 · INTAKE &amp; BASELINE</small>
          <h1>Repository Pinned &amp; Baseline Checked</h1>
          <p>Source snapshot is locked to an exact commit before any agent runs.</p>
        </div>
        <span class="pill ${base.status === 'PASS' ? 'pass' : 'fail'}">Baseline ${escapeHtml(base.status || 'PENDING')}</span>
      </div>
      <div class="grid-2">
        <section class="card">
          <span class="card-kicker">REPOSITORY SNAPSHOT</span>
          <h2 class="card-title">${escapeHtml(repo.source || 'Repository')}</h2>
          <div class="policy-pills">
            <span class="pill">SHA: ${escapeHtml(repo.sourceCommit || 'pending')}</span>
            <span class="pill">Lang: ${escapeHtml(repo.language || 'unknown')}</span>
            <span class="pill">${(repo.files || []).length} files</span>
            <span class="pill">${(repo.tests || []).length} test files</span>
          </div>
          ${renderCodeEditor(base.command ? `$ ${base.command}\nExit code: ${base.exitCode ?? 0}\n\n${base.stdout || base.stderr || 'Baseline completed.'}` : 'Awaiting baseline log…', { lang: 'sh', label: 'baseline' })}
        </section>
        <section class="card">
          <span class="card-kicker">ACTIVE DB POLICY &amp; ENGINE</span>
          <h2 class="card-title">${escapeHtml(run.policyId || 'factory-strict-v1')}</h2>
          <div class="policy-pills">
            <span class="pill">Target: ${run.targetAccepted || 5} tasks</span>
            <span class="pill">Budget: ${run.candidateBudget || 15} candidates</span>
            <span class="pill">Max repairs: ${run.maxRepairAttempts ?? 5}</span>
            <span class="pill">Mode: ${run.executionMode === 'auto_pilot' ? 'Auto-Pilot' : 'Step-by-Step'}</span>
            <span class="pill">LLM: ${escapeHtml(run.llm?.provider || 'local-contract')} (${escapeHtml(run.llm?.model || 'default')})</span>
          </div>
          <p style="margin-top:16px;color:var(--ink-soft);font-size:13px;">
            Start a fresh run anytime with <strong>+ New Run</strong> in the top bar, or advance to Discovery below.
          </p>
        </section>
      </div>
    `;
  }

  return `
    <div class="stage-header">
      <div>
        <small>STATION 01 · INTAKE &amp; BASELINE</small>
        <h1>Configure Factory Run</h1>
        <p>Select a supplied challenge repository or local fixture, choose your LLM engine, and pin the baseline.</p>
      </div>
    </div>

    <div class="grid-2">
      <section class="card">
        <span class="card-kicker">1. TARGET REPOSITORY</span>
        <div class="preset-row">
          ${REPO_PRESETS.map(p => `<button type="button" class="preset-chip ${f.preset === p.id ? 'active' : ''}" data-preset="${p.id}">${escapeHtml(p.label)}</button>`).join('')}
        </div>
        <div class="field">
          <label for="inLocalPath">Local Path (used when Git URL is empty)</label>
          <input id="inLocalPath" value="${escapeHtml(f.localPath)}" placeholder="fixture-repo">
        </div>
        <div class="field">
          <label for="inGitUrl">Git Repository URL (optional)</label>
          <input id="inGitUrl" value="${escapeHtml(f.repositoryUrl)}" placeholder="https://github.com/pallets/click.git">
        </div>
        <div class="field">
          <label for="inRef">Git Ref / Branch</label>
          <input id="inRef" value="${escapeHtml(f.ref)}" placeholder="main">
        </div>
      </section>

      <section class="card">
        <span class="card-kicker">2. AGENT ENGINE &amp; DB POLICY</span>
        <div class="field">
          <label for="inProvider">LLM Provider</label>
          <select id="inProvider">
            <option value="local-contract" ${f.provider === 'local-contract' ? 'selected' : ''}>Local Contract (Deterministic Offline Demo)</option>
            <option value="ollama" ${f.provider === 'ollama' ? 'selected' : ''}>Local · Ollama</option>
            <option value="gemini" ${f.provider === 'gemini' ? 'selected' : ''}>Remote · Gemini</option>
          </select>
        </div>
        <div class="field">
          <label for="inModel">Model</label>
          ${f.provider === 'gemini' ? `<select id="inModel">
            ${[...new Set(['gemini-4-neon', 'gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-3-flash-preview', ...(f.model ? [f.model] : [])])].map(m => `<option value="${escapeHtml(m)}" ${f.model === m ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('')}
          </select>` : `<input id="inModel" value="${escapeHtml(f.model)}">`}
        </div>
        <div class="field">
          <label for="inEndpoint">Ollama Endpoint</label>
          <input id="inEndpoint" value="${escapeHtml(f.endpoint)}" ${f.provider !== 'ollama' ? 'disabled' : ''}>
        </div>
        <div class="grid-2" style="gap:10px;">
          <div class="field">
            <label for="inNumCtx">Context window (tokens)</label>
            <input id="inNumCtx" type="number" min="2048" max="32768" step="512" value="${Number(f.numCtx) || 8192}" ${f.provider !== 'ollama' ? 'disabled' : ''}>
            <small>Prompt capacity sent to Ollama.</small>
          </div>
          <div class="field">
            <label for="inNumPredict">Max output tokens</label>
            <input id="inNumPredict" type="number" min="256" max="16384" step="256" value="${Number(f.numPredict) || 3072}" ${f.provider !== 'ollama' ? 'disabled' : ''}>
            <small>Maximum generated JSON response.</small>
          </div>
        </div>
        <div class="field">
          <label for="inApiKey">Gemini API Key</label>
          <input id="inApiKey" type="password" value="${escapeHtml(f.apiKey)}" placeholder="${f.provider === 'gemini' ? 'Required for Gemini' : 'Not required'}" ${f.provider !== 'gemini' ? 'disabled' : ''}>
        </div>
        <div class="field">
          <label for="inTargetAccepted">Target tasks</label>
          <input id="inTargetAccepted" type="number" min="1" max="100" step="1" value="${Number(f.targetAccepted) || 5}" aria-describedby="inTargetAcceptedHelp" ${f.track === 'track1' ? 'disabled' : ''}>
          <small id="inTargetAcceptedHelp">${f.track === 'track1' ? 'Track 1 fixes the output to five selected tasks.' : 'Default: 5. Choose how many approved tasks the factory should build.'}</small>
        </div>
        <div class="field">
          <label>Proposal difficulty</label>
          <div class="difficulty-choice-row" role="radiogroup" aria-label="Proposal difficulty">
            ${[['mixed','Mixed','Use the factory policy distribution'],['easy','All easy','Generate only easy proposals'],['medium','All medium','Generate only medium proposals'],['hard','All hard','Generate only hard proposals']].map(([value,label,hint]) => `<label class="difficulty-choice ${f.difficultyMode === value ? 'selected' : ''}" title="${hint}"><input type="radio" name="difficultyMode" value="${value}" data-difficulty-mode ${f.difficultyMode === value ? 'checked' : ''}><span>${label}</span></label>`).join('')}
          </div>
          <small>Choose one difficulty for a uniform task set, or keep the policy mix.</small>
        </div>
        <div class="policy-pills">
          <span class="pill">${escapeHtml(readyText)}</span>
          ${f.difficultyMode === 'mixed'
            ? '<span class="pill easy">2 Easy</span><span class="pill medium">2 Medium</span><span class="pill hard">1 Hard</span>'
            : `<span class="pill ${escapeHtml(f.difficultyMode)}">All ${escapeHtml(f.difficultyMode)}</span>`}
          <span class="pill">6-Gate Strict Validation</span>
        </div>
      </section>
    </div>
  `;
}

function renderDiscovery(run) {
  const proposals = run.proposals || [];
  const approved = proposals.filter(p => p.state === 'APPROVED');
  const rejected = proposals.filter(p => p.state === 'REJECTED');
  const counts = { easy: 0, medium: 0, hard: 0 };
  approved.forEach(p => { if (counts[p.difficulty] !== undefined) counts[p.difficulty]++; });
  const dist = run.difficultyDistribution || { easy: 2, medium: 2, hard: 1 };
  const isRunning = run.machine?.isRunning && run.machine?.currentStation === 'DISCOVERY';

  return `
    <div class="stage-header">
      <div>
        <small>STATION 02 · DISCOVERY &amp; APPROVAL GATE</small>
        <h1>Repository Opportunities</h1>
        <p>Review grounded feature proposals from Repository Analyst &amp; Task Planner before freezing Task IDs.</p>
      </div>
      <div style="display:flex;gap:8px;">
        <button type="button" class="btn btn-mint btn-sm" data-bulk-decision="APPROVED" ${!proposals.length || isRunning ? 'disabled' : ''}>Approve All (${proposals.length})</button>
        <button type="button" class="btn btn-subtle btn-sm" data-bulk-decision="REJECTED" ${!proposals.length || isRunning ? 'disabled' : ''}>Reject All</button>
      </div>
    </div>

    <div class="quota-bar">
      <div class="quota-items">
        <span class="card-kicker" style="margin:0;">VARIATION QUOTA</span>
        <span class="pill easy">Easy: ${counts.easy}/${dist.easy ?? 2}</span>
        <span class="pill medium">Medium: ${counts.medium}/${dist.medium ?? 2}</span>
        <span class="pill hard">Hard: ${counts.hard}/${dist.hard ?? 1}</span>
        <span class="pill">Approved: ${approved.length}/${run.targetAccepted || 5}</span>
        <span class="pill">Rejected retained: ${rejected.length}</span>
      </div>
      <span class="pill">Mode: ${run.executionMode === 'auto_pilot' ? 'Auto-Pilot after freeze' : 'Step-by-Step'}</span>
    </div>

    ${isRunning ? `<div class="card"><span class="spinner-inline"></span> <strong>Repository Analyst &amp; Task Planner running…</strong></div>` : ''}

    <div class="proposal-list">
      ${proposals.length ? proposals.map(p => {
        const st = p.state || 'PROPOSED';
        return `<article class="proposal-card is-${st.toLowerCase()}">
          <div>
            <div class="policy-pills" style="margin-top:0;">
              <span class="pill ${escapeHtml(p.difficulty)}">${escapeHtml(p.difficulty)}</span>
              <span class="pill">${escapeHtml(p.family || 'feature')}</span>
              ${(p.sourceFiles || []).map(sf => `<span class="pill">${escapeHtml(sf)}</span>`).join('')}
            </div>
            <h3>${escapeHtml(p.title)}</h3>
            <p>${escapeHtml(p.summary)}</p>
            ${p.rationale ? `<p style="font-size:12px;color:var(--muted);">Rationale: ${escapeHtml(p.rationale)}</p>` : ''}
          </div>
          <div class="proposal-actions">
            <span class="pill ${st === 'APPROVED' ? 'pass' : st === 'REJECTED' ? 'fail' : ''}">${escapeHtml(st)}</span>
            <div style="display:flex;gap:6px;">
              <button type="button" class="btn btn-mint btn-sm" data-prop-id="${escapeHtml(p.id)}" data-prop-state="APPROVED" ${st === 'APPROVED' ? 'disabled' : ''}>Approve</button>
              <button type="button" class="btn btn-subtle btn-sm" data-prop-id="${escapeHtml(p.id)}" data-prop-state="REJECTED" ${st === 'REJECTED' ? 'disabled' : ''}>Reject</button>
            </div>
          </div>
        </article>`;
      }).join('') : (!isRunning ? '<div class="empty-box">No proposals generated yet.</div>' : '')}
    </div>
  `;
}

function renderSpecify(run) {
  const tasks = run.tasks || [];
  const selected = tasks.find(t => t.id === state.selectedTaskId) || tasks[0];
  const isRunning = run.machine?.isRunning && run.machine?.currentStation === 'SPECIFY';
  const spec = selected?.specification || {};
  const reqs = spec.requirements || selected?.requirements || [];
  const criteria = spec.acceptanceCriteria || selected?.checks || [];

  return `
    <div class="stage-header">
      <div>
        <small>STATION 03 · SPECIFICATION</small>
        <h1>Frozen Task Specifications</h1>
        <p>Unambiguous requirements and executable acceptance criteria frozen before any code or test is written.</p>
      </div>
      ${isRunning ? `<span class="pill pill-live"><span class="spinner-inline"></span> <span data-live-event-text>Specification Writer running…</span></span>` : ''}
    </div>
    <div class="master-detail">
      <div class="task-queue">
        ${tasks.map(t => {
          const activity = taskLiveActivity(run, t, 'SPECIFY');
          const workingCls = activity?.state === 'working' ? ' is-working' : '';
          const statusRow = activity?.state === 'working'
            ? `<span class="task-live-badge"><span class="spinner-inline"></span> ${escapeHtml(activity.label)}</span>`
            : activity
              ? `<small class="task-progress-label ${activity.state === 'done' ? 'is-done' : ''}">${escapeHtml(activity.label)}</small>`
              : `<small style="color:var(--muted);font-family:var(--mono);">${escapeHtml(t.status)}</small>`;
          return `<button type="button" class="task-item${selected?.id === t.id ? ' active' : ''}${workingCls}" data-select-task="${escapeHtml(t.id)}">
            <div class="task-item-top">
              <code>${escapeHtml(t.displayId || t.id)}</code>
              <span class="pill ${escapeHtml(t.difficulty)}">${escapeHtml(t.difficulty)}</span>
            </div>
            <strong>${escapeHtml(t.title)}</strong>
            ${statusRow}
          </button>`;
        }).join('') || '<div class="empty-box">No approved tasks yet.</div>'}
      </div>
      <section class="card">
        ${selected ? `
          <span class="card-kicker">${escapeHtml(selected.displayId || selected.id)} · ${escapeHtml(selected.family || 'task')}</span>
          <h2 class="card-title" style="font-size:22px;">${escapeHtml(selected.title)}</h2>
          <p style="color:var(--ink-soft);line-height:1.6;">${escapeHtml(selected.summary || '')}</p>
          <div class="grid-2" style="margin-top:16px;">
            <div>
              <span class="card-kicker">REQUIREMENTS</span>
              <ul>${reqs.map(r => `<li>${escapeHtml(r)}</li>`).join('') || '<li>Pending specification</li>'}</ul>
            </div>
            <div>
              <span class="card-kicker">ACCEPTANCE CRITERIA</span>
              <ul>${criteria.map(c => `<li>${escapeHtml(c)}</li>`).join('') || '<li>Pending specification</li>'}</ul>
            </div>
          </div>
          ${spec.implementationNotes ? `<div style="margin-top:14px;"><span class="card-kicker">IMPLEMENTATION NOTES</span><p style="font-size:13px;color:var(--ink-soft);">${escapeHtml(spec.implementationNotes)}</p></div>` : ''}
        ` : '<div class="empty-box">Select a task to inspect its specification.</div>'}
      </section>
    </div>
  `;
}

function taskLiveActivity(run, task, stationId) {
  if (!run?.machine?.isRunning || run.machine?.currentStation !== stationId) return null;
  const events = run.events || [];
  const latest = events.at(-1);
  const idMatch = (msg, t) => {
    const text = String(msg || '');
    return (t.displayId && text.includes(t.displayId)) || (t.id && text.includes(t.id));
  };

  // Find start index of the most recent attempt for this station
  let startIdx = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const m = String(events[i].message || '');
    if (m.startsWith('Building reference implementations') || m.startsWith('Generating frozen specifications') || m.startsWith('Orchestrator restarting run')) {
      startIdx = i;
      break;
    }
  }
  const recent = events.slice(startIdx);

  // Check if this specific task is actively running right now
  if (latest && latest.status === 'RUNNING' && idMatch(latest.message, task)) {
    const phase = /Test Designer/i.test(latest.message) ? 'Designing tests…'
      : /Solution Coder/i.test(latest.message) ? 'Writing code…'
      : /Specification Writer/i.test(latest.message) ? 'Writing spec…'
      : 'Working…';
    return { state: 'working', label: phase };
  }

  // Check completed sub-phases in this attempt
  const codeDone = recent.some(e => e.status === 'COMPLETED' && /Solution Coder/i.test(e.message) && idMatch(e.message, task));
  const testDone = recent.some(e => e.status === 'COMPLETED' && /Test Designer/i.test(e.message) && idMatch(e.message, task));
  const specDone = recent.some(e => e.status === 'COMPLETED' && /Specification Writer/i.test(e.message) && idMatch(e.message, task));

  if (stationId === 'BUILD') {
    if (codeDone && testDone) return { state: 'done', label: '✓ Code · ✓ Tests' };
    if (codeDone) return { state: 'partial', label: '✓ Code · Tests queued' };
    return { state: 'queued', label: 'Queued' };
  }
  if (stationId === 'SPECIFY') {
    return specDone ? { state: 'done', label: '✓ Spec ready' } : { state: 'queued', label: 'Queued' };
  }
  return null;
}

function renderTaskPipelineStatus(task) {
  const pipeline = task?.pipeline || {};
  const stages = [
    ['SPEC', pipeline.specification],
    ['CODE', pipeline.coding],
    ['TEST', pipeline.testing],
    ['CHECK', pipeline.compile],
    ['VALIDATE', pipeline.validation],
    ['PACKAGE', pipeline.packaging]
  ];
  const icon = status => status === 'COMPLETED' || status === 'PASS' ? '✓' : status === 'RUNNING' ? '◌' : status === 'FAILED' || status === 'WARN' ? '!' : '○';
  return `<div class="task-pipeline-status" aria-label="Task pipeline status">${stages.map(([label, state]) => {
    const status = state?.status || 'PENDING';
    const cls = status === 'COMPLETED' || status === 'PASS' ? 'is-done' : status === 'RUNNING' ? 'is-running' : status === 'FAILED' || status === 'WARN' ? 'is-failed' : '';
    return `<span class="task-pipeline-step ${cls}" title="${escapeHtml(label)}: ${escapeHtml(status)}">${icon(status)} ${label}</span>`;
  }).join('')}</div>`;
}

function extractFileContentFromArtifact(artifact, filePath) {
  if (!artifact?.content || !filePath) return null;
  try {
    const parsed = JSON.parse(artifact.content);
    const list = Array.isArray(parsed?.files) ? parsed.files : [];
    const match = list.find(f => f && (f.path === filePath || String(f.path || '').endsWith(`/${filePath}`)));
    if (match && typeof match.content === 'string') return match.content;
  } catch { /* non-JSON artifact */ }
  return null;
}

function langForFile(filePath, fallback = 'js') {
  const ext = String(filePath || '').split('.').pop()?.toLowerCase();
  if (['js', 'cjs', 'mjs', 'ts', 'py', 'yml', 'yaml', 'json', 'sh', 'md', 'rst', 'patch', 'diff'].includes(ext)) return ext;
  return fallback;
}

async function fetchWorkspaceFile(runId, filePath) {
  const key = `${runId}:${filePath}`;
  if (state.fileContentCache.has(key)) return state.fileContentCache.get(key);
  try {
    const res = await api(`/api/v1/factory-runs/${encodeURIComponent(runId)}/file?path=${encodeURIComponent(filePath)}`);
    state.fileContentCache.set(key, res.content || '');
    renderStageCanvas();
    return res.content;
  } catch {
    state.fileContentCache.set(key, `// Unable to load ${filePath} from workspace`);
    renderStageCanvas();
    return null;
  }
}

function renderFileViewer() {
  const root = $('#fileViewerModalRoot');
  const viewer = state.fileViewer;
  if (!root || !viewer) {
    if (root) root.innerHTML = '';
    return;
  }
  root.innerHTML = `<div class="file-viewer-modal" role="dialog" aria-modal="true" aria-label="Generated file viewer">
    <div class="file-viewer-backdrop" id="closeFileViewer"></div>
    <section class="file-viewer-card">
      <header class="file-viewer-head">
        <div><span class="card-kicker">${viewer.pane === 'impl' ? 'SOLUTION CODER' : 'TEST DESIGNER'} · GENERATED FILE</span><h2>${escapeHtml(viewer.path)}</h2></div>
        <button type="button" class="icon-btn" id="closeFileViewerBtn" aria-label="Close file viewer">×</button>
      </header>
      ${renderCodeEditor(viewer.content ?? 'Loading file…', { lang: langForFile(viewer.path, 'js'), label: viewer.path })}
    </section>
  </div>`;
  $('#closeFileViewer')?.addEventListener('click', () => { state.fileViewer = null; renderFileViewer(); });
  $('#closeFileViewerBtn')?.addEventListener('click', () => { state.fileViewer = null; renderFileViewer(); });
}

async function openBuildFile(pane, filePath) {
  if (!state.run || !filePath) return;
  const selected = (state.run.tasks || []).find(t => t.id === state.selectedTaskId) || state.run.tasks?.[0];
  const artifacts = state.artifactsCache.get(state.run.id) || [];
  const taskArts = artifacts.filter(a => a.taskId === selected?.id);
  const art = pane === 'impl'
    ? taskArts.find(a => a.kind === 'reference-patch' || a.kind === 'reference-solution')
    : taskArts.find(a => a.kind === 'test-suite');
  let content = extractFileContentFromArtifact(art, filePath);
  state.fileViewer = { pane, path: filePath, content: content ?? null };
  renderFileViewer();
  if (content === null) {
    content = await fetchWorkspaceFile(state.run.id, filePath);
    state.fileViewer = { pane, path: filePath, content: content || '' };
    renderFileViewer();
  }
}

function renderBuild(run) {
  const tasks = run.tasks || [];
  const selected = tasks.find(t => t.id === state.selectedTaskId) || tasks[0];
  const isRunning = run.machine?.isRunning && run.machine?.currentStation === 'BUILD';
  const artifacts = state.artifactsCache.get(run.id) || [];
  if (!state.artifactsCache.has(run.id) && tasks.some(t => t.artifacts?.length)) {
    ensureArtifacts(run.id);
  }
  const taskArts = artifacts.filter(a => a.taskId === selected?.id);
  const patchArt = taskArts.find(a => a.kind === 'reference-patch' || a.kind === 'reference-solution');
  const testArt = taskArts.find(a => a.kind === 'test-suite');

  const implFiles = [...new Set(selected?.implementationFiles || [])];
  const testFiles = [...new Set(selected?.testFiles || [])];


  return `
    <div class="stage-header">
      <div>
        <small>STATION 04 · BUILD (ISOLATED CODER &amp; TEST DESIGNER)</small>
        <h1>Reference Implementation &amp; Independent Tests</h1>
        <p>Trust boundary enforced: Test Designer receives only the frozen specification — never the reference patch.</p>
      </div>
      ${isRunning ? `<span class="pill pill-live"><span class="spinner-inline"></span> <span data-live-event-text>Coder &amp; Test Designer running…</span></span>` : ''}
    </div>

    <div class="master-detail">
      <div class="task-queue">
        ${tasks.map(t => {
          const activity = taskLiveActivity(run, t, 'BUILD');
          const workingCls = activity?.state === 'working' ? ' is-working' : '';
          const statusRow = activity?.state === 'working'
            ? `<span class="task-live-badge"><span class="spinner-inline"></span> ${escapeHtml(activity.label)}</span>`
            : activity
              ? `<small class="task-progress-label ${activity.state === 'done' ? 'is-done' : ''}">${escapeHtml(activity.label)}</small>`
              : `<small style="color:var(--muted);font-family:var(--mono);">${(t.artifacts || []).length} artifacts</small>`;
          return `<button type="button" class="task-item${selected?.id === t.id ? ' active' : ''}${workingCls}" data-select-task="${escapeHtml(t.id)}">
            <div class="task-item-top">
              <code>${escapeHtml(t.displayId || t.id)}</code>
              <span class="pill ${escapeHtml(t.difficulty)}">${escapeHtml(t.difficulty)}</span>
            </div>
            <strong>${escapeHtml(t.title)}</strong>
            ${statusRow}
            ${renderTaskPipelineStatus(t)}
          </button>`;
        }).join('')}
      </div>

      <div class="isolation-grid">
        <section class="isolation-pane">
          <div class="isolation-head">
            <div>
              <span class="card-kicker" style="margin:0;">SOLUTION CODER <span class="task-pane-id">${escapeHtml(selected?.displayId || selected?.id || 'TASK')}</span></span>
              <strong>Reference Patch / Implementation</strong>
            </div>
          </div>
          <div class="isolation-body">
            <div class="file-chip-tray generated-file-list">
              ${implFiles.map(f => `<button type="button" class="pill file-chip" data-build-pane="impl" data-file-path="${escapeHtml(f)}">${escapeHtml(f)}</button>`).join('') || '<span class="pill">Pending build</span>'}
            </div>
            <small class="file-list-hint">Click a generated file to inspect its content.</small>
          </div>
        </section>

        <section class="isolation-pane">
          <div class="isolation-head">
            <div>
              <span class="card-kicker" style="margin:0;">TEST DESIGNER <span class="task-pane-id">${escapeHtml(selected?.displayId || selected?.id || 'TASK')}</span></span>
              <strong>Independent Test Suite</strong>
            </div>
          </div>
          <div class="isolation-body">
            <div class="file-chip-tray generated-file-list">
              ${testFiles.map(f => `<button type="button" class="pill file-chip" data-build-pane="test" data-file-path="${escapeHtml(f)}">${escapeHtml(f)}</button>`).join('') || '<span class="pill">Pending tests</span>'}
            </div>
            <small class="file-list-hint">Test files remain separate from implementation files.</small>
          </div>
        </section>
      </div>
    </div>
  `;
}

function renderValidate(run) {
  const tasks = run.tasks || [];
  const isRunning = run.machine?.isRunning && run.machine?.currentStation === 'VALIDATE';

  // Validation is attempt-scoped.  A targeted repair must not make untouched
  // tasks look like they are currently testing because their build status is
  // still present on the task record.
  const attemptFor = task => run.validationAttempt?.tasks?.[task.id] || null;
  const checksFor = task => attemptFor(task)?.checks || task.validation?.checks || [];
  const gateStatusFor = (task, gateId) => {
    const attempt = attemptFor(task);
    if (attempt?.status === 'NOT_RUN') return 'NOT RUN';
    return checksFor(task).find(check => check.checkName === gateId)?.status
      || task.validation?.[gateId]
      || (attempt ? 'PENDING' : 'PENDING');
  };
  const attemptStatusFor = task => attemptFor(task)?.status || task.status || 'PENDING';

  if (!state.selectedGateCell && tasks.length) {
    state.selectedGateCell = { taskId: tasks[0].id, checkName: GATES[0].id };
  }
  const activeTask = tasks.find(t => t.id === state.selectedGateCell?.taskId) || tasks[0];
  const activeCheck = checksFor(activeTask || {}).find(c => c.checkName === state.selectedGateCell?.checkName);
  const gateMeta = GATES.find(g => g.id === state.selectedGateCell?.checkName) || GATES[0];
  const canRepairTask = activeTask && activeTask.status === 'REPAIR_PENDING' && (activeTask.retryAttempt || 0) < (run.maxRepairAttempts ?? 5);

  return `
    <div class="stage-header">
      <div>
        <small>STATION 05 · VALIDATION LABORATORY</small>
        <h1>6-Gate Deterministic Evidence Matrix</h1>
        <p>Click any cell to inspect the exact command, exit code, duration, and stdout/stderr proof.</p>
      </div>
      <div style="display:flex;gap:8px;align-items:center;">
        ${isRunning ? '<span class="pill pill-live"><span class="spinner-inline"></span> Running validation gates &amp; Docker Oracle…</span>' : ''}
        <span class="pill ${run.oracle?.status === 'PASS' ? 'pass' : run.oracle?.status === 'FAIL' ? 'fail' : ''}">Harbor Oracle: ${escapeHtml(run.oracle?.status || 'PENDING')}</span>
      </div>
    </div>

    <section class="card matrix-wrap">
      <table class="gate-matrix">
        <thead>
          <tr>
            <th>Task</th>
            ${GATES.map(g => `<th title="${escapeHtml(g.desc)}">${escapeHtml(g.label)}</th>`).join('')}
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          ${tasks.map(t => `<tr>
            <td>
              <code>${escapeHtml(t.displayId || t.id)}</code>
              <div style="font-weight:600;margin-top:2px;">${escapeHtml(t.title)}</div>
            </td>
            ${GATES.map(g => {
              const status = gateStatusFor(t, g.id);
              const isSelected = state.selectedGateCell?.taskId === t.id && state.selectedGateCell?.checkName === g.id;
              const cls = `gate-cell-btn ${status === 'PASS' ? 'pass' : status === 'FAIL' ? 'fail' : status === 'NOT RUN' ? 'not-run' : ''}${isSelected ? ' selected' : ''}`;
              return `<td><button type="button" class="${cls}" data-gate-task="${escapeHtml(t.id)}" data-gate-name="${g.id}">${status === 'PASS' ? '✓' : status === 'FAIL' ? '✕' : status === 'NOT RUN' ? '–' : '○'} ${escapeHtml(status)}</button></td>`;
            }).join('')}
            <td><span class="pill ${attemptStatusFor(t) === 'ACCEPTED' ? 'pass' : attemptStatusFor(t) === 'REPAIR_PENDING' || attemptStatusFor(t) === 'REJECTED' ? 'fail' : ''}">${escapeHtml(attemptStatusFor(t))}</span></td>
          </tr>`).join('')}
        </tbody>
      </table>
    </section>

    <details class="card evidence-accordion" style="margin-top:16px;" ${state.evidenceOpen !== false ? 'open' : ''}>
      <summary id="evidenceSummary">
        <div>
          <span class="card-kicker">EVIDENCE INSPECTOR · ${escapeHtml(activeTask?.displayId || activeTask?.id || '—')}</span>
          <h2 class="card-title" style="margin-bottom:4px;">${escapeHtml(gateMeta.title)}</h2>
          <p style="margin:0;color:var(--ink-soft);font-size:13px;">${escapeHtml(gateMeta.desc)}</p>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
          <span class="pill ${activeCheck?.status === 'PASS' ? 'pass' : activeCheck?.status === 'FAIL' ? 'fail' : ''}">
            ${escapeHtml(activeCheck?.status || 'PENDING')} · exit ${activeCheck?.exitCode ?? '—'} · ${activeCheck?.durationMs ?? 0}ms
          </span>
          ${activeCheck?.status === 'FAIL' && canRepairTask ? `<button type="button" class="btn btn-coral btn-sm" id="repairEvidenceTaskBtn">Repair ${escapeHtml(activeTask.displayId || activeTask.id)}</button>` : ''}
          <span class="evidence-chevron" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
          </span>
        </div>
      </summary>
      ${renderCodeEditor(activeCheck
        ? `$ ${activeCheck.command}\n\n${[activeCheck.stdout, activeCheck.stderr].filter(Boolean).join('\n') || '(no output)'}`
        : 'Run Station 05 to capture deterministic execution logs for this gate.', { lang: 'js', label: gateMeta.id })}
    </details>
  `;
}

function renderDockerCleanupButton(run) {
  if (run.machine?.isRunning || run.status === 'RUNNING') return '';
  if (run.dockerCleanup?.status === 'COMPLETED') return '<span class="pill pass">Docker cleaned</span>';
  return '<button type="button" class="btn btn-subtle" id="cleanupDockerBtn">Clean run Docker</button>';
}

function renderPackage(run) {
  const pkg = run.package;
  const isRunning = run.machine?.isRunning && run.machine?.currentStation === 'PACKAGE';

  return `
    <div class="stage-header">
      <div>
        <small>STATION 06 · HARBOR PACKAGING</small>
        <h1>Reproducible Task Package &amp; Checksums</h1>
        <p>Per-task Harbor manifests, reference patches, independent tests, and SHA-256 verification digests.</p>
      </div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
        ${pkg?.path ? `<button type="button" class="btn btn-coral" id="downloadPkgBtn">Download Package (.tar.gz) ↓</button>` : ''}
        ${pkg?.path ? `<button type="button" class="btn btn-subtle" id="openPkgBtn">Open Package Folder ↗</button>` : ''}
        ${renderDockerCleanupButton(run)}
      </div>
    </div>

    ${isRunning ? '<div class="card"><span class="spinner-inline"></span> Building Harbor package &amp; SHA-256 checksums…</div>' : ''}

    ${pkg ? `
      <div class="grid-2">
        <section class="card">
          <span class="card-kicker">PACKAGE MANIFEST</span>
          <h2 class="card-title">${escapeHtml(pkg.format || 'harbor')} · ${escapeHtml(run.id)}</h2>
          <div class="policy-pills">
            <span class="pill pass">Checksum: ${escapeHtml(String(pkg.checksum || '').slice(0, 24))}…</span>
            <span class="pill">${(pkg.taskPackages || []).length} task bundles</span>
          </div>
          <pre class="code-box">${escapeHtml(pkg.path)}\n├── manifest.json\n├── validation-evidence.json\n├── metadata/\n└── tasks/\n${(pkg.taskPackages || []).map(tp => `    └── ${tp.taskId}/ (instruction.md, task.toml, environment/, solution/, tests/)`).join('\n')}</pre>
        </section>
        <section class="card">
          <span class="card-kicker">TASK BUNDLES</span>
          <div class="task-queue">
            ${(pkg.taskPackages || []).map(tp => `<div class="task-item" style="cursor:default;">
              <div class="task-item-top">
                <code>${escapeHtml(tp.taskId)}</code>
                <span class="pill pass">${(tp.files || []).length} artifacts</span>
              </div>
              <small style="color:var(--muted);font-family:var(--mono);">${escapeHtml(String(tp.manifest?.checksum || '').slice(0, 32))}…</small>
            </div>`).join('')}
          </div>
        </section>
      </div>
    ` : '<div class="empty-box">Advance to build the Harbor package and checksums.</div>'}
  `;
}

function buildMarkdownReport(run) {
  const repo = run.repository || {};
  const tasks = run.tasks || [];
  const accepted = tasks.filter(t => t.status === 'ACCEPTED' || t.status === 'VALIDATED').length;
  const totalChecks = tasks.reduce((s, t) => s + (t.validation?.checks?.length || 0), 0);
  const passedChecks = tasks.reduce((s, t) => s + (t.validation?.checks || []).filter(c => c.status === 'PASS').length, 0);
  const policyFixes = (run.events || []).filter(e => e.stage === 'POLICY_FIXER');

  const lines = [
    `# FORGE Coding Task Factory — Execution Report`,
    ``,
    `## 1. Run & Repository Summary`,
    `- **Run ID:** \`${run.id}\``,
    `- **Final Status:** \`${run.status}\` (${accepted}/${run.targetAccepted || tasks.length} tasks accepted)`,
    `- **Created At:** ${run.createdAt || '—'}`,
    `- **Repository Name:** ${repo.source || 'local fixture'}`,
    `- **Repository Location:** \`${repo.sourcePath || repo.path || '—'}\``,
    `- **Workspace Path:** \`${repo.path || '—'}\``,
    `- **Pinned Commit SHA:** \`${repo.sourceCommit || '—'}\``,
    `- **Language / Baseline:** ${repo.language || 'unknown'} · \`${repo.baseline?.command || 'npm test'}\` (${repo.baseline?.status || '—'})`,
    `- **LLM Provider / Model:** ${run.llm?.provider || 'local-contract'} (${run.llm?.model || 'default'})`,
    `- **Execution Mode / Policy:** ${run.executionMode || 'auto_pilot'} · \`${run.policyId || 'factory-strict-v1'}\` · profile \`${run.validationProfile || 'strict'}\``,
    ``,
    `## 2. Generated Tasks, Files, Tests & Validation Gates (${passedChecks}/${totalChecks} Passed)`,
    `| Task | Difficulty | Status | Implementation Files | Test Case Paths | Gates |`,
    `| :--- | :--- | :--- | :--- | :--- | :--- |`,
    ...tasks.map(t => {
      const impls = [...new Set([...(t.implementationFiles || []), ...(t.solutionPath ? [t.solutionPath] : [])])].join(', ') || '—';
      const tests = [...new Set([...(t.testFiles || []), ...(t.testPath ? [t.testPath] : [])])].join(', ') || '—';
      const gateSummary = GATES.map(g => `${g.label}:${t.validation?.[g.id] || 'PENDING'}`).join(' · ');
      return `| **${t.displayId || t.id}** ${t.title} | ${t.difficulty} | ${t.status} | \`${impls}\` | \`${tests}\` | ${gateSummary} |`;
    }),
    ``,
    `## 3. Harbor Oracle & Exported Package`,
    `- **Harbor Oracle:** \`${run.oracle?.status || 'N/A'}\` · \`${run.oracle?.command || 'docker run --rm --network none'}\` (exit ${run.oracle?.exitCode ?? '—'}, ${run.oracle?.durationMs ?? 0}ms)`,
    `- **Package Directory:** \`${run.package?.path || 'Not exported'}\``,
    `- **Package Checksum:** \`${run.package?.checksum || '—'}\``,
    `- **Top-Level Manifest:** \`${run.package?.manifest?.path || '—'}\``,
    `- **Validation Evidence:** \`${run.package?.evidence?.path || '—'}\``,
    ...(run.package?.taskPackages || []).map(tp => `- **Bundle \`${tp.taskId}\`:** \`${tp.packagePath}\` (${(tp.files || []).length} files · \`${tp.manifest?.checksum || '—'}\`)`),
    ``,
    `## 4. Agent & Policy Fixer Audit Trail`,
    `- **Agent Executions:** ${(run.agents || []).length} recorded`,
    ...(run.agents || []).map(a => `  - ${a.name || a.agentId} · ${a.executionMode || run.llm?.provider || 'local'} · ${a.status} (${a.durationMs || 0}ms)`),
    ...(policyFixes.length ? [`- **Policy Fixer Interventions:**`, ...policyFixes.map(p => `  - ${p.message}`)] : [`- **Policy Fixer Interventions:** None required`])
  ];
  return lines.join('\n');
}

function renderExportReport(run) {
  const repo = run.repository || {};
  const tasks = run.tasks || [];
  const pkg = run.package || {};
  const policyFixes = (run.events || []).filter(e => e.stage === 'POLICY_FIXER');

  return `
    <section class="card report-card">
      <div class="report-header">
        <div>
          <span class="card-kicker" style="margin:0;">COMPLETE EXECUTION &amp; SUBMISSION REPORT</span>
          <h2 class="card-title" style="margin:4px 0 0;">Audit Summary for ${escapeHtml(run.id)}</h2>
        </div>
        <div style="display:flex;gap:8px;align-items:center;">
          <button type="button" class="btn btn-subtle btn-sm" id="copyReportMdBtn">${COPY_SVG} Copy Report (.md)</button>
          <button type="button" class="btn btn-primary btn-sm" id="downloadReportMdBtn">Download .md</button>
        </div>
      </div>

      <dl class="report-kv">
        <div class="report-kv-row"><dt>Run ID</dt><dd>${escapeHtml(run.id)}</dd></div>
        <div class="report-kv-row"><dt>Final Status</dt><dd>${escapeHtml(run.status)} (${run.accepted || 0}/${run.targetAccepted || tasks.length})</dd></div>
        <div class="report-kv-row"><dt>Repository Name</dt><dd>${escapeHtml(repo.source || 'local fixture')}</dd></div>
        <div class="report-kv-row"><dt>Pinned Commit</dt><dd>${escapeHtml(repo.sourceCommit || '—')}</dd></div>
        <div class="report-kv-row"><dt>Repo Location</dt><dd>${escapeHtml(repo.sourcePath || repo.path || '—')}</dd></div>
        <div class="report-kv-row"><dt>Workspace Path</dt><dd>${escapeHtml(repo.path || '—')}</dd></div>
        <div class="report-kv-row"><dt>Baseline Check</dt><dd>${escapeHtml(repo.baseline?.command || 'npm test')} · ${escapeHtml(repo.baseline?.status || '—')}</dd></div>
        <div class="report-kv-row"><dt>Engine &amp; Policy</dt><dd>${escapeHtml(run.llm?.provider || 'local-contract')} (${escapeHtml(run.llm?.model || 'default')}) · ${escapeHtml(run.policyId || 'factory-strict-v1')}</dd></div>
      </dl>

      <div class="report-section-title">1. Tasks Built, Files Created, Test Case Paths &amp; 6-Gate Results</div>
      <div class="matrix-wrap" style="padding:0;">
        <table class="report-table">
          <thead>
            <tr>
              <th>Task</th>
              <th>Files Created / Artifacts</th>
              <th>Test Case Paths</th>
              <th>Validation Gates</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            ${tasks.map(t => {
              const impls = [...new Set([...(t.implementationFiles || []), ...(t.solutionPath ? [t.solutionPath] : [])])];
              const tests = [...new Set([...(t.testFiles || []), ...(t.testPath ? [t.testPath] : [])])];
              const artNames = (t.artifacts || []).map(a => a.kind);
              return `<tr>
                <td>
                  <code>${escapeHtml(t.displayId || t.id)}</code>
                  <div style="font-weight:600;margin-top:4px;">${escapeHtml(t.title)}</div>
                  <span class="pill ${escapeHtml(t.difficulty)}" style="margin-top:4px;">${escapeHtml(t.difficulty)} · ${escapeHtml(t.family || 'task')}</span>
                </td>
                <td>
                  <ul class="report-path-list">
                    ${impls.map(f => `<li>${escapeHtml(f)}</li>`).join('') || '<li>—</li>'}
                    ${artNames.length ? `<li style="color:var(--muted);margin-top:4px;">Artifacts: ${escapeHtml(artNames.join(', '))}</li>` : ''}
                  </ul>
                </td>
                <td>
                  <ul class="report-path-list">
                    ${tests.map(f => `<li>${escapeHtml(f)}</li>`).join('') || '<li>—</li>'}
                  </ul>
                </td>
                <td>
                  <div class="policy-pills" style="margin-top:0;gap:4px;">
                    ${GATES.map(g => {
                      const st = t.validation?.[g.id] || 'PENDING';
                      return `<span class="pill ${st === 'PASS' ? 'pass' : st === 'FAIL' ? 'fail' : ''}" style="font-size:10px;padding:2px 6px;">${st === 'PASS' ? '✓' : st === 'FAIL' ? '✕' : '○'} ${escapeHtml(g.label)}</span>`;
                    }).join('')}
                  </div>
                </td>
                <td><span class="pill ${t.status === 'ACCEPTED' ? 'pass' : 'fail'}">${escapeHtml(t.status)}</span></td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>

      <div class="report-section-title">2. Harbor Oracle &amp; Exported Package Verification</div>
      <dl class="report-kv" style="margin-bottom:10px;">
        <div class="report-kv-row"><dt>Harbor Oracle</dt><dd>${escapeHtml(run.oracle?.status || 'N/A')} · exit ${run.oracle?.exitCode ?? '—'} · ${run.oracle?.durationMs ?? 0}ms</dd></div>
        <div class="report-kv-row"><dt>Oracle Command</dt><dd>${escapeHtml(run.oracle?.command || 'docker run --rm --network none')}</dd></div>
        <div class="report-kv-row"><dt>Package Folder</dt><dd>${escapeHtml(pkg.path || 'Not exported')}</dd></div>
        <div class="report-kv-row"><dt>Package SHA-256</dt><dd>${escapeHtml(pkg.checksum || '—')}</dd></div>
        <div class="report-kv-row"><dt>Manifest File</dt><dd>${escapeHtml(pkg.manifest?.path || '—')}</dd></div>
        <div class="report-kv-row"><dt>Evidence File</dt><dd>${escapeHtml(pkg.evidence?.path || '—')}</dd></div>
      </dl>

      ${(pkg.taskPackages || []).length ? `
        <div class="report-section-title">3. Per-Task Harbor Bundles (${pkg.taskPackages.length})</div>
        <table class="report-table">
          <thead><tr><th>Bundle ID</th><th>Bundle Path</th><th>Files</th><th>Manifest Checksum</th></tr></thead>
          <tbody>
            ${pkg.taskPackages.map(tp => `<tr>
              <td><code>${escapeHtml(tp.taskId)}</code></td>
              <td style="font:500 11px var(--mono);word-break:break-all;">${escapeHtml(tp.packagePath)}</td>
              <td style="font:500 11px var(--mono);">${(tp.files || []).map(f => f.kind).join(', ')}</td>
              <td style="font:500 11px var(--mono);color:var(--muted);">${escapeHtml(String(tp.manifest?.checksum || '—').slice(0, 26))}…</td>
            </tr>`).join('')}
          </tbody>
        </table>
      ` : ''}

      <div class="report-section-title">4. Agent Executions &amp; Policy Fixer Audit (${(run.agents || []).length} runs)</div>
      <div class="policy-pills" style="margin-top:6px;">
        ${(run.agents || []).map(a => `<span class="pill">${escapeHtml(a.name || a.agentId)} · ${a.durationMs || 0}ms</span>`).join('') || '<span class="pill">No agent traces</span>'}
      </div>
      ${policyFixes.length ? `<ul class="report-path-list" style="margin-top:8px;">${policyFixes.map(p => `<li>✓ ${escapeHtml(p.message)}</li>`).join('')}</ul>` : ''}
    </section>
  `;
}

function renderExport(run) {
  const accepted = (run.tasks || []).filter(t => t.status === 'ACCEPTED' || t.status === 'VALIDATED').length;
  const totalChecks = (run.tasks || []).reduce((sum, t) => sum + (t.validation?.checks?.length || 0), 0);
  const passedChecks = (run.tasks || []).reduce((sum, t) => sum + (t.validation?.checks || []).filter(c => c.status === 'PASS').length, 0);
  const repro = `docker compose up -d postgres\nDATABASE_URL=postgres://forge:forge_local_only@localhost:5432/forge_factory npm run db:migrate\nnpm test\nDATABASE_URL=postgres://forge:forge_local_only@localhost:5432/forge_factory npm start`;

  return `
    <div class="stage-header">
      <div>
        <small>STATION 07 · SUBMISSION SCORECARD</small>
        <h1>Run ${escapeHtml(run.id)} — ${escapeHtml(run.status)}</h1>
        <p>Pinned commit, validation evidence, Harbor package checksums, and reproducibility proof.</p>
      </div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;">
        ${run.package?.path ? `<button type="button" class="btn btn-coral" id="downloadPkgBtn">Download Package (.tar.gz) ↓</button>` : ''}
        ${run.package?.path ? '<button type="button" class="btn btn-subtle" id="openPkgBtn">Open Package Folder ↗</button>' : ''}
        ${renderDockerCleanupButton(run)}
        <button type="button" class="btn btn-primary" id="startFreshRunBtn">+ Start New Factory Run</button>
      </div>
    </div>

    <div class="grid-4" style="margin-bottom:16px;">
      <div class="stat-card">
        <span class="card-kicker">ACCEPTED TASKS</span>
        <strong style="color:${accepted >= (run.targetAccepted || 5) ? 'var(--mint)' : 'var(--amber)'};">${accepted} / ${run.targetAccepted || 5}</strong>
      </div>
      <div class="stat-card">
        <span class="card-kicker">VALIDATION GATES</span>
        <strong>${passedChecks} / ${totalChecks}</strong>
      </div>
      <div class="stat-card">
        <span class="card-kicker">HARBOR ORACLE</span>
        <strong style="color:${run.oracle?.status === 'PASS' ? 'var(--mint)' : 'var(--red)'};">${escapeHtml(run.oracle?.status || 'N/A')}</strong>
      </div>
      <div class="stat-card">
        <span class="card-kicker">PROVIDER MODE</span>
        <strong style="font-size:15px;">${escapeHtml(run.llm?.provider || 'local-contract')}</strong>
      </div>
    </div>

    <div class="grid-2">
      <section class="card">
        <span class="card-kicker">PROVENANCE &amp; INTEGRITY</span>
        <div class="policy-pills">
          <span class="pill">Commit: ${escapeHtml(run.repository?.sourceCommit || '—')}</span>
          <span class="pill">Policy: ${escapeHtml(run.policyId || 'factory-strict-v1')}</span>
          <span class="pill">Profile: ${escapeHtml(run.validationProfile || 'strict')}</span>
          <span class="pill">Rejected retained: ${(run.rejectedCandidates || []).length + (run.rejected || 0)}</span>
        </div>
        ${renderCodeEditor(JSON.stringify({
          runId: run.id,
          status: run.status,
          sourceCommit: run.repository?.sourceCommit,
          provider: run.llm?.provider,
          packagePath: run.package?.path,
          packageChecksum: run.package?.checksum
        }, null, 2), { lang: 'json', label: 'provenance.json' })}
      </section>
      <section class="card">
        <span class="card-kicker">REPRODUCIBILITY COMMANDS</span>
        ${renderCodeEditor(repro, { lang: 'sh', label: 'sh' })}
      </section>
    </div>

    ${renderExportReport(run)}
  `;
}

function patchLiveEventPill(canvas, run) {
  const el = canvas.querySelector('[data-live-event-text]');
  if (!el) return;
  const text = latestEventText(run);
  if (text && el.textContent !== text) el.textContent = text;
}

function renderStageCanvas() {
  const canvas = $('#stageCanvas');
  const run = state.creatingNew ? null : state.run;
  const station = activeStationId();
  const viewKey = `${run?.id || 'new'}:${station}`;

  let nextHtml = '';
  if (!run || station === 'INTAKE') nextHtml = renderIntake(run);
  else if (station === 'DISCOVERY') nextHtml = renderDiscovery(run);
  else if (station === 'SPECIFY') nextHtml = renderSpecify(run);
  else if (station === 'BUILD') nextHtml = renderBuild(run);
  else if (station === 'VALIDATE') nextHtml = renderValidate(run);
  else if (station === 'PACKAGE') nextHtml = renderPackage(run);
  else nextHtml = renderExport(run);

  // Skip DOM replacement when nothing changed on the active station (prevents scroll jump, flicker & selection loss during live ticks)
  if (canvas._lastViewKey === viewKey && canvas._lastRenderedHtml === nextHtml) {
    patchLiveEventPill(canvas, run);
    return;
  }

  const sameView = canvas._lastViewKey === viewKey;
  const prevCanvasScroll = sameView ? canvas.scrollTop : 0;
  const prevWinScrollX = sameView ? window.scrollX : 0;
  const prevWinScrollY = sameView ? window.scrollY : 0;

  canvas.innerHTML = nextHtml;
  canvas._lastViewKey = viewKey;
  canvas._lastRenderedHtml = nextHtml;
  patchLiveEventPill(canvas, run);

  bindStageEvents();

  if (sameView) {
    canvas.scrollTop = prevCanvasScroll;
    if (prevWinScrollY > 0) window.scrollTo(prevWinScrollX, prevWinScrollY);
  }
}

function renderStageFooter() {
  const footer = $('#stageFooter');
  const run = state.creatingNew ? null : state.run;

  if (!run) {
    footer.innerHTML = `
      <div class="footer-gates">
        <span class="gate-pill">01 Intake → Pin SHA &amp; Run Baseline</span>
        <span class="gate-pill">Mode: ${state.executionMode === 'auto_pilot' ? 'Auto-Pilot (Default)' : 'Step-by-Step'}</span>
      </div>
      <div class="footer-actions">
        <button id="startFactoryBtn" type="button" class="btn btn-coral" ${state.busyAction ? 'disabled' : ''}>
          ${state.busyAction ? '<span class="spinner-inline"></span> Starting…' : 'Pin Repo & Start Factory →'}
        </button>
      </div>
    `;
    $('#startFactoryBtn').onclick = handleStartRun;
    return;
  }

  const m = run.machine || {
    currentStation: 'INTAKE',
    gates: [],
    isRunning: run.status === 'RUNNING',
    canAdvance: false,
    nextActionLabel: 'Reload server (orchestrator required)'
  };
  const viewing = activeStationId();
  const isInspectingPast = viewing !== m.currentStation;
  const isBlockedRun = Boolean(m.isBlocked || ['BLOCKED', 'FAILED'].includes(run.status));
  const gatesHtml = (m.gates || [])
    .map(g => `<span class="gate-pill ${g.passed ? 'ok' : ''}">${g.passed ? '✓' : '○'} ${escapeHtml(g.label)} · ${escapeHtml(g.detail)}</span>`)
    .join('');

  footer.innerHTML = `
    <div class="footer-gates">${gatesHtml}</div>
    <div class="footer-actions">
      ${isBlockedRun && !m.isRunning
        ? `${m.currentStation === 'BUILD' ? '<button id="restartSpecifyFooterBtn" type="button" class="btn btn-subtle">↻ Restart from 03 Specify</button>' : ''}
           <button id="restartBlockedFooterBtn" type="button" class="btn btn-coral">↻ Restart blocked run from ${escapeHtml(m.currentStation)}</button>`
        : !m.isRunning && m.currentStation !== 'INTAKE' && m.currentStation !== 'DISCOVERY'
        ? `<button id="restartStageBtn" type="button" class="btn btn-subtle">Restart ${escapeHtml(m.currentStation)}</button>`
        : ''}
      ${isInspectingPast
        ? `<button id="footerReturnBtn" type="button" class="btn btn-dark">Return to Active Station (${escapeHtml(m.currentStation)}) →</button>`
        : m.isRunning
          ? `<button type="button" class="btn btn-primary" disabled><span class="spinner-inline"></span> Running ${escapeHtml(m.currentStation)}…</button>`
          : m.currentStation !== 'EXPORT'
            ? `<button id="advanceBtn" type="button" class="btn btn-coral" ${m.canAdvance && !state.busyAction ? '' : 'disabled'}>${escapeHtml(m.nextActionLabel)}</button>`
            : `<button id="footerNewRunBtn" type="button" class="btn btn-primary">+ New Run</button>`}
    </div>
  `;

  $('#advanceBtn')?.addEventListener('click', handleAdvance);
  $('#footerReturnBtn')?.addEventListener('click', () => { state.viewingStation = m.currentStation; renderAll(); });
  $('#footerNewRunBtn')?.addEventListener('click', startNewRunForm);
  $('#restartStageBtn')?.addEventListener('click', () => handleRecover('RESTART_FROM_STAGE', { station: m.currentStation }));
  $('#restartSpecifyFooterBtn')?.addEventListener('click', () => handleRecover('RESTART_FROM_SPECIFY'));
  $('#restartBlockedFooterBtn')?.addEventListener('click', () => handleRecover('RESTART_FROM_STAGE', { station: m.currentStation }));
}

function formatTime(iso) {
  if (!iso) return '--:--:--';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '--:--:--' : d.toLocaleTimeString([], { hour12: false });
}

function latestEventText(run) {
  const ev = (run?.events || []).at(-1);
  if (!ev) return '';
  return `${formatTime(ev.at)} · ${ev.message}`;
}

function renderTelemetryDrawer() {
  const run = state.creatingNew ? null : state.run;
  $('#drawerRunId').textContent = run ? run.id : 'No run selected';
  const metaEl = $('#drawerRunMeta');
  if (metaEl) {
    metaEl.textContent = run
      ? `${run.repository?.source || 'local fixture'} · ${run.llm?.provider || 'local-contract'} (${run.llm?.model || 'default'})`
      : 'Start or select a run';
  }

  const agents = run?.agents || [];
  $('#drawerAgentList').innerHTML = agents.length
    ? agents.map(a => `<div class="drawer-agent-row"><span>${escapeHtml(a.name || a.agentId)}</span><span>${escapeHtml(a.status)} · ${a.durationMs || 0}ms</span></div>`).join('')
    : '<div style="color:var(--muted);font-size:12px;">No agent executions recorded yet.</div>';

  const events = [...(run?.events || [])].reverse().slice(0, 80);
  $('#drawerEventList').innerHTML = events.length
    ? events.map(ev => `<li class="${ev.type === 'ALERT' || ev.status === 'FAILED' ? 'ev-alert' : ''}"><time class="ev-time">${escapeHtml(formatTime(ev.at))}</time> <strong>[${escapeHtml(ev.stage || 'SYS')}]</strong> ${escapeHtml(ev.message)}</li>`).join('')
    : '<li>Waiting for orchestrator events…</li>';
}

const diagnosingAlertIds = new Set();
const attemptedDiagnoseIds = new Set();

async function requestBlockerDiagnosis(runId, alertId, force = false) {
  const key = `${runId}:${alertId}`;
  if (!force && (diagnosingAlertIds.has(key) || attemptedDiagnoseIds.has(key))) return;
  if (force) soundEngine.start();
  diagnosingAlertIds.add(key);
  attemptedDiagnoseIds.add(key);
  renderAlertModal();
  try {
    const updated = await api(`/api/v1/factory-runs/${encodeURIComponent(runId)}/diagnose`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ force })
    });
    diagnosingAlertIds.delete(key);
    if (force) soundEngine.stepSuccess();
    applyRunUpdate(updated);
  } catch {
    diagnosingAlertIds.delete(key);
    renderAlertModal();
  }
}

function renderAlertModal() {
  const root = $('#alertModalRoot');
  const run = state.creatingNew ? null : state.run;
  const blocker = run?.machine?.activeBlocker;

  if (!blocker || blocker.dismissed) {
    root.innerHTML = '';
    return;
  }

  const diagKey = `${run.id}:${blocker.id}`;
  const recoveryLlm = state.recoveryLlm?.runId === run.id
    ? state.recoveryLlm
    : { runId: run.id, ...(run.llm || {}) };
  state.recoveryLlm = recoveryLlm;
  const isDiagnosing = diagnosingAlertIds.has(diagKey);
  const diag = blocker.diagnosis || null;
  if (!diag && !isDiagnosing && !attemptedDiagnoseIds.has(diagKey)) {
    requestBlockerDiagnosis(run.id, blocker.id, false);
  }

  const stationLabels = { INTAKE: '01 Intake', DISCOVERY: '02 Discovery', SPECIFY: '03 Specify', BUILD: '04 Build', VALIDATE: '05 Validate', PACKAGE: '06 Package', EXPORT: '07 Export' };
  const actionLabels = {
    TRIGGER_REPAIR: { label: 'Repair failed tasks', cls: 'btn-coral' },
    TRIGGER_TASK_REPAIR: { label: 'Repair failed task', cls: 'btn-coral' },
    RETRY_STAGE: { label: `Retry ${stationLabels[blocker.station] || blocker.station}`, cls: 'btn-primary' },
    RESTART_FROM_SPECIFY: { label: 'Restart 03 Specify', cls: 'btn-subtle' },
    RESTART_FROM_BUILD: { label: 'Restart 04 Build', cls: 'btn-subtle' },
    QUARANTINE_AND_CONTINUE: { label: 'Package passing tasks', cls: 'btn-mint' },
    DISMISS_ALERT: { label: 'Dismiss & Inspect Station', cls: 'btn-subtle' }
  };
  const blockerActions = [...new Set(blocker.allowedActions || [])];
  // A task-specific blocker must never offer the first unrelated pending task.
  // Older BUILD blockers may lack blocker.taskId, so recover it from the
  // diagnostic/title text (for example: "TEST_PREFLIGHT_FAILED for TASK-003").
  const blockerTaskId = blocker.taskId
    || `${blocker.title || ''} ${blocker.cause || ''} ${blocker.logs || ''}`.match(/TASK-\d+/i)?.[0];
  const normalizedBlockerTaskId = String(blockerTaskId || '').toUpperCase();
  const blockerTask = (run.tasks || []).find(task => [task.id, task.displayId]
    .filter(Boolean)
    .some(id => String(id).toUpperCase() === normalizedBlockerTaskId));
  const repairTasks = (run.tasks || []).filter(task => task.status === 'REPAIR_PENDING'
    && (!normalizedBlockerTaskId || task === blockerTask));

  const sevClass = `severity-${String(blocker.severity || 'BLOCKED').toLowerCase()}`;
  const advisorHtml = !isDiagnosing && diag
    ? `
      <div class="advisor-block">
        <small>WHAT HAPPENED</small>
        <p>${escapeHtml(diag.summary)}</p>
      </div>
      <div class="advisor-block">
        <small>ROOT CAUSE REASONING</small>
        <p>${escapeHtml(diag.rootCause)}</p>
      </div>
      <div class="advisor-block">
        <small>STEP-BY-STEP FIX PLAN</small>
        <ol class="advisor-steps">
          ${(diag.steps || []).map((step, i) => `<li><span class="advisor-step-num">${i + 1}</span><span>${escapeHtml(step.replace(/^Step\s*\d+[:.\s-]*/i, ''))}</span></li>`).join('')}
        </ol>
      </div>
      <div class="advisor-block" style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:6px;border-top:1px solid var(--border);">
        <span class="pill pass">Recommended: ${escapeHtml(actionLabels[diag.recommendedAction]?.label || diag.recommendedAction)}</span>
        <span style="font:500 10px var(--mono);color:var(--muted);">${escapeHtml(diag.provider || 'advisor')}</span>
      </div>
    `
    : `<div class="advisor-block" style="padding:26px 0;text-align:center;display:grid;gap:10px;justify-items:center;">
        <span class="pill pill-live"><span class="spinner-inline"></span> Reasoning on root cause &amp; fix steps…</span>
        <span style="font:500 11px var(--mono);color:var(--muted);">Querying ${escapeHtml(run.llm?.provider || 'advisor')} (${escapeHtml(run.llm?.model || 'default')})</span>
      </div>`;

  root.innerHTML = `
    <div class="alert-modal" role="alertdialog" aria-modal="true" aria-labelledby="alertModalTitle">
      <div class="alert-backdrop" data-recover="DISMISS_ALERT"></div>
      <section class="alert-card ${sevClass}">
        <div class="alert-top">
          <span class="alert-badge">⚠ ORCHESTRATOR ${escapeHtml(blocker.severity || 'BLOCKED')} · ${escapeHtml(blocker.station)}</span>
          <div style="display:flex;align-items:center;gap:10px;">
            ${renderModalRunId(run)}
            <code style="font-size:11px;color:var(--muted);">${escapeHtml(blocker.policyRule || 'failure-default-v1')}</code>
            <button type="button" class="icon-btn" data-recover="DISMISS_ALERT" title="Close popup" aria-label="Close popup">×</button>
          </div>
        </div>
        <div class="recovery-engine" aria-label="Recovery model selection">
          <span class="recovery-engine-label">RECOVERY ENGINE</span>
          <select id="recoveryProvider" title="Provider">
            <option value="local-contract" ${recoveryLlm.provider === 'local-contract' ? 'selected' : ''}>Local Contract</option>
            <option value="ollama" ${recoveryLlm.provider === 'ollama' ? 'selected' : ''}>Ollama</option>
            <option value="gemini" ${recoveryLlm.provider === 'gemini' ? 'selected' : ''}>Gemini</option>
          </select>
          ${recoveryLlm.provider === 'gemini' ? `<select id="recoveryModel" title="Model">
            ${[...new Set(['gemini-4-neon', 'gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-3-flash-preview', ...(recoveryLlm.model ? [recoveryLlm.model] : [])])].map(m => `<option value="${escapeHtml(m)}" ${recoveryLlm.model === m ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('')}
          </select>` : `<input id="recoveryModel" value="${escapeHtml(recoveryLlm.model || '')}" placeholder="model name" title="Model">`}
          ${recoveryLlm.provider === 'gemini' ? `<input id="recoveryApiKey" type="password" value="${escapeHtml(state.sessionApiKey || '')}" placeholder="Gemini API key" title="Gemini API key">` : ''}
          <span class="recovery-engine-help">Used for retry, repair, and restart</span>
        </div>
        <div class="alert-split">
          <div class="alert-left">
            <h2 id="alertModalTitle">${escapeHtml(blocker.title)}</h2>
            <p class="alert-cause">${escapeHtml(blocker.cause)}</p>
            <div class="alert-meta">
              <span class="pill">Code: ${escapeHtml(blocker.code)}</span>
              ${blocker.taskId ? `<span class="pill">Task: ${escapeHtml(blocker.taskId)}</span>` : ''}
              ${blocker.exitCode !== null && blocker.exitCode !== undefined ? `<span class="pill fail">Exit code: ${escapeHtml(blocker.exitCode)}</span>` : ''}
            </div>
            ${blocker.command || blocker.logs ? `
              <span class="card-kicker">DIAGNOSTIC LOGS</span>
              ${renderCodeEditor([blocker.command ? `$ ${blocker.command}` : '', blocker.logs].filter(Boolean).join('\n\n'), { lang: 'js', label: 'diagnostic log' })}
            ` : ''}
            ${blocker.handoff ? `
              <div class="operator-handoff" style="margin-top:16px;padding:14px;border:1px solid var(--border);border-radius:12px;background:var(--surface-muted,#f5f7f4);">
                <span class="card-kicker">OPERATOR HANDOFF</span>
                <p style="margin:8px 0 10px;color:var(--muted);">${escapeHtml(blocker.handoff.instruction || 'Provide complete implementation and test bundles for this run.')}</p>
                <code style="display:block;white-space:pre-wrap;overflow-wrap:anywhere;font:500 11px var(--mono);color:var(--ink);">${escapeHtml(`${blocker.handoff.method || 'POST'} ${blocker.handoff.endpoint || ''}\n${blocker.handoff.body || ''}`)}</code>
              </div>
            ` : ''}
          </div>
          <aside class="alert-advisor${isDiagnosing ? ' is-analyzing' : ''}">
            <div class="alert-advisor-head">
              <div>
                <small style="display:block;font:600 10px var(--mono);color:var(--coral);letter-spacing:0.08em;">AI DIAGNOSTIC ADVISOR</small>
                <h3>Root Cause &amp; Next-Step Fix</h3>
              </div>
              <button type="button" class="btn btn-subtle btn-sm" id="rediagnoseBtn" ${isDiagnosing ? 'disabled' : ''}>${isDiagnosing ? '<span class="spinner-inline"></span> Analyzing…' : 'Re-analyze'}</button>
            </div>
            ${advisorHtml}
          </aside>
        </div>
        <div class="alert-actions">
          ${blockerActions.filter(act => act !== 'DISMISS_ALERT').map(act => {
            if (act === 'TRIGGER_TASK_REPAIR' && !blockerTaskId) return '';
            const meta = actionLabels[act] || { label: act, cls: 'btn-subtle' };
            const taskRepairId = act === 'TRIGGER_TASK_REPAIR' ? blockerTaskId : '';
            const taskRepairLabel = act === 'TRIGGER_TASK_REPAIR' && (blockerTask || blockerTaskId)
              ? `Repair ${blockerTask?.displayId || blockerTask?.id || blockerTaskId}`
              : meta.label;
            return `<button type="button" class="btn ${meta.cls}" data-recover="${escapeHtml(act)}"${taskRepairId ? ` data-task-id="${escapeHtml(taskRepairId)}"` : ''}>${escapeHtml(taskRepairLabel)}</button>`;
          }).join('')}
          <button type="button" class="btn btn-coral" id="restartBlockedRunBtn">↻ Restart run</button>
          <button type="button" class="btn btn-subtle" data-recover="DISMISS_ALERT" style="margin-left:auto;">Cancel</button>
        </div>
      </section>
    </div>
  `;

  root.querySelectorAll('[data-recover]').forEach(btn => {
    btn.onclick = () => handleRecover(btn.dataset.recover, btn.dataset.taskId ? { taskId: btn.dataset.taskId } : {});
  });
  root.querySelector('#recoveryProvider')?.addEventListener('change', event => {
    const provider = event.target.value;
    const defaults = { 'local-contract': 'local-deterministic', ollama: state.providerStatus?.ollama?.model || 'qwen2.5-coder:7b', gemini: state.providerStatus?.gemini?.model || 'gemini-3.5-flash-lite' };
    state.recoveryLlm = { ...state.recoveryLlm, provider, model: defaults[provider] || state.recoveryLlm.model };
    renderAlertModal();
  });
  const onRecoveryModel = event => {
    state.recoveryLlm = { ...state.recoveryLlm, model: event.target.value };
  };
  root.querySelector('#recoveryModel')?.addEventListener('input', onRecoveryModel);
  root.querySelector('#recoveryModel')?.addEventListener('change', onRecoveryModel);
  root.querySelector('#recoveryApiKey')?.addEventListener('input', event => {
    state.sessionApiKey = event.target.value;
    state.recoveryLlm = { ...state.recoveryLlm, apiKey: event.target.value };
  });
  root.querySelector('#restartBlockedRunBtn')?.addEventListener('click', () => {
    handleRecover('RESTART_FROM_STAGE', { station: blocker.station || 'BUILD' });
  });
  root.querySelector('#rediagnoseBtn')?.addEventListener('click', () => {
    requestBlockerDiagnosis(run.id, blocker.id, true);
  });
}

function renderProgressModal() {
  const root = $('#progressModalRoot');
  const minBar = $('#minimizedProgressBar');
  const minText = $('#minimizedProgressText');
  const drawerBtn = $('#drawerProgressBtn');
  if (!root) return;

  const run = state.bootstrappingRun || state.run;
  const isIntakeBootstrapping = Boolean(state.bootstrappingIntake);
  const station = run?.machine?.currentStation;
  const isRunActive = isIntakeBootstrapping || run?.status === 'RUNNING';

  if (!isRunActive) {
    state.forceShowProgressModal = false;
    root.innerHTML = '';
    if (minBar) minBar.hidden = true;
    if (drawerBtn) drawerBtn.hidden = true;
    return;
  }

  const events = (run?.events || []).slice(-18);
  const hasPinnedCommit = Boolean(run?.repository?.sourceCommit);
  const hasDepEvent = events.some(e => e.stage === 'DEPS_INSTALL');
  const hasCompileEvent = events.some(e => e.stage === 'COMPILE_BUILD');
  const hasBaselineDone = Boolean(run?.repository?.baseline?.status && run.repository.baseline.status !== 'RUNNING');

  let title = 'Cloning Repository, Installing Dependencies & Compiling Baseline';
  let subtitle = 'ORCHESTRATOR ENVIRONMENT & BUILD PIPELINE';
  let percent = 20;
  if (hasPinnedCommit) percent = 40;
  if (hasDepEvent) percent = 65;
  if (hasCompileEvent) percent = 82;
  if (hasBaselineDone) percent = 95;

  let steps = [
    { label: '1. Workspace Clone & Static Profile', status: hasPinnedCommit ? 'done' : 'running' },
    { label: '2. Install Repository Dependencies', status: hasCompileEvent || hasBaselineDone ? 'done' : (hasPinnedCommit || hasDepEvent ? 'running' : 'pending') },
    { label: '3. Compile & Build Source Code', status: hasBaselineDone ? 'done' : (hasCompileEvent ? 'running' : 'pending') },
    { label: '4. Execute Baseline & Discovery', status: hasBaselineDone ? 'running' : 'pending' }
  ];

  if (!isIntakeBootstrapping && station === 'DISCOVERY') {
    title = `Analyzing Repository Profile & Generating Task Proposals (${run?.repository?.source || ''})`;
    percent = 88;
    steps = [
      { label: '1. Workspace Clone & Static Profile', status: 'done' },
      { label: '2. Install Repository Dependencies', status: 'done' },
      { label: '3. Compile & Baseline Test Suite', status: 'done' },
      { label: '4. Repository Analyst & Task Planner', status: 'running' }
    ];
  } else if (!isIntakeBootstrapping && station === 'SPECIFY') {
    title = `Freezing Executable Task Specifications (${run?.stage || 'SPECIFY'})`;
    percent = 50;
    steps = [
      { label: '1. Static Profile & Dependency Graph', status: 'done' },
      { label: '2. Specification Writer Agent', status: 'running' },
      { label: '3. Target Module & Test Contract Freeze', status: 'running' },
      { label: '4. Ready for Solution Coder & Test Designer', status: 'pending' }
    ];
  } else if (!isIntakeBootstrapping && station === 'BUILD') {
    title = `Building Feature Code, Compiling & Generating Tests (${run?.stage || 'BUILD'})`;
    percent = hasCompileEvent ? 90 : (run?.stage === 'TESTING' ? 68 : 38);
    steps = [
      { label: '1. Static Profile & Dependency Graph', status: 'done' },
      { label: '2. Solution Coder & AST Gate', status: run?.stage === 'CODING' ? 'running' : 'done' },
      { label: '3. Test Designer & Dependency Check', status: run?.stage === 'TESTING' && !hasCompileEvent ? 'running' : (hasCompileEvent ? 'done' : 'pending') },
      { label: '4. Compile & Build Verification', status: hasCompileEvent ? 'done' : 'pending' }
    ];
  } else if (!isIntakeBootstrapping && station === 'VALIDATE') {
    const tasks = run?.tasks || [];
    const totalGates = Math.max(1, tasks.length * 6);
    const doneGates = tasks.reduce((sum, t) => sum + ((t.validation?.checks || []).length), 0);
    percent = Math.min(96, Math.max(20, Math.round((doneGates / totalGates) * 100)));
    title = `Installing Test Environment & Running 6-Gate Verification (${doneGates}/${totalGates} gates)`;
    steps = [
      { label: '1. Install Dependencies & Test Runner', status: hasDepEvent || doneGates > 0 ? 'done' : 'running' },
      { label: '2. Compile & Verify Build Artifacts', status: 'done' },
      { label: '3. Execute 5 Task Gates (Isolated)', status: doneGates < tasks.length * 5 ? 'running' : 'done' },
      { label: '4. Isolated Docker Harbor Oracle', status: doneGates >= tasks.length * 5 ? 'running' : 'pending' }
    ];
  }

  const activeStep = steps.find(s => s.status === 'running') || steps[steps.length - 1];
  if (drawerBtn) drawerBtn.hidden = false;

  // Auto-open ONLY during Initial Intake Bootstrap (Clone + Dependency Install + Compile + Baseline),
  // OR when the operator explicitly clicks "Show Pipeline Progress" / "Pipeline Checklist".
  // Never auto-cover Station 04 BUILD (while Solution Coder is writing code) or Station 05 VALIDATE!
  const shouldShowModal = (isIntakeBootstrapping && !state.minimizedIntakeModal) || Boolean(state.forceShowProgressModal);

  if (!shouldShowModal) {
    root.innerHTML = '';
    if (minBar) {
      minBar.hidden = false;
      if (minText) minText.textContent = `⟳ ${title} · ${activeStep?.label || ''} (${percent}%)`;
    }
    return;
  }

  if (minBar) minBar.hidden = true;

  const recentLogs = events.length
    ? events.slice(-10).map(e => `[${e.stage || 'ORCH'}] ${e.message}`)
    : [`[INTAKE] Initializing workspace for ${state.intakeForm?.repositoryUrl || state.intakeForm?.localPath || 'repository'}...`];

  const repoName = run?.repository?.source || state.intakeForm?.repositoryUrl || state.intakeForm?.localPath || 'repository';

  root.innerHTML = `
    <div class="alert-modal" role="dialog" aria-modal="true" aria-labelledby="progressModalTitle">
      <div class="alert-backdrop" data-minimize-progress="1"></div>
      <section class="alert-card" style="border-color:var(--coral);">
        <div class="alert-top">
          <span class="alert-badge" style="background:rgba(217,119,87,0.14);color:var(--coral);border-color:rgba(217,119,87,0.35);">⟳ ${escapeHtml(subtitle)} · ${escapeHtml(station || 'INTAKE')}</span>
          <div style="display:flex;align-items:center;gap:10px;">
            ${renderModalRunId(run)}
            <span class="pill pass">${percent}% Complete</span>
            <button type="button" class="icon-btn" data-minimize-progress="1" title="Minimize to Telemetry" aria-label="Minimize to Telemetry">×</button>
          </div>
        </div>
        <div class="progress-bar-track" style="margin:0 0 18px;border-radius:999px;">
          <div class="progress-bar-fill" style="width:${percent}%;"></div>
        </div>
        <div class="alert-split">
          <div class="alert-left">
            <h2 id="progressModalTitle">${escapeHtml(title)}</h2>
            <p class="alert-cause">${escapeHtml(activeStep?.label || 'Executing orchestrator pipeline step…')}</p>
            <div class="alert-meta">
              <span class="pill">Repository: ${escapeHtml(repoName)}</span>
              ${run?.repository?.language ? `<span class="pill">Ecosystem: ${escapeHtml(run.repository.language)}</span>` : ''}
              ${run?.llm?.provider ? `<span class="pill">Model: ${escapeHtml(run.llm.model || run.llm.provider)}</span>` : ''}
            </div>
            <span class="card-kicker">LIVE ORCHESTRATOR &amp; BUILD LOGS</span>
            ${renderCodeEditor(recentLogs.join('\n'), { lang: 'js', label: 'orchestrator-pipeline.log' })}
          </div>
          <aside class="alert-advisor">
            <div class="alert-advisor-head">
              <div>
                <small style="display:block;font:600 10px var(--mono);color:var(--coral);letter-spacing:0.08em;">DEPENDENCY &amp; COMPILE PIPELINE</small>
                <h3>4-Stage Execution Checklist</h3>
              </div>
              <span class="pill pill-live"><span class="spinner-inline"></span> Live</span>
            </div>
            <div class="advisor-body">
              <ol class="advisor-steps">
                ${steps.map((s, idx) => `
                  <li style="${s.status === 'done' ? 'border-color:#00a651;background:rgba(0,166,81,0.08);' : s.status === 'running' ? 'border-color:var(--coral);background:rgba(217,119,87,0.1);' : 'opacity:0.65;'}">
                    <span class="step-idx" style="${s.status === 'done' ? 'background:#00a651;color:#fff;' : s.status === 'running' ? 'background:var(--coral);color:#fff;' : ''}">${s.status === 'done' ? '✓' : idx + 1}</span>
                    <span>${escapeHtml(s.label.replace(/^\d+\.\s*/, ''))} <strong style="margin-left:6px;font:700 10px var(--mono);color:${s.status === 'done' ? '#00a651' : s.status === 'running' ? 'var(--coral)' : 'var(--muted)'};">${s.status.toUpperCase()}</strong></span>
                  </li>
                `).join('')}
              </ol>
              <div class="advisor-rec">
                <span>Compile Policy:</span>
                <strong>Dependencies &amp; Build Verified Before Tests</strong>
              </div>
            </div>
          </aside>
        </div>
        <div class="alert-actions">
          <button type="button" class="btn btn-subtle" data-minimize-progress="1" style="margin-left:auto;">Minimize to Telemetry</button>
        </div>
      </section>
    </div>
  `;

  root.querySelectorAll('[data-minimize-progress]').forEach(btn => {
    btn.onclick = () => {
      state.minimizedIntakeModal = true;
      state.forceShowProgressModal = false;
      renderProgressModal();
    };
  });
}

function openWelcomeModal() {
  soundEngine.click();
  state.showWelcomeModal = true;
  renderWelcomeModal();
}

function closeWelcomeModal() {
  state.showWelcomeModal = false;
  try { localStorage.setItem('forge_welcome_seen', '1'); } catch { /* ignore */ }
  renderWelcomeModal();
}

function renderWelcomeModal() {
  const root = $('#welcomeModalRoot');
  if (!root) return;
  if (!state.showWelcomeModal) {
    root.innerHTML = '';
    return;
  }

  const geminiWired = Boolean(state.providerStatus?.gemini?.configured || state.providerStatus?.gemini?.hasKey);
  const ollamaReady = Boolean(state.providerStatus?.ollama?.available);

  const cmdFactory = `npm run factory -- \\\n  --repo https://github.com/pallets/click.git \\\n  --commit 08b803cf32ceb2ae6a772c62d5da42757a897d44 \\\n  --count 5`;
  const cmdHarbor = `bash scripts/verify-harbor-package.sh \\\n  samples/track1-pallets-click`;
  const cmdStart = `npm start  # opens http://localhost:4173`;

  const liveOrigin = (window.location.origin && !window.location.origin.includes('localhost') && !window.location.origin.includes('127.0.0.1'))
    ? window.location.origin
    : 'https://cofy-forge-code-factory-105433168584.us-central1.run.app';
  const cmdGcpRun = `curl -s -X POST \\\n  ${liveOrigin}/api/v1/factory-runs \\\n  -H "Content-Type: application/json" \\\n  -d '{\n    "track": "track1",\n    "repository_url": "https://github.com/pallets/click.git",\n    "ref": "08b803cf32ceb2ae6a772c62d5da42757a897d44",\n    "targetAccepted": 5,\n    "executionMode": "auto_pilot",\n    "llm": { "provider": "gemini", "model": "gemini-3.5-flash-lite" }\n  }'`;
  const cmdGcpStream = `curl -N \\\n  ${liveOrigin}/api/v1/factory-runs/<RUN_ID>/events`;
  const cmdGcpDownload = `curl -L "${liveOrigin}/api/v1/factory-runs/<RUN_ID>/download-package" \\\n  -o forge-<RUN_ID>.tar.gz && tar -xzf forge-<RUN_ID>.tar.gz`;
  const cmdGcpHarbor = `# Baseline check (expected reward: 0.0)\nharbor run -p <RUN_ID>/tasks/TASK-001 -a nop -k 1 -y\n\n# Reference check (expected reward: 1.0)\nharbor run -p <RUN_ID>/tasks/TASK-001 -a oracle -k 1 -y\n\n# Or batch-grade all tasks in the extracted package:\nbash scripts/verify-harbor-package.sh <RUN_ID>`;

  const activeTermTab = state.welcomeTerminalTab || 'gcp';

  root.innerHTML = `
    <div class="alert-modal welcome-modal" role="dialog" aria-modal="true" aria-labelledby="welcomeModalTitle">
      <div class="alert-backdrop" data-close-welcome="1"></div>
      <div class="welcome-card">
        <div class="welcome-head">
          <div class="welcome-brand">
            <span class="welcome-brand-mark" aria-hidden="true">✦</span>
            <div>
              <h2 id="welcomeModalTitle">Welcome to FORGE · Coding Task Factory</h2>
              <small>7-STATION STATE MACHINE · HARBOR 0.25.X · DETERMINISTIC VALIDATION</small>
            </div>
          </div>
          <button type="button" class="icon-btn" data-close-welcome="1" title="Close Welcome Guide" aria-label="Close Welcome Guide">×</button>
        </div>

        <div class="welcome-body">
        <div class="welcome-api-callout">
          <span class="welcome-api-icon" aria-hidden="true">🔑</span>
          <div>
            <strong>Model API Keys Already Wired in Environment (<code>.env</code>)</strong>
            ${geminiWired ? `<span class="welcome-api-badge">● GEMINI KEY DETECTED</span>` : ''}
            ${ollamaReady ? `<span class="welcome-api-badge">● OLLAMA CONNECTED</span>` : ''}
            <div style="margin-top:4px;">
              Gemini API credentials are pre-wired into this server environment (<code>GEMINI_LLM_KEY</code>).
              <strong>In case the API balance or quota is exhausted</strong>, kindly paste any valid Gemini API key in the
              <strong>Station 01 Intake</strong> panel (or switch the provider to local <strong>Ollama</strong>) and move forward seamlessly.
            </div>
          </div>
        </div>

        <div class="welcome-heal-note">
          <span>♻️</span>
          <div>
            <strong>Self-Healing Feedback Loop:</strong> FORGE is an autonomous self-healing system — if any task fails in
            <strong>Stage 05 (Validate)</strong>, the orchestrator diagnoses the root cause and automatically routes it back to
            <strong>Stage 04 (Build)</strong> for targeted repair within its retry budget.
          </div>
        </div>

        <div class="welcome-grid">
          <section class="welcome-panel">
            <span class="welcome-panel-kicker">OPTION A · INTERACTIVE GUI</span>
            <h3>Run Manually via Web Studio</h3>
            <ol class="welcome-steps">
              <li><span class="welcome-step-num">1</span><span>Click <strong>+ New Run</strong> (Station 01 Intake) and pick a Track 1 starter repo (<code>pallets/click</code>, <code>zod</code>, <code>jsoncpp</code>) at a pinned 40-char commit SHA.</span></li>
              <li><span class="welcome-step-num">2</span><span>Keep the pre-wired <strong>Gemini</strong> key, enter a fresh API key if quota is exceeded, or select local <strong>Ollama</strong>.</span></li>
              <li><span class="welcome-step-num">3</span><span>Choose <strong>Auto-Pilot</strong> (end-to-end) or <strong>Step-by-Step</strong> mode and click <strong>Start Factory Run</strong>.</span></li>
              <li><span class="welcome-step-num">4</span><span>Approve task proposals (<strong>02 Discovery</strong> → <strong>03 Specify</strong>) and watch isolated build &amp; 6-gate validation (<strong>04 Build</strong> → <strong>05 Validate</strong>).</span></li>
              <li><span class="welcome-step-num">5</span><span>Inspect mutation &amp; Docker Oracle evidence, then click <strong>Download Package (.tar.gz) ↓</strong> (cloud/GCP) or <strong>Open Package Folder</strong> (local) in <strong>06 Package</strong> / <strong>07 Export</strong> to inspect every Harbor task.</span></li>
            </ol>
          </section>

          <section class="welcome-panel">
            <div class="welcome-panel-head">
              <div>
                <span class="welcome-panel-kicker">OPTION B · TERMINAL / CLI</span>
                <h3>Run from Command Terminal</h3>
              </div>
              <div class="welcome-tabs" role="tablist" aria-label="Terminal execution mode">
                <button type="button" role="tab" aria-selected="${activeTermTab === 'gcp'}" class="welcome-tab${activeTermTab === 'gcp' ? ' active' : ''}" data-welcome-tab="gcp">GCP Terminal Run</button>
                <button type="button" role="tab" aria-selected="${activeTermTab === 'local'}" class="welcome-tab${activeTermTab === 'local' ? ' active' : ''}" data-welcome-tab="local">Local CLI</button>
              </div>
            </div>

            ${activeTermTab === 'gcp' ? `
              <div class="welcome-cmd-card">
                <div class="welcome-cmd-head">
                  <span>1 · Start Live Auto-Pilot Run on GCP (No SSH)</span>
                  <button type="button" class="welcome-cmd-copy" data-welcome-copy="${escapeHtml(cmdGcpRun)}">Copy</button>
                </div>
                <pre class="welcome-cmd-pre">${escapeHtml(cmdGcpRun)}</pre>
              </div>

              <div class="welcome-cmd-card">
                <div class="welcome-cmd-head">
                  <span>2 · Stream Live Stage Progress (SSE)</span>
                  <button type="button" class="welcome-cmd-copy" data-welcome-copy="${escapeHtml(cmdGcpStream)}">Copy</button>
                </div>
                <pre class="welcome-cmd-pre">${escapeHtml(cmdGcpStream)}</pre>
              </div>

              <div class="welcome-cmd-card">
                <div class="welcome-cmd-head">
                  <span>3 · Download Generated Package (.tar.gz) from GCP</span>
                  <button type="button" class="welcome-cmd-copy" data-welcome-copy="${escapeHtml(cmdGcpDownload)}">Copy</button>
                </div>
                <pre class="welcome-cmd-pre">${escapeHtml(cmdGcpDownload)}</pre>
              </div>

              <div class="welcome-cmd-card">
                <div class="welcome-cmd-head">
                  <span>4 · Official Harbor 0.25.x Grading (nop=0.0 &amp; oracle=1.0)</span>
                  <button type="button" class="welcome-cmd-copy" data-welcome-copy="${escapeHtml(cmdGcpHarbor)}">Copy</button>
                </div>
                <pre class="welcome-cmd-pre">${escapeHtml(cmdGcpHarbor)}</pre>
              </div>

              <div class="welcome-gcp-note">
                Live GCP Studio: <a href="${escapeHtml(liveOrigin)}" target="_blank" rel="noopener">${escapeHtml(liveOrigin)}</a> · In GUI, click <strong>Download Package (.tar.gz) ↓</strong> on Stage 06/07.
              </div>
            ` : `
              <div class="welcome-cmd-card">
                <div class="welcome-cmd-head">
                  <span>1 · 1-Command Headless Factory Run (5 Tasks)</span>
                  <button type="button" class="welcome-cmd-copy" data-welcome-copy="${escapeHtml(cmdFactory)}">Copy</button>
                </div>
                <pre class="welcome-cmd-pre">${escapeHtml(cmdFactory)}</pre>
              </div>

              <div class="welcome-cmd-card">
                <div class="welcome-cmd-head">
                  <span>2 · Official Harbor 0.25.x Grading Verification</span>
                  <button type="button" class="welcome-cmd-copy" data-welcome-copy="${escapeHtml(cmdHarbor)}">Copy</button>
                </div>
                <pre class="welcome-cmd-pre">${escapeHtml(cmdHarbor)}</pre>
              </div>

              <div class="welcome-cmd-card">
                <div class="welcome-cmd-head">
                  <span>3 · Start Interactive Web Studio Server</span>
                  <button type="button" class="welcome-cmd-copy" data-welcome-copy="${escapeHtml(cmdStart)}">Copy</button>
                </div>
                <pre class="welcome-cmd-pre">${escapeHtml(cmdStart)}</pre>
              </div>
            `}
          </section>
        </div>
        </div>

        <div class="welcome-foot">
          <span>You can open this guide again anytime via the <strong>? Help</strong> button in the top bar.</span>
          <button type="button" class="btn btn-coral" data-close-welcome="1">Continue to FORGE →</button>
        </div>
      </div>
    </div>
  `;

  root.querySelectorAll('[data-close-welcome]').forEach(el => {
    el.addEventListener('click', closeWelcomeModal);
  });
  root.querySelectorAll('[data-welcome-tab]').forEach(tabBtn => {
    tabBtn.addEventListener('click', () => {
      state.welcomeTerminalTab = tabBtn.getAttribute('data-welcome-tab') || 'gcp';
      renderWelcomeModal();
    });
  });
  root.querySelectorAll('[data-welcome-copy]').forEach(btn => {
    btn.addEventListener('click', () => {
      const text = btn.getAttribute('data-welcome-copy') || '';
      navigator.clipboard?.writeText(text);
      const prev = btn.textContent;
      btn.textContent = 'Copied ✓';
      setTimeout(() => { btn.textContent = prev; }, 1400);
    });
  });
}

function showDownloadToast(title, detail) {
  const stack = $('#toastStack');
  if (!stack) return { handoff() {}, complete() {}, fail() {} };
  const el = document.createElement('div');
  el.className = 'forge-toast';
  const render = (iconHtml, t, d, cls = '') => {
    el.className = `forge-toast${cls ? ` ${cls}` : ''}`;
    el.innerHTML = `
      ${iconHtml}
      <div style="flex:1;min-width:0;">
        <strong>${escapeHtml(t)}</strong>
        <small>${escapeHtml(d)}</small>
      </div>
      <button type="button" class="forge-toast-close" aria-label="Dismiss notification">×</button>
    `;
    el.querySelector('.forge-toast-close')?.addEventListener('click', () => el.remove());
  };
  render('<span class="forge-toast-loader" aria-hidden="true"></span>', title, detail);
  stack.appendChild(el);
  let timer = null;
  const dismiss = (delayMs) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      el.classList.add('is-leaving');
      setTimeout(() => el.remove(), 260);
    }, delayMs);
  };
  return {
    handoff(t, d) {
      render('<span class="forge-toast-loader" aria-hidden="true"></span>', t, d);
    },
    complete(doneTitle, doneDetail) {
      render('<span class="forge-toast-icon" aria-hidden="true">✓</span>', doneTitle, doneDetail, 'is-done');
      dismiss(5500);
    },
    fail(errTitle, errDetail) {
      render('<span class="forge-toast-icon" aria-hidden="true">!</span>', errTitle, errDetail, 'is-error');
      dismiss(5000);
    }
  };
}

function renderAll() {
  renderTopbar();
  renderStepper();
  renderStageCanvas();
  renderStageFooter();
  renderTelemetryDrawer();
  renderAlertModal();
  renderProgressModal();
  renderFileViewer();
}

// ============================================================================
// EVENT HANDLERS
// ============================================================================

function bindStageEvents() {
  // Station 01 form bindings
  document.querySelectorAll('[data-preset]').forEach(btn => {
    btn.onclick = () => {
      const preset = REPO_PRESETS.find(p => p.id === btn.dataset.preset);
      if (!preset) return;
      state.intakeForm.preset = preset.id;
      state.intakeForm.localPath = preset.localPath;
      state.intakeForm.repositoryUrl = preset.repositoryUrl;
      state.intakeForm.ref = preset.ref;
      state.intakeForm.track = preset.id === 'fixture' ? 'local' : 'track1';
      if (preset.id !== 'fixture' && state.intakeForm.provider === 'local-contract' && state.providerStatus?.ollama?.available) {
        state.intakeForm.provider = 'ollama';
        state.intakeForm.model = state.providerStatus.ollama.model || 'qwen2.5-coder:7b';
      }
      renderStageCanvas();
    };
  });

  $('#inLocalPath')?.addEventListener('input', e => {
    state.intakeForm.localPath = e.target.value;
    const isCustom = e.target.value.trim() && e.target.value.trim() !== 'fixture-repo';
    if (isCustom && state.intakeForm.provider === 'local-contract' && state.providerStatus?.ollama?.available) {
      state.intakeForm.provider = 'ollama';
      state.intakeForm.model = state.providerStatus.ollama.model || 'qwen2.5-coder:7b';
      const provSel = $('#inProvider');
      const modIn = $('#inModel');
      const endIn = $('#inEndpoint');
      if (provSel) provSel.value = 'ollama';
      if (modIn) modIn.value = state.intakeForm.model;
      if (endIn) endIn.disabled = false;
    }
  });
  $('#inGitUrl')?.addEventListener('input', e => {
    state.intakeForm.repositoryUrl = e.target.value;
    state.intakeForm.track = /github\.com\/(pallets\/click|colinhacks\/zod|open-source-parsers\/jsoncpp)(?:\.git)?\/?$/i.test(e.target.value.trim()) ? 'track1' : 'local';
  });
  $('#inRef')?.addEventListener('input', e => { state.intakeForm.ref = e.target.value; });
  $('#inProvider')?.addEventListener('change', e => {
    const prov = e.target.value;
    state.intakeForm.provider = prov;
    state.intakeForm.model = prov === 'gemini' ? (state.providerStatus?.gemini?.model || 'gemini-3.5-flash-lite') : prov === 'ollama' ? (state.providerStatus?.ollama?.model || 'qwen2.5-coder:7b') : 'local-deterministic';
    renderTopbar();
    renderStageCanvas();
  });
  const onIntakeModel = e => { state.intakeForm.model = e.target.value; };
  $('#inModel')?.addEventListener('input', onIntakeModel);
  $('#inModel')?.addEventListener('change', onIntakeModel);
  $('#inEndpoint')?.addEventListener('input', e => { state.intakeForm.endpoint = e.target.value; });
  $('#inNumCtx')?.addEventListener('input', e => { state.intakeForm.numCtx = Math.max(2048, Math.min(32768, Number.parseInt(e.target.value, 10) || 8192)); e.target.value = state.intakeForm.numCtx; });
  $('#inNumPredict')?.addEventListener('input', e => { state.intakeForm.numPredict = Math.max(256, Math.min(16384, Number.parseInt(e.target.value, 10) || 3072)); e.target.value = state.intakeForm.numPredict; });
  $('#inApiKey')?.addEventListener('input', e => { state.intakeForm.apiKey = e.target.value; });
  $('#inTargetAccepted')?.addEventListener('input', e => {
    const value = Math.max(1, Math.min(100, Number.parseInt(e.target.value, 10) || 5));
    state.intakeForm.targetAccepted = value;
    e.target.value = value;
  });
  document.querySelectorAll('[data-difficulty-mode]').forEach(input => {
    input.addEventListener('change', e => {
      state.intakeForm.difficultyMode = e.target.value;
      renderStageCanvas();
    });
  });

  // Station 02 proposal decisions
  document.querySelectorAll('[data-prop-id]').forEach(btn => {
    btn.onclick = async () => {
      if (!state.run) return;
      btn.disabled = true;
      const updated = await api(`/api/v1/factory-runs/${encodeURIComponent(state.run.id)}/proposals/decision`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decisions: [{ proposalId: btn.dataset.propId, state: btn.dataset.propState }] })
      });
      applyRunUpdate(updated);
    };
  });

  document.querySelectorAll('[data-bulk-decision]').forEach(btn => {
    btn.onclick = async () => {
      if (!state.run) return;
      const decisions = (state.run.proposals || []).map(p => ({ proposalId: p.id, state: btn.dataset.bulkDecision }));
      const updated = await api(`/api/v1/factory-runs/${encodeURIComponent(state.run.id)}/proposals/decision`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decisions })
      });
      applyRunUpdate(updated);
    };
  });

  // Station 03/04 task selection
  document.querySelectorAll('[data-select-task]').forEach(btn => {
    btn.onclick = () => {
      soundEngine.click();
      state.selectedTaskId = btn.dataset.selectTask;
      state.selectedImplFile = null;
      state.selectedTestFile = null;
      renderStageCanvas();
    };
  });

  // Station 04 clickable file chips (Solution Coder & Test Designer)
  document.querySelectorAll('[data-build-pane]').forEach(btn => {
    btn.onclick = () => {
      if (!state.run) return;
      soundEngine.click();
      const pane = btn.dataset.buildPane;
      const filePath = btn.dataset.filePath;
      openBuildFile(pane, filePath);
    };
  });

  // Station 05 matrix cell selection & accordion toggle
  document.querySelectorAll('[data-gate-task]').forEach(btn => {
    btn.onclick = () => {
      state.selectedGateCell = { taskId: btn.dataset.gateTask, checkName: btn.dataset.gateName };
      state.evidenceOpen = true;
      renderStageCanvas();
    };
  });
  document.querySelector('.evidence-accordion')?.addEventListener('toggle', e => {
    state.evidenceOpen = e.currentTarget.open;
  });
  document.querySelector('#repairEvidenceTaskBtn')?.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    if (!state.selectedGateCell?.taskId) return;
    handleRecover('TRIGGER_TASK_REPAIR', { taskId: state.selectedGateCell.taskId });
  });

  // Station 06/07 actions
  async function triggerPackageDownload(btn, runId) {
    if (!btn || btn.disabled) return;
    const prevHtml = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner-inline"></span> Preparing archive…';
    const toast = showDownloadToast(
      'Preparing Harbor Package (.tar.gz)',
      'Please wait while the download starts…'
    );
    try {
      const response = await fetch(`/api/v1/factory-runs/${encodeURIComponent(runId)}/download-package`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      const filename = `forge-${runId}-harbor-package.tar.gz`;
      const url = URL.createObjectURL(blob);
      toast.handoff('Starting browser download…', `Saving ${filename} — please wait a moment.`);
      btn.innerHTML = '<span class="spinner-inline"></span> Saving to downloads…';
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      soundEngine.stepSuccess();
      setTimeout(() => {
        toast.complete('Download ready', `${filename} sent to your browser downloads.`);
        btn.innerHTML = 'Downloaded ✓';
        setTimeout(() => { btn.innerHTML = prevHtml; btn.disabled = false; }, 1800);
      }, 2200);
    } catch (err) {
      toast.fail('Package download failed', err.message || 'Could not download archive.');
      btn.innerHTML = 'Download failed';
      setTimeout(() => { btn.innerHTML = prevHtml; btn.disabled = false; }, 2200);
    }
  }

  $('#downloadPkgBtn')?.addEventListener('click', e => {
    if (!state.run) return;
    triggerPackageDownload(e.currentTarget, state.run.id);
  });

  $('#openPkgBtn')?.addEventListener('click', async e => {
    if (!state.run) return;
    const btn = e.currentTarget;
    const res = await api(`/api/v1/factory-runs/${encodeURIComponent(state.run.id)}/open-package`, { method: 'POST' });
    if (res?.headless && res?.downloadUrl) {
      await triggerPackageDownload(btn, state.run.id);
    }
  });
  $('#cleanupDockerBtn')?.addEventListener('click', async () => {
    if (!state.run) return;
    const confirmed = window.confirm(`Remove only Docker images created for ${state.run.id}? Containers use --rm; unrelated images, volumes, and build cache remain.`);
    if (!confirmed) return;
    const btn = $('#cleanupDockerBtn');
    if (btn) { btn.disabled = true; btn.textContent = 'Cleaning…'; }
    try {
      await api(`/api/v1/factory-runs/${encodeURIComponent(state.run.id)}/cleanup-docker`, {
        method: 'POST', body: JSON.stringify({ confirmed: true })
      });
      await fetchRun(state.run.id);
    } catch (error) {
      if (btn) { btn.disabled = false; btn.textContent = 'Clean run Docker'; }
      window.alert(`Docker cleanup failed: ${error.message}`);
    }
  });
  $('#startFreshRunBtn')?.addEventListener('click', startNewRunForm);
  $('#copyReportMdBtn')?.addEventListener('click', e => {
    if (!state.run) return;
    const btn = e.currentTarget;
    navigator.clipboard?.writeText(buildMarkdownReport(state.run));
    soundEngine.click();
    const prev = btn.innerHTML;
    btn.innerHTML = `${CHECK_SVG} Copied!`;
    setTimeout(() => { btn.innerHTML = prev; }, 1400);
  });
  $('#downloadReportMdBtn')?.addEventListener('click', e => {
    if (!state.run) return;
    const btn = e.currentTarget;
    if (btn.disabled) return;
    const prevHtml = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner-inline"></span> Preparing .md…';
    const toast = showDownloadToast(
      'Preparing Audit Report (.md)',
      'Please wait while the download starts…'
    );
    requestAnimationFrame(() => {
      try {
        soundEngine.stepSuccess();
        const filename = `forge-report-${state.run.id}.md`;
        const md = buildMarkdownReport(state.run);
        const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        toast.handoff('Starting browser download…', `Saving ${filename} — please wait a moment.`);
        btn.innerHTML = '<span class="spinner-inline"></span> Saving to downloads…';
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
        setTimeout(() => {
          toast.complete('Download ready', `${filename} sent to your browser downloads.`);
          btn.innerHTML = 'Downloaded ✓';
          setTimeout(() => { btn.innerHTML = prevHtml; btn.disabled = false; }, 1800);
        }, 2200);
      } catch (err) {
        toast.fail('Report download failed', err.message || 'Could not generate report.');
        setTimeout(() => { btn.innerHTML = prevHtml; btn.disabled = false; }, 1600);
      }
    });
  });
  $('#copyReproBtn')?.addEventListener('click', e => {
    const text = e.target.closest('.card')?.querySelector('.code-box')?.textContent || '';
    navigator.clipboard?.writeText(text);
    e.target.textContent = 'Copied!';
    setTimeout(() => { e.target.textContent = 'Copy'; }, 1200);
  });
}

async function handleStartRun() {
  soundEngine.start();
  state.busyAction = true;
  state.bootstrappingIntake = true;
  state.bootstrappingRun = null;
  state.minimizedIntakeModal = false;
  state.forceShowProgressModal = false;
  const previousTopRunId = state.runs?.[0]?.id || null;
  renderStageFooter();
  renderProgressModal();
  // Poll real live intake/dependency/compile events while POST /api/v1/factory-runs is executing
  const pollTimer = setInterval(async () => {
    try {
      const latestRuns = await api('/api/v1/factory-runs');
      if (Array.isArray(latestRuns) && latestRuns[0] && latestRuns[0].id !== previousTopRunId) {
        state.bootstrappingRun = latestRuns[0];
        renderProgressModal();
      }
    } catch { /* ignore transient poll error */ }
  }, 900);
  try {
    const f = state.intakeForm;
    const payload = {
      repository_url: f.repositoryUrl.trim() || undefined,
      local_path: f.repositoryUrl.trim() ? undefined : (f.localPath.trim() || 'fixture-repo'),
      ref: f.ref.trim() || 'main',
      track: f.track,
      targetAccepted: Math.max(1, Math.min(100, Number.parseInt(f.targetAccepted, 10) || 5)),
      difficultyMode: ['easy', 'medium', 'hard'].includes(f.difficultyMode) ? f.difficultyMode : 'mixed',
      executionMode: state.executionMode,
      llm: {
        provider: f.provider,
        model: f.model.trim(),
        endpoint: f.endpoint.trim(),
        numCtx: Math.max(2048, Math.min(32768, Number.parseInt(f.numCtx, 10) || 8192)),
        numPredict: Math.max(256, Math.min(16384, Number.parseInt(f.numPredict, 10) || 3072)),
        apiKey: f.apiKey
      }
    };
    const created = await api('/api/v1/factory-runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    });
    state.creatingNew = false;
    state.run = created;
    state.viewingStation = created.machine?.currentStation || 'INTAKE';
    state.runs = [created, ...state.runs.filter(r => r.id !== created.id)];
    connectStream(created.id);
    renderAll();
  } catch (error) {
    alert(`Failed to start run: ${error.message}`);
  } finally {
    clearInterval(pollTimer);
    state.busyAction = false;
    state.bootstrappingIntake = false;
    state.bootstrappingRun = null;
    renderStageFooter();
    renderProgressModal();
  }
}

async function handleAdvance() {
  if (!state.run) return;
  soundEngine.start();
  state.busyAction = true;
  renderStageFooter();
  try {
    const cachedKey = String(state.intakeForm?.apiKey || state.sessionApiKey || '').trim();
    if (cachedKey) state.sessionApiKey = cachedKey;
    const llmPayload = cachedKey ? { ...(state.run.llm || {}), apiKey: cachedKey } : undefined;
    const updated = await api(`/api/v1/factory-runs/${encodeURIComponent(state.run.id)}/advance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ executionMode: state.executionMode, ...(llmPayload ? { llm: llmPayload } : {}) })
    });
    state.viewingStation = updated.machine?.currentStation;
    applyRunUpdate(updated);
    connectStream(updated.id);
  } catch (error) {
    alert(`Transition error: ${error.message}`);
  } finally {
    state.busyAction = false;
    renderAll();
  }
}

async function handleRecover(action, extra = {}) {
  if (!state.run) return;
  if (action === 'DISMISS_ALERT') soundEngine.click();
  else soundEngine.restart();
  try {
    const cachedKey = String(state.recoveryLlm?.apiKey || state.intakeForm?.apiKey || state.sessionApiKey || '').trim();
    if (cachedKey) state.sessionApiKey = cachedKey;
    const selectedLlm = state.recoveryLlm?.runId === state.run.id ? state.recoveryLlm : (state.run.llm || {});
    const llmPayload = {
      ...selectedLlm,
      ...(cachedKey ? { apiKey: cachedKey } : {})
    };
    const updated = await api(`/api/v1/factory-runs/${encodeURIComponent(state.run.id)}/recover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, ...(llmPayload ? { llm: llmPayload } : {}), ...extra })
    });
    if (action !== 'DISMISS_ALERT') {
      state.viewingStation = updated.machine?.currentStation;
      connectStream(updated.id);
    }
    applyRunUpdate(updated);
  } catch (error) {
    alert(`Recovery error: ${error.message}`);
  }
}

function startNewRunForm() {
  disconnectStream();
  state.recoveryLlm = null;
  state.creatingNew = true;
  state.viewingStation = 'INTAKE';
  renderAll();
}

async function setMode(mode) {
  state.executionMode = mode;
  if (state.run && !state.creatingNew) {
    const updated = await api(`/api/v1/factory-runs/${encodeURIComponent(state.run.id)}/mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ executionMode: mode })
    });
    applyRunUpdate(updated);
  } else {
    renderAll();
  }
}

// ============================================================================
// GLOBAL CONTROLS & BOOTSTRAP
// ============================================================================

$('#runSelect').onchange = e => {
  const chosen = state.runs.find(r => r.id === e.target.value);
  if (!chosen) return;
  state.creatingNew = false;
  state.run = chosen;
  state.viewingStation = chosen.machine?.currentStation || 'INTAKE';
  state.selectedTaskId = chosen.tasks?.[0]?.id || null;
  state.selectedGateCell = null;
  connectStream(chosen.id);
  renderAll();
};

$('#newRunBtn').onclick = startNewRunForm;
$('#modeAutoBtn').onclick = () => setMode('auto_pilot');
$('#modeStepBtn').onclick = () => setMode('step_by_step');
function openCancelConfirmModal(run) {
  if (!run) return;
  document.querySelector('.confirm-cancel-modal')?.remove();
  const modal = document.createElement('div');
  modal.className = 'alert-modal confirm-cancel-modal';
  modal.setAttribute('role', 'alertdialog');
  modal.setAttribute('aria-modal', 'true');
  modal.innerHTML = `
    <div class="alert-backdrop" data-close-confirm></div>
    <section class="alert-card" style="width:min(480px,94vw);">
      <div class="alert-top">
        <span class="alert-badge">⚠ KILL SWITCH · ${escapeHtml(run.machine?.currentStation || run.stage || 'RUNNING')}</span>
        <div style="display:flex;align-items:center;gap:10px;">
          ${renderModalRunId(run)}
          <button type="button" class="icon-btn" data-close-confirm aria-label="Close">×</button>
        </div>
      </div>
      <h2>Cancel Active Factory Run?</h2>
      <p class="alert-cause">This will immediately abort <code>${escapeHtml(run.id)}</code> and stop the active agent/worker. Any in-progress stage will be marked <strong>CANCELLED</strong>.</p>
      <div class="alert-actions">
        <button type="button" class="btn btn-subtle" data-close-confirm>Keep Running</button>
        <button type="button" class="btn btn-danger" id="confirmCancelRunBtn" style="margin-left:auto;">Yes, Cancel Run</button>
      </div>
    </section>
  `;
  document.body.appendChild(modal);
  const close = () => { soundEngine.click(); modal.remove(); };
  modal.querySelectorAll('[data-close-confirm]').forEach(el => { el.onclick = close; });
  modal.querySelector('#confirmCancelRunBtn').onclick = async e => {
    e.currentTarget.disabled = true;
    e.currentTarget.textContent = 'Cancelling…';
    soundEngine.error();
    try {
      const updated = await api(`/api/v1/factory-runs/${encodeURIComponent(run.id)}/cancel`, { method: 'POST' });
      modal.remove();
      applyRunUpdate(updated);
    } catch (err) {
      modal.remove();
      alert(`Cancel failed: ${err.message}`);
    }
  };
}

$('#cancelRunBtn').onclick = () => {
  if (!state.run) return;
  soundEngine.click();
  openCancelConfirmModal(state.run);
};

const SUN_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"></path></svg>';
const MOON_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path></svg>';

function applyCodeTheme(theme) {
  const mode = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.codeTheme = mode;
  try { localStorage.setItem('forge-code-theme', mode); } catch { /* ignore */ }
  const btn = $('#themeToggleBtn');
  if (btn) {
    btn.innerHTML = mode === 'dark' ? SUN_SVG : MOON_SVG;
    btn.title = mode === 'dark' ? 'Code snippets: switch to Light mode' : 'Code snippets: switch to Dark mode';
  }
}

function renderSoundButton() {
  const btn = $('#soundToggleBtn');
  if (!btn) return;
  const on = soundEngine.isEnabled();
  btn.innerHTML = on ? SOUND_ON_SVG : SOUND_OFF_SVG;
  btn.title = on ? 'Sound effects: ON (click to mute)' : 'Sound effects: OFF (click to enable)';
}

$('#soundToggleBtn')?.addEventListener('click', () => {
  soundEngine.setEnabled(!soundEngine.isEnabled());
  renderSoundButton();
});
renderSoundButton();

$('#themeToggleBtn')?.addEventListener('click', () => {
  const currentTheme = document.documentElement.dataset.codeTheme === 'dark' ? 'dark' : 'light';
  applyCodeTheme(currentTheme === 'dark' ? 'light' : 'dark');
});

applyCodeTheme((() => { try { return localStorage.getItem('forge-code-theme') || 'light'; } catch { return 'light'; } })());

function positionStepperSlider() {
  const list = $('#stepperList');
  const activeBtn = list?.querySelector('.station-node.is-viewing');
  const activeLi = activeBtn?.closest('li');
  if (!list || !activeLi) return;
  const isFirst = activeLi === list.firstElementChild;
  const isLast = activeLi === list.lastElementChild;
  const insetLeft = isFirst ? 6 : 2;
  const insetRight = isLast ? 6 : 15;
  const width = Math.max(28, activeLi.offsetWidth - insetLeft - insetRight);
  list.style.setProperty('--slider-left', `${activeLi.offsetLeft + insetLeft}px`);
  list.style.setProperty('--slider-width', `${width}px`);
}

window.addEventListener('resize', () => requestAnimationFrame(positionStepperSlider));

$('#drawerToggleBtn').onclick = () => {
  $('#workspaceLayout').classList.toggle('rail-collapsed');
  setTimeout(positionStepperSlider, 300);
};
$('#drawerCloseBtn').onclick = () => {
  $('#workspaceLayout').classList.add('rail-collapsed');
  setTimeout(positionStepperSlider, 300);
};
document.addEventListener('click', e => {
  const runIdBtn = e.target.closest('[data-copy-run-id]');
  if (runIdBtn) {
    e.preventDefault();
    e.stopPropagation();
    navigator.clipboard?.writeText(runIdBtn.dataset.copyRunId || '');
    flashCopied(runIdBtn);
    return;
  }
  const btn = e.target.closest('[data-copy-code]');
  if (!btn) return;
  const pre = btn.closest('.code-editor')?.querySelector('.code-box');
  const raw = pre?.dataset.rawCode || pre?.textContent || '';
  navigator.clipboard?.writeText(raw);
  flashCopied(btn);
});

$('#copyAgentsBtn')?.addEventListener('click', e => {
  const btn = e.currentTarget;
  const agents = state.run?.agents || [];
  const text = agents.map(a => `${a.name || a.agentId} | ${a.status} | ${a.durationMs || 0}ms`).join('\n') || 'No agent executions recorded.';
  navigator.clipboard?.writeText(text);
  flashCopied(btn);
});
$('#copyLogsBtn')?.addEventListener('click', e => {
  const btn = e.currentTarget;
  const events = [...(state.run?.events || [])].reverse();
  const text = events.map(ev => `${formatTime(ev.at)} [${ev.stage || 'SYS'}] ${ev.message}`).join('\n') || 'No events recorded.';
  navigator.clipboard?.writeText(text);
  flashCopied(btn);
});
$('#returnActiveBtn').onclick = () => {
  if (!state.run) return;
  state.viewingStation = state.run.machine?.currentStation;
  renderAll();
};
$('#reopenAlertBtn').onclick = () => {
  if (state.run?.machine?.activeBlocker) {
    state.run.machine.activeBlocker.dismissed = false;
    renderAlertModal();
  }
};
const reopenProgressModal = () => {
  soundEngine.click();
  state.minimizedIntakeModal = false;
  state.forceShowProgressModal = true;
  renderProgressModal();
};
$('#reopenProgressBtn')?.addEventListener('click', reopenProgressModal);
$('#drawerProgressBtn')?.addEventListener('click', reopenProgressModal);
$('#helpWelcomeBtn')?.addEventListener('click', openWelcomeModal);
window.addEventListener('keydown', e => {
  if (e.key === 'Escape' && state.showWelcomeModal) closeWelcomeModal();
});

async function init() {
  try {
    state.providerStatus = await api('/api/v1/llm/providers');
    if (state.providerStatus?.ollama?.available) {
      state.intakeForm.provider = 'ollama';
      state.intakeForm.model = state.providerStatus.ollama.model || 'qwen2.5-coder:7b';
    } else if (state.providerStatus?.gemini?.configured) {
      state.intakeForm.provider = 'gemini';
      state.intakeForm.model = state.providerStatus.gemini.model || 'gemini-3.5-flash-lite';
    }
  } catch { /* ignore */ }
  try {
    state.runs = await api('/api/v1/factory-runs');
  } catch {
    state.runs = [];
  }
  if (state.runs.length) {
    state.run = state.runs[0];
    state.executionMode = state.run.executionMode || 'auto_pilot';
    state.viewingStation = state.run.machine?.currentStation || 'INTAKE';
    state.selectedTaskId = state.run.tasks?.[0]?.id || null;
    if (state.run.machine?.isRunning) connectStream(state.run.id);
  } else {
    state.creatingNew = true;
  }
  renderAll();
  renderWelcomeModal();
}

init();
