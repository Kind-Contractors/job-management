import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BuildingRow } from '../../domain/types';
import type { BuildingRouting, PlanningArea } from '../../domain/routing';
import { listBuildingRows } from '../../repository/buildingsRepository';
import {
  createPlanningArea, currentActor, saveBuildingRouting, setBuildingPostcode, updatePlanningArea, type PlanningAreaInput,
} from '../../repository/routingRepository';
import { locationReason, locationStatus, lookupPostcodes, type LocationStatus } from '../../lib/geocode';
import { normalisePostcode } from '../../lib/routingData';
import { isRoutingNotSetUp, postcodesNotFoundKey, routingKeys, useBuildingRouting, usePlanningAreas, usePostcodesNotFound } from './routingQueries';

const field = 'border border-neutral-300 px-2 py-1 text-[12.5px] text-ink outline-none focus:border-teal';
const h2 = 'font-heading text-[12px] font-semibold tracking-[0.12em] text-neutral-700 uppercase';
const btn = 'cursor-pointer border px-2.5 py-1 text-xs font-semibold disabled:cursor-default disabled:opacity-50';

interface Found {
  building: BuildingRow;
  postcode: string;
  from: 'building' | 'address';
  point: { lat: number; lng: number } | null;
}

/**
 * Building locations: which buildings can go on the map, and a bulk look-up of the rest by postcode (postcodes.io - only
 * the postcodes are sent). Results are shown for review and saved only when the manager confirms. Every building that
 * cannot be located is listed with the reason; nothing is skipped silently.
 */
export function LocationsSection() {
  const queryClient = useQueryClient();
  const buildings = useQuery({ queryKey: ['buildingRows'], queryFn: listBuildingRows });
  const routing = useBuildingRouting();
  const notFoundList = usePostcodesNotFound();
  const [found, setFound] = useState<Found[] | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const statuses = useMemo(
    () => {
      const notFound = new Set(notFoundList.data ?? []);
      return (buildings.data ?? []).map((b) => ({ b, s: locationStatus(b, routing.data?.get(b.id), notFound) as LocationStatus }));
    },
    [buildings.data, routing.data, notFoundList.data],
  );
  const located = statuses.filter((x) => x.s.kind === 'located');
  const lookable = statuses.filter((x) => x.s.kind === 'postcode');
  const cannot = statuses.filter((x) => x.s.kind !== 'located' && x.s.kind !== 'postcode');

  const lookUp = useMutation({
    mutationFn: async () => {
      const list = lookable.map((x) => ({ b: x.b, s: x.s as Extract<LocationStatus, { kind: 'postcode' }> }));
      const points = await lookupPostcodes(list.map((x) => x.s.postcode));
      return list.map((x) => ({ building: x.b, postcode: x.s.postcode, from: x.s.from, point: points.get(x.s.postcode) ?? null }));
    },
    onSuccess: (rows) => {
      setError(null);
      setNotice(null);
      setFound(rows);
      // Remember the postcodes the service did not know, so no list goes on calling them "can be looked up".
      const missing = rows.filter((r) => !r.point).map((r) => r.postcode);
      queryClient.setQueryData<string[]>(postcodesNotFoundKey, (prev) => [...new Set([...(prev ?? []), ...missing])]);
      setChosen(new Set(rows.filter((r) => r.point).map((r) => r.building.id)));
    },
    onError: (e) => setError(e instanceof Error ? e.message : 'The look-up failed.'),
  });

  const saveAll = useMutation({
    mutationFn: async () => {
      const rows = (found ?? []).filter((r) => r.point && chosen.has(r.building.id));
      const at = new Date().toISOString();
      const actor = await currentActor();
      for (const r of rows) {
        // The postcode found in the address becomes the building's postcode (logged), so it is not looked up twice.
        if (r.from === 'address' && !normalisePostcode(r.building.postcode)) await setBuildingPostcode(r.building.id, r.postcode);
        const prev: BuildingRouting | undefined = routing.data?.get(r.building.id);
        const prov = { source: 'manual' as const, at, by: actor, basis: `Centre of postcode ${r.postcode} (postcodes.io)` };
        await saveBuildingRouting({
          buildingId: r.building.id, vehicleHeightLimitM: prev?.vehicleHeightLimitM ?? null, accessFrom: prev?.accessFrom ?? null,
          accessTo: prev?.accessTo ?? null, notes: prev?.notes ?? null,
          lat: r.point!.lat, lng: r.point!.lng, geocodeSource: 'postcode',
          fieldSources: { ...(prev?.fieldSources ?? {}), lat: prov, lng: prov },
        });
      }
      return rows.length;
    },
    onSuccess: (n) => {
      setError(null);
      setFound(null);
      setNotice(`${n} building location${n === 1 ? '' : 's'} saved (postcode centre - approximate; replace with the exact entrance in a job's routing details if it matters).`);
      queryClient.invalidateQueries({ queryKey: routingKeys.all });
      queryClient.invalidateQueries({ queryKey: ['buildingRows'] });
    },
    onError: (e) => {
      setError(e instanceof Error ? e.message : 'Saving failed.');
      queryClient.invalidateQueries({ queryKey: routingKeys.all });
    },
  });

  const notFound = (found ?? []).filter((r) => !r.point);
  return (
    <section className="border border-neutral-300 bg-white p-3" data-testid="routing-locations">
      <h2 className={h2}>Building locations</h2>
      <div className="mt-1 text-[12px] text-neutral-700 tabular-nums" data-testid="locations-counts">
        {located.length} located · {lookable.length} can be looked up by postcode · {cannot.length} cannot be located yet
      </div>
      <div className="mt-0.5 text-[11px] text-neutral-500">The look-up sends only postcodes to postcodes.io and gives each postcode&apos;s centre point. Nothing is saved until you confirm.</div>
      {error && <div role="alert" className="mt-1.5 text-[11.5px] text-missed-fg">{error}</div>}
      {notice && !error && <div role="status" className="mt-1.5 text-[11.5px] text-done-fg">{notice}</div>}

      {!found && (
        <button disabled={lookUp.isPending || lookable.length === 0} onClick={() => lookUp.mutate()} className={`${btn} mt-2 border-teal text-teal-700 hover:bg-teal-100`}>
          {lookUp.isPending ? 'Looking up…' : `Look up ${lookable.length} postcode${lookable.length === 1 ? '' : 's'}`}
        </button>
      )}

      {found && (
        <div className="mt-2" data-testid="locations-review">
          <table className="w-full border-collapse text-[12px]">
            <thead>
              <tr className="text-left text-neutral-600">
                <th className="py-1 pr-2 font-normal" />
                <th className="py-1 pr-2 font-normal">Building</th>
                <th className="py-1 pr-2 font-normal">Postcode</th>
                <th className="py-1 font-normal">Result</th>
              </tr>
            </thead>
            <tbody>
              {found.map((r) => (
                <tr key={r.building.id} className="border-t border-divider">
                  <td className="py-1 pr-2">
                    <input
                      type="checkbox"
                      aria-label={`Save location for ${r.building.name}`}
                      disabled={!r.point}
                      checked={chosen.has(r.building.id)}
                      onChange={(e) => setChosen((prev) => { const n = new Set(prev); if (e.target.checked) n.add(r.building.id); else n.delete(r.building.id); return n; })}
                    />
                  </td>
                  <td className="py-1 pr-2">{r.building.name}</td>
                  <td className="py-1 pr-2 tabular-nums">{r.postcode}{r.from === 'address' ? <span className="text-neutral-500"> (from the address)</span> : ''}</td>
                  <td className={`py-1 tabular-nums ${r.point ? 'text-ink' : 'text-missed-fg'}`}>{r.point ? `${r.point.lat}, ${r.point.lng}` : 'Postcode not found - check it in the address'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="mt-2 flex items-center gap-2">
            <button disabled={saveAll.isPending || chosen.size === 0} onClick={() => saveAll.mutate()} className={`${btn} border-teal bg-teal text-white`}>
              {saveAll.isPending ? 'Saving…' : `Save ${chosen.size} location${chosen.size === 1 ? '' : 's'}`}
            </button>
            <button onClick={() => setFound(null)} className={`${btn} border-neutral-300 text-ink hover:bg-neutral-100`}>Cancel</button>
            {notFound.length > 0 && <span className="text-[11.5px] text-missed-fg">{notFound.length} not found</span>}
          </div>
        </div>
      )}

      {cannot.length > 0 && (
        <details className="mt-2 text-[12px]" data-testid="locations-cannot">
          <summary className="cursor-pointer text-neutral-700">Cannot be located yet ({cannot.length})</summary>
          <ul className="mt-1 flex flex-col gap-0.5">
            {cannot.map(({ b, s }) => <li key={b.id}><span className="font-semibold">{b.name}</span> - {locationReason(s)}</li>)}
          </ul>
        </details>
      )}
    </section>
  );
}

// ---- Areas ----------------------------------------------------------------------------------------------------------------
const PALETTE = ['#1E544B', '#73C17F', '#B7791F', '#2B6CB0', '#9B2C2C', '#6B46C1', '#2C7A7B', '#C05621'];

function AreaForm({ area, nextOrder, onDone }: { area: PlanningArea | null; nextOrder: number; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(area?.name ?? '');
  const [colour, setColour] = useState(area?.colour ?? PALETTE[nextOrder % PALETTE.length]);
  const [districts, setDistricts] = useState((area?.postcodeDistricts ?? []).join(', '));
  const [order, setOrder] = useState(String(area?.sortOrder ?? nextOrder));
  const [isActive, setIsActive] = useState(area?.isActive ?? true);
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: async () => {
      const input: PlanningAreaInput = { name, colour, postcodeDistricts: districts.split(/[,\s/]+/), sortOrder: Number(order) || 0, isActive };
      if (area) await updatePlanningArea(area.id, input);
      else await createPlanningArea(input);
    },
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: routingKeys.all }); onDone(); },
    onError: (e) => setError(e instanceof Error ? e.message : 'Could not save.'),
  });
  return (
    <div className="mt-2 flex flex-col gap-2 border border-neutral-200 bg-neutral-50 p-2 text-[12.5px]" data-testid="area-form">
      <div className="flex flex-wrap items-center gap-2">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. London - East: Hackney, Bow & Poplar" aria-label="Area name" className={`${field} min-w-[280px] flex-1`} />
        <input type="color" value={colour} onChange={(e) => setColour(e.target.value)} aria-label="Area colour" className="h-7 w-10 cursor-pointer border border-neutral-300" />
        <input value={order} onChange={(e) => setOrder(e.target.value)} aria-label="Order" className={`${field} w-14`} />
        <label className="flex items-center gap-1.5"><input type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} /> In use</label>
      </div>
      <textarea value={districts} onChange={(e) => setDistricts(e.target.value)} rows={2} placeholder="Postcode districts, e.g. E2, E3, E8, E14 (EC1 also covers EC1A, EC1M ...)" aria-label="Area postcode districts" className={field} />
      {error && <div role="alert" className="text-[11.5px] text-missed-fg">{error}</div>}
      <div className="flex items-center gap-2">
        <button disabled={save.isPending || !name.trim()} onClick={() => save.mutate()} className={`${btn} border-teal bg-teal text-white`}>{area ? 'Save area' : 'Add area'}</button>
        <button onClick={onDone} className="cursor-pointer text-xs text-neutral-600 hover:underline">Cancel</button>
      </div>
    </div>
  );
}

/** Planning areas: Luke's named geographic groups (postcode districts + a map colour). */
export function AreasSection() {
  const areas = usePlanningAreas();
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const list = areas.data ?? [];
  if (areas.error && isRoutingNotSetUp(areas.error)) {
    return (
      <section className="border border-neutral-300 bg-white p-3" data-testid="routing-areas">
        <h2 className={h2}>Areas</h2>
        <div role="alert" className="mt-1 text-[12px] text-due-fg">Areas need the planning-areas database update (20261206100000) applied first.</div>
      </section>
    );
  }
  return (
    <section className="border border-neutral-300 bg-white p-3" data-testid="routing-areas">
      <div className="flex items-center gap-2">
        <h2 className={h2}>Areas</h2>
        {editing !== 'new' && <button onClick={() => setEditing('new')} className={`${btn} ml-auto border-teal text-teal-700 hover:bg-teal-100`}>+ Add area</button>}
      </div>
      <div className="mt-0.5 text-[11px] text-neutral-500">Named groups of postcode districts, like the Area / Cluster column in the master schedule. Nearby jobs in different areas can still be grouped together when planning.</div>
      {editing === 'new' && <AreaForm area={null} nextOrder={list.length} onDone={() => setEditing(null)} />}
      <ul className="mt-2">
        {list.map((a) => (
          <li key={a.id} className="border-b border-divider py-1.5 text-[12.5px] last:border-b-0" data-testid="area-row">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-block h-3 w-3 border border-neutral-400" style={{ background: a.colour }} aria-hidden />
              <span className={`font-semibold ${a.isActive ? 'text-ink' : 'text-neutral-400'}`}>{a.name}</span>
              <span className="text-neutral-600">{a.postcodeDistricts.join(', ') || 'no districts yet'}</span>
              <button onClick={() => setEditing(a.id)} className="ml-auto cursor-pointer text-xs text-teal-700 hover:underline">Edit</button>
            </div>
            {editing === a.id && <AreaForm area={a} nextOrder={a.sortOrder} onDone={() => setEditing(null)} />}
          </li>
        ))}
        {list.length === 0 && editing !== 'new' && <li className="text-[12px] text-neutral-500">No areas yet.</li>}
      </ul>
    </section>
  );
}
