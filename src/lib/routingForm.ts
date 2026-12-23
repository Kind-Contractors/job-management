import type { BuildingRouting, Capability, JobRoutingProfile } from '../domain/routing';
import type { AiSuggestion } from '../repository/routingAiRepository';
import { formValueFor, sameValue } from './aiSuggestions';
import { missingRoutingFacts } from './routingData';

/**
 * The rules behind the routing-details forms, shared by the Route Planning drawer and the Building Details page so both
 * validate, label and save exactly alike. Pure - no React, no network.
 *
 * Two kinds of routing facts, never mixed:
 *   - BUILDING facts (building_routing): location, site opening hours, vehicle height limit, routing notes. One set per
 *     building, shared by every job there, used for every visit straight away.
 *   - JOB facts (job_routing_profiles + job_required_capabilities): time on site, crew, fixed window, flexibility,
 *     operative, equipment/tickets, planning value and notes. One set per job; only an APPROVED set is planned with.
 */

export const ROUTING_NOTES_MAX = 2000;

/** An empty building routing record (nothing known yet). */
export function emptyBuildingRouting(buildingId: string): BuildingRouting {
  return { buildingId, lat: null, lng: null, geocodeSource: null, vehicleHeightLimitM: null, accessFrom: null, accessTo: null, fieldSources: {}, notes: null };
}

/** The first problem that stops a job's details being saved, or null. */
export function validateJobProfileDraft(p: JobRoutingProfile): string | null {
  if (p.minCrew === 2 && p.duration2pMin == null) return 'A two-person job needs its two-person time on site.';
  if ((p.windowFrom == null) !== (p.windowTo == null)) return 'Give both ends of the time window, or neither.';
  return null;
}

/** The first problem that stops a building's routing details being saved, or null. */
export function validateBuildingRoutingDraft(b: BuildingRouting): string | null {
  if ((b.lat == null) !== (b.lng == null)) return 'Give both latitude and longitude, or neither.';
  if (b.lat != null && (Math.abs(b.lat) > 90 || Math.abs(b.lng!) > 180)) return 'Those coordinates are out of range.';
  if ((b.accessFrom == null) !== (b.accessTo == null)) return 'Give both site opening times, or neither.';
  if (b.notes != null && b.notes.length > ROUTING_NOTES_MAX) return `Routing notes can be at most ${ROUTING_NOTES_MAX} characters.`;
  return null;
}

/** The status as SAVED (not a form's working copy). */
export function savedProfileStatus(saved: JobRoutingProfile | null | undefined): string {
  if (!saved) return 'Not saved yet';
  return saved.status === 'approved' ? `Approved${saved.approvedBy ? ` by ${saved.approvedBy}` : ''}` : 'Draft';
}

/**
 * What saving does to an approved job: it goes back to draft (saveJobRoutingProfile always saves a draft) and is not used
 * for planning until approved again. Said BEFORE the manager saves, never discovered afterwards.
 */
export const APPROVAL_RESET_NOTICE = 'This job’s details are approved. Saving a change puts them back to draft - route planning and optimisation will not use them until they are approved again.';

/** Stops copy their date window when they are added to a plan; a later flexibility change does not move them. */
export const STOP_WINDOW_NOTICE = 'Visits already added to a route plan keep the dates they were added with; a change here applies to visits added from now on.';

export type RoutingFact = ReturnType<typeof missingRoutingFacts>[number];
export const BUILDING_FACTS: readonly RoutingFact[] = ['location'];
export const FACT_LABEL: Record<RoutingFact, string> = { location: 'location', duration: 'time on site', min_crew: 'minimum crew' };

export interface RoutingReadiness {
  /** Facts the BUILDING still needs (shared by all its jobs). */
  building: RoutingFact[];
  /** Facts the JOB still needs. */
  job: RoutingFact[];
  approval: 'approved' | 'draft' | 'none';
  /** Everything known and approved: route planning can use this job. */
  ready: boolean;
}

/** What a job still needs before route planning can use it, split by WHERE it is entered. */
export function routingReadiness(profile: JobRoutingProfile | null | undefined, building: { lat: number | null } | null | undefined): RoutingReadiness {
  const missing = missingRoutingFacts(profile, building);
  const b = missing.filter((m) => BUILDING_FACTS.includes(m));
  const j = missing.filter((m) => !BUILDING_FACTS.includes(m));
  const approval = !profile ? 'none' : profile.status === 'approved' ? 'approved' : 'draft';
  return { building: b, job: j, approval, ready: missing.length === 0 && approval === 'approved' };
}

/** The missing facts in words, saying where each one is entered: "Building: location · Job: time on site, minimum crew". */
export function missingFactsText(facts: readonly RoutingFact[]): string {
  const b = facts.filter((f) => BUILDING_FACTS.includes(f)).map((f) => FACT_LABEL[f] ?? f);
  const j = facts.filter((f) => !BUILDING_FACTS.includes(f)).map((f) => FACT_LABEL[f] ?? f);
  return [b.length ? `Building: ${b.join(', ')}` : '', j.length ? `Job: ${j.join(', ')}` : ''].filter(Boolean).join(' · ');
}

/** A one-line routing summary for a job, or null when it is ready. */
export function readinessText(r: RoutingReadiness): string | null {
  if (r.ready) return null;
  const missing = missingFactsText([...r.building, ...r.job]);
  if (missing) return `Needs ${missing}`;
  return r.approval === 'draft' ? 'Details not approved yet' : 'No routing details yet';
}

/** Where a building's routing details live (Building Details › Site file › Routing & planning), optionally at one job. */
export function routingDetailsHref(buildingId: string, jobId?: string | null): string {
  return `/buildings/${encodeURIComponent(buildingId)}?tab=site${jobId ? `&job=${encodeURIComponent(jobId)}` : ''}#routing`;
}

/** The building's Site file with its Edit building dialog open - the one place a building's routing facts are changed. */
export function editBuildingHref(buildingId: string): string {
  return `/buildings/${encodeURIComponent(buildingId)}?tab=site&edit=building#routing`;
}

/** Each AI suggestion used in a form, and what became of it by the time the form was saved. */
export interface AiOutcome { s: AiSuggestion; empty: boolean; edited: boolean; now: unknown }
export function aiSuggestionOutcomes(used: AiSuggestion[], p: JobRoutingProfile, b: BuildingRouting, caps: Capability[]): AiOutcome[] {
  return used.map((s) => {
    const now = formValueFor(s.field, p, b, caps);
    const empty = now == null || (Array.isArray(now) && now.length === 0);
    const edited = s.field === 'required_capabilities'
      ? !(s.value as string[]).every((c) => (now as string[]).includes(c))
      : !sameValue(now, s.value);
    return { s, empty, edited, now };
  });
}

/** Same editable building facts (provenance stamps ignored; "07:00" and "07:00:00" are the same time). */
export function sameBuildingFacts(a: BuildingRouting, b: BuildingRouting): boolean {
  const n = (x: number | null) => (x == null ? null : Number(x));
  const t = (x: string | null) => (x ? x.slice(0, 5) : null);
  return n(a.lat) === n(b.lat) && n(a.lng) === n(b.lng) && (a.geocodeSource ?? null) === (b.geocodeSource ?? null)
    && n(a.vehicleHeightLimitM) === n(b.vehicleHeightLimitM) && t(a.accessFrom) === t(b.accessFrom) && t(a.accessTo) === t(b.accessTo)
    && (a.notes?.trim() || null) === (b.notes?.trim() || null);
}
