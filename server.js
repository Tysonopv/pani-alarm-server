/**
 * Pani Alarm — backend starter (Node.js, ZERO dependencies, only built-ins).
 *
 * Run:  node server.js            (listens on PORT env or 3000)
 * Data: ./db.json (created on first run). On Render free tier the filesystem
 *       is EPHEMERAL — use Postgres (Supabase free) for real use; see the guide.
 *       For a quick test this JSON file is fine.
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

// ---------- tiny JSON database ----------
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
let db = loadDb();
function saveDb(d) { db = d; fs.writeFileSync(DB_FILE, JSON.stringify(d, null, 2)); }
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
function checkAdmin(body) {
  // Returns admin object or null. Enforces: correct mobile + password, and lockout.
  if (!db.admin) return null;
  const now = Date.now();
  const lock = db.failedLogins[body.mobile] || { count: 0, until: 0 };
  if (lock.until > now) return "locked";
  if (body.mobile === db.admin.mobile && hash(body.password || "") === db.admin.passwordHash) {
    db.failedLogins[body.mobile] = { count: 0, until: 0 }; saveDb(db);
    return db.admin;
  }
  lock.count += 1;
  if (lock.count >= 5) { lock.until = now + 5 * 60 * 1000; lock.count = 0; }
  db.failedLogins[body.mobile] = lock; saveDb(db);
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
    saveDb(db);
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

  if (req.method === "GET" && url.pathname === "/") return send(res, 200, { ok: true, app: "Pani Alarm API", version: "1.3.0" });
  if (req.method === "GET" && url.pathname === "/api/state") return send(res, 200, publicState());

  if (req.method === "POST" && url.pathname === "/api/admin/register") {
    if (db.admin) return send(res, 400, { ok: false, error: "Admin already registered — only ONE admin mobile is allowed." });
    if (!/^[0-9]{10}$/.test(body.mobile || "") || !body.password) return send(res, 400, { ok: false, error: "Valid 10-digit mobile + password required." });
    db.admin = { mobile: body.mobile, passwordHash: hash(body.password) };
    saveDb(db); return send(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/admin/login") {
    const a = checkAdmin(body);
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
    saveDb(db);
    return send(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/admin/state") {
    const adm = checkAdmin(body);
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
    saveDb(db); return send(res, 200, { ok: true, customerId: c.id });
  }
  if (req.method === "POST" && url.pathname === "/api/customer/update") {
    const c = db.customers.find(x => x.id === body.customerId);
    if (!c) return send(res, 404, { ok: false, error: "Customer not found." });
    if (body.name) c.name = body.name; if (body.house) c.house = body.house;
    if (body.mobile !== undefined) c.mobile = body.mobile;
    if (body.street && STREETS.includes(body.street)) { c.street = body.street; (db.fcmTokens || []).forEach(t => { if (t.customerId === c.id) t.street = c.street; }); }
    saveDb(db); return send(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/booking") {
    const c = db.customers.find(x => x.id === body.customerId);
    if (!c) return send(res, 404, { ok: false, error: "Customer not found." });
    if (body.notToday) {
      const days = [1, 2, 3, 7].includes(Number(body.days)) ? Number(body.days) : 1;
      db.absences = db.absences.filter(a => a.customerId !== c.id);
      db.absences.push({ customerId: c.id, start: t, days, end: addDays(t, days) });
      if (db.bookings[t]) delete db.bookings[t][c.id];
      saveDb(db); return send(res, 200, { ok: true, pausedUntil: addDays(t, days) });
    }
    const cans = Math.min(4, Math.max(1, Number(body.cans) || 1));
    db.absences = db.absences.filter(a => !(a.customerId === c.id && t >= a.start && t < a.end)); // booking cancels pause
    if (db.delivered && db.delivered[t]) delete db.delivered[t][c.id]; // booking again cancels a Delivered mark
    if (!db.bookings[t]) db.bookings[t] = {};
    db.bookings[t][c.id] = cans; saveDb(db);
    return send(res, 200, { ok: true, cans });
  }
  if (req.method === "POST" && url.pathname === "/api/booking/delivered") {
    // One booking marked delivered: it leaves Today's Bookings and every
    // total for good. Idempotent — marking an already-delivered booking
    // again still answers ok. Re-booking (POST /api/booking) clears the
    // mark, so the booking reappears. Matches the v1.4 APK's call.
    const adm = checkAdmin(body);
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
    saveDb(db);
    return send(res, 200, { ok: true, delivered: true, customerId: cid, day });
  }
  if (req.method === "POST" && url.pathname === "/api/booking/clear-all-delivered") {
    // Every booking of the day marked delivered in one go. Paused
    // customers hold no booking, so they are naturally excluded.
    const adm = checkAdmin(body);
    if (adm === "locked") return send(res, 429, { ok: false, error: "Too many wrong attempts — locked for 5 minutes." });
    if (!adm) return send(res, 401, { ok: false, error: "Admin login required." });
    const day = /^\d{4}-\d{2}-\d{2}$/.test(body.day || "") ? body.day : t;
    const todays = db.bookings[day] || {};
    const ids = Object.keys(todays).filter(cid => !isPaused(cid, day));
    if (!db.delivered) db.delivered = {};
    if (!db.delivered[day]) db.delivered[day] = {};
    ids.forEach(cid => { db.delivered[day][cid] = true; delete db.bookings[day][cid]; });
    saveDb(db);
    return send(res, 200, { ok: true, deliveredCount: ids.length, day });
  }
  if (req.method === "POST" && url.pathname === "/api/customer/delete") {
    // Admin-only removal of a customer: their bookings (all days),
    // pauses, delivered marks and FCM token go with them. This is how
    // the test customers are cleaned from live data before launch.
    // Matches the v1.4 APK's call (it first verifies the admin password
    // via /api/admin/login, then calls this endpoint).
    const adm = checkAdmin(body);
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
    saveDb(db);
    return send(res, 200, { ok: true, removed: true, customerId: id });
  }
  if (req.method === "POST" && url.pathname === "/api/absence/cancel") {
    db.absences = db.absences.filter(a => a.customerId !== body.customerId); saveDb(db);
    return send(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/alarm") {
    if (checkAdmin(body) !== db.admin) return send(res, 401, { ok: false, error: "Admin login required." });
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
    db.alarms.push(alarm); saveDb(db);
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
    saveDb(db);
    return send(res, 200, { ok: true });
  }
  if (req.method === "GET" && url.pathname === "/api/fcm/status") {
    const sa = loadServiceAccount();
    return send(res, 200, { ok: true, configured: !!sa, projectId: sa ? sa.projectId : null,
      tokenCount: (db.fcmTokens || []).length });
  }
  if (req.method === "POST" && url.pathname === "/api/stop-alarm") {
    if (checkAdmin(body) !== db.admin) return send(res, 401, { ok: false, error: "Admin login required." });
    const last = db.alarms.filter(a => !a.stopped).slice(-1)[0];
    if (last) { last.stopped = true; saveDb(db); }
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { ok: false, error: "Not found: " + req.method + " " + url.pathname });
});

server.listen(PORT, () => console.log("Pani Alarm API running on port " + PORT));
