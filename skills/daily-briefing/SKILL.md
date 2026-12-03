---
name: daily-briefing
description: "Run a complete daily briefing across Google Calendar, Gmail replies needed, and open priorities, populating live UI cards in real time."
---

# Daily Briefing

Give the user an instant executive snapshot of their day using whatever tools are available in this harness (Google Calendar, Gmail, Linear, GitHub).

## Steps
1. Check today's calendar events and write `<Live Cards directory>/calendar.json` (`kind: "schedule"`, `accent: "cyan"`).
2. Scan recent inbox messages for real humans waiting on a reply (ignoring newsletters/automated alerts) and write `<Live Cards directory>/emails.json` (`kind: "emails"`, `accent: "amber"`).
3. Optionally write a quick `<Live Cards directory>/briefing.json` (`kind: "metrics"` or `"note"`, `accent: "emerald"`) highlighting 3 top-line stats (events today, emails needing reply, top focus item) and 1 to 2 suggested next actions.
4. Never send messages or modify external state without confirmation.
5. Return a calm 2 to 3 sentence spoken briefing summarizing the next meeting, the most urgent email needing a reply, and the single best focus block today.
