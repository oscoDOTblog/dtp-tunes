"""On-disk backups of the dtp-tunes MongoDB metadata.

MongoDB holds only metadata (catalog, playlists, users, play history,
job records) — audio files and artwork stay on disk — so a full dump is
small. The dtp-tunes database (`DTP`) is shared with other apps, so only
collections carrying the configured prefix are touched.

Format: one timestamped folder per run under `backup_path`, containing a
gzip-compressed BSON file per collection (concatenated BSON documents,
which `bson.decode_all` reads back natively) plus a `manifest.json`.

Run manually:
    docker compose exec backup python -m app.services.backup
    docker compose exec backup python -m app.services.backup --restore \
        /backups/dtp-tunes-20261203T120000Z --drop
"""

from __future__ import annotations

import argparse
import asyncio
import gzip
import json
import logging
import sys
from datetime import datetime, timezone
from pathlib import Path

import bson

from app.config import get_settings
from app.db import PrefixedDatabase

logger = logging.getLogger("dtp_tunes.backup")

BACKUP_SUFFIX = ".bson.gz"
BATCH_SIZE = 1000


def _folder_prefix(app_name: str) -> str:
    return f"{app_name.lower().replace(' ', '-')}-"


def backup_folder_name(app_name: str) -> str:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    return f"{_folder_prefix(app_name)}{stamp}"


def _write_bson_gz(path: Path, data: bytes) -> None:
    with gzip.open(path, "wb", compresslevel=6) as fh:
        fh.write(data)


async def run_backup(db: PrefixedDatabase, settings) -> Path:
    """Dump every prefixed collection into a new timestamped backup folder."""
    prefix = settings.mongodb_collection_prefix
    root = Path(settings.backup_path)
    target = root / backup_folder_name(settings.app_name)
    target.mkdir(parents=True, exist_ok=True)

    manifest: dict = {
        "app": settings.app_name,
        "database": settings.mongodb_db,
        "prefix": prefix,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "collections": {},
    }
    names = sorted(n for n in await db.collection_names() if n.startswith(prefix))
    for name in names:
        collection_name = name[len(prefix):]
        data = bytearray()
        count = 0
        async for doc in db[collection_name].find():
            data += bson.encode(doc)
            count += 1
        _write_bson_gz(target / f"{collection_name}{BACKUP_SUFFIX}", bytes(data))
        manifest["collections"][collection_name] = {
            "documents": count,
            "bytes": len(data),
        }
        logger.info("Backed up %s: %d document(s)", collection_name, count)

    (target / "manifest.json").write_text(
        json.dumps(manifest, indent=2), encoding="utf-8"
    )
    rotate(root, settings.app_name, settings.backup_keep)
    return target


def backup_folders(root: Path, app_name: str) -> list[Path]:
    """All backup folders under `root`, oldest first."""
    if not root.is_dir():
        return []
    prefix = _folder_prefix(app_name)
    return sorted(p for p in root.iterdir() if p.is_dir() and p.name.startswith(prefix))


def latest_backup(root: Path, app_name: str) -> Path | None:
    folders = backup_folders(root, app_name)
    return folders[-1] if folders else None


def rotate(root: Path, app_name: str, keep: int) -> list[str]:
    """Delete the oldest backup folders, always keeping at least one."""
    keep = max(keep, 1)
    doomed = backup_folders(root, app_name)[:-keep]
    for folder in doomed:
        for child in folder.iterdir():
            child.unlink()
        folder.rmdir()
    return [folder.name for folder in doomed]


async def restore(db: PrefixedDatabase, settings, source: Path, drop: bool = False) -> dict:
    """Restore a backup folder created by `run_backup` into the live database."""
    if not source.is_dir():
        raise FileNotFoundError(f"Backup folder not found: {source}")
    files = sorted(p for p in source.glob(f"*{BACKUP_SUFFIX}") if p.is_file())
    if not files:
        raise ValueError(f"No {BACKUP_SUFFIX} files in {source}")

    result: dict = {}
    for path in files:
        collection_name = path.name[: -len(BACKUP_SUFFIX)]
        collection = db[collection_name]
        if drop:
            await collection.drop()
        with gzip.open(path, "rb") as fh:
            documents = bson.decode_all(fh.read())
        inserted = 0
        for start in range(0, len(documents), BATCH_SIZE):
            batch = documents[start : start + BATCH_SIZE]
            await collection.insert_many(batch, ordered=False)
            inserted += len(batch)
        result[collection_name] = inserted
        logger.info("Restored %s: %d document(s)", collection_name, inserted)
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description="Backup or restore dtp-tunes MongoDB metadata")
    parser.add_argument("--restore", metavar="FOLDER", help="restore a backup folder instead of dumping")
    parser.add_argument("--drop", action="store_true", help="drop each collection before restoring (full replace)")
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")

    async def run() -> int:
        from app.db import close_connection, get_database

        settings = get_settings()
        db = get_database()
        try:
            if args.restore:
                counts = await restore(db, settings, Path(args.restore), drop=args.drop)
                total = sum(counts.values())
                print(f"Restored {total} document(s) across {len(counts)} collection(s) from {args.restore}")
            else:
                target = await run_backup(db, settings)
                print(f"Backup written to {target}")
        finally:
            await close_connection()
        return 0

    try:
        return asyncio.run(run())
    except Exception as exc:  # noqa: BLE001
        logger.error("%s", exc)
        return 1


if __name__ == "__main__":
    sys.exit(main())
