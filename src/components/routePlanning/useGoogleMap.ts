import { useEffect, useState, type RefObject } from 'react';
import { GOOGLE_MAPS_FAILURE, loadGoogleMaps, onGoogleMapsFailure, type GMap, type GoogleMapsApi } from '../../lib/googleMapsLoader';

const LONDON = { lat: 51.507, lng: -0.128 };

/**
 * One Google map in the given element, created once the Maps API has loaded (through the shared loader - the only way Route
 * Planning loads Google Maps). `problem` is set when the API cannot be downloaded or Google refuses the key, so the caller can show
 * a message instead of a blank map. Used by the Routes map and the Organise > Groups map.
 */
export function useGoogleMap(apiKey: string, holder: RefObject<HTMLDivElement | null>): { api: GoogleMapsApi | null; map: GMap | null; problem: string | null } {
  const [api, setApi] = useState<GoogleMapsApi | null>(null);
  const [map, setMap] = useState<GMap | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  // A true side effect: the Maps script and the map live outside React, so they are created once the element exists.
  useEffect(() => {
    let alive = true;
    const off = onGoogleMapsFailure((m) => { if (alive) setProblem(m); });
    loadGoogleMaps(apiKey).then(
      (g) => {
        if (!alive || !holder.current) return;
        setApi(g);
        setMap(new g.Map(holder.current, { center: LONDON, zoom: 10, mapTypeControl: false, streetViewControl: false, fullscreenControl: true, clickableIcons: false }));
      },
      (e: unknown) => { if (alive) setProblem(e instanceof Error ? e.message : GOOGLE_MAPS_FAILURE); },
    );
    return () => { alive = false; off(); };
  }, [apiKey, holder]);

  return { api, map, problem };
}
