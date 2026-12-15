import type { JobRoutingProfile } from '../../domain/routing';
import { approveJobRoutingProfile, saveJobRoutingProfile } from '../../repository/routingRepository';
import { markAiSuggestionsUsed, rejectAiSuggestion } from '../../repository/routingAiRepository';
import type { AiOutcome } from '../../lib/routingForm';

/**
 * The saves behind the JOB routing-details forms (the Route Planning drawer and the job's Routing details dialog on Building
 * Details) - the same repository calls as before. Callers validate first (validateJobProfileDraft) so nothing is half-written.
 * The BUILDING's routing facts are saved in one place only: Building Details › Edit building (BuildingEditor.tsx →
 * saveBuildingRouting).
 */

/**
 * One job's profile and required equipment. saveJobRoutingProfile always stores a DRAFT (an approved profile goes back to
 * draft); it is approved only when the manager chose "Save and approve".
 */
export async function persistJobRouting(p: JobRoutingProfile, previousCapabilityIds: string[], approve: boolean, actor: string): Promise<void> {
  await saveJobRoutingProfile(p, previousCapabilityIds);
  if (approve) await approveJobRoutingProfile(p.jobId, actor);
}

/** Records each AI suggestion that went into the saved details: accepted, edited (changed before saving), or rejected when cleared. */
export async function recordAiOutcomes(outcomes: AiOutcome[], actor: string): Promise<void> {
  await markAiSuggestionsUsed(outcomes.filter((o) => !o.empty).map((o) => ({ id: o.s.id, edited: o.edited, value: o.now })), actor);
  for (const o of outcomes.filter((x) => x.empty)) await rejectAiSuggestion(o.s.id, actor);
}
