import type { JobRow, Technician } from '../domain/types';
import type {
  BuildingRouting, Capability, CrewDay, CrewDayRoute, JobRoutingProfile, RouteStop, RoutingSettings, RoutingZone, TechnicianCapability, Van,
} from '../domain/routing';
import { zonesForPostcode } from './routingData';

/**
 * Routing Planner phase 2: checks a draft route plan as it is edited. Pure.
 *
 * BLOCKING rules are the ones the database enforces again on approval and publishing (route_plan_blocking_issues) - kept
 * in step so the manager sees the same refusal before pressing the button. WARNINGS are judgement calls the manager may
 * accept when approving (a long day, low revenue, a soft preference not met, a charging zone, a fixed time to check).
 * There are no travel times in a manually built plan, so day lengths count time on site only, and say so.
 */

export type IssueSeverity = 'blocking' | 'warning';

export interface PlanIssue {
  severity: IssueSeverity;
  rule: string;
  message: string;
  stopId?: string;
  crewDayId?: string;
}

export interface CrewDaySummary {
  crewDayId: string;
  stops: number;
  /** Time on site, minutes (stops with no usable duration are left out and reported as blocking). */
  minutes: number;
  /** Usable minutes in the day: (return - first arrival) x fill limit - buffer. */
  capacityMinutes: number;
  revenue: number;
  /** Stops whose value is unknown (variable price and no planning value). */
  unknownValue: number;
  minRevenue: number;
  zones: RoutingZone[];
  /** From the applied optimisation (null when the crew's day has no estimated route). */
  route: CrewDayRoute | null;
}

export interface PlanContext {
  stops: RouteStop[];
  crews: CrewDay[];
  vans: Van[];
  capabilities: Capability[];
  technicianCapabilities: TechnicianCapability[];
  technicians: Technician[];
  jobs: Map<string, JobRow>;
  profiles: Map<string, JobRoutingProfile>;
  buildingRouting: Map<string, BuildingRouting>;
  /** Building id -> postcode (for zones). */
  postcodes: Map<string, string | null>;
  zones: RoutingZone[];
  settings: RoutingSettings | null;
  /** Estimated routes per crew-day (route_plan_routes), when an optimisation has been applied. */
  routes?: Map<string, CrewDayRoute>;
}

const toMinutes = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};
const ddmm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
export const formatMinutes = (m: number) => `${Math.floor(m / 60)}h ${String(Math.round(m % 60)).padStart(2, '0')}m`;

/** Minutes on site for a stop done by this crew, or null when the job has none for that crew size. */
export function stopMinutes(profile: JobRoutingProfile | undefined, crew: CrewDay): number | null {
  if (!profile) return null;
  if (crew.secondTechnicianId) return profile.duration2pMin ?? (profile.minCrew === 2 ? null : profile.duration1pMin);
  return profile.duration1pMin;
}

/** What a stop is worth for the day's revenue: the job's price per visit, else its planning value, else unknown. */
export function stopValue(job: JobRow | undefined, profile: JobRoutingProfile | undefined): number | null {
  return job?.pricePerVisit ?? profile?.planningValue ?? null;
}

export function validateRoutePlan(ctx: PlanContext): { issues: PlanIssue[]; summaries: Map<string, CrewDaySummary> } {
  const issues: PlanIssue[] = [];
  const crewById = new Map(ctx.crews.map((c) => [c.id, c]));
  const vanById = new Map(ctx.vans.map((v) => [v.id, v]));
  const capById = new Map(ctx.capabilities.map((c) => [c.id, c]));
  const techById = new Map(ctx.technicians.map((t) => [t.id, t]));
  const name = (id: string | null | undefined) => (id ? techById.get(id)?.name ?? 'Unknown' : '');
  const block = (rule: string, message: string, stopId?: string, crewDayId?: string) => issues.push({ severity: 'blocking', rule, message, stopId, crewDayId });
  const warn = (rule: string, message: string, stopId?: string, crewDayId?: string) => issues.push({ severity: 'warning', rule, message, stopId, crewDayId });

  const placed = ctx.stops.filter((s) => s.crewDayId && crewById.has(s.crewDayId) && !s.publishedVisitId);
  const unplaced = ctx.stops.filter((s) => !s.crewDayId && !s.publishedVisitId);
  if (unplaced.length > 0) warn('unplaced', `${unplaced.length} visit${unplaced.length === 1 ? ' is' : 's are'} not placed and will not be booked.`);

  for (const s of placed) {
    const crew = crewById.get(s.crewDayId!)!;
    const job = ctx.jobs.get(s.jobId);
    const profile = ctx.profiles.get(s.jobId);
    const van = vanById.get(crew.vanId);
    const people = [crew.leadTechnicianId, crew.secondTechnicianId].filter((x): x is string => !!x);

    if (!job || job.lifecycleStatus !== 'active') block('job_not_active', 'The job is no longer active.', s.id);
    if (profile?.status !== 'approved') block('not_approved', 'Its routing details are not approved.', s.id);
    if (crew.workDate < s.windowFrom || crew.workDate > s.windowTo) {
      block('outside_window', `Placed on ${ddmm(crew.workDate)}, outside its allowed dates (${ddmm(s.windowFrom)}-${ddmm(s.windowTo)}).`, s.id);
    }
    if (profile?.minCrew === 2 && !crew.secondTechnicianId) block('needs_two', 'Needs two people but the crew has one.', s.id);
    if (profile && stopMinutes(profile, crew) == null) block('no_duration', 'Has no time on site for this crew size.', s.id);
    if (profile?.preferredTechnicianId && !people.includes(profile.preferredTechnicianId)) {
      if (profile.preferenceStrength === 'required') block('required_technician', `Must be done by ${name(profile.preferredTechnicianId)}, who is not on this crew.`, s.id);
      else warn('preferred_technician', `${name(profile.preferredTechnicianId)} usually does this job.`, s.id);
    }
    const required = (profile?.requiredCapabilityIds ?? []).map((id) => capById.get(id)).filter((c): c is Capability => !!c);
    const missingKit = required.filter((c) => c.kind === 'equipment' && !(van?.capabilityIds ?? []).includes(c.id));
    if (missingKit.length) block('missing_equipment', `The van does not carry: ${missingKit.map((c) => c.label).sort().join(', ')}.`, s.id);
    const missingTickets = required.filter(
      (c) => c.kind === 'ticket'
        && !ctx.technicianCapabilities.some((tc) => tc.capabilityId === c.id && people.includes(tc.technicianId) && (tc.expiresOn == null || tc.expiresOn >= crew.workDate)),
    );
    if (missingTickets.length) block('missing_ticket', `Nobody on the crew holds: ${missingTickets.map((c) => c.label).sort().join(', ')}.`, s.id);
    if (people.some((id) => techById.get(id)?.isActive === false) || van?.isActive === false) {
      block('inactive_crew', 'Someone on the crew, or the van, is no longer active.', s.id);
    }
    const limit = job ? ctx.buildingRouting.get(job.buildingId)?.vehicleHeightLimitM : null;
    if (van?.heightM != null && limit != null && van.heightM > limit) block('too_tall', `The van (${van.heightM} m) is taller than the site's height limit (${limit} m).`, s.id);
    const existing = (job?.visits ?? []).find(
      (v) => v.status !== 'cancelled' && v.scheduledDate != null && v.scheduledDate >= s.matchFrom && v.scheduledDate <= s.matchTo,
    );
    if (existing) block('already_booked', `The job already has a visit on ${ddmm(existing.scheduledDate!)} for this occurrence.`, s.id);
    const twin = placed.find((o) => o.id !== s.id && o.jobId === s.jobId && crewById.get(o.crewDayId!)!.workDate === crew.workDate);
    if (twin) block('duplicate_in_plan', 'Another stop in this plan is for the same job on the same day.', s.id);

    if (profile?.windowFrom) warn('fixed_time', `Has a fixed arrival time (${profile.windowFrom}-${profile.windowTo}) - check its place in the day.`, s.id);
    const access = job ? ctx.buildingRouting.get(job.buildingId) : undefined;
    if (access?.accessFrom) warn('site_hours', `The site is only open ${access.accessFrom}-${access.accessTo}.`, s.id);
  }

  // Per crew-day: length of day, revenue, zones.
  const summaries = new Map<string, CrewDaySummary>();
  const s0 = ctx.settings;
  for (const crew of ctx.crews) {
    const stops = placed.filter((s) => s.crewDayId === crew.id);
    if (stops.length === 0) continue;
    const start = toMinutes(crew.startsAt ?? s0?.firstArrival ?? '07:00');
    const end = toMinutes(crew.endsAt ?? s0?.returnBy ?? '16:00');
    const capacity = Math.max(0, Math.floor(((end - start) * (s0?.maxUtilisationPercent ?? 90)) / 100) - (s0?.dailyBufferMinutes ?? 30));
    let minutes = 0;
    let revenue = 0;
    let unknownValue = 0;
    const zones = new Map<string, RoutingZone>();
    for (const s of stops) {
      const job = ctx.jobs.get(s.jobId);
      const profile = ctx.profiles.get(s.jobId);
      minutes += stopMinutes(profile, crew) ?? 0;
      const value = stopValue(job, profile);
      if (value == null) unknownValue += 1;
      else revenue += value;
      for (const z of zonesForPostcode(job ? ctx.postcodes.get(job.buildingId) : null, ctx.zones)) zones.set(z.id, z);
    }
    const pair = !!crew.secondTechnicianId;
    const minRevenue = pair ? s0?.minRevenuePair ?? 600 : s0?.minRevenueSolo ?? 400;
    const route = ctx.routes?.get(crew.id) ?? null;
    summaries.set(crew.id, { crewDayId: crew.id, stops: stops.length, minutes, capacityMinutes: capacity, revenue, unknownValue, minRevenue, zones: [...zones.values()], route });
    const label = `${vanById.get(crew.vanId)?.name ?? 'Van'} on ${ddmm(crew.workDate)}`;
    // With an estimated route (driving included): late first visit, late return to the yard.
    if (route) {
      const first = [...stops].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))[0];
      const firstBy = s0?.firstArrival ?? '07:00';
      if (first?.plannedStart && first.plannedStart > firstBy) warn('late_start', `${label}: the first visit starts at ${first.plannedStart}, after ${firstBy}.`, undefined, crew.id);
      const backBy = crew.endsAt ?? s0?.returnBy ?? '16:00';
      if (route.backAtYard && route.backAtYard > backBy) warn('late_return', `${label}: back at the yard about ${route.backAtYard}, after ${backBy} (driving included).`, undefined, crew.id);
    }
    if (minutes > capacity) {
      warn('day_too_long', `${label}: ${formatMinutes(minutes)} on site against ${formatMinutes(capacity)} available (travel not included).`, undefined, crew.id);
    }
    if (revenue < minRevenue) {
      warn('low_revenue', `${label}: £${revenue.toFixed(0)} planned, below the £${minRevenue} minimum for a ${pair ? 'pair' : 'solo'} day${unknownValue ? ` (${unknownValue} without a value)` : ''}.`, undefined, crew.id);
    }
    const van = vanById.get(crew.vanId);
    for (const z of zones.values()) {
      if (z.kind === 'ulez' && van?.ulezCompliant === false) warn('ulez', `${label}: enters ${z.name} and the van is not ULEZ compliant (£${z.dailyCharge.toFixed(2)}).`, undefined, crew.id);
      else if (z.kind === 'congestion') warn('congestion', `${label}: enters ${z.name} (£${z.dailyCharge.toFixed(2)} for the day).`, undefined, crew.id);
    }
  }
  return { issues, summaries };
}
