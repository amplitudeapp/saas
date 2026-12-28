import type Stripe from 'stripe';
import type { createAdminClient } from '@/lib/supabase/admin';
import {
  STRIPE_ACCOUNTS,
  StripeNotConfiguredError,
  stripeAccountOf,
  type StripeAccount,
} from './accounts';

export type RevokeDb = ReturnType<typeof createAdminClient>;
export type StripeClientFor = (account: StripeAccount) => Promise<Pick<Stripe, 'subscriptions'>>;

function isResourceMissing(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'resource_missing';
}

const NO_LONGER_BILLING = new Set(['canceled', 'incomplete_expired']);

async function cancelOrConfirmCanceled(
  stripe: Pick<Stripe, 'subscriptions'>,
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
  const otherClient = await getClient(other).catch((error: unknown) => {
    if (error instanceof StripeNotConfiguredError) return null;
    throw error;
  });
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
    .select('stripe_subscription_id, stripe_account')
    .eq('id', userId)
    .maybeSingle();

  if (readError) throw new Error(readError.message);

  const { data: rows, error: rowsReadError } = await db
    .from('subscriptions')
    .select('stripe_subscription_id')
    .eq('user_id', userId)
    .in('status', ['active', 'grace_period']);

  if (rowsReadError) throw new Error(rowsReadError.message);

  const subscriptionIds = subscriptionIdsToCancel(profile?.stripe_subscription_id, rows ?? []);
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
