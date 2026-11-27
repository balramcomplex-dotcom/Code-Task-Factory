const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateDiscountedPrice } = require('./src/calculator');

test('baseline calculator preserves full price', () => assert.equal(calculateDiscountedPrice(1299, 0), 1299));
test('baseline calculator rejects invalid price', () => assert.throws(() => calculateDiscountedPrice(-1, 10), /priceInCents/));
