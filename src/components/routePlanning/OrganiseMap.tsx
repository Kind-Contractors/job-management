import { useEffect, useMemo, useRef } from 'react';
import type { GInfoWindow, GMarker, GoogleMapsApi } from '../../lib/googleMapsLoader';
import { isAdditiveClick, organiseMapFit, organiseMarkerStyle, organiseMarkerSvg, organiseMarkerTitle } from '../../lib/organiseView';
import { useGoogleMap } from './useGoogleMap';

/** One marker: a building and the visits at it (they share its coordinates). */
export interface MapPlace {
  buildingId: string;
  buildingName: string;
  lat: number;
  lng: number;
  /** Marker fill: the group's colour, the area's colour before a plan exists, or white for "not in a group". */
  fill: string;
  /** Postcode centre, not the exact entrance. */
  approximate: boolean;
  /** Short line under the name in the tooltip (group or area). */
  label: string;
  items: { key: string; jobId: string; title: string; detail: string }[];
}

interface OrganiseMapProps {
  places: MapPlace[];
  selectedKeys: ReadonlySet<string>;
  /** A marker was clicked: its visits, and whether Ctrl/Shift/Cmd was held (add to the selection instead of replacing it). */
  onPick: (keys: string[], additive: boolean) => void;
  onOpenJob: (jobId: string) => void;
  /** The restricted browser key (googleMapsKey()); null = not set up here, so no map is shown. */
  apiKey: string | null;
}

/**
 * Organise > Groups map, on a GOOGLE map. One marker per building, coloured by its group (or area before a plan exists), white
 * with a grey ring when not in a group, a dark ring when selected, a dashed ring when the point is only a postcode's centre.
 * Hovering shows the building, its group or area and its visits. Clicking a marker selects its visits in the list (Ctrl/Shift/Cmd
 * adds them instead) and opens a window to reach each job's routing details. Without a key - or if Google refuses it - a message
 * replaces the map and the lists keep working. Loaded lazily from OrganiseTab.
 */
export default function OrganiseMap(props: OrganiseMapProps) {
  if (!props.apiKey) {
    return (
      <div className="flex h-full min-h-[560px] w-full items-center justify-center bg-neutral-50 px-6 text-center text-[12px] text-neutral-600" data-testid="organise-map-unavailable" data-map="none">
        The map is not available: Google Maps is not set up here (no restricted browser key). The lists on the left still work - pick and group visits there.
      </div>
    );
  }
  return <GoogleOrganiseMap {...props} apiKey={props.apiKey} />;
}

/** The window opened from a marker: the building and each visit there, with a link to its routing details. Built as DOM nodes (text only). */
function popupContent(place: MapPlace, selectedKeys: ReadonlySet<string>, onOpenJob: (jobId: string) => void): HTMLElement {
  const root = document.createElement('div');
  root.className = 'text-[12px]';
  root.setAttribute('data-testid', 'organise-map-popup');
  const name = document.createElement('div');
  name.className = 'mb-1 font-semibold';
  name.textContent = place.buildingName;
  root.appendChild(name);
  for (const i of place.items) {
    const row = document.createElement('div');
    row.className = `flex items-center gap-2 px-1 py-0.5${selectedKeys.has(i.key) ? ' bg-teal-100' : ''}`;
    const text = document.createElement('span');
    text.className = 'min-w-0 flex-1';
    text.textContent = i.title;
    const detail = document.createElement('span');
    detail.className = 'block text-[10.5px] text-neutral-500';
    detail.textContent = i.detail;
    text.appendChild(detail);
    const link = document.createElement('button');
    link.type = 'button';
    link.className = 'cursor-pointer text-[11px] text-teal-700 hover:underline';
    link.textContent = 'Routing details';
    link.addEventListener('click', () => onOpenJob(i.jobId));
    row.append(text, link);
    root.appendChild(row);
  }
  return root;
}

const iconFor = (api: GoogleMapsApi, place: MapPlace, selected: boolean) => {
  const { url, size } = organiseMarkerSvg(organiseMarkerStyle(place, selected));
  // Centred on the building (not hanging below it like a pin).
  return api.Size && api.Point ? { url, scaledSize: new api.Size(size, size), anchor: new api.Point(size / 2, size / 2) } : { url };
};

function GoogleOrganiseMap({ places, selectedKeys, onPick, onOpenJob, apiKey }: OrganiseMapProps & { apiKey: string }) {
  const holder = useRef<HTMLDivElement | null>(null);
  const { api, map, problem } = useGoogleMap(apiKey, holder);
  // The latest values for handlers on Google objects (they outlive a render).
  const latest = useRef({ places, selectedKeys, onPick, onOpenJob });
  latest.current = { places, selectedKeys, onPick, onOpenJob };
  const markers = useRef(new Map<string, GMarker>());
  const info = useRef<{ win: GInfoWindow; buildingId: string | null } | null>(null);

  // The places are rebuilt on every render of the tab: compare what they show, not the array.
  const placesKey = useMemo(() => JSON.stringify(places.map((p) => [p.buildingId, p.lat, p.lng, p.fill, p.approximate, p.label, p.items.map((i) => [i.key, i.title, i.detail])])), [places]);
  const selectionKey = [...selectedKeys].sort().join('|');
  const isSelected = (p: MapPlace, keys: ReadonlySet<string>) => p.items.some((i) => keys.has(i.key));

  // A true side effect: markers are Google objects - (re)made when the places shown change, removed after.
  useEffect(() => {
    if (!api || !map) return undefined;
    const made = new Map<string, GMarker>();
    if (!info.current && api.InfoWindow) info.current = { win: new api.InfoWindow(), buildingId: null };
    for (const place of latest.current.places) {
      const selected = isSelected(place, latest.current.selectedKeys);
      const m = new api.Marker({ map, position: { lat: place.lat, lng: place.lng }, title: organiseMarkerTitle(place), icon: iconFor(api, place, selected), zIndex: selected ? 1000 : 10 });
      m.addListener('click', (e) => {
        const now = latest.current;
        now.onPick(place.items.map((i) => i.key), isAdditiveClick(e?.domEvent));
        if (info.current) {
          info.current.win.setContent(popupContent(place, now.selectedKeys, (id) => latest.current.onOpenJob(id)));
          info.current.win.open({ map, anchor: m });
          info.current.buildingId = place.buildingId;
        }
      });
      made.set(place.buildingId, m);
    }
    markers.current = made;
    return () => {
      made.forEach((m) => m.setMap(null));
      if (info.current) { info.current.win.close(); info.current.buildingId = null; }
    };
  }, [api, map, placesKey]);

  // A true side effect: the selection changed (here or in the list) - restyle the markers and refresh an open window's highlights.
  useEffect(() => {
    if (!api || !map) return;
    const { places: now, selectedKeys: keys } = latest.current;
    for (const place of now) {
      const m = markers.current.get(place.buildingId);
      const selected = isSelected(place, keys);
      m?.setIcon?.(iconFor(api, place, selected));
      m?.setZIndex?.(selected ? 1000 : 10);
    }
    const open = info.current?.buildingId ? now.find((p) => p.buildingId === info.current!.buildingId) : null;
    if (open && info.current) info.current.win.setContent(popupContent(open, keys, (id) => latest.current.onOpenJob(id)));
  }, [api, map, placesKey, selectionKey]);

  // A true side effect: clicking the map itself closes the window (as before).
  useEffect(() => {
    if (!map?.addListener) return undefined;
    const l = map.addListener('click', () => { info.current?.win.close(); if (info.current) info.current.buildingId = null; });
    return () => l.remove();
  }, [map]);

  // A true side effect: re-frame the map when the set of places changes (filters) - not when the selection or colours change.
  const fit = organiseMapFit(places);
  const fitKey = JSON.stringify(fit);
  useEffect(() => {
    if (!api || !map || fit.kind === 'none') return;
    if (fit.kind === 'point') {
      map.setCenter({ lat: fit.lat, lng: fit.lng });
      map.setZoom(fit.zoom);
      return;
    }
    const b = new api.LatLngBounds();
    b.extend({ lat: fit.south, lng: fit.west });
    b.extend({ lat: fit.north, lng: fit.east });
    map.fitBounds(b, 30);
    // Never closer than street level for a tight cluster (Google's fitBounds has no maximum zoom of its own).
    const l = map.addListener?.('idle', () => {
      l?.remove();
      const z = map.getZoom?.();
      if (z != null && z > fit.maxZoom) map.setZoom(fit.maxZoom);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, map, fitKey]);

  // A true side effect: visits picked in the list are brought into view (keeps the zoom; only pans when none of them is on screen).
  const selectedPlaces = places.filter((p) => isSelected(p, selectedKeys));
  const panKey = selectedPlaces.map((p) => p.buildingId).join(',');
  useEffect(() => {
    if (!map || selectedPlaces.length === 0) return;
    const bounds = map.getBounds?.();
    if (bounds && !selectedPlaces.some((p) => bounds.contains({ lat: p.lat, lng: p.lng }))) map.panTo?.({ lat: selectedPlaces[0].lat, lng: selectedPlaces[0].lng });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, panKey]);

  return (
    <div className="relative h-full min-h-[560px] w-full" data-testid="google-organise-map" data-map="google">
      <div ref={holder} className="h-full min-h-[560px] w-full" />
      {!api && !problem && <div className="absolute inset-0 flex items-center justify-center bg-neutral-50 text-[12px] text-neutral-500">Loading Google Map…</div>}
      {problem && (
        <div role="alert" className="absolute inset-0 flex items-center justify-center bg-neutral-50 px-6 text-center text-[12px] text-missed-fg" data-testid="organise-map-problem">
          {problem} The lists on the left still work.
        </div>
      )}
    </div>
  );
}
