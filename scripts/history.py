#!/usr/bin/env python3
"""Keep one small summary row per UTC day, built from the fetched data files."""
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

KEEP_DAYS = 365


def load(path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def summarise(data_dir, moment):
    """Counts over the last 24 h; a failed source gives None rather than a false zero."""
    row = {"date": moment.strftime("%Y-%m-%d")}
    since = moment - timedelta(hours=24)
    for name in ("quakes", "natural", "outbreaks"):
        doc = load(data_dir / f"{name}.json", {})
        if not doc.get("ok"):
            row[name] = None
        elif name == "natural":
            row[name] = len(doc["items"])  # currently open events
        else:
            row[name] = sum(
                datetime.fromisoformat(i["time"].replace("Z", "+00:00")) >= since for i in doc["items"])
    return row


def update(history, row):
    """Add or replace today's row, newest last."""
    rows = [r for r in history if r.get("date") != row["date"]] + [row]
    return sorted(rows, key=lambda r: r["date"])[-KEEP_DAYS:]


def main(data_dir, history_file):
    data_dir, history_file = Path(data_dir), Path(history_file)
    moment = datetime.now(timezone.utc)
    history = load(history_file, [])
    today = moment.strftime("%Y-%m-%d")
    is_new_day = all(r.get("date") != today for r in history)
    history = update(history, summarise(data_dir, moment))
    history_file.write_text(json.dumps(history, separators=(",", ":")), encoding="utf-8")
    (data_dir / "history.json").write_text(history_file.read_text(encoding="utf-8"), encoding="utf-8")
    print("new-day" if is_new_day else "same-day")


if __name__ == "__main__":
    main(*sys.argv[1:3])
