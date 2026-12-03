---
name: linear-triage
description: "Triage open Linear issues via MCP, push a live Checklist card to the Live Stage, and pick up a selected issue."
---

# Linear Triage

Use the backend agent's configured Linear MCP server to inspect, prioritize, and act on Linear issues.

## Steps
1. List open issues in the requested Linear team or project (Backlog, Todo, In Progress, In Review).
2. Prioritize them into ready-to-build, in-progress, and blocked/needs-decision items.
3. Write a live Checklist card to `<Live Cards directory>/linear.json` (`kind: "checklist"`, `accent: "violet"`, `source: "Linear"`) with each issue's identifier in `meta`, priority/state in `tag`, status (`ready` | `in_progress` | `blocked` | `done`), and clickable follow-up `actions` (such as picking up the top issue).
4. If the user asks for a richer visual timeline or architecture view, also write a dark-mode HTML view to `<Custom HTML Canvas path>`.
5. Return a crisp 2-sentence spoken summary for the voice assistant.
