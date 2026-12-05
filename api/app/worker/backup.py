"""Periodic on-disk backup of the dtp-tunes MongoDB metadata.

Dumps every prefixed collection to `backup_path` (default /backups,
bind-mounted to ./backups on the host). Two schedules:

- `BACKUP_AT` set (e.g. "03:00"): runs once per day at that wall-clock
  time in container time (usually UTC). On startup it still backs up
  immediately if the newest backup is older than the interval, so a fresh
  or long-stopped deployment never restarts without a recent baseline.
- otherwise: runs immediately at startup, then every
  `BACKUP_INTERVAL_HOURS` (default 24).

Either way the oldest folders are pruned to the newest `backup_keep`.
"""

from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime, timedelta
from pathlib import Path

from app.config import get_settings
from app.db import close_connection, ensure_indexes, get_database
from app.services import backup

logger = logging.getLogger("dtp_tunes.backup_worker")

RETRY_DELAY_SECONDS = 3600


def _parse_daily_time(value: str | None) -> datetime.time | None:
    if not value:
        return None
    return datetime.strptime(value, "%H:%M").time()


def _seconds_until_next(time_of_day: datetime.time, now: datetime) -> float:
    target = now.replace(
        hour=time_of_day.hour, minute=time_of_day.minute, second=0, microsecond=0
    )
    if target <= now:
        target += timedelta(days=1)
    return (target - now).total_seconds()


def _is_stale(settings, interval_seconds: int) -> bool:
    latest = backup.latest_backup(Path(settings.backup_path), settings.app_name)
    if latest is None:
        return True
    return time.time() - latest.stat().st_mtime > interval_seconds


async def _attempt(db, settings) -> None:
    """Run one backup; on failure retry once after an hour, then give up."""
    try:
        target = await backup.run_backup(db, settings)
        logger.info("Backup written to %s", target)
    except Exception:  # noqa: BLE001
        logger.exception("Backup failed; retrying in %ds", RETRY_DELAY_SECONDS)
        await asyncio.sleep(RETRY_DELAY_SECONDS)
        try:
            target = await backup.run_backup(db, settings)
            logger.info("Backup retry succeeded: %s", target)
        except Exception:  # noqa: BLE001
            logger.exception("Backup retry failed; waiting for the next scheduled run")


async def main() -> None:
    logging.basicConfig(level=logging.INFO)
    settings = get_settings()
    await ensure_indexes()
    db = get_database()
    interval = max(settings.backup_interval_hours, 1) * 3600
    schedule = _parse_daily_time(settings.backup_at)
    logger.info(
        "Backup worker started: %s, keeping %d, target %s",
        f"daily at {settings.backup_at}" if schedule else f"every {interval // 3600}h",
        settings.backup_keep,
        settings.backup_path,
    )
    try:
        if schedule is None:
            while True:
                started = time.monotonic()
                await _attempt(db, settings)
                await asyncio.sleep(max(interval - (time.monotonic() - started), 0))
        else:
            if _is_stale(settings, interval):
                await _attempt(db, settings)
            while True:
                delay = _seconds_until_next(schedule, datetime.now())
                logger.info("Next backup in %.0f min", delay / 60)
                await asyncio.sleep(delay)
                await _attempt(db, settings)
    finally:
        await close_connection()


if __name__ == "__main__":
    asyncio.run(main())
