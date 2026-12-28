// utils/geminiAsk.js — one Gemini call with a second model behind it (28-Dec-2026)
// GEMINI_MODEL first; if it is busy, slow or fails, GEMINI_FALLBACK_MODEL; then the first one once more.
// At most about 155 s in all, inside the 180 s Nginx allows /api/stl/ai-scan.
// body = the generateContent request (contents, generationConfig). Returns Gemini's JSON reply.
const WAIT_MS = 50000;      // allowed to each attempt
const PAUSE_MS = 4000;      // before the last attempt

module.exports = async function geminiAsk(body, tag = "ai") {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY is not set on the server");
  const main = process.env.GEMINI_MODEL || "gemini-2.5-flash";
  const second = process.env.GEMINI_FALLBACK_MODEL || "gemini-3.5-flash-lite";
  const models = second === main ? [main, main] : [main, second, main];

  let last = "no answer";
  for (let i = 0; i < models.length; i++) {
    if (i === models.length - 1) await new Promise((ok) => setTimeout(ok, PAUSE_MS));
    const started = Date.now();
    const secs = () => `${((Date.now() - started) / 1000).toFixed(1)} s`;
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${models[i]}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(WAIT_MS),
      });
      const j = await r.json();
      if (!r.ok) throw new Error((j && j.error && j.error.message) || `AI service error ${r.status}`);
      const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
      if (!parts.some((p) => p.text)) throw new Error("empty answer");
      console.log(`[${tag}] ${models[i]} answered in ${secs()}`);
      return j;
    } catch (e) {
      last = e.name === "TimeoutError" ? `no answer in ${WAIT_MS / 1000} seconds` : e.message;
      console.warn(`[${tag}] ${models[i]} failed after ${secs()}: ${last}`);
    }
  }
  throw new Error(`The AI service is busy (tried ${[...new Set(models)].join(" and ")}). Try again in a few minutes, or type the details in. Last message: ${last}`);
};
