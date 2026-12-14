import { useEffect, useRef } from 'react';
import type { GOverlay } from '../../lib/googleMapsLoader';
import type { CrewRouteView } from '../../lib/routeView';
import { useGoogleMap } from './useGoogleMap';

interface GoogleRoutesMapProps {
  crews: CrewRouteView[];
  yard: { lat: number; lng: number } | null;
  yardLabel: string | null;
  selectedStopId: string | null;
  onSelectStop: (stopId: string) => void;
  /** The restricted public Maps key (googleMapsKey()). */
  apiKey: string;
}

/**
 * The routes of one day on a GOOGLE map (read-only), for every routes source: Google results, hand-made plans, older OptimoRoute
 * plans and saved versions. Numbered stops in route order and the yard. Each crew's line is the path routeView worked out: a driving
 * path stored when an older plan was optimised with OptimoRoute is drawn solid; otherwise the stops are joined in order with dashed
 * straight lines (yard -> visits -> yard), which are not the road. Google Route Optimization results never carry a road path (none is
 * requested from Google or stored), so they are always dashed. Clicking a stop selects it in the list. Nothing here can move,
 * reorder or lock anything.
 */
export default function GoogleRoutesMap({ crews, yard, yardLabel, selectedStopId, onSelectStop, apiKey }: GoogleRoutesMapProps) {
  const holder = useRef<HTMLDivElement | null>(null);
  // The latest click handler, so a new function each render does not redraw the map; and what the map was last fitted to, so selecting a
  // stop (or any redraw) never throws away the manager's zoom - the view only re-fits when the places shown change.
  const onSelectRef = useRef(onSelectStop);
  onSelectRef.current = onSelectStop;
  const fittedTo = useRef('');
  const { api, map, problem } = useGoogleMap(apiKey, holder);

  // A true side effect: markers and lines are Google objects, redrawn when the day or the selection changes and removed after.
  useEffect(() => {
    if (!api || !map) return undefined;
    const overlays: GOverlay[] = [];
    const bounds = new api.LatLngBounds();
    let any = false;
    const extend = (p: { lat: number; lng: number }) => { bounds.extend(p); any = true; };
    for (const c of crews) {
      const stops = c.stops.filter((s) => s.facts?.lat != null && s.facts?.lng != null);
      const line = c.path.map(([lat, lng]) => ({ lat, lng }));
      if (c.pathKind === 'road' && line.length > 1) {
        // A driving path stored when this day was optimised with OptimoRoute (never a Google result): solid, as on the old map.
        overlays.push(new api.Polyline({ map, path: line, strokeColor: c.colour, strokeOpacity: 0.85, strokeWeight: 4, clickable: false }));
      } else if (c.pathKind === 'straight' && line.length > 1) {
        // The stops joined in order (yard -> visits -> yard), dashed: not the road.
        overlays.push(new api.Polyline({
          map, path: line, strokeOpacity: 0, clickable: false,
          icons: [{ icon: { path: 'M 0,-1 0,1', strokeOpacity: 0.85, strokeColor: c.colour, scale: 3 }, offset: '0', repeat: '14px' }],
        }));
      }
      for (const s of stops) {
        const selected = s.stopId === selectedStopId;
        const m = new api.Marker({
          map, position: { lat: s.facts!.lat!, lng: s.facts!.lng! }, title: `${s.sequence}. ${s.facts!.buildingName}`, zIndex: selected ? 1000 : 10 + s.sequence,
          label: { text: String(s.sequence), color: '#ffffff', fontWeight: '600', fontSize: '12px' },
          icon: { path: api.SymbolPath.CIRCLE, scale: selected ? 15 : 12, fillColor: c.colour, fillOpacity: 1, strokeColor: selected ? '#1C281C' : '#ffffff', strokeWeight: selected ? 3 : 2 },
        });
        m.addListener('click', () => onSelectRef.current(s.stopId));
        overlays.push(m);
        extend({ lat: s.facts!.lat!, lng: s.facts!.lng! });
      }
    }
    if (yard) {
      overlays.push(new api.Marker({
        map, position: yard, title: `Yard - every route starts and ends here${yardLabel ? `: ${yardLabel}` : ''}`, zIndex: 2000,
        label: { text: 'YARD', color: '#ffffff', fontWeight: '600', fontSize: '10px' },
        icon: { path: api.SymbolPath.CIRCLE, scale: 17, fillColor: '#1C281C', fillOpacity: 1, strokeColor: '#ffffff', strokeWeight: 2 },
      }));
      extend(yard);
    }
    const places = JSON.stringify([yard, ...crews.flatMap((c) => c.stops.map((s) => [s.facts?.lat ?? null, s.facts?.lng ?? null]))]);
    if (any && fittedTo.current !== places) {
      map.fitBounds(bounds, 40);
      fittedTo.current = places;
    }
    return () => { overlays.forEach((o) => o.setMap(null)); };
  }, [api, map, crews, yard, yardLabel, selectedStopId]);

  return (
    <div className="relative h-full min-h-[560px] w-full" data-testid="google-routes-map" data-map="google">
      <div ref={holder} className="h-full min-h-[560px] w-full" />
      {!api && !problem && <div className="absolute inset-0 flex items-center justify-center bg-neutral-50 text-[12px] text-neutral-500">Loading Google Map…</div>}
      {problem && <div role="alert" className="absolute inset-0 flex items-center justify-center bg-neutral-50 px-6 text-center text-[12px] text-missed-fg" data-testid="google-map-problem">{problem}</div>}
    </div>
  );
}
