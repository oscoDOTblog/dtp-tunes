from functools import lru_cache
from datetime import datetime

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(".env", "../.env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_name: str = "dtp-tunes"
    app_public_url: str = "http://localhost:8080"
    admin_username: str = "admin"
    admin_password: str = Field(default="changeme-admin-password", min_length=8)
    app_encryption_key: str = Field(min_length=32)

    mongodb_uri: str = "mongodb://localhost:27017"
    mongodb_db: str = "DTP"
    mongodb_collection_prefix: str = "tunes_"

    music_path: str = "/music"
    cache_path: str = "/cache"
    ingest_path: str = "/ingest-data"
    ingest_workers: int = 1
    music_folder_name: str = "Music"
    music_folder_id: str = "1"

    scan_interval_seconds: int = 300
    # On-disk MongoDB metadata backups (see app/services/backup.py).
    backup_path: str = "/backups"
    backup_interval_hours: int = 24
    backup_keep: int = 14
    # Optional fixed daily run time "HH:MM" in container time (usually UTC),
    # e.g. "03:00". When unset, backups run every backup_interval_hours.
    backup_at: str | None = None
    ffmpeg_max_concurrent: int = 2
    # How long a transcode request waits for a free FFmpeg slot before the
    # server fails fast with 503 (so clients show an error instead of
    # hanging forever on an unanswered request).
    ffmpeg_queue_timeout_seconds: int = 30

    api_host: str = "0.0.0.0"
    api_port: int = 8000
    cors_origins: str = "http://localhost:8080,http://localhost:3000"

    session_cookie_name: str = "dtp_tunes_session"
    session_ttl_seconds: int = 604800

    apple_music_team_id: str | None = None
    apple_music_key_id: str | None = None
    apple_music_private_key: str | None = None
    apple_music_default_storefront: str = "us"
    google_oauth_client_id: str | None = None
    google_oauth_client_secret: str | None = None

    @field_validator("backup_at")
    @classmethod
    def backup_time_format(cls, value: str | None) -> str | None:
        if value is None:
            return value
        try:
            datetime.strptime(value, "%H:%M")
        except ValueError as exc:
            raise ValueError("BACKUP_AT must be HH:MM (e.g. 03:00)") from exc
        return value

    @field_validator("app_encryption_key")
    @classmethod
    def encryption_key_strength(cls, value: str) -> str:
        if len(value.encode("utf-8")) < 32:
            raise ValueError("APP_ENCRYPTION_KEY must be at least 32 bytes")
        return value

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]


@lru_cache
def get_settings() -> Settings:
    return Settings()
