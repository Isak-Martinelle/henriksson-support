# Henriksson Support

Kundtjänstplattform för Henriksson Storage, byggd ovanpå HubSpot Help Desk. Samlar mejl, sms och samtal från Sverige och UK på ett ställe, med AI som skriver svarsförslag, sorterar samtal och påminner om uppföljning.

## Innehåll

- `apps/web` – gränssnittet (en HTML-fil). `python3 scripts/build_web.py` bygger `apps/web/dist/index.html`.
- `workers/send` – Henriksson Send, Cloudflare Worker som skickar mejl och sms, synkar samtal varje minut och loggar allt i D1.
- `CLAUDE.md` – arkitektur, affärsregler och beslut. Läs den först.

## Köra Henriksson Send lokalt

```bash
cd workers/send
npm i -g wrangler
wrangler dev            # kräver .dev.vars med HUBSPOT_TOKEN och MCP_SECRET
wrangler d1 migrations apply henriksson-support --remote   # nya tabeller
wrangler deploy
```
# Deployment trigger at Thu Dec 10 14:11:43 CET 2026
