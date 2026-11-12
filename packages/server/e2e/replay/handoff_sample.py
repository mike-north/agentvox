"""Reconstruct local handoff envelopes and choose a repeatable length-stratified sample.

The output is private and belongs only in an ignored local scratch directory. Logs contribute
metadata and timing, not words. This module never sends source text to its caller's terminal.
"""
from collections import Counter, defaultdict
from glob import glob
import json
import os
from pathlib import Path
import re


def select_sample(records, limit):
    """Spread the sample over available days and length ranks, deterministically."""
    by_day = defaultdict(list)
    for record in records:
        by_day[record["day"]].append(record)
    for rows in by_day.values():
        rows.sort(key=lambda row: (row["length"], row["id"]))
    target = min(limit, len(records))
    quotas = {day: 0 for day in by_day}
    while sum(quotas.values()) < target:
        eligible = [day for day in sorted(by_day) if quotas[day] < len(by_day[day])]
        day = min(eligible, key=lambda key: (quotas[key] / len(by_day[key]), key))
        quotas[day] += 1
    selected = []
    for day in sorted(by_day):
        rows = by_day[day]
        quota = quotas[day]
        if quota == 0:
            continue
        indices = [round(i * (len(rows) - 1) / max(1, quota - 1)) for i in range(quota)]
        selected.extend(rows[i] for i in indices)
    return selected


def read_json_lines(paths):
    """Skip malformed or truncated log lines without ever printing their contents."""
    for path in sorted(paths):
        with open(path, encoding="utf-8") as source:
            for line in source:
                try:
                    yield json.loads(line)
                except json.JSONDecodeError:
                    continue


def collect(transcript_paths, event_paths):
    """Join full envelope text to handoff events, once per request identifier."""
    records = {}
    for row in read_json_lines(transcript_paths):
        if row.get("type") != "user":
            continue
        content = row.get("message", {}).get("content")
        texts = [content] if isinstance(content, str) else [part.get("text") for part in content if isinstance(part, dict)] if isinstance(content, list) else []
        for text in texts:
            if not isinstance(text, str):
                continue
            match = re.match(r"\[agentvox · request ([^\]]+)\]", text)
            if match:
                records.setdefault(match.group(1), text)
    events = defaultdict(list)
    for row in read_json_lines(event_paths):
        request = row.get("request")
        if request in records:
            events[request].append({key: row.get(key) for key in ("kind", "ts", "data", "durMs")})
    joined = []
    for request, text in records.items():
        handoff = next ( (event for event in events[request] if event["kind"] == "request.handed-over"), None )
        if handoff:
            joined.append({"id": request, "day": handoff["ts"][:10], "envelope": text, "events": events[request], "length": len(text)})
    return joined


def main():
    """Write private sample locally; stdout reports only aggregate coverage."""
    base = Path(__file__).resolve().parents[4]
    destination = base / "scratch" / "handoff-sample.json"
    destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    transcripts = glob(os.path.expanduser("~/.claude/projects/-Users-mnorth-Development-voice-claude/*.jsonl"))
    events = glob(os.path.expanduser("~/.agentvox/events/bridge-2026-11-1*.jsonl"))
    joined = collect(transcripts, events)
    sample = select_sample(joined, 40)
    destination.write_text(json.dumps(sample, ensure_ascii=False, indent=2), encoding="utf-8")
    destination.chmod(0o600)
    print(json.dumps({"joined": len(joined), "available_by_day": dict(Counter(row["day"] for row in joined)),
                      "sampled": len(sample), "sample_by_day": dict(Counter(row["day"] for row in sample))}))


if __name__ == "__main__":
    main()
