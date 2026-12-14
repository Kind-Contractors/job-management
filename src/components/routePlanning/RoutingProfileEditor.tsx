import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BuildingRow, JobRow, Technician } from '../../domain/types';
import type { BuildingRouting, FieldProvenance, FieldSource, JobRoutingProfile } from '../../domain/routing';
import { listJobHistory } from '../../repository/routingDurationsRepository';
import HistoryPanel from './HistoryPanel';
import {
  approveJobRoutingProfile, emptyJobRoutingProfile, saveBuildingRouting, saveJobRoutingProfile, setBuildingPostcode,
} from '../../repository/routingRepository';
import { extractUkPostcode, normalisePostcode, resolveFlexibility, suggestPreferredTechnician } from '../../lib/routingData';
import { useAuth } from '../../auth/AuthProvider';
import { routingKeys, useBuildingRouting, useCapabilities, useJobRoutingProfiles, useRoutingSettings } from './routingQueries';
import AiSuggestionsPanel, { aiKey } from './AiSuggestionsPanel';
import { markAiSuggestionsUsed, rejectAiSuggestion, type AiSuggestion } from '../../repository/routingAiRepository';
import { applyAiSuggestion, FORM_KEYS, formValueFor, sameValue } from '../../lib/aiSuggestions';
import { lookupPostcode } from '../../lib/geocode';

/** The form input each AI field fills - focused when the manager chooses "Edit". */
const FIELD_INPUT_LABEL: Record<AiSuggestion['field'], string> = {
  min_crew: 'Minimum crew',
  time_window: 'Window from',
  flexibility: 'Days earlier',
  required_capabilities: 'Needs',
  duration_1p_min: 'Time on site, one person (minutes)',
  duration_2p_min: 'Time on site, two people (minutes)',
  vehicle_height_limit_m: 'Vehicle height limit (m)',
  site_access_hours: 'Site open from',
};

interface RoutingProfileEditorProps {
  job: JobRow;
  building: BuildingRow | null;
  technicians: Technician[];
  onClose: () => void;
}

const field = 'border border-neutral-300 px-2 py-1 text-[12.5px] text-ink outline-none focus:border-teal';
const toInt = (v: string): number | null => (v.trim() === '' ? null : Number.isFinite(Number(v)) ? Math.round(Number(v)) : null);
const toNum = (v: string): number | null => (v.trim() === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * The planning facts of one job (and its building) - edited by the manager. History and the address only ever offer
 * SUGGESTIONS with a "Use" button; nothing is filled in silently. Every field remembers where its value came from.
 */
/** The status as SAVED (not the form's working copy), so it changes the moment a save lands. */
function savedStatus(saved: JobRoutingProfile | undefined): string {
  if (!saved) return 'Not saved yet';
  return saved.status === 'approved' ? `Approved${saved.approvedBy ? ` by ${saved.approvedBy}` : ''}` : 'Draft';
}

export default function RoutingProfileEditor({ job, building, technicians, onClose }: RoutingProfileEditorProps) {
  const queryClient = useQueryClient();
  const { session } = useAuth();
  const actor = session?.user.email ?? 'manager';
  const profiles = useJobRoutingProfiles();
  const buildingRoutingQuery = useBuildingRouting();
  const capabilities = useCapabilities();
  const settings = useRoutingSettings();
  const history = useQuery({ queryKey: ['routing', 'history', job.id], queryFn: () => listJobHistory(job.id), meta: { persist: false } });

  const initialProfile = profiles.data?.get(job.id) ?? emptyJobRoutingProfile(job.id);
  const initialBuilding: BuildingRouting = buildingRoutingQuery.data?.get(job.buildingId) ?? {
    buildingId: job.buildingId, lat: null, lng: null, geocodeSource: null, vehicleHeightLimitM: null, accessFrom: null, accessTo: null, fieldSources: {}, notes: null,
  };
  const [p, setP] = useState<JobRoutingProfile>(initialProfile);
  const [b, setB] = useState<BuildingRouting>(initialBuilding);
  const [postcodeDraft, setPostcodeDraft] = useState(building?.postcode ?? '');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  /** AI suggestions used in the form and not yet saved. */
  const [used, setUsed] = useState<Map<string, AiSuggestion>>(new Map());
  const [lookingUp, setLookingUp] = useState(false);

  const stamp = (source: FieldSource, suggestionId?: string, basis?: string): FieldProvenance => ({
    source, at: new Date().toISOString(), by: actor, ...(suggestionId ? { suggestionId } : {}), ...(basis ? { basis } : {}),
  });

  const takeSuggestion = (s: AiSuggestion, mode: 'accept' | 'edit') => {
    const next = applyAiSuggestion(p, b, s, capabilities.data ?? []);
    const keys = FORM_KEYS[s.field];
    setP({ ...next.profile, fieldSources: { ...next.profile.fieldSources, ...Object.fromEntries((keys.profile ?? []).map((k) => [k, stamp('ai_accepted', s.id)])) } });
    setB({ ...next.building, fieldSources: { ...next.building.fieldSources, ...Object.fromEntries((keys.building ?? []).map((k) => [k, stamp('ai_accepted', s.id)])) } });
    setUsed((prev) => new Map(prev).set(s.id, s));
    setSaved(null);
    if (mode === 'edit') {
      // Event handler side effect: put the cursor in the field the value went into, so it can be changed before saving.
      const label = FIELD_INPUT_LABEL[s.field];
      setTimeout(() => (document.querySelector(`[data-testid="routing-profile-editor"] [aria-label="${label}"]`) as HTMLElement | null)?.focus(), 0);
    }
  };
  const setJob = <K extends keyof JobRoutingProfile>(key: K, value: JobRoutingProfile[K], source: FieldSource = 'manual', basis?: string) =>
    setP((prev) => ({ ...prev, [key]: value, fieldSources: { ...prev.fieldSources, [key]: stamp(source, undefined, basis) } }));
  const setBld = <K extends keyof BuildingRouting>(key: K, value: BuildingRouting[K], source: FieldSource = 'manual') =>
    setB((prev) => ({ ...prev, [key]: value, fieldSources: { ...prev.fieldSources, [key]: stamp(source) } }));

  const preferredSuggestion = suggestPreferredTechnician(job.visits);
  const suggestedPostcode = !normalisePostcode(building?.postcode) ? extractUkPostcode(building?.address) : null;
  const defaultFlex = resolveFlexibility(null, settings.data ?? null, job.frequencyType);
  const techName = (id: string | null) => technicians.find((t) => t.id === id)?.name ?? 'Unknown';
  const activeCaps = (capabilities.data ?? []).filter((c) => c.isActive || p.requiredCapabilityIds.includes(c.id));

  const save = useMutation({
    mutationFn: async (approve: boolean) => {
      setError(null);
      if (p.minCrew === 2 && p.duration2pMin == null) throw new Error('A two-person job needs its two-person time on site.');
      if ((p.windowFrom == null) !== (p.windowTo == null)) throw new Error('Give both ends of the time window, or neither.');
      if ((b.lat == null) !== (b.lng == null)) throw new Error('Give both latitude and longitude, or neither.');
      if (b.lat != null && (Math.abs(b.lat) > 90 || Math.abs(b.lng!) > 180)) throw new Error('Those coordinates are out of range.');
      if ((b.accessFrom == null) !== (b.accessTo == null)) throw new Error('Give both site opening times, or neither.');
      const pc = postcodeDraft.trim();
      if (pc && normalisePostcode(pc) !== normalisePostcode(building?.postcode)) await setBuildingPostcode(job.buildingId, pc);
      await saveBuildingRouting(b);
      await saveJobRoutingProfile(p, initialProfile.requiredCapabilityIds);
      if (approve) await approveJobRoutingProfile(job.id, actor);
      // Record each AI suggestion that went into the saved details: accepted as suggested, edited (changed before saving), or
      // rejected when its value was cleared again.
      const caps = capabilities.data ?? [];
      const outcome = [...used.values()].map((s) => {
        const now = formValueFor(s.field, p, b, caps);
        const empty = now == null || (Array.isArray(now) && now.length === 0);
        const edited = s.field === 'required_capabilities'
          ? !(s.value as string[]).every((c) => (now as string[]).includes(c))
          : !sameValue(now, s.value);
        return { s, empty, edited, now };
      });
      await markAiSuggestionsUsed(outcome.filter((o) => !o.empty).map((o) => ({ id: o.s.id, edited: o.edited, value: o.now })), actor);
      for (const o of outcome.filter((x) => x.empty)) await rejectAiSuggestion(o.s.id, actor);
    },
    onSuccess: (_d, approve) => {
      setUsed(new Map());
      queryClient.invalidateQueries({ queryKey: aiKey(job.id) });
      setSaved(approve ? 'Saved and approved.' : 'Saved as draft.');
      queryClient.invalidateQueries({ queryKey: routingKeys.all });
      queryClient.invalidateQueries({ queryKey: ['buildingRows'] });
      queryClient.invalidateQueries({ queryKey: ['jobRows'] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : 'Could not save.'),
  });

  const source = (src: Record<string, FieldProvenance>, key: string) =>
    src[key] ? <span className="ml-1 text-[10.5px] text-neutral-500" title={src[key].basis}>({src[key].source === 'history' ? 'from history' : src[key].source === 'ai_accepted' ? 'AI, accepted' : 'entered'})</span> : null;

  return (
    <aside className="fixed inset-y-0 right-0 z-50 flex w-[460px] max-w-full flex-col border-l border-neutral-300 bg-white shadow-xl" aria-label="Routing details" data-testid="routing-profile-editor">
      <div className="flex flex-none items-start gap-2 border-b border-divider px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="font-heading text-[10px] font-semibold tracking-[0.16em] text-neutral-600 uppercase">Routing details</div>
          <div className="truncate text-[14px] font-semibold text-ink">{job.buildingName} · {job.jobSummary}</div>
          <div className="text-[11.5px] text-neutral-600">
            {job.clientName} · {job.frequency} · {savedStatus(profiles.data?.get(job.id))}
          </div>
        </div>
        <button onClick={onClose} aria-label="Close" className="cursor-pointer px-2 py-1 text-[15px] leading-none text-neutral-600 hover:bg-neutral-100">×</button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-[12.5px]">
        <AiSuggestionsPanel jobId={job.id} capabilities={capabilities.data ?? []} actor={actor} usedIds={new Set(used.keys())} onUse={takeSuggestion} />
        <HistoryPanel
          history={history.data}
          loading={history.isLoading}
          capabilities={capabilities.data ?? []}
          profile={p}
          onUseDuration={(key, minutes, basis) => setJob(key, minutes, 'history', basis)}
          onUseCrew={(people, basis) => setJob('minCrew', people, 'history', basis)}
          onUseCapability={(id, basis) => setJob('requiredCapabilityIds', [...new Set([...p.requiredCapabilityIds, id])], 'history', basis)}
        />
        {/* Location */}
        <section className="mb-4">
          <h3 className="mb-1.5 font-heading text-[11px] font-semibold tracking-[0.12em] text-neutral-700 uppercase">Location</h3>
          <div className="text-[11.5px] text-neutral-600">{building?.address || 'No address'}</div>
          <label className="mt-1.5 flex items-center gap-2">
            <span className="w-24 text-neutral-600">Postcode</span>
            <input value={postcodeDraft} onChange={(e) => setPostcodeDraft(e.target.value)} className={`${field} w-28`} aria-label="Postcode" />
            {suggestedPostcode && normalisePostcode(postcodeDraft) !== suggestedPostcode && (
              <button type="button" onClick={() => setPostcodeDraft(suggestedPostcode)} className="cursor-pointer text-[11.5px] text-teal-700 hover:underline">
                Use {suggestedPostcode} (found in the address)
              </button>
            )}
          </label>
          <div className="mt-1.5 flex items-center gap-2">
            <span className="w-24 text-neutral-600">Coordinates</span>
            <input value={b.lat ?? ''} onChange={(e) => { setBld('lat', toNum(e.target.value)); setB((prev) => ({ ...prev, geocodeSource: 'manual' })); }} placeholder="Latitude" aria-label="Latitude" className={`${field} w-28`} />
            <input value={b.lng ?? ''} onChange={(e) => { setBld('lng', toNum(e.target.value)); setB((prev) => ({ ...prev, geocodeSource: 'manual' })); }} placeholder="Longitude" aria-label="Longitude" className={`${field} w-28`} />
            <button
              type="button"
              disabled={lookingUp || !normalisePostcode(postcodeDraft)}
              onClick={async () => {
                setLookingUp(true);
                setError(null);
                try {
                  const r = await lookupPostcode(postcodeDraft);
                  setB((prev) => ({
                    ...prev, lat: r.lat, lng: r.lng, geocodeSource: 'postcode',
                    fieldSources: { ...prev.fieldSources, lat: stamp('manual'), lng: stamp('manual') },
                  }));
                } catch (e) {
                  setError(e instanceof Error ? e.message : 'Could not look up the postcode.');
                } finally {
                  setLookingUp(false);
                }
              }}
              className="cursor-pointer text-[11.5px] whitespace-nowrap text-teal-700 hover:underline disabled:cursor-default disabled:text-neutral-400 disabled:no-underline"
            >
              {lookingUp ? 'Looking up…' : 'Look up from postcode'}
            </button>
          </div>
          <div className="mt-0.5 text-[11px] text-neutral-500">
            Needed for route planning.{' '}
            {b.geocodeSource === 'postcode' && b.lat != null ? 'These are the postcode’s centre point (approximate) - replace them with the exact entrance if it matters. ' : ''}
            The look-up sends only the postcode to postcodes.io.
          </div>
        </section>

        {/* Time on site */}
        <section className="mb-4">
          <h3 className="mb-1.5 font-heading text-[11px] font-semibold tracking-[0.12em] text-neutral-700 uppercase">Time on site</h3>
          {([['duration1pMin', 'One person'], ['duration2pMin', 'Two people']] as const).map(([key, label]) => (
            <div key={key} className="mb-1.5">
              <label className="flex items-center gap-2">
                <span className="w-24 text-neutral-600">{label}</span>
                <input value={p[key] ?? ''} onChange={(e) => setJob(key, toInt(e.target.value))} aria-label={`Time on site, ${label.toLowerCase()} (minutes)`} className={`${field} w-20`} />
                <span className="text-neutral-600">min</span>
                {source(p.fieldSources, key)}
              </label>
            </div>
          ))}
          <div className="text-[11px] text-neutral-500">The two values are separate - the two-person time is never worked out from the one-person time. Past figures are under From past visits.</div>
        </section>

        {/* Crew, window, flexibility */}
        <section className="mb-4 flex flex-col gap-1.5">
          <h3 className="font-heading text-[11px] font-semibold tracking-[0.12em] text-neutral-700 uppercase">Crew and timing</h3>
          <div className="flex items-center gap-2" role="radiogroup" aria-label="Minimum crew">
            <span className="w-24 text-neutral-600">Minimum crew</span>
            {([1, 2] as const).map((n) => (
              <label key={n} className="flex items-center gap-1">
                <input type="radio" name="min-crew" checked={p.minCrew === n} onChange={() => setJob('minCrew', n)} /> {n === 1 ? '1 person' : '2 people'}
              </label>
            ))}
            {source(p.fieldSources, 'minCrew')}
          </div>
          <div className="flex items-center gap-2">
            <span className="w-24 text-neutral-600">Arrive between</span>
            <input type="time" value={p.windowFrom ?? ''} onChange={(e) => setJob('windowFrom', e.target.value || null)} aria-label="Window from" className={field} />
            <span>and</span>
            <input type="time" value={p.windowTo ?? ''} onChange={(e) => setJob('windowTo', e.target.value || null)} aria-label="Window to" className={field} />
          </div>
          <div className="ml-[104px] text-[11px] text-neutral-500">Only for a real fixed appointment. Leave empty otherwise.</div>
          <div className="flex items-center gap-2">
            <span className="w-24 text-neutral-600">Can move</span>
            <input value={p.flexDaysBefore ?? ''} onChange={(e) => setJob('flexDaysBefore', toInt(e.target.value))} placeholder={String(defaultFlex.before)} aria-label="Days earlier" className={`${field} w-14`} />
            <span>days earlier,</span>
            <input value={p.flexDaysAfter ?? ''} onChange={(e) => setJob('flexDaysAfter', toInt(e.target.value))} placeholder={String(defaultFlex.after)} aria-label="Days later" className={`${field} w-14`} />
            <span>later</span>
          </div>
          <div className="ml-[104px] text-[11px] text-neutral-500">Empty = the default for {job.frequency.toLowerCase()} jobs ({defaultFlex.before}/{defaultFlex.after}).</div>
        </section>

        {/* Equipment and tickets */}
        <section className="mb-4">
          <h3 className="mb-1.5 font-heading text-[11px] font-semibold tracking-[0.12em] text-neutral-700 uppercase">Needs</h3>
          {activeCaps.length === 0 ? (
            <div className="text-[11.5px] text-neutral-500">No equipment or tickets set up yet (Setup tab).</div>
          ) : (
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {activeCaps.map((c) => (
                <label key={c.id} className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={p.requiredCapabilityIds.includes(c.id)}
                    onChange={(e) =>
                      setJob('requiredCapabilityIds', e.target.checked ? [...p.requiredCapabilityIds, c.id] : p.requiredCapabilityIds.filter((x) => x !== c.id))
                    }
                  />
                  {c.label} <span className="text-[10.5px] text-neutral-500">({c.kind === 'ticket' ? 'ticket' : 'equipment'})</span>
                </label>
              ))}
            </div>
          )}
        </section>

        {/* Preferred operative */}
        <section className="mb-4">
          <h3 className="mb-1.5 font-heading text-[11px] font-semibold tracking-[0.12em] text-neutral-700 uppercase">Preferred operative</h3>
          <div className="flex flex-wrap items-center gap-2">
            <select value={p.preferredTechnicianId ?? ''} onChange={(e) => setJob('preferredTechnicianId', e.target.value || null)} aria-label="Preferred operative" className={field}>
              <option value="">No preference</option>
              {technicians.filter((t) => t.isActive || t.id === p.preferredTechnicianId).map((t) => (
                <option key={t.id} value={t.id}>{t.name}</option>
              ))}
            </select>
            {p.preferredTechnicianId && (
              <select value={p.preferenceStrength ?? 'preferred'} onChange={(e) => setJob('preferenceStrength', e.target.value as 'preferred' | 'required')} aria-label="Preference strength" className={field}>
                <option value="preferred">Preferred</option>
                <option value="required">Must be them</option>
              </select>
            )}
          </div>
          {preferredSuggestion && preferredSuggestion.technicianId !== p.preferredTechnicianId && (
            <div className="mt-1 text-[11px] text-neutral-500">
              Did {preferredSuggestion.share} of the last {preferredSuggestion.of} visits: {techName(preferredSuggestion.technicianId)}{' '}
              <button type="button" onClick={() => setJob('preferredTechnicianId', preferredSuggestion.technicianId, 'history')} className="cursor-pointer text-teal-700 hover:underline">Use</button>
            </div>
          )}
        </section>

        {/* Site */}
        <section className="mb-4 flex flex-col gap-1.5">
          <h3 className="font-heading text-[11px] font-semibold tracking-[0.12em] text-neutral-700 uppercase">Site</h3>
          <div className="flex items-center gap-2">
            <span className="w-24 text-neutral-600">Height limit</span>
            <input value={b.vehicleHeightLimitM ?? ''} onChange={(e) => setBld('vehicleHeightLimitM', toNum(e.target.value))} aria-label="Vehicle height limit (m)" className={`${field} w-20`} />
            <span>m</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="w-24 text-neutral-600">Site open</span>
            <input type="time" value={b.accessFrom ?? ''} onChange={(e) => setBld('accessFrom', e.target.value || null)} aria-label="Site open from" className={field} />
            <span>to</span>
            <input type="time" value={b.accessTo ?? ''} onChange={(e) => setBld('accessTo', e.target.value || null)} aria-label="Site open to" className={field} />
          </div>
          <div className="text-[11px] text-neutral-500">Key codes and keyholder details stay in the building&apos;s internal access notes and are never used for planning.</div>
        </section>

        {job.pricePerVisit == null && (
          <section className="mb-4">
            <h3 className="mb-1.5 font-heading text-[11px] font-semibold tracking-[0.12em] text-neutral-700 uppercase">Value for planning</h3>
            <label className="flex items-center gap-2">
              <span className="w-24 text-neutral-600">£ per visit</span>
              <input value={p.planningValue ?? ''} onChange={(e) => setJob('planningValue', toNum(e.target.value))} aria-label="Planning value per visit" className={`${field} w-24`} />
            </label>
            <div className="text-[11px] text-neutral-500">This job is variably priced, so it has no fixed price to count towards a day&apos;s revenue.</div>
          </section>
        )}

        <label className="flex flex-col gap-1">
          <span className="text-neutral-600">Planning notes</span>
          <textarea value={p.notes ?? ''} onChange={(e) => setJob('notes', e.target.value || null)} rows={2} className={field} />
        </label>
      </div>

      <div className="flex flex-none flex-wrap items-center gap-2 border-t border-divider px-4 py-3">
        {error && <div role="alert" className="w-full text-[11.5px] text-missed-fg">{error}</div>}
        {saved && !error && <div role="status" className="w-full text-[11.5px] text-done-fg">{saved}</div>}
        <button onClick={() => save.mutate(false)} disabled={save.isPending} className="cursor-pointer border border-neutral-300 px-3 py-1.5 text-xs font-semibold text-ink hover:bg-neutral-100 disabled:opacity-60">
          Save draft
        </button>
        <button onClick={() => save.mutate(true)} disabled={save.isPending} className="cursor-pointer bg-teal px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-60">
          {save.isPending ? 'Saving…' : 'Save and approve'}
        </button>
        <span className="text-[11px] text-neutral-500">Only approved details are used for planning.</span>
      </div>
    </aside>
  );
}
