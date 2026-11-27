function isVoucherEligible(voucher, subtotal, now = new Date()) {
  if (!voucher || voucher.expiry <= now) return false;
  return subtotal >= voucher.minimumOrder;
}
module.exports = { isVoucherEligible };
