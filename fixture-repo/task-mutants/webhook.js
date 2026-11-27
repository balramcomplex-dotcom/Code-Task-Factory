function processPaymentEvent(state, event) { return { seen: [...state.seen, event.id], balance: state.balance + event.amount }; }
module.exports = { processPaymentEvent };
