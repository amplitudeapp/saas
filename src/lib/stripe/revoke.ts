import type Stripe from 'stripe';
import type { createAdminClient } from '@/lib/supabase/admin';
import { profileStripeAccount, type StripeAccount } from './accounts';

export type RevokeDb = ReturnType<typeof createAdminClient>;
export type StripeClientFor = (account: StripeAccount) => Promise<Pick<Stripe, 'subscriptions'>>;

function isResourceMissing(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'resource_missing';
}

async function cancelOrConfirmCanceled(
  stripe: Pick<Stripe, 'subscriptions'>,
  subscriptionId: string
) {
  try {
    await stripe.subscriptions.cancel(subscriptionId);
  } catch (error) {
    if (isResourceMissing(error)) return;
    const current = await stripe.subscriptions.retrieve(subscriptionId).catch(() => null);
    if (current?.status === 'canceled') return;
    throw error;
  }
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

  if (profile?.stripe_subscription_id) {
    const stripe = await getClient(profileStripeAccount(profile));
    await cancelOrConfirmCanceled(stripe, profile.stripe_subscription_id);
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
