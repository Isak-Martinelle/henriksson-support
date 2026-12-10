// Henriksson Send v4.1 – MCP-server (Cloudflare Worker) för Henriksson Support.
// Skickar svar i HubSpot-trådar, sms via Twilio och mejl via Google Workspace, loggar allt
// i databasen (D1) och på kontakten i HubSpot, och bevakar missade samtal varje minut.
//
// Endpoint:  POST https://<din-worker>.workers.dev/mcp/<MCP_SECRET>
// Kopplingar (Settings → Bindings):  DB = D1-databasen henriksson-support
// Schemalagd körning (Settings → Triggers → Cron):  * * * * *   (varje minut)
// Hemligheter:
//   HUBSPOT_TOKEN            service key (conversations, contacts, tickets, calls läs)
//   MCP_SECRET               lång sträng med bara bokstäver och siffror, ingår i adressen
//   TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN   för sms
//   GOOGLE_SA_JSON           service account med domänomfattande delegering (gmail.send)
// Variabler:
//   (valfritt) Workers AI-koppling AI – kategoriserar samtal
//   DEFAULT_SENDER_ACTOR_ID  "A-<userId>" – HubSpot-användaren som svar skickas som
//   TWILIO_FROM_SE / TWILIO_FROM_UK  avsändarnummer per marknad (+46 → SE, +44 → UK)
//   SEND_AS_SE / SEND_AS_UK  mejladress som nya mejl skickas från per marknad

const HSC = "https://api.hubapi.com/conversations/v3/conversations";
const HSCRM = "https://api.hubapi.com/crm/v3/objects";
const HSV4 = "https://api.hubapi.com/crm/v4/objects";
const PROTOCOL = "2025-06-18";
const VERSION = "4.1.0";
const MISSED = new Set(["MISSED", "NO_ANSWER", "CANCELED", "BUSY"]);

/* ---- Standardinställningar per marknad (kan ändras via set_settings) ---- */
const DEFAULTS = {
  SE: { tz: "Europe/Stockholm", open: 6, close: 22, assignees: ["Isak"], reviewUrl: "", autoCloseCalls: true, createLeads: true,
    missedSms: { enabled: false, text: "Hej! Vi missade ditt samtal till Henriksson Storage. Vi ringer upp dig så snart vi kan – du kan också svara direkt på det här sms:et. /Henriksson Storage" } },
  UK: { tz: "Europe/London", open: 6, close: 22, assignees: ["Isak"], reviewUrl: "", autoCloseCalls: true, createLeads: true,
    missedSms: { enabled: false, text: "Hi! We missed your call to Henriksson Storage. We'll call you back as soon as we can – or simply reply to this text. /Henriksson Storage" } }
};

const TOOLS = [
  { name: "send_reply", description: "Svarar i en HubSpot Help Desk-tråd (mejl eller sms), i samma kanal som kunden skrev i. Ange ticketId eller threadId.",
    inputSchema: { type: "object", properties: { ticketId: { type: "string" }, threadId: { type: "string" }, text: { type: "string" }, senderActorId: { type: "string" }, contactId: { type: "string" }, market: { type: "string", enum: ["SE", "UK"] }, actor: { type: "string" } }, required: ["text"] } },
  { name: "send_sms", description: "Skickar ett nytt sms via Twilio (+46 från SE-numret, +44 från UK-numret) och loggar det på kontakten i HubSpot.",
    inputSchema: { type: "object", properties: { to: { type: "string", description: "E.164, t.ex. +46701234567" }, text: { type: "string" }, contactId: { type: "string" }, ticketId: { type: "string" }, market: { type: "string", enum: ["SE", "UK"] }, actor: { type: "string" } }, required: ["to", "text"] } },
  { name: "send_email", description: "Skickar ett nytt mejl från support-adressen via Google Workspace och loggar det på kontakten i HubSpot.",
    inputSchema: { type: "object", properties: { to: { type: "string" }, subject: { type: "string" }, text: { type: "string" }, contactId: { type: "string" }, ticketId: { type: "string" }, market: { type: "string", enum: ["SE", "UK"] }, actor: { type: "string" } }, required: ["to", "subject", "text"] } },
  { name: "close_thread", description: "Stänger en HubSpot-tråd (öppnas igen om kunden svarar). Ange ticketId eller threadId.",
    inputSchema: { type: "object", properties: { ticketId: { type: "string" }, threadId: { type: "string" }, contactId: { type: "string" }, market: { type: "string", enum: ["SE", "UK"] }, reason: { type: "string" }, actor: { type: "string" } } } },
  { name: "missed_calls", description: "Listar missade samtal (ring tillbaka-listan) med sms-status och ansvarig.",
    inputSchema: { type: "object", properties: { status: { type: "string", enum: ["open", "done", "all"] }, market: { type: "string", enum: ["SE", "UK"] }, limit: { type: "number" } } } },
  { name: "update_missed_call", description: "Uppdaterar ett missat samtal: ansvarig och/eller status (open/done).",
    inputSchema: { type: "object", properties: { callId: { type: "string" }, assignee: { type: "string" }, status: { type: "string", enum: ["open", "done"] }, note: { type: "string" }, actor: { type: "string" } }, required: ["callId"] } },
  { name: "check_missed_calls", description: "Kör samtalskontrollen direkt: loggar, kategoriserar och kopplar samtal, hanterar missade samtal (körs annars varje minut).",
    inputSchema: { type: "object", properties: {} } },
  { name: "calls", description: "Söker i samtalsloggen: nummer, text, kategori, marknad, riktning, kräver åtgärd, nya leads.",
    inputSchema: { type: "object", properties: { q: { type: "string" }, category: { type: "string" }, market: { type: "string", enum: ["SE", "UK"] }, direction: { type: "string", enum: ["INBOUND", "OUTBOUND"] }, needsAction: { type: "boolean" }, newLeads: { type: "boolean" }, since: { type: "string" }, limit: { type: "number" } } } },
  { name: "call_done", description: "Markerar ett samtal som klart: stänger samtalets ärende i HubSpot och tar bort det från ring tillbaka.",
    inputSchema: { type: "object", properties: { callId: { type: "string" }, note: { type: "string" }, actor: { type: "string" } }, required: ["callId"] } },
  { name: "relink_call", description: "Kopplar ett samtal (och dess ärende) till rätt kontakt, t.ex. när en kund ringt från ett annat nummer. Tar bort kopplingen till platshållarkontakten.",
    inputSchema: { type: "object", properties: { callId: { type: "string" }, contactId: { type: "string" }, actor: { type: "string" } }, required: ["callId", "contactId"] } },
  { name: "contacts_by_phone", description: "Hittar alla kontakter med ett telefonnummer oavsett format, bästa (riktiga) först. Visar dubbletter.",
    inputSchema: { type: "object", properties: { phone: { type: "string" } }, required: ["phone"] } },
  { name: "get_settings", description: "Hämtar inställningar för en marknad (öppettider, tidszon, sms vid missat samtal, ansvariga, recensionslänk).",
    inputSchema: { type: "object", properties: { market: { type: "string", enum: ["SE", "UK"] } }, required: ["market"] } },
  { name: "set_settings", description: "Ändrar inställningar för en marknad. Skicka bara de fält som ska ändras.",
    inputSchema: { type: "object", properties: { market: { type: "string", enum: ["SE", "UK"] }, settings: { type: "object" }, actor: { type: "string" } }, required: ["market", "settings"] } },
  { name: "log_event", description: "Sparar en händelse i loggen (t.ex. ta ärende, AI-utkast använt, anteckning, kategori ändrad).",
    inputSchema: { type: "object", properties: { type: { type: "string" }, actor: { type: "string" }, market: { type: "string" }, channel: { type: "string" }, contactId: { type: "string" }, ticketId: { type: "string" }, threadId: { type: "string" }, callId: { type: "string" }, payload: { type: "object" } }, required: ["type"] } },
  { name: "events", description: "Läser loggen, filtrerat på kontakt, ärende, typ eller tid.",
    inputSchema: { type: "object", properties: { contactId: { type: "string" }, ticketId: { type: "string" }, type: { type: "string" }, since: { type: "string", description: "ISO-datum" }, limit: { type: "number" } } } },
  { name: "stats", description: "Antal händelser per typ och marknad sedan ett datum.",
    inputSchema: { type: "object", properties: { since: { type: "string", description: "ISO-datum" } } } }
];

/* ---- Hjälpare ---- */
async function api(env, url, init = {}) {
  const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${env.HUBSPOT_TOKEN}`, "Content-Type": "application/json", ...(init.headers || {}) } });
  const body = await res.text(); let json = null; try { json = body ? JSON.parse(body) : null; } catch {}
  if (!res.ok) throw new Error(`HubSpot ${res.status}: ${(json && json.message) || body.slice(0, 300)}`);
  return json;
}
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const checkText = t => { t = String(t || "").trim(); if (!t) throw new Error("Texten är tom."); if (/\[(KONTROLLERA|ÅTGÄRD):/.test(t)) throw new Error("Texten innehåller [KONTROLLERA]/[ÅTGÄRD]."); return t; };
const nowIso = () => new Date().toISOString();
const normPhone = p => { let n = String(p || "").replace(/[^\d+]/g, ""); if (n.startsWith("00")) n = "+" + n.slice(2); else if (/^0\d{6,}$/.test(n)) n = "+46" + n.slice(1); return n; };
const marketOf = (num, fallback) => num.startsWith("+44") ? "UK" : num.startsWith("+46") ? "SE" : (fallback === "UK" ? "UK" : "SE");
const localHour = (tz, d = new Date()) => parseInt(new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", hourCycle: "h23" }).format(d), 10);
const inHours = (s, d) => { const h = localHour(s.tz, d); return h >= s.open && h < s.close; };

/* ---- Databas ---- */
async function logEvent(env, e) {
  if (!env.DB) return;
  try {
    await env.DB.prepare("INSERT INTO events (actor, type, market, channel, contact_id, ticket_id, thread_id, call_id, payload) VALUES (?,?,?,?,?,?,?,?,?)")
      .bind(e.actor || null, e.type, e.market || null, e.channel || null, e.contactId ? String(e.contactId) : null, e.ticketId ? String(e.ticketId) : null,
        e.threadId ? String(e.threadId) : null, e.callId ? String(e.callId) : null, e.payload ? JSON.stringify(e.payload) : null).run();
  } catch {}
}
const needDb = env => { if (!env.DB) throw new Error("Databasen är inte kopplad (binding DB saknas)."); return env.DB; };
async function stateGet(env, key) { const r = await needDb(env).prepare("SELECT value FROM state WHERE key=?").bind(key).first(); return r ? r.value : null; }
async function stateSet(env, key, value) { await needDb(env).prepare("INSERT INTO state (key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").bind(key, String(value), nowIso()).run(); }
async function getSettings(env, market) {
  const m = market === "UK" ? "UK" : "SE", d = DEFAULTS[m];
  let stored = {};
  if (env.DB) { const r = await env.DB.prepare("SELECT value FROM settings WHERE key=?").bind("market:" + m).first(); if (r) try { stored = JSON.parse(r.value); } catch {} }
  return { ...d, ...stored, market: m, missedSms: { ...d.missedSms, ...(stored.missedSms || {}) } };
}
async function setSettings(env, { market, settings, actor }) {
  const m = market === "UK" ? "UK" : "SE", cur = await getSettings(env, m), s = settings || {};
  const next = { ...cur, ...s, missedSms: { ...cur.missedSms, ...(s.missedSms || {}) } }; delete next.market;
  if (!Array.isArray(next.assignees) || !next.assignees.length) throw new Error("Minst en ansvarig krävs.");
  if (!(next.open >= 0 && next.close <= 24 && next.open < next.close)) throw new Error("Ogiltiga öppettider.");
  await needDb(env).prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at, updated_by=excluded.updated_by")
    .bind("market:" + m, JSON.stringify(next), nowIso(), actor || null).run();
  await logEvent(env, { type: "settings_changed", actor, market: m, payload: s });
  return { ok: true, market: m, settings: { ...next, market: m } };
}

/* ---- HubSpot-trådar ---- */
async function resolveThreads(env, { ticketId, threadId }) {
  const out = [];
  if (ticketId) { const r = await api(env, `${HSC}/threads?associatedTicketId=${encodeURIComponent(ticketId)}`); for (const t of (r && r.results) || []) out.push(String(t.id)); }
  if (threadId && !out.includes(String(threadId))) out.push(String(threadId));
  if (!out.length) throw new Error("Ange ticketId eller threadId.");
  return out;
}
async function allMessages(env, threadId) {
  const msgs = []; let after = "";
  for (let i = 0; i < 10; i++) {
    const r = await api(env, `${HSC}/threads/${encodeURIComponent(threadId)}/messages?limit=100${after ? "&after=" + encodeURIComponent(after) : ""}`);
    msgs.push(...((r && r.results) || []).filter(m => m.type === "MESSAGE"));
    after = r && r.paging && r.paging.next && r.paging.next.after; if (!after) break;
  }
  return msgs.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
}
async function sendReply(env, args) {
  const text = checkText(args.text), sender = args.senderActorId || env.DEFAULT_SENDER_ACTOR_ID;
  if (!sender) throw new Error("Ingen avsändare: sätt DEFAULT_SENDER_ACTOR_ID.");
  let lastErr = null;
  for (const threadId of await resolveThreads(env, args)) {
    try {
      const msgs = await allMessages(env, threadId);
      const inbound = [...msgs].reverse().find(m => m.direction === "INCOMING" || (m.senders || []).some(s => String(s.actorId || "").startsWith("V-")));
      if (!inbound) { lastErr = new Error(`Tråd ${threadId}: inget meddelande från kunden.`); continue; }
      const from = (inbound.senders || [])[0] || {}, ids = from.deliveryIdentifier ? [from.deliveryIdentifier] : (from.deliveryIdentifiers || []);
      if (!ids.length) { lastErr = new Error(`Tråd ${threadId}: saknar kundens adress.`); continue; }
      const subject = inbound.subject ? (/^(re|sv|aw):/i.test(inbound.subject) ? inbound.subject : "Re: " + inbound.subject) : undefined;
      const body = { type: "MESSAGE", text, richText: "<div>" + esc(text).replace(/\n/g, "<br>") + "</div>", senderActorId: sender,
        channelId: String(inbound.channelId), channelAccountId: String(inbound.channelAccountId),
        recipients: [{ actorId: from.actorId, name: from.name, recipientField: "TO", deliveryIdentifiers: ids }], ...(subject ? { subject } : {}) };
      const sent = await api(env, `${HSC}/threads/${encodeURIComponent(threadId)}/messages`, { method: "POST", body: JSON.stringify(body) });
      const to = ids.map(i => i.value).join(", ");
      await logEvent(env, { type: "reply_sent", actor: args.actor, market: args.market, channel: ids[0] && /@/.test(ids[0].value) ? "email" : "sms", contactId: args.contactId, ticketId: args.ticketId, threadId, payload: { to, text, messageId: sent && sent.id } });
      return { ok: true, threadId, messageId: sent && sent.id, to };
    } catch (e) { lastErr = e; }
  }
  await logEvent(env, { type: "send_failed", actor: args.actor, ticketId: args.ticketId, threadId: args.threadId, payload: { error: String(lastErr && lastErr.message) } });
  throw lastErr || new Error("Kunde inte skicka.");
}
async function closeThread(env, args) {
  const closed = [];
  for (const threadId of await resolveThreads(env, args)) { await api(env, `${HSC}/threads/${encodeURIComponent(threadId)}`, { method: "PATCH", body: JSON.stringify({ status: "CLOSED" }) }); closed.push(threadId); }
  await logEvent(env, { type: "closed", actor: args.actor, market: args.market, contactId: args.contactId, ticketId: args.ticketId, threadId: closed.join(","), payload: { reason: args.reason || null } });
  return { ok: true, closed };
}

/* ---- Logga på kontakten i HubSpot ---- */
async function logOnContact(env, contactId, kind, payload) {
  if (!contactId || !env.HUBSPOT_TOKEN) return null;
  try {
    if (kind === "sms") {
      const r = await api(env, `${HSCRM}/communications`, { method: "POST", body: JSON.stringify({
        properties: { hs_communication_channel_type: "SMS", hs_communication_logged_from: "CRM", hs_communication_body: payload.text, hs_timestamp: nowIso() },
        associations: [{ to: { id: String(contactId) }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 81 }] }] }) });
      return r && r.id;
    }
    const r = await api(env, `${HSCRM}/emails`, { method: "POST", body: JSON.stringify({
      properties: { hs_timestamp: nowIso(), hs_email_direction: "EMAIL", hs_email_status: "SENT", hs_email_subject: payload.subject, hs_email_text: payload.text, hs_email_headers: JSON.stringify({ from: { email: payload.from }, to: [{ email: payload.to }] }) },
      associations: [{ to: { id: String(contactId) }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 198 }] }] }) });
    return r && r.id;
  } catch { return null; }
}

/* ---- Twilio ---- */
async function sendSms(env, args) {
  const text = checkText(args.text), to = normPhone(args.to);
  if (!/^\+\d{8,15}$/.test(to)) throw new Error("Ogiltigt nummer: " + args.to);
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) throw new Error("Twilio är inte konfigurerat (TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN).");
  // Mottagarens nummer avgör alltid: +44 → UK-numret, +46 → SE-numret. Annars marknaden som skickats med.
  const market = marketOf(to, args.market), from = market === "UK" ? env.TWILIO_FROM_UK : env.TWILIO_FROM_SE;
  if (!from) throw new Error(`Inget avsändarnummer för ${market} (TWILIO_FROM_${market}).`);
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: "POST", headers: { Authorization: "Basic " + btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ To: to, From: from, Body: text }) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) { await logEvent(env, { type: "send_failed", actor: args.actor, market, channel: "sms", contactId: args.contactId, payload: { to, error: j.message || res.status } }); throw new Error(`Twilio ${res.status}: ${j.message || "fel"}`); }
  const logged = await logOnContact(env, args.contactId, "sms", { text });
  await logEvent(env, { type: args.eventType || "sms_sent", actor: args.actor, market, channel: "sms", contactId: args.contactId, ticketId: args.ticketId, callId: args.callId, payload: { to, from, text, sid: j.sid } });
  return { ok: true, sid: j.sid, to, from, market, logged: !!logged };
}

/* ---- Google Workspace (domänomfattande delegering) ---- */
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64uStr = s => b64u(new TextEncoder().encode(s));
async function googleToken(env, subject) {
  const sa = JSON.parse(env.GOOGLE_SA_JSON), now = Math.floor(Date.now() / 1000);
  const head = b64uStr(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64uStr(JSON.stringify({ iss: sa.client_email, sub: subject, scope: "https://www.googleapis.com/auth/gmail.send", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(pem), c => c.charCodeAt(0)), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${claim}`));
  const res = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${claim}.${b64u(sig)}` }) });
  const j = await res.json(); if (!res.ok) throw new Error("Google-inloggning misslyckades: " + (j.error_description || j.error));
  return j.access_token;
}
async function sendEmail(env, args) {
  const text = checkText(args.text), to = String(args.to || "").trim(), subject = String(args.subject || "").trim() || "Henriksson Storage";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new Error("Ogiltig mejladress.");
  if (!env.GOOGLE_SA_JSON) throw new Error("Google Workspace är inte konfigurerat (GOOGLE_SA_JSON).");
  const market = args.market === "UK" ? "UK" : "SE", from = (market === "UK" ? env.SEND_AS_UK : env.SEND_AS_SE) || env.SEND_AS_SE;
  if (!from) throw new Error("Ingen avsändaradress (SEND_AS_SE).");
  const token = await googleToken(env, from);
  const mime = [`From: Henriksson Storage <${from}>`, `To: ${to}`, `Subject: =?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(subject)))}?=`, "MIME-Version: 1.0", 'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: 8bit", "", text].join("\r\n");
  const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/${encodeURIComponent(from)}/messages/send`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ raw: b64uStr(mime) }) });
  const j = await res.json().catch(() => ({})); if (!res.ok) throw new Error(`Gmail ${res.status}: ${(j.error && j.error.message) || "fel"}`);
  const logged = await logOnContact(env, args.contactId, "email", { text, subject, from, to });
  await logEvent(env, { type: "email_sent", actor: args.actor, market, channel: "email", contactId: args.contactId, ticketId: args.ticketId, payload: { to, from, subject, text, id: j.id } });
  return { ok: true, id: j.id, from, to, logged: !!logged };
}

/* ---- Missade samtal: körs varje minut ---- */
async function callContact(env, callId) {
  try { const r = await api(env, `${HSV4}/calls/${encodeURIComponent(callId)}/associations/contacts`); const a = (r && r.results) || []; return a.length ? String(a[0].toObjectId) : null; } catch { return null; }
}
async function nextAssignee(env, s) {
  const key = "rr:" + s.market, i = parseInt((await stateGet(env, key)) || "0", 10) || 0;
  await stateSet(env, key, (i + 1) % s.assignees.length);
  return s.assignees[i % s.assignees.length];
}
async function smsForMissed(env, mc) {
  const db = needDb(env), s = await getSettings(env, mc.market);
  const mark = (status, extra = {}) => db.prepare("UPDATE missed_calls SET sms_status=?, sms_sent_at=COALESCE(?, sms_sent_at) WHERE call_id=?").bind(status, extra.sentAt || null, mc.call_id).run();
  if (!s.missedSms.enabled) return mark("off");
  if (!/^\+\d{8,15}$/.test(mc.from_number || "")) return mark("no_number");
  const since = new Date(Date.now() - 24 * 3600e3).toISOString();
  const dup = await db.prepare("SELECT 1 FROM missed_calls WHERE from_number=? AND sms_sent_at>? AND call_id<>? LIMIT 1").bind(mc.from_number, since, mc.call_id).first();
  if (dup) return mark("dup_24h");
  if (!inHours(s)) return mark("queued");
  try {
    await sendSms(env, { to: mc.from_number, text: s.missedSms.text, contactId: mc.contact_id, market: mc.market, actor: "system", callId: mc.call_id, eventType: "missed_call_sms" });
    return mark("sent", { sentAt: nowIso() });
  } catch (e) { return mark("error: " + String(e.message || e).slice(0, 180)); }
}
const CALL_PIPES = {
  SE: { pipeline: "4147234001", open: "6114076868", us: "6114076870", closed: "6114076871" },
  UK: { pipeline: "t_7ca54131a87d3ef7ab48e003a2b8e6a3", open: "4010734803", us: "4010734804", closed: "4010734807" }
};
const PROSPECT_PIPES = {
  SE: { pipeline: "3244783852", open: "4444365023", us: "4444365025", closed: "4445716683" },
  UK: { pipeline: "3242450153", open: "4445654247", us: "4445654249", closed: "4445654252" }
};
const CATS = { salj: "Säljsamtal & reklam", uppsagning: "Uppsägning & utflytt", betalning: "Betalning & faktura", atkomst: "Åtkomst & hitta förråd", bokning: "Bokning & ändring", offert: "Pris & förfrågan", skada: "Skada & stöld", klagomal: "Klagomål", ovrigt: "Övrigt" };
const CAT2T = { salj: "GENERAL_INQUIRY", uppsagning: "Images emptied storage", betalning: "BILLING_ISSUE", atkomst: "access_codes", bokning: "booking_movein", offert: "sales_inquiry", skada: "unit_facility", klagomal: "GENERAL_INQUIRY", ovrigt: "GENERAL_INQUIRY" };
const CALLPROPS = ["hs_call_status", "hs_call_direction", "hs_call_from_number", "hs_call_to_number", "hs_timestamp", "hs_lastmodifieddate", "hs_call_duration", "hs_call_title", "hs_ai_summary_short", "hs_call_summary", "hs_call_body", "hubspot_owner_id"];
const FINAL = new Set(["COMPLETED", "MISSED", "NO_ANSWER", "CANCELED", "BUSY", "FAILED"]);
const stripHtml = h => String(h || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const phoneVariants = n => { const v = new Set([n]); if (n.startsWith("+46")) { v.add("0" + n.slice(3)); v.add(n.slice(1)); v.add("0046" + n.slice(3)); } if (n.startsWith("+44")) { v.add("0" + n.slice(3)); v.add(n.slice(1)); } return [...v]; };
async function assoc(env, from, fromId, to) { try { const r = await api(env, `${HSV4}/${from}/${encodeURIComponent(fromId)}/associations/${to}`); return ((r && r.results) || []).map(a => String(a.toObjectId)); } catch { return []; } }
async function link(env, from, fromId, to, toId) { try { await api(env, `${HSV4}/${from}/${encodeURIComponent(fromId)}/associations/default/${to}/${encodeURIComponent(toId)}`, { method: "PUT" }); return true; } catch { return false; } }
const looksLikeNumber = v => /^[+\d][\d\s()-]{5,}$/.test(String(v || "").trim());
const isPlaceholder = p => !p.email && !p.lastname && (!p.firstname || looksLikeNumber(p.firstname) || /^ny uppringare$/i.test(p.firstname));
const contactScore = p => (p.email ? 4 : 0) + (p.lastname ? 2 : 0) + (p.firstname && !looksLikeNumber(p.firstname) ? 2 : 0) + (p.storage_sites ? 4 : 0);
async function findContacts(env, num) {
  const vals = phoneVariants(num), nat = num.replace(/^\+(46|44)/, "");
  const props = ["firstname", "lastname", "email", "phone", "mobilephone", "storage_sites"];
  const q = groups => api(env, `${HSCRM}/contacts/search`, { method: "POST", body: JSON.stringify({ filterGroups: groups, properties: props, limit: 10 }) }).then(r => (r && r.results) || []).catch(() => []);
  const a = await q([{ filters: [{ propertyName: "phone", operator: "IN", values: vals }] }, { filters: [{ propertyName: "mobilephone", operator: "IN", values: vals }] }]);
  const b = nat.length >= 7 ? await q([{ filters: [{ propertyName: "hs_searchable_calculated_phone_number", operator: "EQ", value: nat }] }, { filters: [{ propertyName: "hs_searchable_calculated_mobile_number", operator: "EQ", value: nat }] }]) : [];
  const seen = new Map(); [...a, ...b].forEach(c => seen.set(String(c.id), c.properties || {}));
  return [...seen].map(([id, p]) => ({ id, p })).sort((x, y) => contactScore(y.p) - contactScore(x.p));
}
async function bestContact(env, num) { const all = await findContacts(env, num); return all.length ? all[0] : null; }
async function findContact(env, num) { const b = await bestContact(env, num); return b ? b.id : null; }
async function findContactOld(env, num) {
  const vals = phoneVariants(num);
  const r = await api(env, `${HSCRM}/contacts/search`, { method: "POST", body: JSON.stringify({ filterGroups: [{ filters: [{ propertyName: "phone", operator: "IN", values: vals }] }, { filters: [{ propertyName: "mobilephone", operator: "IN", values: vals }] }], properties: ["firstname", "lastname"], limit: 2 }) });
  const res = (r && r.results) || []; return res.length ? String(res[0].id) : null;
}
async function classify(env, text, direction) {
  if (!env.AI || !text) return null;
  const prompt = `Du kategoriserar telefonsamtal till Henriksson Storage (självförråd i Sverige och UK). Svara ENBART med JSON: {"cat":"...","summary":"...","action":true|false,"customer":"yes|no|unknown","name":"..."}.
cat är exakt en av: salj (någon som säljer något till oss, reklam, leverantör, telefonförsäljning, enkäter), uppsagning (säga upp/flytta ut), betalning (faktura/dragning/återbetalning), atkomst (kod/lås/hitta förrådet), bokning (ny bokning/byta förråd/ändra datum), offert (pris eller tillgänglighet från icke-kund), skada (stöld/skada/försäkring), klagomal (arg eller missnöjd kund), ovrigt.
summary: max 8 ord på svenska, vad samtalet gällde.
action: true om vi lovat att återkomma, något ska kontrolleras/ändras eller kunden väntar på oss. false om frågan löstes i samtalet.
customer: "yes" om personen redan hyr förråd hos oss (pratar om sitt förråd, sin kod, faktura, uppsägning), "no" om det tydligt är en ny person som frågar om pris/lediga förråd/vill boka sitt första, annars "unknown".
name: uppringarens för- och efternamn om det nämns, annars "".
Samtalet var ${direction === "OUTBOUND" ? "utgående" : "inkommande"}. Sammanfattning från HubSpot:
"""${text.slice(0, 2500)}"""`;
  try {
    const out = await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", { messages: [{ role: "user", content: prompt }], max_tokens: 200, temperature: 0 });
    const raw = typeof out === "string" ? out : (out && (out.response || (out.result && out.result.response))) || "";
    const j = JSON.parse((typeof raw === "string" ? raw : JSON.stringify(raw)).match(/\{[\s\S]*\}/)[0]);
    const cat = CATS[j.cat] ? j.cat : "ovrigt";
    const action = cat === "salj" ? false : ["betalning", "klagomal", "skada"].includes(cat) ? true : !!j.action;
    return { cat, summary: String(j.summary || "").slice(0, 90), action, customer: cat === "salj" ? "vendor" : ["yes", "no"].includes(j.customer) ? j.customer : "unknown", name: String(j.name || "").trim().slice(0, 60) };
  } catch { return null; }
}
async function processCall(env, row) {
  const db = needDb(env), s = await getSettings(env, row.market), isMissed = MISSED.has(row.status) && row.direction === "INBOUND";
  const age = Date.now() - new Date(row.ts).getTime(), upd = {};
  // 1. Kontakt via nummer: HubSpot-koppling → tidigare samtal → telefon/mobil i HubSpot
  let contactId = row.contact_id || (await assoc(env, "calls", row.call_id, "contacts"))[0] || null, newLead = 0, match = row.match || (contactId ? "linked" : null);
  // HubSpot kan ha kopplat samtalet till en platshållare (namn = telefonnummer). Finns en riktig kund med samma nummer: byt.
  if (contactId && /^\+\d{8,15}$/.test(row.number || "")) {
    const best = await bestContact(env, row.number).catch(() => null);
    if (best && best.id !== contactId && !isPlaceholder(best.p)) {
      const cur = await api(env, `${HSCRM}/contacts/${contactId}?properties=firstname,lastname,email`).catch(() => null);
      if (cur && isPlaceholder(cur.properties || {})) {
        await link(env, "calls", row.call_id, "contacts", best.id);
        try { await api(env, `${HSV4}/calls/${encodeURIComponent(row.call_id)}/associations/contacts/${contactId}`, { method: "DELETE" }); } catch {}
        await logEvent(env, { type: "call_relinked", actor: "system", market: row.market, channel: "phone", contactId: best.id, callId: row.call_id, payload: { from: contactId, reason: "placeholder" } });
        contactId = best.id; match = "phone";
      }
    }
  }
  if (!contactId && /^\+\d{8,15}$/.test(row.number || "")) {
    const known = await db.prepare("SELECT contact_id, match FROM calls WHERE number=? AND contact_id IS NOT NULL AND call_id<>? ORDER BY ts DESC LIMIT 1").bind(row.number, row.call_id).first();
    contactId = known && known.contact_id; if (contactId) match = ["new_unknown", "new_prospect"].includes(known.match) ? known.match : "known_number";
    if (!contactId) { contactId = await findContact(env, row.number).catch(() => null); if (contactId) match = "phone"; }
    if (contactId) await link(env, "calls", row.call_id, "contacts", contactId);
  }
  // 2. Ärende (HubSpot skapar ett per inkommande samtal)
  let ticketId = row.ticket_id || (await assoc(env, "calls", row.call_id, "tickets"))[0] || null;
  if (ticketId && contactId) { const tc = await assoc(env, "tickets", ticketId, "contacts"); if (!tc.includes(contactId)) await link(env, "tickets", ticketId, "contacts", contactId); }
  // 3. AI-kategori (väntar upp till 45 min på HubSpots sammanfattning)
  const text = row.text || "";
  let ai = null;
  if (isMissed) ai = { cat: null, summary: "Missat samtal", action: true };
  else if (row.status === "COMPLETED") {
    if (!text && age < 45 * 60e3) { await db.prepare("UPDATE calls SET attempts=attempts+1, contact_id=?, ticket_id=?, is_new_lead=MAX(is_new_lead,?) WHERE call_id=?").bind(contactId, ticketId, newLead, row.call_id).run(); return { waiting: true }; }
    ai = text ? await classify(env, text, row.direction) : { cat: "ovrigt", summary: row.duration > 0 ? "Samtal utan sammanfattning" : "Kort samtal", action: false };
    if (!ai && env.AI && age < 45 * 60e3) { await db.prepare("UPDATE calls SET attempts=attempts+1 WHERE call_id=?").bind(row.call_id).run(); return { waiting: true }; }
    if (!ai) ai = { cat: "ovrigt", summary: "", action: false };
  } else ai = { cat: null, summary: row.status === "FAILED" ? "Samtalet gick inte fram" : "Ej besvarat", action: false };
  // 3b. Okänt nummer: kund från annat nummer (namn i samtalet) eller ny person
  if (!contactId && /^\+\d{8,15}$/.test(row.number || "") && row.direction === "INBOUND" && s.createLeads !== false && ai.cat !== "salj") {
    if (ai.name && ai.name.includes(" ")) {
      const r = await api(env, `${HSCRM}/contacts/search`, { method: "POST", body: JSON.stringify({ query: ai.name, properties: ["firstname", "lastname"], limit: 3 }) }).catch(() => null);
      const hits = ((r && r.results) || []).filter(c => `${(c.properties || {}).firstname || ""} ${(c.properties || {}).lastname || ""}`.trim().toLowerCase() === ai.name.toLowerCase());
      if (hits.length === 1) { contactId = String(hits[0].id); match = "name"; }
    }
    if (!contactId) {
      const props = { phone: row.number, firstname: row.number, ...(ai.customer === "no" ? { lifecyclestage: "lead", hs_lead_status: "NEW" } : {}) };
      const c = await api(env, `${HSCRM}/contacts`, { method: "POST", body: JSON.stringify({ properties: props }) }).catch(() => null);
      if (c && c.id) { contactId = String(c.id); newLead = 1; match = ai.customer === "no" ? "new_prospect" : "new_unknown"; await logEvent(env, { type: "contact_created", actor: "system", market: row.market, channel: "phone", contactId, callId: row.call_id, payload: { number: row.number, customer: ai.customer } }); }
    }
    if (contactId) await link(env, "calls", row.call_id, "contacts", contactId);
    if (contactId && ticketId) await link(env, "tickets", ticketId, "contacts", contactId);
    // Säger att den är kund men vi hittar den inte → någon måste koppla rätt
    if (match === "new_unknown" && ai.customer === "yes") ai.action = true;
  }
  // 4. Uppdatera ärendet: rubrik, kategori, status
  const pipe = CALL_PIPES[row.market];
  if (ticketId) {
    try {
      const t = await api(env, `${HSCRM}/tickets/${ticketId}?properties=hs_pipeline,hs_pipeline_stage,subject`);
      const tp = (t && t.properties) || {}, P = Object.values(CALL_PIPES).find(p => p.pipeline === tp.hs_pipeline);
      if (P) {
        const props = { subject: `${ai.cat ? CATS[ai.cat] : (isMissed ? "Missat samtal" : "Samtal")}${ai.summary && ai.summary !== "Missat samtal" ? " – " + ai.summary : ""}` };
        if (ai.cat) props.hs_ticket_category = CAT2T[ai.cat];
        const isOpen = [P.open, P.us].includes(tp.hs_pipeline_stage);
        if (match === "new_prospect" && PROSPECT_PIPES[row.market]) { const Q = PROSPECT_PIPES[row.market]; props.hs_pipeline = Q.pipeline; props.hs_pipeline_stage = ai.action ? Q.us : Q.open; upd.movedTo = "ej kund"; }
        else if (isOpen && ai.cat === "salj") props.hs_pipeline_stage = P.closed;
        else if (isOpen) props.hs_pipeline_stage = ai.action ? P.us : (s.autoCloseCalls !== false && row.status === "COMPLETED" ? P.closed : tp.hs_pipeline_stage);
        await api(env, `${HSCRM}/tickets/${ticketId}`, { method: "PATCH", body: JSON.stringify({ properties: props }) });
        upd.stage = props.hs_pipeline_stage;
      }
    } catch (e) { upd.ticketError = String(e.message || e).slice(0, 160); }
  } else if (ai.action && pipe && contactId) {
    const t = await api(env, `${HSCRM}/tickets`, { method: "POST", body: JSON.stringify({ properties: { subject: `${ai.cat ? CATS[ai.cat] : "Samtal"} – ${ai.summary || "följ upp"}`, hs_pipeline: pipe.pipeline, hs_pipeline_stage: pipe.us, ...(ai.cat ? { hs_ticket_category: CAT2T[ai.cat] } : {}) } }) }).catch(() => null);
    if (t && t.id) { ticketId = String(t.id); await link(env, "tickets", ticketId, "contacts", contactId); await link(env, "tickets", ticketId, "calls", row.call_id); upd.ticketCreated = true; }
  }
  await db.prepare("UPDATE calls SET contact_id=?, ticket_id=?, is_new_lead=MAX(is_new_lead,?), match=?, caller_name=?, customer=?, category=?, summary=?, needs_action=?, processed_at=?, attempts=attempts+1 WHERE call_id=?")
    .bind(contactId, ticketId, newLead, match, ai.name || null, ai.customer || null, ai.cat, ai.summary, ai.action ? 1 : 0, nowIso(), row.call_id).run();
  await logEvent(env, { type: "call_logged", actor: "system", market: row.market, channel: "phone", contactId, ticketId, callId: row.call_id, payload: { direction: row.direction, status: row.status, match, customer: ai.customer, cat: ai.cat, summary: ai.summary, action: ai.action, newLead: !!newLead, ...upd } });
  return { contactId, ticketId, ...ai };
}
async function checkMissedCalls(env) {
  const db = needDb(env); if (!env.HUBSPOT_TOKEN) throw new Error("HUBSPOT_TOKEN saknas.");
  const started = nowIso(), cursor = (await stateGet(env, "calls_cursor")) || new Date(Date.now() - 10 * 60e3).toISOString();
  const sinceMs = new Date(cursor).getTime() - 2 * 60e3;
  const r = await api(env, `${HSCRM}/calls/search`, { method: "POST", body: JSON.stringify({
    filterGroups: [{ filters: [{ propertyName: "hs_lastmodifieddate", operator: "GTE", value: String(sinceMs) }, { propertyName: "hs_call_direction", operator: "IN", values: ["INBOUND", "OUTBOUND"] }] }],
    properties: CALLPROPS, sorts: [{ propertyName: "hs_lastmodifieddate", direction: "ASCENDING" }], limit: 100 }) });
  const calls = (r && r.results) || []; let found = 0, logged = 0;
  for (const c of calls) {
    const p = c.properties || {}, status = String(p.hs_call_status || "").toUpperCase(), dir = String(p.hs_call_direction || "").toUpperCase();
    const num = normPhone(dir === "INBOUND" ? p.hs_call_from_number : p.hs_call_to_number), line = normPhone(dir === "INBOUND" ? p.hs_call_to_number : p.hs_call_from_number);
    const market = marketOf(num, line.startsWith("+44") ? "UK" : "SE"), text = stripHtml(p.hs_ai_summary_short || p.hs_call_summary || p.hs_call_body || "");
    await db.prepare(`INSERT INTO calls (call_id, ts, direction, status, duration, number, line, market, owner_id, text, attempts) VALUES (?,?,?,?,?,?,?,?,?,?,0)
      ON CONFLICT(call_id) DO UPDATE SET status=excluded.status, duration=excluded.duration, text=excluded.text, owner_id=excluded.owner_id`)
      .bind(String(c.id), p.hs_timestamp || started, dir, status, +p.hs_call_duration || 0, num || null, line || null, market, p.hubspot_owner_id || null, text || null).run();
    if (dir === "INBOUND" && MISSED.has(status)) {
      const ins = await db.prepare("INSERT OR IGNORE INTO missed_calls (call_id, from_number, market, call_at, detected_at, status) VALUES (?,?,?,?,?, 'open')")
        .bind(String(c.id), num || null, market, p.hs_timestamp || started, started).run();
      if (ins.meta && ins.meta.changes) {
        found++;
        const s = await getSettings(env, market), contactId = await callContact(env, c.id), assignee = await nextAssignee(env, s);
        await db.prepare("UPDATE missed_calls SET contact_id=?, assignee=? WHERE call_id=?").bind(contactId, assignee, String(c.id)).run();
        await logEvent(env, { type: "missed_call", actor: "system", market, channel: "phone", contactId, callId: c.id, payload: { from: num, line, assignee } });
        await smsForMissed(env, { call_id: String(c.id), from_number: num, contact_id: contactId, market });
      }
    }
  }
  // Behandla samtal som är klara men inte loggade (nya + de som väntar på HubSpots sammanfattning)
  const todo = await db.prepare("SELECT * FROM calls WHERE processed_at IS NULL AND attempts<60 AND ts>? ORDER BY ts LIMIT 4").bind(new Date(Date.now() - 6 * 3600e3).toISOString()).all();
  for (const row of todo.results || []) {
    if (!FINAL.has(row.status)) continue;
    try { const out = await processCall(env, row); if (!out.waiting) logged++; }
    catch (e) { await db.prepare("UPDATE calls SET attempts=attempts+1, error=? WHERE call_id=?").bind(String(e.message || e).slice(0, 200), row.call_id).run(); }
  }
  // Missat samtal: koppla kontakt i efterhand
  await db.prepare("UPDATE missed_calls SET contact_id=(SELECT contact_id FROM calls WHERE calls.call_id=missed_calls.call_id) WHERE contact_id IS NULL AND EXISTS (SELECT 1 FROM calls WHERE calls.call_id=missed_calls.call_id AND contact_id IS NOT NULL)").run();
  // Sms som väntat på öppettider (samtal under natten) skickas när det öppnar.
  const queued = await db.prepare("SELECT * FROM missed_calls WHERE sms_status='queued' AND status='open' AND call_at>?").bind(new Date(Date.now() - 14 * 3600e3).toISOString()).all();
  let sentQueued = 0;
  for (const mc of queued.results || []) { if (inHours(await getSettings(env, mc.market))) { await smsForMissed(env, mc); sentQueued++; } }
  const last = calls.length === 100 ? (calls[calls.length - 1].properties || {}).hs_lastmodifieddate : started;
  await stateSet(env, "calls_cursor", last && /^\d+$/.test(last) ? new Date(+last).toISOString() : (last || started));
  await stateSet(env, "calls_last_run", JSON.stringify({ at: started, scanned: calls.length, newMissed: found, logged, sentQueued, ai: !!env.AI }));
  return { ok: true, scanned: calls.length, newMissed: found, logged, sentQueued, ai: !!env.AI };
}
async function listCalls(env, { q, category, market, direction, needsAction, newLeads, since, limit = 100 }) {
  const where = [], bind = [];
  if (q) { const n = normPhone(q); where.push("(number LIKE ? OR summary LIKE ? OR text LIKE ?)"); bind.push(`%${n.replace(/^\+/, "")}%`, `%${q}%`, `%${q}%`); }
  if (category) { where.push("category=?"); bind.push(category); }
  if (market) { where.push("market=?"); bind.push(market); }
  if (direction) { where.push("direction=?"); bind.push(direction); }
  if (needsAction) where.push("needs_action=1 AND (done_at IS NULL)");
  if (newLeads) where.push("is_new_lead=1");
  if (since) { where.push("ts>=?"); bind.push(since); }
  const rows = await needDb(env).prepare(`SELECT * FROM calls ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ts DESC LIMIT ?`).bind(...bind, Math.min(+limit || 100, 500)).all();
  return { ok: true, calls: rows.results || [] };
}
async function relinkCall(env, { callId, contactId, actor }) {
  if (!callId || !contactId) throw new Error("Ange callId och contactId.");
  const db = needDb(env), row = await db.prepare("SELECT * FROM calls WHERE call_id=?").bind(String(callId)).first();
  const old = (await assoc(env, "calls", callId, "contacts")).filter(id => id !== String(contactId));
  const ticketId = (row && row.ticket_id) || (await assoc(env, "calls", callId, "tickets"))[0] || null;
  await link(env, "calls", callId, "contacts", contactId); if (ticketId) await link(env, "tickets", ticketId, "contacts", contactId);
  for (const o of old) {
    try { await api(env, `${HSV4}/calls/${encodeURIComponent(callId)}/associations/contacts/${o}`, { method: "DELETE" }); } catch {}
    if (ticketId) try { await api(env, `${HSV4}/tickets/${encodeURIComponent(ticketId)}/associations/contacts/${o}`, { method: "DELETE" }); } catch {}
  }
  // Andra samtal från samma nummer som hamnat på platshållaren flyttas också
  if (row && row.number) await db.prepare("UPDATE calls SET contact_id=?, match='manual' WHERE number=? AND (contact_id IS NULL OR match IN ('new_unknown','new_prospect'))").bind(String(contactId), row.number).run();
  await db.prepare("UPDATE calls SET contact_id=?, match='manual' WHERE call_id=?").bind(String(contactId), String(callId)).run();
  await logEvent(env, { type: "call_relinked", actor, market: row && row.market, channel: "phone", contactId, ticketId, callId, payload: { from: old, number: row && row.number } });
  return { ok: true, contactId: String(contactId), removed: old, ticketId };
}
async function callDone(env, { callId, actor, note }) {
  const db = needDb(env), row = await db.prepare("SELECT * FROM calls WHERE call_id=?").bind(String(callId)).first();
  let closed = false;
  const ticketId = (row && row.ticket_id) || (await assoc(env, "calls", callId, "tickets"))[0];
  if (ticketId) {
    try {
      const t = await api(env, `${HSCRM}/tickets/${ticketId}?properties=hs_pipeline`), P = Object.values(CALL_PIPES).find(p => p.pipeline === ((t && t.properties) || {}).hs_pipeline);
      if (P) { await api(env, `${HSCRM}/tickets/${ticketId}`, { method: "PATCH", body: JSON.stringify({ properties: { hs_pipeline_stage: P.closed } }) }); closed = true; }
    } catch {}
  }
  if (row) await db.prepare("UPDATE calls SET done_at=?, done_by=? WHERE call_id=?").bind(nowIso(), actor || null, String(callId)).run();
  await db.prepare("UPDATE missed_calls SET status='done', done_at=?, done_by=? WHERE call_id=? AND status='open'").bind(nowIso(), actor || null, String(callId)).run();
  await logEvent(env, { type: "call_done", actor, market: row && row.market, channel: "phone", contactId: row && row.contact_id, ticketId, callId, payload: { note: note || null, ticketClosed: closed } });
  return { ok: true, ticketId: ticketId || null, ticketClosed: closed };
}
async function listMissed(env, { status = "open", market, limit = 100 }) {
  const where = [], bind = [];
  if (status !== "all") { where.push("status=?"); bind.push(status); }
  if (market) { where.push("market=?"); bind.push(market); }
  const rows = await needDb(env).prepare(`SELECT * FROM missed_calls ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY call_at DESC LIMIT ?`).bind(...bind, Math.min(+limit || 100, 500)).all();
  return { ok: true, lastRun: JSON.parse((await stateGet(env, "calls_last_run")) || "null"), calls: rows.results || [] };
}
async function updateMissed(env, { callId, assignee, status, note, actor }) {
  const db = needDb(env), row = await db.prepare("SELECT * FROM missed_calls WHERE call_id=?").bind(String(callId)).first();
  if (!row) throw new Error("Hittar inte samtalet " + callId);
  await db.prepare("UPDATE missed_calls SET assignee=COALESCE(?, assignee), status=COALESCE(?, status), done_at=CASE WHEN ?='done' THEN ? ELSE done_at END, done_by=CASE WHEN ?='done' THEN ? ELSE done_by END WHERE call_id=?")
    .bind(assignee || null, status || null, status || "", nowIso(), status || "", actor || null, String(callId)).run();
  await logEvent(env, { type: status === "done" ? "callback_done" : "callback_updated", actor, market: row.market, channel: "phone", contactId: row.contact_id, callId, payload: { assignee, status, note } });
  return { ok: true, call: await db.prepare("SELECT * FROM missed_calls WHERE call_id=?").bind(String(callId)).first() };
}

/* ---- Logg och statistik ---- */
async function logEventTool(env, a) {
  if (!/^[a-z_]{2,40}$/.test(a.type || "")) throw new Error("type ska vara gemener och understreck, t.ex. ticket_claimed.");
  await logEvent(env, a); return { ok: true };
}
async function readEvents(env, { contactId, ticketId, type, since, limit = 100 }) {
  const where = [], bind = [];
  if (contactId) { where.push("contact_id=?"); bind.push(String(contactId)); }
  if (ticketId) { where.push("ticket_id=?"); bind.push(String(ticketId)); }
  if (type) { where.push("type=?"); bind.push(type); }
  if (since) { where.push("ts>=?"); bind.push(since); }
  const rows = await needDb(env).prepare(`SELECT * FROM events ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`).bind(...bind, Math.min(+limit || 100, 500)).all();
  return { ok: true, events: (rows.results || []).map(e => ({ ...e, payload: e.payload ? JSON.parse(e.payload) : null })) };
}
async function stats(env, { since }) {
  const from = since || new Date(Date.now() - 7 * 864e5).toISOString();
  const rows = await needDb(env).prepare("SELECT type, market, COUNT(*) n FROM events WHERE ts>=? GROUP BY type, market ORDER BY n DESC").bind(from).all();
  const open = await needDb(env).prepare("SELECT market, COUNT(*) n FROM missed_calls WHERE status='open' GROUP BY market").all();
  return { ok: true, since: from, byType: rows.results || [], openCallbacks: open.results || [] };
}

/* ---- MCP ---- */
const rpc = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcErr = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
const RUN = {
  send_reply: sendReply, send_sms: sendSms, send_email: sendEmail, close_thread: closeThread,
  missed_calls: listMissed, update_missed_call: updateMissed, check_missed_calls: env => checkMissedCalls(env), calls: listCalls, call_done: callDone, relink_call: relinkCall, contacts_by_phone: async (env, a) => { const n = normPhone(a.phone); const all = await findContacts(env, n); return { ok: true, phone: n, contacts: all.map(c => ({ id: c.id, ...c.p, placeholder: isPlaceholder(c.p) })) }; },
  get_settings: (env, a) => getSettings(env, a.market).then(settings => ({ ok: true, settings })), set_settings: setSettings,
  log_event: logEventTool, events: readEvents, stats
};
async function handle(env, msg) {
  const { id, method, params } = msg;
  if (method === "initialize") return rpc(id, { protocolVersion: (params && params.protocolVersion) || PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "henriksson-send", version: VERSION } });
  if (method === "ping") return rpc(id, {});
  if (method === "tools/list") return rpc(id, { tools: TOOLS });
  if (method === "tools/call") {
    const fn = RUN[params && params.name]; if (!fn) return rpcErr(id, -32602, "Okänt verktyg: " + (params && params.name));
    try { const out = await fn(env, (params && params.arguments) || {}); return rpc(id, { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out, isError: false }); }
    catch (e) { return rpc(id, { content: [{ type: "text", text: String(e.message || e) }], isError: true }); }
  }
  if (id === undefined || id === null) return null;
  return rpcErr(id, -32601, "Okänd metod: " + method);
}

/* ---- API Handlers (REST gateway for mcp.callTool replacements) ---- */

// HubSpot API Handler - routes /api/hubspot/* requests to HubSpot tools
async function hubspotHandler(req, env, url, userEmail) {
  const path = url.pathname;
  const args = await req.json().catch(() => ({}));
  
  try {
    if (path === "/api/hubspot/search-conversations") {
      const r = await api(env, `${HSC}/conversations/search`, { 
        method: "POST", 
        body: JSON.stringify({
          limit: args.limit || 20,
          after: args.after,
          objectType: args.objectType,
          objectId: args.objectId,
          inboxId: args.inboxId,
          conversationChannelId: args.conversationChannelId,
          startTime: args.startTime
        })
      });
      return Response.json({ ok: true, payload: r });
    }
    
    if (path === "/api/hubspot/get-crm-objects") {
      const r = await api(env, `${HSCRM}/${args.objectType}`, {
        method: "GET",
        headers: { "Content-Type": "application/json" }
      });
      return Response.json({ ok: true, payload: r });
    }
    
    if (path === "/api/hubspot/search-crm-objects") {
      const r = await api(env, `${HSCRM}/${args.objectType}/search`, {
        method: "POST",
        body: JSON.stringify({
          filterGroups: args.filterGroups,
          sorts: args.sorts,
          limit: args.limit || 10,
          offset: args.offset,
          properties: args.properties,
          query: args.query
        })
      });
      return Response.json({ ok: true, payload: r });
    }
    
    if (path === "/api/hubspot/manage-crm-objects") {
      const r = await api(env, `${HSCRM}/${args.objectType}`, {
        method: "POST",
        body: JSON.stringify({
          inputs: args.createRequest?.objects || args.updateRequest?.objects || []
        })
      });
      return Response.json({ ok: true, payload: r });
    }
    
    return Response.json({ error: "Unknown HubSpot method" }, { status: 400 });
  } catch (e) {
    return Response.json({ error: String(e.message || e) }, { status: 500 });
  }
}

// Send API Handler - routes /api/send/* requests to send tools
async function sendHandler(req, env, url, userEmail) {
  const path = url.pathname;
  const args = await req.json().catch(() => ({}));
  
  try {
    if (path === "/api/send/send-reply") {
      const result = await sendReply(env, { ...args, actor: userEmail });
      return Response.json(result);
    }
    
    if (path === "/api/send/send-sms") {
      const result = await sendSms(env, args);
      return Response.json(result);
    }
    
    if (path === "/api/send/send-email") {
      const result = await sendEmail(env, args);
      return Response.json(result);
    }
    
    if (path === "/api/send/close-thread") {
      const result = await closeThread(env, { ...args, actor: userEmail });
      return Response.json(result);
    }
    
    if (path === "/api/send/calls") {
      const result = await listCalls(env, args);
      return Response.json(result);
    }
    
    if (path === "/api/send/call-done") {
      const result = await callDone(env, { ...args, actor: userEmail });
      return Response.json(result);
    }
    
    if (path === "/api/send/relink-call") {
      const result = await relinkCall(env, { ...args, actor: userEmail });
      return Response.json(result);
    }
    
    if (path === "/api/send/log-event") {
      const result = await logEventTool(env, { ...args, actor: userEmail });
      return Response.json(result);
    }
    
    return Response.json({ error: "Unknown send method" }, { status: 400 });
  } catch (e) {
    return Response.json({ error: String(e.message || e) }, { status: 500 });
  }
}

// Gmail API Handler - routes /api/gmail/* requests
async function gmailHandler(req, env, url, userEmail) {
  const path = url.pathname;
  const args = await req.json().catch(() => ({}));
  
  try {
    if (path === "/api/gmail/send-message") {
      // For now, delegate to sendEmail
      const result = await sendEmail(env, {
        to: args.to[0],
        subject: args.subject,
        text: args.body,
        contactId: args.contactId,
        market: args.market
      });
      return Response.json(result);
    }
    
    return Response.json({ error: "Unknown Gmail method" }, { status: 400 });
  } catch (e) {
    return Response.json({ error: String(e.message || e) }, { status: 500 });
  }
}

// Slack API Handler - routes /api/slack/* requests
async function slackHandler(req, env, url, userEmail) {
  const path = url.pathname;
  const args = await req.json().catch(() => ({}));
  
  try {
    if (path === "/api/slack/slack-schedule-message") {
      // Placeholder for Slack integration
      return Response.json({ ok: true, message: "Slack message scheduled" });
    }
    
    return Response.json({ error: "Unknown Slack method" }, { status: 400 });
  } catch (e) {
    return Response.json({ error: String(e.message || e) }, { status: 500 });
  }
}

/* ---- OAuth 2.0 Google ---- */
async function handleGoogleAuth(req, env) {
  const url = new URL(req.url);
  
  // POST /auth/google/login – start OAuth flow
  if (url.pathname === "/auth/google/login" && req.method === "POST") {
    const clientId = env.GOOGLE_CLIENT_ID;
    const redirectUri = env.GOOGLE_REDIRECT_URI || "https://support.henriksson.com/auth/google/callback";
    const state = crypto.getRandomValues(new Uint8Array(16)).toString(); // Simple state token
    const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid email profile",
      hd: "henriksson.com",
      state: state
    })}`;
    return Response.json({ ok: true, authUrl, state });
  }

  // GET /auth/google/callback – handle OAuth callback
  if (url.pathname === "/auth/google/callback" && req.method === "GET") {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (!code) return new Response("Missing authorization code", { status: 400 });

    try {
      const clientId = env.GOOGLE_CLIENT_ID;
      const clientSecret = env.GOOGLE_CLIENT_SECRET;
      const redirectUri = env.GOOGLE_REDIRECT_URI || "https://support.henriksson.com/auth/google/callback";

      // Exchange code for tokens
      const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          code: code,
          grant_type: "authorization_code",
          redirect_uri: redirectUri
        })
      });
      const tokenData = await tokenRes.json();
      if (!tokenData.access_token) throw new Error("No access token from Google");

      // Verify ID token and get user info
      const idToken = tokenData.id_token;
      const userInfo = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
        headers: { Authorization: `Bearer ${tokenData.access_token}` }
      }).then(r => r.json());

      if (!userInfo.email || !userInfo.email.endsWith("@henriksson.com")) {
        return new Response("Only @henriksson.com email addresses allowed", { status: 403 });
      }

      // Create session token (simple JWT-like, could use proper JWT library)
      const sessionToken = btoa(JSON.stringify({
        email: userInfo.email,
        name: userInfo.name,
        picture: userInfo.picture,
        iat: Date.now(),
        exp: Date.now() + (7 * 24 * 60 * 60 * 1000) // 7 days
      }));

      // Redirect to frontend with session token
      const responseUrl = `https://support.henriksson.com/?sessionToken=${sessionToken}`;
      return new Response(null, { 
        status: 302,
        headers: { 
          Location: responseUrl,
          "Set-Cookie": `session=${sessionToken}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${7 * 24 * 60 * 60}`
        }
      });
    } catch (e) {
      return Response.json({ error: "OAuth error: " + e.message }, { status: 400 });
    }
  }

  return Response.json({ error: "Not found" }, { status: 404 });
}

/* ---- REST API (replaces window.claude calls from Pages UI) ---- */
async function apiHandler(req, env) {
  const url = new URL(req.url);
  const path = url.pathname;

  // Check session cookie or bearer token
  const cookies = (req.headers.get("cookie") || "").split(";").reduce((acc, c) => {
    const [k, v] = c.trim().split("=");
    acc[k] = v;
    return acc;
  }, {});
  const sessionToken = cookies.session || (req.headers.get("authorization") || "").replace("Bearer ", "");
  
  let isAuthed = false;
  let userEmail = null;
  if (sessionToken) {
    try {
      const decoded = JSON.parse(atob(sessionToken));
      if (decoded.exp > Date.now() && decoded.email.endsWith("@henriksson.com")) {
        isAuthed = true;
        userEmail = decoded.email;
      }
    } catch {}
  }

  if (!isAuthed && path !== "/api/health" && !path.startsWith("/auth/")) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json" } });
  }

  // Health check (no auth needed)
  if (path === "/api/health") return Response.json({ ok: true, version: VERSION });

  // GET /api/tickets – list tickets (replaces mcp.tickets())
  if (path === "/api/tickets" && req.method === "GET") {
    const market = url.searchParams.get("market") || "SE";
    const tickets = await listTickets(env, market);
    return Response.json({ ok: true, tickets });
  }

  // GET /api/ticket/:id – get single ticket
  if (path.match(/^\/api\/ticket\/[^\/]+$/) && req.method === "GET") {
    const id = path.split("/").pop();
    const ticket = await getTicket(env, id);
    return Response.json(ticket ? { ok: true, ticket } : { ok: false, error: "Not found" });
  }

  // GET /api/calls – list calls
  if (path === "/api/calls" && req.method === "GET") {
    const q = url.searchParams.get("q");
    const category = url.searchParams.get("category");
    const market = url.searchParams.get("market");
    const result = await listCalls(env, { q, category, market, limit: 50 });
    return Response.json(result);
  }

  // GET /api/contacts/:id – get contact
  if (path.match(/^\/api\/contacts\/[^\/]+$/) && req.method === "GET") {
    const id = path.split("/").pop();
    const contact = await fetchContactData(env, id);
    return Response.json(contact ? { ok: true, contact } : { ok: false, error: "Not found" });
  }

  // POST /api/draft-reply – AI draft reply (replaces sample.draft())
  if (path === "/api/draft-reply" && req.method === "POST") {
    const { ticketId, context, market } = await req.json();
    const draft = await draftReply(env, ticketId, context, market);
    return Response.json(draft);
  }

  // POST /api/categorize – categorize call (replaces sample.categorize())
  if (path === "/api/categorize" && req.method === "POST") {
    const { text, market } = await req.json();
    const result = await categorizCall(env, text, market);
    return Response.json(result);
  }

  // POST /api/send-reply – send reply message
  if (path === "/api/send-reply" && req.method === "POST") {
    const { ticketId, threadId, text, contactId, market, actor } = await req.json();
    const result = await sendReply(env, { ticketId, threadId, text, contactId, market, actor });
    return Response.json(result);
  }

  // POST /api/close-ticket – close a ticket
  if (path === "/api/close-ticket" && req.method === "POST") {
    const { ticketId, threadId, contactId, market, reason, actor } = await req.json();
    const result = await closeThread(env, { ticketId, threadId, contactId, market, reason, actor });
    return Response.json(result);
  }

  // POST /api/update-call – update call status
  if (path === "/api/update-call" && req.method === "POST") {
    const { callId, assignee, status, note, actor } = await req.json();
    const result = await updateMissed(env, { callId, assignee, status, note, actor });
    return Response.json(result);
  }

  // GET /api/user – current user (with session info)
  if (path === "/api/user" && req.method === "GET") {
    return Response.json({ 
      ok: true, 
      user: isAuthed ? { email: userEmail, role: "admin" } : null,
      authenticated: isAuthed
    });
  }

  // POST /api/logout – clear session
  if (path === "/api/logout" && req.method === "POST") {
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Set-Cookie": "session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0"
      }
    });
  }

  // HubSpot API gateway
  if (path.startsWith("/api/hubspot/") && req.method === "POST") {
    return hubspotHandler(req, env, url, userEmail);
  }

  // Send API gateway
  if (path.startsWith("/api/send/") && req.method === "POST") {
    return sendHandler(req, env, url, userEmail);
  }

  // Gmail API gateway
  if (path.startsWith("/api/gmail/") && req.method === "POST") {
    return gmailHandler(req, env, url, userEmail);
  }

  // Slack API gateway
  if (path.startsWith("/api/slack/") && req.method === "POST") {
    return slackHandler(req, env, url, userEmail);
  }

  return new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: { "Content-Type": "application/json" } });
}

/* ---- Helper functions for API ---- */
async function listTickets(env, market) {
  try {
    const pipelines = market === "UK" ? ["t_7ca54131a87d3ef7ab48e003a2b8e6a3", "3242450153"] : ["4147234001", "3244783852"];
    const tickets = [];
    for (const p of pipelines) {
      const r = await api(env, `${HSCRM}/tickets?limit=100&associations=contacts&filter=&properties=hubspotDealId,hs_pipeline,hs_pipeline_stage`, {});
      tickets.push(...(r.results || []));
    }
    return tickets;
  } catch (e) {
    return [];
  }
}

async function getTicket(env, id) {
  try {
    const r = await api(env, `${HSCRM}/tickets/${id}?associations=conversations,contacts`, {});
    return r;
  } catch {
    return null;
  }
}

async function fetchContactData(env, id) {
  try {
    const r = await api(env, `${HSCRM}/contacts/${id}?properties=firstname,lastname,phone,email`, {});
    return r;
  } catch {
    return null;
  }
}

async function draftReply(env, ticketId, context, market) {
  // Placeholder: would call Anthropic Claude API for drafting
  return { ok: true, draft: "[UTKAST] Hej, tack för ditt meddelande. Vi kollar på detta och återkommer så snart vi kan." };
}

async function categorizCall(env, text, market) {
  // Placeholder: would call Anthropic Claude API for categorization
  return { ok: true, category: "support" };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    
    // OAuth routes
    if (url.pathname.startsWith("/auth/google/")) {
      return handleGoogleAuth(req, env);
    }

    // REST API routes (new)
    if (url.pathname.startsWith("/api/")) {
      return apiHandler(req, env);
    }

    // MCP JSON-RPC route (old, kept for backwards compatibility)
    if (!env.MCP_SECRET || url.pathname !== `/mcp/${env.MCP_SECRET}`) return new Response("Not found", { status: 404 });
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
    let payload; try { payload = await req.json(); } catch { return Response.json(rpcErr(null, -32700, "Parse error"), { status: 400 }); }
    const batch = Array.isArray(payload) ? payload : [payload];
    const out = (await Promise.all(batch.map(m => handle(env, m)))).filter(Boolean);
    if (!out.length) return new Response(null, { status: 202 });
    return Response.json(Array.isArray(payload) ? out : out[0], { headers: { "MCP-Protocol-Version": PROTOCOL } });
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(checkMissedCalls(env).catch(async e => { try { await stateSet(env, "calls_last_error", JSON.stringify({ at: nowIso(), error: String(e.message || e) })); } catch {} }));
  }
};
