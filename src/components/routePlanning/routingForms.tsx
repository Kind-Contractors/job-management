import { useState, type ReactNode } from 'react';
import type { JobRow, Technician } from '../../domain/types';
import type { BuildingRouting, Capability, FieldProvenance, FieldSource, JobRoutingProfile, RoutingSettings } from '../../domain/routing';
import type { AiSuggestion } from '../../repository/routingAiRepository';
import { emptyJobRoutingProfile } from '../../repository/routingRepository';
import { applyAiSuggestion, FORM_KEYS } from '../../lib/aiSuggestions';
import { extractUkPostcode, normalisePostcode, resolveFlexibility, suggestPreferredTechnician } from '../../lib/routingData';
import { emptyBuildingRouting, ROUTING_NOTES_MAX, STOP_WINDOW_NOTICE } from '../../lib/routingForm';
import { lookupPostcode } from '../../lib/geocode';

/**
 * The routing-details forms, shared by the Route Planning drawer (RoutingProfileEditor) and the Building Details page
 * (BuildingRoutingSection): BuildingRoutingForm edits the BUILDING's facts (building_routing + the building's postcode),
 * JobRoutingForm edits one JOB's facts (job_routing_profiles + job_required_capabilities). Each form is driven by its draft
 * hook below; saving is done by the caller with the same repository calls as before. History and AI only ever OFFER values
 * ("Use" / "Accept"); nothing is filled in silently, and every field remembers where its value came from.
 */

export const field = 'border border-neutral-300 px-2 py-1 text-[12.5px] text-ink outline-none focus:border-teal';
const toInt = (v: string): number | null => (v.trim() === '' ? null : Number.isFinite(Number(v)) ? Math.round(Number(v)) : null);
const toNum = (v: string): number | null => (v.trim() === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const heading = 'mb-1.5 font-heading text-[11px] font-semibold tracking-[0.12em] text-neutral-700 uppercase';

/** The form input each AI field fills - focused when the manager chooses "Edit". */
export const FIELD_INPUT_LABEL: Record<AiSuggestion['field'], string> = {
  min_crew: 'Minimum crew',
  time_window: 'Window from',
  flexibility: 'Days earlier',
  required_capabilities: 'Needs',
  duration_1p_min: 'Time on site, one person (minutes)',
  duration_2p_min: 'Time on site, two people (minutes)',
  vehicle_height_limit_m: 'Vehicle height limit (m)',
  site_access_hours: 'Site open from',
};

/** True when an AI field fills a BUILDING fact (height limit, opening hours) rather than a job fact. */
export const isBuildingAiField = (f: AiSuggestion['field']): boolean => !!FORM_KEYS[f].building?.length;

/** Puts the cursor in the input an AI value went into, inside `scope` (event-handler side effect, after React renders). */
export function focusAiField(scope: string, f: AiSuggestion['field']) {
  setTimeout(() => (document.querySelector(`${scope} [aria-label="${FIELD_INPUT_LABEL[f]}"]`) as HTMLElement | null)?.focus(), 0);
}

const stampFor = (actor: string) => (source: FieldSource, suggestionId?: string, basis?: string): FieldProvenance => ({
  source, at: new Date().toISOString(), by: actor, ...(suggestionId ? { suggestionId } : {}), ...(basis ? { basis } : {}),
});

/** "(entered)", "(from history)" or "(AI, accepted)" after a field, with the basis on hover. */
export function sourceTag(src: Record<string, FieldProvenance>, key: string): ReactNode {
  return src[key] ? (
    <span className="ml-1 text-[10.5px] text-neutral-500" title={src[key].basis}>
      ({src[key].source === 'history' ? 'from history' : src[key].source === 'ai_accepted' ? 'AI, accepted' : 'entered'})
    </span>
  ) : null;
}

// ---- drafts -------------------------------------------------------------------------------------------------------------

export interface BuildingRoutingDraft {
  b: BuildingRouting;
  setBld: <K extends keyof BuildingRouting>(key: K, value: BuildingRouting[K], source?: FieldSource) => void;
  /** A typed coordinate: the location is now manual, not a postcode centre. */
  setCoordinate: (key: 'lat' | 'lng', value: number | null) => void;
  /** Coordinates from a postcode look-up (approximate: the postcode's centre). */
  setLookedUp: (lat: number, lng: number) => void;
  postcodeDraft: string;
  setPostcodeDraft: (v: string) => void;
  /** AI suggestions used in this building form and not yet saved. */
  used: Map<string, AiSuggestion>;
  takeSuggestion: (s: AiSuggestion, caps: Capability[]) => void;
  clearUsed: () => void;
}

/** The working copy of a building's routing facts. `initial` is the SAVED record (or an empty one). */
export function useBuildingRoutingDraft(initial: BuildingRouting, initialPostcode: string, actor: string): BuildingRoutingDraft {
  const [b, setB] = useState<BuildingRouting>(initial);
  const [postcodeDraft, setPostcodeDraft] = useState(initialPostcode);
  const [used, setUsed] = useState<Map<string, AiSuggestion>>(new Map());
  const stamp = stampFor(actor);
  return {
    b,
    setBld: (key, value, source = 'manual') => setB((prev) => ({ ...prev, [key]: value, fieldSources: { ...prev.fieldSources, [key]: stamp(source) } })),
    setCoordinate: (key, value) => setB((prev) => ({ ...prev, [key]: value, geocodeSource: 'manual', fieldSources: { ...prev.fieldSources, [key]: stamp('manual') } })),
    setLookedUp: (lat, lng) => setB((prev) => ({ ...prev, lat, lng, geocodeSource: 'postcode', fieldSources: { ...prev.fieldSources, lat: stamp('manual'), lng: stamp('manual') } })),
    postcodeDraft,
    setPostcodeDraft,
    used,
    takeSuggestion: (s, caps) => {
      const next = applyAiSuggestion(emptyJobRoutingProfile(s.jobId), b, s, caps).building;
      const keys = FORM_KEYS[s.field].building ?? [];
      setB({ ...next, fieldSources: { ...next.fieldSources, ...Object.fromEntries(keys.map((k) => [k, stamp('ai_accepted', s.id)])) } });
      setUsed((prev) => new Map(prev).set(s.id, s));
    },
    clearUsed: () => setUsed(new Map()),
  };
}

export interface JobRoutingDraft {
  p: JobRoutingProfile;
  /** The form differs from what was last saved (provenance stamps ignored). */
  dirty: boolean;
  /** After a successful save: the current form is now the saved state. */
  markSaved: () => void;
  setJob: <K extends keyof JobRoutingProfile>(key: K, value: JobRoutingProfile[K], source?: FieldSource, basis?: string) => void;
  used: Map<string, AiSuggestion>;
  takeSuggestion: (s: AiSuggestion, caps: Capability[]) => void;
  clearUsed: () => void;
}

/** The working copy of one job's routing facts. `initial` is the SAVED profile (or an empty one). */
export function useJobRoutingDraft(initial: JobRoutingProfile, actor: string): JobRoutingDraft {
  const [p, setP] = useState<JobRoutingProfile>(initial);
  const [baseline, setBaseline] = useState<JobRoutingProfile>(initial);
  const [used, setUsed] = useState<Map<string, AiSuggestion>>(new Map());
  const stamp = stampFor(actor);
  return {
    p,
    dirty: !sameJobFacts(p, baseline),
    markSaved: () => setBaseline(p),
    setJob: (key, value, source = 'manual', basis) => setP((prev) => ({ ...prev, [key]: value, fieldSources: { ...prev.fieldSources, [key]: stamp(source, undefined, basis) } })),
    used,
    takeSuggestion: (s, caps) => {
      const next = applyAiSuggestion(p, emptyBuildingRouting(''), s, caps).profile;
      const keys = FORM_KEYS[s.field].profile ?? [];
      setP({ ...next, fieldSources: { ...next.fieldSources, ...Object.fromEntries(keys.map((k) => [k, stamp('ai_accepted', s.id)])) } });
      setUsed((prev) => new Map(prev).set(s.id, s));
    },
    clearUsed: () => setUsed(new Map()),
  };
}

/** Same editable job facts (provenance, status and approval ignored; equipment order ignored). */
export function sameJobFacts(a: JobRoutingProfile, b: JobRoutingProfile): boolean {
  const facts = (x: JobRoutingProfile) => JSON.stringify([
    x.duration1pMin, x.duration2pMin, x.minCrew, x.windowFrom?.slice(0, 5) ?? null, x.windowTo?.slice(0, 5) ?? null, x.flexDaysBefore, x.flexDaysAfter,
    x.preferredTechnicianId, x.preferredTechnicianId ? (x.preferenceStrength ?? 'preferred') : null, x.planningValue, x.notes?.trim() || null,
    [...x.requiredCapabilityIds].sort(),
  ]);
  return facts(a) === facts(b);
}

// ---- the building form --------------------------------------------------------------------------------------------------

export type BuildingFormSection = 'location' | 'site' | 'notes';

interface BuildingRoutingFormProps {
  draft: BuildingRoutingDraft;
  /** The building's address and SAVED postcode (buildings.address / buildings.postcode). */
  address: string | null;
  savedPostcode: string | null;
  onError: (message: string | null) => void;
  /** Which parts to show (default: all). */
  sections?: readonly BuildingFormSection[];
  /**
   * Show the address line and the postcode input (default true). Edit building has its own Address and Postcode fields, so it
   * passes false and keeps draft.postcodeDraft in step with its Postcode field - one postcode, used by the look-up too.
   */
  showPostcode?: boolean;
}

/** The building's own routing facts: where it is, when it is open, the height limit, and routing notes. */
export function BuildingRoutingForm({ draft, address, savedPostcode, onError, sections = ['location', 'site', 'notes'], showPostcode = true }: BuildingRoutingFormProps) {
  const { b, setBld, setCoordinate, setLookedUp, postcodeDraft, setPostcodeDraft } = draft;
  const [lookingUp, setLookingUp] = useState(false);
  const suggestedPostcode = !normalisePostcode(savedPostcode) ? extractUkPostcode(address) : null;
  return (
    <>
      {sections.includes('location') && (
        <section className="mb-4" data-testid="routing-location">
          <h3 className={heading}>Location</h3>
          {showPostcode && (
            <>
              <div className="text-[11.5px] text-neutral-600">{address || 'No address'}</div>
              <label className="mt-1.5 flex items-center gap-2">
                <span className="w-24 text-neutral-600">Postcode</span>
                <input value={postcodeDraft} onChange={(e) => setPostcodeDraft(e.target.value)} className={`${field} w-28`} aria-label="Postcode" />
                {suggestedPostcode && normalisePostcode(postcodeDraft) !== suggestedPostcode && (
                  <button type="button" onClick={() => setPostcodeDraft(suggestedPostcode)} className="cursor-pointer text-[11.5px] text-teal-700 hover:underline">
                    Use {suggestedPostcode} (found in the address)
                  </button>
                )}
              </label>
            </>
          )}
          <div className="mt-1.5 flex items-center gap-2">
            <span className="w-24 text-neutral-600">Coordinates</span>
            <input value={b.lat ?? ''} onChange={(e) => setCoordinate('lat', toNum(e.target.value))} placeholder="Latitude" aria-label="Latitude" className={`${field} w-28`} />
            <input value={b.lng ?? ''} onChange={(e) => setCoordinate('lng', toNum(e.target.value))} placeholder="Longitude" aria-label="Longitude" className={`${field} w-28`} />
            <button
              type="button"
              disabled={lookingUp || !normalisePostcode(postcodeDraft)}
              onClick={async () => {
                setLookingUp(true);
                onError(null);
                try {
                  const r = await lookupPostcode(postcodeDraft);
                  setLookedUp(r.lat, r.lng);
                } catch (e) {
                  onError(e instanceof Error ? e.message : 'Could not look up the postcode.');
                } finally {
                  setLookingUp(false);
                }
              }}
              className="cursor-pointer text-[11.5px] whitespace-nowrap text-teal-700 hover:underline disabled:cursor-default disabled:text-neutral-400 disabled:no-underline"
            >
              {lookingUp ? 'Looking up…' : 'Look up from postcode'}
            </button>
          </div>
          <div className="mt-0.5 text-[11px] text-neutral-500" data-testid="routing-location-note">
            Needed for route planning.{' '}
            {b.lat != null && (b.geocodeSource === 'postcode'
              ? <span className="text-due-fg" data-testid="routing-approximate">Approximate: the postcode’s centre point - replace it with the exact entrance if it matters. </span>
              : b.geocodeSource === 'manual' ? 'Entered by hand. ' : b.geocodeSource === 'address' ? 'From the address. ' : '')}
            {showPostcode ? 'The look-up sends only the postcode to postcodes.io.' : 'The look-up uses the Postcode above and sends only the postcode to postcodes.io.'}
          </div>
        </section>
      )}

      {sections.includes('site') && (
        <section className="mb-4 flex flex-col gap-1.5" data-testid="routing-site">
          <h3 className="font-heading text-[11px] font-semibold tracking-[0.12em] text-neutral-700 uppercase">Site</h3>
          <div className="flex items-center gap-2">
            <span className="w-24 text-neutral-600">Height limit</span>
            <input value={b.vehicleHeightLimitM ?? ''} onChange={(e) => setBld('vehicleHeightLimitM', toNum(e.target.value))} aria-label="Vehicle height limit (m)" className={`${field} w-20`} />
            <span>m</span>
            {sourceTag(b.fieldSources, 'vehicleHeightLimitM')}
          </div>
          <div className="flex items-center gap-2">
            <span className="w-24 text-neutral-600">Site open</span>
            <input type="time" value={b.accessFrom ?? ''} onChange={(e) => setBld('accessFrom', e.target.value || null)} aria-label="Site open from" className={field} />
            <span>to</span>
            <input type="time" value={b.accessTo ?? ''} onChange={(e) => setBld('accessTo', e.target.value || null)} aria-label="Site open to" className={field} />
            {sourceTag(b.fieldSources, 'accessFrom')}
          </div>
          <div className="text-[11px] text-neutral-500">Key codes and keyholder details stay in the building&apos;s internal access notes and are never used for planning.</div>
        </section>
      )}

      {sections.includes('notes') && (
        <label className="mb-4 flex flex-col gap-1" data-testid="routing-building-notes">
          <span className="text-neutral-600">Routing notes for this building</span>
          <textarea value={b.notes ?? ''} onChange={(e) => setBld('notes', e.target.value || null)} rows={2} maxLength={ROUTING_NOTES_MAX} aria-label="Building routing notes" className={field} />
          <span className="text-[11px] text-neutral-500">Shared by every job here (e.g. “loading bay round the back”, “van must not block the barrier”). AI suggestions may read this text - never put key codes, keyholders or phone numbers here; they belong in the internal access details.</span>
        </label>
      )}
    </>
  );
}

// ---- the building's facts, read-only (job screens) ----------------------------------------------------------------------

/** "51.6321, 0.2902 · approximate (postcode centre)" - the location in words, or "missing". */
export function locationText(b: BuildingRouting | null): string {
  if (!b || b.lat == null || b.lng == null) return 'missing';
  const where = `${Number(b.lat).toFixed(4)}, ${Number(b.lng).toFixed(4)}`;
  const how = b.geocodeSource === 'postcode' ? 'approximate (postcode centre)' : b.geocodeSource === 'address' ? 'from the address' : 'exact (entered by hand)';
  return `${where} · ${how}`;
}

/**
 * The building's shared routing facts, READ-ONLY, for the screens that edit one job (the Route Planning drawer and the job's
 * Routing details dialog). Building facts are edited in one place only: Building Details › Edit building (`action` leads there).
 */
export function BuildingRoutingReference({ routing, action, testId = 'building-routing-reference' }: { routing: BuildingRouting | null; action: ReactNode; testId?: string }) {
  const b = routing;
  return (
    <div className="mb-3 border border-neutral-200 bg-neutral-50 px-3 py-2 text-[11.5px]" data-testid={testId}>
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <span className="font-semibold text-neutral-700">This building · shared by every job here (read-only)</span>
        <span className="ml-auto">{action}</span>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-ink">
        <span data-testid="ref-location">Location: {b?.lat == null ? <span className="text-missed-fg">missing - needed for route planning</span> : b.geocodeSource === 'postcode' ? <span className="text-due-fg">{locationText(b)}</span> : locationText(b)}</span>
        <span data-testid="ref-hours">Site open: {b?.accessFrom && b?.accessTo ? `${b.accessFrom.slice(0, 5)}-${b.accessTo.slice(0, 5)}` : 'any time'}</span>
        <span data-testid="ref-height">Height limit: {b?.vehicleHeightLimitM != null ? `${b.vehicleHeightLimitM} m` : 'none'}</span>
      </div>
      <div className="mt-0.5 whitespace-pre-line text-ink" data-testid="ref-notes">Routing notes: {b?.notes ? b.notes : <span className="text-neutral-500">none</span>}</div>
      <div className="mt-0.5 text-[10.5px] text-neutral-500">Changed only in Building Details › Edit building.</div>
    </div>
  );
}

// ---- the job form -------------------------------------------------------------------------------------------------------

interface JobRoutingFormProps {
  draft: JobRoutingDraft;
  job: JobRow;
  technicians: Technician[];
  capabilities: Capability[];
  settings: RoutingSettings | null;
}

/** One job's routing facts: time on site, crew and timing, equipment/tickets, operative, planning value and notes. */
export function JobRoutingForm({ draft, job, technicians, capabilities, settings }: JobRoutingFormProps) {
  const { p, setJob } = draft;
  const preferredSuggestion = suggestPreferredTechnician(job.visits);
  const defaultFlex = resolveFlexibility(null, settings, job.frequencyType);
  const techName = (id: string | null) => technicians.find((t) => t.id === id)?.name ?? 'Unknown';
  const activeCaps = capabilities.filter((c) => c.isActive || p.requiredCapabilityIds.includes(c.id));
  const group = `min-crew-${job.id}`;
  return (
    <>
      <section className="mb-4" data-testid="routing-time-on-site">
        <h3 className={heading}>Time on site</h3>
        {([['duration1pMin', 'One person'], ['duration2pMin', 'Two people']] as const).map(([key, label]) => (
          <div key={key} className="mb-1.5">
            <label className="flex items-center gap-2">
              <span className="w-24 text-neutral-600">{label}</span>
              <input value={p[key] ?? ''} onChange={(e) => setJob(key, toInt(e.target.value))} aria-label={`Time on site, ${label.toLowerCase()} (minutes)`} className={`${field} w-20`} />
              <span className="text-neutral-600">min</span>
              {sourceTag(p.fieldSources, key)}
            </label>
          </div>
        ))}
        <div className="text-[11px] text-neutral-500">The two values are separate - the two-person time is never worked out from the one-person time. Past figures are under From past visits.</div>
      </section>

      <section className="mb-4 flex flex-col gap-1.5" data-testid="routing-crew-timing">
        <h3 className="font-heading text-[11px] font-semibold tracking-[0.12em] text-neutral-700 uppercase">Crew and timing</h3>
        <div className="flex items-center gap-2" role="radiogroup" aria-label="Minimum crew">
          <span className="w-24 text-neutral-600">Minimum crew</span>
          {([1, 2] as const).map((n) => (
            <label key={n} className="flex items-center gap-1">
              <input type="radio" name={group} checked={p.minCrew === n} onChange={() => setJob('minCrew', n)} /> {n === 1 ? '1 person' : '2 people'}
            </label>
          ))}
          {sourceTag(p.fieldSources, 'minCrew')}
        </div>
        <div className="flex items-center gap-2">
          <span className="w-24 text-neutral-600">Arrive between</span>
          <input type="time" value={p.windowFrom ?? ''} onChange={(e) => setJob('windowFrom', e.target.value || null)} aria-label="Window from" className={field} />
          <span>and</span>
          <input type="time" value={p.windowTo ?? ''} onChange={(e) => setJob('windowTo', e.target.value || null)} aria-label="Window to" className={field} />
        </div>
        <div className="ml-[104px] text-[11px] text-neutral-500">Only for a real fixed appointment. Leave empty otherwise. It is combined with the building&apos;s opening hours.</div>
        <div className="flex items-center gap-2">
          <span className="w-24 text-neutral-600">Can move</span>
          <input value={p.flexDaysBefore ?? ''} onChange={(e) => setJob('flexDaysBefore', toInt(e.target.value))} placeholder={String(defaultFlex.before)} aria-label="Days earlier" className={`${field} w-14`} />
          <span>days earlier,</span>
          <input value={p.flexDaysAfter ?? ''} onChange={(e) => setJob('flexDaysAfter', toInt(e.target.value))} placeholder={String(defaultFlex.after)} aria-label="Days later" className={`${field} w-14`} />
          <span>later</span>
        </div>
        <div className="ml-[104px] text-[11px] text-neutral-500">Empty = the default for {job.frequency.toLowerCase()} jobs ({defaultFlex.before}/{defaultFlex.after}). {STOP_WINDOW_NOTICE}</div>
      </section>

      <section className="mb-4" data-testid="routing-needs">
        <h3 className={heading}>Needs</h3>
        {activeCaps.length === 0 ? (
          <div className="text-[11.5px] text-neutral-500">No equipment or tickets set up yet (Planning settings).</div>
        ) : (
          <div className="flex flex-wrap gap-x-4 gap-y-1" aria-label="Needs" tabIndex={-1}>
            {activeCaps.map((c) => (
              <label key={c.id} className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={p.requiredCapabilityIds.includes(c.id)}
                  onChange={(e) => setJob('requiredCapabilityIds', e.target.checked ? [...p.requiredCapabilityIds, c.id] : p.requiredCapabilityIds.filter((x) => x !== c.id))}
                />
                {c.label} <span className="text-[10.5px] text-neutral-500">({c.kind === 'ticket' ? 'ticket' : 'equipment'})</span>
              </label>
            ))}
          </div>
        )}
      </section>

      <section className="mb-4" data-testid="routing-operative">
        <h3 className={heading}>Preferred operative</h3>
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

      {job.pricePerVisit == null && (
        <section className="mb-4">
          <h3 className={heading}>Value for planning</h3>
          <label className="flex items-center gap-2">
            <span className="w-24 text-neutral-600">£ per visit</span>
            <input value={p.planningValue ?? ''} onChange={(e) => setJob('planningValue', toNum(e.target.value))} aria-label="Planning value per visit" className={`${field} w-24`} />
          </label>
          <div className="text-[11px] text-neutral-500">This job is variably priced, so it has no fixed price to count towards a day&apos;s revenue.</div>
        </section>
      )}

      <label className="flex flex-col gap-1">
        <span className="text-neutral-600">Planning notes for this job</span>
        <textarea value={p.notes ?? ''} onChange={(e) => setJob('notes', e.target.value || null)} rows={2} aria-label="Job planning notes" className={field} />
      </label>
    </>
  );
}
