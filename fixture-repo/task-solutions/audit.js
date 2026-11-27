function appendInventoryAudit(history, entry) { return [...history, { ...entry, recordedAt: entry.recordedAt || 'fixture-time' }]; }
module.exports = { appendInventoryAudit };
