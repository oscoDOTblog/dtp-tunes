"""Filesystem traversal: metadata extraction, artwork caching, deletion reconciliation."""

from __future__ import annotations

import logging
import os
import re
import time

from motor.motor_asyncio import AsyncIOMotorDatabase

from app.config import get_settings
from app.repositories import catalog as catalog_repo
from app.repositories import ingest_jobs as ingest_jobs_repo
from app.repositories import scan_jobs as scan_jobs_repo
from app.services.ingest import safe_name
from app.worker.artwork import save_album_cover
from app.worker.tags import ExtractedTags, extract_tags, find_sidecar_artwork, is_supported
from app.services.lyrics import lyrics_fields, read_sidecar

logger = logging.getLogger("dtp_tunes.worker.scanner")

# Incremental-scan tuning: progress counters are batched into one Mongo $inc
# per PROGRESS_FLUSH_FILES files (or per heartbeat), and the job lease is
# renewed at least every HEARTBEAT_SECONDS so a slow mount can't lose it.
HEARTBEAT_SECONDS = 30.0
PROGRESS_FLUSH_FILES = 200


class _ScanProgress:
    """Batches per-file counter increments and lease renewals into periodic Mongo writes."""

    def __init__(self, db: AsyncIOMotorDatabase, job_id: str, *, owner: str) -> None:
        self._db = db
        self._job_id = job_id
        self._owner = owner
        self._pending: dict[str, int] = {}
        self._last_beat = time.monotonic()
        self._files = 0

    def add(self, **counters: int) -> None:
        for name, value in counters.items():
            self._pending[name] = self._pending.get(name, 0) + value

    async def beat(self) -> None:
        """Call after each file: flush counters every PROGRESS_FLUSH_FILES files
        and renew the lease every HEARTBEAT_SECONDS."""
        self._files += 1
        now = time.monotonic()
        heartbeat_due = now - self._last_beat >= HEARTBEAT_SECONDS
        if self._pending and (heartbeat_due or self._files >= PROGRESS_FLUSH_FILES):
            await scan_jobs_repo.update_progress(self._db, self._job_id, **self._pending)
            self._pending = {}
        if heartbeat_due:
            await scan_jobs_repo.renew_lease(self._db, self._job_id, owner=self._owner)
            self._last_beat = now
            self._files = 0

    async def flush(self) -> None:
        if self._pending:
            await scan_jobs_repo.update_progress(self._db, self._job_id, **self._pending)
            self._pending = {}


async def _link_ingest_album(db: AsyncIOMotorDatabase, scan_job: dict) -> None:
    """Store the library album id on a finished ingest job so the queue can link to it."""
    triggered_by = scan_job.get("triggeredBy") or ""
    if not triggered_by.startswith("ingest:") or triggered_by == "ingest:upload":
        return
    ingest_job_id = triggered_by.split(":", 1)[1]
    job = await ingest_jobs_repo.get(db, ingest_job_id)
    if not job or job.get("status") != "completed" or job.get("albumId"):
        return
    album = job.get("album") or {}
    prefix = (
        f"{safe_name(album.get('artist') or 'Unknown Artist', 'Unknown Artist')}/"
        f"{safe_name(album.get('title') or 'Unknown Album', 'Unknown Album')}/"
    )
    song = await db.songs.find_one(
        {"path": {"$regex": "^" + re.escape(prefix)}}, {"albumId": 1},
    )
    if song and song.get("albumId"):
        await ingest_jobs_repo.update(db, ingest_job_id, albumId=str(song["albumId"]))


def _cover_needs_refresh(album_doc: dict) -> bool:
    """True when the album has no cover path, or the cached file is missing."""
    relative = album_doc.get("coverArtPath")
    if not relative:
        return True
    settings = get_settings()
    absolute = os.path.join(settings.cache_path, relative)
    return not os.path.isfile(absolute)


def _raise_walk_error(error: OSError) -> None:
    raise error


def _iter_audio_files(music_root: str):
    for dirpath, _dirnames, filenames in os.walk(music_root, onerror=_raise_walk_error):
        for filename in filenames:
            absolute = os.path.join(dirpath, filename)
            if not is_supported(absolute):
                continue
            real_root = os.path.realpath(music_root)
            real_path = os.path.realpath(absolute)
            if not real_path.startswith(real_root + os.sep):
                continue
            yield absolute


async def run_scan_job(db: AsyncIOMotorDatabase, job_id: str, *, owner: str) -> None:
    settings = get_settings()
    music_root = settings.music_path

    if not os.path.isdir(music_root):
        logger.error("Music path %s does not exist", music_root)
        await scan_jobs_repo.complete_job(db, job_id, status="failed", last_error="Music path not found")
        return

    logger.info("Scan job %s walking %s (owner=%s)", job_id, music_root, owner)

    try:
        # One query for the whole library: per-path mtime/size fingerprints let
        # the walk skip unchanged files with no Mongo round-trip per file.
        index = await catalog_repo.song_scan_index(db)

        seen_paths: set[str] = set()
        progress = _ScanProgress(db, job_id, owner=owner)
        cover_sources: dict[str, str] = {}  # albumId -> an unchanged file of that album
        added = updated = errors = 0

        for absolute_path in _iter_audio_files(music_root):
            relative_path = os.path.relpath(absolute_path, music_root)
            seen_paths.add(relative_path)
            try:
                outcome = await _scan_one_file(
                    db,
                    absolute_path=absolute_path,
                    relative_path=relative_path,
                    index=index,
                    cover_sources=cover_sources,
                )
            except Exception as exc:  # noqa: BLE001
                logger.warning("Failed to scan %s: %s", relative_path, exc)
                outcome = "error"
            if outcome == "error":
                progress.add(errorCount=1)
                errors += 1
            else:
                progress.add(scannedCount=1)
                if outcome == "added":
                    progress.add(addedCount=1)
                    added += 1
                elif outcome == "updated":
                    progress.add(updatedCount=1)
                    updated += 1
                elif outcome == "skipped":
                    progress.add(errorCount=1)
                    errors += 1
            await progress.beat()
        await progress.flush()

        existing_paths = set(index)
        if existing_paths and not seen_paths:
            raise RuntimeError("Music folder contains no audio files. Check the library mount before scanning again.")

        missing_paths = list(existing_paths - seen_paths)
        deleted_songs = await catalog_repo.delete_songs_by_paths(db, missing_paths)

        # Heal covers for albums only referenced by unchanged files (deduped:
        # one album lookup per album instead of one per file).
        for album_id, source_path in cover_sources.items():
            album_doc = await catalog_repo.get_album(db, album_id)
            if album_doc and _cover_needs_refresh(album_doc):
                tags = extract_tags(source_path)
                if tags:
                    artwork_bytes = tags.embedded_artwork or find_sidecar_artwork(os.path.dirname(source_path))
                    if artwork_bytes:
                        cover_path = save_album_cover(album_doc["_id"], artwork_bytes)
                        if cover_path:
                            await catalog_repo.set_album_cover_path(db, album_doc["_id"], cover_path)

        if missing_paths:
            progress.add(removedCount=len(missing_paths))
        await progress.flush()

        # Aggregate rebuilds only matter when something changed.
        if added or updated or errors or deleted_songs:
            affected_albums = {s["albumId"] for s in deleted_songs if s.get("albumId")}
            for album_id in affected_albums:
                await catalog_repo.recount_album_songs(db, album_id)
            await catalog_repo.delete_orphan_albums(db)
            await catalog_repo.delete_orphan_artists(db)
            await catalog_repo.recount_genres(db)

        await scan_jobs_repo.complete_job(db, job_id, status="completed")
        scan_doc = await db.scanJobs.find_one({"_id": job_id}, {"triggeredBy": 1})
        if scan_doc:
            await _link_ingest_album(db, scan_doc)
        logger.info(
            "Scan job %s completed (seen=%s, added=%s, updated=%s, removed=%s, errors=%s)",
            job_id,
            len(seen_paths),
            added,
            updated,
            len(missing_paths),
            errors,
        )
    except Exception as exc:  # noqa: BLE001
        logger.exception("Scan job %s failed", job_id)
        await scan_jobs_repo.complete_job(db, job_id, status="failed", last_error=str(exc))


async def _scan_one_file(
    db: AsyncIOMotorDatabase,
    *,
    absolute_path: str,
    relative_path: str,
    index: dict[str, dict],
    cover_sources: dict[str, str],
) -> str:
    """Scan one file against the preloaded index.

    Returns "added", "updated", "unchanged", or "skipped" (unreadable file).
    """
    stat = os.stat(absolute_path)

    existing = index.get(relative_path)
    try:
        sidecar = read_sidecar(absolute_path)
    except (OSError, UnicodeError, ValueError) as exc:
        logger.warning("Unable to read lyrics for %s: %s", relative_path, exc)
        sidecar = None
    lyrics_changed = sidecar is not None and (
        existing is None
        or existing.get("lyricsMtimeNs") != sidecar.mtime_ns
        or existing.get("lyricsFileSize") != sidecar.size
    )
    if existing and existing.get("fileMtime") == int(stat.st_mtime) and existing.get("fileSize") == stat.st_size:
        if lyrics_changed and existing.get("_id"):
            await catalog_repo.set_song_lyrics(db, existing["_id"], lyrics_fields(sidecar))
        # File unchanged — remember its album so missing cached covers can be
        # healed once per album after the walk.
        album_id = existing.get("albumId")
        if album_id:
            cover_sources.setdefault(album_id, absolute_path)
        return "unchanged"

    tags: ExtractedTags | None = extract_tags(absolute_path)
    if tags is None:
        logger.warning("Skipping unreadable/unparseable audio file: %s", relative_path)
        return "skipped"

    artist_doc = None
    if tags.album_artist:
        artist_doc = await catalog_repo.upsert_artist(db, name=tags.album_artist)

    album_doc = None
    if tags.album:
        album_doc = await catalog_repo.upsert_album(
            db,
            name=tags.album,
            artist_id=artist_doc["_id"] if artist_doc else None,
            artist_name=tags.album_artist,
            year=tags.year,
            genre=tags.genre,
        )

    if tags.genre:
        await catalog_repo.upsert_genre(db, tags.genre)

    if album_doc and _cover_needs_refresh(album_doc):
        artwork_bytes = tags.embedded_artwork or find_sidecar_artwork(os.path.dirname(absolute_path))
        if artwork_bytes:
            cover_path = save_album_cover(album_doc["_id"], artwork_bytes)
            if cover_path:
                await catalog_repo.set_album_cover_path(db, album_doc["_id"], cover_path)
                album_doc["coverArtPath"] = cover_path

    from app.repositories.base import normalize

    fields = {
        "title": tags.title,
        "normalizedTitle": normalize(tags.title),
        "albumId": album_doc["_id"] if album_doc else None,
        "albumName": tags.album,
        "artistId": artist_doc["_id"] if artist_doc else None,
        "artistName": tags.artist or tags.album_artist,
        "normalizedArtistName": normalize(tags.artist or tags.album_artist or ""),
        "genre": tags.genre,
        "track": tags.track,
        "discNumber": tags.disc_number,
        "year": tags.year,
        "duration": tags.duration,
        "bitrate": tags.bitrate,
        "suffix": tags.suffix,
        "contentType": tags.content_type,
        "size": tags.size,
        "fileMtime": int(stat.st_mtime),
        "fileSize": stat.st_size,
        **(lyrics_fields(sidecar) if sidecar is not None else {}),
    }
    _, created = await catalog_repo.upsert_song_by_path(db, path=relative_path, fields=fields)

    if album_doc:
        await catalog_repo.recount_album_songs(db, album_doc["_id"])

    return "added" if created else "updated"
