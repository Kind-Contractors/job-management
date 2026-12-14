import type { Capability } from '../domain/routing';
import { scrub } from '../../supabase/functions/_shared/routingAiExtraction';

/**
 * Routing Planner: equipment and tickets MENTIONED in a job's approved reports - a past observation for the manager to
 * read, never a requirement. Deterministic: only the names in the manager's own equipment/tickets list are looked for, as
 * whole words (spaces and hyphens interchangeable), so nothing is guessed. Each match keeps its date and the sentence it
 * came from, cleaned of e-mail addresses, phone numbers and door/key codes (the same scrub the AI extraction uses).
 * Nothing leaves JMS.
 */

export interface ReportText {
  visitId: string;
  /** 'YYYY-MM-DD' */
  visitDate: string | null;
  /** The report's own text and each technician's part of it. */
  texts: (string | null)[];
}

export interface EquipmentMention {
  capabilityId: string;
  label: string;
  kind: Capability['kind'];
  /** Approved reports that mention it. */
  reports: number;
  /** Approved reports with any text, i.e. how many could have mentioned it. */
  outOf: number;
  latestDate: string | null;
  firstDate: string | null;
  /** Up to three, newest first. */
  evidence: { date: string | null; snippet: string }[];
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whole-word pattern for a capability name: "Water-fed pole" matches "water fed pole" and "Water-Fed  Pole". */
export function namePattern(label: string): RegExp | null {
  const words = label.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && w !== 'zz');
  if (words.length === 0 || words.join('').length < 3) return null;
  return new RegExp(`(^|[^a-z0-9])${words.map(escape).join('[\\s-]*')}s?($|[^a-z0-9])`, 'i');
}

function sentenceWith(text: string, re: RegExp): string {
  const sentences = text.split(/(?<=[.!?\n])\s+/);
  const hit = sentences.find((s) => re.test(s)) ?? text;
  const clean = scrub(hit.trim());
  return clean.length > 160 ? `${clean.slice(0, 157)}…` : clean;
}

export function equipmentMentions(reports: ReportText[], capabilities: Capability[]): EquipmentMention[] {
  const withText = reports.filter((r) => r.texts.some((t) => (t ?? '').trim() !== ''));
  const out: EquipmentMention[] = [];
  for (const c of capabilities.filter((x) => x.isActive)) {
    const re = namePattern(c.label);
    if (!re) continue;
    const hits = withText
      .map((r) => ({ r, text: r.texts.find((t) => t && re.test(t)) ?? null }))
      .filter((h): h is { r: ReportText; text: string } => !!h.text)
      .sort((a, b) => (b.r.visitDate ?? '').localeCompare(a.r.visitDate ?? ''));
    if (hits.length === 0) continue;
    const dates = hits.map((h) => h.r.visitDate).filter((d): d is string => !!d).sort();
    out.push({
      capabilityId: c.id, label: c.label, kind: c.kind, reports: hits.length, outOf: withText.length,
      latestDate: dates[dates.length - 1] ?? null, firstDate: dates[0] ?? null,
      evidence: hits.slice(0, 3).map((h) => ({ date: h.r.visitDate, snippet: sentenceWith(h.text, re) })),
    });
  }
  return out.sort((a, b) => b.reports - a.reports || a.label.localeCompare(b.label));
}
