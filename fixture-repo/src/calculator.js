function calculateDiscountedPrice(priceInCents, percent) {
  if (!Number.isInteger(priceInCents) || priceInCents < 0) throw new TypeError('priceInCents must be a non-negative integer');
  if (typeof percent !== 'number' || percent < 0 || percent > 100) throw new RangeError('percent must be between 0 and 100');
  return Math.round(priceInCents * (100 - percent) / 100);
}

module.exports = { calculateDiscountedPrice };
