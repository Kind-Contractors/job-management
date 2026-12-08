// The sections a report PHOTO can be filed under, in the order every screen, the client preview and the PDF show them. This is the one
// list for photos - screens import it rather than writing their own, so a section can't be missing from one place and silently dropped.
//
// "Other Photos" (value 'other') is for photos that are not part of the before/during/after sequence: drone shots, close-ups of an
// issue the client should see, and so on. It is PHOTOS ONLY: videos keep their own three sections (VIDEO_PHASES in reportVideoRules.ts),
// and the database refuses 'other' for a video (report_videos_phase_allowed).
//
// Mirrors the database enum public.photo_phase. Pure constants - no React, no network.

export type PhotoPhase = 'before' | 'during' | 'after' | 'other';

export const PHOTO_PHASES: readonly PhotoPhase[] = ['before', 'during', 'after', 'other'];

/** The sequence sections, shown together; Other Photos is shown as a separate section after them on every screen. */
export const SEQUENCE_PHOTO_PHASES: readonly PhotoPhase[] = ['before', 'during', 'after'];
export const OTHER_PHOTO_PHASE: PhotoPhase = 'other';

/** The section heading: "Before", "During", "After", "Other Photos". */
export const PHOTO_SECTION_LABEL: Record<PhotoPhase, string> = {
  before: 'Before',
  during: 'During',
  after: 'After',
  other: 'Other Photos',
};

/**
 * The short name used for one photo: its client-report tag (for Other Photos: "Other", then "Other 2", "Other 3"... - see photoTag in
 * clientReportPhotoLayout.ts) and in phrases like "Delete other photo".
 */
export const PHOTO_TAG_LABEL: Record<PhotoPhase, string> = {
  before: 'Before',
  during: 'During',
  after: 'After',
  other: 'Other',
};

export function isPhotoPhase(value: unknown): value is PhotoPhase {
  return typeof value === 'string' && (PHOTO_PHASES as readonly string[]).includes(value);
}
