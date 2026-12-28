import { describe, expect, it } from 'vitest';
import {
  STRIPE_ACCOUNTS,
  STRIPE_ACCOUNT_IDS,
  keyBelongsToAccount,
  parseStripeAccount,
  profileStripeAccount,
  stripeSecretSettingKey,
} from './accounts';

describe('stripeSecretSettingKey', () => {
  it('keeps the existing FR setting key unchanged', () => {
    expect(stripeSecretSettingKey('fr')).toBe('stripe_secret_key');
  });

  it('stores the UAE key in its own row', () => {
    expect(stripeSecretSettingKey('ae')).toBe('stripe_secret_key_ae');
  });

  it.each(STRIPE_ACCOUNTS.filter((a) => a !== 'fr'))(
    'never maps a non-FR account (%s) onto the FR row',
    (account) => {
      expect(stripeSecretSettingKey(account)).not.toBe(stripeSecretSettingKey('fr'));
    }
  );
});

describe('parseStripeAccount', () => {
  it.each([
    ['fr', 'fr'],
    ['ae', 'ae'],
  ])('accepts %s', (raw, expected) => {
    expect(parseStripeAccount(raw)).toBe(expected);
  });

  it.each([null, undefined, '', 'FR', 'AE', 'us', ' fr', 'stripe_secret_key', 1, {}])(
    'rejects %j',
    (raw) => {
      expect(parseStripeAccount(raw)).toBeNull();
    }
  );
});

describe('profileStripeAccount', () => {
  it.each([null, undefined, {}, { stripe_account: null }, { stripe_account: 'fr' }])(
    'treats %j as FR so existing members behave as today',
    (profile) => {
      expect(profileStripeAccount(profile)).toBe('fr');
    }
  );

  it('returns ae for a migrated profile', () => {
    expect(profileStripeAccount({ stripe_account: 'ae' })).toBe('ae');
  });

  it('refuses an unknown account instead of guessing', () => {
    expect(() => profileStripeAccount({ stripe_account: 'us' })).toThrow();
  });
});

describe('keyBelongsToAccount', () => {
  it.each(STRIPE_ACCOUNTS)('matches the %s account id', (account) => {
    expect(keyBelongsToAccount(account, STRIPE_ACCOUNT_IDS[account])).toBe(true);
  });

  it.each(
    STRIPE_ACCOUNTS.flatMap((slot) =>
      STRIPE_ACCOUNTS.filter((other) => other !== slot).map((other) => [slot, other] as const)
    )
  )('rejects a %s slot holding the %s account key', (slot, other) => {
    expect(keyBelongsToAccount(slot, STRIPE_ACCOUNT_IDS[other])).toBe(false);
  });

  it('rejects an unknown account id', () => {
    expect(keyBelongsToAccount('fr', 'acct_unknown')).toBe(false);
  });
});
