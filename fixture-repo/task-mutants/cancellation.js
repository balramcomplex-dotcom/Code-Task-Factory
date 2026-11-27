function cancelOrder(order) { return { ...order, status: 'cancelled', stockRestored: true }; }
module.exports = { cancelOrder };
