import type { StripeBillingType } from './product';

export type StripePriceLike = {
  type: string;
  unit_amount: number | null;
  recurring?: { interval: string; interval_count?: number | null } | null;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

export function stripePriceBilling(price: StripePriceLike): {
  billingType: StripeBillingType;
  amount: number;
} {
  if (!price.unit_amount) throw new Error('Price amount is missing on Stripe.');
  const total = price.unit_amount / 100;

  if (price.type === 'one_time') return { billingType: 'lifetime', amount: total };

  const interval = price.recurring?.interval;
  const count = price.recurring?.interval_count || 1;

  if (interval === 'year') return { billingType: 'annual', amount: round2(total / count) };
  if (interval === 'month') {
    if (count % 12 === 0) return { billingType: 'annual', amount: round2(total / (count / 12)) };
    return { billingType: 'monthly', amount: round2(total / count) };
  }
  throw new Error(`Unsupported Stripe billing interval "${interval}".`);
}
