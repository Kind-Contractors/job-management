import { useState } from 'react';
import type { DraftGroup } from '../../lib/planningClusters';
import { ddmm, type OrganiseVisit } from '../../lib/organiseView';

export interface GroupView {
  group: DraftGroup;
  /** The group's visits that pass the filters (the others are counted in `total`). */
  visits: OrganiseVisit[];
  total: number;
  /** The dates every visit in the group can share, or null when there is none. */
  shared: { from: string; to: string } | null;
  span: { from: string; to: string } | null;
  placed: number;
  locked: number;
}

interface OrganiseGroupsPanelProps {
  groups: GroupView[];
  ungrouped: OrganiseVisit[];
  selected: ReadonlySet<string>;
  checkedGroups: ReadonlySet<string>;
  editable: boolean;
  crewDate: (crewDayId: string) => string | null;
  onToggleVisit: (key: string) => void;
  onToggleGroup: (groupId: string) => void;
  onSelectGroup: (groupId: string) => void;
  onOpenJob: (jobId: string) => void;
  /** Returns an error message, or null when renamed. */
  onRename: (groupId: string, name: string) => string | null;
  onSplitInTwo: (groupId: string) => void;
  onDelete: (groupId: string) => void;
}

const link = 'cursor-pointer text-[11px] text-teal-700 hover:underline disabled:cursor-default disabled:text-neutral-400 disabled:no-underline';

/**
 * The plan's geographic groups, each with its visits, why they are together, the dates they can share and how many are
 * already on a crew (grouping never moves those). Then the visits in no group. Presentational: every change goes up.
 */
export default function OrganiseGroupsPanel({
  groups, ungrouped, selected, checkedGroups, editable, crewDate, onToggleVisit, onToggleGroup, onSelectGroup, onOpenJob, onRename,
  onSplitInTwo, onDelete,
}: OrganiseGroupsPanelProps) {
  const [renaming, setRenaming] = useState<{ id: string; text: string; error: string | null } | null>(null);

  const visitRow = (v: OrganiseVisit) => {
    const isSel = selected.has(v.key);
    const crew = v.stop?.crewDayId ? crewDate(v.stop.crewDayId) : null;
    return (
      <li key={v.key}>
        <button
          type="button"
          data-testid="organise-visit"
          data-key={v.key}
          data-job-id={v.jobId}
          aria-pressed={isSel}
          onClick={() => onToggleVisit(v.key)}
          onDoubleClick={() => onOpenJob(v.jobId)}
          className={`flex w-full cursor-pointer items-start gap-2 px-2 py-1 text-left text-[12px] ${isSel ? 'bg-teal-100' : 'hover:bg-neutral-50'}`}
        >
          <span aria-hidden className={`mt-0.5 inline-block h-3 w-3 flex-none border ${isSel ? 'border-teal bg-teal' : 'border-neutral-400 bg-white'}`} />
          <span className="min-w-0 flex-1">
            <span className="font-semibold text-ink">{v.row.job.buildingName}</span> · {v.row.job.jobSummary}
            <span className="text-neutral-500"> · {v.row.job.clientName}</span>
            <span className="block text-[10.5px] text-neutral-500">
              {v.row.postcode ?? 'no postcode'}{v.area ? ` · ${v.area.name}` : ' · no area'} · due {ddmm(v.windowFrom)}{v.windowTo !== v.windowFrom ? `-${ddmm(v.windowTo)}` : ''}
              {crew && <span className="text-ink"> · on a crew {crew}{v.stop?.locked ? ' (locked)' : ''}</span>}
            </span>
          </span>
        </button>
      </li>
    );
  };

  return (
    <div className="flex flex-col gap-2">
      {groups.map(({ group: g, visits, total, shared, span, placed, locked }) => {
        const isRenaming = renaming?.id === g.id;
        return (
          <section key={g.id} className="border border-neutral-300 bg-white" data-testid="organise-group" data-group-id={g.id} data-group-name={g.name}>
            <div className="flex flex-wrap items-center gap-2 border-b border-divider px-2 py-1.5 text-[12px]">
              {editable && (
                <input type="checkbox" aria-label={`Pick group ${g.name}`} checked={checkedGroups.has(g.id)} onChange={() => onToggleGroup(g.id)} />
              )}
              <span className="inline-block h-3 w-3 rounded-full border border-neutral-400" style={{ background: g.colour }} aria-hidden data-testid="group-colour" data-colour={g.colour} />
              {isRenaming ? (
                <form
                  className="flex items-center gap-1"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const err = onRename(g.id, renaming.text);
                    if (err) setRenaming({ ...renaming, error: err });
                    else setRenaming(null);
                  }}
                >
                  <input autoFocus value={renaming.text} onChange={(e) => setRenaming({ ...renaming, text: e.target.value, error: null })} aria-label="Group name" className="border border-neutral-300 px-1.5 py-0.5 text-[12px]" />
                  <button type="submit" className={link}>Rename</button>
                  <button type="button" onClick={() => setRenaming(null)} className="cursor-pointer text-[11px] text-neutral-600 hover:underline">Cancel</button>
                </form>
              ) : (
                <button type="button" onClick={() => onSelectGroup(g.id)} className="cursor-pointer font-semibold text-ink hover:underline" title="Select every visit in this group">
                  {g.name}
                </button>
              )}
              <span className="text-neutral-500 tabular-nums" data-testid="group-count">{visits.length === total ? total : `${visits.length} of ${total} shown`}</span>
              {editable && !isRenaming && (
                <span className="ml-auto flex gap-2">
                  <button type="button" onClick={() => setRenaming({ id: g.id, text: g.name, error: null })} className={link}>Rename</button>
                  <button type="button" disabled={total < 2} onClick={() => onSplitInTwo(g.id)} className={link}>Split in two</button>
                  <button type="button" onClick={() => onDelete(g.id)} className={link}>Ungroup</button>
                </span>
              )}
            </div>
            {renaming?.id === g.id && renaming.error && <div role="alert" className="px-2 pt-1 text-[11px] text-missed-fg">{renaming.error}</div>}
            <div className="px-2 pt-1 text-[10.5px] text-neutral-600" data-testid="group-facts">
              {g.basis && <div>{g.basis}</div>}
              <div>
                {shared
                  ? `All can be done ${ddmm(shared.from)}-${ddmm(shared.to)}`
                  : span && <span className="text-due-fg">No day they all share (due {ddmm(span.from)}-{ddmm(span.to)}) - it will need more than one day</span>}
                {placed > 0 && ` · ${placed} already on a crew${locked ? ` (${locked} locked)` : ''} - grouping does not move them`}
              </div>
            </div>
            <ul className="py-0.5">{visits.map(visitRow)}</ul>
          </section>
        );
      })}
      {ungrouped.length > 0 && (
        <section className="border border-dashed border-neutral-400 bg-white" data-testid="organise-ungrouped">
          <div className="border-b border-divider px-2 py-1.5 text-[12px] font-semibold text-neutral-700">Not in a group ({ungrouped.length})</div>
          <ul className="py-0.5">{ungrouped.map(visitRow)}</ul>
        </section>
      )}
    </div>
  );
}
