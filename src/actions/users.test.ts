import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDb, type DbCall } from '@/test-utils/fake-db';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/server', () => ({ after: vi.fn() }));
vi.mock('@/lib/server-auth', () => ({ requireAdmin: vi.fn(async () => undefined) }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }));
vi.mock('@/lib/stripe/server', () => ({ getStripeClient: vi.fn() }));
vi.mock('@/i18n', () => ({ createTranslator: () => (key: string) => key, getLocale: async () => 'en' }));

import { createAdminClient } from '@/lib/supabase/admin';
import { getStripeClient } from '@/lib/stripe/server';
import { createUser } from './users';

const product = {
  id: 'prod-row-1',
  stripe_product_id: 'prod_1',
  stripe_price_id: 'price_1',
  stripe_monthly_price_id: null,
  stripe_annual_price_id: null,
  billing_type: 'monthly',
  monthly_price: 24.9,
  annual_price: 298,
  active: true,
};

let calls: DbCall[];
const customersCreate = vi.fn(async () => ({ id: 'cus_FR_new' }));

beforeEach(() => {
  vi.clearAllMocks();
  const fake = fakeDb((call) =>
    call.table === 'stripe_products' ? { data: product, error: null } : { data: null, error: null }
  );
  calls = fake.calls;
  const db = {
    ...fake.db,
    auth: { admin: { createUser: vi.fn(async () => ({ data: { user: { id: 'user-1' } }, error: null })) } },
  };
  vi.mocked(createAdminClient).mockReturnValue(db as unknown as ReturnType<typeof createAdminClient>);
  vi.mocked(getStripeClient).mockImplementation(async () => ({ customers: { create: customersCreate } }) as never);
});

function form(fields: Record<string, string>) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

const base = { email: 'member@example.com', password: 'longenough', first_name: 'A', last_name: 'B' };

const premiumCases = [
  ['with a product', { access_type: 'premium', stripe_product_id: 'prod-row-1', subscription_status: 'active', subscription_expires_at: '2027-06-01' }],
  ['without a product', { access_type: 'premium', subscription_status: 'active', subscription_expires_at: '2027-06-01' }],
] as const;

describe('createUser — admin premium grants never create an account-bound Stripe customer (S2)', () => {
  it.each(premiumCases)('premium %s: no Stripe customer and no stripe_customer_id written', async (_name, fields) => {
    const result = await createUser(form({ ...base, ...fields }));
    expect(result).toEqual({ ok: true, userId: 'user-1' });
    expect(customersCreate).not.toHaveBeenCalled();
    expect(getStripeClient).not.toHaveBeenCalled();
    const customerWrites = calls.filter(
      (c) => c.op !== 'select' && c.payload && typeof c.payload === 'object' && 'stripe_customer_id' in c.payload
    );
    expect(customerWrites).toEqual([]);
  });

  it('transition: premium with a product still grants access in profile and subscriptions', async () => {
    await createUser(form({ ...base, ...premiumCases[0][1] }));
    const profileUpdate = calls.find(
      (c) => c.table === 'profiles' && c.op === 'update' && 'subscription_status' in (c.payload as object)
    );
    expect(profileUpdate?.payload).toMatchObject({ subscription_status: 'active', stripe_subscription_id: null });
    const row = calls.find((c) => c.table === 'subscriptions' && c.op === 'upsert');
    expect(row?.payload).toMatchObject({ user_id: 'user-1', status: 'active', stripe_subscription_id: null });
  });

  it('transition: premium without a product still writes the chosen status', async () => {
    await createUser(form({ ...base, ...premiumCases[1][1] }));
    const profileUpdate = calls.find(
      (c) => c.table === 'profiles' && c.op === 'update' && 'subscription_status' in (c.payload as object)
    );
    expect(profileUpdate?.payload).toMatchObject({ subscription_status: 'active' });
  });
});
