---
name: visual-canvas
description: "Render a live interactive dark-mode dashboard, chart, diagram, table, or mockup in the Live Canvas panel beside the voice orb."
---

# Visual Canvas

Render a crisp visual artifact in the user's Live Canvas panel whenever a visual communicates faster than speech (Linear boards, charts, architecture diagrams, comparisons, or UI wireframes).

## Output target
Write a single, self-contained HTML file to `.ui/canvas.html` inside your working directory. The browser automatically renders it in a sandboxed panel beside the voice orb.

## Design rules
- Match the host app's dark aesthetic:
  - Background `#060911`, cards `#0f1523`, subtle border `rgba(148, 163, 184, 0.14)`, text `#f8fafc`, muted `#8b9bb4`.
  - Accents: cyan `#38bdf8`, emerald `#34d399`, violet `#a78bfa`, amber `#fbbf24`, red `#f87171`.
  - Font: `-apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif`, monospace for IDs and metrics.
- **Self-contained only:** Use inline CSS, inline SVG for charts/diagrams, and small vanilla JS for interactivity (filters, tabs, hover states). Do not rely on external CDN scripts.
- **Scannable in 3 seconds:** Big clear header, high-contrast KPI or status cards, clean spacing, generous padding (`20px`), responsive width (`100%`).
- **Keep spoken summary short:** After writing `.ui/canvas.html`, return a 1 to 2 sentence spoken takeaway for the voice assistant instead of reading the whole table or chart aloud.
