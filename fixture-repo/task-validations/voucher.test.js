const test = require('node:test');
const assert = require('node:assert/strict');
const { isVoucherEligible } = require(process.env.FORGE_SOLUTION_PATH || '../task-solutions/voucher.js');

test('valid voucher is accepted', () => assert.equal(isVoucherEligible({ expiry: new Date('2030-01-01'), minimumOrder: 500 }, 750, new Date('2029-01-01')), true));
test('expired voucher is rejected', () => assert.equal(isVoucherEligible({ expiry: new Date('2030-01-01'), minimumOrder: 500 }, 750, new Date('2031-01-01')), false));
test('minimum order is enforced', () => assert.equal(isVoucherEligible({ expiry: new Date('2030-01-01'), minimumOrder: 500 }, 400, new Date('2029-01-01')), false));
