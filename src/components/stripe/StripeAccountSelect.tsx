'use client';

import { Field, Label, Select } from '@/components/ui/Input';
import { useLocale } from '@/i18n/client';
import { STRIPE_ACCOUNTS, STRIPE_ACCOUNT_LABEL_KEYS } from '@/lib/stripe/accounts';

export function StripeAccountSelect({ id }: { id: string }) {
  const { t } = useLocale();
  return (
    <Field>
      <Label htmlFor={id}>{t('stripe.formStripeAccount')}</Label>
      <Select id={id} name="stripe_account" defaultValue="fr">
        {STRIPE_ACCOUNTS.map((account) => (
          <option key={account} value={account}>
            {t(STRIPE_ACCOUNT_LABEL_KEYS[account])}
          </option>
        ))}
      </Select>
    </Field>
  );
}
