import { describe, expect, it, vi } from 'vitest';
import { fakeDb, type DbCall } from '@/test-utils/fake-db';
import { StripeNotConfiguredError, type StripeAccount } from './accounts';
import {
  revokeStripeSubscription,
  subscriptionIdsToCancel,
  type RevokeDb,
  type StripeClientFor,
} from './revoke';

const NOW = '2026-12-28T12:00:00.000Z';

type ListedSub = { id: string; status: string };
type ListResult = { data: ListedSub[]; has_more: boolean };

type StripeStubs = {
  cancel?: (id: string) => Promise<unknown>;
  retrieve?: (id: string) => Promise<{ status: string }>;
  list?: (params: Record<string, unknown>) => Promise<ListResult>;
  customers?: (params: Record<string, unknown>) => Promise<{ data: { id: string }[]; has_more: boolean }>;
  search?: (
    params: Record<string, unknown>
  ) => Promise<{ data: { id: string }[]; has_more: boolean; next_page?: string | null }>;
};

const rowsMatching = (rows: Record<string, unknown>[], call: DbCall) => {
  const statusFilter = call.filters.find(([col]) => col === 'status');
  if (!statusFilter) return rows;
  const allowed = statusFilter[1];
  return rows.filter((row) =>
    Array.isArray(allowed) ? allowed.includes(row.status ?? 'active') : row.status === allowed
  );
};

function setup(
  profile: Record<string, unknown> | null,
  stripe: StripeStubs = {},
  byAccount: Partial<Record<StripeAccount, StripeStubs | 'unconfigured'>> = {},
  rows: Record<string, unknown>[] = []
) {
  const { db, calls } = fakeDb((call: DbCall) => {
    if (call.op !== 'select') return { data: null, error: null };
    if (call.table === 'profiles') return { data: profile, error: null };
    if (call.table === 'subscriptions') return { data: rowsMatching(rows, call), error: null };
    return { data: null, error: null };
  });
  const clientFor = (stubs: StripeStubs) => ({
    cancel: vi.fn(stubs.cancel ?? (async () => ({ status: 'canceled' }))),
    retrieve: vi.fn(stubs.retrieve ?? (async () => ({ status: 'active' }))),
    list: vi.fn(stubs.list ?? (async () => ({ data: [], has_more: false }))),
    customersList: vi.fn(stubs.customers ?? (async () => ({ data: [], has_more: false }))),
    customersSearch: vi.fn(stubs.search ?? (async () => ({ data: [], has_more: false, next_page: null }))),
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
    return asStripe(perAccount[account] ?? shared);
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

type FakeClient = {
  customersList: (...args: never[]) => unknown;
  customersSearch: (...args: never[]) => unknown;
};
function asStripe<T extends FakeClient>(client: T) {
  return { subscriptions: client, customers: { list: client.customersList, search: client.customersSearch } };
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
        return asStripe(t.perAccount.ae!);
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

describe('revokeStripeSubscription — subs held only by subscriptions rows (S1)', () => {
  it('cancels a leftover FR sub of an ae profile whose stripe_subscription_id is null, before writing anything', async () => {
    const order: string[] = [];
    const t = setup(
      { stripe_subscription_id: null, stripe_account: 'ae' },
      {},
      {
        ae: { cancel: async () => Promise.reject(stripeError('resource_missing')) },
        fr: {
          cancel: async (id) => {
            order.push(`cancel:${id}`);
            return { status: 'canceled' };
          },
        },
      },
      [{ stripe_subscription_id: 'sub_FR' }]
    );
    await t.run();
    expect(t.perAccount.fr!.cancel).toHaveBeenCalledWith('sub_FR');
    expect(t.writes()).toHaveLength(2);
    const firstWrite = t.calls.findIndex((c) => c.op !== 'select');
    const rowsRead = t.calls.findIndex((c) => c.table === 'subscriptions' && c.op === 'select');
    expect(rowsRead).toBeGreaterThanOrEqual(0);
    expect(rowsRead).toBeLessThan(firstWrite);
    expect(order).toEqual(['cancel:sub_FR']);
  });

  it('reads every row of the member, whatever its status', async () => {
    const t = setup({ stripe_subscription_id: null, stripe_account: 'ae' }, {}, {}, []);
    await t.run();
    const read = t.calls.find((c) => c.table === 'subscriptions' && c.op === 'select');
    expect(read?.filters).toEqual([['user_id', 'user-1']]);
  });

  it('cancels both the profile sub and a different sub held by a row', async () => {
    const t = setup(
      { stripe_subscription_id: 'sub_AE', stripe_account: 'ae' },
      {},
      {
        ae: {
          cancel: async (id) =>
            id === 'sub_AE' ? { status: 'canceled' } : Promise.reject(stripeError('resource_missing')),
        },
        fr: {},
      },
      [{ stripe_subscription_id: 'sub_AE' }, { stripe_subscription_id: 'sub_FR' }, { stripe_subscription_id: null }]
    );
    await t.run();
    expect(t.perAccount.ae!.cancel).toHaveBeenCalledWith('sub_AE');
    expect(t.perAccount.ae!.cancel).toHaveBeenCalledTimes(2);
    expect(t.perAccount.fr!.cancel).toHaveBeenCalledWith('sub_FR');
    expect(t.perAccount.fr!.cancel).not.toHaveBeenCalledWith('sub_AE');
    expect(t.writes()).toHaveLength(2);
  });

  it('throws and frees nothing when a row sub still bills and cannot be cancelled', async () => {
    const t = setup(
      { stripe_subscription_id: null, stripe_account: 'ae' },
      {},
      {
        ae: { cancel: async () => Promise.reject(stripeError('resource_missing')) },
        fr: {
          cancel: async () => Promise.reject(stripeError('api_error', 'FR down')),
          retrieve: async () => ({ status: 'active' }),
        },
      },
      [{ stripe_subscription_id: 'sub_FR' }]
    );
    await expect(t.run()).rejects.toThrow('FR down');
    expect(t.writes()).toEqual([]);
  });

  it('throws and frees nothing when the subscriptions rows cannot be read', async () => {
    const { db, calls } = fakeDb((call) =>
      call.op !== 'select'
        ? { data: null, error: null }
        : call.table === 'profiles'
          ? { data: { stripe_subscription_id: null, stripe_account: 'ae' }, error: null }
          : { data: null, error: { message: 'rows boom' } }
    );
    const getClient = vi.fn();
    await expect(
      revokeStripeSubscription(
        db as unknown as RevokeDb,
        getClient as unknown as StripeClientFor,
        'user-1',
        NOW
      )
    ).rejects.toThrow('rows boom');
    expect(calls.filter((c) => c.op !== 'select')).toEqual([]);
  });

  it('frees a member whose row sub is missing on both accounts', async () => {
    const missing = { cancel: async () => Promise.reject(stripeError('resource_missing')) };
    const t = setup(
      { stripe_subscription_id: null, stripe_account: 'ae' },
      {},
      { ae: missing, fr: missing },
      [{ stripe_subscription_id: 'sub_gone' }]
    );
    await t.run();
    expect(t.writes()).toHaveLength(2);
  });
});

describe('revokeStripeSubscription — asks Stripe for the customer subs (S2)', () => {
  const live = (id: string, status = 'active') => async () => ({
    data: [{ id, status }],
    has_more: false,
  });

  it('cancels a leftover FR sub held only by a cancelled row, before writing anything', async () => {
    const order: string[] = [];
    const t = setup(
      { stripe_subscription_id: 'sub_AE', stripe_account: 'ae', stripe_customer_id: 'cus_1' },
      {},
      {
        ae: {
          list: live('sub_AE'),
          cancel: async (id) =>
            id === 'sub_AE' ? { status: 'canceled' } : Promise.reject(stripeError('resource_missing')),
        },
        fr: {
          list: live('sub_FR'),
          cancel: async (id) => {
            order.push(`cancel:${id}:writes=${t.writes().length}`);
            return { status: 'canceled' };
          },
        },
      },
      [
        { stripe_subscription_id: 'sub_AE', status: 'active' },
        { stripe_subscription_id: 'sub_FR', status: 'cancelled' },
      ]
    );
    await t.run();
    expect(t.perAccount.fr!.cancel).toHaveBeenCalledWith('sub_FR');
    expect(order).toContain('cancel:sub_FR:writes=0');
    expect(t.writes()).toHaveLength(2);
  });

  it('cancels a billing FR sub listed for the customer even when no row holds it', async () => {
    const t = setup(
      { stripe_subscription_id: 'sub_AE', stripe_account: 'ae', stripe_customer_id: 'cus_1' },
      {},
      { ae: { list: live('sub_AE') }, fr: { list: live('sub_FR', 'past_due') } },
      [{ stripe_subscription_id: 'sub_AE', status: 'active' }]
    );
    await t.run();
    expect(t.perAccount.fr!.list).toHaveBeenCalledWith({
      customer: 'cus_1',
      status: 'all',
      limit: 100,
    });
    expect(t.perAccount.fr!.cancel).toHaveBeenCalledWith('sub_FR');
    expect(t.perAccount.ae!.cancel).toHaveBeenCalledWith('sub_AE');
    expect(t.writes()).toHaveLength(2);
  });

  it.each(['active', 'trialing', 'past_due', 'unpaid', 'incomplete'])('cancels a listed %s sub', async (status) => {
    const t = setup(
      { stripe_subscription_id: null, stripe_account: 'fr', stripe_customer_id: 'cus_1' },
      {},
      { fr: { list: live('sub_X', status) }, ae: 'unconfigured' }
    );
    await t.run();
    expect(t.perAccount.fr!.cancel).toHaveBeenCalledWith('sub_X');
  });

  it.each(['canceled', 'incomplete_expired'])(
    'leaves a listed %s sub alone',
    async (status) => {
      const t = setup(
        { stripe_subscription_id: null, stripe_account: 'fr', stripe_customer_id: 'cus_1' },
        {},
        { fr: { list: live('sub_X', status) }, ae: 'unconfigured' }
      );
      await t.run();
      expect(t.perAccount.fr!.cancel).not.toHaveBeenCalled();
      expect(t.writes()).toHaveLength(2);
    }
  );

  it('skips an account whose key is absent (FR-only member)', async () => {
    const t = setup(
      { stripe_subscription_id: 'sub_fr_1', stripe_account: 'fr', stripe_customer_id: 'cus_1' },
      {},
      { fr: { list: live('sub_fr_1') }, ae: 'unconfigured' }
    );
    await t.run();
    expect(t.perAccount.fr!.cancel).toHaveBeenCalledWith('sub_fr_1');
    expect(t.perAccount.fr!.cancel).toHaveBeenCalledTimes(1);
    expect(t.writes()).toHaveLength(2);
  });

  it('treats an unknown customer on an account as having no subs', async () => {
    const t = setup(
      { stripe_subscription_id: null, stripe_account: 'ae', stripe_customer_id: 'cus_1' },
      {},
      {
        ae: { list: live('sub_AE') },
        fr: { list: async () => Promise.reject(stripeError('resource_missing')) },
      }
    );
    await t.run();
    expect(t.perAccount.ae!.cancel).toHaveBeenCalledWith('sub_AE');
    expect(t.writes()).toHaveLength(2);
  });

  it('throws and frees nothing when a configured account cannot be listed', async () => {
    const t = setup(
      { stripe_subscription_id: null, stripe_account: 'ae', stripe_customer_id: 'cus_1' },
      {},
      {
        ae: {},
        fr: { list: async () => Promise.reject(stripeError('api_error', 'FR list down')) },
      }
    );
    await expect(t.run()).rejects.toThrow('FR list down');
    expect(t.writes()).toEqual([]);
  });

  it('throws and frees nothing when a configured account client cannot be built', async () => {
    const t = setup(
      { stripe_subscription_id: null, stripe_account: 'ae', stripe_customer_id: 'cus_1' },
      {},
      { ae: {} }
    );
    t.getClient.mockImplementation(async (account: StripeAccount) => {
      if (account === 'fr') throw new Error('Unsupported state or unable to authenticate data');
      return asStripe(t.perAccount.ae!);
    });
    await expect(t.run()).rejects.toThrow('unable to authenticate');
    expect(t.writes()).toEqual([]);
  });

  it('throws and frees nothing when a listed billing sub cannot be cancelled', async () => {
    const t = setup(
      { stripe_subscription_id: null, stripe_account: 'ae', stripe_customer_id: 'cus_1' },
      {},
      {
        ae: {},
        fr: {
          list: live('sub_FR'),
          cancel: async () => Promise.reject(stripeError('api_error', 'FR down')),
          retrieve: async () => ({ status: 'active' }),
        },
      }
    );
    await expect(t.run()).rejects.toThrow('FR down');
    expect(t.writes()).toEqual([]);
  });

  it('throws and frees nothing when the customer has more subs than one page', async () => {
    const t = setup(
      { stripe_subscription_id: null, stripe_account: 'fr', stripe_customer_id: 'cus_1' },
      {},
      {
        fr: { list: async () => ({ data: [], has_more: true }) },
        ae: 'unconfigured',
      }
    );
    await expect(t.run()).rejects.toThrow();
    expect(t.writes()).toEqual([]);
  });

  it('does not list anything when the profile has no customer', async () => {
    const t = setup({ stripe_subscription_id: null, stripe_account: 'fr', stripe_customer_id: null });
    await t.run();
    expect(t.getClient).not.toHaveBeenCalled();
  });
});

describe('revokeStripeSubscription — UAE subs matched only by email (ignored under rule 2)', () => {
  const FR_PROFILE = {
    stripe_subscription_id: 'sub_FR',
    stripe_account: 'fr',
    stripe_customer_id: 'cus_FR',
    email: 'marie@example.com',
  };
  const subsOf = (byCustomer: Record<string, ListedSub[]>) => async (params: Record<string, unknown>) => {
    const data = byCustomer[params.customer as string];
    if (!data) throw stripeError('resource_missing');
    return { data, has_more: false };
  };

  it('cancels an active UAE sub on a new customer found by email, before writing anything', async () => {
    const order: string[] = [];
    const t = setup(
      FR_PROFILE,
      {},
      {
        fr: { list: subsOf({ cus_FR: [{ id: 'sub_FR', status: 'active' }] }) },
        ae: {
          customers: async () => ({ data: [{ id: 'cus_AE_new' }], has_more: false }),
          list: subsOf({ cus_AE_new: [{ id: 'sub_AE', status: 'active' }] }),
          cancel: async (id) => {
            order.push(`cancel:${id}:writes=${t.writes().length}`);
            return { status: 'canceled' };
          },
        },
      },
      [{ stripe_subscription_id: 'sub_FR', status: 'active' }]
    );
    await t.run();
    expect(t.perAccount.ae!.customersList).toHaveBeenCalledWith({ email: 'marie@example.com', limit: 100 });
    expect(t.perAccount.ae!.cancel).toHaveBeenCalledWith('sub_AE');
    expect(order).toEqual(['cancel:sub_AE:writes=0']);
    expect(t.perAccount.fr!.cancel).toHaveBeenCalledWith('sub_FR');
    expect(t.writes()).toHaveLength(2);
  });

  it('finds the UAE sub by email even when the profile has no customer id', async () => {
    const t = setup(
      { ...FR_PROFILE, stripe_customer_id: null, stripe_subscription_id: null },
      {},
      {
        fr: {},
        ae: {
          customers: async () => ({ data: [{ id: 'cus_AE_new' }], has_more: false }),
          list: subsOf({ cus_AE_new: [{ id: 'sub_AE', status: 'trialing' }] }),
        },
      }
    );
    await t.run();
    expect(t.perAccount.ae!.cancel).toHaveBeenCalledWith('sub_AE');
  });

  it('throws and frees nothing when the UAE customer lookup by email fails', async () => {
    const t = setup(FR_PROFILE, {}, {
      fr: {},
      ae: { customers: async () => Promise.reject(stripeError('api_error', 'AE customers down')) },
    });
    await expect(t.run()).rejects.toThrow('AE customers down');
    expect(t.writes()).toEqual([]);
  });

  it('throws and frees nothing when the UAE customer lookup by email is truncated', async () => {
    const t = setup(FR_PROFILE, {}, {
      fr: {},
      ae: { customers: async () => ({ data: [{ id: 'cus_AE_new' }], has_more: true }) },
    });
    await expect(t.run()).rejects.toThrow();
    expect(t.writes()).toEqual([]);
  });

  it('finds the UAE customer by case-insensitive search when the typed email casing differs', async () => {
    const order: string[] = [];
    const t = setup(
      { ...FR_PROFILE, email: ' Marie.Dupont@gmail.com ' },
      {},
      {
        fr: { list: subsOf({ cus_FR: [{ id: 'sub_FR', status: 'active' }] }) },
        ae: {
          customers: async () => ({ data: [], has_more: false }),
          search: async () => ({ data: [{ id: 'cus_AE_new' }], has_more: false, next_page: null }),
          list: subsOf({ cus_AE_new: [{ id: 'sub_AE', status: 'active' }] }),
          cancel: async (id) => {
            order.push(`cancel:${id}:writes=${t.writes().length}`);
            return { status: 'canceled' };
          },
        },
      },
      [{ stripe_subscription_id: 'sub_FR', status: 'active' }]
    );
    await t.run();
    expect(t.perAccount.ae!.customersList).toHaveBeenCalledWith({ email: 'marie.dupont@gmail.com', limit: 100 });
    expect(t.perAccount.ae!.customersSearch).toHaveBeenCalledWith({
      query: "email:'Marie.Dupont@gmail.com'",
      limit: 100,
    });
    expect(order).toEqual(['cancel:sub_AE:writes=0']);
    expect(t.perAccount.fr!.customersList).not.toHaveBeenCalled();
    expect(t.perAccount.fr!.customersSearch).not.toHaveBeenCalled();
    expect(t.writes()).toHaveLength(2);
  });

  it('escapes quotes and backslashes in the search query', async () => {
    const t = setup({ ...FR_PROFILE, email: "o'brien\\x@example.com" }, {}, { fr: {}, ae: {} });
    await t.run();
    expect(t.perAccount.ae!.customersSearch).toHaveBeenCalledWith({
      query: "email:'o\\'brien\\\\x@example.com'",
      limit: 100,
    });
  });

  it.each([
    ['fails', async () => Promise.reject(stripeError('api_error', 'AE search down'))],
    ['has more results', async () => ({ data: [{ id: 'cus_AE_new' }], has_more: true, next_page: null })],
    ['has a next page', async () => ({ data: [{ id: 'cus_AE_new' }], has_more: false, next_page: 'p2' })],
  ])('throws and frees nothing when the UAE customer search %s', async (_name, search) => {
    const t = setup(FR_PROFILE, {}, { fr: {}, ae: { search } });
    await expect(t.run()).rejects.toThrow();
    expect(t.writes()).toEqual([]);
  });

  it('does not look customers up by email on the FR account (FR behaviour kept)', async () => {
    const t = setup(FR_PROFILE, {}, {
      fr: { list: subsOf({ cus_FR: [{ id: 'sub_FR', status: 'active' }] }) },
      ae: 'unconfigured',
    });
    await t.run();
    expect(t.perAccount.fr!.customersList).not.toHaveBeenCalled();
    expect(t.perAccount.fr!.customersSearch).not.toHaveBeenCalled();
    expect(t.perAccount.fr!.cancel).toHaveBeenCalledTimes(1);
    expect(t.writes()).toHaveLength(2);
  });

  it('reads the member email with the profile', async () => {
    const t = setup(FR_PROFILE, {}, { fr: {}, ae: {} });
    await t.run();
    const read = t.calls.find((c) => c.table === 'profiles' && c.op === 'select');
    expect(JSON.stringify(read)).toContain('email');
  });
});

describe('subscriptionIdsToCancel', () => {
  it.each([
    [null, [], []],
    ['sub_A', [], ['sub_A']],
    [null, [{ stripe_subscription_id: 'sub_FR' }], ['sub_FR']],
    ['sub_A', [{ stripe_subscription_id: 'sub_A' }, { stripe_subscription_id: null }, {}], ['sub_A']],
    ['sub_A', [{ stripe_subscription_id: 'sub_B' }, { stripe_subscription_id: '' }], ['sub_A', 'sub_B']],
  ] as const)('profile=%s rows=%j -> %j', (profileId, rows, expected) => {
    expect(subscriptionIdsToCancel(profileId, [...rows])).toEqual(expected);
  });
});
