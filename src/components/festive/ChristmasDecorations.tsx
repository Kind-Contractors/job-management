import type { AppRole } from '../../auth/AuthProvider';
import { useChristmasSeason, useFestiveMotion } from '../../lib/christmas';

const BULB_COLOURS = ['red', 'gold', 'green', 'snow'] as const;
// Enough 28px-spaced bulbs to span a 3360px-wide screen; the strip clips the rest.
const BULB_COUNT = 120;
const bulbs = Array.from({ length: BULB_COUNT }, (_, i) => ({
  colour: BULB_COLOURS[i % BULB_COLOURS.length],
  // Staggered so neighbouring bulbs never twinkle together.
  delay: `${-((i * 7) % 13) * 0.2}s`,
}));

/**
 * The string of lights along the top of the screen and Santa's sleigh crossing it now and then. Rendered once for every
 * signed-in role (App.tsx), never per page. Purely decorative: hidden from screen readers and never takes a click. `role` picks
 * the narrow-screen rules in global.css, since each app's header puts its buttons at a different height.
 */
export default function ChristmasDecorations({ role }: { role: AppRole }) {
  const season = useChristmasSeason();
  const motion = useFestiveMotion();
  if (!season) return null;
  return (
    <div aria-hidden="true" data-testid="christmas-decorations" data-role={role} className={`kc-festive ${motion.enabled ? '' : 'kc-motion-off'}`}>
      <div className="kc-lights">
        <div className="kc-lights__row">
          {bulbs.map((b, i) => (
            <span key={i} className={`kc-bulb kc-bulb--${b.colour}`} style={{ animationDelay: b.delay }} />
          ))}
        </div>
      </div>
      {motion.enabled && (
        <div className="kc-sleigh-lane">
          <div className="kc-sleigh" data-testid="christmas-sleigh">
            <SleighSvg />
          </div>
        </div>
      )}
    </div>
  );
}

function Reindeer({ x, rudolph = false }: { x: number; rudolph?: boolean }) {
  const brown = '#7a5230';
  return (
    <g>
      <ellipse cx={x + 8} cy={10} rx={6.5} ry={3} fill={brown} />
      <path d={`M${x + 13} 9 L${x + 16.5} 5.5`} stroke={brown} strokeWidth={2.4} strokeLinecap="round" />
      <circle cx={x + 17.2} cy={5} r={2} fill={brown} />
      <path
        d={`M${x + 3} 12l-2 5M${x + 5} 12.5l1 5M${x + 11} 12.5l2 5M${x + 13} 12l3 4`}
        stroke={brown}
        strokeWidth={1.1}
        strokeLinecap="round"
      />
      <path
        d={`M${x + 16.4} 3.4l-1-3.2M${x + 15.8} 1.6l-1.6-.7M${x + 18} 3.3l1-3.1M${x + 18.6} 1.4l1.4-.8`}
        stroke="#5b3d22"
        strokeWidth={0.8}
        strokeLinecap="round"
      />
      {rudolph && <circle cx={x + 19.3} cy={5.5} r={1} fill="var(--kc-xmas-red)" />}
    </g>
  );
}

function SleighSvg() {
  return (
    <svg width="84" height="21" viewBox="0 -2 92 23" role="presentation">
      <path d="M18 7Q40 3 57 6.5Q70 3.5 81 6" fill="none" stroke="var(--kc-xmas-gold)" strokeWidth={0.6} />
      <circle cx={7} cy={7.5} r={3.2} fill="var(--kc-xmas-green)" />
      <path d="M10 9q5-8 10 0z" fill="var(--kc-xmas-red)" />
      <circle cx={15} cy={3.4} r={2.2} fill="#f3d6b8" />
      <circle cx={15.6} cy={4.9} r={1.6} fill="var(--kc-xmas-snow)" />
      <path d="M12.6 2.6Q15-1.6 17.6 2.6z" fill="var(--kc-xmas-red)" />
      <circle cx={12.6} cy={2.2} r={0.9} fill="var(--kc-xmas-snow)" />
      <path d="M5 9h21a6 6 0 0 0 6-6V2h2v3a10 10 0 0 1-10 10H7z" fill="var(--kc-xmas-red)" />
      <path d="M3 18.5h29a3 3 0 0 0 3-3M10 15v3.5M26 15v3.5" fill="none" stroke="var(--kc-xmas-gold)" strokeWidth={1.2} strokeLinecap="round" />
      <Reindeer x={40} />
      <Reindeer x={64} rudolph />
    </svg>
  );
}
