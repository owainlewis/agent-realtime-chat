---
name: calendar-check
description: "Check Google Calendar events for today or upcoming days, highlight what's next, and push a live Schedule card to the UI."
---

# Calendar Check

Inspect the user's calendar using whatever calendar tool is available in this agent harness (Google Calendar MCP, `gws`, `gcal`, or Apple Calendar CLI).

## Steps
1. Check the current local date/time and fetch events for the requested window (default: today, or today + tomorrow if late in the day).
2. Identify which event is happening now (`status: "now"`), what is coming up next (`status: "next"`), earlier events (`status: "done"`), and later events (`status: "upcoming"`). Note any back-to-back conflicts or meetings needing prep.
3. Write a live Schedule card JSON file to `<Live Cards directory>/calendar.json`:
   ```json
   {
     "id": "calendar",
     "kind": "schedule",
     "title": "Today's Schedule",
     "subtitle": "Thu 3 Dec · 5 events",
     "source": "Google Calendar",
     "accent": "cyan",
     "items": [
       {
         "time": "1:30 PM",
         "endTime": "2:00 PM",
         "title": "Meeting title",
         "meta": "Zoom / location",
         "status": "next",
         "tag": "1:1"
       }
     ],
     "actions": [
       {
         "label": "Prep for next meeting",
         "prompt": "Prepare a concise 3-bullet prep brief for my next meeting and update a live note card."
       }
     ]
   }
   ```
4. Return a crisp 1 to 2 sentence spoken summary focusing on what is next and any conflicts.
