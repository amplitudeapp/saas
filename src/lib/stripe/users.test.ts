import { describe, expect, it } from 'vitest';
import { fakeDb } from '@/test-utils/fake-db';
import { grantAdminPremiumAccess } from './users';

type Db = Parameters<typeof grantAdminPremiumAccess>[0];

const product = (billing_type: string) => ({
  id: 'prod-row-1',
  stripe_product_id: 'prod_1',
  stripe_price_id: 'price_1',
  stripe_monthly_price_id: null,
  stripe_annual_price_id: null,
  billing_type,
  monthly_price: 24.9,
  annual_price: 298,
});

let grantCalls: { op: string; payload?: unknown }[] = [];

async function grant(billingType: string, plan: 'monthly' | 'annual') {
  const { db, calls } = fakeDb((call) =>
    call.table === 'stripe_products' ? { data: product(billingType), error: null } : { data: null, error: null }
  );
  await grantAdminPremiumAccess(db as unknown as Db, {
    userId: 'user-1',
    email: 'a@example.com',
    firstName: '',
    lastName: '',
    stripeProductId: 'prod-row-1',
    plan,
    expiresAt: '2027-06-01T00:00:00.000Z',
  });
  const profileUpdate = calls.find((c) => c.table === 'profiles' && c.op === 'update');
  grantCalls = calls;
  return profileUpdate?.payload as Record<string, unknown>;
}

describe('grantAdminPremiumAccess', () => {
  it('transition: a lifetime grant clears the Stripe subscription id', async () => {
    const payload = await grant('lifetime', 'annual');
    expect(payload).toMatchObject({ subscription_plan: 'lifetime', stripe_subscription_id: null });
  });

  it.each([
    ['monthly', 'monthly'],
    ['annual', 'annual'],
    ['annual', 'monthly'],
  ] as const)(
    'a %s offer granted as %s never keeps a billed subscription id (reconcile treats it as an admin grant)',
    async (billingType, plan) => {
      const payload = await grant(billingType, plan);
      expect(payload).toHaveProperty('stripe_subscription_id', null);
      expect(payload).toMatchObject({ subscription_status: 'active' });
    }
  );

  it.each(['monthly', 'annual', 'lifetime'])(
    'a %s grant never writes a stripe_customer_id (S2)',
    async (billingType) => {
      await grant(billingType, 'monthly');
      const writes = grantCalls.filter((c) => c.op !== 'select');
      expect(writes.length).toBeGreaterThan(0);
      for (const write of writes) expect(write.payload).not.toHaveProperty('stripe_customer_id');
    }
  );
});
