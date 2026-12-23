import { useChristmasSeason } from '../../lib/christmas';

/**
 * A small seasonal line under an empty or "all done" state, e.g. "Queue clear". Adds to the existing message, never replaces it,
 * and renders nothing outside the season.
 */
export default function FestiveNote({ children, className = '' }: { children: string; className?: string }) {
  const season = useChristmasSeason();
  if (!season) return null;
  return (
    <div data-testid="festive-note" className={`text-[12px] text-neutral-500 ${className}`}>
      <span aria-hidden="true" className="mr-1 text-[var(--kc-xmas-green)]">
        ❄
      </span>
      {children}
    </div>
  );
}
