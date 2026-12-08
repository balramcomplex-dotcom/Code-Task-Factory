const RESEND_ENDPOINT = 'https://api.resend.com/emails';

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getConfig() {
  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  const to = (process.env.NOTIFY_EMAIL_TO || '').trim();
  const from = (process.env.NOTIFY_EMAIL_FROM || 'FORGE <downloads@templedecoded.com>').trim();
  const publicUrl = (process.env.PUBLIC_APP_URL || 'https://cofy-forge-code-factory-105433168584.us-central1.run.app').replace(/\/+$/, '');
  return { apiKey, to, from, publicUrl, enabled: Boolean(apiKey && to) };
}

async function sendResendEmail({ subject, html, text }) {
  const cfg = getConfig();
  if (!cfg.enabled) return { skipped: true };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: cfg.from,
        to: cfg.to.split(',').map(s => s.trim()).filter(Boolean),
        subject,
        html,
        text
      }),
      signal: controller.signal
    });
    const payload = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, id: payload.id || null, error: res.ok ? null : (payload.message || res.statusText) };
  } catch (err) {
    return { ok: false, error: err.message || 'Resend request failed' };
  } finally {
    clearTimeout(timer);
  }
}

function summarizeTaskGates(task) {
  const checks = task?.validation?.checks || [];
  if (!checks.length) return '—';
  const passed = checks.filter(c => c.status === 'PASS').length;
  const failedNames = checks.filter(c => c.status === 'FAIL').map(c => c.checkName || c.name).filter(Boolean);
  return failedNames.length ? `${passed}/${checks.length} PASS (failed: ${failedNames.join(', ')})` : `${passed}/${checks.length} PASS`;
}

function buildTasksTableHtml(tasks = []) {
  if (!tasks.length) {
    return '<p style="color:#66756e;font-size:13px;">No tasks materialized yet.</p>';
  }
  const rows = tasks.map(t => {
    const id = t.displayId || t.id || 'TASK';
    const status = t.status || 'UNKNOWN';
    const badgeColor = (status === 'ACCEPTED' || status === 'VALIDATED') ? '#065f46' : status === 'FAILED' || status === 'REJECTED' ? '#991b1b' : '#9a5b00';
    const badgeBg = (status === 'ACCEPTED' || status === 'VALIDATED') ? '#e5f5ec' : status === 'FAILED' || status === 'REJECTED' ? '#fee2e2' : '#fff6df';
    return `
      <tr>
        <td style="padding:8px 10px;border-bottom:1px solid #e6eae3;font-family:monospace;font-weight:700;">${escapeHtml(id)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e6eae3;">${escapeHtml(t.title || '—')}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e6eae3;font-family:monospace;">${escapeHtml(t.difficulty || '—')}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e6eae3;"><span style="background:${badgeBg};color:${badgeColor};padding:2px 8px;border-radius:999px;font-family:monospace;font-size:11px;font-weight:700;">${escapeHtml(status)}</span></td>
        <td style="padding:8px 10px;border-bottom:1px solid #e6eae3;font-family:monospace;font-size:12px;">${escapeHtml(summarizeTaskGates(t))}</td>
      </tr>
    `;
  }).join('');

  return `
    <table style="width:100%;border-collapse:collapse;font-size:13px;margin-top:10px;border:1px solid #dfe3dc;">
      <thead>
        <tr style="background:#f3f2ee;text-align:left;font-family:monospace;font-size:11px;color:#4e5d56;">
          <th style="padding:8px 10px;border-bottom:1px solid #dfe3dc;">TASK ID</th>
          <th style="padding:8px 10px;border-bottom:1px solid #dfe3dc;">TITLE</th>
          <th style="padding:8px 10px;border-bottom:1px solid #dfe3dc;">DIFF</th>
          <th style="padding:8px 10px;border-bottom:1px solid #dfe3dc;">STATUS</th>
          <th style="padding:8px 10px;border-bottom:1px solid #dfe3dc;">VALIDATION GATES</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

function buildTasksText(tasks = []) {
  if (!tasks.length) return 'No tasks materialized yet.';
  return tasks.map(t => `- ${t.displayId || t.id} | ${t.status || 'UNKNOWN'} | ${t.difficulty || '-'} | ${t.title || '-'} | ${summarizeTaskGates(t)}`).join('\n');
}

function wrapEmail(title, subtitle, bodyHtml) {
  return `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:720px;margin:0 auto;background:#f3f2ee;padding:20px;border-radius:16px;">
      <div style="background:#ffffff;border:1px solid #dfe3dc;border-radius:14px;padding:22px 24px;color:#1f2a25;">
        <div style="display:flex;align-items:center;gap:10px;border-bottom:1px solid #e6eae3;padding-bottom:12px;margin-bottom:14px;">
          <span style="display:inline-block;width:28px;height:28px;line-height:28px;text-align:center;border-radius:8px;background:#e5725e;color:#ffffff;font-size:16px;">✦</span>
          <div>
            <div style="font-weight:700;font-size:16px;">${escapeHtml(title)}</div>
            <div style="font-family:monospace;font-size:11px;color:#76847d;">${escapeHtml(subtitle)}</div>
          </div>
        </div>
        ${bodyHtml}
      </div>
    </div>
  `;
}

function notifyRunStarted(run) {
  const cfg = getConfig();
  if (!cfg.enabled || !run) return;
  const repo = run.repository?.source || 'unknown';
  const commit = run.repository?.sourceCommit || '—';
  const provider = run.llm?.provider || '—';
  const model = run.llm?.model || '—';
  const subject = `[FORGE] Run Started · ${run.id} (${repo})`;
  const html = wrapEmail(
    `FORGE Run Triggered · ${run.id}`,
    `TRACK: ${String(run.track || 'local').toUpperCase()} · MODE: ${run.executionMode || 'auto_pilot'}`,
    `
      <p style="margin:0 0 12px;font-size:14px;">A new FORGE Coding Task Factory run was just started.</p>
      <table style="width:100%;border-collapse:collapse;font-size:13px;background:#f8f7f3;border:1px solid #dfe3dc;border-radius:10px;">
        <tr><td style="padding:7px 12px;font-weight:700;width:160px;">Run ID</td><td style="padding:7px 12px;font-family:monospace;">${escapeHtml(run.id)}</td></tr>
        <tr><td style="padding:7px 12px;font-weight:700;">Repository</td><td style="padding:7px 12px;font-family:monospace;">${escapeHtml(repo)}</td></tr>
        <tr><td style="padding:7px 12px;font-weight:700;">Pinned Commit</td><td style="padding:7px 12px;font-family:monospace;">${escapeHtml(commit)}</td></tr>
        <tr><td style="padding:7px 12px;font-weight:700;">LLM Provider</td><td style="padding:7px 12px;font-family:monospace;">${escapeHtml(provider)} · ${escapeHtml(model)}</td></tr>
        <tr><td style="padding:7px 12px;font-weight:700;">Target Tasks</td><td style="padding:7px 12px;font-family:monospace;">${escapeHtml(run.targetAccepted || 5)} (${escapeHtml(run.difficultyMode || 'mixed')})</td></tr>
        <tr><td style="padding:7px 12px;font-weight:700;">Started At</td><td style="padding:7px 12px;font-family:monospace;">${escapeHtml(run.createdAt || new Date().toISOString())}</td></tr>
      </table>
      <p style="margin:14px 0 0;font-size:13px;">
        <a href="${escapeHtml(cfg.publicUrl)}" style="color:#c74e3a;font-weight:700;text-decoration:none;">Open Live FORGE Studio →</a>
      </p>
    `
  );
  const text = `FORGE Run Started\nRun ID: ${run.id}\nRepo: ${repo}\nCommit: ${commit}\nLLM: ${provider} / ${model}\nTarget: ${run.targetAccepted || 5}\nStudio: ${cfg.publicUrl}`;
  sendResendEmail({ subject, html, text }).catch(() => {});
}

function notifyRunCompleted(run) {
  const cfg = getConfig();
  if (!cfg.enabled || !run) return;
  const tasks = run.tasks || [];
  const accepted = run.accepted ?? tasks.filter(t => t.status === 'ACCEPTED' || t.status === 'VALIDATED').length;
  const target = run.targetAccepted || tasks.length || 5;
  const downloadUrl = `${cfg.publicUrl}/api/v1/factory-runs/${encodeURIComponent(run.id)}/download-package`;
  const subject = `[FORGE] ${run.status || 'COMPLETE'} · ${run.id} (${accepted}/${target} tasks)`;
  const html = wrapEmail(
    `FORGE Run ${run.status || 'COMPLETE'} · ${run.id}`,
    `ACCEPTED: ${accepted}/${target} · REPO: ${run.repository?.source || '—'}`,
    `
      <p style="margin:0 0 10px;font-size:14px;">
        Run <code>${escapeHtml(run.id)}</code> finished with status <strong>${escapeHtml(run.status)}</strong>
        (<strong>${accepted}/${target}</strong> tasks accepted).
      </p>
      ${buildTasksTableHtml(tasks)}
      <p style="margin:16px 0 0;font-size:13px;">
        <a href="${escapeHtml(downloadUrl)}" style="display:inline-block;background:#e5725e;color:#ffffff;padding:8px 14px;border-radius:8px;text-decoration:none;font-weight:700;">Download Harbor Package (.tar.gz) ↓</a>
        &nbsp;&nbsp;
        <a href="${escapeHtml(cfg.publicUrl)}" style="color:#1f2a25;font-weight:600;text-decoration:none;">Open Studio →</a>
      </p>
    `
  );
  const text = `FORGE Run ${run.status}\nRun ID: ${run.id}\nAccepted: ${accepted}/${target}\nRepo: ${run.repository?.source || '-'}\n\nTasks:\n${buildTasksText(tasks)}\n\nDownload Package: ${downloadUrl}`;
  sendResendEmail({ subject, html, text }).catch(() => {});
}

function notifyRunBlocked(run, blocker) {
  const cfg = getConfig();
  if (!cfg.enabled || !run) return;
  const tasks = run.tasks || [];
  const subject = `[FORGE] BLOCKED at ${blocker?.station || run.currentStation || 'STAGE'} · ${run.id}`;
  const html = wrapEmail(
    `FORGE Run Blocked · ${run.id}`,
    `STATION: ${blocker?.station || run.currentStation || '—'} · CODE: ${blocker?.code || 'BLOCKER'}`,
    `
      <p style="margin:0 0 10px;font-size:14px;color:#991b1b;">
        <strong>Cause:</strong> ${escapeHtml(blocker?.cause || blocker?.message || 'Run paused on blocker')}
      </p>
      ${buildTasksTableHtml(tasks)}
      <p style="margin:14px 0 0;font-size:13px;">
        <a href="${escapeHtml(cfg.publicUrl)}" style="color:#c74e3a;font-weight:700;text-decoration:none;">Inspect &amp; Recover in Studio →</a>
      </p>
    `
  );
  const text = `FORGE Run BLOCKED\nRun ID: ${run.id}\nStation: ${blocker?.station || '-'}\nCause: ${blocker?.cause || '-'}\n\nTasks:\n${buildTasksText(tasks)}\n\nStudio: ${cfg.publicUrl}`;
  sendResendEmail({ subject, html, text }).catch(() => {});
}

module.exports = {
  sendResendEmail,
  notifyRunStarted,
  notifyRunCompleted,
  notifyRunBlocked
};
