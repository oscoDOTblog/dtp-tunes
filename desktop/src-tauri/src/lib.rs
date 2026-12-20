//! Thin Tauri shell over the sync core (`dtp_tunes_core`). Config,
//! playlist listing, and per-playlist sync all delegate to the core; no
//! sync logic lives here.

use dtp_tunes_core::config::{default_config_path, default_manifest_path, Config};
use dtp_tunes_core::subsonic::SubsonicClient;
use dtp_tunes_core::sync::SyncSummary;
use dtp_tunes_core::PlaylistSummary;

fn command_error(error: anyhow::Error) -> String {
    format!("{error:#}")
}

fn read_config() -> Result<Config, String> {
    let path = default_config_path().map_err(command_error)?;
    if !path.exists() {
        return Ok(Config::default());
    }
    Config::load(&path).map_err(command_error)
}

fn client_for(config: &Config) -> Result<SubsonicClient, String> {
    SubsonicClient::new(&config.server_url, &config.username, &config.api_key).map_err(command_error)
}

#[tauri::command]
async fn load_config() -> Result<Config, String> {
    read_config()
}

#[tauri::command]
async fn save_config(config: Config) -> Result<(), String> {
    let path = default_config_path().map_err(command_error)?;
    config.save(&path).map_err(command_error)
}

#[tauri::command]
async fn ping() -> Result<String, String> {
    let config = read_config()?;
    let client = client_for(&config)?;
    let version = client.ping().await.map_err(command_error)?;
    Ok(format!("Connected to {} (server version {version})", client.base_url()))
}

#[tauri::command]
async fn list_playlists() -> Result<Vec<PlaylistSummary>, String> {
    let config = read_config()?;
    client_for(&config)?.playlists().await.map_err(command_error)
}

#[tauri::command]
async fn sync_playlist(selector: String) -> Result<SyncSummary, String> {
    let config = read_config()?;
    let client = client_for(&config)?;
    let manifest_path = default_manifest_path().map_err(command_error)?;
    dtp_tunes_core::sync::sync_playlist(&client, &config, &manifest_path, &selector)
        .await
        .map_err(command_error)
}

pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            load_config,
            save_config,
            ping,
            list_playlists,
            sync_playlist
        ])
        .run(tauri::generate_context!())
        .expect("error while running the DTP Tunes Sync app");
}
