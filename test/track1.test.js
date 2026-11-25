const test = require('node:test');
const assert = require('node:assert/strict');
const { allowedRepository, validateTrack1Intake, validateTrack1Snapshot, assertDistinctTrack1Proposals } = require('../src/track1');

test('Track 1 allowlists the three starter repositories', () => {
  assert.equal(allowedRepository('https://github.com/pallets/click.git').id, 'pallets/click');
  assert.equal(allowedRepository('https://github.com/colinhacks/zod').id, 'colinhacks/zod');
  assert.equal(allowedRepository('https://github.com/open-source-parsers/jsoncpp').id, 'open-source-parsers/jsoncpp');
  assert.equal(allowedRepository('https://github.com/facebook/react'), null);
});

test('Track 1 rejects local paths and short base commits', () => {
  assert.throws(() => validateTrack1Intake({ track: 'track1', local_path: '/tmp/repo' }), /public GitHub starter repositories/);
  assert.throws(() => validateTrack1Snapshot({ sourceUrl: 'https://github.com/pallets/click', language: 'python' }, 'deadbeef'), /full 40-character/);
});

test('Track 1 accepts fewer than five distinct proposals and validates uniqueness', () => {
  const proposals = Array.from({ length: 5 }, (_, index) => ({ title: `Feature ${index + 1}`, summary: `Distinct behaviour ${index + 1}` }));
  assert.equal(assertDistinctTrack1Proposals(proposals), true);
  assert.equal(assertDistinctTrack1Proposals(proposals.slice(0, 4)), true);
  assert.throws(() => assertDistinctTrack1Proposals([...proposals, { title: 'Feature 1', summary: 'Distinct behaviour 1' }]), /not substantively distinct/);
});
