"""Per-day text index of the dense Reolink event frames.

26.12, Sid ("quand je veux regarder le détail d'une vidéo, ça met 30 bonnes
secondes à se lancer"): /data/watchdog_event_frames holds every frame ever
captured in ONE flat directory (546k jpg + as many json sidecars), so any
glob - even one scoped to a single date - has to read the whole directory
listing first (14.5s measured for one event's detail view). This keeps one
small text file per calendar day instead (one filename per line), so a
reader only ever opens the one or two days it needs.

Single writer: watchdog.py - append_frame() after each saved frame, and
rebuild() at startup then hourly, from the full directory scan its purge
check already does (so a missed or removed frame heals by itself).
Readers: journeys.py / webui_api.py, through frames_for_date(). No
dependency on the rest of the app, so watchdog.py can import it too.
"""

import logging
import os
import re
import threading
from collections import defaultdict
from datetime import datetime, timedelta

EVENT_FRAMES_DIR = "/data/watchdog_event_frames"
INDEX_DIR = "/data/watchdog_event_index"
EVENT_FRAME_RE = re.compile(r"^(?P<cam>[a-z_]+)_(?P<date>\d{8})_(?P<time>\d{6})_(?P<ms>\d{3})\.jpg$")

# Written once a full rebuild has completed: without it the day files may
# only hold the frames appended since the index was introduced, so readers
# must keep listing the directory.
_COMPLETE_MARKER = os.path.join(INDEX_DIR, ".complete")

_write_lock = threading.Lock()
_read_lock = threading.Lock()
_READ_CACHE_MAX_DATES = 30
_read_cache: dict[str, tuple[tuple[int, int], list[tuple[datetime, str]]]] = {}


def _day_path(date_str: str) -> str:
    return os.path.join(INDEX_DIR, f"{date_str}.txt")


def _read_names(date_str: str) -> list[str]:
    try:
        with open(_day_path(date_str), "r", encoding="utf-8") as f:
            return f.read().split()
    except FileNotFoundError:
        return []


def append_frame(filename: str) -> None:
    """Record one freshly saved frame (call once its .jpg AND .json exist)."""
    m = EVENT_FRAME_RE.match(filename)
    if not m:
        return
    with _write_lock:
        os.makedirs(INDEX_DIR, exist_ok=True)
        with open(_day_path(m.group("date")), "a", encoding="utf-8") as f:
            f.write(filename + "\n")


def rebuild(names_on_disk: list[str], scan_started_at: datetime) -> None:
    """Make every day file match a full directory listing. Frames saved
    while that listing was running may be missing from it: whatever the
    index already holds from (just before) its start onwards is kept."""
    keep_from = (scan_started_at - timedelta(seconds=60)).strftime("%Y%m%d%H%M%S")
    by_date: dict[str, set[str]] = defaultdict(set)
    for name in names_on_disk:
        m = EVENT_FRAME_RE.match(name)
        if m:
            by_date[m.group("date")].add(name)

    os.makedirs(INDEX_DIR, exist_ok=True)
    existing_dates = {n[:-4] for n in os.listdir(INDEX_DIR) if re.match(r"^\d{8}\.txt$", n)}
    for date_str in sorted(existing_dates | set(by_date)):
        with _write_lock:
            current = _read_names(date_str)
            wanted = set(by_date.get(date_str, ()))
            for name in current:
                m = EVENT_FRAME_RE.match(name)
                if m and m.group("date") + m.group("time") >= keep_from:
                    wanted.add(name)
            if len(current) == len(wanted) and set(current) == wanted:
                continue
            path = _day_path(date_str)
            if not wanted:
                os.remove(path)
                continue
            tmp_path = path + ".tmp"
            with open(tmp_path, "w", encoding="utf-8") as f:
                f.write("\n".join(sorted(wanted)) + "\n")
            os.replace(tmp_path, path)
    with open(_COMPLETE_MARKER, "w", encoding="utf-8") as f:
        f.write(datetime.now().isoformat())


def _frame_dt(m: re.Match) -> datetime | None:
    d, t = m.group("date"), m.group("time")
    try:
        return datetime(
            int(d[:4]), int(d[4:6]), int(d[6:8]), int(t[:2]), int(t[2:4]), int(t[4:6]), int(m.group("ms")) * 1000
        )
    except ValueError:
        return None


def _parse(names, date_str: str, cam: str) -> list[tuple[datetime, str]]:
    out = []
    for name in set(names):
        m = EVENT_FRAME_RE.match(name)
        if not m or m.group("cam") != cam or m.group("date") != date_str:
            continue
        dt = _frame_dt(m)
        if dt is not None:
            out.append((dt, os.path.join(EVENT_FRAMES_DIR, name)))
    out.sort()
    return out


def frames_for_date(date_str: str, cam: str = "chatiere") -> list[tuple[datetime, str]]:
    """(local dt, filepath) of every frame of this camera on this local
    calendar date (YYYYMMDD), oldest first. The returned list is cached and
    shared - never mutate it."""
    if not os.path.exists(_COMPLETE_MARKER):
        logging.warning("[EVENT_FRAMES] Index not built yet - listing the whole directory (slow).")
        with os.scandir(EVENT_FRAMES_DIR) as it:
            return _parse((e.name for e in it), date_str, cam)

    key = f"{cam}_{date_str}"
    with _read_lock:
        try:
            st = os.stat(_day_path(date_str))
        except FileNotFoundError:
            return []
        signature = (st.st_size, st.st_mtime_ns)
        cached = _read_cache.get(key)
        if cached is not None and cached[0] == signature:
            return cached[1]
        frames = _parse(_read_names(date_str), date_str, cam)
        _read_cache.pop(key, None)
        if len(_read_cache) >= _READ_CACHE_MAX_DATES:
            del _read_cache[next(iter(_read_cache))]
        _read_cache[key] = (signature, frames)
        return frames


def frames_between(start: datetime, end: datetime, cam: str = "chatiere") -> list[tuple[datetime, str]]:
    """(local dt, filepath) of this camera's frames within [start, end], oldest first."""
    out = []
    d = start.date()
    while d <= end.date():
        out.extend(f for f in frames_for_date(d.strftime("%Y%m%d"), cam) if start <= f[0] <= end)
        d += timedelta(days=1)
    return out
