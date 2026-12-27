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
    apiKey: "AIzaSyAbS0T2IQNPtprDgOq5gR-EY4huOvjuX0w",
    authDomain: "h-bomb-55f2f.firebaseapp.com",
    projectId: "h-bomb-55f2f",
    storageBucket: "h-bomb-55f2f.firebasestorage.app",
    messagingSenderId: "397681747443",
    appId: "1:397681747443:web:5c0846e16d65dba9d01e86",
  },

  /* ---------------------------------------------------------------------------
   * 2) CLOUDFLARE WORKER URL — the deployed Worker that talks to Gemini and
   *    holds your Gemini key as a secret (the key is NEVER in this website).
   *    After you deploy the Worker (see /worker + README.md) paste its URL here,
   *    e.g. "https://diet-ai.yourname.workers.dev"
   *    Leave blank to disable the AI chat (manual logging still works).
   * ------------------------------------------------------------------------- */
  workerUrl: "https://h-bomb.halg9ab.workers.dev/",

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

  // ---------------------------------------------------------------------------
  // LOCK THE APP TO YOUR ACCOUNT(S)
  // Paste your Firebase User ID(s) here. When this list has any value, anyone
  // who signs in with a different account is signed out immediately.
  // Leave it empty []  to allow any Google account (each person still only ever
  // sees their own data).
  // How to get your User ID: sign in, tap your photo (top-right) → "Copy my User ID".
  // (For real protection, also paste the same ID into firestore.rules — see README.)
  // ---------------------------------------------------------------------------
  allowedUids: ["o2RpvRCwn8OVAVzPGBGCPbmgjiV2"],
};
