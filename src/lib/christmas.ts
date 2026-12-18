import { useSyncExternalStore } from 'react';

/**
 * Christmas 2026: decorations, the gift message and the festive touches on a few empty/success screens. Temporary by date -
 * nothing here needs removing by hand. Shown from 1 December 2026 through the whole of 26 December 2026 (device local time);
 * from 27 December it is gone everywhere, including in a tab left open across that midnight (see subscribeSeason).
 */
export const CHRISTMAS_START = new Date(2026, 11, 1);
/** Exclusive: the first moment the experience is no longer shown. */
export const CHRISTMAS_END = new Date(2026, 11, 27);

export function isChristmasSeason(now: Date = new Date()): boolean {
  return now >= CHRISTMAS_START && now < CHRISTMAS_END;
}

// setTimeout can't wait longer than this; a longer wait simply re-checks when it fires.
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Calls `onChange` when the season starts or ends while the app is open. */
function subscribeSeason(onChange: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    const now = Date.now();
    const next = [CHRISTMAS_START.getTime(), CHRISTMAS_END.getTime()].find((t) => t > now);
    if (next === undefined) return;
    timer = setTimeout(() => {
      onChange();
      schedule();
    }, Math.min(next - now + 1000, MAX_TIMEOUT_MS));
  };
  schedule();
  return () => clearTimeout(timer);
}

export function useChristmasSeason(): boolean {
  return useSyncExternalStore(subscribeSeason, () => isChristmasSeason(), () => isChristmasSeason());
}

// --- Festive animations on/off -------------------------------------------------------------------------------------------
// Off when the device asks for reduced motion, or when the user turned them off from the Christmas message (remembered in
// this browser only; a convenience, so storage that is blocked or cleared just means they are on again).

const MOTION_OFF_KEY = 'kc-christmas-2026-motion-off';
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const motionListeners = new Set<() => void>();

function readUserMotionOff(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(MOTION_OFF_KEY) === '1';
  } catch {
    return false;
  }
}

let userMotionOff = readUserMotionOff();

export function setFestiveMotionOff(off: boolean): void {
  userMotionOff = off;
  try {
    if (off) localStorage.setItem(MOTION_OFF_KEY, '1');
    else localStorage.removeItem(MOTION_OFF_KEY);
  } catch {
    // Not remembered in this browser - it still applies until the page is reloaded.
  }
  motionListeners.forEach((l) => l());
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

function subscribeMotion(onChange: () => void): () => void {
  motionListeners.add(onChange);
  const media = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(REDUCED_MOTION_QUERY) : null;
  media?.addEventListener('change', onChange);
  return () => {
    motionListeners.delete(onChange);
    media?.removeEventListener('change', onChange);
  };
}

export interface FestiveMotion {
  /** True when festive animations may play. */
  enabled: boolean;
  /** The device asks for reduced motion - the user's own toggle can't turn animations back on. */
  reducedBySystem: boolean;
  userOff: boolean;
}

let lastMotion: FestiveMotion = { enabled: true, reducedBySystem: false, userOff: false };
function getMotion(): FestiveMotion {
  const reducedBySystem = prefersReducedMotion();
  if (lastMotion.reducedBySystem !== reducedBySystem || lastMotion.userOff !== userMotionOff) {
    lastMotion = { enabled: !reducedBySystem && !userMotionOff, reducedBySystem, userOff: userMotionOff };
  }
  return lastMotion;
}

export function useFestiveMotion(): FestiveMotion {
  return useSyncExternalStore(subscribeMotion, getMotion, getMotion);
}
