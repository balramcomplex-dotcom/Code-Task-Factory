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
  { id: 'feature_discrimination', label: 'Discrim.', title: 'Feature Discrimination', desc: 'Independent tests FAIL against unmodified baseline.' },
  { id: 'reference_solvability', label: 'Reference', title: 'Reference Solvability', desc: 'Independent tests PASS against reference implementation.' },
  { id: 'regression_safety', label: 'Regression', title: 'Regression Safety', desc: 'Existing repository test suite stays green.' },
  { id: 'mutation_sensitivity', label: 'Mutation', title: 'Mutation Sensitivity', desc: 'Independent tests FAIL against intentionally broken mutant.' },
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
  artifactsCache: new Map(),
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
    apiKey: ''
  },
  eventSource: null,
  pollTimer: null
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
        const payload = JSON.parse(event.data);
        if (state.run && state.run.id === runId && payload.alert) {
          state.run.activeBlocker = payload.alert;
          if (state.run.machine) state.run.machine.activeBlocker = payload.alert;
          renderAlertModal();
        }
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
  const prevStation = state.run?.id === updated.id ? state.run?.machine?.currentStation : null;
  state.runs = [updated, ...state.runs.filter(r => r.id !== updated.id)];
  if (!state.creatingNew && (!state.run || state.run.id === updated.id)) {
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
  const repoEl = $('#ctxRepo');
  const provEl = $('#ctxProvider');
  const statusEl = $('#ctxStatus');
  const cancelBtn = $('#cancelRunBtn');
  const badge = $('#eventCountBadge');

  if (!run) {
    repoEl.textContent = 'New Factory Run';
    provEl.textContent = `Provider: ${state.intakeForm.provider}`;
    statusEl.textContent = 'CONFIGURE';
    statusEl.className = 'ctx-pill ctx-status';
    cancelBtn.hidden = true;
    badge.textContent = '0';
  } else {
    const sha = run.repository?.sourceCommit ? String(run.repository.sourceCommit).slice(0, 8) : 'unpinned';
    repoEl.textContent = `${run.repository?.source || 'repo'}@${sha}`;
    provEl.textContent = `${run.llm?.provider || 'local-contract'} · ${run.llm?.model || 'default'}`;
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

  list.innerHTML = nodes.map(st => {
    const cls = `station-node st-${st.status.toLowerCase()}${viewing === st.id ? ' is-viewing' : ''}`;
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

  list.querySelectorAll('[data-station]').forEach(btn => {
    btn.onclick = () => {
      state.viewingStation = btn.dataset.station;
      renderAll();
    };
  });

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
          <pre class="code-box">${escapeHtml(base.command ? `$ ${base.command}\nExit code: ${base.exitCode ?? 0}\n\n${base.stdout || base.stderr || 'Baseline completed.'}` : 'Awaiting baseline log…')}</pre>
        </section>
        <section class="card">
          <span class="card-kicker">ACTIVE DB POLICY &amp; ENGINE</span>
          <h2 class="card-title">${escapeHtml(run.policyId || 'factory-strict-v1')}</h2>
          <div class="policy-pills">
            <span class="pill">Target: ${run.targetAccepted || 5} tasks</span>
            <span class="pill">Budget: ${run.candidateBudget || 15} candidates</span>
            <span class="pill">Max repairs: ${run.maxRepairAttempts ?? 2}</span>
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
          <input id="inModel" value="${escapeHtml(f.model)}">
        </div>
        <div class="field">
          <label for="inEndpoint">Ollama Endpoint</label>
          <input id="inEndpoint" value="${escapeHtml(f.endpoint)}" ${f.provider !== 'ollama' ? 'disabled' : ''}>
        </div>
        <div class="field">
          <label for="inApiKey">Gemini API Key</label>
          <input id="inApiKey" type="password" value="${escapeHtml(f.apiKey)}" placeholder="${f.provider === 'gemini' ? 'Required for Gemini' : 'Not required'}" ${f.provider !== 'gemini' ? 'disabled' : ''}>
        </div>
        <div class="policy-pills">
          <span class="pill">${escapeHtml(readyText)}</span>
          <span class="pill easy">2 Easy</span>
          <span class="pill medium">2 Medium</span>
          <span class="pill hard">1 Hard</span>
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
      ${isRunning ? '<span class="pill"><span class="spinner-inline"></span> Specification Writer running…</span>' : ''}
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

  return `
    <div class="stage-header">
      <div>
        <small>STATION 04 · BUILD (ISOLATED CODER &amp; TEST DESIGNER)</small>
        <h1>Reference Implementation &amp; Independent Tests</h1>
        <p>Trust boundary enforced: Test Designer receives only the frozen specification — never the reference patch.</p>
      </div>
      ${isRunning ? `<span class="pill"><span class="spinner-inline"></span> ${escapeHtml(latestEventText(run) || 'Coder & Test Designer running…')}</span>` : ''}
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
          </button>`;
        }).join('')}
      </div>

      <div class="isolation-grid">
        <section class="isolation-pane">
          <div class="isolation-head">
            <div>
              <span class="card-kicker" style="margin:0;">SOLUTION CODER</span>
              <strong>Reference Patch / Implementation</strong>
            </div>
            <span class="pill">Isolated Worktree</span>
          </div>
          <div class="isolation-body">
            <div class="policy-pills" style="margin-top:0;">
              ${(selected?.implementationFiles || []).map(f => `<span class="pill">${escapeHtml(f)}</span>`).join('') || '<span class="pill">Pending build</span>'}
            </div>
            <pre class="code-box">${escapeHtml(patchArt?.content || 'Reference patch will appear here once Build completes.')}</pre>
          </div>
        </section>

        <section class="isolation-pane">
          <div class="isolation-head">
            <div>
              <span class="card-kicker" style="margin:0;">TEST DESIGNER</span>
              <strong>Independent Test Suite</strong>
            </div>
            <span class="pill pass">Reference Hidden</span>
          </div>
          <div class="isolation-body">
            <div class="policy-pills" style="margin-top:0;">
              ${(selected?.testFiles || []).map(f => `<span class="pill">${escapeHtml(f)}</span>`).join('') || '<span class="pill">Pending tests</span>'}
            </div>
            <pre class="code-box">${escapeHtml(testArt?.content || 'Independent test suite will appear here once Build completes.')}</pre>
          </div>
        </section>
      </div>
    </div>
  `;
}

function renderValidate(run) {
  const tasks = run.tasks || [];
  const isRunning = run.machine?.isRunning && run.machine?.currentStation === 'VALIDATE';

  if (!state.selectedGateCell && tasks.length) {
    state.selectedGateCell = { taskId: tasks[0].id, checkName: GATES[0].id };
  }
  const activeTask = tasks.find(t => t.id === state.selectedGateCell?.taskId) || tasks[0];
  const activeCheck = (activeTask?.validation?.checks || []).find(c => c.checkName === state.selectedGateCell?.checkName);
  const gateMeta = GATES.find(g => g.id === state.selectedGateCell?.checkName) || GATES[0];

  return `
    <div class="stage-header">
      <div>
        <small>STATION 05 · VALIDATION LABORATORY</small>
        <h1>6-Gate Deterministic Evidence Matrix</h1>
        <p>Click any cell to inspect the exact command, exit code, duration, and stdout/stderr proof.</p>
      </div>
      <div style="display:flex;gap:8px;align-items:center;">
        ${isRunning ? '<span class="pill"><span class="spinner-inline"></span> Running validation gates &amp; Docker Oracle…</span>' : ''}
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
              const status = t.validation?.[g.id] || 'PENDING';
              const isSelected = state.selectedGateCell?.taskId === t.id && state.selectedGateCell?.checkName === g.id;
              const cls = `gate-cell-btn ${status === 'PASS' ? 'pass' : status === 'FAIL' ? 'fail' : ''}${isSelected ? ' selected' : ''}`;
              return `<td><button type="button" class="${cls}" data-gate-task="${escapeHtml(t.id)}" data-gate-name="${g.id}">${status === 'PASS' ? '✓' : status === 'FAIL' ? '✕' : '○'} ${escapeHtml(status)}</button></td>`;
            }).join('')}
            <td><span class="pill ${t.status === 'ACCEPTED' ? 'pass' : t.status === 'REPAIR_PENDING' || t.status === 'REJECTED' ? 'fail' : ''}">${escapeHtml(t.status)}</span></td>
          </tr>`).join('')}
        </tbody>
      </table>
    </section>

    <section class="card" style="margin-top:16px;">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;">
        <div>
          <span class="card-kicker">EVIDENCE INSPECTOR · ${escapeHtml(activeTask?.displayId || activeTask?.id || '—')}</span>
          <h2 class="card-title">${escapeHtml(gateMeta.title)}</h2>
          <p style="margin:0;color:var(--ink-soft);font-size:13px;">${escapeHtml(gateMeta.desc)}</p>
        </div>
        <span class="pill ${activeCheck?.status === 'PASS' ? 'pass' : activeCheck?.status === 'FAIL' ? 'fail' : ''}">
          ${escapeHtml(activeCheck?.status || 'PENDING')} · exit ${activeCheck?.exitCode ?? '—'} · ${activeCheck?.durationMs ?? 0}ms
        </span>
      </div>
      <pre class="code-box">${escapeHtml(activeCheck
        ? `$ ${activeCheck.command}\n\n${[activeCheck.stdout, activeCheck.stderr].filter(Boolean).join('\n') || '(no output)'}`
        : 'Run Station 05 to capture deterministic execution logs for this gate.')}</pre>
    </section>
  `;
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
      ${pkg?.path ? `<button type="button" class="btn btn-subtle" id="openPkgBtn">Open Package Folder ↗</button>` : ''}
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
          <pre class="code-box">${escapeHtml(pkg.path)}\n├── manifest.json\n├── validation-evidence.json\n└── tasks/\n${(pkg.taskPackages || []).map(tp => `    └── ${tp.taskId}/ (${(tp.files || []).length} files + manifest.json)`).join('\n')}</pre>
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
      <div style="display:flex;gap:10px;">
        ${run.package?.path ? '<button type="button" class="btn btn-subtle" id="openPkgBtn">Open Package Folder ↗</button>' : ''}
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
        <pre class="code-box">${escapeHtml(JSON.stringify({
          runId: run.id,
          status: run.status,
          sourceCommit: run.repository?.sourceCommit,
          provider: run.llm?.provider,
          packagePath: run.package?.path,
          packageChecksum: run.package?.checksum
        }, null, 2))}</pre>
      </section>
      <section class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <span class="card-kicker" style="margin:0;">REPRODUCIBILITY COMMANDS</span>
          <button type="button" class="btn btn-subtle btn-sm" id="copyReproBtn">Copy</button>
        </div>
        <pre class="code-box">${escapeHtml(repro)}</pre>
      </section>
    </div>
  `;
}

function renderStageCanvas() {
  const canvas = $('#stageCanvas');
  const run = state.creatingNew ? null : state.run;
  const station = activeStationId();

  if (!run || station === 'INTAKE') canvas.innerHTML = renderIntake(run);
  else if (station === 'DISCOVERY') canvas.innerHTML = renderDiscovery(run);
  else if (station === 'SPECIFY') canvas.innerHTML = renderSpecify(run);
  else if (station === 'BUILD') canvas.innerHTML = renderBuild(run);
  else if (station === 'VALIDATE') canvas.innerHTML = renderValidate(run);
  else if (station === 'PACKAGE') canvas.innerHTML = renderPackage(run);
  else canvas.innerHTML = renderExport(run);

  bindStageEvents();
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
  const gatesHtml = (m.gates || [])
    .map(g => `<span class="gate-pill ${g.passed ? 'ok' : ''}">${g.passed ? '✓' : '○'} ${escapeHtml(g.label)} · ${escapeHtml(g.detail)}</span>`)
    .join('');

  footer.innerHTML = `
    <div class="footer-gates">${gatesHtml}</div>
    <div class="footer-actions">
      ${!m.isRunning && m.currentStation !== 'INTAKE' && m.currentStation !== 'DISCOVERY'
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
  $('#drawerRunId').textContent = run ? `${run.id} · ${run.status}` : 'No run selected';

  const agents = run?.agents || [];
  $('#drawerAgentList').innerHTML = agents.length
    ? agents.map(a => `<div class="drawer-agent-row"><span>${escapeHtml(a.name || a.agentId)}</span><span>${escapeHtml(a.status)} · ${a.durationMs || 0}ms</span></div>`).join('')
    : '<div style="color:var(--muted);font-size:12px;">No agent executions recorded yet.</div>';

  const events = [...(run?.events || [])].reverse().slice(0, 80);
  $('#drawerEventList').innerHTML = events.length
    ? events.map(ev => `<li class="${ev.type === 'ALERT' || ev.status === 'FAILED' ? 'ev-alert' : ''}"><time class="ev-time">${escapeHtml(formatTime(ev.at))}</time> <strong>[${escapeHtml(ev.stage || 'SYS')}]</strong> ${escapeHtml(ev.message)}</li>`).join('')
    : '<li>Waiting for orchestrator events…</li>';
}

function renderAlertModal() {
  const root = $('#alertModalRoot');
  const run = state.creatingNew ? null : state.run;
  const blocker = run?.machine?.activeBlocker;

  if (!blocker || blocker.dismissed) {
    root.innerHTML = '';
    return;
  }

  const actionLabels = {
    TRIGGER_REPAIR: { label: 'Trigger Policy Repair', cls: 'btn-coral' },
    RETRY_STAGE: { label: `Retry ${blocker.station}`, cls: 'btn-primary' },
    RESTART_FROM_SPECIFY: { label: 'Restart from 03 Specify', cls: 'btn-subtle' },
    RESTART_FROM_BUILD: { label: 'Restart from 04 Build', cls: 'btn-subtle' },
    QUARANTINE_AND_CONTINUE: { label: 'Quarantine Failing & Package Passing', cls: 'btn-mint' },
    DISMISS_ALERT: { label: 'Dismiss & Inspect Station', cls: 'btn-subtle' }
  };

  const sevClass = `severity-${String(blocker.severity || 'BLOCKED').toLowerCase()}`;
  root.innerHTML = `
    <div class="alert-modal" role="alertdialog" aria-modal="true" aria-labelledby="alertModalTitle">
      <div class="alert-backdrop" data-recover="DISMISS_ALERT"></div>
      <section class="alert-card ${sevClass}">
        <div class="alert-top">
          <span class="alert-badge">⚠ ORCHESTRATOR ${escapeHtml(blocker.severity || 'BLOCKED')} · ${escapeHtml(blocker.station)}</span>
          <code style="font-size:11px;color:var(--muted);">${escapeHtml(blocker.policyRule || 'failure-default-v1')}</code>
        </div>
        <h2 id="alertModalTitle">${escapeHtml(blocker.title)}</h2>
        <p class="alert-cause">${escapeHtml(blocker.cause)}</p>
        <div class="alert-meta">
          <span class="pill">Code: ${escapeHtml(blocker.code)}</span>
          ${blocker.taskId ? `<span class="pill">Task: ${escapeHtml(blocker.taskId)}</span>` : ''}
          ${blocker.exitCode !== null && blocker.exitCode !== undefined ? `<span class="pill fail">Exit code: ${escapeHtml(blocker.exitCode)}</span>` : ''}
        </div>
        ${blocker.command || blocker.logs ? `
          <span class="card-kicker">DIAGNOSTIC LOGS</span>
          <pre class="code-box">${escapeHtml([blocker.command ? `$ ${blocker.command}` : '', blocker.logs].filter(Boolean).join('\n\n'))}</pre>
        ` : ''}
        <div class="alert-actions">
          ${(blocker.allowedActions || ['DISMISS_ALERT']).map(act => {
            const meta = actionLabels[act] || { label: act, cls: 'btn-subtle' };
            return `<button type="button" class="btn ${meta.cls}" data-recover="${escapeHtml(act)}">${escapeHtml(meta.label)}</button>`;
          }).join('')}
        </div>
      </section>
    </div>
  `;

  root.querySelectorAll('[data-recover]').forEach(btn => {
    btn.onclick = () => handleRecover(btn.dataset.recover);
  });
}

function renderAll() {
  renderTopbar();
  renderStepper();
  renderStageCanvas();
  renderStageFooter();
  renderTelemetryDrawer();
  renderAlertModal();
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
      renderStageCanvas();
    };
  });

  $('#inLocalPath')?.addEventListener('input', e => { state.intakeForm.localPath = e.target.value; });
  $('#inGitUrl')?.addEventListener('input', e => { state.intakeForm.repositoryUrl = e.target.value; });
  $('#inRef')?.addEventListener('input', e => { state.intakeForm.ref = e.target.value; });
  $('#inProvider')?.addEventListener('change', e => {
    const prov = e.target.value;
    state.intakeForm.provider = prov;
    state.intakeForm.model = prov === 'gemini' ? 'gemini-2.5-flash' : prov === 'ollama' ? 'qwen2.5:7b' : 'local-deterministic';
    renderTopbar();
    renderStageCanvas();
  });
  $('#inModel')?.addEventListener('input', e => { state.intakeForm.model = e.target.value; });
  $('#inEndpoint')?.addEventListener('input', e => { state.intakeForm.endpoint = e.target.value; });
  $('#inApiKey')?.addEventListener('input', e => { state.intakeForm.apiKey = e.target.value; });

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
      state.selectedTaskId = btn.dataset.selectTask;
      renderStageCanvas();
    };
  });

  // Station 05 matrix cell selection
  document.querySelectorAll('[data-gate-task]').forEach(btn => {
    btn.onclick = () => {
      state.selectedGateCell = { taskId: btn.dataset.gateTask, checkName: btn.dataset.gateName };
      renderStageCanvas();
    };
  });

  // Station 06/07 actions
  $('#openPkgBtn')?.addEventListener('click', async () => {
    if (!state.run) return;
    await api(`/api/v1/factory-runs/${encodeURIComponent(state.run.id)}/open-package`, { method: 'POST' });
  });
  $('#startFreshRunBtn')?.addEventListener('click', startNewRunForm);
  $('#copyReproBtn')?.addEventListener('click', e => {
    const text = e.target.closest('.card')?.querySelector('.code-box')?.textContent || '';
    navigator.clipboard?.writeText(text);
    e.target.textContent = 'Copied!';
    setTimeout(() => { e.target.textContent = 'Copy'; }, 1200);
  });
}

async function handleStartRun() {
  state.busyAction = true;
  renderStageFooter();
  try {
    const f = state.intakeForm;
    const payload = {
      repository_url: f.repositoryUrl.trim() || undefined,
      local_path: f.repositoryUrl.trim() ? undefined : (f.localPath.trim() || 'fixture-repo'),
      ref: f.ref.trim() || 'main',
      targetAccepted: 5,
      executionMode: state.executionMode,
      llm: {
        provider: f.provider,
        model: f.model.trim(),
        endpoint: f.endpoint.trim(),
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
    state.busyAction = false;
    renderStageFooter();
  }
}

async function handleAdvance() {
  if (!state.run) return;
  state.busyAction = true;
  renderStageFooter();
  try {
    const updated = await api(`/api/v1/factory-runs/${encodeURIComponent(state.run.id)}/advance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ executionMode: state.executionMode })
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
  try {
    const updated = await api(`/api/v1/factory-runs/${encodeURIComponent(state.run.id)}/recover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, ...extra })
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
$('#cancelRunBtn').onclick = async () => {
  if (!state.run) return;
  const updated = await api(`/api/v1/factory-runs/${encodeURIComponent(state.run.id)}/cancel`, { method: 'POST' });
  applyRunUpdate(updated);
};

$('#drawerToggleBtn').onclick = () => { $('#telemetryDrawer').hidden = !$('#telemetryDrawer').hidden; };
$('#drawerCloseBtn').onclick = () => { $('#telemetryDrawer').hidden = true; };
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

async function init() {
  try {
    state.providerStatus = await api('/api/v1/llm/providers');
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
}

init();
