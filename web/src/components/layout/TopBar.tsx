"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState, type FormEvent } from "react";
import { Search, LogOut, ShieldCheck } from "lucide-react";
import { useAuth } from "@/lib/useAuth";

const SEARCH_DEBOUNCE_MS = 250;

/**
 * The app's single search input. On /search it live-updates the results
 * (debounced URL replace); elsewhere Enter navigates to /search. Wrapped
 * in Suspense by the parent so static prerendering of pages still works
 * (this component reads search params).
 */
function TopBarSearch() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const isSearchPage = pathname === "/search";
  const urlQuery = isSearchPage ? searchParams.get("q") ?? "" : null;

  const [query, setQuery] = useState(urlQuery ?? "");
  const timerRef = useRef<number | null>(null);

  // Keep the input in sync when the URL's q changes (e.g. navigating to or
  // away from /search). Adjusting during render is the React-recommended
  // alternative to a setState-in-effect reset.
  const [prevUrlQuery, setPrevUrlQuery] = useState<string | null>(urlQuery);
  if (prevUrlQuery !== urlQuery) {
    setPrevUrlQuery(urlQuery);
    setQuery(urlQuery ?? "");
  }

  // Live search: on /search, every keystroke (debounced) updates the URL,
  // which the results page reacts to.
  useEffect(() => {
    if (!isSearchPage) return;
    const timer = window.setTimeout(() => {
      const trimmed = query.trim();
      if (trimmed === (searchParams.get("q") ?? "")) return;
      router.replace(trimmed ? `/search?q=${encodeURIComponent(trimmed)}` : "/search");
    }, SEARCH_DEBOUNCE_MS);
    timerRef.current = timer;
    return () => window.clearTimeout(timer);
  }, [query, isSearchPage, router, searchParams]);

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (timerRef.current) window.clearTimeout(timerRef.current);
    const trimmed = query.trim();
    if (isSearchPage) {
      router.replace(trimmed ? `/search?q=${encodeURIComponent(trimmed)}` : "/search");
    } else if (trimmed) {
      router.push(`/search?q=${encodeURIComponent(trimmed)}`);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex max-w-md flex-1 items-center gap-2 rounded-full bg-bg-elevated-2 px-4 py-2">
      <Search size={16} className="text-fg-muted" />
      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search artists, albums, songs"
        className="w-full bg-transparent text-sm text-fg-primary outline-none placeholder:text-fg-muted"
      />
    </form>
  );
}

export function TopBar() {
  const { user, logout } = useAuth();

  return (
    <header className="flex h-14 flex-shrink-0 items-center justify-between gap-4 border-b border-border-subtle bg-bg-base/80 px-4 backdrop-blur sm:h-16">
      <Suspense fallback={<div className="h-9 max-w-md flex-1 rounded-full bg-bg-elevated-2" />}>
        <TopBarSearch />
      </Suspense>

      <div className="flex items-center gap-3">
        {user?.role === "admin" && (
          <Link href="/settings" className="flex items-center gap-1 text-xs text-fg-secondary hover:text-fg-primary">
            <ShieldCheck size={14} /> Admin
          </Link>
        )}
        <span className="hidden text-sm text-fg-secondary sm:inline">{user?.username}</span>
        <button onClick={logout} className="text-fg-secondary hover:text-fg-primary" aria-label="Log out">
          <LogOut size={18} />
        </button>
      </div>
    </header>
  );
}
