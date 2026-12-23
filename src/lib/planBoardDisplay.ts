// Display helpers for the Monthly Plan planning panel (MonthPlanningWorkspace / PlanTab). Pure: no saving, no ordering changes.

/**
 * The Crews section: open by default once the month's crews have loaded and nobody is out yet, then left as the manager
 * leaves it. Choosing the first lead creates a crew-day; that must not close the section while the second person is still
 * being chosen (it used to: the section's open state was "no crews yet").
 */
export interface CrewsSectionState {
  open: boolean;
  /** Whether the default has been applied (it is applied once, when the crews first load). */
  decided: boolean;
}

export function crewsSectionState(prev: CrewsSectionState, crewsLoaded: boolean, crewCount: number): CrewsSectionState {
  if (prev.decided || !crewsLoaded) return prev;
  return { open: crewCount === 0, decided: true };
}

/**
 * The number shown on a visit card on a crew-day: its position among ALL the crew-day's visits in their saved order
 * (`sequence`), booked ones included, starting at 1. Visits hidden by the Division/search filter still count, so a card keeps
 * its real position. Null when the visit is not on a crew-day.
 */
export function stopNumberOnCrew<T extends { id: string; crewDayId: string | null; sequence: number | null }>(stops: T[], stop: T): number | null {
  if (!stop.crewDayId) return null;
  const onCrew = stops
    .filter((s) => s.crewDayId === stop.crewDayId)
    .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || a.id.localeCompare(b.id));
  const i = onCrew.findIndex((s) => s.id === stop.id);
  return i < 0 ? null : i + 1;
}
