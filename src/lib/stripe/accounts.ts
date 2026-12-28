export const STRIPE_ACCOUNTS = ['fr', 'ae'] as const;

export type StripeAccount = (typeof STRIPE_ACCOUNTS)[number];

export const STRIPE_ACCOUNT_IDS: Record<StripeAccount, string> = {
  fr: 'acct_1Ok8XzIPLGvLSF0t',
  ae: 'acct_1UnMK2IvuhhBv81L',
};

const SECRET_SETTING_KEYS: Record<StripeAccount, string> = {
  fr: 'stripe_secret_key',
  ae: 'stripe_secret_key_ae',
};

export class StripeNotConfiguredError extends Error {
  constructor(readonly account: StripeAccount) {
    super(`Stripe (${account.toUpperCase()}) is not connected. Add your API key in Settings.`);
    this.name = 'StripeNotConfiguredError';
  }
}

export function stripeSecretSettingKey(account: StripeAccount): string {
  return SECRET_SETTING_KEYS[account];
}

export function parseStripeAccount(raw: unknown): StripeAccount | null {
  return STRIPE_ACCOUNTS.find((account) => account === raw) ?? null;
}

export function stripeAccountOf(
  profile: { stripe_account?: string | null } | null | undefined
): StripeAccount {
  const raw = profile?.stripe_account;
  if (raw == null) return 'fr';
  const account = parseStripeAccount(raw);
  if (!account) throw new Error(`Unknown Stripe account "${raw}".`);
  return account;
}

export function keyBelongsToAccount(account: StripeAccount, stripeAccountId: string): boolean {
  return STRIPE_ACCOUNT_IDS[account] === stripeAccountId;
}

export const STRIPE_ACCOUNT_LABEL_KEYS: Record<StripeAccount, string> = {
  fr: 'settings.stripeAccountFr',
  ae: 'settings.stripeAccountAe',
};
