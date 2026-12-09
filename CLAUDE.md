# Henriksson Support – kontext för Claude

Kundtjänstplattform för Henriksson Storage (självförråd med drive-up-containrar, Sverige och UK, mål 1 000 anläggningar). Byggd ovanpå HubSpot Help Desk. **Målet: varje kund ska få svar direkt.** Allt i gränssnittet ska göra det snabbare att svara, enklare att förstå och renare att se på.

Produktägare: Isak Martinelle (isak.martinelle@henriksson.com). Skriv till honom på svenska, kort och rakt, ett steg i taget när han behöver göra något själv. Leverera hela filer, inte diffar.

## Läge just nu

| Del | Var | Status |
|---|---|---|
| `apps/web` | Sidan. Körs i dag som en artifact i claude.ai (prototyp) | I drift, används dagligen |
| `workers/send` | Henriksson Send – Cloudflare Worker (MCP-server + cron varje minut) | I drift, v4.1 |
| D1 `henriksson-support` | Databas: händelselogg, samtal, missade samtal, inställningar | I drift |

Prototypen använder claude.ai:s runtime (`window.claude.use("mcp" | "sample" | "db" | "user")`): HubSpot, Slack och Henriksson Send via användarens egna kopplingar, AI via `sample`, delad lagring via `db` (samlingar: kb, svarsbank, automations, triage, feedback, handled, claims, notes, drafts, autolog).

## Mål: riktigt system (nästa fas)

1. **support.henriksson.com** på Cloudflare Pages, byggt från `main`. Varje gren får en förhandsadress (testversion).
2. **Inloggning med Google, bara @henriksson.com** (OAuth-klient i Henrikssons Google Workspace eller Cloudflare Access).
3. **Allt via egen API** i `workers/send`: ersätt varje `window.claude`-anrop i sidan med `fetch("/api/...")`.
   - HubSpot med företagets service key (inte personliga kopplingar).
   - AI med Anthropic-nyckel (`ANTHROPIC_API_KEY`): Sonnet 5.5 för svar och sammanfattningar, Haiku 5.5 för sortering. Budget cirka 20 USD/mån, utgiftsgräns 50 USD.
   - Slack-påminnelser via Slack-app/webhook.
   - Flytta `db`-samlingarna till D1-tabeller.
4. Roller: agent, teamledare, admin. Därefter fakturor från app.henriksson.com (om API finns), kundnöjdhets-sms, sms vid missat samtal.

Bygg i små, testbara steg. Prototypen ska fungera tills den nya versionen är testad.

## Affärsregler (ändra inte utan att fråga)

- **Marknader:** SE och UK har samma funktioner. Öppet 06–22 lokal tid (Europe/Stockholm, Europe/London).
- **Svarstid** räknas bara 06–22. Mål 30 min, max 1 h.
- **SMS-avsändare** avgörs av mottagarens nummer: +46 → SE-numret, +44 → UK-numret.
- **Telefonnummer** matchas oavsett format (+46, 0046, 07…, mellanslag, bindestreck). Använd även `hs_searchable_calculated_phone_number` / `_mobile_number`.
- **Dubbletter:** finns flera kontakter med samma nummer, välj alltid den riktiga (namn, e-post, förråd) före en platshållare (namn = telefonnummer, ingen e-post). Slå aldrig ihop kontakter automatiskt – sammanslagning i HubSpot går inte att ångra.
- **Okänt nummer:** skapa kontakt med numret som namn. Bara tydliga nya förfrågningar blir lead och flyttas till "SE/UK – ej kund". En kund som ringer från annat nummer får aldrig märkas som ej kund – markera "Okänt nummer" så att någon kopplar rätt.
- **Säljsamtal och reklam:** kategori `salj`, stängs, ingen kontakt.
- **Betalning, skada, klagomål:** stängs aldrig automatiskt.
- **Troligen redan hanterat:** har vi pratat med kunden i telefon eller svarat i annan tråd efter kundens senaste meddelande, flyttas ärendet ur "Att svara" men försvinner inte.
- **Gamla obesvarade:** väntat mer än 30 dagar → egen grupp, räknas inte i svarstiden.
- **AI-utkast:** färdig text utan hakparenteser. Det som ska kollas eller göras skrivs efter raden `---ATT KOLLA---` och visas som checklista.

## HubSpot

- Portal `147265670`. Varje inkommande samtal skapar ett ärende.
- Samtalspipelines:
  - SE `4147234001` (ny `6114076868`, väntar på oss `6114076870`, stängd `6114076871`)
  - UK `t_7ca54131a87d3ef7ab48e003a2b8e6a3` (ny `4010734803`, pågår `4010734804`, stängd `4010734807`)
- Ej kund:
  - SE `3244783852` (ny `4444365023`, väntar på oss `4444365025`, stängd `4445716683`)
  - UK `3242450153` (ny `4445654247`, väntar på oss `4445654249`, stängd `4445654252`)
- Kunddata synkas från app.henriksson.com till kontaktfält: `storage_sites`, `storage_unit_ids`, `storage_subscriptions`, `storage_last_invoice_*`, `move_in_and_out_dates`, `first_movein_date`.
- Svar skickas som `A-30973180`.

## Teknik

- `workers/send/worker.js`:
  - MCP över JSON-RPC på `POST /mcp/<MCP_SECRET>`.
  - Cron varje minut: synkar samtal, kopplar kontakter, AI-kategoriserar och uppdaterar ärenden, hanterar missade samtal.
  - **Gratisplanen tillåter max 50 underanrop per körning** – behandla högst 4 samtal per körning.
- D1-schema i `workers/send/migrations/`. Händelseloggen `events` skrivs bara till, uppdateras aldrig.
- `apps/web/src/index.html` är en fil (HTML+CSS+JS). Bygg med `python3 scripts/build_web.py`, som lägger in logotypen och den engelska översättningen från `apps/web/i18n/en.py`.
- Gränssnitt: svenska som standard, engelska valbart. Nya texter läggs i `en.py` (exakt text eller regex). Kunders meddelanden översätts aldrig.

## Säkerhet

- Inga hemligheter i repot. Använd `.dev.vars` lokalt (ignoreras av git) och Cloudflare-hemligheter i drift.
- `MCP_SECRET`: bara bokstäver och siffror. Byt den när den har synts någonstans.
