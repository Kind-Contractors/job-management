import { useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { useAuth } from '../../auth/AuthProvider';
import ChangePasswordDialog from '../../auth/ChangePasswordDialog';
import LogoutButton from './LogoutButton';
import ChristmasGiftButton from '../festive/ChristmasGift';
import kindContractorsLogo from '../../assets/kind_Contractors_logo.png';

/**
 * The routes whose page actually reads the shared `q` search param. A route belongs here ONLY if its page filters
 * on `q` - enabling the box on a page that ignores it would be a search that silently does nothing.
 *
 * Exact match, not startsWith, so /buildings/:id (Building File) is correctly excluded.
 *
 * This list had gone stale: it held only /jobs and /buildings, while ThisWeekPage and HistoricalJobsPage already
 * filtered on `q` (their boxes were disabled for no reason) and the Monthly Plan was never added. Month Matrix is
 * deliberately NOT here - it does not read `q`.
 */
export const SEARCHABLE_ROUTES = ['/jobs', '/buildings', '/this-week', '/historical-jobs', '/monthly-plan', '/records'] as const;

/** What the box searches on a route whose page searches more than jobs and buildings. */
const SEARCH_PLACEHOLDER: Record<string, string> = { '/records': 'Search records: client, building, address, job or invoice number' };

export function isSearchableRoute(pathname: string): boolean {
  return (SEARCHABLE_ROUTES as readonly string[]).includes(pathname);
}

function initialsFor(email: string): string {
  const local = email.split('@')[0] ?? '';
  const parts = local.split(/[._-]+/).filter(Boolean);
  const initials = parts.length >= 2 ? parts[0][0] + parts[1][0] : local.slice(0, 2);
  return initials.toUpperCase();
}

const dateFormatter = new Intl.DateTimeFormat('en-GB', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

export default function TopBar() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { pathname } = useLocation();
  const { session, signOut } = useAuth();
  const [changingPassword, setChangingPassword] = useState(false);
  const q = searchParams.get('q') ?? '';
  const email = session?.user.email ?? '';
  const searchable = isSearchableRoute(pathname);

  const onSearch = (value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value) next.set('q', value);
    else next.delete('q');
    setSearchParams(next, { replace: true });
  };

  return (
    // Below `lg` the header drops the search box, date, email and "Operations" label (the desktop layout pushed the account buttons off-screen on a phone or tablet) so Log out stays reachable; from `lg` up it is unchanged.
    <header className="flex h-14 flex-none items-center gap-2 border-b border-divider bg-neutral-100 px-4 lg:h-[46px] lg:gap-4">
      <div className="flex flex-none items-center gap-2.5">
        <img src={kindContractorsLogo} alt="Kind Contractors" className="h-9 w-auto object-contain" />
        <div className="hidden border-l border-divider pl-2.5 font-heading text-[10px] font-semibold tracking-[0.16em] text-neutral-600 uppercase lg:block">
          Operations
        </div>
      </div>

      <div className="hidden min-w-0 flex-1 justify-center lg:flex">
        <label className="flex h-7 w-[460px] max-w-full min-w-0 items-center gap-2 border border-neutral-300 bg-neutral-200 px-2.5 text-[12.5px]">
          <span className="text-neutral-500">⌕</span>
          <input
            value={q}
            onChange={(e) => onSearch(e.target.value)}
            placeholder={SEARCH_PLACEHOLDER[pathname] ?? 'Search jobs & buildings'}
            disabled={!searchable}
            title={searchable ? undefined : 'Search isn’t available on this view'}
            className="min-w-0 flex-1 border-0 bg-transparent text-ink outline-none placeholder:text-neutral-500 disabled:cursor-not-allowed disabled:opacity-50"
          />
          <span className="border border-neutral-300 px-1 font-heading text-[10px] font-semibold text-neutral-600">
            ⌘K
          </span>
        </label>
      </div>

      <div className="ml-auto flex flex-none items-center gap-2 text-xs text-neutral-600 lg:gap-3.5">
        <span className="hidden font-heading text-[11px] font-semibold tracking-[0.1em] uppercase lg:inline">
          {dateFormatter.format(new Date())}
        </span>
        <span className="flex items-center gap-1.5 text-ink">
          <i
            title={email || undefined}
            className="flex h-5 w-5 items-center justify-center border border-teal-100 bg-teal-100 font-heading text-[9.5px] font-semibold text-teal-700 not-italic"
          >
            {email ? initialsFor(email) : ''}
          </i>
          <span className="hidden lg:inline">{email}</span>
        </span>
        <ChristmasGiftButton />
        <button
          onClick={() => setChangingPassword(true)}
          className="cursor-pointer border border-neutral-300 px-2 py-1 text-[11px] whitespace-nowrap text-neutral-600 hover:bg-neutral-200"
        >
          Change password
        </button>
        <LogoutButton onLogout={() => void signOut()} />
      </div>
      {changingPassword && <ChangePasswordDialog onClose={() => setChangingPassword(false)} />}
    </header>
  );
}
