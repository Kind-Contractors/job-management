import { useRef, useState, type KeyboardEvent } from 'react';
import { setFestiveMotionOff, useChristmasSeason, useFestiveMotion } from '../../lib/christmas';
import { backdropDismiss } from '../../lib/dialogHooks';
import FestiveConfetti from './FestiveConfetti';

function GiftIcon({ className = '' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <rect x="3.5" y="10" width="17" height="10.5" rx="1" fill="var(--kc-xmas-red)" />
      <rect x="2.5" y="7" width="19" height="4" rx="1" fill="#c93a31" />
      <rect x="10.6" y="7" width="2.8" height="13.5" fill="var(--kc-xmas-gold)" />
      <path
        d="M12 7C10.5 4 7.2 3.3 6.6 5.2 6 7 9.6 7 12 7zm0 0c1.5-3 4.8-3.7 5.4-1.8C18 7 14.4 7 12 7z"
        fill="none"
        stroke="var(--kc-xmas-gold)"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
    </svg>
  );
}

interface ChristmasGiftButtonProps {
  /**
   * `icon` (default): the small gift in a header. `strip`: a slim full-width row under a header that has no room for one more
   * control - the technician's on a phone, whose date and buttons already fill the row.
   */
  variant?: 'icon' | 'strip';
  /** Responsive display classes, e.g. 'hidden sm:flex' - which of two placements shows at which width. */
  display?: string;
}

/**
 * The gift that opens the Christmas message, in each app's header (manager, technician, waste reporter). Renders nothing outside
 * the season (src/lib/christmas.ts), so every header goes back to exactly how it was on 27 December.
 */
export default function ChristmasGiftButton({ variant = 'icon', display = 'flex' }: ChristmasGiftButtonProps) {
  const season = useChristmasSeason();
  const motion = useFestiveMotion();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  if (!season) return null;

  const close = () => {
    setOpen(false);
    buttonRef.current?.focus();
  };
  const gift = (
    <span className={`flex ${motion.enabled ? 'kc-gift-nudge' : ''}`}>
      <GiftIcon className="h-[18px] w-[18px]" />
    </span>
  );

  return (
    <>
      {variant === 'strip' ? (
        <button
          ref={buttonRef}
          type="button"
          onClick={() => setOpen(true)}
          data-testid="christmas-gift-strip"
          className={`kc-festive ${display} h-9 w-full flex-none cursor-pointer items-center justify-center gap-2 rounded-none border-b border-divider bg-white text-[12.5px] font-semibold text-teal hover:bg-neutral-100`}
        >
          {gift}
          A Christmas message for you
        </button>
      ) : (
        <button
          ref={buttonRef}
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Open Christmas message"
          title="A Christmas message"
          data-testid="christmas-gift"
          className={`kc-festive ${display} h-7 w-6 flex-none cursor-pointer items-center justify-center hover:bg-neutral-200 lg:w-7`}
        >
          {gift}
        </button>
      )}
      {open && <ChristmasMessageDialog onClose={close} />}
    </>
  );
}

/** Presentational: the Christmas card. Closes on Close, Escape or a click outside the card. */
export function ChristmasMessageDialog({ onClose }: { onClose: () => void }) {
  const motion = useFestiveMotion();
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onClose();
    }
  };

  return (
    <div
      className="kc-festive fixed inset-0 z-[80] flex items-center justify-center bg-ink/40 px-4"
      onKeyDown={onKeyDown}
      {...backdropDismiss(onClose)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="christmas-message-title"
        data-testid="christmas-message"
        className={`relative w-full max-w-[400px] overflow-hidden rounded-2xl bg-white text-ink shadow-xl ${motion.enabled ? 'kc-pop-in' : ''}`}
      >
        <div className="relative flex h-24 items-center justify-center bg-teal">
          {/* The ribbon round the "parcel" and the bow it's tied with. */}
          <span aria-hidden="true" className="absolute inset-y-0 left-1/2 w-3 -translate-x-1/2 bg-[var(--kc-xmas-gold)]/85" />
          <span aria-hidden="true" className="absolute inset-x-0 top-1/2 h-3 -translate-y-1/2 bg-[var(--kc-xmas-red)]/85" />
          <span aria-hidden="true" className="relative flex h-14 w-14 items-center justify-center rounded-full bg-white shadow-md">
            <GiftIcon className="h-8 w-8" />
          </span>
        </div>
        <FestiveConfetti />
        <div className="relative px-6 pt-5 pb-2 text-center">
          <h2 id="christmas-message-title" className="text-[20px] leading-snug font-semibold text-teal">
            Merry Christmas! <span aria-hidden="true">🎄</span>
          </h2>
          <p className="mt-3 text-[14px] leading-relaxed text-neutral-700">
            Wishing you and your loved ones a wonderful Christmas and a happy New Year.
          </p>
          <p className="mt-3 text-[14px] leading-relaxed font-semibold text-ink">Thank you for being part of Kind Contractors!</p>
        </div>
        <div className="relative flex items-center justify-between gap-3 px-6 pt-3 pb-5">
          {motion.reducedBySystem ? (
            <span className="text-[11.5px] leading-snug text-neutral-500">Animations are off: your device asks for reduced motion.</span>
          ) : (
            <label className="flex cursor-pointer items-center gap-2 text-[12px] text-neutral-600">
              <input
                type="checkbox"
                checked={motion.enabled}
                onChange={(e) => setFestiveMotionOff(!e.target.checked)}
                className="h-4 w-4 cursor-pointer accent-[var(--kc-xmas-green)]"
              />
              Festive animations
            </label>
          )}
          <button
            type="button"
            autoFocus
            onClick={onClose}
            className="cursor-pointer rounded-lg bg-teal px-5 py-2 text-[13.5px] font-semibold text-white hover:bg-teal-700"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
