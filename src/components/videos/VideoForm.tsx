'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { deleteVideo, upsertVideo } from '@/actions/videos';
import { isUnexpectedServerActionError } from '@/lib/action-error';
import { isFormDataUploadTooLarge } from '@/lib/form-upload';
import { Button } from '@/components/ui/Button';
import { DeleteResourceButton } from '@/components/ui/DeleteResourceButton';
import { Field, Input, Label, Select, Textarea } from '@/components/ui/Input';
import { ImageUploadField } from '@/components/ui/ImageUploadField';
import { IMAGE_CROP_ASPECT } from '@/lib/crop-image';
import { ExerciseListEditor } from '@/components/videos/ExerciseListEditor';
import { useLocale } from '@/i18n/client';
import { durationSecondsToMinutes } from '@/lib/duration';
import { isComplementarySessionType, isVideoOnlySessionType } from '@/lib/video-session';
import type { Exercise, Video, VideoExercise } from '@/lib/types';

export function VideoForm({
  video,
  library = [],
  exercises = [],
}: {
  video?: Video;
  library?: Exercise[];
  exercises?: VideoExercise[];
}) {
  const { t } = useLocale();
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [type, setType] = useState<Video['type']>(video?.type ?? 'signature');
  const [requiresEquipment, setRequiresEquipment] = useState(video?.requires_equipment ?? false);

  async function onSubmit(formData: FormData) {
    setLoading(true);
    try {
      if (isFormDataUploadTooLarge(formData)) {
        toast.error(t('upload.payloadTooLarge'));
        return;
      }
      const id = await upsertVideo(formData);
      toast.success(video ? t('toast.saved') : t('toast.created'));
      router.push(`/videos/${id}`);
      router.refresh();
    } catch (e) {
      if (isUnexpectedServerActionError(e)) {
        toast.error(t('upload.payloadTooLarge'));
        return;
      }
      toast.error(e instanceof Error ? e.message : t('common.error'));
    } finally {
      setLoading(false);
    }
  }

  return (
    <form action={onSubmit} encType="multipart/form-data" className="space-y-4">
      {video ? <input type="hidden" name="id" value={video.id} /> : null}
      <div className="rounded-[var(--radius-input)] border border-border-subtle bg-surface-elevated p-4">
        <p className="text-sm text-secondary">{t('videos.catalogHint')}</p>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <Field className="md:col-span-2">
          <Label htmlFor="title">{t('videos.formTitle')}</Label>
          <Input id="title" name="title" defaultValue={video?.title} required />
        </Field>
        <Field>
          <Label htmlFor="type">{t('videos.formType')}</Label>
          <Select
            id="type"
            name="type"
            value={type}
            onChange={(e) => setType(e.target.value as Video['type'])}
          >
            <option value="signature">{t('videos.typeOptionSignature')}</option>
            <option value="mobility">{t('videos.typeOptionMobility')}</option>
            <option value="complementary">{t('videos.typeOptionComplementary')}</option>
          </Select>
        </Field>
        {isVideoOnlySessionType(type) ? (
          <>
            <Field>
              <Label htmlFor="vimeo_video_id">{t('videos.formVimeoId')}</Label>
              <Input id="vimeo_video_id" name="vimeo_video_id" defaultValue={video?.vimeo_video_id} required />
            </Field>
            <Field>
              <Label htmlFor="vimeo_hash">{t('videos.formVimeoHash')}</Label>
              <Input id="vimeo_hash" name="vimeo_hash" defaultValue={video?.vimeo_hash ?? ''} />
            </Field>
          </>
        ) : (
          <>
            <input type="hidden" name="vimeo_video_id" value="" />
            <input type="hidden" name="vimeo_hash" value="" />
            <div className="rounded-[var(--radius-input)] border border-border-subtle bg-surface-elevated p-4 md:col-span-2">
              <p className="text-sm text-secondary">{t('videos.complementaryOnlyHint')}</p>
            </div>
          </>
        )}
        <Field>
          <Label htmlFor="duration_minutes">{t('videos.formDuration')}</Label>
          <Input
            id="duration_minutes"
            name="duration_minutes"
            type="number"
            min={1}
            step={1}
            defaultValue={durationSecondsToMinutes(video?.duration_seconds)}
          />
        </Field>
        <div className="flex items-center justify-between gap-4 rounded-[var(--radius-input)] border border-border bg-surface px-4 py-3">
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">{t('videos.formEquipment')}</p>
            <p className="mt-0.5 text-xs text-muted">{t('videos.formEquipmentHint')}</p>
          </div>
          <input type="hidden" name="requires_equipment" value={requiresEquipment ? 'true' : 'false'} />
          <button
            type="button"
            role="switch"
            aria-checked={requiresEquipment}
            aria-label={t('videos.formEquipment')}
            onClick={() => setRequiresEquipment((value) => !value)}
            className={`relative h-7 w-12 shrink-0 rounded-full transition-colors ${
              requiresEquipment ? 'bg-accent' : 'bg-border'
            }`}
          >
            <span
              className={`absolute top-0.5 left-0.5 h-6 w-6 rounded-full bg-white shadow transition-transform ${
                requiresEquipment ? 'translate-x-5' : 'translate-x-0'
              }`}
            />
          </button>
        </div>
        <Field>
          <Label htmlFor="level">{t('videos.formLevel')}</Label>
          <Select id="level" name="level" defaultValue={video?.level ?? ''}>
            <option value="">{t('videos.levelUnset')}</option>
            <option value="grands-debutants">{t('videos.levelGrandsDebutants')}</option>
            <option value="debutants">{t('videos.levelDebutants')}</option>
            <option value="debutants-intermediaires">{t('videos.levelDebutantsIntermediaires')}</option>
            <option value="debutants-confirmes">{t('videos.levelDebutantsConfirmes')}</option>
            <option value="intermediaires">{t('videos.levelIntermediaires')}</option>
            <option value="tous-niveaux">{t('videos.levelTousNiveaux')}</option>
          </Select>
        </Field>
        <Field>
          <Label htmlFor="status">{t('videos.formStatus')}</Label>
          <Select id="status" name="status" defaultValue={video?.status ?? 'draft'}>
            <option value="draft">{t('videos.statusDraft')}</option>
            <option value="published">{t('videos.statusPublished')}</option>
            <option value="archived">{t('videos.statusArchived')}</option>
          </Select>
        </Field>
        <Field>
          <Label htmlFor="week_number">{t('videos.formWeek')}</Label>
          <Input id="week_number" name="week_number" type="number" defaultValue={video?.week_number ?? 1} />
        </Field>
        <Field>
          <Label htmlFor="recommended_weeks">{t('videos.formRecommendedWeeks')}</Label>
          <Input
            id="recommended_weeks"
            name="recommended_weeks"
            type="number"
            min={1}
            max={52}
            placeholder={t('videos.formRecommendedWeeksPlaceholder')}
            defaultValue={video?.recommended_weeks ?? ''}
          />
          <p className="text-xs text-secondary">{t('videos.formRecommendedWeeksHint')}</p>
        </Field>
        <Field>
          <Label htmlFor="order_in_week">{t('videos.formOrder')}</Label>
          <Input
            id="order_in_week"
            name="order_in_week"
            type="number"
            defaultValue={video?.order_in_week ?? 1}
          />
        </Field>
        <ImageUploadField
          className="md:col-span-2"
          label={t('videos.formThumbnail')}
          urlFieldName="thumbnail_url"
          fileFieldName="thumbnail_file"
          defaultUrl={video?.thumbnail_url}
          cropAspect={IMAGE_CROP_ASPECT.sessionThumbnail}
        />
        <Field className="md:col-span-2">
          <Label htmlFor="description">{t('videos.formDescription')}</Label>
          <Textarea id="description" name="description" rows={3} defaultValue={video?.description ?? ''} />
        </Field>
        {isComplementarySessionType(type) ? (
          <ExerciseListEditor library={library} initialExercises={exercises} />
        ) : (
          <div className="rounded-[var(--radius-input)] border border-border-subtle bg-surface-elevated p-4 md:col-span-2">
            <p className="text-sm text-secondary">
              {type === 'mobility' ? t('videos.mobilityOnlyHint') : t('videos.signatureOnlyHint')}
            </p>
          </div>
        )}
      </div>
      <Button type="submit" disabled={loading}>
        {loading ? t('common.saving') : t('common.save')}
      </Button>
      {video ? (
        <DeleteResourceButton
          label={t('videos.delete')}
          confirmMessage={t('videos.deleteConfirm', { name: video.title })}
          redirectTo="/videos"
          onDelete={() => deleteVideo(video.id)}
        />
      ) : null}
    </form>
  );
}
