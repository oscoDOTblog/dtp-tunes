//! App configuration: a single JSON file holding the server URL, the
//! OpenSubsonic API key (see `docs/SUBSONIC_COMPATIBILITY.md` — the
//! recommended client auth mode), the sync root folder, and the
//! playlist selection. The sync manifest lives in the same directory,
//! never inside the synced folder.

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    /// Server origin, e.g. `https://music.example.com`.
    pub server_url: String,
    /// dtp-tunes username (sent as `u`; the API key does the authenticating).
    pub username: String,
    /// API key from Settings → Subsonic API keys, as `keyId.secret`.
    pub api_key: String,
    /// Root folder for mirrored playlists (`~` is expanded).
    pub sync_root: PathBuf,
    /// Playlist ids (or names) selected for syncing in the desktop UI.
    #[serde(default)]
    pub playlists: Vec<String>,
}

impl Config {
    pub fn load(path: &Path) -> Result<Config> {
        let text = std::fs::read_to_string(path)
            .with_context(|| format!("reading config {}", path.display()))?;
        let config: Config =
            serde_json::from_str(&text).with_context(|| format!("parsing config {}", path.display()))?;
        config.validate()?;
        Ok(config)
    }

    pub fn save(&self, path: &Path) -> Result<()> {
        self.validate()?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("creating {}", parent.display()))?;
        }
        std::fs::write(path, serde_json::to_vec_pretty(self)?)
            .with_context(|| format!("writing config {}", path.display()))?;
        Ok(())
    }

    pub fn validate(&self) -> Result<()> {
        if self.server_url.trim().is_empty() {
            bail!("config: serverUrl is required");
        }
        if self.api_key.trim().is_empty() {
            bail!("config: apiKey is required (create one in Settings → Subsonic API keys on the server)");
        }
        if self.sync_root.as_os_str().is_empty() {
            bail!("config: syncRoot is required");
        }
        Ok(())
    }

    /// The sync root with `~` expanded to the home directory.
    pub fn expanded_sync_root(&self) -> PathBuf {
        expand_tilde(&self.sync_root)
    }
}

pub fn default_config_path() -> Result<PathBuf> {
    app_dir().map(|dir| dir.join("config.json"))
}

pub fn default_manifest_path() -> Result<PathBuf> {
    app_dir().map(|dir| dir.join("manifest.json"))
}

fn app_dir() -> Result<PathBuf> {
    dirs::config_dir()
        .map(|base| base.join("dtp-tunes-sync"))
        .context("cannot determine the user config directory")
}

/// Expand a leading `~` or `~/` to the home directory.
pub fn expand_tilde(path: &Path) -> PathBuf {
    let Some(text) = path.to_str() else {
        return path.to_path_buf();
    };
    if text == "~" {
        if let Some(home) = dirs::home_dir() {
            return home;
        }
    }
    if let Some(rest) = text.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    path.to_path_buf()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip() {
        let path = std::env::temp_dir().join(format!("dtp-core-config-{}", std::process::id()));
        let config = Config {
            server_url: "https://music.example.com".into(),
            username: "argo".into(),
            api_key: "abc.123".into(),
            sync_root: "~/Music/dtp-tunes".into(),
            playlists: vec!["pl-1".into()],
        };
        config.save(&path).expect("save");
        let loaded = Config::load(&path).expect("load");
        assert_eq!(loaded.server_url, config.server_url);
        assert_eq!(loaded.sync_root, config.sync_root);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn missing_fields_fall_back_to_defaults() {
        let config: Config = serde_json::from_str(r#"{"serverUrl":"https://x","apiKey":"a.b","syncRoot":"/tmp"}"#)
            .expect("partial config parses");
        assert!(config.playlists.is_empty());
        assert_eq!(config.username, "");
    }

    #[test]
    fn tilde_expansion() {
        assert_eq!(expand_tilde(Path::new("~/Music")), dirs::home_dir().unwrap().join("Music"));
        assert_eq!(expand_tilde(Path::new("/tmp")), PathBuf::from("/tmp"));
    }
}
