import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isPublicPath } from './proxy';

describe('retired saas Stripe webhook', () => {
  it('has no route handler any more (the Supabase Edge Function is the only webhook)', () => {
    const route = fileURLToPath(new URL('../../app/api/stripe/webhook/route.ts', import.meta.url));
    expect(existsSync(route)).toBe(false);
  });

  it.each(['/api/stripe/webhook', '/api/stripe/webhook/'])('%s is no longer public', (path) => {
    expect(isPublicPath(path)).toBe(false);
  });
});

describe('isPublicPath — transition', () => {
  it.each(['/login', '/auth/callback', '/auth/callback/x', '/api/internal/subscription-notify'])(
    '%s stays public',
    (path) => {
      expect(isPublicPath(path)).toBe(true);
    }
  );

  it.each(['/', '/users', '/settings', '/loginx', '/api/stripe'])('%s stays protected', (path) => {
    expect(isPublicPath(path)).toBe(false);
  });
});
