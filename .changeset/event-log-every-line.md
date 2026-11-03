---
"agentvox": minor
---

The bridge records a structured event log, one JSON event per line, in `~/.agentvox/events/`, kept for 14 days. Each event carries the ids of the session, call and spoken request it concerns, and the terminal's log lines now name each event's kind.
