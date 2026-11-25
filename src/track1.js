const ALLOWED_REPOSITORIES = Object.freeze([
  { id: 'pallets/click', language: 'python', testRunner: 'pytest', hosts: ['github.com'] },
  { id: 'colinhacks/zod', language: 'javascript', testRunner: 'vitest', hosts: ['github.com'] },
  { id: 'open-source-parsers/jsoncpp', language: 'cpp', testRunner: 'ctest', hosts: ['github.com'] }
]);

function repositorySlug(sourceUrl) {
  try {
    const url = new URL(String(sourceUrl));
    const parts = url.pathname.replace(/\/+$/, '').replace(/\.git$/i, '').split('/').filter(Boolean);
    return { host: url.hostname.toLowerCase(), slug: parts.slice(-2).join('/') };
  } catch {
    return { host: '', slug: String(sourceUrl || '').replace(/\/+$/, '').replace(/\.git$/i, '').split('/').slice(-2).join('/') };
  }
}

function allowedRepository(sourceUrl) {
  const parsed = repositorySlug(sourceUrl);
  return ALLOWED_REPOSITORIES.find(repo => repo.id === parsed.slug && repo.hosts.includes(parsed.host)) || null;
}

function validateTrack1Intake(input = {}) {
  if (!input.repository_url || String(input.repository_url).startsWith('local://')) {
    throw new Error('Track 1 requires one of the three public GitHub starter repositories; local paths are not eligible.');
  }
  const repository = allowedRepository(input.repository_url);
  if (!repository) {
    throw new Error(`Track 1 repository is not allowed. Choose exactly one of: ${ALLOWED_REPOSITORIES.map(item => item.id).join(', ')}.`);
  }
  return repository;
}

function validateTrack1Snapshot(repository, sourceCommit) {
  if (!/^[0-9a-f]{40}$/i.test(String(sourceCommit || ''))) {
    throw new Error(`Track 1 requires a full 40-character base commit; received ${sourceCommit || 'none'}.`);
  }
  const expected = allowedRepository(repository.sourceUrl || repository.source);
  if (expected && repository.language !== expected.language) {
    throw new Error(`Track 1 language mismatch for ${expected.id}: expected ${expected.language}, received ${repository.language || 'unknown'}.`);
  }
  return true;
}

function normalizeTaskText(task) {
  return `${task.title || ''} ${task.summary || ''}`.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function assertDistinctTrack1Proposals(proposals, required = 5) {
  const items = Array.isArray(proposals) ? proposals : [];
  if (items.length < required) throw new Error(`Track 1 requires ${required} distinct proposals; received ${items.length}.`);
  if (new Set(items.map(normalizeTaskText)).size < required) throw new Error('Track 1 proposals are not substantively distinct; regenerate proposals with different behaviour, rules, or interactions.');
  return true;
}

module.exports = { ALLOWED_REPOSITORIES, allowedRepository, validateTrack1Intake, validateTrack1Snapshot, assertDistinctTrack1Proposals };
