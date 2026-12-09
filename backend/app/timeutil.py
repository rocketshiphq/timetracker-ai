"""Time helpers. Everything is stored in UTC; reports use the requester's timezone."""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

UTC = timezone.utc


def now() -> datetime:
    return datetime.now(UTC)


def parse_dt(value: str) -> datetime:
    """Parse RFC3339 / ISO-8601 (accepts 'Z', offsets, fractional seconds)."""
    if value is None:
        raise ValueError("missing datetime")
    s = value.strip()
    if s.endswith("Z") or s.endswith("z"):
        s = s[:-1] + "+00:00"
    if len(s) == 10:  # bare date
        return datetime.fromisoformat(s).replace(tzinfo=UTC)
    dt = datetime.fromisoformat(s)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def iso(dt: datetime | None) -> str | None:
    """Toggl v9 style: '2026-09-15T14:55:00+00:00' (second precision)."""
    if dt is None:
        return None
    return dt.astimezone(UTC).replace(microsecond=0).isoformat()


def iso_at(dt: datetime) -> str:
    """Toggl 'at' style with microseconds and Z: '2026-09-18T17:50:02.117458Z'."""
    return dt.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def ts(dt: datetime) -> int:
    return int(dt.timestamp())


def from_ts(t: int) -> datetime:
    return datetime.fromtimestamp(t, UTC)


def zone(name: str | None) -> ZoneInfo:
    try:
        return ZoneInfo(name or "UTC")
    except Exception:
        return ZoneInfo("UTC")


def local_iso(t: int, tzname: str | None) -> str:
    """'2026-09-14T02:30:00+02:00' in the given zone (Reports v3 search / v2 style)."""
    return datetime.fromtimestamp(t, zone(tzname)).replace(microsecond=0).isoformat()


def day_bounds(start_date: str, end_date: str, tzname: str | None) -> tuple[int, int]:
    """[start_date 00:00, end_date+1 00:00) in tz, as UTC epoch seconds (inclusive end date)."""
    z = zone(tzname)
    s = datetime.combine(date.fromisoformat(start_date[:10]), datetime.min.time(), z)
    e = datetime.combine(date.fromisoformat(end_date[:10]) + timedelta(days=1), datetime.min.time(), z)
    return int(s.timestamp()), int(e.timestamp())


def local_date(t: int, tzname: str | None) -> date:
    return datetime.fromtimestamp(t, zone(tzname)).date()
