// Firebase SDK, loaded from Google's CDN. All app code imports Firebase through this file.
const V = "13.5.1";
const base = `https://www.gstatic.com/firebasejs/${V}`;

const app = await import(`${base}/firebase-app.js`);
const auth = await import(`${base}/firebase-auth.js`);
const fs = await import(`${base}/firebase-firestore.js`);

export const { initializeApp } = app;
export const {
  getAuth, onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  signOut, sendPasswordResetEmail, connectAuthEmulator, signInAnonymously,
} = auth;
export const {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  doc, getDoc, getDocs, setDoc, addDoc, updateDoc, deleteDoc, collection, query,
  where, onSnapshot, serverTimestamp, writeBatch, arrayUnion, arrayRemove, deleteField, Timestamp,
  connectFirestoreEmulator,
} = fs;
