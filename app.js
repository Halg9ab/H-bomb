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
 *   users/{uid}/settings/budgets       -> { total:Number, cats:{ [category]:Number } }
 *   users/{uid}/jars/{autoId}          -> { name, shape, color, goal, balance, history:[...], createdAt }
 * ========================================================================== */

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect,
  getRedirectResult, onAuthStateChanged, signOut, setPersistence,
  browserLocalPersistence,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, doc, collection, onSnapshot, setDoc, getDoc,
  deleteDoc, addDoc, updateDoc, query, serverTimestamp, arrayUnion, increment,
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
  spendRows: [],             // all expenses (newest first)
  spendFilter: { cat: null, q: "" },
  period: "month",           // insights period: week | month | year
  budgets: { total: 0, cats: {} },
  jars: [],                  // piggy banks
  unsub: { selected: null, today: null, savings: null, spending: null, schedule: null, budgets: null, jars: null },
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
  ["today", "savings", "spending", "schedule", "budgets", "jars"].forEach((k) => {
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
    state.spendRows = rows;
    renderSpending(rows);
    renderInsights();
    renderBudget();
    renderDashboard();
  });

  // budgets (one settings doc)
  state.unsub.budgets = onSnapshot(doc(state.db, "users", state.uid, "settings", "budgets"), (snap) => {
    const d = snap.data() || {};
    state.budgets = { total: num(d.total), cats: d.cats || {} };
    renderBudget();
    renderDashboard();
  });

  // piggy banks
  state.unsub.jars = onSnapshot(col("jars"), (snap) => {
    state.jars = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => ((a.createdAt && a.createdAt.seconds) || 9e12) - ((b.createdAt && b.createdAt.seconds) || 9e12));
    renderJars();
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

  renderDashMoney();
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
// Known categories (emoji + canonical name). Anything you type that isn't here
// still works — it just gets a 🏷️ tag.
const CATS = [
  ["Food", "🍔"], ["Coffee", "☕"], ["Hangouts", "🎉"], ["Groceries", "🛒"],
  ["Transport", "🚗"], ["Shopping", "🛍️"], ["Bills", "🧾"], ["Subscriptions", "🔁"],
  ["Health", "💊"], ["Fun", "🎮"], ["Gifts", "🎁"], ["Other", "📦"],
];
const CAT_EMOJI = Object.fromEntries(CATS.map(([n, e]) => [n.toLowerCase(), e]));
// "food " / "FOOD" -> "Food" so the same category always groups together.
function catName(c) {
  const t = String(c || "").trim();
  if (!t) return "Other";
  const known = CATS.find(([n]) => n.toLowerCase() === t.toLowerCase());
  return known ? known[0] : t.charAt(0).toUpperCase() + t.slice(1);
}
const catEmoji = (c) => CAT_EMOJI[catName(c).toLowerCase()] || "🏷️";
const sumAmt = (rows) => rows.reduce((s, r) => s + num(r.amount), 0);
const money = (n) => fmtMoney(n);
const daysInMonth = (key) => { const [y, m] = key.split("-").map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
const shortDay = (key) => { const [y, m, d] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }); };
const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];

// Group rows into [{name, total, count}] sorted biggest first.
function byCategory(rows) {
  const m = {};
  rows.forEach((r) => { const n = catName(r.category); (m[n] = m[n] || { name: n, total: 0, count: 0 }); m[n].total += num(r.amount); m[n].count++; });
  return Object.values(m).sort((a, b) => b.total - a.total);
}

// Date window for the selected insights period, plus the matching previous window.
function periodRange(period) {
  const today = state.todayKey;
  if (period === "week") {
    const from = shiftKey(today, -6);
    return { label: "Last 7 days", from, to: today,
      prevFrom: shiftKey(from, -7), prevTo: shiftKey(today, -7), prevLabel: "previous 7 days" };
  }
  if (period === "year") {
    const y = Number(today.slice(0, 4));
    return { label: "This year", from: `${y}-01-01`, to: today,
      prevFrom: `${y - 1}-01-01`, prevTo: `${y - 1}${today.slice(4)}`, prevLabel: "same time last year" };
  }
  // month: this month so far vs the same days of last month (a fair comparison)
  const [y, m, d] = today.split("-").map(Number);
  const py = m === 1 ? y - 1 : y, pm = m === 1 ? 12 : m - 1;
  const pmStr = `${py}-${String(pm).padStart(2, "0")}`;
  const pd = Math.min(d, daysInMonth(pmStr + "-01"));
  return { label: "This month", from: today.slice(0, 8) + "01", to: today,
    prevFrom: pmStr + "-01", prevTo: `${pmStr}-${String(pd).padStart(2, "0")}`, prevLabel: "same days last month" };
}
const inRange = (rows, a, b) => rows.filter((r) => r.date && r.date >= a && r.date <= b);

// Horizontal bars: one per category, length = share of the period total.
function catBarsHTML(cats, total, { limit = 99, clickable = false } = {}) {
  if (!cats.length) return '<div class="empty">No spending in this period.</div>';
  const max = cats[0].total || 1;
  return cats.slice(0, limit).map((c) => {
    const pct = total ? Math.round((c.total / total) * 100) : 0;
    const active = state.spendFilter.cat === c.name ? " on" : "";
    return `
    <${clickable ? 'button type="button"' : "div"} class="cat-bar${active}" ${clickable ? `data-cat="${esc(c.name)}"` : ""}
         title="${esc(c.name)}: ${esc(money(c.total))} (${pct}%, ${c.count}×)">
      <span class="cb-ico">${catEmoji(c.name)}</span>
      <span class="cb-main">
        <span class="cb-row"><span class="cb-name">${esc(c.name)}</span><span class="cb-amt">${esc(money(c.total))}</span></span>
        <span class="cb-track"><span class="cb-fill" style="width:${Math.max(2, (c.total / max) * 100)}%"></span></span>
        <span class="cb-sub">${pct}% · ${c.count} ${c.count === 1 ? "time" : "times"} · avg ${esc(money(c.total / c.count))}</span>
      </span>
    </${clickable ? "button" : "div"}>`;
  }).join("");
}

function renderSpending(rows) {
  $("#spend-today").textContent = fmtMoney(state.spendToday).replace(" " + CURRENCY, "");
  $("#spend-month").textContent = fmtMoney(state.spendMonth).replace(" " + CURRENCY, "");
  $("#spend-cur1").textContent = CURRENCY;
  $("#spend-cur2").textContent = CURRENCY;

  // filter chips: All + every category you've used (biggest first)
  const allCats = byCategory(rows).map((c) => c.name);
  const f = state.spendFilter;
  $("#spend-filter").innerHTML = allCats.length ? [`<button type="button" class="chip${!f.cat ? " on" : ""}" data-fcat="">All</button>`]
    .concat(allCats.map((n) => `<button type="button" class="chip${f.cat === n ? " on" : ""}" data-fcat="${esc(n)}">${catEmoji(n)} ${esc(n)}</button>`)).join("") : "";

  const q = f.q.toLowerCase();
  const shown = rows.filter((r) => (!f.cat || catName(r.category) === f.cat) &&
    (!q || (r.note || "").toLowerCase().includes(q) || catName(r.category).toLowerCase().includes(q)));
  $("#spend-filter-sum").textContent = (f.cat || q) ? `${shown.length} · ${money(sumAmt(shown))}` : "";

  const list = $("#spend-list");
  if (!rows.length) { list.innerHTML = '<div class="empty">No expenses yet.</div>'; return; }
  if (!shown.length) { list.innerHTML = '<div class="empty">Nothing matches.</div>'; return; }

  // group by day
  const groups = {};
  shown.forEach((r) => { (groups[r.date] = groups[r.date] || []).push(r); });
  const keys = Object.keys(groups).sort((a, b) => b.localeCompare(a));
  list.innerHTML = keys.map((k) => {
    const dayTotal = groups[k].reduce((s, r) => s + num(r.amount), 0);
    const items = groups[k].map((r) => `
      <div class="entry">
        <span class="entry-ico">${catEmoji(r.category)}</span>
        <div class="entry-main">
          <div class="entry-title">${esc(catName(r.category))}</div>
          <div class="entry-sub">${r.note ? esc(r.note) : "&nbsp;"}</div>
        </div>
        <div class="entry-amount">${fmtMoney(r.amount)}</div>
        <div class="entry-actions">
          <button data-edit-spend="${esc(r.id)}" aria-label="Edit">✏️</button>
          <button data-del-spend="${esc(r.id)}" aria-label="Delete">🗑️</button>
        </div>
      </div>`).join("");
    return `<div class="group-head">${esc(dayLabel(k))}<span class="group-total">${fmtMoney(dayTotal)}</span></div>${items}`;
  }).join("");
}

function renderInsights() {
  const rows = state.spendRows;
  const R = periodRange(state.period);
  const cur = inRange(rows, R.from, R.to);
  const prev = inRange(rows, R.prevFrom, R.prevTo);
  const total = sumAmt(cur), prevTotal = sumAmt(prev);

  $("#ins-label").textContent = R.label;
  $("#ins-total").textContent = fmtMoney(total).replace(" " + CURRENCY, "");
  $("#ins-cur").textContent = CURRENCY;

  // vs previous period
  const dEl = $("#ins-delta");
  if (prevTotal > 0) {
    const ch = ((total - prevTotal) / prevTotal) * 100;
    const up = ch >= 0;
    dEl.className = "delta " + (up ? "up" : "down");
    dEl.textContent = `${up ? "▲" : "▼"} ${Math.abs(Math.round(ch))}%`;
    dEl.title = `vs ${R.prevLabel} (${money(prevTotal)})`;
  } else { dEl.className = "delta"; dEl.textContent = ""; }

  // meta line: avg per day, count, projection
  const nDays = Math.round((Date.parse(R.to) - Date.parse(R.from)) / 86400000) + 1;
  const meta = [`${cur.length} expense${cur.length === 1 ? "" : "s"}`, `avg ${money(total / nDays)}/day`];
  if (prevTotal > 0) meta.push(`${money(prevTotal)} ${R.prevLabel}`);
  if (state.period === "month") {
    const dim = daysInMonth(R.to), d = Number(R.to.slice(8));
    if (d < dim && total > 0) meta.push(`on pace for ${money((total / d) * dim)}`);
  }
  $("#ins-meta").textContent = meta.join(" · ");

  // categories
  const cats = byCategory(cur);
  $("#ins-cats").innerHTML = catBarsHTML(cats, total, { clickable: true });

  // trend bars
  let bars = [];
  if (state.period === "year") {
    const y = R.from.slice(0, 4);
    bars = MONTHS.map((mn, i) => { const k = `${y}-${String(i + 1).padStart(2, "0")}`;
      return { key: k, label: mn, short: mn[0], v: sumAmt(cur.filter((r) => r.date.startsWith(k))), future: k > R.to.slice(0, 7) }; });
  } else {
    const end = state.period === "month" ? R.from.slice(0, 8) + String(daysInMonth(R.from)).padStart(2, "0") : R.to;
    for (let k = R.from; k <= end; k = shiftKey(k, 1)) {
      bars.push({ key: k, label: shortDay(k), short: state.period === "week" ? shortDay(k).slice(0, 2) : String(Number(k.slice(8))),
        v: sumAmt(cur.filter((r) => r.date === k)), future: k > R.to });
    }
  }
  const bmax = Math.max(...bars.map((b) => b.v), 0) || 1;
  const every = bars.length > 14 ? 5 : 1; // label every 5th day in month view
  $("#ins-trend").innerHTML = bars.map((b, i) => `
    <button type="button" class="tb${b.future ? " future" : ""}${b.key === state.todayKey ? " today" : ""}"
            data-read="${esc(b.label)} · ${esc(money(b.v))}" aria-label="${esc(b.label)}: ${esc(money(b.v))}">
      <span class="tb-bar" style="height:${b.v ? Math.max(4, (b.v / bmax) * 100) : 0}%"></span>
      <span class="tb-lbl">${(i % every === 0 || every === 1) ? esc(b.short) : ""}</span>
    </button>`).join("");
  $("#ins-trend-read").textContent = "Tap a bar to see the " + (state.period === "year" ? "month" : "day");

  // top spots: group by the note ("where / what")
  const spots = {};
  cur.forEach((r) => { const n = (r.note || "").trim(); if (!n) return; const k = n.toLowerCase();
    (spots[k] = spots[k] || { name: n, total: 0, count: 0, cat: r.category }); spots[k].total += num(r.amount); spots[k].count++; });
  const top = Object.values(spots).sort((a, b) => b.total - a.total).slice(0, 5);
  $("#ins-spots").innerHTML = top.length ? top.map((s) => `
    <div class="entry">
      <span class="entry-ico">${catEmoji(s.cat)}</span>
      <div class="entry-main"><div class="entry-title">${esc(s.name)}</div>
        <div class="entry-sub">${s.count} visit${s.count === 1 ? "" : "s"} · avg ${esc(money(s.total / s.count))}</div></div>
      <div class="entry-amount">${esc(money(s.total))}</div>
    </div>`).join("") : '<div class="empty">Add a note like “Starbucks” to see your top spots.</div>';

  // plain-English takeaways
  const notes = [];
  if (cats[0] && total) notes.push(`${catEmoji(cats[0].name)} <b>${esc(cats[0].name)}</b> is your biggest spend — ${Math.round((cats[0].total / total) * 100)}% of the total.`);
  const freq = [...cats].sort((a, b) => b.count - a.count)[0];
  if (freq && freq.count > 1 && freq !== cats[0]) notes.push(`${catEmoji(freq.name)} You spend on <b>${esc(freq.name)}</b> most often — ${freq.count} times, about ${esc(money(freq.total / freq.count))} each.`);
  if (state.period !== "year") {
    const past = bars.filter((b) => !b.future);
    const big = past.reduce((a, b) => (b.v > (a ? a.v : 0) ? b : a), null);
    if (big && big.v) notes.push(`📈 Biggest day: <b>${esc(big.label)}</b> — ${esc(money(big.v))}.`);
    const zero = past.filter((b) => !b.v).length;
    if (past.length) notes.push(`🌱 ${zero} no-spend day${zero === 1 ? "" : "s"} out of ${past.length}.`);
  }
  if (prevTotal > 0) {
    const prevCats = Object.fromEntries(byCategory(prev).map((c) => [c.name, c.total]));
    const jumps = cats.map((c) => ({ ...c, diff: c.total - (prevCats[c.name] || 0) })).sort((a, b) => b.diff - a.diff);
    if (jumps[0] && jumps[0].diff > 0) notes.push(`⬆️ <b>${esc(jumps[0].name)}</b> is up ${esc(money(jumps[0].diff))} vs ${esc(R.prevLabel)}.`);
  }
  $("#ins-notes").innerHTML = notes.length ? notes.map((n) => `<li>${n}</li>`).join("") : '<li class="muted">Log a few expenses and tips will show up here.</li>';
}

// Monthly budget card (overall + per category) with "safe to spend per day".
function budgetHTML({ compact = false } = {}) {
  const B = state.budgets, month = state.todayKey.slice(0, 7);
  const rows = state.spendRows.filter((r) => (r.date || "").startsWith(month));
  const spent = sumAmt(rows);
  const catSpent = Object.fromEntries(byCategory(rows).map((c) => [c.name, c.total]));
  const catEntries = Object.entries(B.cats || {}).filter(([, v]) => num(v) > 0);
  if (!B.total && !catEntries.length) return compact ? "" : '<div class="empty">No budget yet. Tap “Set budgets” to add a monthly limit.</div>';

  const daysLeft = daysInMonth(state.todayKey) - Number(state.todayKey.slice(8)) + 1;
  const bar = (name, used, limit, ico) => {
    const pct = limit ? (used / limit) * 100 : 0;
    const cls = pct >= 100 ? "over" : pct >= 80 ? "warn" : "";
    const left = limit - used;
    return `<div class="bud-row ${cls}">
      <div class="cb-row"><span class="cb-name">${ico} ${esc(name)}</span>
        <span class="cb-amt">${esc(money(used))} <span class="muted small">/ ${esc(money(limit))}</span></span></div>
      <span class="cb-track"><span class="cb-fill" style="width:${Math.min(100, pct)}%"></span></span>
      <span class="cb-sub">${left >= 0 ? `${esc(money(left))} left` : `⚠️ ${esc(money(-left))} over`}</span>
    </div>`;
  };
  let h = "";
  if (B.total) {
    const left = B.total - spent;
    if (compact) return left >= 0
      ? `Budget: <b>${esc(money(left))}</b> left · ≈ ${esc(money(left / daysLeft))}/day for ${daysLeft} day${daysLeft === 1 ? "" : "s"}`
      : `⚠️ Budget: <b>${esc(money(-left))}</b> over this month`;
    h += `<div class="safe"><span class="muted small">Safe to spend per day</span>
      <div class="stat-mid">${left > 0 ? esc(money(left / daysLeft)) : esc(money(0)) + " — over budget"}</div>
      <span class="muted small">${daysLeft} day${daysLeft === 1 ? "" : "s"} left this month</span></div>`;
    h += bar("All spending", spent, B.total, "💰");
  }
  if (compact) return "";
  h += catEntries.sort((a, b) => num(b[1]) - num(a[1])).map(([n, v]) => bar(n, catSpent[catName(n)] || 0, num(v), catEmoji(n))).join("");
  return h;
}
function renderBudget() { const el = $("#budget-box"); if (el) el.innerHTML = budgetHTML(); }

// Dashboard mini card: top 4 categories this month + budget line.
function renderDashMoney() {
  const month = state.todayKey.slice(0, 7);
  const rows = state.spendRows.filter((r) => (r.date || "").startsWith(month));
  $("#dash-cats").innerHTML = catBarsHTML(byCategory(rows), sumAmt(rows), { limit: 4 });
  $("#dash-budget").innerHTML = budgetHTML({ compact: true });
}

function openBudgetModal() {
  const B = state.budgets;
  const used = byCategory(state.spendRows).map((c) => c.name);
  const names = [...new Set(CATS.map(([n]) => n).concat(used, Object.keys(B.cats || {}).map(catName)))];
  const body = $("#modal-body");
  body.className = "modal-body-grid budget-grid";
  body.innerHTML = `
    <div class="full"><label>💰 Monthly total</label>
      <input data-b="__total" type="number" inputmode="decimal" step="any" min="0" placeholder="e.g. 400" value="${B.total || ""}"></div>
    ${names.map((n) => `<div><label>${catEmoji(n)} ${esc(n)}</label>
      <input data-b="${esc(n)}" type="number" inputmode="decimal" step="any" min="0" placeholder="—" value="${num((B.cats || {})[n]) || ""}"></div>`).join("")}
    <p class="muted small full">Leave blank for no limit.</p>`;
  $("#modal-title").textContent = "Monthly budgets";
  $("#modal").classList.remove("hidden");
  $("#modal-save").onclick = async () => {
    const cats = {}; let total = 0;
    $$("#modal-body [data-b]").forEach((i) => {
      const v = num(i.value);
      if (i.dataset.b === "__total") total = v; else if (v > 0) cats[i.dataset.b] = v;
    });
    try {
      await setDoc(doc(state.db, "users", state.uid, "settings", "budgets"), { total, cats });
      closeModal(); toast("Budgets saved");
    } catch (err) { toast("Error: " + err.message); }
  };
}

function openExpenseModal(id) {
  const r = state.spendRows.find((x) => x.id === id);
  if (!r) return;
  const body = $("#modal-body");
  body.className = "modal-body-grid";
  body.innerHTML = `
    <div><label>Date</label><input data-k="date" type="date" value="${esc(r.date)}"></div>
    <div><label>Amount</label><input data-k="amount" type="number" inputmode="decimal" step="any" value="${esc(r.amount)}"></div>
    <div><label>Category</label><input data-k="category" type="text" list="cat-list" value="${esc(catName(r.category))}"></div>
    <div><label>Where / what</label><input data-k="note" type="text" value="${esc(r.note || "")}"></div>`;
  $("#modal-title").textContent = "Edit expense";
  $("#modal").classList.remove("hidden");
  $("#modal-save").onclick = async () => {
    const v = {}; $$("#modal-body [data-k]").forEach((i) => { v[i.dataset.k] = i.value; });
    try {
      await updateDoc(doc(col("spending"), id), {
        date: v.date || r.date, amount: num(v.amount),
        category: catName(v.category), note: v.note.trim(),
      });
      closeModal(); toast("Saved");
    } catch (err) { toast("Error: " + err.message); }
  };
}

function wireSpendingExtras() {
  // quick category chips above the form
  $("#cat-chips").innerHTML = CATS.map(([n, e]) => `<button type="button" class="chip" data-chip="${n}">${e} ${n}</button>`).join("");
  $("#cat-chips").addEventListener("click", (e) => {
    const c = e.target.closest("[data-chip]"); if (!c) return;
    $("#spend-category").value = c.dataset.chip;
    $$("#cat-chips .chip").forEach((x) => x.classList.toggle("on", x === c));
    $("#spend-amount").focus();
  });
  $("#spend-category").addEventListener("input", () => {
    const v = catName($("#spend-category").value);
    $$("#cat-chips .chip").forEach((x) => x.classList.toggle("on", x.dataset.chip === v));
  });

  // insights period switch
  $("#ins-period").addEventListener("click", (e) => {
    const b = e.target.closest("[data-period]"); if (!b) return;
    state.period = b.dataset.period;
    $$("#ins-period [data-period]").forEach((x) => x.classList.toggle("on", x === b));
    renderInsights();
  });
  // tap a category bar -> filter the history to it (tap again to clear)
  $("#ins-cats").addEventListener("click", (e) => {
    const b = e.target.closest("[data-cat]"); if (!b) return;
    state.spendFilter.cat = state.spendFilter.cat === b.dataset.cat ? null : b.dataset.cat;
    renderSpending(state.spendRows); renderInsights();
    if (state.spendFilter.cat) $("#spend-search").scrollIntoView({ behavior: "smooth", block: "center" });
  });
  // tap a trend bar -> readout
  $("#ins-trend").addEventListener("click", (e) => {
    const b = e.target.closest("[data-read]"); if (!b) return;
    $$("#ins-trend .tb").forEach((x) => x.classList.toggle("sel", x === b));
    $("#ins-trend-read").textContent = b.dataset.read;
  });

  // history filters
  $("#spend-filter").addEventListener("click", (e) => {
    const b = e.target.closest("[data-fcat]"); if (!b) return;
    state.spendFilter.cat = b.dataset.fcat || null;
    renderSpending(state.spendRows); renderInsights();
  });
  let qt;
  $("#spend-search").addEventListener("input", (e) => {
    clearTimeout(qt);
    qt = setTimeout(() => { state.spendFilter.q = e.target.value.trim(); renderSpending(state.spendRows); }, 150);
  });

  $("#btn-budget").addEventListener("click", openBudgetModal);
}

/* ---- PIGGY BANKS (savings jars) ---- */
// Each shape is one SVG path on a 100x100 canvas. The jar "fills up" inside
// the shape as you get closer to the goal.
const SHAPES = {
  piggy: { label: "Piggy", d: "M22 50c0-17 15-29 34-29 11 0 20 3 26 9l9-4-2 13c3 4 5 8 5 12v6h-7c-3 7-8 12-14 15v12H61v-8c-5 1-9 1-14 0v8H35V78c-9-5-14-12-15-20h-8V46h9z" },
  jar:   { label: "Jar",   d: "M30 10h40v11h-4v6c10 4 17 12 17 24v32c0 7-5 12-12 12H29c-7 0-12-5-12-12V51c0-12 7-20 17-24v-6h-4z" },
  heart: { label: "Heart", d: "M50 90C19 67 7 51 7 32 7 18 18 8 32 8c8 0 14 4 18 10 4-6 10-10 18-10 14 0 25 10 25 24 0 19-12 35-43 58z" },
  star:  { label: "Star",  d: "M50 5l13.2 28 30.8 3.8-22.7 21 6 30.5L50 73 22.7 88.3l6-30.5L6 36.8 36.8 33z" },
  coin:  { label: "Coin",  d: "M50 6a44 44 0 1 1-.01 0z" },
  house: { label: "House", d: "M50 7l43 37H82v47H18V44H7z" },
  safe:  { label: "Safe",  d: "M16 12h68a8 8 0 0 1 8 8v58a8 8 0 0 1-8 8h-4v6H68v-6H32v6H20v-6h-4a8 8 0 0 1-8-8V20a8 8 0 0 1 8-8z" },
  gem:   { label: "Gem",   d: "M28 12h44l22 24-44 54L6 36z" },
};
const JAR_COLORS = ["#c9794e", "#5a7d4f", "#d4a72c", "#c25b7a", "#4f86a8", "#7d5ba6"];

function jarSVG(shape, color, frac, id) {
  const s = SHAPES[shape] || SHAPES.piggy;
  const f = Math.max(0, Math.min(1, frac));
  const y = 100 - f * 100;
  const cid = "clip-" + id;
  // piggy gets a little eye + coin slot so it reads as a pig
  const extra = shape === "piggy"
    ? '<circle cx="74" cy="42" r="3" fill="currentColor" opacity=".55"/><rect x="44" y="27" width="16" height="3.5" rx="1.75" fill="currentColor" opacity=".45"/>'
    : "";
  return `<svg viewBox="0 0 100 100" class="jar-svg" aria-hidden="true">
    <defs><clipPath id="${cid}"><path d="${s.d}"/></clipPath></defs>
    <path d="${s.d}" fill="${color}" opacity=".16"/>
    <g clip-path="url(#${cid})">
      <rect class="jar-liquid" x="0" y="${y}" width="100" height="${100 - y}" fill="${color}"/>
      <path d="M0 ${y} q12.5 -4 25 0 t25 0 t25 0 t25 0 v6 H0z" fill="#fff" opacity=".18"/>
    </g>
    <path d="${s.d}" fill="none" stroke="${color}" stroke-width="3" stroke-linejoin="round"/>
    ${extra}
  </svg>`;
}

function renderJars() {
  const grid = $("#jar-grid");
  if (!grid) return;
  const inJars = state.jars.reduce((s, j) => s + num(j.balance), 0);
  $("#jar-sum").textContent = state.jars.length ? `${fmtMoney(inJars)} in ${state.jars.length} piggy bank${state.jars.length === 1 ? "" : "s"}` : "";
  if (!state.jars.length) {
    grid.innerHTML = '<div class="empty jar-empty">No piggy banks yet. Tap “+ New” to make one — give it a name, a shape and a goal.</div>';
    return;
  }
  grid.innerHTML = state.jars.map((j) => {
    const bal = num(j.balance), goal = num(j.goal);
    const frac = goal ? bal / goal : (bal > 0 ? 0.6 : 0);
    const pct = goal ? Math.round((bal / goal) * 100) : null;
    return `<div class="jar" data-jar="${esc(j.id)}" style="--jar:${esc(j.color || JAR_COLORS[0])}">
      <button type="button" class="jar-more" data-jact="edit" aria-label="Edit">⋯</button>
      ${jarSVG(j.shape, j.color || JAR_COLORS[0], frac, j.id)}
      <div class="jar-name">${esc(j.name || "Piggy bank")}</div>
      <div class="jar-bal">${esc(fmtMoney(bal))}</div>
      <div class="jar-goal muted small">${goal ? `${pct >= 100 ? "🎉 " : ""}${pct}% of ${esc(fmtMoney(goal))}` : "No goal"}</div>
      ${goal ? `<div class="progress jar-prog"><div class="progress-fill" style="width:${Math.min(100, pct)}%"></div></div>` : ""}
      <div class="jar-actions">
        <button type="button" class="btn btn-primary small" data-jact="in">+ Add</button>
        <button type="button" class="btn btn-ghost small" data-jact="out">− Take</button>
      </div>
      <button type="button" class="jar-hist muted small" data-jact="hist">History</button>
    </div>`;
  }).join("");
}

// Create / edit a piggy bank: name, shape, color, goal.
function openJarModal(jar) {
  const editing = !!jar;
  let shape = (jar && jar.shape) || "piggy";
  let color = (jar && jar.color) || JAR_COLORS[0];
  const body = $("#modal-body");
  body.className = "modal-body-grid";
  const draw = () => {
    body.innerHTML = `
      <div class="jar-preview">${jarSVG(shape, color, 0.55, "preview")}</div>
      <div><label>Name</label><input data-j="name" type="text" placeholder="e.g. Trip to Japan" value="${esc(body.dataset.name ?? (jar ? jar.name : ""))}"></div>
      <div><label>Shape</label><div class="shape-pick">${Object.entries(SHAPES).map(([k, s]) =>
        `<button type="button" class="shape-opt${k === shape ? " on" : ""}" data-shape="${k}" title="${s.label}">${jarSVG(k, color, 0.55, "opt-" + k)}<span>${s.label}</span></button>`).join("")}</div></div>
      <div><label>Color</label><div class="color-pick">${JAR_COLORS.map((c) =>
        `<button type="button" class="color-opt${c === color ? " on" : ""}" data-color="${c}" style="background:${c}" aria-label="Color ${c}"></button>`).join("")}</div></div>
      <div><label>Goal (optional)</label><input data-j="goal" type="number" inputmode="decimal" step="any" min="0" placeholder="e.g. 500" value="${esc(body.dataset.goal ?? (jar && jar.goal ? jar.goal : ""))}"></div>
      ${editing ? '<button type="button" class="btn btn-ghost small jar-del" data-jdel>🗑️ Delete this piggy bank</button>' : ""}`;
  };
  delete body.dataset.name; delete body.dataset.goal;
  draw();
  body.onclick = async (e) => {
    const sh = e.target.closest("[data-shape]"), co = e.target.closest("[data-color]");
    if (sh || co) {
      // keep what was typed while re-drawing
      body.dataset.name = $("[data-j=name]", body).value; body.dataset.goal = $("[data-j=goal]", body).value;
      if (sh) shape = sh.dataset.shape; if (co) color = co.dataset.color;
      draw(); return;
    }
    if (e.target.closest("[data-jdel]")) {
      if (num(jar.balance) > 0 && !confirm(`${jar.name} still has ${fmtMoney(jar.balance)}. Delete anyway?`)) return;
      if (!num(jar.balance) && !confirm("Delete this piggy bank?")) return;
      await deleteDoc(doc(col("jars"), jar.id)); closeModal(); toast("Deleted");
    }
  };
  $("#modal-title").textContent = editing ? "Edit piggy bank" : "New piggy bank";
  $("#modal-save").textContent = editing ? "Save" : "Create";
  $("#modal").classList.remove("hidden");
  $("#modal-save").onclick = async () => {
    const name = $("[data-j=name]", body).value.trim();
    if (!name) { toast("Give it a name"); return; }
    const data = { name, shape, color, goal: num($("[data-j=goal]", body).value) };
    try {
      if (editing) await updateDoc(doc(col("jars"), jar.id), data);
      else await addDoc(col("jars"), { ...data, balance: 0, history: [], createdAt: serverTimestamp() });
      closeModal(); toast(editing ? "Saved" : "Piggy bank created 🐷");
    } catch (err) { toast("Error: " + err.message); }
  };
}

// Put money in / take money out.
function openJarMoveModal(jar, dir) {
  const body = $("#modal-body");
  body.className = "modal-body-grid";
  body.innerHTML = `
    <div class="muted small">${esc(jar.name)} · balance ${esc(fmtMoney(jar.balance))}</div>
    <div><label>Amount</label><input data-m="amount" type="number" inputmode="decimal" step="any" min="0" autofocus></div>
    <div><label>Note (optional)</label><input data-m="note" type="text" placeholder="${dir === "in" ? "e.g. Salary" : "e.g. Bought tickets"}"></div>`;
  $("#modal-title").textContent = dir === "in" ? "Add to " + jar.name : "Take from " + jar.name;
  $("#modal-save").textContent = dir === "in" ? "Add" : "Take out";
  $("#modal").classList.remove("hidden");
  setTimeout(() => { const i = $("[data-m=amount]", body); if (i) i.focus(); }, 50);
  $("#modal-save").onclick = async () => {
    const amt = num($("[data-m=amount]", body).value);
    if (amt <= 0) { toast("Enter an amount"); return; }
    if (dir === "out" && amt > num(jar.balance) + 1e-9) { toast("That's more than what's inside"); return; }
    const signed = dir === "in" ? amt : -amt;
    try {
      await updateDoc(doc(col("jars"), jar.id), {
        balance: increment(signed),
        history: arrayUnion({ id: String(Date.now()) + Math.random().toString(36).slice(2, 6), amount: signed,
          note: $("[data-m=note]", body).value.trim(), date: tzDayKey(), ts: Date.now() }),
      });
      closeModal();
      const goal = num(jar.goal), after = num(jar.balance) + signed;
      toast(dir === "in" && goal && after >= goal && num(jar.balance) < goal ? "🎉 Goal reached!" : (dir === "in" ? "Added" : "Taken out"));
    } catch (err) { toast("Error: " + err.message); }
  };
}

function openJarHistory(jar) {
  const h = [...(jar.history || [])].sort((a, b) => num(b.ts) - num(a.ts));
  const body = $("#modal-body");
  body.className = "";
  body.innerHTML = h.length ? `<div class="entry-list jar-hist-list">${h.map((x) => `
    <div class="entry"><div class="entry-main">
      <div class="entry-title">${x.amount >= 0 ? "Added" : "Took out"}</div>
      <div class="entry-sub">${esc(dayLabel(x.date))}${x.note ? " · " + esc(x.note) : ""}</div></div>
      <div class="entry-amount ${x.amount >= 0 ? "pos" : "neg"}">${x.amount >= 0 ? "+" : "−"}${esc(fmtMoney(Math.abs(x.amount)))}</div>
    </div>`).join("")}</div>` : '<div class="empty">Nothing yet.</div>';
  $("#modal-title").textContent = jar.name + " — history";
  $("#modal-save").style.display = "none";
  $("#modal-cancel").textContent = "Close";
  $("#modal").classList.remove("hidden");
}

function wireJars() {
  $("#btn-new-jar").addEventListener("click", () => openJarModal(null));
  $("#jar-grid").addEventListener("click", (e) => {
    const b = e.target.closest("[data-jact]"); if (!b) return;
    const jar = state.jars.find((j) => j.id === b.closest("[data-jar]").dataset.jar); if (!jar) return;
    const a = b.dataset.jact;
    if (a === "in" || a === "out") openJarMoveModal(jar, a);
    else if (a === "edit") openJarModal(jar);
    else if (a === "hist") openJarHistory(jar);
  });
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
    try { await onSave(vals); closeModal(); }
    catch (err) { toast("Error: " + err.message); }
  };
}
function closeModal() {
  $("#modal").classList.add("hidden");
  // reset anything a custom modal changed
  $("#modal-save").style.display = ""; $("#modal-save").textContent = "Save";
  $("#modal-cancel").textContent = "Cancel"; $("#modal-body").onclick = null;
}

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
    $$("#cat-chips .chip").forEach((c) => c.classList.remove("on"));
    toast("Added");
  });
  $("#spend-list").addEventListener("click", (e) => {
    const b = e.target.closest("[data-del-spend]");
    if (b && confirm("Delete?")) { deleteDoc(doc(col("spending"), b.dataset.delSpend)); return; }
    const ed = e.target.closest("[data-edit-spend]");
    if (ed) openExpenseModal(ed.dataset.editSpend);
  });
  wireSpendingExtras();
  wireJars();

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
