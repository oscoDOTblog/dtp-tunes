//! Deterministic, filesystem-safe naming for mirrored playlist folders
//! and song files (see `docs/DESKTOP_SYNC.md`).

use crate::subsonic::Song;

/// Upper bound for a single path component, in bytes of UTF-8.
const COMPONENT_MAX_BYTES: usize = 96;
/// Upper bound for the assembled song filename.
const FILENAME_MAX_BYTES: usize = 200;

/// Make one path component safe: replace separators and control
/// characters, trim trailing dots (macOS silently drops them), truncate
/// at a char boundary, and never return an empty name.
pub fn sanitize_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '/' | '\\' | ':' => out.push('-'),
            c if c.is_control() => out.push(' '),
            _ => out.push(ch),
        }
    }
    let mut clean = out.trim().trim_end_matches('.').to_string();
    while clean.len() > COMPONENT_MAX_BYTES {
        clean.pop(); // String::pop removes whole chars, never a boundary split
    }
    let clean = clean.trim();
    if clean.is_empty() {
        return "_".to_string();
    }
    clean.to_string()
}

/// `<NN> - <Artist> - <Title>.<suffix>` where NN is the playlist
/// position (zero-padded to the playlist's count width), not the
/// embedded track tag — so reordering a playlist is a file rename.
pub fn song_filename(position: usize, total: usize, song: &Song) -> String {
    let width = total.to_string().len().max(2);
    let suffix = if song.suffix.trim().is_empty() {
        "mp3".to_string()
    } else {
        song.suffix.trim().to_lowercase()
    };
    let stem = if song.artist.trim().is_empty() {
        sanitize_component(&song.title)
    } else {
        format!(
            "{} - {}",
            sanitize_component(&song.artist),
            sanitize_component(&song.title)
        )
    };
    let prefix = format!("{position:0width$} - ", width = width);
    // Budget the stem so the whole name stays under FILENAME_MAX_BYTES.
    let mut stem = stem;
    while prefix.len() + stem.len() + 1 + suffix.len() > FILENAME_MAX_BYTES && stem.len() > 1 {
        stem.pop();
    }
    format!("{prefix}{stem}.{suffix}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn song(artist: &str, title: &str, suffix: &str) -> Song {
        Song {
            id: "s".into(),
            title: title.into(),
            artist: artist.into(),
            suffix: suffix.into(),
            ..Default::default()
        }
    }

    #[test]
    fn numbering_pads_to_playlist_width() {
        let s = song("A", "T", "mp3");
        assert_eq!(song_filename(1, 3, &s), "01 - A - T.mp3");
        assert_eq!(song_filename(12, 3, &s), "12 - A - T.mp3");
        assert_eq!(song_filename(100, 100, &s), "100 - A - T.mp3");
        assert_eq!(song_filename(7, 100, &s), "007 - A - T.mp3");
    }

    #[test]
    fn replaces_separators() {
        assert_eq!(sanitize_component("AC/DC: Back In Black"), "AC-DC- Back In Black");
        assert_eq!(sanitize_component("a\\b/c"), "a-b-c");
    }

    #[test]
    fn trims_dots_and_spaces() {
        assert_eq!(sanitize_component("  Name.  "), "Name");
        assert_eq!(sanitize_component("   "), "_");
    }

    #[test]
    fn truncates_on_char_boundaries() {
        let long = "é".repeat(200);
        let out = sanitize_component(&long);
        assert!(out.len() <= COMPONENT_MAX_BYTES);
        assert_eq!(out.chars().count(), COMPONENT_MAX_BYTES / 2); // é is 2 bytes
    }

    #[test]
    fn filename_stays_under_budget() {
        let s = song("A Very Long Artist Name That Keeps Going", &"Título Muito Longo ".repeat(20), "flac");
        let name = song_filename(3, 99, &s);
        assert!(name.len() <= FILENAME_MAX_BYTES);
        assert!(name.starts_with("03 - "));
        assert!(name.ends_with(".flac"));
    }

    #[test]
    fn handles_missing_artist_and_suffix() {
        let s = song("", "Just A Title", "");
        assert_eq!(song_filename(2, 9, &s), "02 - Just A Title.mp3");
    }
}
