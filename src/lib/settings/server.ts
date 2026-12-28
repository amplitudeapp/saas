import {
  getDefaultNewsletterFooterLogoUrl,
  getEmailConnectionStatus,
  type EmailConnectionStatus,
} from '@/lib/email/server';
import { DEFAULT_SUBSCRIPTION_NOTIFY_EMAIL } from '@/lib/email/subscription-notify-shared';
import { maskSecretKey } from '@/lib/settings-crypto';
import { getStripeSecretKey, isStripeConnected } from '@/lib/stripe/server';
import type { StripeAccount } from '@/lib/stripe/accounts';

export type StripeConnectionStatus = {
  connected: boolean;
  maskedKey: string | null;
};

export async function getStripeConnectionStatus(
  account: StripeAccount
): Promise<StripeConnectionStatus> {
  try {
    const secretKey = await getStripeSecretKey(account);
    if (!secretKey) {
      return { connected: false, maskedKey: null };
    }

    const connected = await isStripeConnected(account);
    return {
      connected,
      maskedKey: maskSecretKey(secretKey),
    };
  } catch (error) {
    console.error(`Failed to get Stripe ${account} connection status:`, error);
    return { connected: false, maskedKey: null };
  }
}

export async function getEmailSettingsStatus(): Promise<EmailConnectionStatus> {
  try {
    return await getEmailConnectionStatus();
  } catch (error) {
    console.error('Failed to get email settings status:', error);
    return {
      connected: false,
      fromEmail: null,
      fromName: null,
      notifyEmail: null,
      notifyRecipients: [DEFAULT_SUBSCRIPTION_NOTIFY_EMAIL],
      notifyLastLog: null,
      hasApiKey: false,
      keyDecryptOk: false,
      footerLogoUrl: getDefaultNewsletterFooterLogoUrl(),
      domainName: null,
      domainStatus: null,
      domainVerified: false,
      resendDomains: [],
      issue: 'missing_key',
      issueDetail: null,
    };
  }
}
