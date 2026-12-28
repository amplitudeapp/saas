import type Stripe from 'stripe';
import type { createAdminClient } from '@/lib/supabase/admin';
import {
  STRIPE_ACCOUNTS,
  StripeNotConfiguredError,
  stripeAccountOf,
  type StripeAccount,
} from './accounts';

export type RevokeDb = ReturnType<typeof createAdminClient>;
type RevokeClient = Pick<Stripe, 'subscriptions' | 'customers'>;
export type StripeClientFor = (account: StripeAccount) => Promise<RevokeClient>;

function isResourceMissing(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'resource_missing';
}

const NO_LONGER_BILLING = new Set(['canceled', 'incomplete_expired']);
const BILLING = new Set(['active', 'trialing', 'past_due', 'unpaid', 'incomplete']);
// A UAE purchase matched only by email is ignored while the member has a live
// sub elsewhere, so nothing in the DB points at its customer: find it by email.
const ACCOUNTS_SEARCHED_BY_EMAIL: StripeAccount[] = ['ae'];

export function billingSubscriptionIds(subscriptions: { id: string; status: string }[]): string[] {
  return subscriptions.filter((sub) => BILLING.has(sub.status)).map((sub) => sub.id);
}

async function clientIfConfigured(getClient: StripeClientFor, account: StripeAccount) {
  return getClient(account).catch((error: unknown) => {
    if (error instanceof StripeNotConfiguredError) return null;
    throw error;
  });
}

async function customerIdsOn(
  stripe: RevokeClient,
  account: StripeAccount,
  storedCustomerId: string | null,
  email: string | null
): Promise<string[]> {
  const ids = new Set<string>(storedCustomerId ? [storedCustomerId] : []);
  const trimmed = email?.trim();
  if (trimmed && ACCOUNTS_SEARCHED_BY_EMAIL.includes(account)) {
    // `customers.list` matches the email case-sensitively; search does not.
    const quoted = trimmed.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const pages = [
      await stripe.customers.list({ email: trimmed.toLowerCase(), limit: 100 }),
      await stripe.customers.search({ query: `email:'${quoted}'`, limit: 100 }),
    ];
    for (const page of pages) {
      if (page.has_more || ('next_page' in page && page.next_page)) {
        throw new Error(`Too many customers share this email on ${account} to revoke safely.`);
      }
      for (const customer of page.data) ids.add(customer.id);
    }
  }
  return [...ids];
}

async function cancelCustomerSubscriptions(
  getClient: StripeClientFor,
  storedCustomerId: string | null,
  email: string | null
) {
  const cancelled = new Set<string>();
  if (!storedCustomerId && !email) return cancelled;
  for (const account of STRIPE_ACCOUNTS) {
    if (!storedCustomerId && !ACCOUNTS_SEARCHED_BY_EMAIL.includes(account)) continue;
    const stripe = await clientIfConfigured(getClient, account);
    if (!stripe) continue;
    for (const customerId of await customerIdsOn(stripe, account, storedCustomerId, email)) {
      const page = await stripe.subscriptions
        .list({ customer: customerId, status: 'all', limit: 100 })
        .catch((error: unknown) => {
          if (isResourceMissing(error)) return { data: [], has_more: false };
          throw error;
        });
      if (page.has_more) {
        throw new Error(`Customer ${customerId} has too many subscriptions on ${account} to revoke safely.`);
      }
      for (const subscriptionId of billingSubscriptionIds(page.data)) {
        await cancelOrConfirmCanceled(stripe, subscriptionId);
        cancelled.add(subscriptionId);
      }
    }
  }
  return cancelled;
}

async function cancelOrConfirmCanceled(
  stripe: RevokeClient,
  subscriptionId: string
): Promise<'done' | 'missing'> {
  try {
    await stripe.subscriptions.cancel(subscriptionId);
    return 'done';
  } catch (error) {
    if (isResourceMissing(error)) return 'missing';
    const current = await stripe.subscriptions.retrieve(subscriptionId).catch(() => null);
    if (current && NO_LONGER_BILLING.has(current.status)) return 'done';
    throw error;
  }
}

async function cancelOnAnyAccount(
  getClient: StripeClientFor,
  account: StripeAccount,
  subscriptionId: string
) {
  const outcome = await cancelOrConfirmCanceled(await getClient(account), subscriptionId);
  if (outcome === 'done') return;

  const other = STRIPE_ACCOUNTS.find((a) => a !== account)!;
  const otherClient = await clientIfConfigured(getClient, other);
  if (!otherClient) return;
  await cancelOrConfirmCanceled(otherClient, subscriptionId);
}

export function subscriptionIdsToCancel(
  profileSubscriptionId: string | null | undefined,
  rows: { stripe_subscription_id?: string | null }[]
): string[] {
  const ids = [profileSubscriptionId, ...rows.map((row) => row.stripe_subscription_id)];
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0))];
}

export async function revokeStripeSubscription(
  db: RevokeDb,
  getClient: StripeClientFor,
  userId: string,
  now: string = new Date().toISOString()
) {
  const { data: profile, error: readError } = await db
    .from('profiles')
    .select('stripe_subscription_id, stripe_account, stripe_customer_id, email')
    .eq('id', userId)
    .maybeSingle();

  if (readError) throw new Error(readError.message);

  const { data: rows, error: rowsReadError } = await db
    .from('subscriptions')
    .select('stripe_subscription_id')
    .eq('user_id', userId);

  if (rowsReadError) throw new Error(rowsReadError.message);

  const alreadyCancelled = await cancelCustomerSubscriptions(
    getClient,
    profile?.stripe_customer_id ?? null,
    profile?.email ?? null
  );

  const subscriptionIds = subscriptionIdsToCancel(profile?.stripe_subscription_id, rows ?? []).filter(
    (id) => !alreadyCancelled.has(id)
  );
  if (subscriptionIds.length > 0) {
    const account = stripeAccountOf(profile);
    for (const subscriptionId of subscriptionIds) {
      await cancelOnAnyAccount(getClient, account, subscriptionId);
    }
  }

  const { error: profileError } = await db
    .from('profiles')
    .update({
      subscription_status: 'none',
      subscription_expires_at: null,
      stripe_subscription_id: null,
      updated_at: now,
    })
    .eq('id', userId);

  if (profileError) throw new Error(profileError.message);

  const { error: rowsError } = await db
    .from('subscriptions')
    .update({ status: 'cancelled', cancelled_at: now, expires_at: now })
    .eq('user_id', userId);

  if (rowsError) throw new Error(rowsError.message);
}
