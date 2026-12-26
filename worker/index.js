/* v1 — deployed from GitHub via Cloudflare Workers Builds.
 * =============================================================================
 * Cloudflare Worker — Gemini proxy for the diet AI chat.
 *
 * The website calls THIS worker (its URL goes in config.js). The worker holds
 * your Gemini API key as a secret, so the key is never in the website.
 *
 * One endpoint:
 *   POST /   body: { "message": "250g maqluba" }
 *   ->       { "items": [ { name, grams, calories, protein, carbs, fat } ], "reply": "…" }
 *
 * Secret (set once):   npx wrangler secret put GEMINI_API_KEY
 * Vars (in wrangler.toml): MODEL, ALLOWED_ORIGIN
 * ========================================================================== */

export default {
  async fetch(request, env) {
    const origin = env.ALLOWED_ORIGIN || "*";
    const cors = {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
    };

    // Preflight
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "POST") {
      return json({ error: "Use POST" }, 405, cors);
    }
    if (!env.GEMINI_API_KEY) {
      return json({ error: "Server missing GEMINI_API_KEY secret." }, 500, cors);
    }

    let message = "";
    try { message = (await request.json()).message || ""; } catch (_) {}
    message = String(message).slice(0, 500).trim();
    if (!message) return json({ items: [], reply: "Tell me what you ate, e.g. “250g maqluba”." }, 200, cors);

    // Primary = the FAST, lightly-loaded model (quick replies). If it's busy we
    // retry briefly, then fall back to the heavier flash model.
    const model = env.MODEL || "gemini-flash-lite-latest";
    const fallbackModel = env.FALLBACK_MODEL || "gemini-flash-latest";

    const systemInstruction = {
      parts: [{
        text:
          "You are a precise nutrition estimator. The user names one or more foods, " +
          "any cuisine including Arabic dishes (maqluba, machboos, harees, luqaimat, etc.), " +
          "usually with a weight in grams. For each food, estimate calories (kcal) and macros " +
          "(protein, carbs, fat in grams) for the amount given. If no amount is given, assume a " +
          "typical single serving and set 'grams' to that serving's weight. Be realistic. " +
          "Return every distinct food as its own item. Put a short, friendly one-line summary in " +
          "'reply'. If the text is not food, return an empty 'items' array and ask a brief " +
          "clarifying question in 'reply'.",
      }],
    };

    const body = {
      systemInstruction,
      contents: [{ role: "user", parts: [{ text: message }] }],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 600, // replies are tiny JSON — cap it so generation is fast
        responseMimeType: "application/json",
        // NOTE: the Gemini REST API wants schema types in UPPERCASE
        // (OBJECT / ARRAY / STRING / NUMBER) — lowercase is rejected with a 400.
        responseSchema: {
          type: "OBJECT",
          properties: {
            reply: { type: "STRING" },
            items: {
              type: "ARRAY",
              items: {
                type: "OBJECT",
                properties: {
                  name: { type: "STRING" },
                  grams: { type: "NUMBER" },
                  calories: { type: "NUMBER" },
                  protein: { type: "NUMBER" },
                  carbs: { type: "NUMBER" },
                  fat: { type: "NUMBER" },
                },
                required: ["name", "grams", "calories", "protein", "carbs", "fat"],
              },
            },
          },
          required: ["items", "reply"],
        },
      },
    };

    // Try the main model (with retries on overload), then the fallback model.
    let gRes;
    try {
      gRes = await callGemini(model, body, env.GEMINI_API_KEY);
      if (isBusy(gRes.status)) {
        const fb = await callGemini(fallbackModel, body, env.GEMINI_API_KEY);
        if (fb.ok || !isBusy(fb.status)) gRes = fb; // keep fallback unless it's also busy
      }
    } catch (e) {
      return json({ error: "Could not reach Gemini: " + e.message }, 502, cors);
    }

    if (!gRes.ok) {
      const t = await gRes.text().catch(() => "");
      const friendly = isBusy(gRes.status)
        ? "Gemini is busy right now — please try again in a moment."
        : `Gemini ${gRes.status}: ${t.slice(0, 300)}`;
      return json({ items: [], reply: friendly, error: `Gemini ${gRes.status}: ${t.slice(0, 300)}` }, gRes.status, cors);
    }

    const data = await gRes.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    let parsed;
    try { parsed = JSON.parse(text); }
    catch (_) { return json({ items: [], reply: "I couldn't parse that — try rephrasing." }, 200, cors); }

    return json(
      { items: Array.isArray(parsed.items) ? parsed.items : [], reply: parsed.reply || "" },
      200, cors
    );
  },
};

function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...cors },
  });
}

// Overloaded / rate-limited / transient server errors are worth retrying.
function isBusy(status) {
  return status === 429 || status === 500 || status === 503;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Call one Gemini model, retrying a few times on "busy" responses with backoff.
async function callGemini(model, body, key) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
  const delays = [600, 1400]; // short backoff; up to 3 attempts, then fall back
  let res;
  for (let i = 0; i <= delays.length; i++) {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok || !isBusy(res.status) || i === delays.length) return res;
    await sleep(delays[i]);
  }
  return res;
}
