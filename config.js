/* =============================================================================
 * config.js  —  EVERYTHING YOU NEED TO PASTE LIVES HERE
 * -----------------------------------------------------------------------------
 * This is the ONLY file you normally edit. Paste your own values below, commit,
 * and the whole app picks them up. Nothing is hardcoded anywhere else.
 *
 * It is loaded as a plain <script> BEFORE the app, so it just sets a single
 * global object: window.APP_CONFIG.
 * ========================================================================== */

window.APP_CONFIG = {
  /* ---------------------------------------------------------------------------
   * 1) FIREBASE  — from Firebase Console → Project settings → "Your apps"
   *    (Web app </>). Copy the values from the `firebaseConfig` object it shows
   *    you and paste them here. These keys are SAFE to be public: access is
   *    controlled by your Firestore security rules (firestore.rules), not by
   *    hiding these.
   * ------------------------------------------------------------------------- */
  firebase: {
    apiKey: "PASTE_FIREBASE_API_KEY",
    authDomain: "PASTE_PROJECT_ID.firebaseapp.com",
    projectId: "PASTE_PROJECT_ID",
    storageBucket: "PASTE_PROJECT_ID.appspot.com",
    messagingSenderId: "PASTE_SENDER_ID",
    appId: "PASTE_APP_ID",
  },

  /* ---------------------------------------------------------------------------
   * 2) CLOUDFLARE WORKER URL — the deployed Worker that talks to Gemini and
   *    holds your Gemini key as a secret (the key is NEVER in this website).
   *    After you deploy the Worker (see /worker + README.md) paste its URL here,
   *    e.g. "https://diet-ai.yourname.workers.dev"
   *    Leave blank to disable the AI chat (manual logging still works).
   * ------------------------------------------------------------------------- */
  workerUrl: "PASTE_CLOUDFLARE_WORKER_URL",

  /* ---------------------------------------------------------------------------
   * 3) YOUR SETTINGS
   * ------------------------------------------------------------------------- */
  // Your timezone. A "day" runs 00:00 -> 00:00 in THIS zone. Bahrain is UTC+3,
  // no daylight saving. Change only if you move.
  timezone: "Asia/Bahrain",

  // Default daily calorie goal, used for any day you haven't set one on.
  // You can change the goal per-day inside the app at any time.
  defaultCalorieGoal: 2200,

  // Currency symbol shown on Savings / Spending.
  currency: "BD",
};
