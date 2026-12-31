# Life Log

A personal, single-user life-logging PWA: **Diet** (calorie + macro tracker with AI
food chat), **Savings** (with named piggy banks in different shapes, each with an
optional goal), **Spending** (category insights, trends, top spots, monthly
budgets), **Schedule**, and a **Dashboard**. Plain
HTML/CSS/JS — no build step. Installable to your Home Screen, syncs live across
iPhone, iPad, PC and laptop via Firebase, and the AI chat runs through a Cloudflare
Worker so your Gemini key is never in the website.

---

## What you need to paste, and exactly where

Everything you edit lives in **one file: `config.js`**. Three things go in there:

| # | Value | Where it comes from | Paste into `config.js` |
|---|-------|---------------------|------------------------|
| 1 | Firebase web config (6 values) | Firebase Console → Project settings → Your apps (Web) | `firebase: { … }` |
| 2 | Cloudflare Worker URL | After you deploy the Worker (Step B) | `workerUrl: "…"` |
| 3 | Your settings | Already set for you | `timezone`, `defaultCalorieGoal`, `currency` |

The timezone is already `Asia/Bahrain` and the default goal is `2200` — change them
if you like. Now do the three setup steps below.

---

## Step A — Firebase (login + sync)

1. Go to <https://console.firebase.google.com> → **Add project** (any name). Disable
   Google Analytics if you want; it's not needed.
2. **Create the web app:** Project Overview → click the **`</>`** (Web) icon →
   register an app (any nickname). Firebase shows you a `firebaseConfig` object like:
   ```js
   const firebaseConfig = {
     apiKey: "AIza…",
     authDomain: "your-project.firebaseapp.com",
     projectId: "your-project",
     storageBucket: "your-project.appspot.com",
     messagingSenderId: "1234567890",
     appId: "1:1234567890:web:abc123"
   };
   ```
   **Copy those 6 values into the `firebase: { … }` block in `config.js`.**
   (These keys are meant to be public — your data is protected by the security rules
   in Step A5, not by hiding them.)
3. **Turn on Google sign-in:** Build → **Authentication** → Get started →
   **Sign-in method** → **Google** → Enable → pick a support email → Save.
4. **Create the database:** Build → **Firestore Database** → Create database →
   Start in **production mode** → pick a location → Enable.
5. **Add the security rules:** Firestore → **Rules** tab → delete what's there, paste
   the contents of [`firestore.rules`](./firestore.rules) → **Publish**. This makes it
   so only *your* logged-in account can read/write *your* data.
6. **Authorize your website's domain:** Authentication → **Settings** →
   **Authorized domains** → Add domain → add your GitHub Pages host, e.g.
   `YOUR_USERNAME.github.io`. (`localhost` is already allowed for testing.)

That's Firebase done.

---

## Step B — Cloudflare Worker (the AI, keeps your Gemini key secret)

The `/worker` folder is a complete Worker. You deploy it once.

1. **Get a Gemini API key:** <https://aistudio.google.com/app/apikey> → Create API key.
2. **Install Node** (if you don't have it) from <https://nodejs.org>, then in a terminal:
   ```bash
   cd worker
   npx wrangler login          # opens your browser to sign in to Cloudflare (free)
   ```
3. **Store the Gemini key as a secret** (it is NOT committed anywhere):
   ```bash
   npx wrangler secret put GEMINI_API_KEY
   ```
   Paste your key when prompted.
4. **Deploy:**
   ```bash
   npx wrangler deploy
   ```
   Wrangler prints your Worker URL, e.g. `https://diet-ai.YOUR-SUBDOMAIN.workers.dev`.
5. **Paste that URL into `config.js`** as `workerUrl`.

Optional hardening: in `worker/wrangler.toml` set
`ALLOWED_ORIGIN = "https://YOUR_USERNAME.github.io"` and run `npx wrangler deploy`
again so only your site can call the Worker. You can also change `MODEL` there
(`gemini-2.5-flash` default, `gemini-2.5-pro` for better estimates).

> Diet logging works without this step — only the AI chat box needs the Worker.

---

## Step C — Publish to GitHub Pages

1. Commit and push these files to your repo (keep `index.html` at the **root**).
2. On GitHub: repo **Settings** → **Pages** → **Source: Deploy from a branch** →
   pick your branch and **`/ (root)`** → Save.
3. Wait ~1 minute. Your app is live at `https://YOUR_USERNAME.github.io/REPO_NAME/`.

**Add to Home Screen (iPhone/iPad):** open that URL in **Safari** → Share →
**Add to Home Screen**. It opens fullscreen like a native app. (On Android/Chrome
use the "Install app" prompt.)

---

## How the app works (quick notes)

- **Days** run 00:00→00:00 in your timezone (`Asia/Bahrain`). The app opens on today
  and rolls over automatically at midnight. Use the **‹ ›** arrows or tap the day name
  to jump to any date; the log and goal always belong to the selected day.
- **Late-night eating:** in the AI chat's confirm card there's a **Today / Yesterday**
  toggle, so food eaten after midnight can still be logged to the previous day.
- **Diet goal** is editable per day (top of the Diet tab) and saved automatically.
- **Everything syncs live** — log on your phone, watch it appear on your laptop.
- **Spending insights:** pick Week / Month / Year to see the total, the change vs the
  previous period, a bar per category (tap one to filter History), a daily trend,
  your top spots (from the "Where / what" note) and short tips. Use the category
  chips to log faster.
- **Budgets:** tap **Set budgets** on the Spending tab for a monthly total and
  per-category limits. It shows how much is safe to spend per day for the rest of
  the month.
- **Piggy banks:** on the Savings tab tap **+ New**, name it, pick a shape and
  color, and optionally set a goal. Use **+ Add** / **− Take** to move money; the
  shape fills up as you reach the goal. Piggy banks are separate from the
  Savings total.

---

## File map

```
index.html            app shell (single page, bottom tab bar)
styles.css            iOS "Liquid Glass" theme (light + dark)
app.js                all app logic (Firebase Auth + Firestore)
config.js             <-- the only file you edit (your keys + settings)
manifest.webmanifest  PWA manifest
sw.js                 service worker (offline app shell)
icons/                app icons (generated)
firestore.rules       Firestore security rules (paste into Firebase)
worker/
  index.js            Cloudflare Worker: calls Gemini, hides your key
  wrangler.toml       Worker config (model, CORS, name)
```

Want to tweak something? The files are heavily commented — just ask.
