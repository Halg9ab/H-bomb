/* =============================================================================
 * app.js — Life Log (single-page app)
 * Plain ES modules, Firebase (Auth + Firestore) loaded from the CDN.
 * Nothing here needs editing for normal use — all your values live in config.js.
 *
 * Data model (per signed-in user, uid):
 *   users/{uid}/diet/{YYYY-MM-DD}      -> { goal:Number|null, entries:[...] }
 *     entry: { id, name, grams, calories, protein, carbs, fat, ts }
 *   users/{uid}/savings/{autoId}       -> { date, amount, note, createdAt }
 *   users/{uid}/spending/{autoId}      -> { date, amount, category, note, createdAt }
 *   users/{uid}/schedule/{autoId}      -> { when, title, createdAt }
 * ========================================================================== */

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect,
  getRedirectResult, onAuthStateChanged, signOut, setPersistence,
  browserLocalPersistence,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, doc, collection, onSnapshot, setDoc, getDoc,
  deleteDoc, addDoc, query, serverTimestamp, arrayUnion,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

/* ---------------------------------------------------------------------------
 * Config + small helpers
 * ------------------------------------------------------------------------- */
const CFG = window.APP_CONFIG || {};
const TZ = CFG.timezone || "Asia/Bahrain";
const CURRENCY = CFG.currency || "";
const DEFAULT_GOAL = Number(CFG.defaultCalorieGoal) || 2000;

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const num = (v) => { const n = parseFloat(v); return isFinite(n) ? n : 0; };
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add("hidden"), 1900);
}

function fmtMoney(n) {
  const v = Number(n) || 0;
  const s = v.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 3 });
  return CURRENCY ? `${s} ${CURRENCY}` : s;
}

/* ---- Timezone-aware "day" handling (a day = 00:00→00:00 in TZ) ---- */
// Calendar date string "YYYY-MM-DD" for a moment, in the configured timezone.
function tzDayKey(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(date); // en-CA => YYYY-MM-DD
}
// Shift a "YYYY-MM-DD" key by whole days (pure calendar math, TZ-safe).
function shiftKey(key, delta) {
  const [y, m, d] = key.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}
// Friendly label for a day key relative to "today" in TZ.
function dayLabel(key) {
  const today = tzDayKey();
  if (key === today) return "Today";
  if (key === shiftKey(today, -1)) return "Yesterday";
  if (key === shiftKey(today, 1)) return "Tomorrow";
  const [y, m, d] = key.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString(undefined, {
    weekday: "short", day: "numeric", month: "short", timeZone: "UTC",
  });
}
// ms from now until the next midnight in TZ (for auto day-rollover).
function msUntilNextTzMidnight() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TZ, hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date());
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  const elapsed = get("hour") * 3600 + get("minute") * 60 + get("second");
  return (86400 - elapsed) * 1000 + 1500; // +1.5s buffer
}

/* ---------------------------------------------------------------------------
 * App state
 * ------------------------------------------------------------------------- */
const state = {
  uid: null,
  db: null,
  auth: null,
  selectedKey: tzDayKey(),   // which day the Diet tab is showing
  todayKey: tzDayKey(),
  selectedData: { goal: null, entries: [] }, // live cache of selected diet day
  todayCals: 0,              // today's calories (for dashboard)
  savingsTotal: 0,
  spendToday: 0,
  spendMonth: 0,
  nextEvent: null,
  unsub: { selected: null, today: null, savings: null, spending: null, schedule: null },
};

/* ===========================================================================
 * BOOT
 * ======================================================================== */
function configLooksFilled() {
  const f = CFG.firebase || {};
  return f.apiKey && !String(f.apiKey).startsWith("PASTE") &&
         f.projectId && !String(f.projectId).startsWith("PASTE");
}

async function boot() {
  if (!configLooksFilled()) {
    $("#boot-error").classList.remove("hidden");
    $("#boot-error").innerHTML =
      "⚠️ Firebase isn't configured yet. Open <b>config.js</b> and paste your " +
      "Firebase values (and your Worker URL), then reload.";
    $("#auth-screen").classList.remove("hidden");
    $("#btn-google").disabled = true;
    return;
  }

  // Wire up the UI (tabs, pager, forms) FIRST, so gestures work even if
  // Firebase init has a hiccup.
  wireStaticUI();
  registerServiceWorker();

  const app = initializeApp(CFG.firebase);
  state.auth = getAuth(app);
  state.db = getFirestore(app);

  try { await setPersistence(state.auth, browserLocalPersistence); } catch (_) {}

  // If we came back from a redirect sign-in, surface any error.
  try { await getRedirectResult(state.auth); } catch (e) { showAuthError(e); }

  onAuthStateChanged(state.auth, (user) => {
    if (user) onSignedIn(user);
    else onSignedOut();
  });
}

// Turn a Firebase auth error into a clear, actionable message.
function authErrorMessage(e) {
  const code = (e && e.code) || "";
  const host = location.hostname || "your site";
  switch (code) {
    case "auth/unauthorized-domain":
      return `This domain isn't allowed in Firebase. Add "${host}" in Firebase Console → Authentication → Settings → Authorized domains, then reload.`;
    case "auth/operation-not-allowed":
      return "Google sign-in isn't turned on. In Firebase Console → Authentication → Sign-in method, enable Google.";
    case "auth/configuration-not-found":
      return "Auth isn't set up in Firebase yet. Enable Google sign-in in Firebase Console → Authentication.";
    case "auth/network-request-failed":
      return "Network error reaching Google. Check your connection and try again.";
    case "auth/popup-blocked":
    case "auth/popup-closed-by-user":
    case "auth/cancelled-popup-request":
      return "The Google popup was blocked or closed. If you're using the installed app icon, try opening the site in Safari to sign in the first time.";
    default:
      return (e && (e.message || e.code)) || "Sign-in failed. Please try again.";
  }
}

function showAuthError(e) {
  if (!e) return;
  console.error("[auth]", e);               // full detail in the browser console
  const el = $("#auth-error");
  if (el) el.textContent = authErrorMessage(e);
}

/* ---- Auth ---- */
async function doGoogleSignIn() {
  $("#auth-error").textContent = "";
  if (!state.auth) { $("#auth-error").textContent = "Firebase didn't start. Check your config.js values."; return; }
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  try {
    await signInWithPopup(state.auth, provider);
  } catch (e) {
    console.error("[auth popup]", e);
    // Popups are often blocked inside installed iOS PWAs → fall back to redirect.
    if (["auth/popup-blocked", "auth/popup-closed-by-user", "auth/cancelled-popup-request",
         "auth/operation-not-supported-in-this-environment"].includes(e.code)) {
      $("#auth-error").textContent = "Opening Google sign-in…";
      try { await signInWithRedirect(state.auth, provider); return; } catch (e2) { showAuthError(e2); }
    } else {
      showAuthError(e);
    }
  }
}

function onSignedIn(user) {
  // Lock to allowed account(s): kick out anyone who isn't on the list.
  const allow = (CFG.allowedUids || []).filter(Boolean);
  if (allow.length && !allow.includes(user.uid)) {
    $("#app").classList.add("hidden");
    $("#auth-screen").classList.remove("hidden");
    $("#auth-error").textContent = "This account isn't allowed. Signing out…";
    signOut(state.auth);
    return;
  }

  state.uid = user.uid;
  $("#auth-screen").classList.add("hidden");
  $("#app").classList.remove("hidden");

  // Account chip
  const av = $("#account-avatar");
  av.src = user.photoURL || "icons/icon-192.png";
  av.referrerPolicy = "no-referrer";
  $("#account-email").textContent = user.email || "";
  $("#account-uid").textContent = "User ID: " + user.uid;

  // reset to today on fresh sign-in
  state.todayKey = tzDayKey();
  state.selectedKey = state.todayKey;

  subscribeAll();
  selectDay(state.selectedKey);
  scheduleMidnightRollover();
}

function onSignedOut() {
  state.uid = null;
  unsubscribeAll();
  $("#app").classList.add("hidden");
  $("#auth-screen").classList.remove("hidden");
}

/* ---------------------------------------------------------------------------
 * Firestore paths + subscriptions
 * ------------------------------------------------------------------------- */
const dietRef = (key) => doc(state.db, "users", state.uid, "diet", key);
const col = (name) => collection(state.db, "users", state.uid, name);

function unsubscribeAll() {
  Object.keys(state.unsub).forEach((k) => { if (state.unsub[k]) { state.unsub[k](); state.unsub[k] = null; } });
}

function subscribeAll() {
  // tidy up any existing collection/today listeners first (rollover re-subscribes)
  ["today", "savings", "spending", "schedule"].forEach((k) => {
    if (state.unsub[k]) { state.unsub[k](); state.unsub[k] = null; }
  });

  // today's diet (dashboard calories)
  state.unsub.today = onSnapshot(dietRef(state.todayKey), (snap) => {
    const d = snap.data() || { entries: [] };
    state.todayCals = (d.entries || []).reduce((s, e) => s + num(e.calories), 0);
    state.todayGoal = d.goal ?? DEFAULT_GOAL;
    renderDashboard();
  });

  // savings
  state.unsub.savings = onSnapshot(col("savings"), (snap) => {
    const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.date || "").localeCompare(a.date || ""));
    state.savingsTotal = rows.reduce((s, r) => s + num(r.amount), 0);
    renderSavings(rows);
    renderDashboard();
  });

  // spending
  state.unsub.spending = onSnapshot(col("spending"), (snap) => {
    const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.date || "").localeCompare(a.date || ""));
    const today = state.todayKey;
    const month = today.slice(0, 7);
    state.spendToday = rows.filter((r) => r.date === today).reduce((s, r) => s + num(r.amount), 0);
    state.spendMonth = rows.filter((r) => (r.date || "").startsWith(month)).reduce((s, r) => s + num(r.amount), 0);
    renderSpending(rows);
    renderDashboard();
  });

  // schedule
  state.unsub.schedule = onSnapshot(col("schedule"), (snap) => {
    const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (a.when || "").localeCompare(b.when || ""));
    const now = new Date();
    state.nextEvent = rows.find((r) => r.when && new Date(r.when) >= now) || null;
    renderSchedule(rows);
    renderDashboard();
  });
}

// (Re)subscribe to the currently-selected diet day.
function selectDay(key) {
  state.selectedKey = key;
  $("#day-pick").textContent = dayLabel(key);
  if (state.unsub.selected) state.unsub.selected();
  state.unsub.selected = onSnapshot(dietRef(key), (snap) => {
    const d = snap.data() || { goal: null, entries: [] };
    state.selectedData = { goal: d.goal ?? null, entries: d.entries || [] };
    renderDiet();
  });
}

/* ---------------------------------------------------------------------------
 * Midnight rollover — advance to the new day automatically
 * ------------------------------------------------------------------------- */
function scheduleMidnightRollover() {
  clearTimeout(scheduleMidnightRollover._t);
  scheduleMidnightRollover._t = setTimeout(() => {
    const wasToday = state.selectedKey === state.todayKey;
    state.todayKey = tzDayKey();
    // re-point the "today" diet listener at the new day
    subscribeAll();
    if (wasToday) selectDay(state.todayKey);
    scheduleMidnightRollover(); // schedule the next one
    toast("New day — rolled over to " + dayLabel(state.todayKey));
  }, msUntilNextTzMidnight());
}

/* ===========================================================================
 * RENDERERS
 * ======================================================================== */
function renderDashboard() {
  const goal = state.todayGoal || DEFAULT_GOAL;
  const cal = Math.round(state.todayCals);
  const left = Math.max(0, goal - cal);
  $("#dash-cal").textContent = cal;
  $("#dash-cal-sub").textContent = `${cal} of ${goal} • ${left} left`;
  $("#dash-cal-bar").style.width = Math.min(100, goal ? (cal / goal) * 100 : 0) + "%";

  $("#dash-spent").textContent = fmtMoney(state.spendToday).replace(" " + CURRENCY, "");
  $("#dash-cur1").textContent = CURRENCY;
  $("#dash-spent-sub").textContent = `This month: ${fmtMoney(state.spendMonth)}`;

  $("#dash-savings").textContent = fmtMoney(state.savingsTotal).replace(" " + CURRENCY, "");
  $("#dash-cur2").textContent = CURRENCY;
  $("#dash-savings-sub").textContent = "Total saved";

  const nx = state.nextEvent;
  $("#dash-next").innerHTML = nx
    ? `<strong>${esc(nx.title)}</strong><br><span class="muted small">${esc(fmtWhen(nx.when))}</span>`
    : '<span class="muted">Nothing scheduled</span>';
}

function fmtWhen(whenStr) {
  if (!whenStr) return "";
  const dt = new Date(whenStr);
  if (isNaN(dt)) return whenStr;
  return dt.toLocaleString(undefined, {
    weekday: "short", day: "numeric", month: "short",
    hour: "numeric", minute: "2-digit",
  });
}

/* ---- DIET ---- */
function dietTotals(entries) {
  return entries.reduce((t, e) => ({
    cal: t.cal + num(e.calories), p: t.p + num(e.protein),
    c: t.c + num(e.carbs), f: t.f + num(e.fat),
  }), { cal: 0, p: 0, c: 0, f: 0 });
}

function renderDiet() {
  const { goal, entries } = state.selectedData;
  const g = goal ?? DEFAULT_GOAL;
  const t = dietTotals(entries);
  const cal = Math.round(t.cal);
  const left = g - cal;

  // goal input (don't fight the user while they type)
  const gi = $("#goal-input");
  if (document.activeElement !== gi) gi.value = g;

  // ring
  const circ = 326.7;
  const pct = g ? Math.min(1, cal / g) : 0;
  $("#ring-fg").style.strokeDashoffset = circ * (1 - pct);
  $("#ring-cal").textContent = cal;
  $("#goal-left").textContent = (left >= 0 ? left + " kcal" : Math.abs(left) + " over");
  $("#macros-sum").textContent = `P ${Math.round(t.p)}g · C ${Math.round(t.c)}g · F ${Math.round(t.f)}g`;

  // list
  const list = $("#diet-list");
  if (!entries.length) {
    list.innerHTML = '<div class="empty">Nothing logged for ' + esc(dayLabel(state.selectedKey)) + '.</div>';
  } else {
    list.innerHTML = entries.map((e) => `
      <div class="entry">
        <div class="entry-main">
          <div class="entry-title">${esc(e.name)}</div>
          <div class="entry-sub">${num(e.grams)}g · P ${Math.round(num(e.protein))} · C ${Math.round(num(e.carbs))} · F ${Math.round(num(e.fat))}</div>
        </div>
        <div class="entry-amount">${Math.round(num(e.calories))} kcal</div>
        <div class="entry-actions">
          <button data-edit="${esc(e.id)}" aria-label="Edit">✏️</button>
          <button data-del="${esc(e.id)}" aria-label="Delete">🗑️</button>
        </div>
      </div>`).join("");
  }

  $("#tot-cal").textContent = cal;
  $("#tot-p").textContent = Math.round(t.p);
  $("#tot-c").textContent = Math.round(t.c);
  $("#tot-f").textContent = Math.round(t.f);
}

/* ---- SAVINGS ---- */
function renderSavings(rows) {
  $("#sav-total").textContent = fmtMoney(state.savingsTotal).replace(" " + CURRENCY, "");
  $("#sav-cur").textContent = CURRENCY;
  const list = $("#sav-list");
  list.innerHTML = rows.length ? rows.map((r) => `
    <div class="entry">
      <div class="entry-main">
        <div class="entry-title">${fmtMoney(r.amount)}</div>
        <div class="entry-sub">${esc(r.date)}${r.note ? " · " + esc(r.note) : ""}</div>
      </div>
      <div class="entry-actions"><button data-del-sav="${esc(r.id)}" aria-label="Delete">🗑️</button></div>
    </div>`).join("") : '<div class="empty">No savings yet.</div>';
}

/* ---- SPENDING ---- */
function renderSpending(rows) {
  $("#spend-today").textContent = fmtMoney(state.spendToday).replace(" " + CURRENCY, "");
  $("#spend-month").textContent = fmtMoney(state.spendMonth).replace(" " + CURRENCY, "");
  $("#spend-cur1").textContent = CURRENCY;
  $("#spend-cur2").textContent = CURRENCY;

  const list = $("#spend-list");
  if (!rows.length) { list.innerHTML = '<div class="empty">No expenses yet.</div>'; return; }

  // group by day
  const groups = {};
  rows.forEach((r) => { (groups[r.date] = groups[r.date] || []).push(r); });
  const keys = Object.keys(groups).sort((a, b) => b.localeCompare(a));
  list.innerHTML = keys.map((k) => {
    const dayTotal = groups[k].reduce((s, r) => s + num(r.amount), 0);
    const items = groups[k].map((r) => `
      <div class="entry">
        <div class="entry-main">
          <div class="entry-title">${esc(r.category || "Expense")}</div>
          <div class="entry-sub">${r.note ? esc(r.note) : "&nbsp;"}</div>
        </div>
        <div class="entry-amount">${fmtMoney(r.amount)}</div>
        <div class="entry-actions"><button data-del-spend="${esc(r.id)}" aria-label="Delete">🗑️</button></div>
      </div>`).join("");
    return `<div class="group-head">${esc(dayLabel(k))}<span class="group-total">${fmtMoney(dayTotal)}</span></div>${items}`;
  }).join("");
}

/* ---- SCHEDULE ---- */
function renderSchedule(rows) {
  const list = $("#sch-list");
  if (!rows.length) { list.innerHTML = '<div class="empty">Nothing scheduled.</div>'; return; }
  const groups = {};
  rows.forEach((r) => { const k = (r.when || "").slice(0, 10); (groups[k] = groups[k] || []).push(r); });
  const keys = Object.keys(groups).sort((a, b) => a.localeCompare(b));
  list.innerHTML = keys.map((k) => {
    const items = groups[k].map((r) => {
      const time = r.when ? new Date(r.when).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "";
      return `
      <div class="entry">
        <div class="entry-main">
          <div class="entry-title">${esc(r.title)}</div>
          <div class="entry-sub">${esc(time)}</div>
        </div>
        <div class="entry-actions"><button data-del-sch="${esc(r.id)}" aria-label="Delete">🗑️</button></div>
      </div>`;
    }).join("");
    return `<div class="group-head">${esc(dayLabel(k))}</div>${items}`;
  }).join("");
}

/* ===========================================================================
 * MUTATIONS
 * ======================================================================== */
async function setGoal(key, value) {
  await setDoc(dietRef(key), { goal: value }, { merge: true });
}
async function addDietEntry(key, entry) {
  await setDoc(dietRef(key), { entries: arrayUnion(entry) }, { merge: true });
}
async function replaceDietEntries(key, entries) {
  await setDoc(dietRef(key), { entries }, { merge: true });
}

function newEntry({ name, grams, calories, protein, carbs, fat }) {
  return {
    id: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random())),
    name: String(name || "Food").trim(),
    grams: num(grams), calories: num(calories),
    protein: num(protein), carbs: num(carbs), fat: num(fat),
    ts: Date.now(),
  };
}

/* ===========================================================================
 * AI CHAT (via Cloudflare Worker -> Gemini)
 * ======================================================================== */
function chatAppend(role, text) {
  const log = $("#chat-log");
  const div = document.createElement("div");
  div.className = "msg " + role;
  div.textContent = text;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
  return div;
}

async function askWorker(message) {
  if (!CFG.workerUrl || String(CFG.workerUrl).startsWith("PASTE")) {
    throw new Error("AI isn't set up. Paste your Cloudflare Worker URL into config.js.");
  }
  // Abort if the worker takes too long, so the chat never hangs forever.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  let res;
  try {
    res = await fetch(CFG.workerUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message }),
      signal: ctrl.signal,
    });
  } catch (e) {
    if (e.name === "AbortError") throw new Error("Timed out — Gemini was slow. Try again.");
    throw new Error("Couldn't reach the AI. Check your connection and the Worker URL.");
  } finally {
    clearTimeout(timer);
  }
  // The worker returns a friendly 'reply' even on error statuses (e.g. 503 busy),
  // so prefer that over a raw status code when it's present.
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (data && data.reply) return { items: [], reply: data.reply };
    throw new Error(`Worker error ${res.status}. ${data && data.error ? data.error.slice(0, 160) : ""}`);
  }
  return data; // { items: [...], reply? }
}

async function handleChatSubmit(e) {
  e.preventDefault();
  const input = $("#chat-input");
  const message = input.value.trim();
  if (!message) return;
  input.value = "";
  chatAppend("user", message);

  const typing = chatAppend("bot typing", "Working it out…");
  let data;
  try {
    data = await askWorker(message);
  } catch (err) {
    typing.classList.remove("typing");
    typing.textContent = "⚠️ " + err.message;
    return;
  }
  typing.remove();

  const items = (data.items || []).map((it) => ({
    name: it.name || "Food",
    grams: num(it.grams),
    calories: num(it.calories),
    protein: num(it.protein),
    carbs: num(it.carbs),
    fat: num(it.fat),
  }));

  if (!items.length) {
    chatAppend("bot", data.reply || "I couldn't work that out. Try e.g. “250g maqluba”.");
    return;
  }
  renderParseCard(items, data.reply);
}

function renderParseCard(items, reply) {
  const log = $("#chat-log");
  const total = items.reduce((t, i) => ({
    cal: t.cal + i.calories, p: t.p + i.protein, c: t.c + i.carbs, f: t.f + i.fat,
  }), { cal: 0, p: 0, c: 0, f: 0 });

  const card = document.createElement("div");
  card.className = "parse-card";

  // target day toggle: Today (= selected day) or Yesterday (= day before selected)
  let target = state.selectedKey;
  const selLabel = dayLabel(state.selectedKey);
  const prevLabel = dayLabel(shiftKey(state.selectedKey, -1));

  card.innerHTML = `
    ${reply ? `<div class="muted small" style="margin-bottom:8px">${esc(reply)}</div>` : ""}
    ${items.map((i) => `
      <div class="pc-item">
        <span>${esc(i.name)} <span class="muted small">${i.grams ? i.grams + "g" : ""}</span></span>
        <span>${Math.round(i.calories)} kcal</span>
      </div>
      <div class="pc-macros">P ${Math.round(i.protein)}g · C ${Math.round(i.carbs)}g · F ${Math.round(i.fat)}g</div>
    `).join("")}
    <div class="pc-item" style="font-weight:700"><span>Total</span><span>${Math.round(total.cal)} kcal</span></div>
    <div class="parse-actions">
      <span class="seg" role="group">
        <button type="button" data-day="sel" class="on">${esc(selLabel)}</button>
        <button type="button" data-day="prev">${esc(prevLabel)}</button>
      </span>
      <button type="button" class="btn btn-ghost small" data-act="discard">Discard</button>
      <button type="button" class="btn btn-primary small" data-act="log">Log it</button>
    </div>`;

  card.addEventListener("click", async (ev) => {
    const seg = ev.target.closest("[data-day]");
    if (seg) {
      target = seg.dataset.day === "prev" ? shiftKey(state.selectedKey, -1) : state.selectedKey;
      $$("[data-day]", card).forEach((b) => b.classList.toggle("on", b === seg));
      return;
    }
    const act = ev.target.closest("[data-act]");
    if (!act) return;
    if (act.dataset.act === "discard") { card.remove(); return; }
    // log it
    try {
      for (const i of items) await addDietEntry(target, newEntry(i));
      card.remove();
      chatAppend("bot", `Logged ${items.length} item${items.length > 1 ? "s" : ""} to ${dayLabel(target)}. ✅`);
      toast("Logged to " + dayLabel(target));
    } catch (err) {
      chatAppend("bot", "⚠️ Couldn't save: " + err.message);
    }
  });

  log.appendChild(card);
  log.scrollTop = log.scrollHeight;
}

/* ===========================================================================
 * MODAL (manual add / edit diet entry)
 * ======================================================================== */
function openEntryModal(title, initial, onSave) {
  const body = $("#modal-body");
  const fields = [
    ["name", "Name", "text"], ["grams", "Grams", "number"],
    ["calories", "Calories", "number"], ["protein", "Protein (g)", "number"],
    ["carbs", "Carbs (g)", "number"], ["fat", "Fat (g)", "number"],
  ];
  body.className = "modal-body-grid";
  body.innerHTML = fields.map(([k, label, type]) => `
    <div><label>${label}</label>
      <input data-k="${k}" type="${type}" ${type === "number" ? 'inputmode="decimal" step="any"' : ""}
             value="${esc(initial[k] ?? "")}"></div>`).join("");
  $("#modal-title").textContent = title;
  $("#modal").classList.remove("hidden");

  $("#modal-save").onclick = async () => {
    const vals = {};
    $$("#modal-body [data-k]").forEach((i) => { vals[i.dataset.k] = i.value; });
    if (!vals.name.trim()) { toast("Name required"); return; }
    try { await onSave(vals); $("#modal").classList.add("hidden"); }
    catch (err) { toast("Error: " + err.message); }
  };
}
function closeModal() { $("#modal").classList.add("hidden"); }

/* ===========================================================================
 * STATIC UI WIRING
 * ======================================================================== */
const TAB_ORDER = ["dashboard", "diet", "savings", "spending", "schedule"];
const TAB_TITLES = { dashboard: "Dashboard", diet: "Diet", savings: "Savings", spending: "Spending", schedule: "Schedule" };
let currentTab = "dashboard";
let suppressClick = false; // set true right after a bar-drag so the click doesn't double-fire

const pageEl = () => $(".content");
const pageWidth = () => { const c = pageEl(); return (c && c.clientWidth) || window.innerWidth; };

// Reflect the (possibly fractional) page position on the title, tabs and pill.
function updateChrome(frac) {
  const clamped = Math.max(0, Math.min(TAB_ORDER.length - 1, frac));
  const ind = $(".tab-indicator");
  if (ind) ind.style.transform = `translateX(${clamped * 100}%)`; // pill glides with your finger
  const name = TAB_ORDER[Math.round(clamped)];
  if (name !== currentTab) {
    currentTab = name;
    $("#view-title").textContent = TAB_TITLES[name] || "";
    $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
  }
}

// Programmatic tab change (tapping a tab): smooth-scroll the pager to that page.
function switchTab(name) {
  const i = TAB_ORDER.indexOf(name);
  const c = pageEl();
  if (i < 0 || !c) return;
  c.scrollTo({ left: i * pageWidth(), behavior: "smooth" });
  currentTab = name; // the scroll handler keeps the pill in sync as it glides
  $("#view-title").textContent = TAB_TITLES[name] || "";
  $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
}

// Horizontal paging — the pages follow your finger, and the pill tracks along.
function wirePager() {
  const c = pageEl();
  if (!c) return;
  const ind = $(".tab-indicator");
  let ticking = false;
  c.addEventListener("scroll", () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      const frac = c.scrollLeft / (pageWidth() || 1);
      if (ind) ind.style.transform = `translateX(${Math.max(0, Math.min(TAB_ORDER.length - 1, frac)) * 100}%)`;
      updateChrome(frac);
      ticking = false;
    });
  }, { passive: true });
  // keep the current page aligned after a resize / rotation
  window.addEventListener("resize", () => { c.scrollLeft = TAB_ORDER.indexOf(currentTab) * pageWidth(); });
}

// Drag your finger ALONG the bottom bar to scrub between tabs (iOS-style).
// The pages + pill follow your finger live, then snap to the nearest tab.
function wireTabBarDrag() {
  const bar = $(".tabbar");
  const c = pageEl();
  if (!bar || !c) return;

  // continuous tab index (0..n-1) for a finger x-position on the bar
  const idxFromX = (x) => {
    const r = bar.getBoundingClientRect();
    const pad = 8; // matches the bar's padding
    const inner = r.width - pad * 2;
    const f = inner > 0 ? (x - r.left - pad) / inner : 0; // 0..1 across the tabs
    return Math.max(0, Math.min(TAB_ORDER.length - 1, f * TAB_ORDER.length - 0.5));
  };

  let dragging = false, moved = false, startX = 0;

  bar.addEventListener("pointerdown", (e) => {
    dragging = true; moved = false; startX = e.clientX;
    c.style.scrollSnapType = "none";       // don't fight us while scrubbing
    try { bar.setPointerCapture(e.pointerId); } catch (_) {}
  });

  bar.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    if (Math.abs(e.clientX - startX) > 4) moved = true;
    e.preventDefault();
    c.scrollLeft = idxFromX(e.clientX) * pageWidth(); // pages + pill track the finger
  });

  const finish = (e) => {
    if (!dragging) return;
    dragging = false;
    c.style.scrollSnapType = "";
    const x = (e.clientX != null) ? e.clientX : startX;
    const idx = Math.round(idxFromX(x));
    c.scrollTo({ left: idx * pageWidth(), behavior: "smooth" }); // liquid snap
    if (moved) { suppressClick = true; setTimeout(() => { suppressClick = false; }, 400); }
  };
  bar.addEventListener("pointerup", finish);
  bar.addEventListener("pointercancel", finish);
}

function wireStaticUI() {
  // sign in / out
  $("#btn-google").addEventListener("click", doGoogleSignIn);
  $("#btn-signout").addEventListener("click", () => signOut(state.auth));
  $("#btn-copy-uid").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(state.uid || ""); toast("User ID copied"); }
    catch (_) { toast(state.uid || "No ID"); } // fallback: show it so it can be copied by hand
  });
  $("#account-chip").addEventListener("click", (e) => {
    if (e.target.closest("#btn-signout") || e.target.closest("#btn-copy-uid")) return;
    $("#account-menu").classList.toggle("hidden");
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#account-chip")) $("#account-menu").classList.add("hidden");
  });

  // tabs (tap scrolls the pager; ignored right after a bar-drag)
  $$(".tab").forEach((t) => t.addEventListener("click", () => { if (!suppressClick) switchTab(t.dataset.tab); }));

  // horizontal paging — swipe the pages, or drag along the bottom bar
  wirePager();
  wireTabBarDrag();

  // ---- Diet: day navigation ----
  $("#day-prev").addEventListener("click", () => selectDay(shiftKey(state.selectedKey, -1)));
  $("#day-next").addEventListener("click", () => selectDay(shiftKey(state.selectedKey, 1)));
  const dateInput = $("#day-input");
  $("#day-pick").addEventListener("click", () => {
    dateInput.value = state.selectedKey;
    if (dateInput.showPicker) { try { dateInput.showPicker(); return; } catch (_) {} }
    dateInput.focus(); dateInput.click();
  });
  dateInput.addEventListener("change", () => { if (dateInput.value) selectDay(dateInput.value); });

  // ---- Diet: goal (debounced save) ----
  let goalTimer;
  $("#goal-input").addEventListener("input", (e) => {
    clearTimeout(goalTimer);
    const v = Math.max(0, Math.round(num(e.target.value)));
    goalTimer = setTimeout(() => setGoal(state.selectedKey, v).catch((err) => toast(err.message)), 500);
  });

  // ---- Diet: manual add ----
  $("#btn-add-manual").addEventListener("click", () => {
    openEntryModal("Add food", {}, async (vals) => {
      await addDietEntry(state.selectedKey, newEntry(vals));
      toast("Added");
    });
  });

  // ---- Diet: edit / delete (event delegation) ----
  $("#diet-list").addEventListener("click", (e) => {
    const ed = e.target.closest("[data-edit]");
    const dl = e.target.closest("[data-del]");
    if (ed) {
      const entry = state.selectedData.entries.find((x) => x.id === ed.dataset.edit);
      if (!entry) return;
      openEntryModal("Edit food", entry, async (vals) => {
        const updated = state.selectedData.entries.map((x) =>
          x.id === entry.id ? { ...newEntry(vals), id: entry.id, ts: entry.ts } : x);
        await replaceDietEntries(state.selectedKey, updated);
        toast("Saved");
      });
    } else if (dl) {
      if (!confirm("Delete this entry?")) return;
      const updated = state.selectedData.entries.filter((x) => x.id !== dl.dataset.del);
      replaceDietEntries(state.selectedKey, updated).catch((err) => toast(err.message));
    }
  });

  // ---- Diet: chat ----
  $("#chat-form").addEventListener("submit", handleChatSubmit);

  // ---- Modal close ----
  $("#modal-cancel").addEventListener("click", closeModal);
  $("#modal").addEventListener("click", (e) => { if (e.target.id === "modal") closeModal(); });

  // ---- Savings form ----
  $("#sav-date").value = state.todayKey;
  $("#sav-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    await addDoc(col("savings"), {
      date: $("#sav-date").value || tzDayKey(),
      amount: num($("#sav-amount").value),
      note: $("#sav-note").value.trim(),
      createdAt: serverTimestamp(),
    });
    $("#sav-amount").value = ""; $("#sav-note").value = "";
    toast("Saved");
  });
  $("#sav-list").addEventListener("click", (e) => {
    const b = e.target.closest("[data-del-sav]");
    if (b && confirm("Delete?")) deleteDoc(doc(col("savings"), b.dataset.delSav));
  });

  // ---- Spending form ----
  $("#spend-date").value = state.todayKey;
  $("#spend-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    await addDoc(col("spending"), {
      date: $("#spend-date").value || tzDayKey(),
      amount: num($("#spend-amount").value),
      category: $("#spend-category").value.trim() || "Other",
      note: $("#spend-note").value.trim(),
      createdAt: serverTimestamp(),
    });
    $("#spend-amount").value = ""; $("#spend-category").value = ""; $("#spend-note").value = "";
    toast("Added");
  });
  $("#spend-list").addEventListener("click", (e) => {
    const b = e.target.closest("[data-del-spend]");
    if (b && confirm("Delete?")) deleteDoc(doc(col("spending"), b.dataset.delSpend));
  });

  // ---- Schedule form ----
  const pad2 = (n) => String(n).padStart(2, "0");
  const localNow = () => { const d = new Date(); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
  $("#sch-when").value = localNow(); // start with "now" so the field isn't blank
  $("#sch-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!$("#sch-when").value) { toast("Pick a date & time"); return; }
    await addDoc(col("schedule"), {
      when: $("#sch-when").value,
      title: $("#sch-title").value.trim(),
      createdAt: serverTimestamp(),
    });
    $("#sch-when").value = localNow(); $("#sch-title").value = "";
    toast("Added");
  });
  $("#sch-list").addEventListener("click", (e) => {
    const b = e.target.closest("[data-del-sch]");
    if (b && confirm("Delete?")) deleteDoc(doc(col("schedule"), b.dataset.delSch));
  });
}

/* ---- Service worker (auto-updates so new versions actually reach devices) ---- */
function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  // When a new service worker takes over, reload once to show the new version.
  const hadController = !!navigator.serviceWorker.controller;
  let refreshing = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (refreshing || !hadController) return; // skip the very first install
    refreshing = true;
    location.reload();
  });
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").then((reg) => {
      reg.update();
      setInterval(() => reg.update(), 30 * 60 * 1000); // check for updates every 30 min
    }).catch(() => {});
  });
}

/* GO */
boot();
