---
name: browser-control
description: "Drive a visible local Chrome browser via Playwright MCP or Chrome DevTools MCP for testing, QA, and live voice demos."
---

# Browser Control

Automate a dedicated local Chrome browser instance connected via Playwright MCP or Chrome DevTools MCP.

## Safety rules
- Operate only on a dedicated automation Chrome profile, never a personal logged-in profile with banking, email, or production admin sessions.
- Never submit payments, delete production data, or send external messages without explicit confirmation.

## Steps
1. Navigate to the requested URL or inspect the active page in the connected browser.
2. Perform the requested clicks, form inputs, or checks step by step.
3. Capture any console errors, failed network requests, or UI defects.
4. Return a 2 to 3 sentence spoken summary of what happened and whether the flow passed.
