# dtp-tunes desktop companion

Offline playlist sync for dtp-tunes (see
[`docs/DESKTOP_SYNC.md`](../docs/DESKTOP_SYNC.md) for the design). A Tauri v2
app: a Rust sync core (`core/`), a thin Tauri shell (`src-tauri/`), and a
plain HTML/JS UI (`ui/`).

Current status: **M0 — thin slice** (config, ping, list playlists, download a
playlist into a folder, verified end-to-end).

## Layout

```text
desktop/
  core/         dtp-tunes-core crate: config, Subsonic client, sync engine
                + the `dtp-sync` CLI binary (src/bin/dtp-sync.rs)
  src-tauri/    Tauri shell exposing core operations as app commands
  ui/           static HTML/JS UI (uses withGlobalTauri, no bundler)
```

## Prerequisites

- Rust (`rustup`) — `cargo` must be on PATH
- Node/npm for the Tauri CLI (`@tauri-apps/cli`)

## The `dtp-sync` CLI (fastest way to try the sync engine)

```bash
cargo run -p dtp-tunes-core --bin dtp-sync -- --help
```

1. Create a config (defaults to the platform config dir, e.g.
   `~/Library/Application Support/dtp-tunes-sync/config.json` on macOS):

   ```json
   {
     "serverUrl": "https://music.example.com",
     "username": "you",
     "apiKey": "<keyId>.<secret>",
     "syncRoot": "~/Music/dtp-tunes",
     "playlists": []
   }
   ```

   `apiKey` comes from **Settings → Subsonic API keys** on the dtp-tunes
   server (OpenSubsonic API-key auth, the recommended client mode).

2. Verify and sync:

   ```bash
   cargo run -p dtp-tunes-core --bin dtp-sync -- ping
   cargo run -p dtp-tunes-core --bin dtp-sync -- playlists
   cargo run -p dtp-tunes-core --bin dtp-sync -- pull "Road Trip 2026"
   ```

   Each run is incremental: unchanged songs are skipped, playlist reorders
   become file renames, removals are mirrored, and files land atomically
   (`.part` → rename). State lives in `manifest.json` next to the config.

   Pass `--config <path>` (or `DTP_SYNC_CONFIG`) to use a different config;
   the manifest is then kept next to that file.

## Desktop app

```bash
npm install
npm run dev      # tauri dev — first compile is slow
npm run build    # bundles app + dmg (unsigned)
```

## Tests

```bash
cargo test -p dtp-tunes-core
```

Unit tests cover envelope parsing, filename sanitization/numbering, and the
pure sync diff (`plan_sync`).
