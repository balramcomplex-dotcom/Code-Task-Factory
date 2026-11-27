function isVoucherEligible(voucher, subtotal) { return Boolean(voucher) && subtotal >= voucher.minimumOrder; }
module.exports = { isVoucherEligible };
