import { describe, expect, it, vi } from 'vitest';
import { fakeDb } from '@/test-utils/fake-db';
import { STRIPE_ACCOUNTS, STRIPE_ACCOUNT_IDS, type StripeAccount } from './accounts';
import { deleteStripeKey, saveStripeKey, type SettingsDb } from './settings-key';

const NOW = '2026-12-28T12:00:00.000Z';

function setup(accountIdForKey: (key: string) => Promise<string>) {
  const { db, calls } = fakeDb();
  const deps = {
    db: db as unknown as SettingsDb,
    encrypt: (v: string) => `enc(${v})`,
    accountIdForKey: vi.fn(accountIdForKey),
  };
  return { deps, calls };
}

describe('saveStripeKey — transition: FR slot behaves as today', () => {
  it('encrypts and upserts the FR key into stripe_secret_key', async () => {
    const t = setup(async () => STRIPE_ACCOUNT_IDS.fr);
    const result = await saveStripeKey(t.deps, 'fr', '  sk_live_fr123  ', NOW);
    expect(result).toEqual({ ok: true });
    expect(t.calls).toEqual([
      {
        table: 'app_settings',
        op: 'upsert',
        payload: { key: 'stripe_secret_key', value: 'enc(sk_live_fr123)', updated_at: NOW },
        filters: [],
      },
    ]);
  });

  it.each(['', 'pk_live_abc', 'rk_live_abc', 'whsec_abc', 'sk_abc'])(
    'rejects %j without touching Stripe or the database',
    async (raw) => {
      const t = setup(async () => STRIPE_ACCOUNT_IDS.fr);
      expect(await saveStripeKey(t.deps, 'fr', raw, NOW)).toEqual({ ok: false, reason: 'invalid_key' });
      expect(t.deps.accountIdForKey).not.toHaveBeenCalled();
      expect(t.calls).toEqual([]);
    }
  );
});

describe('saveStripeKey — UAE slot', () => {
  it('stores the UAE key in its own row', async () => {
    const t = setup(async () => STRIPE_ACCOUNT_IDS.ae);
    expect(await saveStripeKey(t.deps, 'ae', 'sk_live_ae123', NOW)).toEqual({ ok: true });
    expect(t.calls.map((c) => (c.payload as { key: string }).key)).toEqual(['stripe_secret_key_ae']);
  });

  it('reports an unreachable key instead of saving it', async () => {
    const t = setup(async () => Promise.reject(new Error('Invalid API Key provided')));
    expect(await saveStripeKey(t.deps, 'ae', 'sk_live_bad', NOW)).toEqual({
      ok: false,
      reason: 'unreachable',
      message: 'Invalid API Key provided',
    });
    expect(t.calls).toEqual([]);
  });

  it('reports a database error', async () => {
    const { db } = fakeDb(() => ({ data: null, error: { message: 'denied' } }));
    const deps = { db: db as unknown as SettingsDb, encrypt: (v: string) => v, accountIdForKey: async () => STRIPE_ACCOUNT_IDS.ae };
    expect(await saveStripeKey(deps, 'ae', 'sk_live_ae', NOW)).toEqual({
      ok: false,
      reason: 'db_error',
      message: 'denied',
    });
  });
});

const pairs = STRIPE_ACCOUNTS.flatMap((slot) =>
  [...STRIPE_ACCOUNTS, 'acct_someone_else'].map((owner) => [slot, owner] as const)
);

describe('saveStripeKey — property: a slot only ever holds its own account key', () => {
  it.each(pairs)('slot=%s, key owned by %s', async (slot, owner) => {
    const ownerId = owner in STRIPE_ACCOUNT_IDS ? STRIPE_ACCOUNT_IDS[owner as StripeAccount] : owner;
    const t = setup(async () => ownerId);
    const result = await saveStripeKey(t.deps, slot, 'sk_live_x', NOW);
    const writtenKeys = t.calls.map((c) => (c.payload as { key: string }).key);

    if (owner === slot) {
      expect(result).toEqual({ ok: true });
      expect(writtenKeys).toEqual([slot === 'fr' ? 'stripe_secret_key' : 'stripe_secret_key_ae']);
    } else {
      expect(result).toEqual({ ok: false, reason: 'wrong_account' });
      expect(writtenKeys).toEqual([]);
    }
  });
});

describe('deleteStripeKey', () => {
  it.each(STRIPE_ACCOUNTS)('only deletes the %s row', async (account) => {
    const { db, calls } = fakeDb();
    await deleteStripeKey(db as unknown as SettingsDb, account);
    expect(calls).toEqual([
      {
        table: 'app_settings',
        op: 'delete',
        payload: undefined,
        filters: [['key', account === 'fr' ? 'stripe_secret_key' : 'stripe_secret_key_ae']],
      },
    ]);
  });
});
