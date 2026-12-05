from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from app.repositories import catalog
from app.worker import scanner


def _patch_scan_infra(monkeypatch):
    update_progress = AsyncMock()
    renew_lease = AsyncMock()
    complete_job = AsyncMock()
    monkeypatch.setattr(scanner.scan_jobs_repo, "update_progress", update_progress)
    monkeypatch.setattr(scanner.scan_jobs_repo, "renew_lease", renew_lease)
    monkeypatch.setattr(scanner.scan_jobs_repo, "complete_job", complete_job)
    return update_progress, renew_lease, complete_job


@pytest.mark.asyncio
async def test_empty_mount_preserves_catalog(tmp_path, monkeypatch):
    monkeypatch.setattr(scanner, "get_settings", lambda: SimpleNamespace(music_path=str(tmp_path)))
    monkeypatch.setattr(catalog, "song_scan_index", AsyncMock(return_value={"song.flac": {"_id": "s"}}))
    remove_songs = AsyncMock()
    monkeypatch.setattr(catalog, "delete_songs_by_paths", remove_songs)
    _, _, complete_job = _patch_scan_infra(monkeypatch)
    db = Mock()

    await scanner.run_scan_job(db, "scan", owner="worker")

    remove_songs.assert_not_awaited()
    assert complete_job.await_args.kwargs["status"] == "failed"
    assert "mount" in complete_job.await_args.kwargs["last_error"]


@pytest.mark.asyncio
async def test_unchanged_file_skips_tag_extraction_and_catalog_writes(tmp_path, monkeypatch):
    music = tmp_path / "song.mp3"
    music.write_bytes(b"x")
    stat = music.stat()
    monkeypatch.setattr(scanner, "get_settings", lambda: SimpleNamespace(music_path=str(tmp_path)))
    monkeypatch.setattr(catalog, "song_scan_index", AsyncMock(return_value={
        "song.mp3": {"_id": "s1", "fileMtime": int(stat.st_mtime), "fileSize": stat.st_size, "albumId": None},
    }))
    extract = Mock()
    monkeypatch.setattr(scanner, "extract_tags", extract)
    upsert_song = AsyncMock()
    monkeypatch.setattr(catalog, "upsert_song_by_path", upsert_song)
    monkeypatch.setattr(catalog, "delete_songs_by_paths", AsyncMock(return_value=[]))
    update_progress, _, complete_job = _patch_scan_infra(monkeypatch)
    db = Mock()
    db.scanJobs.find_one = AsyncMock(return_value=None)

    await scanner.run_scan_job(db, "scan", owner="worker")

    extract.assert_not_called()
    upsert_song.assert_not_awaited()
    update_progress.assert_any_await(db, "scan", scannedCount=1)
    complete_job.assert_awaited_once()
    assert complete_job.await_args.kwargs["status"] == "completed"


@pytest.mark.asyncio
async def test_changed_file_is_reextracted_and_counted_as_updated(tmp_path, monkeypatch):
    music = tmp_path / "song.mp3"
    music.write_bytes(b"x")
    stat = music.stat()
    monkeypatch.setattr(scanner, "get_settings", lambda: SimpleNamespace(music_path=str(tmp_path)))
    monkeypatch.setattr(catalog, "song_scan_index", AsyncMock(return_value={
        "song.mp3": {"_id": "s1", "fileMtime": int(stat.st_mtime) - 999, "fileSize": stat.st_size, "albumId": None},
    }))
    tags = SimpleNamespace(
        title="Title", artist="Artist", album_artist=None, album=None, genre=None,
        track=None, disc_number=None, year=None, duration=1, bitrate=320,
        suffix="mp3", content_type="audio/mpeg", size=stat.st_size, embedded_artwork=None,
    )
    monkeypatch.setattr(scanner, "extract_tags", Mock(return_value=tags))
    upsert_song = AsyncMock(return_value=({"_id": "s1"}, False))
    monkeypatch.setattr(catalog, "upsert_song_by_path", upsert_song)
    monkeypatch.setattr(catalog, "delete_songs_by_paths", AsyncMock(return_value=[]))
    monkeypatch.setattr(catalog, "delete_orphan_albums", AsyncMock())
    monkeypatch.setattr(catalog, "delete_orphan_artists", AsyncMock())
    monkeypatch.setattr(catalog, "recount_genres", AsyncMock())
    update_progress, _, complete_job = _patch_scan_infra(monkeypatch)
    db = Mock()
    db.scanJobs.find_one = AsyncMock(return_value=None)

    await scanner.run_scan_job(db, "scan", owner="worker")

    upsert_song.assert_awaited_once()
    assert upsert_song.await_args.kwargs["fields"]["title"] == "Title"
    update_progress.assert_any_await(db, "scan", scannedCount=1, updatedCount=1)
    complete_job.assert_awaited_once()
    assert complete_job.await_args.kwargs["status"] == "completed"


@pytest.mark.asyncio
async def test_returning_song_reuses_saved_id():
    song = {"_id": "playlist-song-id", "path": "album/song.flac"}
    songs = Mock()
    songs.find.return_value.to_list = AsyncMock(return_value=[song])
    songs.delete_many = AsyncMock()
    songs.find_one = AsyncMock(return_value=None)
    songs.insert_one = AsyncMock()
    missing_ids = Mock()
    missing_ids.bulk_write = AsyncMock()
    missing_ids.find_one = AsyncMock(return_value={"_id": song["path"], "songId": song["_id"]})
    db = SimpleNamespace(songs=songs, missingSongIds=missing_ids)

    await catalog.delete_songs_by_paths(db, [song["path"]])
    operations = missing_ids.bulk_write.await_args.args[0]
    assert operations == [
        catalog.UpdateOne({"_id": song["path"]}, {"$set": {"songId": song["_id"]}}, upsert=True)
    ]
    songs.delete_many.assert_awaited_once_with({"_id": {"$in": [song["_id"]]}})

    restored, created = await catalog.upsert_song_by_path(db, path=song["path"], fields={})

    assert created
    assert restored["_id"] == song["_id"]
    songs.insert_one.assert_awaited_once_with(restored)
