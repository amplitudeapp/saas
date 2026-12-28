import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDb, type DbCall } from '@/test-utils/fake-db';


vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/server-auth', () => ({ requireAdmin: vi.fn(async () => undefined) }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }));
vi.mock('@/lib/stripe/server', () => ({ getStripeClient: vi.fn() }));
vi.mock('@/lib/stripe/payment-link', () => ({ createStripePaymentLink: vi.fn(async () => 'https://buy.stripe.com/x') }));

import { createAdminClient } from '@/lib/supabase/admin';
import { getStripeClient } from '@/lib/stripe/server';
import {
  archiveStripeProduct,
  createStripePromoCode,
  deactivateStripePromoCode,
  linkStripeProduct,
} from './stripe-products';

function stripeFake(price: Record<string, unknown>) {
  return {
    products: {
      retrieve: vi.fn(async (id: string) => ({ id, name: 'Amplitude', description: null })),
      update: vi.fn(async () => ({})),
    },
    prices: { retrieve: vi.fn(async (id: string) => ({ id, product: 'prod_1', ...price })) },
    paymentLinks: { update: vi.fn(async () => ({})) },
    coupons: { create: vi.fn(async () => ({ id: 'coupon_1' })) },
    promotionCodes: {
      create: vi.fn(async () => ({ id: 'promo_1', active: true, times_redeemed: 0 })),
      update: vi.fn(async () => ({})),
    },
  };
}

function useDb(respond: (call: DbCall) => { data: unknown; error: { message: string } | null }) {
  const { db, calls } = fakeDb(respond);
  vi.mocked(createAdminClient).mockReturnValue(db as unknown as ReturnType<typeof createAdminClient>);
  return calls;
}

function form(fields: Record<string, string>) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

const MONTHLY = { type: 'recurring', unit_amount: 2490, recurring: { interval: 'month', interval_count: 1 } };
const SIX_MONTHS = { type: 'recurring', unit_amount: 11940, recurring: { interval: 'month', interval_count: 6 } };

let stripe: ReturnType<typeof stripeFake>;

beforeEach(() => {
  vi.clearAllMocks();
  stripe = stripeFake(MONTHLY);
  vi.mocked(getStripeClient).mockImplementation(async () => stripe as never);
});

const upsertOf = (calls: DbCall[]) =>
  calls.find((c) => c.table === 'stripe_products' && c.op === 'upsert')?.payload as Record<string, unknown> | undefined;

describe('linkStripeProduct', () => {
  it('transition: without an account field it links on FR, as today', async () => {
    const calls = useDb((c) => (c.op === 'upsert' ? { data: { id: 'row-1' }, error: null } : { data: null, error: null }));
    await linkStripeProduct(form({ stripe_product_id: 'prod_1', stripe_price_id: 'price_1' }));
    expect(getStripeClient).toHaveBeenCalledWith('fr');
    expect(upsertOf(calls)).toMatchObject({
      stripe_account: 'fr',
      billing_type: 'monthly',
      monthly_price: 24.9,
      stripe_monthly_price_id: 'price_1',
    });
  });

  it('links a UAE 6-month price on the UAE account at its monthly equivalent', async () => {
    stripe = stripeFake(SIX_MONTHS);
    const calls = useDb((c) => (c.op === 'upsert' ? { data: { id: 'row-1' }, error: null } : { data: null, error: null }));
    await linkStripeProduct(
      form({ stripe_account: 'ae', stripe_product_id: 'prod_1', stripe_price_id: 'price_1Up3kt' })
    );
    expect(getStripeClient).toHaveBeenCalledWith('ae');
    expect(upsertOf(calls)).toMatchObject({ stripe_account: 'ae', billing_type: 'monthly', monthly_price: 19.9 });
  });

  it('refuses to move an already linked product to the other account', async () => {
    const calls = useDb((c) =>
      c.op === 'select' ? { data: { id: 'row-1', stripe_account: 'fr' }, error: null } : { data: { id: 'row-1' }, error: null }
    );
    await expect(
      linkStripeProduct(form({ stripe_account: 'ae', stripe_product_id: 'prod_1', stripe_price_id: 'price_1' }))
    ).rejects.toThrow(/fr/i);
    expect(upsertOf(calls)).toBeUndefined();
  });

  it('transition: re-linking an FR product on FR still updates it', async () => {
    const calls = useDb((c) =>
      c.op === 'select' ? { data: { id: 'row-1', stripe_account: 'fr' }, error: null } : { data: { id: 'row-1' }, error: null }
    );
    await linkStripeProduct(form({ stripe_account: 'fr', stripe_product_id: 'prod_1', stripe_price_id: 'price_1' }));
    expect(upsertOf(calls)).toMatchObject({ stripe_account: 'fr' });
  });

  it('rejects an unknown account', async () => {
    useDb(() => ({ data: null, error: null }));
    await expect(
      linkStripeProduct(form({ stripe_account: 'us', stripe_product_id: 'prod_1', stripe_price_id: 'price_1' }))
    ).rejects.toThrow();
    expect(getStripeClient).not.toHaveBeenCalled();
  });
});

describe('product actions use the product row account', () => {
  it.each([
    [null, 'fr'],
    ['fr', 'fr'],
    ['ae', 'ae'],
  ])('archive: row account %s -> %s client', async (rowAccount, expected) => {
    useDb((c) =>
      c.op === 'select'
        ? { data: { stripe_product_id: 'prod_1', stripe_payment_link_id: null, stripe_account: rowAccount }, error: null }
        : { data: null, error: null }
    );
    await archiveStripeProduct('row-1');
    expect(getStripeClient).toHaveBeenCalledWith(expected);
  });

  it.each(['fr', 'ae'])('promo code is created on the %s account of its product', async (account) => {
    const calls = useDb((c) =>
      c.table === 'stripe_products' ? { data: { stripe_account: account }, error: null } : { data: null, error: null }
    );
    await createStripePromoCode(form({ stripe_product_id: 'row-1', code: 'X', discount_value: '10' }));
    expect(getStripeClient).toHaveBeenCalledWith(account);
    expect(calls.find((c) => c.table === 'stripe_promo_codes' && c.op === 'insert')).toBeDefined();
  });

  it.each(['fr', 'ae'])('promo code is deactivated on the %s account of its product', async (account) => {
    useDb((c) =>
      c.table === 'stripe_promo_codes' && c.op === 'select'
        ? { data: { stripe_promotion_code_id: 'promo_1', stripe_product_id: 'row-1' }, error: null }
        : c.table === 'stripe_products'
          ? { data: { stripe_account: account }, error: null }
          : { data: null, error: null }
    );
    await deactivateStripePromoCode('promo-row-1');
    expect(getStripeClient).toHaveBeenCalledWith(account);
  });
});

it('transition: a promo code without a product is deactivated on FR, as today', async () => {
  useDb((c) =>
    c.table === 'stripe_promo_codes' && c.op === 'select'
      ? { data: { stripe_promotion_code_id: 'promo_1', stripe_product_id: null }, error: null }
      : { data: null, error: null }
  );
  await deactivateStripePromoCode('promo-row-1');
  expect(getStripeClient).toHaveBeenCalledWith('fr');
  expect(stripe.promotionCodes.update).toHaveBeenCalledWith('promo_1', { active: false });
});
