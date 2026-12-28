import { Card } from '@/components/ui/Card';
import { PageHeader } from '@/components/ui/PageHeader';
import { StripeSettingsForm } from '@/components/settings/StripeSettingsForm';
import { EmailSettingsForm } from '@/components/settings/EmailSettingsForm';
import { OnboardingSettingsForm } from '@/components/settings/OnboardingSettingsForm';
import { getEmailSettingsStatus, getStripeConnectionStatus } from '@/lib/settings/server';
import { getOnboardingImagesSettings } from '@/lib/onboarding/server';
import { createTranslator, getLocale } from '@/i18n';

export default async function SettingsPage() {
  const t = createTranslator(await getLocale());
  const [stripeStatusFr, stripeStatusAe, emailStatus, onboardingImages] = await Promise.all([
    getStripeConnectionStatus('fr'),
    getStripeConnectionStatus('ae'),
    getEmailSettingsStatus(),
    getOnboardingImagesSettings(),
  ]);

  return (
    <div className="space-y-8">
      <PageHeader title={t('settings.title')} description={t('settings.description')} />
      <Card>
        <h2 className="mb-2 text-lg font-medium">{t('settings.onboardingSectionTitle')}</h2>
        <p className="mb-6 text-sm text-secondary">{t('settings.onboardingSectionDescription')}</p>
        <OnboardingSettingsForm images={onboardingImages} />
      </Card>
      <Card>
        <h2 className="mb-2 text-lg font-medium">{t('settings.integrations')}</h2>
        <p className="mb-6 text-sm text-secondary">{t('settings.integrationsDescription')}</p>
        <div className="space-y-10">
          <StripeSettingsForm account="fr" status={stripeStatusFr} />
          <StripeSettingsForm account="ae" status={stripeStatusAe} />
        </div>
      </Card>
      <Card>
        <h2 className="mb-2 text-lg font-medium">{t('settings.emailSectionTitle')}</h2>
        <p className="mb-6 text-sm text-secondary">{t('settings.emailSectionDescription')}</p>
        <EmailSettingsForm status={emailStatus} />
      </Card>
    </div>
  );
}
