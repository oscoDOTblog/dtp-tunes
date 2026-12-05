"""Byte-range file streaming, download, and concurrency-bounded FFmpeg transcoding."""

from __future__ import annotations

import asyncio
import logging
import os
import re
import tempfile
import unicodedata
import zipfile
from collections.abc import AsyncIterator
from urllib.parse import quote

import aiofiles
from fastapi import HTTPException, Request
from fastapi.responses import StreamingResponse

from app.config import get_settings

logger = logging.getLogger("dtp_tunes.media")

_RANGE_RE = re.compile(r"bytes=(\d*)-(\d*)")
CHUNK_SIZE = 1024 * 256

_transcode_semaphore: asyncio.Semaphore | None = None


def get_transcode_semaphore() -> asyncio.Semaphore:
    global _transcode_semaphore
    if _transcode_semaphore is None:
        _transcode_semaphore = asyncio.Semaphore(get_settings().ffmpeg_max_concurrent)
    return _transcode_semaphore


CONTENT_TYPES = {
    "mp3": "audio/mpeg",
    "flac": "audio/flac",
    "m4a": "audio/mp4",
    "aac": "audio/aac",
    "ogg": "audio/ogg",
    "opus": "audio/opus",
    "wav": "audio/wav",
    "wma": "audio/x-ms-wma",
    "aiff": "audio/aiff",
}


def content_type_for(suffix: str) -> str:
    return CONTENT_TYPES.get(suffix.lower(), "application/octet-stream")


def resolve_music_path(relative_path: str) -> str:
    """Resolve a stored relative path under MUSIC_PATH with traversal protection."""
    settings = get_settings()
    base = os.path.realpath(settings.music_path)
    candidate = os.path.realpath(os.path.join(base, relative_path))
    if not (candidate == base or candidate.startswith(base + os.sep)):
        raise HTTPException(status_code=400, detail="Invalid path")
    if not os.path.isfile(candidate):
        logger.warning("media_file_missing path=%r music_root=%r", candidate, base)
        raise HTTPException(status_code=404, detail="File not found")
    return candidate


def sanitize_download_filename(name: str, fallback: str = "download") -> str:
    """Reduce an arbitrary display name to a safe, header-friendly filename."""
    cleaned = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode("ascii")
    cleaned = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", cleaned).strip().strip(".")
    return cleaned or fallback


def content_disposition_attachment(filename: str) -> str:
    """Build a Content-Disposition value with ASCII + RFC 5987 UTF-8 fallbacks."""
    ascii_name = sanitize_download_filename(filename)
    return f'attachment; filename="{ascii_name}"; filename*=UTF-8\'\'{quote(filename)}'


def track_filename(title: str, track: int | None, suffix: str, seen: set[str]) -> str:
    """Unique, filesystem-safe filename for one track inside an album zip."""
    base = sanitize_download_filename(title or "Unknown Track", "track")
    prefix = f"{track:02d} - " if track else ""
    ext = f".{suffix.lower()}" if suffix else ""
    candidate = f"{prefix}{base}{ext}"
    if candidate not in seen:
        seen.add(candidate)
        return candidate
    counter = 2
    while f"{prefix}{base} ({counter}){ext}" in seen:
        counter += 1
    candidate = f"{prefix}{base} ({counter}){ext}"
    seen.add(candidate)
    return candidate


def playlist_track_filename(artist: str | None, title: str, suffix: str, seen: set[str]) -> str:
    """Unique filename for one track inside a playlist zip ("Artist - Title.ext").

    Playlists mix albums, so the artist is prefixed to keep same-titled
    tracks from different albums distinguishable and dedupe the rest.
    """
    stem = f"{artist} - {title}" if artist else title
    return track_filename(stem, None, suffix, seen)


async def build_album_zip(track_paths: list[tuple[str, str]]) -> str:
    """Zip absolute track paths (paired with in-zip names) into a temp file.

    Returns the temp file path; the caller owns it and must delete it after
    the response is sent. The blocking zip work runs in a worker thread.
    """

    def _write() -> str:
        tmp = tempfile.NamedTemporaryFile(prefix="dtp-tunes-album-", suffix=".zip", delete=False)
        try:
            with zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_STORED) as archive:
                for absolute_path, arcname in track_paths:
                    archive.write(absolute_path, arcname=arcname)
        finally:
            tmp.close()
        return tmp.name

    return await asyncio.to_thread(_write)


async def stream_file_with_range(
    request: Request,
    absolute_path: str,
    content_type: str,
    *,
    download_filename: str | None = None,
) -> StreamingResponse:
    """Serve a file honoring an HTTP Range header (required for audio seeking).

    When download_filename is set, a Content-Disposition: attachment header is
    added so browsers save the file instead of playing it inline.
    """
    file_size = os.path.getsize(absolute_path)
    range_header = request.headers.get("range")

    start, end = 0, file_size - 1
    status_code = 200
    headers = {"Accept-Ranges": "bytes", "Content-Type": content_type}
    if download_filename:
        headers["Content-Disposition"] = content_disposition_attachment(download_filename)

    if range_header:
        match = _RANGE_RE.fullmatch(range_header)
        if not match:
            raise HTTPException(status_code=416, detail="Invalid Range header", headers={"Content-Range": f"bytes */{file_size}"})
        start_str, end_str = match.groups()
        if not start_str and not end_str:
            raise HTTPException(status_code=416, detail="Invalid Range header", headers={"Content-Range": f"bytes */{file_size}"})
        if not start_str:
            start = max(0, file_size - int(end_str))
            end = file_size - 1
        else:
            start = int(start_str)
            end = int(end_str) if end_str else file_size - 1
        end = min(end, file_size - 1)
        if start > end or start >= file_size:
            raise HTTPException(status_code=416, detail="Range not satisfiable", headers={"Content-Range": f"bytes */{file_size}"})
        status_code = 206
        headers["Content-Range"] = f"bytes {start}-{end}/{file_size}"

    content_length = end - start + 1
    headers["Content-Length"] = str(content_length)

    try:
        # Probe readability before committing a successful HTTP response.
        async with aiofiles.open(absolute_path, "rb"):
            pass
    except OSError as exc:
        logger.warning("media_open_failed request_id=%s path=%r error_type=%s errno=%s", getattr(request.state, "transfer_id", "-"), absolute_path, type(exc).__name__, exc.errno)
        raise HTTPException(status_code=503, detail="Media file unavailable") from None

    async def iterator() -> AsyncIterator[bytes]:
        async with aiofiles.open(absolute_path, "rb") as f:
            await f.seek(start)
            remaining = content_length
            while remaining > 0:
                chunk = await f.read(min(CHUNK_SIZE, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
                yield chunk

    return StreamingResponse(iterator(), status_code=status_code, headers=headers, media_type=content_type)


TRANSCODE_FORMATS = {
    "mp3": {"codec": "libmp3lame", "ext": "mp3", "content_type": "audio/mpeg"},
    "opus": {"codec": "libopus", "ext": "opus", "content_type": "audio/opus"},
    "raw": None,
}


async def transcode_stream(
    absolute_path: str, *, format_: str = "mp3", max_bitrate_kbps: int = 192
) -> StreamingResponse:
    """Spawn a bounded, cancellable FFmpeg process and stream stdout as the response body."""
    profile = TRANSCODE_FORMATS.get(format_, TRANSCODE_FORMATS["mp3"])
    if profile is None:
        raise HTTPException(status_code=400, detail="Unsupported transcode format")

    settings = get_settings()
    semaphore = get_transcode_semaphore()
    try:
        await asyncio.wait_for(semaphore.acquire(), timeout=settings.ffmpeg_queue_timeout_seconds)
    except asyncio.TimeoutError:
        logger.warning("Transcode slots busy, rejecting request for %s", absolute_path)
        raise HTTPException(
            status_code=503,
            detail="Server is busy transcoding; try again shortly",
            headers={"Retry-After": str(settings.ffmpeg_queue_timeout_seconds)},
        ) from None

    args = [
        "ffmpeg",
        "-i",
        absolute_path,
        "-vn",
        "-map",
        "0:a:0",
        "-c:a",
        profile["codec"],
        "-b:a",
        f"{max_bitrate_kbps}k",
        "-f",
        "mp3" if profile["ext"] == "mp3" else profile["ext"],
        "-loglevel",
        "error",
        "-",
    ]

    process = await asyncio.create_subprocess_exec(
        *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )

    async def iterator() -> AsyncIterator[bytes]:
        try:
            assert process.stdout is not None
            while True:
                chunk = await process.stdout.read(CHUNK_SIZE)
                if not chunk:
                    break
                yield chunk
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
            semaphore.release()

    return StreamingResponse(iterator(), media_type=profile["content_type"])
