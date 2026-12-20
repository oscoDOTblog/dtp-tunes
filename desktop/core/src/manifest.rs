//! Local sync state: what was downloaded, for which playlist revision,
//! under which filenames. Stored in the app config directory, never
//! inside the synced folder — so the folder stays clean for other
//! players (see `docs/DESKTOP_SYNC.md`).

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Manifest {
    #[serde(default)]
    pub playlists: HashMap<String, PlaylistManifest>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PlaylistManifest {
    pub name: String,
    pub changed: Option<String>,
    #[serde(default)]
    pub songs: HashMap<String, SongRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SongRecord {
    pub filename: String,
    pub size: u64,
    /// Unix epoch seconds of the last (re)download.
    pub downloaded_at: u64,
}

impl Manifest {
    /// Load the manifest; a missing file is an empty manifest (first run).
    pub fn load(path: &Path) -> Result<Manifest> {
        match std::fs::read_to_string(path) {
            Ok(text) => {
                serde_json::from_str(&text).with_context(|| format!("parsing manifest {}", path.display()))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Manifest::default()),
            Err(error) => Err(anyhow::Error::new(error)
                .context(format!("reading manifest {}", path.display()))),
        }
    }

    pub fn save(&self, path: &Path) -> Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("creating {}", parent.display()))?;
        }
        std::fs::write(path, serde_json::to_vec_pretty(self)?)
            .with_context(|| format!("writing manifest {}", path.display()))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_manifest_is_empty() {
        let path = std::env::temp_dir().join("dtp-core-manifest-does-not-exist.json");
        let manifest = Manifest::load(&path).expect("missing file is fine");
        assert!(manifest.playlists.is_empty());
    }

    #[test]
    fn round_trip() {
        let path = std::env::temp_dir().join(format!("dtp-core-manifest-{}", std::process::id()));
        let mut manifest = Manifest::default();
        manifest.playlists.insert(
            "pl-1".into(),
            PlaylistManifest {
                name: "Mix".into(),
                changed: Some("2026-12-16T09:00:00Z".into()),
                songs: HashMap::from([(
                    "s1".into(),
                    SongRecord { filename: "01 - A - T.mp3".into(), size: 10, downloaded_at: 5 },
                )]),
            },
        );
        manifest.save(&path).expect("save");
        let loaded = Manifest::load(&path).expect("load");
        assert_eq!(loaded.playlists["pl-1"].songs["s1"].size, 10);
        let _ = std::fs::remove_file(&path);
    }
}
