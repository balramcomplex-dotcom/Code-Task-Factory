const test = require('node:test');
const assert = require('node:assert/strict');
const { appendInventoryAudit } = require(process.env.FORGE_SOLUTION_PATH || '../task-solutions/audit.js');

test('audit entry is created', () => assert.equal(appendInventoryAudit([{ delta: 2 }], { delta: -2, actor: 'system' }).length, 2));
test('quantity delta is exact', () => assert.equal(appendInventoryAudit([{ delta: 2 }], { delta: -2 }).at(-1).delta, -2));
test('history is append-only', () => {
  const history = [{ delta: 2 }];
  const result = appendInventoryAudit(history, { delta: -2 });
  assert.equal(result.length, history.length + 1);
  assert.equal(history.length, 1);
});
