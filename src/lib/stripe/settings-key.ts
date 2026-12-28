import type { createAdminClient } from '@/lib/supabase/admin';
import { keyBelongsToAccount, stripeSecretSettingKey, type StripeAccount } from './accounts';

export type SettingsDb = ReturnType<typeof createAdminClient>;

export type SaveStripeKeyResult =
  | { ok: true }
  | { ok: false; reason: 'invalid_key' | 'wrong_account' }
  | { ok: false; reason: 'unreachable' | 'db_error'; message: string; code?: string };

export async function saveStripeKey(
  deps: {
    db: SettingsDb;
    encrypt: (value: string) => string;
    accountIdForKey: (secretKey: string) => Promise<string>;
  },
  account: StripeAccount,
  rawKey: string,
  now: string = new Date().toISOString()
): Promise<SaveStripeKeyResult> {
  const key = rawKey.trim();
  if (!/^sk_(test|live)_./.test(key)) return { ok: false, reason: 'invalid_key' };

  let accountId: string;
  try {
    accountId = await deps.accountIdForKey(key);
  } catch (error) {
    return {
      ok: false,
      reason: 'unreachable',
      message: error instanceof Error ? error.message : String(error),
    };
  }
  if (!keyBelongsToAccount(account, accountId)) return { ok: false, reason: 'wrong_account' };

  const { error } = await deps.db.from('app_settings').upsert(
    { key: stripeSecretSettingKey(account), value: deps.encrypt(key), updated_at: now },
    { onConflict: 'key' }
  );
  if (error) return { ok: false, reason: 'db_error', message: error.message, code: error.code };
  return { ok: true };
}

export async function deleteStripeKey(db: SettingsDb, account: StripeAccount) {
  return db.from('app_settings').delete().eq('key', stripeSecretSettingKey(account));
}
