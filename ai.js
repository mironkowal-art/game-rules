// Gemini through Firebase AI Logic (Gemini Developer API, free tier on Firebase's Spark plan).
// No API key lives in this site: Firebase handles access for the project.
const V = "13.5.1";

let model = null;
export async function loadAI(fbApp, modelName) {
  if (model) return model;
  const ai = await import(`https://www.gstatic.com/firebasejs/${V}/firebase-ai.js`);
  const instance = ai.getAI(fbApp, { backend: new ai.GoogleAIBackend() });
  const gm = ai.getGenerativeModel(instance, { model: modelName, generationConfig: { temperature: 0.2, responseMimeType: "application/json" } });
  model = {
    async json(prompt) {
      const res = await gm.generateContent(prompt);
      const text = res.response.text();
      try { return JSON.parse(text); }
      catch { const m = text.match(/\{[\s\S]*\}/); if (m) return JSON.parse(m[0]); throw new Error("The AI gave an answer the app couldn't read. Try again."); }
    },
  };
  return model;
}
