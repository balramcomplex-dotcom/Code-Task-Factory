const test = require('node:test');
const assert = require('node:assert/strict');
const { cancelOrder } = require(process.env.FORGE_SOLUTION_PATH || '../task-solutions/cancellation.js');

test('pending order transitions', () => assert.equal(cancelOrder({ status: 'pending' }).status, 'cancelled'));
test('shipped order is unchanged', () => assert.equal(cancelOrder({ status: 'shipped' }).status, 'shipped'));
test('cancellation restores stock only once', () => {
  const first = cancelOrder({ status: 'pending' });
  const second = cancelOrder(first);
  assert.equal(first.stockRestored, true);
  assert.equal(second.stockRestored, true);
  assert.deepEqual(second, first);
});
