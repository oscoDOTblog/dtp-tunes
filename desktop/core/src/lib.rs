//! dtp-tunes sync core: config, OpenSubsonic client, and the
//! playlist → folder sync engine (see `docs/DESKTOP_SYNC.md`).
//!
//! Deliberately free of Tauri types so the sync engine is unit-testable
//! and reusable — the `dtp-sync` CLI binary and the desktop app's Tauri
//! commands both sit on top of this crate.

pub mod config;
pub mod manifest;
pub mod naming;
pub mod subsonic;
pub mod sync;

pub use config::Config;
pub use subsonic::{PlaylistDetail, PlaylistSummary, Song};
pub use sync::{sync_playlist, SyncSummary};
