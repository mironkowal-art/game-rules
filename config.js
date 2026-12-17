// Paste your Firebase web app settings here (Firebase console > Project settings > Your apps > SDK setup and configuration > Config).
// These values are not secret: Firebase web configs are meant to be public. The Firestore security rules protect the data.
export const firebaseConfig = {
  apiKey: "AIzaSyB3QqqecP8KIBGOxcgdNVeHhA1UhuNxYVA",
  authDomain: "game-app-48d21.firebaseapp.com",
  projectId: "game-app-48d21",
  storageBucket: "game-app-48d21.firebasestorage.app",
  messagingSenderId: "790748559588",
  appId: "1:790748559588:web:55c24d0b51fef1022fd4f1",
};

// Name shown at the top of the app (you can change it).
export const APP_TITLE = "Game Rules";

// AI rules assistant (Gemini, free tier via Firebase AI Logic). Turn it on after step "AI assistant" in SETUP.md.
export const AI_ENABLED = true;
// Firebase App Check key (needed by the AI). It is public. "enterprise:KEY" = Fraud Defense key; a plain key = classic reCAPTCHA v3.
export const APP_CHECK_SITE_KEY = "enterprise:6LeKAkouAAAAALuFcyi8A4ki-Khp1nCQ-sgUyQ9h"; // Fraud Defense (reCAPTCHA Enterprise) key
// Which Gemini model to use. If Google retires it, put the name of a current free-tier "flash-lite" or "flash" model here.
export const AI_MODEL = "gemini-3.5-flash-lite";
