import { describe, expect, it } from 'vitest';
import { stripePriceBilling } from './billing';

const recurring = (interval: string, interval_count: number, unit_amount: number) => ({
  type: 'recurring',
  unit_amount,
  recurring: { interval, interval_count },
});

describe('stripePriceBilling', () => {
  it('keeps a plain monthly price as monthly', () => {
    expect(stripePriceBilling(recurring('month', 1, 2490))).toEqual({
      billingType: 'monthly',
      amount: 24.9,
    });
  });

  it('keeps a plain yearly price as annual', () => {
    expect(stripePriceBilling(recurring('year', 1, 29800))).toEqual({
      billingType: 'annual',
      amount: 298,
    });
  });

  it('maps a one-time price to lifetime', () => {
    expect(stripePriceBilling({ type: 'one_time', unit_amount: 49900, recurring: null })).toEqual({
      billingType: 'lifetime',
      amount: 499,
    });
  });

  it('stores the 6-month UAE price as a monthly equivalent, not 119.40 per month', () => {
    expect(stripePriceBilling(recurring('month', 6, 11940))).toEqual({
      billingType: 'monthly',
      amount: 19.9,
    });
  });

  it('treats a 12-month interval as annual', () => {
    expect(stripePriceBilling(recurring('month', 12, 29800))).toEqual({
      billingType: 'annual',
      amount: 298,
    });
  });

  it('treats a missing interval_count as 1 (older API objects)', () => {
    expect(
      stripePriceBilling({ type: 'recurring', unit_amount: 2490, recurring: { interval: 'month' } })
    ).toEqual({ billingType: 'monthly', amount: 24.9 });
  });

  it.each([
    [1, 2490],
    [2, 4980],
    [3, 7470],
    [6, 11940],
    [12, 29800],
    [24, 59600],
  ])('never stores a monthly amount above the per-month price (count=%i)', (count, cents) => {
    const result = stripePriceBilling(recurring('month', count, cents));
    if (result.billingType === 'monthly') {
      expect(result.amount).toBeLessThanOrEqual(cents / 100);
      expect(result.amount * count).toBeCloseTo(cents / 100, 1);
    } else {
      expect(result.amount * (count / 12)).toBeCloseTo(cents / 100, 1);
    }
  });

  it.each(['week', 'day'])('refuses %s intervals the app cannot display', (interval) => {
    expect(() => stripePriceBilling(recurring(interval, 1, 500))).toThrow();
  });

  it('refuses a price without an amount', () => {
    expect(() =>
      stripePriceBilling({ type: 'recurring', unit_amount: null, recurring: { interval: 'month' } })
    ).toThrow();
  });
});
