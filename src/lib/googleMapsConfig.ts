/**
 * The browser key for the Google Maps JavaScript API (VITE_GOOGLE_MAPS_API_KEY). Public by design, like the Supabase publishable
 * key: it is safe to ship only because it is RESTRICTED in the Google Cloud console - to this website's address and to the Maps
 * JavaScript API alone (docs/google-maps-key-setup.md). Never put any other Google key here (the Route Optimization relay uses
 * no key at all). Absent or malformed means no map anywhere in Route Planning (Routes and Organise > Groups): a message says so and
 * the lists keep working. There is no other map provider.
 */
const SHAPE = /^[A-Za-z0-9_-]{20,80}$/;

export function normaliseMapsKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const k = raw.trim();
  return SHAPE.test(k) ? k : null;
}

export const googleMapsKey = (): string | null => normaliseMapsKey(import.meta.env.VITE_GOOGLE_MAPS_API_KEY);
