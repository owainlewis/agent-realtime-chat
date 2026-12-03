---
name: email-triage
description: "Scan recent Gmail/email messages to find real people waiting for a reply, rank by urgency, and push a live Emails card to the UI."
---

# Email Triage

Find messages that genuinely need the user's attention or a reply using whatever email tool is available in this agent harness (Gmail MCP, `gmail` plugin CLI, or `gws`).

## Safety rules
- NEVER send an email, archive, or delete messages without explicit user confirmation.
- If asked to reply, create a draft or present the proposed reply text first.

## Steps
1. Search recent inbox messages (default: last 3 days, `in:inbox`, prioritizing unread or unanswered threads from real people).
2. Filter out newsletters, marketing blasts, automated receipts, and CI notifications unless the user asked for them.
3. Identify up to 6 emails that actually need a reply or decision, ranked by urgency (`high`, `medium`, `low`).
4. Write a live Emails card JSON file to `<Live Cards directory>/emails.json`:
   ```json
   {
     "id": "emails",
     "kind": "emails",
     "title": "Emails Needing Reply",
     "subtitle": "3 action items · last 3 days",
     "source": "Gmail",
     "accent": "amber",
     "items": [
       {
         "from": "Sender Name",
         "subject": "Email subject",
         "snippet": "One-sentence summary of what they are asking for",
         "time": "2h ago",
         "urgency": "high",
         "tag": "Reply today"
       }
     ],
     "actions": [
       {
         "label": "Draft top reply",
         "prompt": "Draft a concise reply to the most urgent email from Sender Name (save as draft only, do not send) and show the draft in a live note card."
       }
     ]
   }
   ```
5. Return a crisp 1 to 2 sentence spoken summary naming the top 1 to 2 people waiting on a reply.
