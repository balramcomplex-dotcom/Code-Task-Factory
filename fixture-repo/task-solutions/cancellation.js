function cancelOrder(order) {
  if (order.status === 'shipped') return { ...order };
  if (order.status === 'cancelled') return { ...order };
  return { ...order, status: 'cancelled', stockRestored: true };
}
module.exports = { cancelOrder };
