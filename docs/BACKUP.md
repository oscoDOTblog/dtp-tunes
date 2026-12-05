# MongoDB backups

The backup container dumps the dtp-tunes MongoDB metadata to disk on a
schedule. It covers **metadata only** — catalog, playlists, users, stars,
play history, and job records — not audio or artwork. Those already live on
disk (`MUSIC_HOST_PATH`, `./cache`), so backing up MongoDB plus your music
folder covers everything.

## Size

MongoDB holds no binary media, so dumps are small. As a rule of thumb the
uncompressed BSON is roughly 1 KB per song in the library; gzip typically
shrinks that 3–5×. A 10,000-song library therefore backs up to a few MB per
run, and the default retention (`BACKUP_KEEP=14`) keeps total usage in the
tens of MB. Play history grows over time but stays in the same ballpark.

## How it works

- The `backup` service runs `app.worker.backup` and connects with the same
  `MONGODB_URI` as the API, so it works with both an external (e.g. Atlas)
  and the bundled (`--profile bundled-db`) MongoDB.
- Because the `DTP` database is shared with other apps, only collections
  with the configured prefix (`tunes_*`) are touched.
- Each run writes a timestamped folder to `./backups` on the host, e.g.
  `backups/dtp-tunes-20261203T120000Z/`, containing one gzip-compressed
  BSON file per collection plus a `manifest.json` with document counts.
- Schedule: `BACKUP_AT="03:00"` (container time, usually UTC) runs once per
  day at that wall-clock time; on startup it still backs up immediately if
  the newest backup is older than `BACKUP_INTERVAL_HOURS`. Without
  `BACKUP_AT`, the first run happens at container startup and repeats every
  `BACKUP_INTERVAL_HOURS` (default 24). The oldest folders are pruned to the
  newest `BACKUP_KEEP` (default 14, minimum 1).
- A failed run is retried after an hour; the app keeps running untouched.

## Manual backup / restore

```sh
# One-off dump right now
docker compose exec backup python -m app.services.backup

# Restore a folder (drops each collection first, so the DB matches the backup)
docker compose exec backup python -m app.services.backup --restore \
    /backups/dtp-tunes-20261203T120000Z --drop
```

Without `--drop`, documents are merged into the existing collections
(existing `_id`s are kept, missing ones are added) — useful to recover
single collections after pointing `--restore` output at a fresh database.

> BSON stores datetimes with millisecond precision, so a restored document
> may lose sub-millisecond timestamp detail (the same trade-off as
> `mongodump`). Restore while the stack is stopped (`docker compose stop api
> worker ingest-worker playlist-transfer-worker`) to avoid writes racing the
> restore.

## Configuration (.env)

| Variable | Default | Meaning |
| --- | --- | --- |
| `BACKUP_PATH` | `/backups` | In-container path, bind-mounted to `./backups` |
| `BACKUP_AT` | *(unset)* | Daily run time `HH:MM` in container time (usually UTC); falls back to every `BACKUP_INTERVAL_HOURS` |
| `BACKUP_INTERVAL_HOURS` | `24` | Hours between runs (also the staleness threshold at startup) |
| `BACKUP_KEEP` | `14` | Backup folders to retain |
