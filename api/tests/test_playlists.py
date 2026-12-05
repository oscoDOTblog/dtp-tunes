"""Tests for playlist ordering helpers."""

from datetime import datetime, timezone

from app.routes.api_playlists import _playlist_out
from app.repositories.playlists import is_reorder_of


def _playlist_doc(song_ids: list[str]) -> dict:
    now = datetime.now(timezone.utc)
    return {
        "_id": "p1",
        "ownerId": "u1",
        "name": "Mix",
        "public": False,
        "songIds": song_ids,
        "createdAt": now,
        "updatedAt": now,
    }


def test_song_index_reports_position_of_checked_song():
    out = _playlist_out(_playlist_doc(["a", "b", "c"]), check_song_id="b")
    assert out.containsSong is True
    assert out.songIndex == 1


def test_song_index_is_none_when_song_missing_or_not_checked():
    missing = _playlist_out(_playlist_doc(["a", "b"]), check_song_id="z")
    assert missing.containsSong is False
    assert missing.songIndex is None

    unchecked = _playlist_out(_playlist_doc(["a", "b"]))
    assert unchecked.containsSong is None
    assert unchecked.songIndex is None


def test_accepts_only_an_exact_reordering():
    current = ["a", "b", "c"]
    assert is_reorder_of(current, ["c", "a", "b"])
    assert not is_reorder_of(current, ["a", "b"])
    assert not is_reorder_of(current, ["a", "b", "other"])


def test_reordering_preserves_duplicate_entries():
    current = ["a", "a", "b"]
    assert is_reorder_of(current, ["a", "b", "a"])
    assert not is_reorder_of(current, ["a", "b", "b"])
