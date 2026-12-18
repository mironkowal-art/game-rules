// Gemini through Firebase AI Logic (Gemini Developer API, free tier on Firebase's Spark plan).
// No API key lives in this site: Firebase handles access for the project.
const V = "13.5.1";

const models = {};
// Turn Google's error messages into ones the group can act on.
function friendly(e, modelName) {
  const m = String(e?.message || e);
  if (/not.?found|404|is not supported|unsupported model|deprecat|retired|no longer (available|supported)|unknown model|invalid model/i.test(m))
    return new Error(`The AI model "${modelName}" isn't available any more (Google retires models now and then). An app admin can pick a newer one in Admin → AI model.`);
  if (/429|quota|rate.?limit|resource.?exhausted/i.test(m)) {
    const daily = /per.?day|PerDay|daily/i.test(m) && !/per.?minute|PerMinute/i.test(m);
    const err = new Error(daily
      ? "The AI's free daily limit is used up. It works again tomorrow."
      : "The AI got too many questions at once (the free plan's per-minute limit). Wait about a minute and ask again.");
    err.quota = daily ? "day" : "minute";
    return err;
  }
  return e instanceof Error ? e : new Error(m);
}
export async function loadAI(fbApp, modelName, appCheckKey = "") {
  if (models[modelName]) return models[modelName];
  // App Check proves to Google that AI requests come from this app (Firebase requires it for AI Logic).
  if (appCheckKey) {
    const ac = await import(`https://www.gstatic.com/firebasejs/${V}/firebase-app-check.js`);
    // Keys from Fraud Defense (reCAPTCHA Enterprise) are written as "enterprise:KEY"; plain keys are classic reCAPTCHA v3.
    const enterprise = appCheckKey.startsWith("enterprise:");
    const key = appCheckKey.replace(/^enterprise:/, "");
    try { ac.initializeAppCheck(fbApp, { provider: enterprise ? new ac.ReCaptchaEnterpriseProvider(key) : new ac.ReCaptchaV3Provider(key), isTokenAutoRefreshEnabled: true }); }
    catch { /* already set up */ }
  }
  const ai = await import(`https://www.gstatic.com/firebasejs/${V}/firebase-ai.js`);
  const instance = ai.getAI(fbApp, { backend: new ai.GoogleAIBackend() });
  const gm = ai.getGenerativeModel(instance, { model: modelName, generationConfig: { temperature: 0.2, responseMimeType: "application/json" } });
  const model = {
    // Turn a short voice recording into text (used where the browser has no speech recognition of its own).
    async transcribe(blob, language) {
      const data = await blobToBase64(blob);
      const out = await this.json([
        { text: `Transcribe this short voice recording of someone asking about board game rules. The speaker most likely uses ${language}. Reply as JSON: {"text": "..."} with exactly what was said, no translation. If nothing intelligible was said, reply {"text": ""}.` },
        { inlineData: { mimeType: (blob.type || "audio/webm").split(";")[0], data } },
      ]);
      return String(out.text || "").trim();
    },
    async json(prompt) {
      let res;
      try { res = await gm.generateContent(prompt); } catch (e) { throw friendly(e, modelName); }
      const text = res.response.text();
      try { return JSON.parse(text); }
      catch { const m = text.match(/\{[\s\S]*\}/); if (m) return JSON.parse(m[0]); throw new Error("The AI gave an answer the app couldn't read. Try again."); }
    },
  };
  models[modelName] = model;
  return model;
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] || "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}
