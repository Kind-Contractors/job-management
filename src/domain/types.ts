// Core domain model — see CLAUDE.md section 5.
// CLIENT (1) -> BUILDING (many) -> JOB (many) -> VISIT (many) -> REPORT (many)
// This pass only models Client/Building/Job; Visit/Report are not built yet.

export type Division = 'General' | 'Specialist';

/** The real `jobs.frequency_type` enum — the bucket `frequency`/`frequencyRaw` are derived from. `null` means it was never confidently classified during migration (see CLAUDE.md section 14). */
export type FrequencyType =
  | 'weekly'
  | 'fortnightly'
  | 'six_weekly'
  | 'monthly'
  | 'bimonthly'
  | 'four_monthly'
  | 'quarterly'
  | 'biannual'
  | 'annual'
  | 'ask_adhoc'
  | 'one_off';

export type Frequency =
  | 'Weekly'
  | 'Fortnightly'
  | '6 weekly'
  | 'Monthly'
  | 'Bi-monthly'
  | 'Four-monthly'
  | 'Quarterly'
  | 'Biannual'
  | 'Annual'
  | 'Ask / ad-hoc'
  | 'One-off'
  | 'Unknown';

/**
 * A job's current operational status, derived from its real `visits` rows
 * (see `mapJobRow.ts`'s `deriveVisitState` cascade) now that Teams+Visits
 * exist. 'not_due'/'onsite'/'ask' are mock-only — kept only because
 * `src/mock/jobsData.ts` still uses them for its own fictional data; the real
 * mapping path never produces them (no live-presence/ad-hoc-tracking data
 * exists). 'review' IS produced by the real mapping path: any visit whose
 * linked report is `awaiting_review`/`returned_for_correction` puts the whole
 * job into 'review', taking priority over every other state — a report
 * sitting unreviewed is actionable today regardless of what's scheduled next.
 * 'unscheduled' means no visit rows exist at all for the job, AND (no
 * schedule is set, or the schedule doesn't say it's due this month) — see
 * 'needs_booking' below for the other case. 'overdue' is a purely
 * calendar-derived observation (a booked/due visit's date has passed
 * without being resolved) — never a claim that the visit was missed; only
 * the DB's own `visits.status = 'missed'` produces the 'missed' status.
 * 'needs_booking' is genuinely produced two ways: an undated due/booked
 * visit row (a real DB shape `createVisit()` never actually creates in
 * practice, kept for forward-compatibility only), and — the actual real
 * path — a job whose own `schedules` row says it's due in the current
 * calendar month with no visit recorded for that month at all. The latter
 * reuses `scheduleFormat.ts`'s `monthsDueInYear()`, the same function Month
 * Matrix's own per-month cells use, so the two can never disagree about
 * "is this due now."
 */
export type JobStatus =
  | 'booked'
  | 'needs_booking'
  | 'not_due'
  | 'review'
  | 'onsite'
  | 'missed'
  | 'ask'
  | 'unscheduled'
  | 'overdue';

/**
 * The real `jobs.lifecycle_status` enum (Postgres type `job_lifecycle_status`,
 * confirmed live: active/on_hold/completed/lost/cancelled). Not to be
 * confused with `JobStatus` above — that's a derived, visit-based
 * operational state recomputed on every read; this is a stored,
 * manager-set field. `listJobRows()` only ever returns `'active'` jobs
 * today (its own `.eq('lifecycle_status','active')` filter is unchanged by
 * this type existing) — the other four values are surfaced here so a
 * later Historical/Lost Jobs pass has something to read, but nothing in
 * the app writes this field yet.
 */
export type JobLifecycleStatus = 'active' | 'on_hold' | 'completed' | 'lost' | 'cancelled';

export interface Client {
  id: string;
  companyName: string;
  invoiceAddress: string;
}

export interface Building {
  id: string;
  clientId: string;
  name: string;
  street: string;
  postcode: string;
  /**
   * A short, deliberately redacted-by-default access summary (key safe /
   * keyholder / parking) — never shown on a client-facing report. The full
   * building file (with photos/documents/history) is a later pass; this is
   * just enough for the job inspector drawer. See CLAUDE.md section 8.
   */
  internalAccessNote: string;
}

export interface Job {
  id: string;
  buildingId: string;
  jobSummary: string;
  /**
   * The real `jobs.job_summary` column, with NO fallback (null when the job has no summary). Client-facing output must
   * use this, never `jobSummary`: that one falls back to the internal `job_notes` for display inside the app.
   * Optional only so older test fixtures and cached rows still type-check; mapJobRow always sets it.
   */
  jobSummaryText?: string | null;
  /** The real, raw `jobs.job_notes` column — unlike `jobSummary`, which falls back to this when `job_summary` is null, this is the actual distinct value an editor must read/write. */
  jobNotes: string | null;
  division: Division;
  /** Internal grouping/bucketing key — see `frequencyRaw` for the display text. */
  frequency: Frequency;
  /**
   * The literal, per-job frequency text — always populated, never collapsed
   * into the `frequency` bucket. This is what the UI actually displays (grid
   * column, drawer pill) so real specificity (e.g. "Six-Weekly") is never
   * lost. Equal to `frequency` for jobs whose frequency is a known bucket.
   */
  frequencyRaw: string;
  /** The real, raw `jobs.frequency_type` value (or null) — unlike `frequency`/`frequencyRaw`, which are display labels, this is what an editor must read/write to avoid guessing from formatted text. */
  frequencyType: FrequencyType | null;
  /** null when pricing is variable per visit — see CLAUDE.md section 14.2. */
  pricePerVisit: number | null;
  /**
   * Derived from price x frequency. null whenever it can't be honestly
   * computed (variable pricing, or frequency unknown) — never a fabricated
   * number. See CLAUDE.md section 14.2.
   */
  yearlyValue: number | null;
  /**
   * yearlyValue / 12 — averaged over 12 months rather than a second,
   * independently-tunable rate, so it can never drift from the yearly figure.
   * null exactly when yearlyValue is null (variable pricing, unknown
   * frequency, or ask/ad-hoc/one-off) — never a fabricated number. See
   * `computeDerivedPricing()` in mapJobRow.ts, the one place both figures are
   * derived.
   */
  monthlyValue: number | null;
  /** Derived from real `visits` rows — see `mapJobRow.ts`'s `deriveVisitState`. */
  nextDueLabel: string;
  /** Derived from real `visits` rows — see `mapJobRow.ts`'s `deriveVisitState`. */
  status: JobStatus;
  /** The job's legacy default technician's name, `"Unassigned"`, or `"<name> (inactive)"`. No longer shown or searched (Dec 2026): technicians are chosen per visit. */
  technician: string;
  /** `jobs.default_technician_id` — legacy job-level technician. Kept as read, never written or used (Dec 2026): it no longer pre-fills bookings; each visit gets its own technician(s) when booked. New jobs save null. */
  defaultTechnicianId: string | null;
  /** Human-readable recurrence — a real, structured description when `schedule` exists, otherwise `frequencyRaw` (see CLAUDE.md section 6). */
  schedulePattern: string;
  /** The job's real, manager-entered recurrence definition — null for most jobs today. Never inferred from frequency_raw/frequency_type/staging data. */
  schedule: Schedule | null;
  /** Every real visit for this job, sorted soonest-first — for the drawer's "Visits" history list. Never fabricated; `[]` when none exist. */
  visits: JobVisitSummary[];
  /** `jobs.lifecycle_status` — `'active'` for every job returned today (see JobLifecycleStatus's own doc comment). Not yet written by any app code. */
  lifecycleStatus: JobLifecycleStatus;
  /** `jobs.lost_reason` — free text, only ever meaningful once `lifecycleStatus` is `'lost'`. `null` for every job today; nothing writes it yet. */
  lostReason: string | null;
  /** `jobs.recontact_due_at` — when to follow up about re-selling this job/client. `null` for every job today; nothing writes it yet. */
  recontactDueAt: string | null;
  /** `jobs.recontact_notes` — free text. `null` for every job today; nothing writes it yet. */
  recontactNotes: string | null;
  /** `jobs.recontact_interval_months` — e.g. 6/12/18/24, the cadence `recontactDueAt` was computed from. `null` for every job today; nothing writes it yet. */
  recontactIntervalMonths: number | null;
  /** `jobs.service_ends_on` - the first date this job no longer asks for work (set by "cancel this and all future visits"). `null` = no end. Job rows cached before this existed have no such field; read it with `?? null`. */
  serviceEndsOn: string | null;
}

export type ScheduleType = 'fixed_weekday' | 'fixed_date' | 'due_month' | 'ad_hoc';
export type ScheduleIntervalUnit = 'week' | 'month' | 'quarter' | 'year';
export type ScheduleWeekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
export type ScheduleWeekOrdinal = '1st' | '2nd' | '3rd' | '4th' | 'last';

/**
 * A real `schedules` row — the job's genuine, manager-entered recurrence
 * definition (CLAUDE.md section 6). Never inferred from
 * frequency_raw/frequency_type/staging data — only ever written by a
 * manager through the schedule editor. At most one per job (`job_id` is the
 * table's primary key).
 */
export interface Schedule {
  jobId: string;
  scheduleType: ScheduleType;
  intervalUnit: ScheduleIntervalUnit | null;
  intervalCount: number | null;
  weekday: ScheduleWeekday | null;
  weekOrdinal: ScheduleWeekOrdinal | null;
  dayOfMonth: number | null;
  rollForwardOnWeekend: boolean;
  dueMonth: number | null;
  /**
   * One real date this recurrence is counted from, supplying the cycle's PHASE only - never the day. Null means it was
   * never recorded, and every derivation then falls back to its pre-anchor behaviour rather than guessing a phase.
   * See the 20261014164016_schedules_anchor_date migration.
   */
  anchorDate: string | null;
  notes: string | null;
}

export type VisitStatus = 'due' | 'booked' | 'completed' | 'missed' | 'cancelled';

export type ReportReviewStatus = 'awaiting_review' | 'approved' | 'returned_for_correction';

/** Local invoice lifecycle state (`invoices.status`) — independent of any Xero-side status. */
/** 'sent' = created in Xero AND emailed; 'in_xero_not_emailed' = created in Xero but not emailed (invoice emailing not permitted, or automatic invoice emails off). */
/** 'invoiced_manually' = invoiced by hand in Xero, outside JMS, and marked so in JMS ("Mark as already invoiced") - JMS created and sent nothing. */
export type LocalInvoiceStatus = 'draft' | 'sending' | 'sent' | 'failed' | 'in_xero_not_emailed' | 'invoiced_manually';

/** A technician's own contribution state on a visit's report — 'pending' until they submit or the office waives them. */
export type ContributionState = 'pending' | 'submitted' | 'waived';

/** An additional (non-primary) technician on a visit — a `visit_technicians` row. No cap on how many a visit can have. */
export interface VisitExtraTechnician {
  technicianId: string;
  name: string;
  isActive: boolean;
  /** Once anything other than 'pending', the database refuses to remove them from the visit. */
  contribution: ContributionState;
}

export interface JobVisitSummary {
  id: string;
  scheduledDate: string | null;
  status: VisitStatus;
  /** `visits.technician_id` — the real id backing `technicianName`, needed to drive an assignment select. Independent of `job.defaultTechnicianId`: reassigning one visit never touches the job's default. */
  technicianId: string | null;
  technicianName: string | null;
  /** `visit_technicians` — every technician on this visit besides the primary above. Empty for an ordinary single-technician visit. */
  additionalTechnicians: VisitExtraTechnician[];
  /** True once the report has any `report_contributions` rows (multi-technician "contribution mode"). False for legacy/single-technician reports. */
  reportHasContributions: boolean;
  /** The primary technician's own contribution state — only meaningful when `reportHasContributions`. */
  primaryContribution: ContributionState;
  /** Set once the visit is marked completed — see CLAUDE.md section 14.2/the visit-completion plan. */
  priceCharged: number | null;
  completedAt: string | null;
  /** Non-null only once a report has been created for this visit (reports.visit_id is UNIQUE). */
  reportId: string | null;
  reportReviewStatus: ReportReviewStatus | null;
  /**
   * When the linked report was (last) approved - `reports.reviewed_at` while it is approved, else null. Cached job rows from
   * before this existed have no such field; read it as `?? null`.
   */
  reportApprovedAt?: string | null;
  /** Mirrors the linked report's send timestamps — null until that report is actually sent. */
  sentToClientAt: string | null;
  sentToAccountsAt: string | null;
  /**
   * When a manager marked the linked report Completed (the report workflow is finished, however it reached the
   * client - emailed through the system, downloaded and sent by hand, or both). Independent of sentToClientAt.
   * Null = not completed. Cached job rows from before this existed have no such field; read it as `?? null`.
   */
  reportCompletedAt: string | null;
  /** Who marked it Completed (the manager's email), set and cleared together with reportCompletedAt. */
  reportCompletedBy: string | null;
  /**
   * Non-null once this visit is linked to an invoice line item
   * (invoice_line_items.visit_id is UNIQUE — at most one). This is the
   * actual duplicate-invoicing guard: a visit with a non-null invoiceId
   * must never be offered for selection into another invoice.
   */
  invoiceId: string | null;
  /**
   * True when the visit has at least one video that has not been removed. A visit with a video (and no report or invoice) is KEPT, not
   * cancelled, by cancel_job_work - the same way one with a report is. Cached job rows from before this existed have no such field; read it as `?? false`.
   */
  hasActiveVideo?: boolean;
  invoiceStatus: LocalInvoiceStatus | null;
}

/**
 * The full `reports` row, fetched on demand (not embedded in listJobRows(),
 * to avoid pulling every report's text body into the main jobs list) once a
 * manager expands a visit's report in the Job Inspector. Manager-only
 * workflow this pass — submitted_by/reviewed_by/sent_to_*_by are always the
 * signed-in manager's real email, never a fabricated technician identity.
 */
export interface ReportDetail {
  id: string;
  visitId: string;
  submittedBy: string;
  submittedAt: string;
  onSiteStart: string | null;
  onSiteEnd: string | null;
  workCarriedOut: string | null;
  technicianNotes: string | null;
  issues: string | null;
  /** true = specification completed (the normal/default state); false = the technician selected "Something not done" — must be visible to the Manager during review. Never a gate on approve/return/send. */
  specMet: boolean;
  reviewStatus: ReportReviewStatus;
  reviewedBy: string | null;
  reviewedAt: string | null;
  returnReason: string | null;
  includePhotos: boolean;
  includeNotes: boolean;
  includeIssues: boolean;
  includePrice: boolean;
  /** `reports.include_videos` - report-level switch for videos in the client report (a video also needs its own include flag). */
  includeVideos: boolean;
  sentToClientAt: string | null;
  sentToClientBy: string | null;
  sentToAccountsAt: string | null;
  sentToAccountsBy: string | null;
  /** `reports.completed_at` - when a manager marked this report Completed; null = not completed. Independent of sentToClientAt. */
  completedAt: string | null;
  /** `reports.completed_by` - who marked it Completed. */
  completedBy: string | null;
}

/**
 * A minimal, per-row projection of a real `contacts` row — embedded on
 * JobRow so All Live Jobs can show/edit a job's client's contact without a
 * separate fetch. Never a job-specific concept: every job at the same
 * client shares the exact same `clientContacts` list (see JobRow's own doc
 * comment) — this type exists only to avoid pulling in the full `Contact`
 * shape (which also carries `clientId`, redundant here) for a nested list.
 */
export interface JobContactSummary {
  id: string;
  name: string;
  email: string | null;
  phoneNumber: string | null;
  isPrimary: boolean;
  isAccountsContact: boolean;
  /** The Xero contact this person is explicitly linked to (null = not linked). Only ever set by a manager through the link dialog. */
  xeroContactId: string | null;
  /** The Xero organisation that link was made in; a link is only used against the connected organisation. */
  xeroOrgId: string | null;
  /** The Xero contact name the manager confirmed when linking (a snapshot for display). */
  xeroContactName: string | null;
  xeroLinkedAt: string | null;
}

/** A building's saved default invoice recipient (a local contact of the building's client). All null = no default. */
export interface BuildingDefaultRecipient {
  contactId: string;
  /** The Xero ContactID the contact was linked to WHEN it was chosen: the default is stale if the contact's link has changed since. */
  xeroContactId: string;
  xeroOrgId: string;
}

/**
 * A building's OWN invoice recipient: the Xero contact named on its invoices, chosen for this building only (no person attached;
 * migration 20261110100000). Any number of buildings may share one. Name and email are as the manager saw them when choosing it
 * (display only); the server re-reads the contact in Xero whenever it is used.
 */
export interface BuildingInvoiceRecipient {
  xeroContactId: string;
  xeroOrgId: string;
  name: string;
  email: string | null;
}

/** A job denormalized with its building/client for grid display. */
export interface JobRow extends Job {
  buildingName: string;
  street: string;
  postcode: string;
  buildingInternalAccessNote: string;
  clientId: string;
  clientName: string;
  clientInvoiceAddress: string;
  /**
   * Every contact belonging to this job's CLIENT (contacts are client-level
   * only — see contactsRepository.ts) — never a job- or building-specific
   * relationship, which doesn't exist in the schema. Every job at the same
   * client shares this exact same list. `[]` when the client has no
   * contact at all — never fabricated.
   */
  clientContacts: JobContactSummary[];
  /** This job's building's saved default invoice recipient, or null when none has been chosen. */
  buildingDefaultRecipient: BuildingDefaultRecipient | null;
  /** The building's own Xero invoice recipient, or null/omitted when it has none (then buildingDefaultRecipient may apply). */
  buildingInvoiceRecipient?: BuildingInvoiceRecipient | null;
}

/**
 * building_access's structured fields, surfaced individually (unlike
 * JobRow's single collapsed `buildingInternalAccessNote` string) — the
 * Building File is this field's proper home. `null` overall means no
 * building_access row exists for this building at all (325/342 today), which
 * is distinct from a row existing with individually-empty fields.
 */
export interface BuildingAccessInfo {
  keySafeCode: string | null;
  keyholderName: string | null;
  keyholderPhone: string | null;
  parkingNotes: string | null;
  accessNotes: string | null;
}

/** A building denormalized with its client, for the Buildings list and Building File. */
export interface BuildingRow {
  id: string;
  clientId: string;
  clientName: string;
  address: string;
  /** The real, raw `buildings.name` column — null when never set. Unlike `buildingName`, never falls back to the address; an editor must read/write this, not the fallback-applied display value. */
  name: string | null;
  /** Falls back to `address`'s first segment — `buildings.name` is 0% populated today. */
  buildingName: string;
  /** '' — `buildings.postcode` is 0% populated today. */
  postcode: string;
  /** '' when null. */
  invoiceDetails: string;
  /** From `buildings.extra_requirements` — '' when null (0% populated today). */
  siteInstructions: string;
  access: BuildingAccessInfo | null;
  /** The saved default invoice recipient, or null. Set/cleared only through the manager-only xero-link-contact function. */
  defaultRecipient: BuildingDefaultRecipient | null;
  /** The building's own Xero invoice recipient, or null/omitted when it has none. */
  invoiceRecipient?: BuildingInvoiceRecipient | null;
}

/**
 * A real `contacts` row — a named person at a client. Never fabricate a
 * primary/accounts flag; render exactly what is_primary/is_accounts_contact
 * say, including when both are false for every contact (the common case
 * today — no contact has ever been marked primary or accounts in the data).
 */
export interface Contact {
  id: string;
  clientId: string;
  name: string;
  role: string | null;
  email: string | null;
  phoneNumber: string | null;
  isPrimary: boolean;
  isAccountsContact: boolean;
  notes: string | null;
  xeroContactId: string | null;
  xeroOrgId: string | null;
  xeroContactName: string | null;
  xeroLinkedAt: string | null;
}

/** A real `activity_events` row for a building's History tab — never fabricated (CLAUDE.md section 15). */
export interface BuildingHistoryEvent {
  id: string;
  eventType: string;
  detail: string | null;
  occurredAt: string;
  actor: string | null;
  /** The related job's CURRENT name, resolved at query time (never stored on the event itself) — null for building-level events, which aren't tied to one job. */
  jobSummary: string | null;
}

/**
 * A real `technicians` row — one individual person, for the This Week view
 * (CLAUDE.md section 4/6: rows are teams, not hours — read today as
 * "technicians", per Luke's own explicit correction that he does not use a
 * team/group concept; see reference/Luke_manager_app_version_1.txt).
 * Assignment (job default and per-visit) is always to one such row, and is
 * always optional — a job or visit can be left unassigned. Renamed from
 * `teams`; this shape is unchanged (id/name/isActive/notes).
 */
export interface Technician {
  id: string;
  name: string;
  isActive: boolean;
  notes: string | null;
  /** `technicians.app_user_id` — non-null only when this technician is linked to a real login (created via the Users screen, or linked manually). See ThisWeekPage.tsx's technician-active toggle for why this matters: activating/deactivating a LINKED technician must go through the Users screen's admin-users Edge Function (the only path that can also touch that login's own app_users.is_active — a manager's client-side session has no write access to another user's app_users row at all), never the plain technicians-table update alone. */
  appUserId: string | null;
}

/**
 * A real `visits` row scoped to a week, for placing chips in This Week's
 * grid once technicians/visits exist. Never derived from job frequency —
 * only a real scheduled_date means anything here (CLAUDE.md section 15).
 */
export interface WeekVisit {
  id: string;
  jobId: string;
  technicianId: string | null;
  /** Ids of the visit's additional technicians (`visit_technicians`); empty for a single-technician visit. */
  additionalTechnicianIds: string[];
  /** `visits.sort_order` - manual running order within the day (lower = earlier), null = unordered. One value per booking, shared by every assigned technician. Not a time. */
  sortOrder: number | null;
  /** `visits.created_at` - the fallback order among unordered visits, matching the technician app. */
  createdAt: string;
  scheduledDate: string | null;
  status: VisitStatus;
  /** `visits.start_time` as 'HH:MM', or null = no time. Display only - never decides the order. (Visits cached before this field existed have none; read it as `?? null`.) */
  startTime: string | null;
  /** `visits.end_time` as 'HH:MM', or null. Only ever set together with a startTime. */
  endTime: string | null;
}

/**
 * A real `activities` row: a non-job item in someone's working day (a quote visit, picking up
 * keys, a client meeting). Completely separate from visits/jobs/reports/invoices - it has no job,
 * price or report. Shares the day's running order with visits (see lib/dayItems.ts) but its time is
 * display-only, exactly like a visit's.
 */
export interface ScheduleActivity {
  id: string;
  /** Short description, required (1-120 characters). */
  description: string;
  scheduledDate: string;
  /** The one assigned technician, or null = unassigned (unassigned activities are never shown to technicians). */
  technicianId: string | null;
  location: string | null;
  notes: string | null;
  /** 'HH:MM' or null = no time. Display only - never decides the order. */
  startTime: string | null;
  /** 'HH:MM' or null. Only ever set together with a startTime. */
  endTime: string | null;
  /** `activities.sort_order` - the same running order as `visits.sort_order` (one sequence per day). Not a time. */
  sortOrder: number | null;
  createdAt: string;
  /** Set when the assigned technician marked it done; null = not done. */
  doneAt: string | null;
  /** Set when a manager cancelled it (soft cancel - the row is kept); null = live. */
  cancelledAt: string | null;
}

/** One line of an invoice — either backed by a real visit, or a manually-added line (visitId null). */
export interface InvoiceLineItem {
  id: string;
  visitId: string | null;
  description: string;
  quantity: number;
  unitAmount: number;
}

/**
 * A real `invoices` row plus its line items — the draft-through-sent
 * lifecycle for one Xero invoice. `status` is this app's own local
 * lifecycle state, independent of anything Xero-side.
 */
export interface InvoiceDetail {
  id: string;
  jobId: string;
  status: LocalInvoiceStatus;
  /** Sent to Xero as the invoice DueDate — required by Xero, defaults to 30 days from creation, always editable before send. */
  dueDate: string;
  description: string | null;
  worksOrderNumber: string | null;
  xeroInvoiceId: string | null;
  xeroInvoiceNumber: string | null;
  /** The Xero contact the invoice was created for. Once xeroInvoiceId is set this is locked: it cannot be changed. */
  xeroContactId: string | null;
  /** That Xero contact's name and email when the invoice was created/updated (null for invoices sent before this was recorded). */
  xeroRecipientName: string | null;
  xeroRecipientEmail: string | null;
  /** Why an in_xero_not_emailed invoice was not emailed. */
  notEmailedReason: 'environment' | 'app_setting_off' | null;
  lastError: string | null;
  sentAt: string | null;
  lineItems: InvoiceLineItem[];
}
