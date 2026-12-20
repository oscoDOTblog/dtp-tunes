//! Minimal OpenSubsonic client covering exactly what the sync engine
//! needs: `ping`, `getPlaylists`, `getPlaylist`, and `download`.
//!
//! Auth uses the OpenSubsonic API-key extension (`apiKey=keyId.secret`),
//! which dtp-tunes documents as the recommended client auth mode in
//! `docs/SUBSONIC_COMPATIBILITY.md`. The username is still sent as `u`
//! for server-side logging; the API key does the authenticating.

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::Duration;
use tokio::io::AsyncWriteExt;

/// API version the client advertises.
pub const API_VERSION: &str = "1.16.1";
/// Client name reported to the server (shows up in server logs).
pub const CLIENT_NAME: &str = "dtp-tunes-sync";

#[derive(Debug, Clone)]
pub struct SubsonicClient {
    http: reqwest::Client,
    /// Server origin without a trailing slash.
    base_url: String,
    username: String,
    api_key: String,
}

impl SubsonicClient {
    pub fn new(server_url: &str, username: &str, api_key: &str) -> Result<Self> {
        let base_url = server_url.trim().trim_end_matches('/').to_string();
        if base_url.is_empty() {
            bail!("server URL is empty");
        }
        if api_key.trim().is_empty() {
            bail!("API key is empty");
        }
        Ok(Self {
            http: reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(15))
                .build()
                .context("building HTTP client")?,
            base_url,
            username: username.trim().to_string(),
            api_key: api_key.trim().to_string(),
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    fn get(&self, endpoint: &str, extra: &[(&str, String)]) -> reqwest::RequestBuilder {
        let mut params: Vec<(&str, String)> = vec![
            ("u", self.username.clone()),
            ("apiKey", self.api_key.clone()),
            ("v", API_VERSION.to_string()),
            ("c", CLIENT_NAME.to_string()),
            ("f", "json".to_string()),
        ];
        params.extend(extra.iter().cloned());
        self.http
            .get(format!("{}/rest/{}", self.base_url, endpoint))
            .query(&params)
    }

    /// Fetch an endpoint and return the payload inside the
    /// `subsonic-response` envelope.
    async fn json(&self, endpoint: &str, extra: &[(&str, String)]) -> Result<serde_json::Value> {
        let response = self
            .get(endpoint, extra)
            .send()
            .await
            .with_context(|| format!("requesting /rest/{endpoint}"))?;
        let http_status = response.status();
        let text = response.text().await.context("reading response body")?;
        envelope_payload(&text)
            .with_context(|| format!("response from /rest/{endpoint} (HTTP {http_status})"))
    }

    /// Validate the server URL and API key. Returns the server version.
    pub async fn ping(&self) -> Result<String> {
        let inner = self.json("ping", &[]).await?;
        Ok(inner
            .get("serverVersion")
            .and_then(|value| value.as_str())
            .unwrap_or("unknown")
            .to_string())
    }

    pub async fn playlists(&self) -> Result<Vec<PlaylistSummary>> {
        let value = self.json("getPlaylists", &[]).await?;
        let wrapper: PlaylistsWrapper =
            serde_json::from_value(value).context("parsing getPlaylists payload")?;
        Ok(wrapper.playlists.playlist)
    }

    pub async fn playlist(&self, id: &str) -> Result<PlaylistDetail> {
        let value = self.json("getPlaylist", &[("id", id.to_string())]).await?;
        #[derive(Deserialize)]
        struct PlaylistWrap {
            #[serde(default)]
            playlist: Option<PlaylistDetail>,
        }
        let wrap: PlaylistWrap =
            serde_json::from_value(value).context("parsing getPlaylist payload")?;
        wrap.playlist.context("getPlaylist payload has no playlist")
    }

    /// Stream a song's original file to `dest` (callers pass a `.part`
    /// path and rename on success). Returns the number of bytes written.
    pub async fn download_to_file(&self, song_id: &str, dest: &Path) -> Result<u64> {
        let mut response = self
            .get("download", &[("id", song_id.to_string())])
            .send()
            .await
            .context("requesting download")?;
        if !response.status().is_success() {
            bail!("download for song {song_id} failed with HTTP {}", response.status());
        }
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_ascii_lowercase();
        // A JSON/XML body on a media request is a Subsonic error envelope
        // (see docs/DOWNLOAD_DEBUGGING.md), not audio.
        if content_type.contains("json") || content_type.contains("xml") {
            let text = response.text().await.unwrap_or_default();
            match envelope_payload(&text) {
                Ok(_) => bail!("unexpected {content_type:?} response for song {song_id}"),
                Err(error) => return Err(error).context(format!("server rejected song {song_id}")),
            }
        }

        let mut written: u64 = 0;
        let mut file = tokio::fs::File::create(dest)
            .await
            .with_context(|| format!("creating {}", dest.display()))?;
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    file.write_all(&chunk)
                        .await
                        .with_context(|| format!("writing {}", dest.display()))?;
                    written += chunk.len() as u64;
                }
                Ok(None) => break,
                Err(error) => {
                    let _ = tokio::fs::remove_file(dest).await;
                    return Err(anyhow::Error::new(error))
                        .context(format!("streaming download for song {song_id}"));
                }
            }
        }
        file.flush().await.context("flushing downloaded file")?;
        Ok(written)
    }
}

// ---------------------------------------------------------------------------
// Envelope parsing
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvelopeBody {
    pub status: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub server_version: Option<String>,
    #[serde(default)]
    pub error: Option<EnvelopeError>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnvelopeError {
    pub code: i64,
    #[serde(default)]
    pub message: Option<String>,
}

/// Parse a `subsonic-response` JSON envelope and return its inner payload
/// map with `status` validated as ok.
pub fn envelope_payload(text: &str) -> Result<serde_json::Value> {
    let value: serde_json::Value = serde_json::from_str(text)
        .with_context(|| format!("invalid JSON envelope: {}", preview(text)))?;
    let inner = value
        .get("subsonic-response")
        .cloned()
        .context("missing subsonic-response object")?;
    let status = inner
        .get("status")
        .and_then(|status| status.as_str())
        .context("missing status in subsonic-response")?;
    if status != "ok" {
        let message = match inner.get("error") {
            Some(error) => format!(
                "code {} {}",
                error
                    .get("code")
                    .and_then(serde_json::Value::as_i64)
                    .unwrap_or(-1),
                error
                    .get("message")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("(no message)")
            ),
            None => "unknown error envelope".to_string(),
        };
        bail!("Subsonic error: {message}");
    }
    Ok(inner)
}

/// Typed convenience wrapper over [`envelope_payload`].
pub fn parse_envelope(text: &str) -> Result<EnvelopeBody> {
    serde_json::from_value(envelope_payload(text)?).context("parsing subsonic-response body")
}

fn preview(text: &str) -> String {
    let mut out: String = text.chars().take(200).collect();
    if text.chars().count() > 200 {
        out.push('…');
    }
    out
}

// ---------------------------------------------------------------------------
// Entities (shapes produced by api/app/services/subsonic_entities.py —
// optional keys are omitted, so every field defaults)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PlaylistSummary {
    pub id: String,
    pub name: String,
    pub song_count: u32,
    pub duration: u64,
    pub changed: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PlaylistDetail {
    pub id: String,
    pub name: String,
    pub song_count: u32,
    pub duration: u64,
    pub changed: Option<String>,
    #[serde(default)]
    pub entry: Vec<Song>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Song {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub size: u64,
    pub suffix: String,
    pub content_type: String,
    pub path: String,
}

#[derive(Debug, Default, Deserialize)]
struct PlaylistsWrapper {
    #[serde(default)]
    playlists: PlaylistsList,
}

#[derive(Debug, Default, Deserialize)]
struct PlaylistsList {
    #[serde(default)]
    playlist: Vec<PlaylistSummary>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ok_envelope() {
        let body = parse_envelope(
            r#"{"subsonic-response":{"status":"ok","version":"1.16.1","type":"dtp-tunes","serverVersion":"1.16.1","openSubsonic":true}}"#,
        )
        .expect("ok envelope parses");
        assert_eq!(body.status, "ok");
        assert_eq!(body.server_version.as_deref(), Some("1.16.1"));
    }

    #[test]
    fn parses_error_envelope() {
        let error = parse_envelope(
            r#"{"subsonic-response":{"status":"failed","version":"1.16.1","error":{"code":40,"message":"Wrong username or password"}}}"#,
        )
        .expect_err("error envelope fails");
        assert!(error.to_string().contains("code 40"));
        assert!(error.to_string().contains("Wrong username or password"));
    }

    #[test]
    fn rejects_non_json() {
        assert!(parse_envelope("<html>502</html>").is_err());
    }

    #[test]
    fn entity_defaults_fill_omitted_keys() {
        // dtp-tunes drops None-valued keys; size/artist/suffix can be absent.
        let detail: PlaylistDetail = serde_json::from_str(
            r#"{"id":"pl-1","name":"Mix","songCount":2,"changed":"2026-12-16T09:00:00Z",
                "entry":[{"id":"s1","title":"Alpha","path":"a.mp3"},
                         {"id":"s2","title":"Beta","artist":"Mock Two","size":250000,"suffix":"flac","path":"b.flac"}]}"#,
        )
        .expect("detail parses");
        assert_eq!(detail.entry.len(), 2);
        assert_eq!(detail.entry[0].size, 0);
        assert_eq!(detail.entry[1].suffix, "flac");
        assert_eq!(detail.entry[1].artist, "Mock Two");
    }

    #[test]
    fn playlists_payload_parses() {
        let payload = envelope_payload(
            r#"{"subsonic-response":{"status":"ok","playlists":{"playlist":[{"id":"p1","name":"A","songCount":3,"changed":"x"}]}}}"#,
        )
        .expect("ok envelope");
        let wrapper: PlaylistsWrapper =
            serde_json::from_value(payload).expect("playlists payload parses");
        assert_eq!(wrapper.playlists.playlist.len(), 1);
        assert_eq!(wrapper.playlists.playlist[0].name, "A");
        assert_eq!(wrapper.playlists.playlist[0].song_count, 3);
    }
}
