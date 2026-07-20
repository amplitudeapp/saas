/** Valeurs 1–120 en base = minutes (legacy) ; au-delà = secondes. */
export function normalizeDurationSeconds(seconds: number | null | undefined): number {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return 0;
  if (seconds <= 120) return Math.round(seconds * 60);
  return Math.round(seconds);
}

export function durationSecondsToMinutes(seconds: number | null | undefined): number {
  const normalized = normalizeDurationSeconds(seconds);
  if (normalized <= 0) return 0;
  return Math.max(1, Math.round(normalized / 60));
}
