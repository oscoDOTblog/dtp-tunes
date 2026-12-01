"use client";

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import { useSearchParams } from "next/navigation";
import { ArrowDown, ArrowUp, Loader2, Save, Search, TriangleAlert } from "lucide-react";
import { useAuth } from "@/lib/useAuth";
import { useFetch } from "@/lib/useFetch";
import { api, ApiError, coverUrl } from "@/lib/api";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { ErrorState } from "@/components/ui/ErrorState";
import { Skeleton } from "@/components/ui/Skeleton";
import { useToast } from "@/components/ui/ToastProvider";
import { cn } from "@/lib/utils";
import type { Album, Genre, Song } from "@/lib/types";

interface AlbumDetail {
  album: Album;
  songs: Song[];
}

interface SongDraft {
  id: string;
  title: string;
  artistName: string;
  year: string;
  genre: string;
  track: string;
  discNumber: string;
}

interface EditorDraft {
  name: string;
  year: string;
  genre: string;
  songs: SongDraft[];
}

interface SongOriginal {
  title: string;
  artistName: string | null;
  year: number | null;
  genre: string | null;
  track: number | null;
  discNumber: number | null;
}

interface EditorOriginal {
  name: string;
  year: number | null;
  genre: string | null;
  songs: Record<string, SongOriginal>;
}

const NUMBER_RANGES = {
  year: { min: 1, max: 9999 },
  track: { min: 1, max: 9999 },
  discNumber: { min: 1, max: 999 },
} as const;

/** Empty string → null (unset); otherwise integer within range, or "invalid". */
function parseNumberField(value: string, min: number, max: number): number | null | "invalid" {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return "invalid";
  return parsed;
}

function isInvalidNumber(value: string, min: number, max: number): boolean {
  return parseNumberField(value, min, max) === "invalid";
}

/** Normalized disc value used to group rows when renumbering tracks. */
function discKey(discNumber: string): string {
  const trimmed = discNumber.trim();
  const parsed = Number(trimmed);
  return trimmed && Number.isInteger(parsed) ? String(parsed) : trimmed;
}

function songDraft(song: Song): SongDraft {
  return {
    id: song.id,
    title: song.title,
    artistName: song.artistName ?? "",
    year: song.year != null ? String(song.year) : "",
    genre: song.genre ?? "",
    track: song.track != null ? String(song.track) : "",
    discNumber: song.discNumber != null ? String(song.discNumber) : "",
  };
}

/** Snapshot of server values, trimmed the same way edits are compared. */
function songOriginal(song: Song): SongOriginal {
  return {
    title: song.title.trim(),
    artistName: song.artistName?.trim() || null,
    year: song.year ?? null,
    genre: song.genre?.trim() || null,
    track: song.track ?? null,
    discNumber: song.discNumber ?? null,
  };
}

function buildDraft(detail: AlbumDetail): { draft: EditorDraft; original: EditorOriginal } {
  return {
    draft: {
      name: detail.album.name,
      year: detail.album.year != null ? String(detail.album.year) : "",
      genre: detail.album.genre ?? "",
      songs: detail.songs.map(songDraft),
    },
    original: {
      name: detail.album.name.trim(),
      year: detail.album.year ?? null,
      genre: detail.album.genre?.trim() || null,
      songs: Object.fromEntries(detail.songs.map((song) => [song.id, songOriginal(song)])),
    },
  };
}

function songValues(song: SongDraft) {
  return {
    title: song.title.trim(),
    artistName: song.artistName.trim() || null,
    year: parseNumberField(song.year, NUMBER_RANGES.year.min, NUMBER_RANGES.year.max),
    genre: song.genre.trim() || null,
    track: parseNumberField(song.track, NUMBER_RANGES.track.min, NUMBER_RANGES.track.max),
    discNumber: parseNumberField(song.discNumber, NUMBER_RANGES.discNumber.min, NUMBER_RANGES.discNumber.max),
  };
}

function isSongDirty(song: SongDraft, original: SongOriginal | undefined): boolean {
  if (!original) return false;
  const values = songValues(song);
  return (
    values.title !== original.title ||
    values.artistName !== original.artistName ||
    values.year !== original.year ||
    values.genre !== original.genre ||
    values.track !== original.track ||
    values.discNumber !== original.discNumber
  );
}

/** Original snapshot for a song from its (validated) edited values. */
function songOriginalFromValues(values: ReturnType<typeof songValues>): SongOriginal {
  return {
    title: values.title,
    artistName: values.artistName,
    year: values.year === "invalid" ? null : values.year,
    genre: values.genre,
    track: values.track === "invalid" ? null : values.track,
    discNumber: values.discNumber === "invalid" ? null : values.discNumber,
  };
}

/** Renumber track fields sequentially within the contiguous disc group containing memberIndex. */
function renumberDiscGroup(songs: SongDraft[], memberIndex: number): SongDraft[] {
  const key = discKey(songs[memberIndex].discNumber);
  let start = memberIndex;
  while (start > 0 && discKey(songs[start - 1].discNumber) === key) start -= 1;
  let end = memberIndex;
  while (end < songs.length - 1 && discKey(songs[end + 1].discNumber) === key) end += 1;
  const next = [...songs];
  for (let i = start; i <= end; i += 1) {
    next[i] = { ...next[i], track: String(i - start + 1) };
  }
  return next;
}

const compactInputClassName = (className?: string) => cn("h-9 rounded-md px-2.5 text-sm", className);
const compactNumberInput = compactInputClassName("px-2 text-center tabular-nums");

const SONG_GRID_CLASS =
  "grid grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)] gap-x-2 gap-y-2 sm:grid-cols-[2.25rem_minmax(0,3fr)_minmax(0,2fr)_3.5rem_3.5rem_4rem_minmax(0,2fr)] sm:items-center";

/** Searchable album combobox backed by server-side search:
 *  type to filter the whole library, arrows + Enter to pick, Escape to close. */
function AlbumPicker({
  refreshToken,
  onSelect,
}: {
  refreshToken: number;
  onSelect: (album: Album) => void;
}) {
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Debounce the query before hitting the API.
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  const searchQuery = debouncedQuery.trim();
  const path = searchQuery
    ? `/api/albums?limit=50&sort=name&q=${encodeURIComponent(searchQuery)}`
    : `/api/albums?limit=200&sort=name`;
  const {
    data: albums,
    isLoading,
    error,
    refetch,
  } = useFetch<Album[]>(path, [searchQuery, refreshToken]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: MouseEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open]);

  const matches = useMemo(() => albums ?? [], [albums]);

  // Adjust state during render when the query changes (React-recommended
  // alternative to a setState-in-effect reset).
  const [prevQuery, setPrevQuery] = useState(searchQuery);
  if (prevQuery !== searchQuery) {
    setPrevQuery(searchQuery);
    setHighlight(0);
  }

  // Keep the highlighted option in view while arrowing through the list.
  useEffect(() => {
    if (!open) return;
    rootRef.current
      ?.querySelector('[data-picker-highlight="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [open, highlight]);

  function choose(album: Album) {
    onSelect(album);
    setQuery("");
    setOpen(false);
    inputRef.current?.blur();
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setOpen(true);
      setHighlight((h) => Math.min(h + 1, matches.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setHighlight((h) => Math.max(h - 1, 0));
    } else if (event.key === "Enter") {
      if (open && matches[highlight]) {
        event.preventDefault();
        choose(matches[highlight]);
      }
    } else if (event.key === "Escape") {
      setOpen(false);
    }
  }

  return (
    <div ref={rootRef} className="relative max-w-xl">
      <div className="relative">
        <Search size={16} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-fg-muted" aria-hidden />
        <Input
          ref={inputRef}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          placeholder="Search albums by artist or title…"
          role="combobox"
          aria-expanded={open}
          aria-autocomplete="list"
          aria-controls="album-picker-options"
          className="pl-10"
        />
        {isLoading && <Loader2 size={16} className="absolute right-3.5 top-1/2 -translate-y-1/2 animate-spin text-fg-muted" aria-hidden />}
      </div>

      {open && (
        <div
          id="album-picker-options"
          role="listbox"
          className="absolute top-full z-40 mt-1 max-h-80 w-full overflow-y-auto rounded-lg border border-border-subtle bg-bg-elevated py-1 shadow-xl"
        >
          {error && (
            <p className="px-3 py-3 text-sm text-danger">
              {error} <button type="button" className="underline hover:text-fg-primary" onClick={refetch}>Retry</button>
            </p>
          )}
          {!error && matches.length === 0 && (
            <p className="px-3 py-3 text-sm text-fg-muted">
              {isLoading
                ? "Loading albums…"
                : searchQuery
                  ? "No albums match your search."
                  : "No albums in the library yet."}
            </p>
          )}
          {matches.map((album, index) => (
            <button
              key={album.id}
              type="button"
              role="option"
              aria-selected={index === highlight}
              data-picker-highlight={index === highlight || undefined}
              onMouseEnter={() => setHighlight(index)}
              onClick={() => choose(album)}
              className="flex w-full items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-bg-hover aria-selected:bg-bg-hover"
            >
              <Image
                src={coverUrl(album.coverArtId, 100)}
                alt=""
                width={40}
                height={40}
                className="h-10 w-10 shrink-0 rounded-md bg-bg-elevated-2 object-cover"
                unoptimized
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-fg-primary">{album.name}</span>
                <span className="block truncate text-xs text-fg-muted">
                  {album.artistName ?? "Unknown Artist"}
                  {album.year ? ` · ${album.year}` : ""} · {album.songCount} {album.songCount === 1 ? "song" : "songs"}
                </span>
              </span>
            </button>
          ))}
          {!error && searchQuery && matches.length >= 50 && (
            <p className="px-3 py-2 text-xs text-fg-muted">Showing the first 50 matches — refine your search to narrow it down.</p>
          )}
        </div>
      )}
    </div>
  );
}

function SongEditorRow({
  song,
  original,
  index,
  onFieldChange,
  onMove,
  canMoveUp,
  canMoveDown,
}: {
  song: SongDraft;
  original: SongOriginal | undefined;
  index: number;
  onFieldChange: (id: string, field: keyof SongDraft, value: string) => void;
  onMove: (index: number, direction: -1 | 1) => void;
  canMoveUp: boolean;
  canMoveDown: boolean;
}) {
  const dirty = isSongDirty(song, original);
  return (
    <div
      className={cn(
        SONG_GRID_CLASS,
        "rounded-lg border border-transparent px-2 py-2 sm:px-1",
        dirty && "border-accent/40 bg-accent-soft/40",
      )}
    >
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => onMove(index, -1)}
          disabled={!canMoveUp}
          title="Move up (track numbers are renumbered within the disc)"
          aria-label={`Move “${song.title || "untitled"}” up`}
          className="text-fg-muted hover:text-fg-primary disabled:cursor-not-allowed disabled:opacity-30"
        >
          <ArrowUp size={15} />
        </button>
        <button
          type="button"
          onClick={() => onMove(index, 1)}
          disabled={!canMoveDown}
          title="Move down (track numbers are renumbered within the disc)"
          aria-label={`Move “${song.title || "untitled"}” down`}
          className="text-fg-muted hover:text-fg-primary disabled:cursor-not-allowed disabled:opacity-30"
        >
          <ArrowDown size={15} />
        </button>
      </div>

      <div className="min-w-0">
        <label className="sr-only" htmlFor={`song-title-${song.id}`}>Title</label>
        <Input
          id={`song-title-${song.id}`}
          value={song.title}
          onChange={(event) => onFieldChange(song.id, "title", event.target.value)}
          placeholder="Title"
          required
          aria-invalid={!song.title.trim()}
          className={compactInputClassName(!song.title.trim() ? "border-danger" : undefined)}
        />
      </div>

      <div className="min-w-0">
        <label className="sr-only" htmlFor={`song-artist-${song.id}`}>Artist</label>
        <Input
          id={`song-artist-${song.id}`}
          value={song.artistName}
          onChange={(event) => onFieldChange(song.id, "artistName", event.target.value)}
          placeholder="Artist"
          className={compactInputClassName()}
        />
      </div>

      <div className="col-span-3 grid grid-cols-2 gap-2 sm:col-span-4 sm:contents">
        <div>
          <label className="sr-only" htmlFor={`song-track-${song.id}`}>Track</label>
          <Input
            id={`song-track-${song.id}`}
            type="number"
            inputMode="numeric"
            min={NUMBER_RANGES.track.min}
            max={NUMBER_RANGES.track.max}
            value={song.track}
            onChange={(event) => onFieldChange(song.id, "track", event.target.value)}
            placeholder="#"
            aria-invalid={isInvalidNumber(song.track, NUMBER_RANGES.track.min, NUMBER_RANGES.track.max)}
            className={compactNumberInput}
          />
        </div>
        <div>
          <label className="sr-only" htmlFor={`song-disc-${song.id}`}>Disc</label>
          <Input
            id={`song-disc-${song.id}`}
            type="number"
            inputMode="numeric"
            min={NUMBER_RANGES.discNumber.min}
            max={NUMBER_RANGES.discNumber.max}
            value={song.discNumber}
            onChange={(event) => onFieldChange(song.id, "discNumber", event.target.value)}
            placeholder="Disc"
            aria-invalid={isInvalidNumber(song.discNumber, NUMBER_RANGES.discNumber.min, NUMBER_RANGES.discNumber.max)}
            className={compactNumberInput}
          />
        </div>
        <div>
          <label className="sr-only" htmlFor={`song-year-${song.id}`}>Year</label>
          <Input
            id={`song-year-${song.id}`}
            type="number"
            inputMode="numeric"
            min={NUMBER_RANGES.year.min}
            max={NUMBER_RANGES.year.max}
            value={song.year}
            onChange={(event) => onFieldChange(song.id, "year", event.target.value)}
            placeholder="Year"
            aria-invalid={isInvalidNumber(song.year, NUMBER_RANGES.year.min, NUMBER_RANGES.year.max)}
            className={compactNumberInput}
          />
        </div>
        <div className="min-w-0">
          <label className="sr-only" htmlFor={`song-genre-${song.id}`}>Genre</label>
          <Input
            id={`song-genre-${song.id}`}
            value={song.genre}
            onChange={(event) => onFieldChange(song.id, "genre", event.target.value)}
            placeholder="Genre"
            list="genre-options"
            className={compactInputClassName()}
          />
        </div>
      </div>
    </div>
  );
}

function MetadataEditor({ initialAlbumId }: { initialAlbumId: string | null }) {
  const toast = useToast();
  const { data: genreList } = useFetch<Genre[]>("/api/genres");

  // Bumped after saves so the album picker refetches fresh labels/counts.
  const [albumListVersion, setAlbumListVersion] = useState(0);
  const [albumId, setAlbumId] = useState(initialAlbumId ?? "");
  const {
    data: detail,
    isLoading: detailLoading,
    error: detailError,
    refetch: refetchDetail,
  } = useFetch<AlbumDetail>(albumId ? `/api/albums/${albumId}` : null, [albumId]);

  const [{ draft, original }, setEditorState] = useState<{
    draft: EditorDraft | null;
    original: EditorOriginal | null;
  }>({ draft: null, original: null });
  const [saving, setSaving] = useState(false);
  const [hasUnsaved, setHasUnsaved] = useState(false);

  const genres = useMemo(() => (genreList ?? []).map((genre) => genre.name), [genreList]);

  const albumDirty = useMemo(() => {
    if (!draft || !original) return false;
    return (
      draft.name.trim() !== original.name ||
      parseNumberField(draft.year, NUMBER_RANGES.year.min, NUMBER_RANGES.year.max) !== original.year ||
      (draft.genre.trim() || null) !== original.genre
    );
  }, [draft, original]);

  const dirtySongs = useMemo(() => {
    if (!draft || !original) return [] as SongDraft[];
    return draft.songs.filter((song) => isSongDirty(song, original.songs[song.id]));
  }, [draft, original]);

  const problems = useMemo(() => {
    if (!draft) return [] as string[];
    const found: string[] = [];
    if (!draft.name.trim()) found.push("Album name is required.");
    if (isInvalidNumber(draft.year, NUMBER_RANGES.year.min, NUMBER_RANGES.year.max)) {
      found.push("Album year must be a whole number between 1 and 9999.");
    }
    draft.songs.forEach((song, index) => {
      const label = song.title.trim() || `Track ${index + 1}`;
      if (!song.title.trim()) found.push(`${label}: title is required.`);
      if (isInvalidNumber(song.track, NUMBER_RANGES.track.min, NUMBER_RANGES.track.max)) {
        found.push(`${label}: track number must be a whole number of 1 or more.`);
      }
      if (isInvalidNumber(song.discNumber, NUMBER_RANGES.discNumber.min, NUMBER_RANGES.discNumber.max)) {
        found.push(`${label}: disc number must be a whole number of 1 or more.`);
      }
      if (isInvalidNumber(song.year, NUMBER_RANGES.year.min, NUMBER_RANGES.year.max)) {
        found.push(`${label}: year must be a whole number between 1 and 9999.`);
      }
    });
    return found;
  }, [draft]);

  const dirty = albumDirty || dirtySongs.length > 0;

  // Keep the parent's album-switch guard in sync without an effect.
  if (hasUnsaved !== dirty) {
    setHasUnsaved(dirty);
  }

  // Rebuild local edits whenever fresh album detail arrives (initial load or
  // album switch). Adjusting during render is the React-recommended
  // alternative to a setState-in-effect reset.
  const [prevDetail, setPrevDetail] = useState<AlbumDetail | null>(detail);
  if (prevDetail !== detail) {
    setPrevDetail(detail);
    setEditorState(detail ? buildDraft(detail) : { draft: null, original: null });
  }

  // Warn before leaving with unsaved changes (covers refresh and close).
  useEffect(() => {
    if (!dirty) return;
    function onBeforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  function setDraft(update: (current: EditorDraft) => EditorDraft) {
    setEditorState((state) => (state.draft ? { ...state, draft: update(state.draft) } : state));
  }

  function handleAlbumSelect(album: Album) {
    if (hasUnsaved && !window.confirm("Discard unsaved changes and switch album?")) return;
    setAlbumId(album.id);
  }

  function updateSongField(id: string, field: keyof SongDraft, value: string) {
    setDraft((current) => ({
      ...current,
      songs: current.songs.map((song) => (song.id === id ? { ...song, [field]: value } : song)),
    }));
  }

  function moveSong(index: number, direction: -1 | 1) {
    setDraft((current) => {
      const target = index + direction;
      if (target < 0 || target >= current.songs.length) return current;
      if (discKey(current.songs[index].discNumber) !== discKey(current.songs[target].discNumber)) {
        return current; // never renumber across a disc boundary
      }
      const songs = [...current.songs];
      songs[index] = current.songs[target];
      songs[target] = current.songs[index];
      return { ...current, songs: renumberDiscGroup(songs, index) };
    });
  }

  function discardChanges() {
    if (!detail) return;
    setEditorState(buildDraft(detail));
  }

  /** Record what the server now stores for successfully saved items. */
  function markSavedAsClean(albumSent: boolean, sentSongs: SongDraft[]) {
    setEditorState((state) => {
      if (!state.draft || !state.original) return state;
      const nextOriginal: EditorOriginal = { ...state.original, songs: { ...state.original.songs } };
      if (albumSent && state.draft) {
        nextOriginal.name = state.draft.name.trim();
        nextOriginal.year = parseNumberField(state.draft.year, NUMBER_RANGES.year.min, NUMBER_RANGES.year.max) as number | null;
        nextOriginal.genre = state.draft.genre.trim() || null;
      }
      for (const song of sentSongs) {
        nextOriginal.songs[song.id] = songOriginalFromValues(songValues(song));
      }
      return { draft: state.draft, original: nextOriginal };
    });
  }

  async function saveChanges() {
    if (!draft || !original || !detail || !dirty || problems.length > 0) return;

    setSaving(true);
    const failures: string[] = [];
    const savedSongIds = new Set<string>();
    let albumSaved = false;
    let savedCount = 0;
    const dirtyAlbum = albumDirty
      ? {
          name: draft.name.trim(),
          year: parseNumberField(draft.year, NUMBER_RANGES.year.min, NUMBER_RANGES.year.max),
          genre: draft.genre.trim() || null,
        }
      : null;

    try {
      if (dirtyAlbum && dirtyAlbum.year !== "invalid") {
        try {
          await api.patch(`/api/admin/albums/${detail.album.id}`, dirtyAlbum);
          albumSaved = true;
          savedCount += 1;
        } catch (err) {
          failures.push(`Album: ${err instanceof ApiError ? err.message : "Failed to save album"}`);
        }
      }

      const results = await Promise.allSettled(
        dirtySongs.map((song) => api.patch(`/api/admin/songs/${song.id}`, songValues(song))),
      );
      results.forEach((result, index) => {
        if (result.status === "fulfilled") {
          savedSongIds.add(dirtySongs[index].id);
          savedCount += 1;
        } else {
          const label = dirtySongs[index].title.trim() || "a track";
          const err = result.reason;
          failures.push(`${label}: ${err instanceof ApiError ? err.message : "Failed to save song"}`);
        }
      });
    } finally {
      setSaving(false);
    }

    if (failures.length === 0) {
      toast.success(`Saved ${savedCount} ${savedCount === 1 ? "change" : "changes"}.`);
    } else {
      const joined = failures.join("; ");
      const duplicateHint = joined.includes("already exists")
        ? " You can merge duplicate albums under Settings → Merge albums."
        : "";
      toast.error(`Some changes could not be saved — ${joined}.${duplicateHint}`);
      refetchDetail(); // show the true server state for failed items
    }

    if (savedCount > 0) {
      markSavedAsClean(albumSaved, dirtySongs.filter((song) => savedSongIds.has(song.id)));
      setAlbumListVersion((version) => version + 1);
    }
  }

  const changeCount = (albumDirty ? 1 : 0) + dirtySongs.length;

  return (
    <div className="flex flex-col gap-6 px-4 py-5 sm:p-6 pb-10 sm:pb-32">
      <div>
        <h1 className="text-2xl font-bold text-fg-primary">Edit library information</h1>
        <p className="mt-1 max-w-2xl text-sm text-fg-secondary">
          Search any album, fix its metadata and tracks in one place, then save everything at once.
          Song IDs, audio files, playlists, and listening history are never touched.
        </p>
      </div>

      <AlbumPicker refreshToken={albumListVersion} onSelect={handleAlbumSelect} />

      {detailLoading && <Skeleton className="h-72 w-full max-w-4xl rounded-2xl" />}
      {!detailLoading && detailError && <ErrorState message={detailError} onRetry={refetchDetail} />}

      {detail && draft && original && (
        <div className="flex max-w-4xl flex-col gap-6">
          {/* Album summary + metadata */}
          <section className="flex flex-col gap-4 rounded-2xl border border-border-subtle bg-bg-elevated p-4 sm:flex-row sm:p-5">
            <Image
              src={coverUrl(detail.album.coverArtId, 300)}
              alt={detail.album.name}
              width={96}
              height={96}
              className="h-24 w-24 shrink-0 self-start rounded-xl bg-bg-elevated-2 object-cover shadow-lg"
              unoptimized
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-2">
                <h2 className="truncate text-sm font-semibold text-fg-primary">Album information</h2>
                <span className="shrink-0 text-xs text-fg-muted">
                  {detail.album.songCount} {detail.album.songCount === 1 ? "song" : "songs"} · {detail.album.artistName ?? "Unknown Artist"}
                </span>
              </div>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-xs text-fg-secondary">
                  Name
                  <Input
                    value={draft.name}
                    onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))}
                    required
                    aria-invalid={!draft.name.trim()}
                    className={cn(!draft.name.trim() && "border-danger")}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-fg-secondary">
                  Year
                  <Input
                    type="number"
                    inputMode="numeric"
                    min={NUMBER_RANGES.year.min}
                    max={NUMBER_RANGES.year.max}
                    value={draft.year}
                    onChange={(event) => setDraft((current) => ({ ...current, year: event.target.value }))}
                    aria-invalid={isInvalidNumber(draft.year, NUMBER_RANGES.year.min, NUMBER_RANGES.year.max)}
                    className={cn(isInvalidNumber(draft.year, NUMBER_RANGES.year.min, NUMBER_RANGES.year.max) && "border-danger")}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-fg-secondary">
                  Genre
                  <Input
                    value={draft.genre}
                    onChange={(event) => setDraft((current) => ({ ...current, genre: event.target.value }))}
                    placeholder="Genre"
                    list="genre-options"
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-fg-secondary">
                  Album artist
                  <Input value={detail.album.artistName ?? ""} disabled title="Album artist editing is not yet supported" />
                </label>
              </div>
            </div>
          </section>

          {/* Track list */}
          {draft.songs.length > 0 && (
            <section className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-fg-primary">Tracks</h2>
                <p className="text-xs text-fg-muted">
                  Edited tracks are highlighted. Use the arrows to reorder — track numbers renumber within a disc.
                </p>
              </div>
              <div className={cn(SONG_GRID_CLASS, "hidden px-1 text-xs text-fg-muted sm:grid")}>
                <span />
                <span>Title</span>
                <span>Artist</span>
                <span className="text-center">#</span>
                <span className="text-center">Disc</span>
                <span className="text-center">Year</span>
                <span>Genre</span>
              </div>
              <div className="flex flex-col gap-1.5">
                {draft.songs.map((song, index) => {
                  const previous = draft.songs[index - 1];
                  const next = draft.songs[index + 1];
                  const sameDiscAsPrevious = !!previous && discKey(previous.discNumber) === discKey(song.discNumber);
                  const sameDiscAsNext = !!next && discKey(next.discNumber) === discKey(song.discNumber);
                  return (
                    <SongEditorRow
                      key={song.id}
                      song={song}
                      original={original.songs[song.id]}
                      index={index}
                      onFieldChange={updateSongField}
                      onMove={moveSong}
                      canMoveUp={index > 0 && sameDiscAsPrevious}
                      canMoveDown={index < draft.songs.length - 1 && sameDiscAsNext}
                    />
                  );
                })}
              </div>
            </section>
          )}

          <datalist id="genre-options">
            {genres.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </div>
      )}

      {/* Sticky save bar */}
      {dirty && draft && (
        <div className="sticky bottom-2 z-30 mt-2">
          <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-3 rounded-xl border border-accent/40 bg-bg-elevated px-4 py-3 shadow-xl">
            <div className="min-w-0">
              <p className="text-sm font-medium text-fg-primary">
                {changeCount} unsaved {changeCount === 1 ? "change" : "changes"}
              </p>
              {problems.length > 0 && (
                <p className="mt-0.5 flex items-center gap-1.5 text-xs text-danger">
                  <TriangleAlert size={13} aria-hidden /> {problems[0]}
                  {problems.length > 1 && ` (+${problems.length - 1} more)`}
                </p>
              )}
            </div>
            <div className="flex shrink-0 gap-2">
              <Button variant="ghost" size="sm" onClick={discardChanges} disabled={saving}>
                Discard
              </Button>
              <Button size="sm" onClick={saveChanges} disabled={saving || problems.length > 0}>
                {saving ? <Loader2 size={15} className="animate-spin" /> : <Save size={15} />}
                {saving ? "Saving…" : "Save changes"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function MetadataRoute() {
  const { user, isLoading: authLoading } = useAuth();
  const searchParams = useSearchParams();

  if (authLoading) {
    return (
      <div className="p-6">
        <Skeleton className="h-72 w-full max-w-4xl rounded-2xl" />
      </div>
    );
  }
  if (user?.role !== "admin") {
    return (
      <div className="flex flex-col items-center justify-center gap-2 py-24 text-center">
        <p className="font-medium text-fg-primary">Admins only</p>
        <p className="text-sm text-fg-secondary">You need an admin account to edit library information.</p>
      </div>
    );
  }
  return <MetadataEditor initialAlbumId={searchParams.get("album")} />;
}

export default function AdminMetadataPage() {
  return (
    <Suspense
      fallback={
        <div className="p-6">
          <Skeleton className="h-72 w-full max-w-4xl rounded-2xl" />
        </div>
      }
    >
      <MetadataRoute />
    </Suspense>
  );
}
