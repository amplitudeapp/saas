import Stripe from 'stripe';
import { createAdminClient } from '@/lib/supabase/admin';
import { decryptSetting } from '@/lib/settings-crypto';
import { stripeSecretSettingKey, type StripeAccount } from '@/lib/stripe/accounts';

export async function getStripeSecretKey(account: StripeAccount = 'fr'): Promise<string | null> {
  const db = createAdminClient();
  const { data } = await db
    .from('app_settings')
    .select('value')
    .eq('key', stripeSecretSettingKey(account))
    .maybeSingle();

  if (!data?.value) return null;

  try {
    return decryptSetting(data.value);
  } catch {
    return null;
  }
}

export async function getStripeClient(account: StripeAccount = 'fr'): Promise<Stripe> {
  const secretKey = await getStripeSecretKey(account);
  if (!secretKey) {
    throw new Error(
      `Stripe (${account.toUpperCase()}) is not connected. Add your API key in Settings.`
    );
  }
  return new Stripe(secretKey);
}

export async function isStripeConnected(account: StripeAccount = 'fr'): Promise<boolean> {
  const secretKey = await getStripeSecretKey(account);
  if (!secretKey) return false;

  try {
    const stripe = new Stripe(secretKey);
    await stripe.products.list({ limit: 1 });
    return true;
  } catch {
    return false;
  }
}

export async function stripeAccountIdForKey(secretKey: string): Promise<string> {
  const account = await new Stripe(secretKey).accounts.retrieveCurrent();
  return account.id;
}
