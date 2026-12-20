# Desktop offline sync companion (plan)

This is the design document for a desktop companion app that mirrors
dtp-tunes playlists into a plain local folder for offline access. It follows
the scope-doc convention of [`docs/V1_SCOPE.md`](V1_SCOPE.md) and leans
entirely on the existing OpenSubsonic layer described in
[`docs/SUBSONIC_COMPATIBILITY.md`](SUBSONIC_COMPATIBILITY.md).

**Status: M0 shipped and verified** (see the milestones section). The core
crate, `dtp-sync` CLI, Tauri shell, and M0 UI live under `desktop/` — see
[`desktop/README.md`](../desktop/README.md) for usage.

## Summary

A small Tauri v2 app (Rust sync core + webview UI) for macOS first that:

- connects to a dtp-tunes server using **API-key auth** (the recommended mode
  in [`docs/SUBSONIC_COMPATIBILITY.md`](SUBSONIC_COMPATIBILITY.md)),
- lets the user pick which playlists to mirror,
- downloads the **original audio files** into one folder per playlist, and
- keeps each folder in sync on **app launch + manual "Sync now"** — one-way
  server → local, mirroring deletions.

**No server changes are required for V1.** Everything the client needs is
already implemented: `getPlaylists`/`getPlaylist` (including the `changed`
timestamp), `download` (original bytes, range-aware, with `Content-Length`
for raw files), and `ping` for credential checks.

## Decisions already made

| Decision            | Choice                                   |
| ------------------- | ---------------------------------------- |
| App form            | Tauri v2 (tray-capable, small binary)    |
| Folder layout       | One folder per playlist                  |
| Audio               | Original files via `/rest/download`      |
| Deletion policy     | Mirror deletions (folder mirrors server) |
| Sync trigger        | On launch + manual button (V1)           |
| Sync direction      | One-way, server → local                  |

## Goals (V1)

- Idempotent, resumable, incremental sync: only new/changed songs transfer.
- Cheap change detection via the playlist `changed` timestamp (already
  emitted as playlist `updatedAt`, bumped on every `songIds` edit —
  `api/app/repositories/playlists.py`).
- Predictable, human-browsable folder layout with ordered filenames.
- Per-song failure tolerance: one bad download never aborts the whole sync;
  the UI reports a summary at the end.
- Secrets in the macOS Keychain (API key), not a world-readable file.
- Atomic writes: every file lands via temp file + rename, so a crash never
  leaves a half-written song in the folder.

## Non-goals for V1

- **Two-way sync** — local additions or offline scrobbling; the server stays
  the source of truth.
- **Transcoded downloads** — originals only. A per-playlist "smaller MP3"
  option via `/rest/stream?format=mp3` is a possible follow-up (note the
  server-side `FFMPEG_MAX_CONCURRENT` cost, and that transcode responses
  currently lack `Content-Length`, hurting progress/resume — see
  [`docs/DOWNLOAD_DEBUGGING.md`](DOWNLOAD_DEBUGGING.md)).
- **Background daemon / scheduled sync** — the app syncs when opened or
  told to. (On-launch covers the common "opened my laptop" case.)
- **M3U8 playlist export** — deferred decision; per-playlist folders are
  directly playable as-is.
- **Per-folder cover art** (`cover.jpg`) — follow-up nicety; files carry
  embedded art.
- **Multi-server profiles** — one configured server.
- **Windows/Linux release packaging** — Tauri keeps this cheap later; macOS
  dmg is the V1 target.

## How it talks to the server

| Endpoint        | Used for                                                        |
| --------------- | --------------------------------------------------------------- |
| `ping`          | Validate server URL + API key on connect (fast health check)    |
| `getPlaylists`  | Playlist list, `songCount`, and `changed` for cheap skip        |
| `getPlaylist`   | Ordered song entries for a selected playlist                    |
| `download`      | Original file bytes (range-aware → resumable partial transfers) |

Client requests send `apiKey=<keyId>.<secret>` (or the equivalent
`X-Api-Key` header) as documented in
[`docs/SUBSONIC_COMPATIBILITY.md`](SUBSONIC_COMPATIBILITY.md). The app never
needs the web password or the Subsonic compatibility secret.

The app warns when pointed at a non-loopback `http://` URL (no TLS).

## Local layout

Default sync root: `~/Music/dtp-tunes/`.

```text
~/Music/dtp-tunes/
  Road Trip 2026/
    01 - Artist A - Song One.flac
    02 - Artist B - Song Two.flac
  Late Night/
    01 - Artist C - Song Three.mp3
```

Filename rules:

- `<NN> - <Artist> - <Title>.<suffix>` where `NN` is the **playlist
  position** (zero-padded to the width of the playlist length), not the
  embedded track tag — reordering a playlist is then a rename, handled below.
- Path separators, control characters, and `:` are replaced with `-`;
  names are truncated to a safe length (~200 bytes per component); collisions
  get a `-2`, `-3` suffix on a distinct song.
- `suffix`, `size`, `artist`, and `title` all come from the Subsonic song
  entry (`api/app/services/subsonic_entities.py`), so nothing needs tag
  parsing on the client.

## Sync state (manifest)

A single JSON manifest in the app's data directory (not inside the synced
folder, so the folder stays clean for other players):

```json
{
  "playlists": {
    "<playlistId>": {
      "name": "Road Trip 2026",
      "changed": "2026-12-10T21:04:00Z",
      "songs": {
        "<songId>": { "filename": "01 - Artist A - Song One.flac",
                      "size": 31872214, "downloadedAt": "..." }
      }
    }
  }
}
```

## Sync algorithm (per sync run)

1. `ping` → abort with a credential/server error if it fails.
2. `getPlaylists` → for each *selected* playlist, skip if local `changed`
   matches and every manifest entry's size is unchanged.
3. `getPlaylist` for anything stale → compute desired files from entries.
4. Diff against the manifest: download new/size-changed songs (`download`
   streamed to `<target>.part`, resuming via `Range` on reconnect, verifying
   total size against the song entry, then atomic rename).
5. Delete local files whose songs are no longer in the playlist
   (mirror-deletion), then remove empty directories.
6. Rename/recreate the folder if the playlist was renamed (detected via the
   manifest's stored name, since the playlist id is stable).
7. Write the manifest, report a summary (added / updated / removed / failed).

Edge cases and their handling:

| Case                                        | Handling                                                        |
| ------------------------------------------- | ---------------------------------------------------------------- |
| Same song in two playlists                  | Downloaded into both folders (accepted duplication)              |
| Song file moved/renamed on the server       | New song identity per [`docs/V1_SCOPE.md`](V1_SCOPE.md) → remove + re-download |
| Playlist deleted on the server              | Folder is left in place and marked "orphaned" in the UI; user confirms before deletion |
| Download interrupted mid-run                | `.part` file kept; next run resumes via `Range` (server is range-aware) |
| Size mismatch after download                | Delete the `.part`/bad file, count the song as failed, continue  |
| Filename collision                          | `-2` suffix; manifest ties the song id to the exact filename     |
| Flaky network                               | Per-song retry (bounded, e.g. 2 retries), per-song failure entries in the summary |
| Concurrent sync requests                    | Single sync job at a time; the UI queues additional requests      |

## App structure

```text
desktop/
  core/         dtp-tunes-core crate — config, OpenSubsonic client,
                naming rules, manifest, sync engine (pure diff + executor),
                plus the `dtp-sync` CLI binary (src/bin/dtp-sync.rs)
  src-tauri/    Tauri shell: thin commands delegating to the core
  ui/           static HTML/JS UI (uses withGlobalTauri, no bundler)
```

The sync engine lives in its own crate, separated from Tauri commands, so
its logic is unit-testable without an HTTP server (`cargo test -p
dtp-tunes-core`: envelope parsing, filename sanitization/numbering, and the
pure sync diff, in the spirit of `api/tests`).

## UI (V1)

One small window:

- **Settings**: server URL, API key (paste from **Settings → Subsonic API
  keys** on the server), sync root folder picker, "Test connection".
- **Playlists**: checkbox per playlist with `songCount`, last-synced time,
  and a stale/changed indicator.
- **Sync now**: progress (current song, per-playlist counts), cancellable,
  ending in an added/updated/removed/failed summary.

## Milestones

1. **M0 — Thin slice** ✅: Tauri scaffold, config, `ping`/`playlists`/`pull`
   CLI, one-playlist download into a folder. Unit tests pass, and the full
   flow was verified end-to-end against a real local stack (`make local-up`
   with the bundled-db profile): first sync, cheap skip, local-deletion
   restore, server-side add, and server-side remove-with-renames.
2. **M1 — Core sync engine hardening**: Range-resume for interrupted
   `.part` transfers, bounded per-song retries, Keychain-backed key
   storage, multi-playlist sync runs for the selected set.
3. **M2 — UI**: settings, playlist picker with last-synced + stale
   indicators, progress and summary, per-song error reporting.
4. **M3 — Packaging**: unsigned macOS dmg (Gatekeeper: right-click → Open,
   or `xattr -dr com.apple.quarantine` until signed), optional
   launch-at-login, README/docs updates.
5. **M4 — Release automation**: GitHub Actions artifact builds (reusing the
   existing CI workflow conventions), signing/notarization if a certificate
   is available.

## Open questions

- Apple Developer ID for signing/notarization, or ship unsigned for V1?
- M3U8 export alongside the audio files (nice for Music.app/VLC import) —
  in V1 or later?
- Playlist-folder `cover.jpg` (from the first track's album art) — V1 or later?
- Menu-bar-only app vs. regular dock app with a small window?
