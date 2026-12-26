/* =============================================================================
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

    const model = env.MODEL || "gemini-flash-latest";
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`;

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

    let gRes;
    try {
      gRes = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (e) {
      return json({ error: "Could not reach Gemini: " + e.message }, 502, cors);
    }

    if (!gRes.ok) {
      const t = await gRes.text().catch(() => "");
      // Pass through Gemini's real status + message so errors are debuggable.
      return json({ error: `Gemini ${gRes.status}: ${t.slice(0, 300)}` }, gRes.status, cors);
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
