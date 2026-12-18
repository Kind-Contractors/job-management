import type { CSSProperties } from 'react';
import { useChristmasSeason, useFestiveMotion } from '../../lib/christmas';

const COLOURS = ['var(--kc-xmas-red)', 'var(--kc-xmas-gold)', 'var(--kc-xmas-green)', '#e4f0c3', 'var(--kc-xmas-snow)'];
const PIECE_COUNT = 30;
// Fixed, spread-out values (not random) so every burst looks the same and renders the same on the server and in the browser.
const pieces = Array.from({ length: PIECE_COUNT }, (_, i) => {
  const spread = ((i * 47) % 100) / 100 - 0.5;
  return {
    colour: COLOURS[i % COLOURS.length],
    x: `${Math.round(spread * 420)}px`,
    y: `${150 + ((i * 29) % 110)}px`,
    r: `${((i * 83) % 540) - 270}deg`,
    delay: `${(i % 6) * 0.05}s`,
    round: i % 3 === 0,
  };
});

interface FestiveConfettiProps {
  /** `absolute` fills the nearest positioned parent (a card); `fixed` bursts from the top of the screen. */
  placement?: 'absolute' | 'fixed';
}

/** One short burst of confetti, played once when it mounts. Nothing at all outside the season or with animations off. */
export default function FestiveConfetti({ placement = 'absolute' }: FestiveConfettiProps) {
  const season = useChristmasSeason();
  const motion = useFestiveMotion();
  if (!season || !motion.enabled) return null;
  return (
    <div
      aria-hidden="true"
      data-testid="festive-confetti"
      className={`kc-festive pointer-events-none overflow-hidden ${placement === 'fixed' ? 'fixed inset-x-0 top-0 z-40 h-[60vh]' : 'absolute inset-0'}`}
    >
      {pieces.map((p, i) => (
        <span
          key={i}
          className="kc-confetti-piece"
          style={
            {
              background: p.colour,
              borderRadius: p.round ? '50%' : '1px',
              '--kc-x': p.x,
              '--kc-y': p.y,
              '--kc-r': p.r,
              '--kc-delay': p.delay,
            } as CSSProperties
          }
        />
      ))}
    </div>
  );
}
