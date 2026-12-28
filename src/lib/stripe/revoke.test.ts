import { describe, expect, it, vi } from 'vitest';
import { fakeDb, type DbCall } from '@/test-utils/fake-db';
import { StripeNotConfiguredError, type StripeAccount } from './accounts';
import { revokeStripeSubscription, type RevokeDb, type StripeClientFor } from './revoke';

const NOW = '2026-12-28T12:00:00.000Z';

type StripeStubs = {
  cancel?: (id: string) => Promise<unknown>;
  retrieve?: (id: string) => Promise<{ status: string }>;
};

function setup(
  profile: Record<string, unknown> | null,
  stripe: StripeStubs = {},
  byAccount: Partial<Record<StripeAccount, StripeStubs | 'unconfigured'>> = {}
) {
  const { db, calls } = fakeDb((call: DbCall) =>
    call.table === 'profiles' && call.op === 'select'
      ? { data: profile, error: null }
      : { data: null, error: null }
  );
  const clientFor = (stubs: StripeStubs) => ({
    cancel: vi.fn(stubs.cancel ?? (async () => ({ status: 'canceled' }))),
    retrieve: vi.fn(stubs.retrieve ?? (async () => ({ status: 'active' }))),
  });
  const shared = clientFor(stripe);
  const perAccount: Partial<Record<StripeAccount, ReturnType<typeof clientFor>>> = {};
  for (const [account, stubs] of Object.entries(byAccount)) {
    if (stubs !== 'unconfigured') perAccount[account as StripeAccount] = clientFor(stubs);
  }
  const { cancel, retrieve } = shared;
  const getClient = vi.fn(async (account: StripeAccount) => {
    if (byAccount[account] === 'unconfigured') {
      throw new StripeNotConfiguredError(account);
    }
    return { subscriptions: perAccount[account] ?? shared };
  });
  const run = () =>
    revokeStripeSubscription(
      db as unknown as RevokeDb,
      getClient as unknown as StripeClientFor,
      'user-1',
      NOW
    );
  const writes = () => calls.filter((c) => c.op !== 'select');
  return { run, calls, writes, cancel, retrieve, getClient, perAccount };
}

const stripeError = (code: string, message = code) => Object.assign(new Error(message), { code });

describe('revokeStripeSubscription — transition: FR behaviour kept', () => {
  it('cancels an FR subscription with the FR client, then frees the profile and closes rows', async () => {
    const t = setup({ stripe_subscription_id: 'sub_fr_1', stripe_account: 'fr' });
    await t.run();

    expect(t.getClient).toHaveBeenCalledWith('fr');
    expect(t.cancel).toHaveBeenCalledWith('sub_fr_1');
    expect(t.writes()).toEqual([
      {
        table: 'profiles',
        op: 'update',
        payload: {
          subscription_status: 'none',
          subscription_expires_at: null,
          stripe_subscription_id: null,
          updated_at: NOW,
        },
        filters: [['id', 'user-1']],
      },
      {
        table: 'subscriptions',
        op: 'update',
        payload: { status: 'cancelled', cancelled_at: NOW, expires_at: NOW },
        filters: [['user_id', 'user-1']],
      },
    ]);
  });

  it('treats a profile without stripe_account as FR', async () => {
    const t = setup({ stripe_subscription_id: 'sub_fr_1', stripe_account: null });
    await t.run();
    expect(t.getClient).toHaveBeenCalledWith('fr');
    expect(t.writes()).toHaveLength(2);
  });

  it('skips Stripe entirely when the profile has no subscription (admin grant, lifetime)', async () => {
    const t = setup({ stripe_subscription_id: null, stripe_account: 'fr' });
    await t.run();
    expect(t.getClient).not.toHaveBeenCalled();
    expect(t.writes()).toHaveLength(2);
  });
});

describe('revokeStripeSubscription — dual account', () => {
  it('cancels a migrated member on the UAE account', async () => {
    const t = setup({ stripe_subscription_id: 'sub_ae_1', stripe_account: 'ae' });
    await t.run();
    expect(t.getClient).toHaveBeenCalledWith('ae');
    expect(t.getClient).not.toHaveBeenCalledWith('fr');
    expect(t.cancel).toHaveBeenCalledWith('sub_ae_1');
  });

  it('throws and leaves the profile untouched when the cancel fails', async () => {
    const t = setup(
      { stripe_subscription_id: 'sub_fr_1', stripe_account: 'fr' },
      { cancel: async () => Promise.reject(stripeError('api_error', 'Stripe is down')) }
    );
    await expect(t.run()).rejects.toThrow('Stripe is down');
    expect(t.writes()).toEqual([]);
  });

  it('throws and leaves the profile untouched when the account key is not configured', async () => {
    const t = setup({ stripe_subscription_id: 'sub_ae_1', stripe_account: 'ae' });
    t.getClient.mockRejectedValueOnce(new Error('Stripe is not connected.'));
    await expect(t.run()).rejects.toThrow('Stripe is not connected.');
    expect(t.writes()).toEqual([]);
  });

  it('frees the profile when the subscription no longer exists on that account', async () => {
    const t = setup(
      { stripe_subscription_id: 'sub_fr_1', stripe_account: 'fr' },
      { cancel: async () => Promise.reject(stripeError('resource_missing')) },
      { ae: 'unconfigured' }
    );
    await t.run();
    expect(t.writes()).toHaveLength(2);
  });

  it('cancels on FR when an ae profile holds an FR subscription id (F1)', async () => {
    const t = setup(
      { stripe_subscription_id: 'sub_fr_live', stripe_account: 'ae' },
      {},
      {
        ae: { cancel: async () => Promise.reject(stripeError('resource_missing')) },
        fr: { retrieve: async () => ({ status: 'active' }) },
      }
    );
    await t.run();
    expect(t.getClient).toHaveBeenCalledWith('ae');
    expect(t.getClient).toHaveBeenCalledWith('fr');
    expect(t.perAccount.fr!.cancel).toHaveBeenCalledWith('sub_fr_live');
    expect(t.writes()).toHaveLength(2);
  });

  it('throws and keeps the profile when the sub lives on the other account and cannot be cancelled there', async () => {
    const t = setup(
      { stripe_subscription_id: 'sub_fr_live', stripe_account: 'ae' },
      {},
      {
        ae: { cancel: async () => Promise.reject(stripeError('resource_missing')) },
        fr: {
          cancel: async () => Promise.reject(stripeError('api_error', 'FR down')),
          retrieve: async () => ({ status: 'active' }),
        },
      }
    );
    await expect(t.run()).rejects.toThrow('FR down');
    expect(t.writes()).toEqual([]);
  });

  it('frees the profile when the subscription is missing on both accounts', async () => {
    const missing = { cancel: async () => Promise.reject(stripeError('resource_missing')) };
    const t = setup(
      { stripe_subscription_id: 'sub_gone', stripe_account: 'ae' },
      {},
      { ae: missing, fr: missing }
    );
    await t.run();
    expect(t.writes()).toHaveLength(2);
  });

  it('frees an incomplete_expired subscription that Stripe refuses to cancel (F2)', async () => {
    const t = setup(
      { stripe_subscription_id: 'sub_X', stripe_account: 'fr' },
      {
        cancel: async () => Promise.reject(stripeError('invalid_request_error')),
        retrieve: async () => ({ status: 'incomplete_expired' }),
      }
    );
    await t.run();
    expect(t.writes()).toHaveLength(2);
  });

  it('frees the profile when the subscription was already canceled', async () => {
    const t = setup(
      { stripe_subscription_id: 'sub_fr_1', stripe_account: 'fr' },
      {
        cancel: async () => Promise.reject(stripeError('invalid_request_error')),
        retrieve: async () => ({ status: 'canceled' }),
      }
    );
    await t.run();
    expect(t.writes()).toHaveLength(2);
  });

  it('throws when the profile cannot be read', async () => {
    const { db, calls } = fakeDb((call) =>
      call.op === 'select' ? { data: null, error: { message: 'boom' } } : { data: null, error: null }
    );
    const getClient = vi.fn();
    await expect(
      revokeStripeSubscription(
        db as unknown as RevokeDb,
        getClient as unknown as StripeClientFor,
        'user-1',
        NOW
      )
    ).rejects.toThrow('boom');
    expect(getClient).not.toHaveBeenCalled();
    expect(calls.filter((c) => c.op !== 'select')).toEqual([]);
  });

  const otherClientFailures = [
    ['decrypt mismatch', new Error('Unsupported state or unable to authenticate data')],
    ['app_settings read error', new Error('connection reset')],
  ] as const;

  it.each(otherClientFailures)(
    'keeps the profile when the other account client fails to build (%s) (F1-residual)',
    async (_name, failure) => {
      const t = setup(
        { stripe_subscription_id: 'sub_fr_live', stripe_account: 'ae' },
        {},
        { ae: { cancel: async () => Promise.reject(stripeError('resource_missing')) } }
      );
      t.getClient.mockImplementation(async (account: StripeAccount) => {
        if (account === 'fr') throw failure;
        return { subscriptions: t.perAccount.ae! };
      });
      await expect(t.run()).rejects.toThrow(failure.message);
      expect(t.writes()).toEqual([]);
    }
  );

  const accounts: StripeAccount[] = ['fr', 'ae'];
  const outcomes = [
    { name: 'success', cancel: async () => ({ status: 'canceled' }), status: 'active', freed: true },
    { name: 'resource_missing', cancel: async () => Promise.reject(stripeError('resource_missing')), status: 'active', freed: true },
    { name: 'error, already canceled', cancel: async () => Promise.reject(stripeError('invalid_request_error')), status: 'canceled', freed: true },
    { name: 'error, incomplete_expired', cancel: async () => Promise.reject(stripeError('invalid_request_error')), status: 'incomplete_expired', freed: true },
    { name: 'error, incomplete', cancel: async () => Promise.reject(stripeError('invalid_request_error')), status: 'incomplete', freed: false },
    { name: 'error, unpaid', cancel: async () => Promise.reject(stripeError('invalid_request_error')), status: 'unpaid', freed: false },
    { name: 'error, trialing', cancel: async () => Promise.reject(stripeError('invalid_request_error')), status: 'trialing', freed: false },
    { name: 'error, still active', cancel: async () => Promise.reject(stripeError('invalid_request_error')), status: 'active', freed: false },
    { name: 'error, past_due', cancel: async () => Promise.reject(stripeError('api_error')), status: 'past_due', freed: false },
    { name: 'card error', cancel: async () => Promise.reject(stripeError('card_declined')), status: 'active', freed: false },
  ];

  it.each(accounts.flatMap((account) => outcomes.map((o) => [account, o.name, o] as const)))(
    'account=%s cancel=%s: profile is freed only when Stripe no longer bills',
    async (account, _name, outcome) => {
      const other: StripeAccount = account === 'fr' ? 'ae' : 'fr';
      const t = setup(
        { stripe_subscription_id: `sub_${account}`, stripe_account: account },
        { cancel: outcome.cancel, retrieve: async () => ({ status: outcome.status }) },
        { [other]: 'unconfigured' }
      );
      if (outcome.freed) await t.run();
      else await expect(t.run()).rejects.toThrow();
      expect(t.cancel).toHaveBeenCalledWith(`sub_${account}`);
      expect(t.writes().length > 0).toBe(outcome.freed);
    }
  );

  const otherOutcomes = [
    { name: 'other: cancel ok', stubs: {}, freed: true },
    { name: 'other: missing too', stubs: { cancel: async () => Promise.reject(stripeError('resource_missing')) }, freed: true },
    { name: 'other: already canceled', stubs: { cancel: async () => Promise.reject(stripeError('invalid_request_error')), retrieve: async () => ({ status: 'canceled' }) }, freed: true },
    { name: 'other: still active, cancel fails', stubs: { cancel: async () => Promise.reject(stripeError('api_error')), retrieve: async () => ({ status: 'active' }) }, freed: false },
    { name: 'other: unconfigured', stubs: 'unconfigured' as const, freed: true },
  ];

  it.each(accounts.flatMap((account) => otherOutcomes.map((o) => [account, o.name, o] as const)))(
    'account=%s, sub missing there, %s: a sub that still bills on the other account is never left running',
    async (account, _name, outcome) => {
      const other: StripeAccount = account === 'fr' ? 'ae' : 'fr';
      const t = setup(
        { stripe_subscription_id: 'sub_elsewhere', stripe_account: account },
        {},
        {
          [account]: { cancel: async () => Promise.reject(stripeError('resource_missing')) },
          [other]: outcome.stubs,
        }
      );
      if (outcome.freed) await t.run();
      else await expect(t.run()).rejects.toThrow();
      expect(t.writes().length > 0).toBe(outcome.freed);
      if (outcome.stubs !== 'unconfigured') {
        expect(t.perAccount[other]!.cancel).toHaveBeenCalledWith('sub_elsewhere');
      }
    }
  );
});
