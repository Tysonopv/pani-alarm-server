/**
 * Pani Alarm — backend starter (Node.js, ZERO dependencies, only built-ins).
 * Version 1.4.0 — Supabase Postgres storage (see "storage" section below).
 *
 * Run:  node server.js            (listens on PORT env or 3000)
 * Data: Supabase Postgres (free) via its REST API when SUPABASE_URL and
 *       SUPABASE_SERVICE_ROLE_KEY are set — permanent, survives Render
 *       restarts/redeploys. Without them the server falls back to
 *       ./db.json (created on first run), which is EPHEMERAL on Render
 *       free — data is lost on restart. See supabase-schema.sql for the
 *       tables; run it in the Supabase SQL editor before setting the
 *       env vars. The service-role key NEVER goes in the APK.
 *
 * API (matches the APK in ../apk/www/index.html and the live prototype):
 *   GET  /api/state                    public live state (NO personal details)
 *   POST /api/admin/register           {mobile, password} — only ONE admin, ever; admin chooses his own password at registration
 *   POST /api/admin/login              {mobile, password} — 5 wrong = 5 min lock
 *   POST /api/admin/reset-password     {mobile, answer, newPassword} — security question "Who is dev?", answer "ankit" (case-insensitive). No one-time code is used anywhere.
 *   POST /api/admin/state              {mobile, password} — full customers + bookings (admin only)
 *   GET  /api/admin/export?mobile=&password=   full JSON backup (admin only)
 *   POST /api/customer/join            {name, house, mobile, street}
 *   POST /api/customer/update          {customerId, name, house, mobile, street}
 *   POST /api/booking                  {customerId, cans} or {customerId, notToday:true, days}
 *   POST /api/booking/delivered       {mobile, password, bookingId, delivered:true} — admin only;
 *                                      marks today's booking delivered: it leaves Today's Bookings
 *                                      and every total for good, until the customer books again
 *   POST /api/booking/clear-all-delivered {mobile, password, day} — admin only; marks ALL of
 *                                      that day's bookings delivered in one go
 *   POST /api/customer/delete         {mobile, password, customerId} — admin only; removes the
 *                                      customer, all their bookings, pauses, delivered marks
 *                                      and FCM tokens (used to clean test customers before launch)
 *   POST /api/absence/cancel          {customerId}
 *   POST /api/alarm                    {mobile, password, kind, street, message} — admin only
 *   POST /api/stop-alarm               {mobile, password} — admin only
 *   POST /api/fcm/register             {customerId, token, street} — a customer's phone registers its FCM token
 *   GET  /api/fcm/status               {configured, projectId, tokenCount} — is closed-app push set up?
 *
 * CLOSED-APP PUSH (FCM): the server sends a high-priority DATA message to
 * only the alarm's target street when the admin rings an alarm (see
 * sendAlarmPush). It needs a Firebase service-account key:
 *   FCM_SERVICE_ACCOUNT=/path/to/serviceAccountKey.json   (file on the server)
 *   — or —  FCM_SERVICE_ACCOUNT_JSON='{"project_id":...}'  (raw JSON in an env var)
 * Without it, alarms still work by polling (app open) and the /api/alarm
 * response says fcm.configured=false. The key NEVER goes in the APK.
 * For tests, FCM_TOKEN_URL and FCM_API_BASE can point at a mock server.
 * Delivery rules (enforced HERE, on the server — never trust the phone):
 *   - arrived/tenmin go only to that street's customers
 *   - parking/notcoming go to everyone EXCEPT paused customers
 *   - paused (Not Today) customers get NOTHING and are hidden from bookings
 *   - arrived has a 2-minute cooldown per street (no accidental double ring)
 */
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 3000);
const DB_FILE = path.join(__dirname, "db.json");
const STREETS = ["Street No. 1","Street No. 2","Street No. 3","Street No. 4","Street No. 5",
  "Street No. 6","Street No. 7","Street No. 8","Street No. 9","Near the temple","Near the parking"];

// ---------- storage: Supabase Postgres (PostgREST) with db.json fallback ----------
// The server keeps the SAME in-memory shape as db.json (admin, customers,
// bookings, delivered, absences, alarms, failedLogins, lastArrivedAt,
// fcmTokens), so every route below is unchanged from v1.3.0. Persistence
// is a write-through layer underneath saveDb():
//   - Supabase mode: at startup the six tables are loaded into memory;
//     every saveDb() diffs the in-memory state against the last saved
//     snapshot and upserts/deletes only the changed rows via the
//     PostgREST REST API (built-in fetch — still zero dependencies).
//     Saves are serialised through a queue so two overlapping requests
//     cannot interleave a diff. A failed persist is logged and retried
//     on the next save (the snapshot only advances on success), so the
//     server never crashes just because the database hiccuped.
//   - Fallback mode (no Supabase env vars): the old db.json behaviour,
//     byte-for-byte the same as v1.3.0, with a loud startup warning.
//   - If Supabase IS configured but the load fails (bad key, tables not
//     created yet), the server logs the reason and falls back to db.json
//     so the morning water round still works; fix the env vars / run
//     supabase-schema.sql and restart to switch to permanent storage.
// The service-role key bypasses Row Level Security and must stay
// server-side only — it NEVER goes in the APK (see supabase-schema.sql).
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const supabase = SUPABASE_URL && SUPABASE_KEY ? { url: SUPABASE_URL, key: SUPABASE_KEY } : null;
let storeMode = "json"; // "supabase" once a Supabase load has succeeded
let lastSavedRows = null;

// ---------- tiny JSON database (shape shared by both storage modes) ----------
function defaultDb() {
  return { admin: null, customers: [], bookings: {}, delivered: {}, absences: [], alarms: [],
           failedLogins: {}, lastArrivedAt: {}, fcmTokens: [] };
}
function loadDb() {
  try {
    const d = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    if (d && Array.isArray(d.customers)) {
      if (!Array.isArray(d.fcmTokens)) d.fcmTokens = []; // added with FCM support
      if (!d.delivered || typeof d.delivered !== "object") d.delivered = {}; // added with Delivered support
      return d;
    }
  }
  catch (e) { /* first run */ }
  const d = defaultDb(); fs.writeFileSync(DB_FILE, JSON.stringify(d, null, 2)); return d;
}
let db = defaultDb();

// --- Supabase row mapping ---
// One row per entity. Keys used for diffing / upserts / deletes:
//   customers: id | bookings: customer_id+date | absences: customer_id+start_date
//   alarms: id | admins: mobile | device_tokens: customer_id
// A delivered booking is a bookings row with delivered=true (cans is
// meaningless once delivered — the booking has left Today's Bookings;
// re-booking flips it back to delivered=false with the new cans).
// failedLogins (5-wrong-password lockout) and lastArrivedAt (2-min
// cooldown) are transient server controls; they ride on the single admin
// row as JSONB so a restart does not clear a lockout or a cooldown.
// They can only ever be non-empty once an admin exists (checkAdmin
// returns before touching them while admin is null, and alarms need an
// admin login), so the admin row always exists when they matter.
const TABLES = ["customers", "bookings", "absences", "alarms", "admins", "device_tokens"];
const ROW_KEY = {
  customers: (r) => r.id,
  bookings: (r) => r.customer_id + "|" + r.date,
  absences: (r) => r.customer_id + "|" + r.start_date,
  alarms: (r) => r.id,
  admins: (r) => r.mobile,
  device_tokens: (r) => r.customer_id,
};
const ON_CONFLICT = {
  customers: "id",
  bookings: "customer_id,date",
  absences: "customer_id,start_date",
  alarms: "id",
  admins: "mobile",
  device_tokens: "customer_id",
};
const DELETE_FILTER = {
  customers: (r) => "id=eq." + encodeURIComponent(r.id),
  bookings: (r) => "customer_id=eq." + encodeURIComponent(r.customer_id) + "&date=eq." + encodeURIComponent(r.date),
  absences: (r) => "customer_id=eq." + encodeURIComponent(r.customer_id) + "&start_date=eq." + encodeURIComponent(r.start_date),
  alarms: (r) => "id=eq." + encodeURIComponent(r.id),
  admins: (r) => "mobile=eq." + encodeURIComponent(r.mobile),
  device_tokens: (r) => "customer_id=eq." + encodeURIComponent(r.customer_id),
};
// Canonical JSON (sorted object keys) so a row that only differs in key
// order is not mistaken for a changed row.
const canon = (v) => JSON.stringify(v, (_k, val) => {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    const out = {};
    Object.keys(val).sort().forEach((k) => { out[k] = val[k]; });
    return out;
  }
  return val;
});

function dbToRows(d) {
  const rows = { customers: [], bookings: [], absences: [], alarms: [], admins: [], device_tokens: [] };
  rows.customers = (d.customers || []).map((c) => ({ id: c.id, name: c.name, house: c.house, mobile: c.mobile || "", street: c.street, joined_at: c.joinedAt || Date.now() }));
  Object.keys(d.bookings || {}).forEach((date) => {
    Object.keys(d.bookings[date]).forEach((cid) => {
      rows.bookings.push({ customer_id: cid, date, cans: d.bookings[date][cid], delivered: false });
    });
  });
  Object.keys(d.delivered || {}).forEach((date) => {
    Object.keys(d.delivered[date]).forEach((cid) => {
      rows.bookings.push({ customer_id: cid, date, cans: 0, delivered: true });
    });
  });
  rows.absences = (d.absences || []).map((a) => ({ customer_id: a.customerId, start_date: a.start, days: a.days, end_date: a.end }));
  rows.alarms = (d.alarms || []).map((a) => ({ id: a.id, kind: a.kind, street: a.street, message: a.message, ts: a.ts, stopped: !!a.stopped, delivered_count: a.deliveredCount || 0, fcm: a.fcm ? JSON.parse(JSON.stringify(a.fcm)) : null }));
  if (d.admin) {
    // Deep-clone the nested objects: persistDiff diffs against the last
    // saved snapshot, and failedLogins / lastArrivedAt are mutated
    // IN PLACE (lock.count += 1, lastArrivedAt[street] = ...). Storing a
    // reference would make the snapshot mutate with the live db, so the
    // diff would see "no change" and the lockout / cooldown would never
    // reach Supabase (and would not survive a restart).
    rows.admins.push({ mobile: d.admin.mobile, password_hash: d.admin.passwordHash, failed_logins: JSON.parse(JSON.stringify(d.failedLogins || {})), last_arrived_at: JSON.parse(JSON.stringify(d.lastArrivedAt || {})) });
  }
  rows.device_tokens = (d.fcmTokens || []).map((t) => ({ customer_id: t.customerId, token: t.token, street: t.street, updated_at: t.updatedAt || Date.now() }));
  return rows;
}
function rowsToDb(rows) {
  const d = defaultDb();
  d.customers = (rows.customers || []).map((c) => ({ id: c.id, name: c.name, house: c.house, mobile: c.mobile || "", street: c.street, joinedAt: c.joined_at }));
  (rows.bookings || []).forEach((b) => {
    if (b.delivered) { if (!d.delivered[b.date]) d.delivered[b.date] = {}; d.delivered[b.date][b.customer_id] = true; }
    else { if (!d.bookings[b.date]) d.bookings[b.date] = {}; d.bookings[b.date][b.customer_id] = b.cans; }
  });
  d.absences = (rows.absences || []).map((a) => ({ customerId: a.customer_id, start: a.start_date, days: a.days, end: a.end_date }));
  d.alarms = (rows.alarms || []).map((a) => {
    const alarm = { id: a.id, kind: a.kind, street: a.street, message: a.message, ts: a.ts, stopped: !!a.stopped, deliveredCount: a.delivered_count || 0 };
    if (a.fcm) alarm.fcm = a.fcm;
    return alarm;
  });
  d.alarms.sort((x, y) => x.ts - y.ts); // creation order, as in db.json
  const adm = (rows.admins || [])[0];
  if (adm) {
    d.admin = { mobile: adm.mobile, passwordHash: adm.password_hash };
    d.failedLogins = adm.failed_logins || {};
    d.lastArrivedAt = adm.last_arrived_at || {};
  }
  d.fcmTokens = (rows.device_tokens || []).map((t) => ({ customerId: t.customer_id, token: t.token, street: t.street, updatedAt: t.updated_at }));
  return d;
}

async function sbFetch(path, opts) {
  const res = await fetch(supabase.url + "/rest/v1/" + path, Object.assign({}, opts, {
    headers: Object.assign({
      apikey: supabase.key,
      Authorization: "Bearer " + supabase.key,
      "Content-Type": "application/json",
    }, (opts && opts.headers) || {}),
  }));
  const text = await res.text();
  let json = null;
  if (text) { try { json = JSON.parse(text); } catch (e) {} }
  if (!res.ok) throw new Error("Supabase " + res.status + " " + ((json && json.message) || text || "").slice(0, 200));
  return json;
}
async function loadFromSupabase() {
  const rows = {};
  for (const table of TABLES) {
    const got = await sbFetch(table + "?select=*");
    if (!Array.isArray(got)) throw new Error("Supabase returned a non-array for " + table);
    rows[table] = got;
  }
  return rowsToDb(rows);
}
async function persistDiff(d) {
  const next = dbToRows(d);
  const prev = lastSavedRows;
  for (const table of TABLES) {
    const prevByKey = new Map(prev[table].map((r) => [ROW_KEY[table](r), r]));
    const nextByKey = new Map(next[table].map((r) => [ROW_KEY[table](r), r]));
    for (const [k, row] of nextByKey) {
      const old = prevByKey.get(k);
      if (!old || canon(old) !== canon(row)) {
        await sbFetch(table + "?on_conflict=" + encodeURIComponent(ON_CONFLICT[table]), {
          method: "POST",
          headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
          body: JSON.stringify(row),
        });
      }
    }
    for (const [k, row] of prevByKey) {
      if (!nextByKey.has(k)) {
        await sbFetch(table + "?" + DELETE_FILTER[table](row), {
          method: "DELETE",
          headers: { Prefer: "return=minimal" },
        });
      }
    }
  }
  lastSavedRows = JSON.parse(JSON.stringify(next)); // clone: rows must never alias the live db (see dbToRows)
}

// saveDb is async in v1.4.0 (it was sync in v1.3.0) — every route awaits
// it, so a response only goes out after the change is durable. It never
// throws: a failed Supabase persist is logged and retried on the next
// save (the snapshot only advances on success); the db.json fallback
// keeps the old sync write.
let saveQueue = Promise.resolve();
function saveDb(d) {
  db = d;
  if (storeMode !== "supabase") {
    try { fs.writeFileSync(DB_FILE, JSON.stringify(d, null, 2)); }
    catch (e) { console.error("[store] db.json write failed:", e.message); }
    return Promise.resolve(true);
  }
  const run = saveQueue.then(() => persistDiff(d).then(() => true).catch((e) => {
    console.error("[store] Supabase persist failed, will retry on next save:", e.message);
    return false;
  }));
  saveQueue = run.catch(() => {});
  return run;
}

async function initStore() {
  if (!supabase) {
    db = loadDb();
    console.log("[store] SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set — using local db.json (EPHEMERAL on Render free: data is lost on restart/redeploy). Set the Supabase env vars for permanent storage.");
    return;
  }
  try {
    db = await loadFromSupabase();
    lastSavedRows = dbToRows(db);
    storeMode = "supabase";
    console.log("[store] Supabase Postgres connected (" + supabase.url + ") — data is permanent.");
  } catch (e) {
    console.error("[store] Supabase load failed (" + e.message + ") — falling back to local db.json. Fix: run supabase-schema.sql in the Supabase SQL editor and set SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY in Render, then restart.");
    db = loadDb();
  }
}

const uid = () => "id" + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (s, n) => { const d = new Date(s + "T00:00:00"); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
const isPaused = (customerId, date) => db.absences.find(a => a.customerId === customerId && date >= a.start && date < a.end) || null;
const hash = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

// ---------- helpers ----------
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(data || "{}")); } catch (e) { resolve({}); } });
  });
}
async function checkAdmin(body) {
  // Returns admin object or null. Enforces: correct mobile + password, and lockout.
  if (!db.admin) return null;
  const now = Date.now();
  const lock = db.failedLogins[body.mobile] || { count: 0, until: 0 };
  if (lock.until > now) return "locked";
  if (body.mobile === db.admin.mobile && hash(body.password || "") === db.admin.passwordHash) {
    db.failedLogins[body.mobile] = { count: 0, until: 0 }; await saveDb(db);
    return db.admin;
  }
  lock.count += 1;
  if (lock.count >= 5) { lock.until = now + 5 * 60 * 1000; lock.count = 0; }
  db.failedLogins[body.mobile] = lock; await saveDb(db);
  return null;
}
function publicState() {
  const t = today();
  const todays = db.bookings[t] || {};
  const deliveredToday = (db.delivered && db.delivered[t]) || {};
  const visible = Object.keys(todays).filter(cid => !isPaused(cid, t) && !deliveredToday[cid]);
  return {
    adminRegistered: !!db.admin,
    customerCount: db.customers.length,
    alarms: db.alarms.slice(-20).map(a => ({ id: a.id, kind: a.kind, street: a.street, message: a.message, ts: a.ts, stopped: a.stopped })),
    // NOTE: no names, houses, streets or mobiles here — privacy, admin-only.
    todayBookings: visible.map(cid => ({ customerId: cid, cans: todays[cid] })),
    counts: { totalCansToday: visible.reduce((s, cid) => s + todays[cid], 0) },
  };
}
// ---------- FCM closed-app push (zero new dependencies) ----------
// How it works: the phone's FCM token is stored per customer (see
// POST /api/fcm/register). When the admin rings an alarm, sendAlarmPush
// sends a HIGH-PRIORITY DATA-ONLY message to exactly the target street's
// tokens (parking = everyone, paused customers already excluded by the
// caller). Data-only means the FCM SDK shows nothing by itself — the
// phone's PaniAlarmMessagingService builds the full-screen alarm
// notification, so it rings even when the app process is dead.
// Auth is OAuth2 with a signed JWT (RS256, built-in crypto) — no
// firebase-admin dependency is needed.
const FCM_TOKEN_URL = process.env.FCM_TOKEN_URL || "https://oauth2.googleapis.com/token";
const FCM_API_BASE = process.env.FCM_API_BASE || "https://fcm.googleapis.com";
let fcmServiceAccount = undefined; // undefined = not tried yet, null = unavailable
let fcmTokenCache = null; // {token, exp}
function loadServiceAccount() {
  if (fcmServiceAccount !== undefined) return fcmServiceAccount;
  fcmServiceAccount = null;
  try {
    let raw = "";
    if (process.env.FCM_SERVICE_ACCOUNT_JSON) raw = process.env.FCM_SERVICE_ACCOUNT_JSON;
    else if (process.env.FCM_SERVICE_ACCOUNT) raw = fs.readFileSync(process.env.FCM_SERVICE_ACCOUNT, "utf8");
    else return null;
    const sa = JSON.parse(raw);
    if (sa.project_id && sa.client_email && sa.private_key) {
      fcmServiceAccount = { projectId: sa.project_id, clientEmail: sa.client_email, privateKey: sa.private_key };
    }
  } catch (e) { console.error("[fcm] bad service account:", e.message); }
  return fcmServiceAccount;
}
const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function postJson(urlStr, headers, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === "https:" ? https : http;
    const req = lib.request({ method: "POST", hostname: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80),
      path: u.pathname + u.search, headers: Object.assign({ "Content-Type": "application/json" }, headers || {}) },
      (res) => {
        let data = ""; res.on("data", (c) => { data += c; });
        res.on("end", () => { let j = {}; try { j = JSON.parse(data || "{}"); } catch (e) {} resolve({ status: res.statusCode, json: j, raw: data }); });
      });
    req.on("error", reject);
    req.end(body);
  });
}
async function getFcmAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  if (fcmTokenCache && fcmTokenCache.exp > now + 60) return fcmTokenCache.token;
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({ iss: sa.clientEmail, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: FCM_TOKEN_URL, iat: now, exp: now + 3600 }));
  const unsigned = header + "." + claims;
  const sig = crypto.sign("RSA-SHA256", Buffer.from(unsigned), sa.privateKey);
  const jwt = unsigned + "." + b64url(sig);
  const res = await postJson(FCM_TOKEN_URL, { "Content-Type": "application/x-www-form-urlencoded" },
    "grant_type=" + encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer") + "&assertion=" + encodeURIComponent(jwt));
  if (res.status !== 200 || !res.json.access_token) throw new Error("FCM token endpoint HTTP " + res.status);
  fcmTokenCache = { token: res.json.access_token, exp: now + (Number(res.json.expires_in) || 3600) };
  return fcmTokenCache.token;
}
async function sendFcmMessage(sa, accessToken, token, data) {
  const url = FCM_API_BASE + "/v1/projects/" + encodeURIComponent(sa.projectId) + "/messages:send";
  const payload = { message: {
    token,
    // DATA ONLY (all values must be strings). The phone's native service
    // turns this into the full-screen alarm — the FCM SDK shows nothing.
    data: { alarmId: String(data.id || ""), kind: String(data.kind || ""), street: String(data.street || ""),
            message: String(data.message || ""), ts: String(data.ts || Date.now()) },
    android: { priority: "high", ttl: "120s" }, // high = wake a dozing phone; 120s = a late alarm is useless
  } };
  const res = await postJson(url, { Authorization: "Bearer " + accessToken }, JSON.stringify(payload));
  if (res.status === 200) return { sent: true };
  const err = (res.json && res.json.error) || {};
  const code = err.status || ("HTTP " + res.status);
  if (code === "NOT_FOUND" || code === "INVALID_ARGUMENT") {
    // Token is dead (app uninstalled / token revoked) — drop it so the
    // next alarm does not waste a call on it.
    db.fcmTokens = (db.fcmTokens || []).filter((t) => t.token !== token);
    await saveDb(db);
    return { sent: false, removed: true, error: code };
  }
  return { sent: false, error: code + ": " + (err.message || res.raw || "") };
}
// Sends the alarm to the target customers' FCM tokens. Never throws —
// a push failure must never break the alarm itself (polling is the
// fallback while the app is alive).
async function sendAlarmPush(targets, alarm) {
  const sa = loadServiceAccount();
  if (!sa) return { configured: false, sent: 0, failed: 0 };
  let accessToken;
  try { accessToken = await getFcmAccessToken(sa); }
  catch (e) { console.error("[fcm] access token failed:", e.message); return { configured: true, sent: 0, failed: targets.length, error: "token: " + e.message }; }
  let sent = 0, failed = 0; const errors = [];
  for (const c of targets) {
    const row = (db.fcmTokens || []).find((t) => t.customerId === c.id);
    if (!row || !row.token) continue; // phone never registered for push (or Demo Mode) — polling covers it
    try {
      const r = await sendFcmMessage(sa, accessToken, row.token, alarm);
      if (r.sent) sent++; else { failed++; if (r.error) errors.push(r.error); }
    } catch (e) { failed++; errors.push(e.message); }
  }
  return { configured: true, sent, failed, error: errors[0] || undefined };
}

// ---------- routes ----------
const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") { res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type" }); return res.end(); }
  const url = new URL(req.url, "http://x");
  const body = req.method === "POST" ? await readBody(req) : {};
  const t = today();

  if (req.method === "GET" && url.pathname === "/") return send(res, 200, { ok: true, app: "Pani Alarm API", version: "1.4.0" });
  if (req.method === "GET" && url.pathname === "/api/state") return send(res, 200, publicState());

  if (req.method === "POST" && url.pathname === "/api/admin/register") {
    if (db.admin) return send(res, 400, { ok: false, error: "Admin already registered — only ONE admin mobile is allowed." });
    if (!/^[0-9]{10}$/.test(body.mobile || "") || !body.password) return send(res, 400, { ok: false, error: "Valid 10-digit mobile + password required." });
    db.admin = { mobile: body.mobile, passwordHash: hash(body.password) };
    await saveDb(db); return send(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/admin/login") {
    const a = await checkAdmin(body);
    if (a === "locked") return send(res, 429, { ok: false, error: "Too many wrong attempts — locked for 5 minutes." });
    if (!a) return send(res, 401, { ok: false, error: "Wrong mobile number or password." });
    return send(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/admin/reset-password") {
    // Forgot password: security question "Who is dev?", answer "ankit" (case-insensitive).
    if (!db.admin || body.mobile !== db.admin.mobile)
      return send(res, 404, { ok: false, error: "Mobile number not registered as admin." });
    if (String(body.answer || "").trim().toLowerCase() !== "ankit")
      return send(res, 401, { ok: false, error: "Wrong answer to the security question." });
    if (!body.newPassword || String(body.newPassword).length < 4)
      return send(res, 400, { ok: false, error: "New password must be at least 4 characters." });
    db.admin.passwordHash = hash(body.newPassword);
    db.failedLogins[body.mobile] = { count: 0, until: 0 }; // a successful reset clears any lockout
    await saveDb(db);
    return send(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/admin/state") {
    const adm = await checkAdmin(body);
    if (adm === "locked") return send(res, 429, { ok: false, error: "Too many wrong attempts — locked for 5 minutes." });
    if (!adm) return send(res, 401, { ok: false, error: "Admin login required." });
    const todays = db.bookings[t] || {};
    const deliveredToday = (db.delivered && db.delivered[t]) || {};
    const bookings = Object.keys(todays).filter(cid => !isPaused(cid, t) && !deliveredToday[cid]).map(cid => {
      const c = db.customers.find(x => x.id === cid) || {};
      return { customerId: cid, name: c.name, house: c.house, street: c.street, mobile: c.mobile || "", cans: todays[cid] };
    });
    return send(res, 200, { ok: true, customers: db.customers, todayBookings: bookings,
      alarms: db.alarms.slice(-20), absences: db.absences.filter(a => t < a.end) });
  }
  if (req.method === "GET" && url.pathname === "/api/admin/export") {
    const ok = db.admin && url.searchParams.get("mobile") === db.admin.mobile && hash(url.searchParams.get("password") || "") === db.admin.passwordHash;
    if (!ok) return send(res, 401, { ok: false, error: "Admin login required." });
    return send(res, 200, { ok: true, exportedAt: new Date().toISOString(), db });
  }
  if (req.method === "POST" && url.pathname === "/api/customer/join") {
    if (!body.name || !body.house) return send(res, 400, { ok: false, error: "Name + house number required." });
    if (!STREETS.includes(body.street)) return send(res, 400, { ok: false, error: "Pick a valid street." });
    let c = db.customers.find(x => x.name.toLowerCase() === String(body.name).toLowerCase() && String(x.house).toLowerCase() === String(body.house).toLowerCase());
    if (!c) { c = { id: uid(), name: body.name, house: body.house, mobile: body.mobile || "", street: body.street, joinedAt: Date.now() }; db.customers.push(c); }
    else { c.mobile = body.mobile || c.mobile; c.street = body.street; (db.fcmTokens || []).forEach(t => { if (t.customerId === c.id) t.street = c.street; }); }
    await saveDb(db); return send(res, 200, { ok: true, customerId: c.id });
  }
  if (req.method === "POST" && url.pathname === "/api/customer/update") {
    const c = db.customers.find(x => x.id === body.customerId);
    if (!c) return send(res, 404, { ok: false, error: "Customer not found." });
    if (body.name) c.name = body.name; if (body.house) c.house = body.house;
    if (body.mobile !== undefined) c.mobile = body.mobile;
    if (body.street && STREETS.includes(body.street)) { c.street = body.street; (db.fcmTokens || []).forEach(t => { if (t.customerId === c.id) t.street = c.street; }); }
    await saveDb(db); return send(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/booking") {
    const c = db.customers.find(x => x.id === body.customerId);
    if (!c) return send(res, 404, { ok: false, error: "Customer not found." });
    if (body.notToday) {
      const days = [1, 2, 3, 7].includes(Number(body.days)) ? Number(body.days) : 1;
      db.absences = db.absences.filter(a => a.customerId !== c.id);
      db.absences.push({ customerId: c.id, start: t, days, end: addDays(t, days) });
      if (db.bookings[t]) delete db.bookings[t][c.id];
      await saveDb(db); return send(res, 200, { ok: true, pausedUntil: addDays(t, days) });
    }
    const cans = Math.min(4, Math.max(1, Number(body.cans) || 1));
    db.absences = db.absences.filter(a => !(a.customerId === c.id && t >= a.start && t < a.end)); // booking cancels pause
    if (db.delivered && db.delivered[t]) delete db.delivered[t][c.id]; // booking again cancels a Delivered mark
    if (!db.bookings[t]) db.bookings[t] = {};
    db.bookings[t][c.id] = cans; await saveDb(db);
    return send(res, 200, { ok: true, cans });
  }
  if (req.method === "POST" && url.pathname === "/api/booking/delivered") {
    // One booking marked delivered: it leaves Today's Bookings and every
    // total for good. Idempotent — marking an already-delivered booking
    // again still answers ok. Re-booking (POST /api/booking) clears the
    // mark, so the booking reappears. Matches the v1.4 APK's call.
    const adm = await checkAdmin(body);
    if (adm === "locked") return send(res, 429, { ok: false, error: "Too many wrong attempts — locked for 5 minutes." });
    if (!adm) return send(res, 401, { ok: false, error: "Admin login required." });
    const cid = body.bookingId || body.customerId;
    const day = /^\d{4}-\d{2}-\d{2}$/.test(body.day || "") ? body.day : t;
    if (!db.delivered) db.delivered = {};
    if (!db.delivered[day]) db.delivered[day] = {};
    if (db.delivered[day][cid]) return send(res, 200, { ok: true, delivered: true, customerId: cid, day, alreadyDelivered: true });
    const todays = db.bookings[day] || {};
    if (!todays[cid]) return send(res, 404, { ok: false, error: "No booking for this customer on that day." });
    db.delivered[day][cid] = true;
    delete db.bookings[day][cid];
    await saveDb(db);
    return send(res, 200, { ok: true, delivered: true, customerId: cid, day });
  }
  if (req.method === "POST" && url.pathname === "/api/booking/clear-all-delivered") {
    // Every booking of the day marked delivered in one go. Paused
    // customers hold no booking, so they are naturally excluded.
    const adm = await checkAdmin(body);
    if (adm === "locked") return send(res, 429, { ok: false, error: "Too many wrong attempts — locked for 5 minutes." });
    if (!adm) return send(res, 401, { ok: false, error: "Admin login required." });
    const day = /^\d{4}-\d{2}-\d{2}$/.test(body.day || "") ? body.day : t;
    const todays = db.bookings[day] || {};
    const ids = Object.keys(todays).filter(cid => !isPaused(cid, day));
    if (!db.delivered) db.delivered = {};
    if (!db.delivered[day]) db.delivered[day] = {};
    ids.forEach(cid => { db.delivered[day][cid] = true; delete db.bookings[day][cid]; });
    await saveDb(db);
    return send(res, 200, { ok: true, deliveredCount: ids.length, day });
  }
  if (req.method === "POST" && url.pathname === "/api/customer/delete") {
    // Admin-only removal of a customer: their bookings (all days),
    // pauses, delivered marks and FCM token go with them. This is how
    // the test customers are cleaned from live data before launch.
    // Matches the v1.4 APK's call (it first verifies the admin password
    // via /api/admin/login, then calls this endpoint).
    const adm = await checkAdmin(body);
    if (adm === "locked") return send(res, 429, { ok: false, error: "Too many wrong attempts — locked for 5 minutes." });
    if (!adm) return send(res, 401, { ok: false, error: "Admin login required." });
    const c = db.customers.find(x => x.id === body.customerId);
    if (!c) return send(res, 404, { ok: false, error: "Customer not found." });
    const id = c.id;
    db.customers = db.customers.filter(x => x.id !== id);
    Object.keys(db.bookings).forEach(d => { delete db.bookings[d][id]; });
    if (db.delivered) Object.keys(db.delivered).forEach(d => { delete db.delivered[d][id]; });
    db.absences = db.absences.filter(a => a.customerId !== id);
    db.fcmTokens = (db.fcmTokens || []).filter(tok => tok.customerId !== id);
    await saveDb(db);
    return send(res, 200, { ok: true, removed: true, customerId: id });
  }
  if (req.method === "POST" && url.pathname === "/api/absence/cancel") {
    db.absences = db.absences.filter(a => a.customerId !== body.customerId); await saveDb(db);
    return send(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/alarm") {
    if ((await checkAdmin(body)) !== db.admin) return send(res, 401, { ok: false, error: "Admin login required." });
    const kind = body.kind;
    if (!["arrived", "tenmin", "notcoming", "parking"].includes(kind)) return send(res, 400, { ok: false, error: "Bad alarm kind." });
    if (kind === "arrived" && !body.street) return send(res, 400, { ok: false, error: "Arrived alarm needs a street." });
    if (kind === "arrived") {
      const last = db.lastArrivedAt[body.street] || 0;
      if (Date.now() - last < 2 * 60 * 1000) return send(res, 429, { ok: false, error: "Wait 2 minutes before ringing this street again." });
      db.lastArrivedAt[body.street] = Date.now();
    }
    // Delivery count: who SHOULD get it (server-side truth, pause + street filters).
    const targets = db.customers.filter(c => {
      if (isPaused(c.id, t)) return false;
      if (kind === "parking" || kind === "notcoming") return true;
      return !body.street || c.street === body.street;
    });
    const alarm = { id: uid(), kind, street: kind === "parking" ? null : (body.street || null),
      message: String(body.message || "").slice(0, 120), ts: Date.now(), stopped: false, deliveredCount: targets.length };
    db.alarms.push(alarm); await saveDb(db);
    // Closed-app push: fire-and-forget (never delays the alarm response).
    // The result lands on the alarm record for diagnostics.
    const fcmInfo = { configured: !!loadServiceAccount(), targets: targets.length };
    sendAlarmPush(targets, alarm).then(r => { alarm.fcm = r; saveDb(db); }).catch(() => {});
    return send(res, 200, { ok: true, alarmId: alarm.id, deliveredCount: targets.length, fcm: fcmInfo });
  }
  if (req.method === "POST" && url.pathname === "/api/fcm/register") {
    // A customer's phone registers its FCM token after login (and on
    // token refresh). One live token per customer — a re-install or a
    // refresh replaces the old one. The token is useless without the
    // matching customerId, and it is never shown to anyone else.
    const token = String(body.token || "").trim();
    if (!body.customerId || token.length < 20) return send(res, 400, { ok: false, error: "customerId + a valid FCM token are required." });
    const c = db.customers.find(x => x.id === body.customerId);
    if (!c) return send(res, 404, { ok: false, error: "Customer not found." });
    if (!Array.isArray(db.fcmTokens)) db.fcmTokens = [];
    db.fcmTokens = db.fcmTokens.filter(t => t.customerId !== c.id && t.token !== token);
    db.fcmTokens.push({ customerId: c.id, token, street: body.street || c.street, updatedAt: Date.now() });
    await saveDb(db);
    return send(res, 200, { ok: true });
  }
  if (req.method === "GET" && url.pathname === "/api/fcm/status") {
    const sa = loadServiceAccount();
    return send(res, 200, { ok: true, configured: !!sa, projectId: sa ? sa.projectId : null,
      tokenCount: (db.fcmTokens || []).length });
  }
  if (req.method === "POST" && url.pathname === "/api/stop-alarm") {
    if ((await checkAdmin(body)) !== db.admin) return send(res, 401, { ok: false, error: "Admin login required." });
    const last = db.alarms.filter(a => !a.stopped).slice(-1)[0];
    if (last) { last.stopped = true; await saveDb(db); }
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { ok: false, error: "Not found: " + req.method + " " + url.pathname });
});

// Storage loads first (Supabase, or db.json fallback); the server only
// starts listening once the data is in memory, so no request can ever
// see an empty store while a load is still in flight.
initStore().then(() => {
  server.listen(PORT, () => console.log("Pani Alarm API v1.4.0 running on port " + PORT + " (storage: " + storeMode + ")"));
});
