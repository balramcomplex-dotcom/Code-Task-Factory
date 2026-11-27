function processPaymentEvent(state, event) { if (state.seen.includes(event.id)) return state; return { seen: [...state.seen, event.id], balance: state.balance + event.amount }; }
module.exports = { processPaymentEvent };
