import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDb } from '@/test-utils/fake-db';

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }));
vi.mock('@/lib/settings-crypto', () => ({ decryptSetting: vi.fn() }));

import { createAdminClient } from '@/lib/supabase/admin';
import { decryptSetting } from '@/lib/settings-crypto';
import { StripeNotConfiguredError } from './accounts';
import { getStripeClient, getStripeSecretKey, isStripeConnected } from './server';

function useDb(result: { data: unknown; error: { message: string } | null }) {
  const { db, calls } = fakeDb(() => result);
  vi.mocked(createAdminClient).mockReturnValue(db as unknown as ReturnType<typeof createAdminClient>);
  return calls;
}

beforeEach(() => {
  vi.mocked(decryptSetting).mockReset();
});

describe('getStripeSecretKey', () => {
  it('returns the decrypted key of the requested account', async () => {
    const calls = useDb({ data: { value: 'enc' }, error: null });
    vi.mocked(decryptSetting).mockReturnValue('sk_test_ae');
    await expect(getStripeSecretKey('ae')).resolves.toBe('sk_test_ae');
    expect(calls[0].filters).toEqual([['key', 'stripe_secret_key_ae']]);
  });

  it('returns null only when the key row is truly absent', async () => {
    useDb({ data: null, error: null });
    await expect(getStripeSecretKey('fr')).resolves.toBeNull();
  });

  it('rethrows an app_settings read error instead of reporting "not configured"', async () => {
    useDb({ data: null, error: { message: 'connection reset' } });
    await expect(getStripeSecretKey('fr')).rejects.toThrow('connection reset');
  });

  it('rethrows a decrypt failure when a value exists', async () => {
    useDb({ data: { value: 'enc' }, error: null });
    vi.mocked(decryptSetting).mockImplementation(() => {
      throw new Error('bad auth tag');
    });
    await expect(getStripeSecretKey('fr')).rejects.toThrow('bad auth tag');
  });
});

describe('getStripeClient', () => {
  it('throws StripeNotConfiguredError when the key row is absent', async () => {
    useDb({ data: null, error: null });
    await expect(getStripeClient('ae')).rejects.toBeInstanceOf(StripeNotConfiguredError);
  });

  it('throws the underlying error, not StripeNotConfiguredError, on decrypt failure', async () => {
    useDb({ data: { value: 'enc' }, error: null });
    vi.mocked(decryptSetting).mockImplementation(() => {
      throw new Error('bad auth tag');
    });
    const error = await getStripeClient('fr').catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(StripeNotConfiguredError);
    expect((error as Error).message).toBe('bad auth tag');
  });

  it('throws the underlying error, not StripeNotConfiguredError, on DB read failure', async () => {
    useDb({ data: null, error: { message: 'connection reset' } });
    const error = await getStripeClient('fr').catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(StripeNotConfiguredError);
  });
});

describe('isStripeConnected', () => {
  it('reports false instead of throwing when the key cannot be decrypted', async () => {
    useDb({ data: { value: 'enc' }, error: null });
    vi.mocked(decryptSetting).mockImplementation(() => {
      throw new Error('bad auth tag');
    });
    await expect(isStripeConnected('fr')).resolves.toBe(false);
  });
});
