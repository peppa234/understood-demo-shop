import { badRequest } from '../shared/errors.js';

export const TAX_RATE = 0.2;
export const MAX_QUANTITY = 50;

// Discount codes. Amounts are in cents.
export const DISCOUNTS = {
  WELCOME10: { type: 'percent', value: 10 },
  FLAT500: { type: 'fixed', value: 500, minSubtotalCents: 2000 },
};

export function validateItems(items) {
  if (!Array.isArray(items) || items.length === 0) throw badRequest('no_items', 'An order needs at least one item');
  for (const item of items) {
    if (typeof item.sku !== 'string' || !item.sku) throw badRequest('invalid_item', 'Every item needs a sku');
    if (!Number.isInteger(item.unitPriceCents) || item.unitPriceCents <= 0) {
      throw badRequest('invalid_item', `Invalid price for ${item.sku}`);
    }
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > MAX_QUANTITY) {
      throw badRequest('invalid_item', `Quantity for ${item.sku} must be 1..${MAX_QUANTITY}`);
    }
  }
}

export function discountFor(code, subtotalCents) {
  if (!code) return 0;
  const discount = DISCOUNTS[code.toUpperCase()];
  if (!discount) throw badRequest('unknown_discount', `Unknown discount code ${code}`);
  if (subtotalCents < (discount.minSubtotalCents ?? 0)) {
    throw badRequest('discount_not_applicable', `${code} needs a subtotal of at least ${discount.minSubtotalCents} cents`);
  }
  const amount = discount.type === 'percent' ? Math.round((subtotalCents * discount.value) / 100) : discount.value;
  return Math.min(amount, subtotalCents);
}

// Tax applies after the discount. All rounding is to whole cents.
export function priceOrder(items, discountCode) {
  validateItems(items);
  const subtotalCents = items.reduce((sum, i) => sum + i.unitPriceCents * i.quantity, 0);
  const discountCents = discountFor(discountCode, subtotalCents);
  const taxCents = Math.round((subtotalCents - discountCents) * TAX_RATE);
  return { subtotalCents, discountCents, taxCents, totalCents: subtotalCents - discountCents + taxCents };
}
