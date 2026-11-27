function appendInventoryAudit(history, entry) { return history.map(item => ({ ...item, ...entry })); }
module.exports = { appendInventoryAudit };
