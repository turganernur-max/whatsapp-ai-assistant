import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

process.env.NODE_ENV = "test";
const { config } = await import("../src/config.js");
const { initDb, getDb } = await import("../src/db.js");
const { buildServer } = await import("../src/server.js");
const { drain, startProcessor } = await import("../src/processor.js");
const { setClientForTests } = await import("../src/ai.js");
const { updateSettings } = await import("../src/settings.js");
const { parseNestedForm, extractInbound } = await import("../src/kommo.js");

// ---------- Fake Kommo ----------
const calls: { method: string; path: string; body: any }[] = [];
let leadStatus = 91424323;
let managerEvents: any[] = [];
const kommo = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    res.setHeader("Content-Type", "application/json");
    assert.equal(req.headers.authorization, "Bearer KOMMOTOKEN1234567890123");
    const u = new URL(req.url ?? "/", "http://x");
    calls.push({ method: req.method!, path: u.pathname + u.search, body: body ? JSON.parse(body) : null });
    if (req.method === "GET" && /^\/api\/v4\/leads\/\d+$/.test(u.pathname)) {
      return res.end(JSON.stringify({ id: Number(u.pathname.split("/").pop()), name: "Сделка", status_id: leadStatus, pipeline_id: 1, _embedded: { contacts: [{ id: 77, is_main: true }] } }));
    }
    if (req.method === "GET" && u.pathname === "/api/v4/contacts/77") {
      return res.end(JSON.stringify({ id: 77, name: "Айгүл", custom_fields_values: [{ field_code: "PHONE", values: [{ value: "+7 707 111 22 33" }] }] }));
    }
    if (req.method === "GET" && u.pathname === "/api/v4/events") {
      if (!managerEvents.length) {
        res.statusCode = 204;
        return res.end();
      }
      return res.end(JSON.stringify({ _embedded: { events: managerEvents } }));
    }
    if (req.method === "PATCH" && u.pathname.startsWith("/api/v4/leads/")) return res.end("{}");
    if (u.pathname === "/api/v4/account") return res.end(JSON.stringify({ id: 1, name: "ИП Тест" }));
    if (u.pathname === "/api/v4/leads/custom_fields" && req.method === "GET")
      return res.end(JSON.stringify({ _embedded: { custom_fields: [{ id: 5, name: "Бюджет" }, { id: 2101162, name: "AI жауап" }] } }));
    if (u.pathname === "/api/v4/bots" && req.method === "GET")
      return res.end(JSON.stringify({ _embedded: { items: [{ id: 1, name: "Басқа" }, { id: 185546, name: "AI жауап жіберуші" }] } }));
    if (u.pathname === "/api/v4/webhooks" && req.method === "GET") return res.end(JSON.stringify({ _embedded: { webhooks: [] } }));
    if (u.pathname === "/api/v4/webhooks" && req.method === "POST") return res.end("{}");
    if (req.method === "POST" && /^\/api\/v4\/bots\/\d+\/run$/.test(u.pathname)) return res.end("{}");
    if (req.method === "POST" && /\/notes$/.test(u.pathname)) return res.end("{}");
    res.statusCode = 404;
    res.end("{}");
  });
});

// ---------- Fake Claude ----------
const claudeCalls: any[] = [];
let nextReply: any = { reply: "Сәлеметсіз бе! Жасыңыз нешеде?", handoff: false, handoff_reason: "" };
setClientForTests({
  beta: {
    messages: {
      create: async (params: any) => {
        claudeCalls.push(params);
        return {
          model: params.model,
          stop_reason: "end_turn",
          content: [{ type: "text", text: JSON.stringify({ send_media: [], order: { confirmed: false, items: "", total: 0, customer_name: "", city: "", address: "", delivery: "", comment: "" }, payment_claimed: false, interview_confirmed: false, ...nextReply }) }],
          usage: { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        };
      },
    },
  },
} as any);

let app: Awaited<ReturnType<typeof buildServer>>;
let n = 0;
function form(leadId: number, text: string, extra: Record<string, string> = {}) {
  const id = `msg-${++n}`;
  const p = new URLSearchParams({
    "message[add][0][id]": id,
    "message[add][0][chat_id]": "chat-1",
    "message[add][0][talk_id]": "55",
    "message[add][0][contact_id]": "77",
    "message[add][0][text]": text,
    "message[add][0][created_at]": String(Math.floor(Date.now() / 1000)),
    "message[add][0][element_type]": "2",
    "message[add][0][entity_type]": "lead",
    "message[add][0][element_id]": String(leadId),
    "message[add][0][entity_id]": String(leadId),
    "message[add][0][type]": "incoming",
    "message[add][0][author][id]": "x",
    "message[add][0][author][type]": "external",
    "message[add][0][origin]": "waba",
    "account[subdomain]": "test",
    ...extra,
  });
  return p.toString();
}
async function post(payload: string, secret = "SECRET-kommo-123") {
  return app.inject({ method: "POST", url: `/kommo/webhook/${secret}`, payload, headers: { "content-type": "application/x-www-form-urlencoded" } });
}

before(async () => {
  await new Promise<void>((r) => kommo.listen(0, "127.0.0.1", () => r()));
  const port = (kommo.address() as AddressInfo).port;
  Object.assign(config, {
    kommoSubdomain: "test",
    kommoToken: "KOMMOTOKEN1234567890123",
    kommoWebhookSecret: "SECRET-kommo-123",
    kommoBaseUrl: `http://127.0.0.1:${port}`,
    anthropicApiKey: "test",
    adminPassword: "pass123456",
    sessionSecret: "s".repeat(32),
    debounceMs: 20,
    humanDelayScale: 0,
    ntfyTopic: "",
    waToken: "",
  });
  await initDb({ dir: "memory" });
  startProcessor();
  app = await buildServer();
  await updateSettings({ kommo_enabled: true, kommo_salesbot_id: 555, kommo_reply_field_id: 999, kommo_knowledge: "Алматы: Набережная 1/7" });
});

after(async () => {
  await app.close();
  await getDb().close();
  kommo.close();
});

beforeEach(async () => {
  calls.length = 0;
  claudeCalls.length = 0;
  managerEvents = [];
  leadStatus = 91424323;
  nextReply = { reply: "Сәлеметсіз бе! Жасыңыз нешеде?", handoff: false, handoff_reason: "" };
  await updateSettings({ kommo_enabled: true, kommo_test_phones: "", kommo_status_ids: "", kommo_handoff_status_id: 0 });
});

test("parses Kommo form webhook into an incoming lead message", () => {
  const p = parseNestedForm(form(10, "Сәлем"));
  const m = extractInbound(p);
  assert.equal(m.length, 1);
  assert.equal(m[0].leadId, 10);
  assert.equal(m[0].text, "Сәлем");
  assert.equal(extractInbound(parseNestedForm(form(10, "x", { "message[add][0][type]": "outgoing" }))).length, 0);
});

test("token cleanup: line breaks, label and Bearer are removed", async () => {
  const { cleanKommoToken } = await import("../src/kommo.js");
  assert.equal(cleanKommoToken("Долгосрочный токен:\n eyJhbG.ciOi\nJIUz.I1Ni J9 \n"), "eyJhbG.ciOiJIUz.I1NiJ9");
  assert.equal(cleanKommoToken("Bearer eyJa.b.c"), "eyJa.b.c");
});

test("wrong secret is rejected and nothing is stored", async () => {
  const r = await post(form(11, "hi"), "WRONG");
  assert.equal(r.statusCode, 404);
  const rows = await getDb().query(`SELECT * FROM contacts WHERE wa_id = 'kommo:11'`);
  assert.equal(rows.length, 0);
});

test("client message → AI reply written to the lead field and Salesbot launched", async () => {
  const r = await post(form(100, "Сәлеметсіз бе, белім ауырады"));
  assert.equal(r.statusCode, 200);
  await drain();
  const patch = calls.find((c) => c.method === "PATCH" && c.path === "/api/v4/leads/100");
  assert.ok(patch, "lead field updated");
  assert.equal(patch!.body.custom_fields_values[0].field_id, 999);
  assert.equal(patch!.body.custom_fields_values[0].values[0].value, "Сәлеметсіз бе! Жасыңыз нешеде?");
  assert.ok(calls.find((c) => c.method === "POST" && c.path === "/api/v4/bots/555/run"), "salesbot launched");
  // Kommo-specific instructions, knowledge and the cheap model are used
  const sys = claudeCalls[0].system.map((b: any) => b.text).join("\n");
  assert.match(sys, /Жан мен Тән/);
  assert.match(sys, /Набережная 1\/7/);
  assert.equal(claudeCalls[0].model, "claude-haiku-5-5");
  const msgs = await getDb().query(`SELECT sender, text FROM messages WHERE wa_id = 'kommo:100' ORDER BY id`);
  assert.deepEqual(msgs.map((m: any) => m.sender), ["contact", "ai"]);
  const c = (await getDb().query(`SELECT name FROM contacts WHERE wa_id = 'kommo:100'`))[0];
  assert.equal(c.name, "Айгүл");
});

test("manager already writing in Kommo → AI stays silent and pauses", async () => {
  managerEvents = [{ id: "e1", created_by: 13783735, type: "outgoing_chat_message" }];
  await post(form(101, "Бағасы қанша?"));
  await drain();
  assert.equal(claudeCalls.length, 0);
  assert.ok(!calls.find((c) => c.path.includes("/bots/")));
  const c = (await getDb().query(`SELECT paused_until FROM contacts WHERE wa_id = 'kommo:101'`))[0];
  assert.ok(c.paused_until && new Date(c.paused_until) > new Date());
});

test("test mode: only listed phones get answers", async () => {
  await updateSettings({ kommo_test_phones: "77009998877" });
  await post(form(102, "Сәлем"));
  await drain();
  assert.equal(claudeCalls.length, 0);
  await updateSettings({ kommo_test_phones: "8 707 111 22 33" });
  await post(form(103, "Сәлем"));
  await drain();
  assert.equal(claudeCalls.length, 1);
});

test("stage filter and closed leads", async () => {
  await updateSettings({ kommo_status_ids: "91424327" });
  await post(form(104, "Сәлем"));
  await drain();
  assert.equal(claudeCalls.length, 0);
  await updateSettings({ kommo_status_ids: "" });
  leadStatus = 143;
  await post(form(105, "Сәлем"));
  await drain();
  assert.equal(claudeCalls.length, 0);
});

test("handoff → note on the lead, stage moved, AI paused", async () => {
  await updateSettings({ kommo_handoff_status_id: 91424327 });
  nextReply = { reply: "Рахмет! 🙏 Маманымыз сізге жақын арада хабарласады ✅", handoff: true, handoff_reason: "Бел ауруы, 45 жас, Алматы" };
  await post(form(106, "45 жастамын, Алматыдан"));
  await drain();
  const note = calls.find((c) => c.method === "POST" && c.path === "/api/v4/leads/106/notes");
  assert.ok(note);
  assert.match(note!.body[0].params.text, /Бел ауруы, 45 жас, Алматы/);
  assert.ok(calls.find((c) => c.method === "PATCH" && c.path === "/api/v4/leads/106" && c.body.status_id === 91424327));
  const c = (await getDb().query(`SELECT paused_until, needs_attention FROM contacts WHERE wa_id = 'kommo:106'`))[0];
  assert.ok(c.needs_attention);
  assert.ok(new Date(c.paused_until) > new Date());
});

test("Kommo AI switched off → messages stored but not answered; panel cannot send to Kommo chats", async () => {
  await updateSettings({ kommo_enabled: false });
  await post(form(107, "Сәлем"));
  await drain();
  assert.equal(claudeCalls.length, 0);
  const login = await app.inject({ method: "POST", url: "/api/login", payload: { password: "pass123456" } });
  const ck = login.cookies.find((x) => x.name === "wa_sid")!;
  const h = { cookie: `wa_sid=${ck.value}`, "x-requested-with": "panel" };
  const r = await app.inject({ method: "POST", url: `/api/contacts/${encodeURIComponent("kommo:107")}/send`, headers: h, payload: { text: "hi" } });
  assert.equal(r.statusCode, 400);
  const st = await app.inject({ method: "GET", url: "/api/kommo/status", headers: h });
  assert.equal(st.json().configured, true);
});

test("duplicate webhook is answered once", async () => {
  const p = form(108, "Сәлем");
  await post(p);
  await post(p);
  await drain();
  assert.equal(claudeCalls.length, 1);
});

test("connect from the panel: saves credentials, finds field and bot, subscribes the webhook", async () => {
  await updateSettings({ kommo_salesbot_id: 0, kommo_reply_field_id: 0 });
  Object.assign(config, { publicUrl: "https://app.example.com" });
  const login = await app.inject({ method: "POST", url: "/api/login", payload: { password: "pass123456" } });
  const ck = login.cookies.find((x) => x.name === "wa_sid")!;
  const h = { cookie: `wa_sid=${ck.value}`, "x-requested-with": "panel" };
  const cr = await app.inject({ method: "PUT", url: "/api/kommo/credentials", headers: h, payload: { subdomain: "https://Test.kommo.com/leads", token: "" } });
  assert.equal(cr.statusCode, 200);
  assert.equal(config.kommoSubdomain, "test");
  assert.equal(config.kommoToken, "KOMMOTOKEN1234567890123"); // empty token keeps the current one
  const r = await app.inject({ method: "POST", url: "/api/kommo/connect", headers: h });
  const body = r.json();
  assert.equal(body.ok, true, JSON.stringify(body));
  const hook = calls.find((c) => c.method === "POST" && c.path === "/api/v4/webhooks");
  assert.equal(hook!.body.destination, "https://app.example.com/kommo/webhook/SECRET-kommo-123");
  assert.deepEqual(hook!.body.settings, ["add_message"]);
  const st = (await app.inject({ method: "GET", url: "/api/settings", headers: h })).json().settings;
  assert.equal(st.kommo_salesbot_id, 185546);
  assert.equal(st.kommo_reply_field_id, 2101162);
  assert.equal(JSON.stringify(st).includes("KOMMOTOKEN"), false);
  const ks = (await app.inject({ method: "GET", url: "/api/kommo/status", headers: h })).json();
  assert.equal(ks.token_set, true);
  assert.equal(JSON.stringify(ks).includes("KOMMOTOKEN"), false);
  await updateSettings({ kommo_salesbot_id: 555, kommo_reply_field_id: 999 });
});
