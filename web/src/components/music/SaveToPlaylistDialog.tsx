"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Loader2, Plus, Search, X } from "lucide-react";
import { useFetch } from "@/lib/useFetch";
import { api, ApiError } from "@/lib/api";
import { useToast } from "@/components/ui/ToastProvider";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { PlaylistCover } from "@/components/music/PlaylistCover";
import { usePlaylistsRefresh } from "@/store/playlistsRefreshStore";
import type { Playlist, Song } from "@/lib/types";
import { cn } from "@/lib/utils";

interface SaveToPlaylistDialogProps {
  song?: Song;
  songs?: Song[];
  open: boolean;
  onClose: () => void;
}

export function SaveToPlaylistDialog({ song, songs, open, onClose }: SaveToPlaylistDialogProps) {
  const selectedSongs = songs ?? (song ? [song] : []);
  const songIds = selectedSongs.map((item) => item.id);
  const isAlbum = selectedSongs.length > 1;
  const toast = useToast();
  const bumpPlaylists = usePlaylistsRefresh((s) => s.bump);
  const { data: playlists, isLoading, error, refetch } = useFetch<Playlist[]>(
    open ? `/api/playlists?sort=name${song ? `&songId=${encodeURIComponent(song.id)}` : ""}` : null
  );

  // Grouped order: playlists that already contain the song first (A-Z,
  // from the server), then the most recently updated playlist as the
  // likely pick, then the rest (A-Z).
  const orderedPlaylists = useMemo(() => {
    if (!playlists) return [];
    const withSong = playlists.filter((playlist) => playlist.containsSong);
    const withoutSong = playlists.filter((playlist) => !playlist.containsSong);
    let recent: Playlist | null = null;
    if (playlists.length > 1 && withoutSong.length > 0) {
      recent = withoutSong.reduce(
        (best, playlist) =>
          new Date(playlist.updatedAt) > new Date(best.updatedAt) ? playlist : best,
        withoutSong[0],
      );
    }
    const rest = recent ? withoutSong.filter((playlist) => playlist !== recent) : withoutSong;
    return [...withSong, ...(recent ? [recent] : []), ...rest];
  }, [playlists]);
  const recentPlaylistId = useMemo(() => {
    const recent = orderedPlaylists.find((playlist) => !playlist.containsSong);
    return orderedPlaylists.length > 1 && recent ? recent.id : null;
  }, [orderedPlaylists]);

  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [query, setQuery] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [creatingBusy, setCreatingBusy] = useState(false);
  // A playlist armed for removal: double-click arms it, the next click confirms.
  const [armedRemoveId, setArmedRemoveId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const removingRef = useRef(false);

  // Clear a stale search query / pending removal arm when the dialog closes.
  // Render-time adjustment pattern (react.dev "you might not need an effect") —
  // the guarded setState-during-render is the recommended alternative to a
  // setState-in-effect here.
  const [prevOpen, setPrevOpen] = useState(open);
  if (prevOpen !== open) {
    setPrevOpen(open);
    if (!open) {
      setQuery("");
      setArmedRemoveId(null);
    }
  }

  // Escape cancels an armed removal.
  useEffect(() => {
    if (!armedRemoveId) return;
    function disarm(event: KeyboardEvent) {
      if (event.key === "Escape") setArmedRemoveId(null);
    }
    window.addEventListener("keydown", disarm);
    return () => window.removeEventListener("keydown", disarm);
  }, [armedRemoveId]);
  const filteredPlaylists = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return orderedPlaylists;
    return orderedPlaylists.filter((playlist) => playlist.name.toLowerCase().includes(needle));
  }, [orderedPlaylists, query]);

  if (!open) return null;

  async function addToPlaylist(playlist: Playlist) {
    if (playlist.containsSong) {
      toast.info(`Already in “${playlist.name}”`);
      return;
    }
    setBusyId(playlist.id);
    try {
      await api.patch(`/api/playlists/${playlist.id}`, { songIdsToAdd: songIds });
      bumpPlaylists();
      toast.success(`${isAlbum ? "Album added" : "Added"} to “${playlist.name}”`);
      onClose();
    } catch (err) {
      const message =
        err instanceof ApiError && err.status === 409
          ? `Already in “${playlist.name}”`
          : err instanceof ApiError
            ? err.message
            : "Failed to add to playlist";
      toast.error(message);
      refetch();
    } finally {
      setBusyId(null);
    }
  }

  async function removeFromPlaylist(playlist: Playlist) {
    if (removingRef.current) return;
    if (playlist.songIndex == null) {
      toast.error("Playlist data is out of date — reopen and try again");
      refetch();
      return;
    }
    removingRef.current = true;
    setRemovingId(playlist.id);
    try {
      await api.patch(`/api/playlists/${playlist.id}`, { songIndexesToRemove: [playlist.songIndex] });
      bumpPlaylists();
      toast.success(`Removed from “${playlist.name}”`);
      setArmedRemoveId(null);
      await refetch();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Failed to remove from playlist");
      refetch();
    } finally {
      removingRef.current = false;
      setRemovingId(null);
    }
  }

  async function createAndAdd() {
    const trimmed = name.trim();
    if (!trimmed) return;
    setCreatingBusy(true);
    try {
      const created = await api.post<Playlist>("/api/playlists", {
        name: trimmed,
        songIds,
      });
      bumpPlaylists();
      toast.success(`Created “${created.name}” and added ${isAlbum ? "album" : "song"}`);
      setName("");
      setCreating(false);
      onClose();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Failed to create playlist");
    } finally {
      setCreatingBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-0 sm:items-center sm:p-6"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="save-to-playlist-title"
        className="flex max-h-[85dvh] w-full max-w-lg flex-col rounded-t-2xl border border-border-subtle bg-bg-elevated shadow-2xl sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border-subtle px-5 py-4">
          <h2 id="save-to-playlist-title" className="text-lg font-semibold text-fg-primary">
            Save to playlist
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="text-fg-secondary hover:text-fg-primary"
            aria-label="Close"
          >
            <X size={20} />
          </button>
        </div>

        <div className="scrollbar-none flex-1 overflow-y-auto px-5 py-4">
          <p className="mb-4 truncate text-sm text-fg-secondary">
            Adding <span className="text-fg-primary">{isAlbum ? `${selectedSongs.length} tracks` : selectedSongs[0]?.title}</span>
          </p>

          {(playlists?.length ?? 0) > 0 && (
            <div className="relative mb-4">
              <Search size={16} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-fg-muted" aria-hidden />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setQuery("");
                }}
                placeholder="Search playlists…"
                aria-label="Search playlists"
                className="pr-9 pl-10"
                // Focus on open for immediate typing; skip touch devices so
                // the on-screen keyboard doesn't cover the sheet.
                autoFocus={typeof window !== "undefined" && window.matchMedia("(pointer: fine)").matches}
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-fg-muted hover:text-fg-primary"
                  aria-label="Clear search"
                >
                  <X size={16} />
                </button>
              )}
            </div>
          )}

          {isLoading && <p className="text-sm text-fg-muted">Loading playlists…</p>}
          {error && <p className="text-sm text-danger">{error}</p>}

          {!isLoading && !error && (playlists?.length ?? 0) === 0 && !creating && (
            <p className="mb-4 text-sm text-fg-muted">No playlists yet — create one below.</p>
          )}

          {!isLoading && !error && (playlists?.length ?? 0) > 0 && filteredPlaylists.length === 0 && (
            <p className="mb-4 text-sm text-fg-muted">No playlists match “{query.trim()}”.</p>
          )}

          <div className="flex flex-col gap-1">
            {filteredPlaylists.map((playlist) => {
              const isPinnedRecent = playlist.id === recentPlaylistId;
              const isAdded = Boolean(playlist.containsSong);
              const isArmed = isAdded && armedRemoveId === playlist.id;
              const isBusy = busyId === playlist.id || removingId === playlist.id;
              const anyBusy = busyId !== null || removingId !== null;
              const disabled = anyBusy;
              return (
                <button
                  key={playlist.id}
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    if (isAdded) {
                      if (isArmed) void removeFromPlaylist(playlist);
                      return;
                    }
                    setArmedRemoveId(null);
                    void addToPlaylist(playlist);
                  }}
                  onDoubleClick={() => {
                    if (isAdded && !isArmed) setArmedRemoveId(playlist.id);
                  }}
                  onKeyDown={(event) => {
                    if (!isAdded || (event.key !== "Delete" && event.key !== "Backspace")) return;
                    event.preventDefault();
                    if (isArmed) void removeFromPlaylist(playlist);
                    else setArmedRemoveId(playlist.id);
                  }}
                  title={isAdded && !isArmed ? "Double-click to remove" : undefined}
                  className={cn(
                    "flex items-center gap-3 rounded-xl px-2 py-2 text-left transition-colors",
                    isAdded && "touch-manipulation",
                    isArmed ? "bg-danger/10 ring-1 ring-danger/40" : "hover:bg-bg-hover",
                    disabled && !isBusy && "opacity-55",
                    isBusy && !isArmed && "bg-bg-hover"
                  )}
                >
                  <PlaylistCover coverArtIds={playlist.coverArtIds} size="md" alt={playlist.name} />
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-2 truncate text-sm font-medium text-fg-primary">
                      <span className="truncate">{playlist.name}</span>
                      {isPinnedRecent && (
                        <span className="flex-shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                          Recent
                        </span>
                      )}
                    </p>
                    <p className={cn("truncate text-xs", isArmed ? "text-danger" : "text-fg-muted")}>
                      {isBusy
                        ? removingId === playlist.id
                          ? "Removing…"
                          : "Adding…"
                        : isArmed
                          ? "Click again to remove"
                          : isAdded
                            ? "Already added"
                            : `${playlist.songCount} ${playlist.songCount === 1 ? "song" : "songs"}`}
                    </p>
                  </div>
                  {isBusy && <Loader2 size={16} className="flex-shrink-0 animate-spin text-accent" />}
                  {!isBusy && isArmed && (
                    <span className="flex-shrink-0 rounded-full bg-danger px-2.5 py-1 text-xs font-semibold text-white">
                      Remove
                    </span>
                  )}
                  {!isBusy && isAdded && !isArmed && <Check size={16} className="flex-shrink-0 text-accent" />}
                </button>
              );
            })}
          </div>
        </div>

        <div className="border-t border-border-subtle px-5 py-4">
          {creating ? (
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Playlist name"
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === "Enter") createAndAdd();
                  if (e.key === "Escape") setCreating(false);
                }}
                className="flex-1"
              />
              <div className="flex gap-2">
                <Button variant="secondary" size="sm" onClick={() => setCreating(false)} disabled={creatingBusy}>
                  Cancel
                </Button>
                <Button size="sm" onClick={createAndAdd} disabled={!name.trim() || creatingBusy}>
                  {creatingBusy && <Loader2 size={14} className="animate-spin" />}
                  {creatingBusy ? "Creating…" : "Create"}
                </Button>
              </div>
            </div>
          ) : (
            <Button
              onClick={() => setCreating(true)}
              className="w-full bg-fg-primary text-bg-base hover:bg-fg-primary sm:w-auto"
            >
              <Plus size={16} /> New playlist
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
