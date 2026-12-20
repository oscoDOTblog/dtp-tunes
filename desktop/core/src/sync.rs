//! One-way server → local playlist mirror (see `docs/DESKTOP_SYNC.md`).
//!
//! Per sync run for one playlist:
//! 1. resolve the playlist by id or exact name,
//! 2. diff desired songs against the local manifest (pure `plan_sync`),
//! 3. execute: mirror removals, renames (playlist reorders), downloads
//!    (atomic `.part` → rename), and restore missing/modified files,
//! 4. persist the manifest and return a summary.

use crate::config::Config;
use crate::manifest::{Manifest, PlaylistManifest, SongRecord};
use crate::naming;
use crate::subsonic::{PlaylistDetail, Song, SubsonicClient};
use anyhow::{Context, Result};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Debug, Default, Clone, serde::Serialize)]
pub struct SyncSummary {
    pub playlist_name: String,
    pub folder: PathBuf,
    pub added: Vec<String>,
    pub restored: Vec<String>,
    pub renamed: Vec<String>,
    pub removed: Vec<String>,
    pub unchanged: usize,
    pub failed: Vec<String>,
}

impl std::fmt::Display for SyncSummary {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        writeln!(f, "playlist {:?} → {}", self.playlist_name, self.folder.display())?;
        write!(
            f,
            "added {}, renamed {}, removed {}, restored {}, unchanged {}, failed {}",
            self.added.len(),
            self.renamed.len(),
            self.removed.len(),
            self.restored.len(),
            self.unchanged,
            self.failed.len()
        )?;
        for message in &self.failed {
            write!(f, "\n  FAILED {message}")?;
        }
        Ok(())
    }
}

#[derive(Debug, Default)]
pub struct Plan {
    pub downloads: Vec<DownloadItem>,
    pub renames: Vec<RenameItem>,
    pub removes: Vec<RemoveItem>,
    pub unchanged: Vec<UnchangedItem>,
}

#[derive(Debug)]
pub struct DownloadItem {
    pub song_id: String,
    pub filename: String,
    pub expected_size: u64,
}

#[derive(Debug)]
pub struct UnchangedItem {
    pub song_id: String,
    pub filename: String,
    pub expected_size: u64,
}

#[derive(Debug)]
pub struct RenameItem {
    pub song_id: String,
    pub from: String,
    pub to: String,
}

#[derive(Debug)]
pub struct RemoveItem {
    pub song_id: String,
    pub filename: String,
}

/// Pure diff between the server's desired song list and the local
/// manifest state. No filesystem or network access — fully unit-testable.
pub fn plan_sync(detail: &PlaylistDetail, existing: Option<&PlaylistManifest>) -> Plan {
    let total = detail.entry.len();
    let mut plan = Plan::default();
    let mut desired_ids: HashSet<String> = HashSet::new();

    for (index, song) in detail.entry.iter().enumerate() {
        let filename = naming::song_filename(index + 1, total, song);
        desired_ids.insert(song.id.clone());
        match existing.and_then(|playlist| playlist.songs.get(&song.id)) {
            Some(record) if record.size == song.size && record.filename == filename => {
                plan.unchanged.push(UnchangedItem {
                    song_id: song.id.clone(),
                    filename,
                    expected_size: song.size,
                });
            }
            Some(record) if record.size == song.size => {
                // Same bytes, new position — a rename, not a re-download.
                plan.renames.push(RenameItem {
                    song_id: song.id.clone(),
                    from: record.filename.clone(),
                    to: filename,
                });
            }
            _ => plan.downloads.push(DownloadItem {
                song_id: song.id.clone(),
                filename,
                expected_size: song.size,
            }),
        }
    }

    if let Some(playlist) = existing {
        for (song_id, record) in &playlist.songs {
            if !desired_ids.contains(song_id) {
                plan.removes.push(RemoveItem {
                    song_id: song_id.clone(),
                    filename: record.filename.clone(),
                });
            }
        }
    }

    plan
}

/// Sync one playlist (matched by id or exact name) into
/// `syncRoot/<sanitized playlist name>/`.
pub async fn sync_playlist(
    client: &SubsonicClient,
    config: &Config,
    manifest_path: &Path,
    selector: &str,
) -> Result<SyncSummary> {
    let summaries = client.playlists().await.context("listing playlists")?;
    let target = summaries
        .iter()
        .find(|playlist| playlist.id == selector)
        .or_else(|| summaries.iter().find(|playlist| playlist.name == selector))
        .cloned()
        .with_context(|| format!("playlist {selector:?} not found on the server"))?;
    let detail = client.playlist(&target.id).await?;

    let folder = config
        .expanded_sync_root()
        .join(naming::sanitize_component(&detail.name));
    tokio::fs::create_dir_all(&folder)
        .await
        .with_context(|| format!("creating {}", folder.display()))?;

    let mut manifest = Manifest::load(manifest_path)?;
    let existing = manifest.playlists.get(&detail.id).cloned();

    // Cheap skip: server revision unchanged and every mapped file present.
    if let Some(existing) = &existing {
        if existing.changed.as_deref() == detail.changed.as_deref()
            && !existing.songs.is_empty()
            && all_files_present(&folder, existing).await
        {
            return Ok(SyncSummary {
                playlist_name: detail.name.clone(),
                folder,
                unchanged: existing.songs.len(),
                ..Default::default()
            });
        }
    }

    let plan = plan_sync(&detail, existing.as_ref());
    let mut summary = SyncSummary {
        playlist_name: detail.name.clone(),
        folder: folder.clone(),
        ..Default::default()
    };
    let mut songs: HashMap<String, SongRecord> =
        existing.map(|playlist| playlist.songs).unwrap_or_default();

    // 1. Mirror deletions first so a changed song never leaves two copies.
    for item in &plan.removes {
        match tokio::fs::remove_file(folder.join(&item.filename)).await {
            Ok(()) => summary.removed.push(item.filename.clone()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => summary.failed.push(format!("remove {}: {error}", item.filename)),
        }
        songs.remove(&item.song_id);
    }

    // 2. Playlist reorders become file renames (same bytes, new position).
    for item in &plan.renames {
        match tokio::fs::rename(folder.join(&item.from), folder.join(&item.to)).await {
            Ok(()) => {
                summary.renamed.push(format!("{} → {}", item.from, item.to));
                if let Some(record) = songs.get_mut(&item.song_id) {
                    record.filename = item.to.clone();
                }
            }
            // Source file vanished locally — fall back to a download.
            Err(_) => {
                let Some(song) = detail.entry.iter().find(|song| song.id == item.song_id) else {
                    summary.failed.push(format!(
                        "rename {}: song vanished from the server list",
                        item.from
                    ));
                    continue;
                };
                match download_one(client, &folder, song, &item.to).await {
                    Ok(bytes) => {
                        summary.added.push(item.to.clone());
                        songs.insert(
                            item.song_id.clone(),
                            SongRecord {
                                filename: item.to.clone(),
                                size: bytes,
                                downloaded_at: now_secs(),
                            },
                        );
                    }
                    Err(error) => summary.failed.push(format!("{}: {error:#}", item.to)),
                }
            }
        }
    }

    // 3. Downloads: new songs and size changes. If the destination already
    //    has correct bytes (e.g. the manifest was lost), just record it.
    for item in &plan.downloads {
        let Some(song) = detail.entry.iter().find(|song| song.id == item.song_id) else {
            summary.failed.push(format!("{}: song missing from the server list", item.filename));
            continue;
        };
        if song.size > 0 && file_size(&folder.join(&item.filename)).await == Some(song.size) {
            summary.restored.push(item.filename.clone());
            record_song(&mut songs, &item.song_id, &item.filename, song.size);
            continue;
        }
        match download_one(client, &folder, song, &item.filename).await {
            Ok(bytes) => {
                if song.size > 0 && bytes != song.size {
                    let _ = tokio::fs::remove_file(folder.join(&item.filename)).await;
                    summary.failed.push(format!(
                        "{}: size mismatch (got {bytes}, expected {})",
                        item.filename, song.size
                    ));
                } else {
                    summary.added.push(item.filename.clone());
                    record_song(&mut songs, &item.song_id, &item.filename, bytes);
                }
            }
            Err(error) => summary.failed.push(format!("{}: {error:#}", item.filename)),
        }
    }

    // 4. Unchanged entries still get their file verified.
    for item in &plan.unchanged {
        let path = folder.join(&item.filename);
        let present = match file_size(&path).await {
            Some(actual) if item.expected_size == 0 => actual > 0 || Path::new(&path).exists(),
            Some(actual) => actual == item.expected_size,
            None => false,
        };
        if present {
            summary.unchanged += 1;
            continue;
        }
        // Missing or modified locally — restore from the server.
        let Some(song) = detail.entry.iter().find(|song| song.id == item.song_id) else {
            continue;
        };
        match download_one(client, &folder, song, &item.filename).await {
            Ok(bytes) => {
                summary.restored.push(item.filename.clone());
                record_song(&mut songs, &item.song_id, &item.filename, bytes);
            }
            Err(error) => summary.failed.push(format!("{}: {error:#}", item.filename)),
        }
    }

    // 5. Drop stale records and persist the revision.
    let desired_ids: HashSet<String> = detail.entry.iter().map(|song| song.id.clone()).collect();
    songs.retain(|song_id, _| desired_ids.contains(song_id));
    manifest.playlists.insert(
        detail.id.clone(),
        PlaylistManifest {
            name: detail.name.clone(),
            changed: detail.changed.clone(),
            songs,
        },
    );
    manifest.save(manifest_path)?;

    Ok(summary)
}

async fn download_one(
    client: &SubsonicClient,
    folder: &Path,
    song: &Song,
    filename: &str,
) -> Result<u64> {
    let dest = folder.join(filename);
    let part = folder.join(format!("{filename}.part"));
    let result = client.download_to_file(&song.id, &part).await;
    match result {
        Ok(bytes) => {
            // POSIX rename replaces an existing destination, so updates are
            // atomic: readers never see a half-written song.
            tokio::fs::rename(&part, &dest)
                .await
                .with_context(|| format!("moving {} into place", dest.display()))?;
            Ok(bytes)
        }
        Err(error) => {
            let _ = tokio::fs::remove_file(&part).await;
            Err(error)
        }
    }
}

fn record_song(songs: &mut HashMap<String, SongRecord>, song_id: &str, filename: &str, size: u64) {
    songs.insert(
        song_id.to_string(),
        SongRecord {
            filename: filename.to_string(),
            size,
            downloaded_at: now_secs(),
        },
    );
}

async fn file_size(path: &Path) -> Option<u64> {
    tokio::fs::metadata(path).await.ok().map(|meta| meta.len())
}

async fn all_files_present(folder: &Path, playlist: &PlaylistManifest) -> bool {
    for record in playlist.songs.values() {
        match tokio::fs::metadata(folder.join(&record.filename)).await {
            Ok(meta) if meta.is_file() => {}
            _ => return false,
        }
    }
    true
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::subsonic::Song;

    fn song(id: &str, artist: &str, title: &str, size: u64) -> Song {
        Song {
            id: id.into(),
            title: title.into(),
            artist: artist.into(),
            size,
            suffix: "mp3".into(),
            ..Default::default()
        }
    }

    fn detail(entries: Vec<Song>) -> PlaylistDetail {
        PlaylistDetail {
            id: "pl".into(),
            name: "Mix".into(),
            song_count: entries.len() as u32,
            changed: Some("t2".into()),
            entry: entries,
            ..Default::default()
        }
    }

    fn record(filename: &str, size: u64) -> SongRecord {
        SongRecord { filename: filename.into(), size, downloaded_at: 0 }
    }

    fn manifest(songs: Vec<(&str, SongRecord)>) -> PlaylistManifest {
        PlaylistManifest {
            name: "Mix".into(),
            changed: Some("t1".into()),
            songs: songs.into_iter().map(|(id, r)| (id.to_string(), r)).collect(),
        }
    }

    #[test]
    fn first_sync_downloads_everything() {
        let detail = detail(vec![song("s1", "A", "One", 10), song("s2", "B", "Two", 20)]);
        let plan = plan_sync(&detail, None);
        assert_eq!(plan.downloads.len(), 2);
        assert_eq!(plan.downloads[0].filename, "01 - A - One.mp3");
        assert_eq!(plan.downloads[1].filename, "02 - B - Two.mp3");
        assert!(plan.removes.is_empty() && plan.renames.is_empty() && plan.unchanged.is_empty());
    }

    #[test]
    fn identical_state_is_all_unchanged() {
        let detail = detail(vec![song("s1", "A", "One", 10)]);
        let existing = manifest(vec![("s1", record("01 - A - One.mp3", 10))]);
        let plan = plan_sync(&detail, Some(&existing));
        assert!(plan.downloads.is_empty() && plan.renames.is_empty() && plan.removes.is_empty());
        assert_eq!(plan.unchanged.len(), 1);
    }

    #[test]
    fn reorder_is_rename_not_download() {
        let existing = manifest(vec![
            ("s1", record("01 - A - One.mp3", 10)),
            ("s2", record("02 - B - Two.mp3", 20)),
        ]);
        let detail = detail(vec![song("s2", "B", "Two", 20), song("s1", "A", "One", 10)]);
        let plan = plan_sync(&detail, Some(&existing));
        assert!(plan.downloads.is_empty());
        assert_eq!(plan.renames.len(), 2);
        assert!(plan
            .renames
            .iter()
            .any(|r| r.from == "01 - A - One.mp3" && r.to == "02 - A - One.mp3"));
        assert!(plan
            .renames
            .iter()
            .any(|r| r.from == "02 - B - Two.mp3" && r.to == "01 - B - Two.mp3"));
    }

    #[test]
    fn size_change_redownloads_and_removal_mirrors() {
        let detail = detail(vec![song("s1", "A", "One", 99), song("s3", "C", "Three", 30)]);
        let existing = manifest(vec![
            ("s1", record("01 - A - One.mp3", 10)),
            ("s2", record("02 - B - Two.mp3", 20)),
        ]);
        let plan = plan_sync(&detail, Some(&existing));
        assert_eq!(plan.downloads.len(), 2); // s1 size change + new s3
        assert_eq!(plan.removes.len(), 1); // s2 left the playlist
        assert_eq!(plan.removes[0].filename, "02 - B - Two.mp3");
        assert!(plan.renames.is_empty());
    }
}
