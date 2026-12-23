/**
 * Loads the Google Maps JavaScript API on demand, once per page - the one way Route Planning loads Google Maps (the Routes map and the
 * Organise > Groups map both use it, through useGoogleMap). The browser key is public by design - it is protected by its restrictions
 * in the Google Cloud console (this website's address only, Maps JavaScript API only), see docs/google-maps-key-setup.md. A key
 * problem (wrong referrer, API not enabled, billing) is reported through gm_authFailure and shown to the manager instead of a blank map.
 *
 * No dependency: the small slice of the API used here is typed below.
 */

export interface GLatLngLiteral { lat: number; lng: number }
export interface GListener { remove(): void }
/** What a click on a marker or the map passes to its handler (the browser event, for Ctrl/Shift/Cmd). */
export interface GMouseEvent { domEvent?: { ctrlKey?: boolean; shiftKey?: boolean; metaKey?: boolean } }
export interface GOverlay { setMap(map: GMap | null): void }
export interface GMarker extends GOverlay {
  addListener(event: string, handler: (e?: GMouseEvent) => void): unknown;
  setIcon?(icon: unknown): void;
  setZIndex?(z: number): void;
}
export interface GLatLngBoundsView { contains(p: GLatLngLiteral): boolean }
export interface GMap {
  fitBounds(bounds: GBounds, padding?: number): void;
  setCenter(c: GLatLngLiteral): void;
  setZoom(z: number): void;
  getZoom?(): number | undefined;
  panTo?(c: GLatLngLiteral): void;
  getBounds?(): GLatLngBoundsView | undefined | null;
  addListener?(event: string, handler: () => void): GListener;
}
export interface GBounds { extend(p: GLatLngLiteral): void }
export interface GInfoWindow {
  setContent(content: Node | string): void;
  open(opts: { map: GMap; anchor?: GMarker }): void;
  close(): void;
}
export interface GoogleMapsApi {
  Map: new (el: HTMLElement, opts: Record<string, unknown>) => GMap;
  Marker: new (opts: Record<string, unknown>) => GMarker;
  Polyline: new (opts: Record<string, unknown>) => GOverlay;
  LatLngBounds: new () => GBounds;
  SymbolPath: { CIRCLE: unknown };
  InfoWindow?: new (opts?: Record<string, unknown>) => GInfoWindow;
  Point?: new (x: number, y: number) => unknown;
  Size?: new (w: number, h: number) => unknown;
}

type MapsWindow = Window & { google?: { maps?: GoogleMapsApi }; gm_authFailure?: () => void; __jmsGoogleMapsReady?: () => void };

let loading: Promise<GoogleMapsApi> | null = null;
let loadedWithKey: string | null = null;
const failureListeners = new Set<(message: string) => void>();
let failed: string | null = null;

/** Called when Google refuses the key (referrer not allowed, API not enabled, billing off...). Returns an unsubscribe. */
export function onGoogleMapsFailure(cb: (message: string) => void): () => void {
  failureListeners.add(cb);
  if (failed) cb(failed);
  return () => { failureListeners.delete(cb); };
}

export const GOOGLE_MAPS_FAILURE = 'Google Maps refused to load. Check the Maps key restrictions (this website\'s address, Maps JavaScript API) and that billing is on for the Google Cloud project.';

export function loadGoogleMaps(key: string): Promise<GoogleMapsApi> {
  const w = window as MapsWindow;
  if (w.google?.maps && loadedWithKey === key) return Promise.resolve(w.google.maps);
  if (loading && loadedWithKey === key) return loading;
  if (loading && loadedWithKey !== key) return Promise.reject(new Error('Google Maps was already loaded with a different key; reload the page.'));
  loadedWithKey = key;
  failed = null;
  w.gm_authFailure = () => {
    failed = GOOGLE_MAPS_FAILURE;
    failureListeners.forEach((cb) => cb(GOOGLE_MAPS_FAILURE));
  };
  loading = new Promise<GoogleMapsApi>((resolve, reject) => {
    w.__jmsGoogleMapsReady = () => (w.google?.maps ? resolve(w.google.maps) : reject(new Error('Google Maps did not start.')));
    const script = document.createElement('script');
    script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&v=weekly&callback=__jmsGoogleMapsReady`;
    script.async = true;
    script.onerror = () => { loading = null; loadedWithKey = null; reject(new Error('Google Maps could not be downloaded.')); };
    document.head.appendChild(script);
  });
  return loading;
}
