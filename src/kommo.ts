/**
 * Kommo CRM channel: the AI answers clients who write to the business's WhatsApp numbers
 * connected to Kommo, so managers keep working in Kommo and see every message there.
 *
 *  - In:  Kommo webhook "Incoming message received" → POST /kommo/webhook/<KOMMO_WEBHOOK_SECRET>
 *  - Out: the reply is written into a lead text field and a Salesbot (one step: send the field)
 *         is launched for the lead. Kommo delivers it to the client's chat.
 *  - A manager writing in the chat (an outgoing message created by a Kommo user) stops the AI for that lead.
 *
 * Conversations are stored like WhatsApp ones under the contact id "kommo:<leadId>",
 * so they show up in the panel's Dialogs and in spend reports.
 */
import { config } from "./config.js";
import { getDb } from "./db.js";
import { AiError, generateReply, type HistoryItem, type KnowledgeItem } from "./ai.js";
import { costUsd } from "./pricing.js";
import { getSettings, type Settings } from "./settings.js";
import { notifyOwner } from "./notify.js";
import {
  getContact,
  insertMessage,
  logEvent,
  monthSpendUsd,
  recordUsage,
  updateContact,
  upsertContact,
  type Message,
} from "./store.js";

export const KOMMO_PREFIX = "kommo:";
export const isKommoId = (id: string) => id.startsWith(KOMMO_PREFIX);
const leadIdOf = (id: string) => Number(id.slice(KOMMO_PREFIX.length));

export const kommoStats = {
  hits: 0,
  badSecret: 0,
  lastContentType: "",
  lastKeys: "",
  webhooks: 0,
  lastWebhookAt: null as string | null,
  lastError: null as string | null,
  lastErrorAt: null as string | null,
};

// ---------------- Credentials ----------------
// KOMMO_SUBDOMAIN / KOMMO_TOKEN from the environment win; otherwise they are entered in the panel
// and kept in the database (the token is never sent back to the panel).
const CRED_KEYS = { subdomain: "secret_kommo_subdomain", token: "secret_kommo_token" };
const envCreds = { subdomain: Boolean(config.kommoSubdomain), token: Boolean(config.kommoToken) };

export function normalizeSubdomain(v: string): string {
  return v
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\.kommo\.com.*$/, "")
    .replace(/[^a-z0-9-]/g, "");
}

/** Copied tokens often carry line breaks, spaces, a label or "Bearer": keep only the JWT itself. */
export function cleanKommoToken(raw: string): string {
  const compact = raw.replace(/\s+/g, "");
  const m = /eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+/.exec(compact);
  return m ? m[0] : compact.replace(/^Bearer/i, "");
}

export async function loadKommoCredentials() {
  const rows = await getDb().query<{ key: string; value: any }>(`SELECT key, value FROM settings WHERE key = ANY($1::text[])`, [
    [CRED_KEYS.subdomain, CRED_KEYS.token],
  ]);
  for (const r of rows) {
    if (r.key === CRED_KEYS.subdomain && !envCreds.subdomain) config.kommoSubdomain = String(r.value);
    if (r.key === CRED_KEYS.token && !envCreds.token) config.kommoToken = String(r.value);
  }
}

export async function saveKommoCredentials(c: { subdomain?: string; token?: string }) {
  const d = getDb();
  const put = (k: string, v: string) =>
    d.query(
      `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [k, JSON.stringify(v)],
    );
  if (c.subdomain !== undefined && !envCreds.subdomain) {
    config.kommoSubdomain = normalizeSubdomain(c.subdomain);
    await put(CRED_KEYS.subdomain, config.kommoSubdomain);
  }
  if (c.token !== undefined && !envCreds.token) {
    config.kommoToken = cleanKommoToken(c.token);
    await put(CRED_KEYS.token, config.kommoToken);
  }
}

export function kommoConfigured(): boolean {
  return Boolean(config.kommoSubdomain && config.kommoToken && config.kommoWebhookSecret);
}

export function kommoWebhookUrl(): string | null {
  if (!config.kommoWebhookSecret || !config.publicUrl) return null;
  return `${config.publicUrl.replace(/\/$/, "")}/kommo/webhook/${config.kommoWebhookSecret}`;
}

function noteError(msg: string) {
  kommoStats.lastError = msg.slice(0, 300);
  kommoStats.lastErrorAt = new Date().toISOString();
  console.error("[kommo]", msg);
}

// ---------------- Kommo API ----------------

export class KommoError extends Error {
  constructor(message: string, public status = 0) {
    super(message);
  }
}

function baseUrl() {
  return config.kommoBaseUrl || `https://${config.kommoSubdomain}.kommo.com`;
}

export async function kommoApi<T = any>(method: string, path: string, body?: unknown): Promise<T | null> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(baseUrl() + path, {
      method,
      headers: { Authorization: `Bearer ${config.kommoToken}`, "Content-Type": "application/json", Accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 429 && attempt < 3) {
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      continue;
    }
    if (res.status === 204) return null;
    const text = await res.text();
    if (!res.ok) {
      if (res.status === 401) throw new KommoError("Kommo: неверный или просроченный токен (KOMMO_TOKEN)", 401);
      throw new KommoError(`Kommo API ${res.status}: ${text.slice(0, 200)}`, res.status);
    }
    if (!text) return null;
    try {
      return JSON.parse(text) as T;
    } catch {
      return null;
    }
  }
}

interface KommoLead {
  id: number;
  name: string;
  status_id: number;
  pipeline_id: number;
  _embedded?: { contacts?: { id: number; is_main?: boolean }[] };
}

async function getLead(leadId: number): Promise<KommoLead | null> {
  return kommoApi<KommoLead>("GET", `/api/v4/leads/${leadId}?with=contacts`);
}

async function getContactInfo(contactId: number): Promise<{ name: string; phones: string[] }> {
  const c = await kommoApi<any>("GET", `/api/v4/contacts/${contactId}`);
  const phones: string[] = [];
  for (const f of c?.custom_fields_values ?? []) {
    if (f.field_code === "PHONE") for (const v of f.values ?? []) phones.push(String(v.value));
  }
  return { name: c?.name ?? "", phones };
}

/** True when a Kommo user (a manager, not a bot) sent a chat message in this lead since `since`. */
async function managerWroteSince(leadId: number, since: Date): Promise<boolean> {
  const from = Math.floor(since.getTime() / 1000);
  const r = await kommoApi<any>(
    "GET",
    `/api/v4/events?filter[entity]=lead&filter[entity_id][]=${leadId}&filter[type][]=outgoing_chat_message&filter[created_at][from]=${from}&limit=50`,
  );
  const events: any[] = r?._embedded?.events ?? [];
  return events.some((e) => Number(e.created_by) > 0);
}

async function sendToLead(leadId: number, text: string, s: Settings) {
  await kommoApi("PATCH", `/api/v4/leads/${leadId}`, {
    custom_fields_values: [{ field_id: s.kommo_reply_field_id, values: [{ value: text }] }],
  });
  try {
    await kommoApi("POST", `/api/v4/bots/${s.kommo_salesbot_id}/run`, { entity_id: leadId, entity_type: "leads" });
  } catch (e) {
    if (!(e instanceof KommoError) || e.status !== 404) throw e;
    await kommoApi("POST", `/api/v2/salesbot/run`, [{ bot_id: s.kommo_salesbot_id, entity_id: leadId, entity_type: 2 }]);
  }
}

async function addNote(leadId: number, text: string) {
  await kommoApi("POST", `/api/v4/leads/${leadId}/notes`, [{ note_type: "common", params: { text } }]);
}

async function moveLead(leadId: number, statusId: number) {
  await kommoApi("PATCH", `/api/v4/leads/${leadId}`, { status_id: statusId });
}

// ---------------- Webhook intake ----------------

/** Turns form keys like `message[add][0][author][type]` into nested objects/arrays. */
export function parseNestedForm(body: string): any {
  const root: any = {};
  for (const [key, value] of new URLSearchParams(body)) {
    const parts = key.replace(/\]/g, "").split("[");
    let cur = root;
    parts.forEach((p, i) => {
      if (i === parts.length - 1) cur[p] = value;
      else cur = cur[p] ??= {};
    });
  }
  return root;
}

export interface KommoInbound {
  id: string;
  leadId: number;
  contactId: number | null;
  text: string;
  messageType: string;
  createdAt: Date;
}

export function extractInbound(payload: any): KommoInbound[] {
  const add = payload?.message?.add ?? payload?.add;
  const list: any[] = Array.isArray(add) ? add : add && typeof add === "object" ? Object.values(add) : [];
  const out: KommoInbound[] = [];
  for (const m of list) {
    if (!m || (m.type && m.type !== "incoming")) continue;
    const entityType = String(m.entity_type ?? m.element_type ?? "");
    if (entityType !== "lead" && entityType !== "2") continue;
    const leadId = Number(m.entity_id ?? m.element_id);
    if (!leadId || !m.id) continue;
    const ts = Number(m.created_at);
    out.push({
      id: String(m.id),
      leadId,
      contactId: m.contact_id ? Number(m.contact_id) : null,
      text: String(m.text ?? ""),
      messageType: String(m.message_type ?? "text"),
      createdAt: ts ? new Date(ts * 1000) : new Date(),
    });
  }
  return out;
}

const MEDIA_LABEL: Record<string, string> = {
  picture: "[клиент прислал фото]",
  voice: "[клиент прислал голосовое сообщение]",
  audio: "[клиент прислал аудио]",
  video: "[клиент прислал видео]",
  file: "[клиент прислал файл]",
  sticker: "[стикер]",
  location: "[клиент отправил геолокацию]",
};

type Scheduler = (id: string, delayMs: number) => void;

export async function handleKommoWebhook(payload: any, schedule: Scheduler) {
  kommoStats.webhooks++;
  kommoStats.lastWebhookAt = new Date().toISOString();
  const s = await getSettings();
  for (const m of extractInbound(payload)) {
    const cid = KOMMO_PREFIX + m.leadId;
    await upsertContact(cid, null);
    const text = m.text.trim() || MEDIA_LABEL[m.messageType] || `[${m.messageType}]`;
    const msg = await insertMessage({
      wa_message_id: KOMMO_PREFIX + m.id,
      wa_id: cid,
      direction: "in",
      sender: "contact",
      type: m.text.trim() ? "text" : m.messageType,
      text,
      status: s.kommo_enabled ? "pending" : "skipped",
      error: s.kommo_enabled ? null : "Kommo AI выключен",
      created_at: m.createdAt,
    });
    if (!msg) continue;
    await getDb().query(
      `UPDATE contacts SET last_inbound_at = GREATEST(COALESCE(last_inbound_at, $2), $2),
         last_message_at = GREATEST(COALESCE(last_message_at, $2), $2), unread = unread + 1, note = COALESCE(note, $3)
       WHERE wa_id = $1`,
      [cid, m.createdAt, m.contactId ? `kommo_contact:${m.contactId}` : null],
    );
    if (s.kommo_enabled) schedule(cid, config.debounceMs);
  }
}

// ---------------- Processing ----------------

function kommoSettings(s: Settings): Settings {
  return {
    ...s,
    instructions: s.kommo_instructions,
    style_examples: "",
    auto_learn_style: false,
    model: s.kommo_model,
    business_mode: "general",
    sales_mode: false,
    disclosure_enabled: false,
    handoff_mode: s.kommo_handoff_mode,
  };
}

export function kommoKnowledge(s: Settings): KnowledgeItem[] {
  return s.kommo_knowledge.trim() ? [{ title: "Орталық туралы ақпарат", content: s.kommo_knowledge }] : [];
}

export function kommoReady(s: Settings): string | null {
  if (!kommoConfigured()) return "Kommo адресі мен токені енгізілмеген";
  if (!s.kommo_salesbot_id) return "Не указан ID Salesbot для отправки";
  if (!s.kommo_reply_field_id) return "Не указан ID поля для ответа AI";
  return null;
}

export const BOT_NAME = "AI жауап жіберуші";
export const FIELD_NAME = "AI жауап";

/** Finds the reply field and sending Salesbot by name and saves their IDs. */
export async function discoverIds(): Promise<{ botId: number; fieldId: number }> {
  const { updateSettings } = await import("./settings.js");
  const s = await getSettings();
  let botId = s.kommo_salesbot_id;
  let fieldId = s.kommo_reply_field_id;
  if (!fieldId) {
    for (let page = 1; page <= 5 && !fieldId; page++) {
      const r = await kommoApi<any>("GET", `/api/v4/leads/custom_fields?limit=250&page=${page}`);
      const list: any[] = r?._embedded?.custom_fields ?? [];
      fieldId = list.find((f) => f.name === FIELD_NAME)?.id ?? 0;
      if (list.length < 250) break;
    }
    if (!fieldId) {
      const r = await kommoApi<any>("POST", `/api/v4/leads/custom_fields`, [{ name: FIELD_NAME, type: "textarea" }]);
      fieldId = r?._embedded?.custom_fields?.[0]?.id ?? 0;
    }
  }
  if (!botId) {
    for (let page = 1; page <= 10 && !botId; page++) {
      const r = await kommoApi<any>("GET", `/api/v4/bots?limit=50&page=${page}`);
      const list: any[] = r?._embedded?.items ?? [];
      botId = list.find((b) => b.name === BOT_NAME)?.id ?? 0;
      if (list.length < 50) break;
    }
  }
  const patch: Record<string, number> = {};
  if (botId && botId !== s.kommo_salesbot_id) patch.kommo_salesbot_id = botId;
  if (fieldId && fieldId !== s.kommo_reply_field_id) patch.kommo_reply_field_id = fieldId;
  if (Object.keys(patch).length) await updateSettings(patch);
  return { botId, fieldId };
}

/** Checks the token, finds the IDs and subscribes the webhook. Returns a step-by-step report. */
export async function connectKommo(): Promise<{ ok: boolean; steps: { name: string; ok: boolean; detail: string }[] }> {
  const steps: { name: string; ok: boolean; detail: string }[] = [];
  const step = (name: string, ok: boolean, detail = "") => steps.push({ name, ok, detail });
  if (!kommoConfigured()) {
    step("Kommo адресі мен токен", false, "Енгізілмеген");
    return { ok: false, steps };
  }
  try {
    const acc = await kommoApi<any>("GET", `/api/v4/account`);
    step("Токен", true, acc?.name ? `Аккаунт: ${acc.name}` : "");
  } catch (e) {
    step("Токен", false, (e as Error).message);
    return { ok: false, steps };
  }
  try {
    const { botId, fieldId } = await discoverIds();
    step("«AI жауап» өрісі", Boolean(fieldId), fieldId ? `ID ${fieldId}` : "Табылмады");
    step(`«${BOT_NAME}» боты`, Boolean(botId), botId ? `ID ${botId}` : "Табылмады — Kommo-да осы атпен бот жасау керек");
  } catch (e) {
    step("Өріс пен бот", false, (e as Error).message);
  }
  const url = kommoWebhookUrl();
  if (!url) {
    step("Webhook", false, "Сервер адресі белгісіз (PUBLIC_URL)");
  } else {
    try {
      const r = await kommoApi<any>("GET", `/api/v4/webhooks`);
      const existing: any[] = r?._embedded?.webhooks ?? [];
      const hook = existing.find((w) => w.destination === url);
      // Old addresses of this same server (e.g. after the secret changed) are removed.
      const prefix = url.slice(0, url.indexOf("/kommo/webhook/") + "/kommo/webhook/".length);
      for (const old of existing.filter((w) => w.destination !== url && String(w.destination).startsWith(prefix))) {
        await kommoApi("DELETE", `/api/v4/webhooks`, { destination: old.destination }).catch(() => {});
      }
      if (hook && (hook.settings ?? []).includes("add_message") && !hook.disabled) step("Webhook", true, "Бұрыннан қосулы");
      else {
        await kommoApi("POST", `/api/v4/webhooks`, { destination: url, settings: ["add_message"] });
        step("Webhook", true, "Қосылды");
      }
    } catch (e) {
      step("Webhook", false, (e as Error).message);
    }
  }
  return { ok: steps.every((x) => x.ok), steps };
}

const digits = (p: string) => p.replace(/\D/g, "").replace(/^8(?=\d{10}$)/, "7");

async function release(ids: number[], status: string, error: string | null = null) {
  if (!ids.length) return;
  await getDb().query(`UPDATE messages SET status = $2, error = $3 WHERE id = ANY($1::int[])`, [ids, status, error]);
}

async function attention(cid: string, reason: string, kind: string) {
  const before = await getContact(cid);
  await updateContact(cid, { needs_attention: true, attention_reason: reason });
  await logEvent(kind, cid, reason);
  if (!before?.needs_attention) {
    await notifyOwner("Kommo: нужен менеджер", `${before?.name ?? cid}: ${reason}`, `/#chat/${encodeURIComponent(cid)}`);
  }
}

const retries = new Map<string, number>();
/** Schedules another attempt with backoff (at most 5 in a row); returns false when giving up. */
function retryLater(cid: string, retry: (ms: number) => void): boolean {
  const n = (retries.get(cid) ?? 0) + 1;
  if (n > 5) {
    retries.delete(cid);
    return false;
  }
  retries.set(cid, n);
  retry(Math.min(5 * 60_000, 5000 * 2 ** n));
  return true;
}

export async function processKommo(cid: string, retry: (ms: number) => void = () => {}): Promise<void> {
  const d = getDb();
  const claimed = await d.query<Message>(
    `UPDATE messages SET status = 'processing', claimed_at = now()
     WHERE wa_id = $1 AND direction = 'in' AND status = 'pending' RETURNING *`,
    [cid],
  );
  if (!claimed.length) return;
  claimed.sort((a, b) => a.id - b.id);
  const ids = claimed.map((m) => m.id);
  const base = await getSettings();
  const s = kommoSettings(base);
  const leadId = leadIdOf(cid);
  let contact = await getContact(cid);
  if (!contact) return release(ids, "skipped", "Контакт не найден");

  if (!base.kommo_enabled) return release(ids, "skipped", "Kommo AI выключен");
  if (kommoConfigured() && (!base.kommo_salesbot_id || !base.kommo_reply_field_id)) {
    try {
      await discoverIds();
      Object.assign(base, await getSettings());
    } catch (e) {
      noteError((e as Error).message);
    }
  }
  const notReady = kommoReady(base);
  if (notReady) return release(ids, "skipped", notReady);
  if (!contact.ai_enabled || contact.opted_out) return release(ids, "skipped", "AI выключен для контакта");
  if (contact.paused_until && new Date(contact.paused_until).getTime() > Date.now())
    return release(ids, "skipped", "Менеджер ведёт переписку");
  const newest = claimed[claimed.length - 1];
  if (Date.now() - new Date(newest.created_at).getTime() > 23 * 3600_000) return release(ids, "skipped", "Окно 24 часа закрыто");

  try {
    // Lead state: only open leads in the chosen stages; who the client is (name, phone for test mode).
    const lead = await getLead(leadId);
    if (!lead) return release(ids, "skipped", "Сделка не найдена в Kommo");
    if (lead.status_id === 142 || lead.status_id === 143) return release(ids, "skipped", "Сделка закрыта");
    const allowed = base.kommo_status_ids
      .split(/[,\s]+/)
      .map(Number)
      .filter(Boolean);
    if (allowed.length && !allowed.includes(lead.status_id)) return release(ids, "skipped", "Этап сделки не выбран для AI");

    const contactId = lead._embedded?.contacts?.find((c) => c.is_main)?.id ?? lead._embedded?.contacts?.[0]?.id;
    const testPhones = base.kommo_test_phones.split(/[,\s]+/).map(digits).filter((p) => p.length >= 10);
    if (contactId && (!contact.name || testPhones.length)) {
      const info = await getContactInfo(contactId);
      if (!contact.name && info.name) {
        await updateContact(cid, { name: info.name });
        contact = { ...contact, name: info.name };
      }
      if (testPhones.length && !info.phones.map(digits).some((p) => testPhones.includes(p)))
        return release(ids, "skipped", "Тестовый режим: номер не в списке");
    } else if (testPhones.length) {
      return release(ids, "skipped", "Тестовый режим: номер не в списке");
    }

    // A manager is already talking to this client → the AI steps back.
    const lookback = new Date(Date.now() - Math.max(1, base.owner_takeover_hours) * 3600_000);
    if (await managerWroteSince(leadId, lookback)) {
      await updateContact(cid, { paused_until: new Date(Date.now() + Math.max(1, base.owner_takeover_hours) * 3600_000) });
      await logEvent("takeover", cid, "Менеджер пишет в Kommo — AI на паузе");
      return release(ids, "skipped", "Менеджер ведёт переписку");
    }
  } catch (e) {
    noteError((e as Error).message);
    if (retryLater(cid, retry)) return release(ids, "pending", (e as Error).message);
    await release(ids, "skipped", (e as Error).message);
    await attention(cid, `Kommo недоступен: ${(e as Error).message}`, "error");
    return;
  }

  const recentAi = await d.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM messages WHERE wa_id = $1 AND sender = 'ai' AND created_at > now() - interval '1 hour'`,
    [cid],
  );
  if ((recentAi[0]?.n ?? 0) >= base.max_ai_replies_per_hour) {
    await release(ids, "skipped", "Слишком много сообщений за час");
    await updateContact(cid, { paused_until: new Date(Date.now() + 3600_000) });
    await attention(cid, "Слишком много сообщений за час — AI на паузе 1 час", "loop_guard");
    return;
  }
  if (base.monthly_budget_usd > 0 && (await monthSpendUsd()) >= base.monthly_budget_usd) {
    await release(ids, "skipped", "Достигнут месячный лимит расходов");
    await attention(cid, `Месячный лимит расходов $${base.monthly_budget_usd} исчерпан — AI не отвечает`, "budget");
    return;
  }

  // Messages that came in meanwhile are answered in the same reply.
  const late = await d.query<Message>(
    `UPDATE messages SET status = 'processing', claimed_at = now()
     WHERE wa_id = $1 AND direction = 'in' AND status = 'pending' RETURNING *`,
    [cid],
  );
  for (const m of late) ids.push(m.id);
  const hist = await d.query<{ sender: HistoryItem["sender"]; text: string | null; type: string }>(
    `SELECT sender, text, type FROM (
       SELECT id, sender, text, type FROM messages
       WHERE wa_id = $1 AND NOT (direction = 'out' AND status = 'failed') AND NOT (id = ANY($3::int[]))
       ORDER BY id DESC LIMIT $2) t ORDER BY id ASC`,
    [cid, base.history_messages, ids],
  );
  const current = await d.query<{ sender: HistoryItem["sender"]; text: string | null; type: string }>(
    `SELECT sender, text, type FROM messages WHERE id = ANY($1::int[]) ORDER BY id`,
    [ids],
  );
  const history: HistoryItem[] = [...hist, ...current].map((h) => ({ sender: h.sender, text: h.text ?? `[${h.type}]` }));

  let decision;
  try {
    decision = await generateReply(s, kommoKnowledge(base), [], history, [], []);
  } catch (e) {
    const err = e as AiError;
    if (err.retryable && retryLater(cid, retry)) {
      await release(ids, "pending", err.message);
      return;
    }
    await release(ids, "skipped", err.message);
    await attention(cid, `AI не смог ответить: ${err.message}`, "error");
    return;
  }
  retries.delete(cid);
  await recordUsage({
    kind: "chat",
    model: decision.model,
    wa_id: cid,
    input_tokens: decision.usage.input_tokens,
    output_tokens: decision.usage.output_tokens,
    cache_read_tokens: decision.usage.cache_read_input_tokens,
    cache_write_tokens: decision.usage.cache_creation_input_tokens,
    cost_usd: costUsd(decision.model, decision.usage),
  });

  const fresh = await getContact(cid);
  if (!fresh || !fresh.ai_enabled || (fresh.paused_until && new Date(fresh.paused_until).getTime() > Date.now()))
    return release(ids, "skipped", "Менеджер вмешался");
  if (!(await getSettings()).kommo_enabled) return release(ids, "skipped", "Kommo AI выключен");

  // One chat message per reply: bubbles separated by blank lines stay in the same message.
  const text = (decision.handoff ? decision.reply || base.handoff_message : decision.reply).trim();
  try {
    if (text) {
      await sendToLead(leadId, text, base);
      await insertMessage({ wa_id: cid, direction: "out", sender: "ai", text, status: "sent" });
    }
    await release(ids, "processed");
    await updateContact(cid, { unread: 0, last_message_at: new Date() });
  } catch (e) {
    noteError((e as Error).message);
    await insertMessage({ wa_id: cid, direction: "out", sender: "ai", text, status: "failed", error: (e as Error).message });
    await release(ids, "processed", `Ошибка отправки: ${(e as Error).message}`);
    await attention(cid, `Не удалось отправить ответ в Kommo: ${(e as Error).message}`, "error");
    return;
  }

  if (decision.handoff) {
    const reason = decision.handoffReason || "Нужен менеджер";
    // The manager takes it from here: the AI stays quiet in this chat.
    await updateContact(cid, { paused_until: new Date(Date.now() + Math.max(1, base.owner_takeover_hours) * 3600_000) });
    try {
      await addNote(leadId, `🤖 AI: менеджер керек / нужен менеджер — ${reason}`);
      if (base.kommo_handoff_status_id) await moveLead(leadId, base.kommo_handoff_status_id);
    } catch (e) {
      noteError((e as Error).message);
    }
    await attention(cid, reason, "handoff");
  }
}
