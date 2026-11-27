const test = require('node:test');
const assert = require('node:assert/strict');
const { processPaymentEvent } = require(process.env.FORGE_SOLUTION_PATH || '../task-solutions/webhook.js');

test('first event is applied', () => assert.equal(processPaymentEvent({ seen: [], balance: 0 }, { id: 'evt-1', amount: 100 }).balance, 100));
test('duplicate event is ignored', () => assert.equal(processPaymentEvent(processPaymentEvent({ seen: [], balance: 0 }, { id: 'evt-1', amount: 100 }), { id: 'evt-1', amount: 100 }).balance, 100));
test('different event is applied', () => assert.equal(processPaymentEvent({ seen: ['evt-1'], balance: 100 }, { id: 'evt-2', amount: 50 }).balance, 150));
