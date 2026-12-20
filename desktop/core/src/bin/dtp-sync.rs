//! dtp-sync — command-line front-end for the sync core. Useful for M0
//! verification and scripting without the desktop UI.
//!
//! Usage:
//!   dtp-sync [--config <path>] ping
//!   dtp-sync [--config <path>] playlists
//!   dtp-sync [--config <path>] pull <playlist-name-or-id>
//!
//! Config defaults to the platform config dir's
//! `dtp-tunes-sync/config.json`, overridable with `--config` or the
//! `DTP_SYNC_CONFIG` environment variable. The manifest lives next to
//! the config file (`manifest.json`).

use anyhow::{bail, Context, Result};
use dtp_tunes_core::config::{default_config_path, Config};
use dtp_tunes_core::subsonic::SubsonicClient;
use dtp_tunes_core::sync;
use std::path::PathBuf;

const SAMPLE_CONFIG: &str = r#"{
  "serverUrl": "https://music.example.com",
  "username": "you",
  "apiKey": "<keyId>.<secret> — create one in Settings → Subsonic API keys",
  "syncRoot": "~/Music/dtp-tunes",
  "playlists": []
}"#;

#[tokio::main]
async fn main() -> std::process::ExitCode {
    match run().await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error:#}");
            std::process::ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let mut config_flag: Option<PathBuf> = None;
    let mut positional: Vec<String> = Vec::new();

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--config" => {
                config_flag =
                    Some(PathBuf::from(args.next().context("--config requires a path")?));
            }
            "--help" | "-h" | "help" => {
                print_usage();
                return Ok(());
            }
            _ => positional.push(arg),
        }
    }

    let command = positional.first().map(String::as_str).unwrap_or("help");
    match command {
        "ping" => {
            let (config, path) = load_config(config_flag)?;
            let version = client(&config)?.ping().await?;
            println!("pong: server version {version} at {}", config.server_url.trim().trim_end_matches('/'));
            println!("config: {}", path.display());
        }
        "playlists" => {
            let (config, _) = load_config(config_flag)?;
            let playlists = client(&config)?.playlists().await?;
            if playlists.is_empty() {
                println!("No playlists on the server yet.");
            }
            for playlist in playlists {
                println!(
                    "{}\t{}\t{} songs\tchanged {}",
                    playlist.id,
                    playlist.name,
                    playlist.song_count,
                    playlist.changed.as_deref().unwrap_or("?")
                );
            }
        }
        "pull" => {
            let Some(selector) = positional.get(1) else {
                bail!("pull requires a playlist name or id\nusage: dtp-sync pull <playlist-name-or-id>");
            };
            let (config, path) = load_config(config_flag)?;
            let manifest_path = path
                .parent()
                .map(|parent| parent.join("manifest.json"))
                .context("config path has no parent directory")?;
            let summary = sync::sync_playlist(&client(&config)?, &config, &manifest_path, selector).await?;
            println!("{summary}");
            println!("manifest: {}", manifest_path.display());
        }
        other => bail!("unknown command {other:?}; try --help"),
    }
    Ok(())
}

fn client(config: &Config) -> Result<SubsonicClient> {
    SubsonicClient::new(&config.server_url, &config.username, &config.api_key)
}

fn load_config(flag: Option<PathBuf>) -> Result<(Config, PathBuf)> {
    let path = match flag {
        Some(path) => path,
        None => match std::env::var("DTP_SYNC_CONFIG") {
            Ok(value) if !value.is_empty() => PathBuf::from(value),
            _ => default_config_path()?,
        },
    };
    if !path.exists() {
        bail!(
            "no config file at {}\ncreate it with something like:\n{SAMPLE_CONFIG}",
            path.display()
        );
    }
    Ok((Config::load(&path)?, path))
}

fn print_usage() {
    println!(
        "usage: dtp-sync [--config <path>] <command>\n\ncommands:\n  ping               validate the server URL + API key\n  playlists          list playlists (id, name, song count, changed)\n  pull <playlist>    mirror one playlist into the sync root\n\nenvironment:\n  DTP_SYNC_CONFIG    config path override"
    );
}
