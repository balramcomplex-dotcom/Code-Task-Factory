const assert = require('node:assert/strict');
const { calculateDiscountedPrice } = require('./reference-solution');

async function run() {
  const checks = [];
  const check = (name, fn) => { try { fn(); checks.push({ name, passed: true }); } catch (error) { checks.push({ name, passed: false, detail: error.message }); } };
  check('full price is unchanged', () => assert.equal(calculateDiscountedPrice(1299, 0), 1299));
  check('percentage discount rounds cents safely', () => assert.equal(calculateDiscountedPrice(999, 15), 849));
  check('100 percent produces zero', () => assert.equal(calculateDiscountedPrice(500, 100), 0));
  check('negative price is rejected', () => assert.throws(() => calculateDiscountedPrice(-1, 10), /priceInCents/));
  check('out-of-range percentage is rejected', () => assert.throws(() => calculateDiscountedPrice(100, 101), /percent/));
  return { passed: checks.every(check => check.passed), checks };
}

module.exports = { run };
