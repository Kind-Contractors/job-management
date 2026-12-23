// The Planning Assistant's AI provider choice (Monthly Plan > Organise with AI), remembered per signed-in user in this
// browser - the same per-user localStorage convention as the query cache (userQueryCache.ts): one key per Supabase user
// ID, every read and write guarded, nothing else touched. No database column: it is a convenience, and the choice is sent
// with every request (routing-ai-plan `provider`), so the server always acts on what is on screen.
//
// Default: Gemini - what every existing user and installation used before the choice existed.

export type PlanningProviderChoice = 'gemini' | 'claude' | 'auto';

export const PROVIDER_CHOICES: { value: PlanningProviderChoice; label: string; hint: string }[] = [
  { value: 'gemini', label: 'Gemini', hint: 'Google AI' },
  { value: 'claude', label: 'Claude', hint: 'Anthropic' },
  { value: 'auto', label: 'Automatic', hint: 'Gemini first; Claude when Gemini is temporarily unavailable' },
];

export const DEFAULT_PROVIDER_CHOICE: PlanningProviderChoice = 'gemini';

const KEY_PREFIX = 'kind-contractors-planning-provider:v1:';

export const isProviderChoice = (v: unknown): v is PlanningProviderChoice => v === 'gemini' || v === 'claude' || v === 'auto';

/** The user's remembered choice, or Gemini when there is none (or storage is unavailable). */
export function readProviderChoice(userId: string | null | undefined): PlanningProviderChoice {
  if (!userId) return DEFAULT_PROVIDER_CHOICE;
  try {
    const v = window.localStorage.getItem(`${KEY_PREFIX}${userId}`);
    return isProviderChoice(v) ? v : DEFAULT_PROVIDER_CHOICE;
  } catch {
    return DEFAULT_PROVIDER_CHOICE;
  }
}

/** Remembers the user's choice. Storage unavailable (private mode, blocked): the choice still applies until the page reloads. */
export function saveProviderChoice(userId: string | null | undefined, choice: PlanningProviderChoice): void {
  if (!userId) return;
  try {
    window.localStorage.setItem(`${KEY_PREFIX}${userId}`, choice);
  } catch {
    // Nothing more to do.
  }
}
