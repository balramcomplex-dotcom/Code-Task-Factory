const path = require('node:path');

function slug(value) { return String(value || 'opportunity').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 42); }

function fallbackProposals(repo) {
  const sourceFiles = (repo.files || []).filter(file => /^(src|lib|app)\//.test(file) && /\.(js|ts|py|go|java|rb)$/.test(file));
  const focus = sourceFiles[0] || 'the repository entry points';
  return [{
    id: `proposal-${slug(path.basename(focus, path.extname(focus)))}`,
    family: 'repository-improvement',
    difficulty: 'medium',
    title: `Strengthen ${path.basename(focus, path.extname(focus))} behavior`,
    summary: `Add a focused, observable behavior improvement around ${focus}, preserving the repository's existing public contract.`,
    requirements: [`Inspect the current behavior in ${focus}`, 'Add the smallest compatible implementation change', 'Preserve existing behavior outside the requested case'],
    checks: ['Existing tests remain green', 'The new behavior is covered by an independent test', 'Invalid input or edge behavior is explicit'],
    rationale: `Derived from the repository snapshot and its primary source file: ${focus}.`,
    sourceFiles
  }];
}

function normalizeProposals(output, repo) {
  const raw = Array.isArray(output?.proposals) ? output.proposals : [];
  const proposals = raw.map((item, index) => ({
    id: item.id || `proposal-${index + 1}-${slug(item.title)}`,
    family: item.family || 'repository-improvement',
    difficulty: ['easy', 'medium', 'hard'].includes(String(item.difficulty).toLowerCase()) ? String(item.difficulty).toLowerCase() : 'medium',
    title: item.title || `Repository improvement ${index + 1}`,
    summary: item.summary || item.description || 'A repository-specific improvement proposed from the inspected snapshot.',
    requirements: Array.isArray(item.requirements) ? item.requirements : [],
    checks: Array.isArray(item.acceptanceCriteria) ? item.acceptanceCriteria : Array.isArray(item.checks) ? item.checks : [],
    rationale: item.rationale || 'Proposed from the repository context supplied to the planning agent.',
    sourceFiles: Array.isArray(item.sourceFiles) ? item.sourceFiles : []
  })).filter(item => item.title && item.summary);
  return proposals.length ? proposals : fallbackProposals(repo);
}

module.exports = { fallbackProposals, normalizeProposals };
