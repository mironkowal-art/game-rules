import { firebaseConfig, APP_TITLE, AI_ENABLED, AI_MODEL, APP_CHECK_SITE_KEY } from "./config.js";
import { BENCH, BENCH_GAME, BENCH_MODELS, grade } from "./ai-bench.js";
import { buildLinks, withLinked } from "./links.js";
import { loadAI } from "./ai.js";
import { FORMAT_GUIDE, validateRulesData, promptOverview, promptSetup, promptNotes, promptTranscribe, pagesBlock, slug } from "./game-format.js";
import { DARTS_DATA } from "./darts-rules.js";
import { MODES as DART_MODES, replay as dartsReplay, standings as dartsStandings, dartLabel, validThrow } from "./darts-engine.js";
import {
  initializeApp, getAuth, onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  signOut, sendPasswordResetEmail, connectAuthEmulator, signInAnonymously,
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  doc, getDoc, getDocs, setDoc, addDoc, updateDoc, deleteDoc, collection, query, where,
  onSnapshot, serverTimestamp, writeBatch, arrayUnion, arrayRemove, deleteField, connectFirestoreEmulator, Timestamp,
} from "./fb.js";

/* ================================================================== setup */

const fbApp = initializeApp(firebaseConfig);
const auth = getAuth(fbApp);
let db;
try { db = initializeFirestore(fbApp, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager(), cacheSizeBytes: 200 * 1024 * 1024 }) }); }
catch { db = initializeFirestore(fbApp, {}); }
if (new URLSearchParams(location.search).has("emulator")) {
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  connectFirestoreEmulator(db, "127.0.0.1", 8080);
}
if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) navigator.serviceWorker.register("sw.js").catch(() => {});

// Double confirmation: a decision only becomes a house rule after two members confirm it
// (or a house admin overrides). Switched on once the matching Firestore rules are published.
const DOUBLE_CONFIRM = false;
const WAITING = ["later", "requested", "proposed", "confirmed"];
const STATUS = {
  game: { label: "this game only", cls: "game" },
  later: { label: "decide after the game", cls: "later" },
  requested: { label: "asked to become a house rule", cls: "later" },
  proposed: { label: "proposed house rule", cls: "later" },
  confirmed: { label: "house rule confirmed by 2 · waiting for an admin", cls: "later" },
  house: { label: "saved as house rule", cls: "house" },
  dismissed: { label: "dismissed", cls: "dismissed" },
};

const state = {
  user: null, profile: null,
  houses: [], houseId: localStorage.getItem("houseId") || "",
  games: [], gameId: localStorage.getItem("gameId") || "",
  pages: [], pagesFor: null,
  rulesets: [], rules: [], rooms: [], players: [],
  activeRoomId: "", activeDecisions: [],
  subs: [], houseSubs: [], viewSubs: [], roomSub: null,
};
const uid = () => state.user?.uid;
const approved = () => ["member", "admin"].includes(state.profile?.role);
const isGuest = () => state.profile?.role === "guest";
const guestLabel = (name) => `${name} (Guest Account)`;
const playerLabel = (p) => (p.guest ? guestLabel(p.name) : p.npc ? `${p.name} (NPC)` : p.name);
const isAppAdmin = () => state.profile?.role === "admin";
// The Gemini model: an app admin can change it in Admin (settings/app), otherwise the one in config.js.
const aiModel = () => (state.settings?.aiModel || "").trim() || AI_MODEL;
// Two-step mode: when the answering model isn't the fast default, the fast model first finds the pages
// that matter and the (slower, smarter) model only reads those, instead of the whole rulebook.
const twoStep = () => aiModel() !== AI_MODEL;
const house = () => state.houses.find((x) => x.id === state.houseId) || null;
const houseRole = (hs = house()) => hs?.members?.[uid()]?.role || null;
// The person who created a house is always one of its admins.
const isHouseAdmin = (hs = house()) => !!houseRole(hs) && (houseRole(hs) === "admin" || hs.createdBy === uid() || isAppAdmin());
const game = () => state.games.find((g) => g.id === state.gameId) || null;
const books = () => game()?.books || [];
const bookById = (id) => books().find((b) => b.id === id);
const defaultSetId = (gid = state.gameId) => `default-${gid}`;
// Built-in set on the alternative rulebook (UCR for Star Trek): the original text with your house rules on top, kept apart from Default.
const altSetId = (gid = state.gameId) => (typeof altComp === "function" && altComp() ? `default-${gid}-${altComp().id}` : null);
const isBuiltInSet = (id) => id === defaultSetId() || (!!id && id === altSetId());

/* Add-ons: which factions/expansions a house owns, and which a game room uses */
const components = () => game()?.components || [];
const compById = (id) => components().find((c) => c.id === id);
function houseOwnedIds(hs = house()) {
  const all = components().map((c) => c.id);
  const owned = hs?.owned?.[state.gameId];
  return Array.isArray(owned) ? all.filter((id) => owned.includes(id) || compById(id)?.base) : all;
}
function activeComponentIds() {
  const r = activeRoom();
  if (r && Array.isArray(r.components)) return r.components;
  return houseOwnedIds();
}
function pageComponents(p) {
  return components().filter((c) => (c.pages || []).some((x) => x.book === p.book && x.from <= p.page && p.page <= x.to)).map((c) => c.id);
}
function pageInUse(p, active = activeComponentIds()) {
  const comps = pageComponents(p);
  if (comps.length && comps.every((id) => compById(id)?.secondary)) return true;
  return !comps.length || comps.some((id) => active.includes(id));
}
function civsInUse(ids = activeComponentIds()) {
  if (!components().length) return game()?.civs || [];
  return components().filter((c) => (c.secondary ? coreSource() === c.id : ids.includes(c.id))).flatMap((c) => c.civs || []);
}
function victoryOptions(ids = activeComponentIds()) {
  return (game()?.victoryTypes || []).map((v) => (typeof v === "string" ? { name: v } : v))
    .filter((v) => !v.component || ids.includes(v.component)).map((v) => v.name);
}
// Non-player factions an add-on brings to the table (e.g. the Borg), shown as NPC players in a room.
function npcPlayersFor(ids) {
  return components().filter((c) => ids.includes(c.id)).flatMap((c) => (c.npcPlayers || []).map((name) => ({
    playerId: `npc-${c.id}-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, name, civ: "", npc: true,
  })));
}
function withNpcs(players, ids) {
  const npcs = npcPlayersFor(ids);
  const keep = players.filter((p) => !p.npc || npcs.some((n) => n.playerId === p.playerId));
  return [...keep, ...npcs.filter((n) => !keep.some((p) => p.playerId === n.playerId))];
}
const componentNames = (ids) => components().filter((c) => ids.includes(c.id) && !c.base).map((c) => c.name);
function componentChecklist(selected, { disabled = false, only = null } = {}) {
  const boxes = components().filter((c) => !c.secondary && (!only || only.includes(c.id))).map((c) => ({
    c, box: h("input", { type: "checkbox", checked: c.base || selected.includes(c.id), disabled: disabled || c.base }),
  }));
  const el = h("div", { class: "check-grid" }, boxes.map(({ c, box }) => h("label", { class: "row" }, box, h("span", {}, c.name))));
  el.value = () => boxes.filter((x) => x.box.checked).map((x) => x.c.id);
  return el;
}

// Firestore paths inside the current house
const hcol = (...p) => collection(db, "houses", state.houseId, ...p);
const hdoc = (...p) => doc(db, "houses", state.houseId, ...p);

/* ============================================================ DOM helpers */

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (k === "value") el.value = v;
    else if (k === "checked") el.checked = !!v;
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, String(v));
  }
  return append(el, children);
}
function append(el, children) {
  for (const c of [children].flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
const $ = (id) => document.getElementById(id);
function render(...nodes) { const m = $("main"); m.replaceChildren(); append(m, [roomBanner(), nodes]); }

let toastTimer;
function toast(msg, isError = false) {
  const t = $("toast");
  t.textContent = msg; t.className = "toast" + (isError ? " error" : ""); t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), isError ? 6000 : 3000);
}
function fail(e) { console.error(e); toast(friendlyError(e), true); }
function friendlyError(e) {
  const code = e?.code || "";
  if (code.includes("permission-denied")) return "You don't have permission to do that.";
  if (code.includes("invalid-credential") || code.includes("wrong-password") || code.includes("user-not-found")) return "Wrong email or password.";
  if (code.includes("email-already-in-use")) return "That email already has an account. Try signing in.";
  if (code.includes("weak-password")) return "Password must be at least 6 characters.";
  if (code.includes("invalid-email")) return "That email address doesn't look right.";
  if (code.includes("too-many-requests")) return "Too many attempts. Wait a minute and try again.";
  if (code.includes("unavailable")) return "Can't reach the database. Check your connection.";
  return e?.message || String(e);
}

const toDate = (v) => (v?.toDate ? v.toDate() : v ? new Date(v) : null);
function fmtDate(v) { const d = toDate(v); return d && !isNaN(d) ? d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : ""; }
function fmtTime(v) { const d = toDate(v); return d && !isNaN(d) ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : ""; }
function fmtDateTime(v) { const d = toDate(v); return d && !isNaN(d) ? `${fmtDate(d)}, ${fmtTime(d)}` : ""; }
const today = () => new Date().toISOString().slice(0, 10);
const myName = () => state.profile?.name || state.user?.email || "Someone";
const myDisplayName = () => (isGuest() ? guestLabel(myName()) : myName());
const byText = (f) => (a, b) => String(f(a) || "").localeCompare(String(f(b) || ""));
const randomCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => "ABCDEFGHJKMNPQRSTUVWXYZ23456789"[b % 31]).join("");

function dialog(title, body, actions) {
  return new Promise((resolve) => {
    const close = (v) => { bg.remove(); resolve(v); };
    const bg = h("div", { class: "dialog-bg", onclick: (e) => { if (e.target === bg) close(null); } },
      h("div", { class: "dialog panel stack", role: "dialog", "aria-label": title },
        h("h2", {}, title), body,
        h("div", { class: "row" }, actions.map((a) => h("button", { class: a.class || "", type: "button", onclick: async (e) => {
          if (!a.run) return close(a.value ?? null);
          const btn = e.currentTarget; btn.disabled = true;
          const r = await a.run();
          btn.disabled = false;
          if (r !== false) close(r ?? a.value ?? true);
        } }, a.label)))));
    document.body.append(bg);
    bg.querySelector("input:not([type=checkbox]):not([type=radio]), textarea")?.focus();
  });
}
const confirmBox = (title, text, ok = "OK", danger = false) =>
  dialog(title, h("p", {}, text), [{ label: ok, class: danger ? "danger" : "primary", value: true }, { label: "Cancel", value: false }]);

/* ============================================================== references */

function parseRefs(str) {
  const out = [];
  const aliases = Object.fromEntries(books().flatMap((b) => [[b.id, b.id], ...(b.aliases || []).map((a) => [a, b.id])]));
  const alt = Object.keys(aliases).sort((a, b) => b.length - a.length).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  if (!alt) return out;
  const re = new RegExp(`\\b(${alt})\\b\\s*[-:]?\\s*(?:p(?:age)?\\.?\\s*)?(\\d{1,3})`, "gi");
  let m;
  while ((m = re.exec(str || ""))) {
    const b = aliases[m[1].toLowerCase()];
    const page = parseInt(m[2], 10);
    if (b && !out.some((r) => r.book === b && r.page === page)) out.push({ book: b, page });
  }
  return out;
}
const refsToText = (refs) => (refs || []).map((r) => `${r.book} ${r.page}`).join(", ");
const pageKey = (r) => `${r.book}-${String(r.page).padStart(2, "0")}`;
const refLabel = (r) => `${bookById(r.book)?.short || r.book} p.${r.page}`;
function refLinks(refs) {
  if (!refs?.length) return null;
  return h("span", { class: "row small" }, refs.map((r) => h("a", { href: `#/rules/${pageKey(r)}` }, refLabel(r))));
}
const refsHelp = () => `Pages, e.g.: ${books().slice(0, 3).map((b, i) => `${b.id} ${[28, 8, 16][i]}`).join(", ")}`;

/* ============================================================== rule sets */

function rulesetsForGame() {
  const list = state.rulesets.filter((s) => s.id !== defaultSetId());
  const alt = altSetId() ? [{ id: altSetId(), name: "Default", kind: "default", base: altComp().id }] : [];
  return [{ id: defaultSetId(), name: "Default", kind: "default", base: "official" }, ...alt, ...list.filter((s) => s.id !== altSetId()).sort(byText((s) => s.name))];
}
// Which original rulebooks a set is built on ("official" or an alternative source such as UCR). The originals are never changed.
const rulesetBase = (id) => (id === defaultSetId() || !id ? "official" : id === altSetId() ? altComp().id : state.rulesets.find((s) => s.id === id)?.base || "official");
const setLabel = (s) => `${s.name}${typeof altComp === "function" && altComp() ? ` · ${sourceName(rulesetBase(s.id))}` : ""}`;
const rulesetName = (id) => (id === defaultSetId() || !id ? "Default" : id === altSetId() ? `Default (${sourceName(altComp().id)})` : state.rulesets.find((s) => s.id === id)?.name || "Unknown set");
const selectedSetKey = () => `rs:${state.houseId}:${state.gameId}`;
function selectedSet() {
  const r = activeRoom();
  if (r) return r.rulesetId || defaultSetId();
  const s = localStorage.getItem(selectedSetKey());
  return s && rulesetsForGame().some((x) => x.id === s) ? s : defaultSetId();
}
function setSelectedSet(id) { localStorage.setItem(selectedSetKey(), id); }

// The rules players follow in a set: Default's rules, plus the set's own rules (which can replace a Default rule).
function effectiveRules(setId) {
  const active = state.rules.filter((r) => r.status !== "archived");
  const def = active.filter((r) => (r.rulesetId || defaultSetId()) === defaultSetId());
  if (setId === defaultSetId()) return def.map((r) => ({ ...r, origin: "default" }));
  if (setId && setId === altSetId()) return active.filter((r) => r.rulesetId === setId).map((r) => ({ ...r, origin: "default" })).sort(byText((r) => r.title));
  const own = active.filter((r) => r.rulesetId === setId);
  const set = state.rulesets.find((x) => x.id === setId);
  if (set && (set.inherits === false || rulesetBase(setId) !== "official")) return own.map((r) => ({ ...r, origin: "own" })).sort(byText((r) => r.title));
  const replaced = new Set(own.map((r) => r.replaces).filter(Boolean));
  return [...def.filter((r) => !replaced.has(r.id)).map((r) => ({ ...r, origin: "inherited" })), ...own.map((r) => ({ ...r, origin: "own" }))]
    .sort(byText((r) => r.title));
}

/* ================================================================= search */

const terms = (q) => (q || "").toLowerCase().split(/\s+/).filter((t) => t.length > 1);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function highlight(text, q) {
  const ts = terms(q);
  if (!ts.length) return [text];
  const re = new RegExp(`(${ts.map(escapeRe).join("|")})`, "gi");
  return text.split(re).map((part, i) => (i % 2 ? h("mark", {}, part) : part));
}
function snippet(text, q, len = 140) {
  const low = text.toLowerCase();
  let at = 0;
  for (const t of terms(q)) { const i = low.indexOf(t); if (i >= 0) { at = i; break; } }
  const start = Math.max(0, at - 40);
  return (start > 0 ? "…" : "") + text.slice(start, start + len).replace(/\s+/g, " ") + "…";
}
/* Page text is light markdown: "### heading", "- item" / "1. item" lists, blank-line paragraphs. Older raw text still shows fine. */
function mdBlocks(text, q, book) {
  const out = [];
  const isRow = (l) => / \| /.test(l) && !/^\s*(- |#)/.test(l);
  let table = null;
  const cells = (l) => l.split(" | ").map((c) => h("td", {}, highlight(c.trim(), q)));
  for (const block of (text || "").split(/\n{2,}/)) {
    const lines = block.split("\n").filter((l) => l.trim());
    if (!lines.length) continue;
    // table rows ("a | b | c"), even when the PDF left blank lines between them
    if (lines.every(isRow)) {
      if (!table) { table = h("tbody"); out.push(h("div", { class: "md-table" }, h("table", {}, table))); }
      lines.forEach((l) => table.append(h("tr", {}, cells(l))));
      continue;
    }
    table = null;
    if (lines.length === 1 && /^#{1,4}\s/.test(lines[0])) { out.push(h("h3", { class: "md-h" }, highlight(lines[0].replace(/^#+\s*/, ""), q))); continue; }
    if (lines.every((l) => /^\s*(- |\d{1,2}[.)] |[a-z][.)] )/.test(l))) {
      const numbered = lines.every((l) => /^\s*\d/.test(l));
      out.push(h(numbered ? "ol" : "ul", { class: "md-list" }, lines.map((l) => {
        const body = numbered ? l.replace(/^\s*\d{1,2}[.)]\s*/, "") : l.replace(/^\s*- /, "");
        const toc = book && body.match(/^(.*) — p\. (\d{1,3})$/);  // contents entry: link the page
        return h("li", { class: /^\s{2,}/.test(l) ? "sub" : "" }, toc
          ? [highlight(toc[1], q), " ", h("a", { href: `#/rules/${pageKey({ book, page: toc[2] })}` }, `p. ${toc[2]}`)]
          : highlight(body, q));
      })));
      continue;
    }
    out.push(h("p", {}, highlight(lines.join(" ").replace(/^#+\s*/, ""), q)));
  }
  return out;
}
function rulesByPage(setId) {
  const map = {};
  for (const r of effectiveRules(setId)) for (const ref of r.refs || []) (map[pageKey(ref)] ||= []).push(r);
  return map;
}
function roomDecisionsByPage() {
  const map = {};
  for (const d of state.activeDecisions) {
    if (d.status === "dismissed" || d.status === "house") continue;
    for (const ref of d.refs || []) (map[pageKey(ref)] ||= []).push(d);
  }
  return map;
}
function searchPages(q, bookFilter, byPage, pages = state.pages) {
  const ts = terms(q);
  const list = pages.filter((p) => !bookFilter || p.book === bookFilter);
  if (!ts.length) return list;
  return list.map((p) => {
    const extra = (byPage[p.key] || []).map((r) => `${r.title} ${r.body}`).join(" ");
    const heads = p.headings.join(" ").toLowerCase();
    const hay = `${heads} ${p.text} ${extra}`.toLowerCase();
    let score = 0;
    for (const t of ts) {
      const n = hay.split(t).length - 1;
      if (!n) return null;
      score += n + (heads.includes(t) ? 5 : 0);
    }
    return { p, score };
  }).filter(Boolean).sort((a, b) => b.score - a.score).map((x) => x.p);
}

/* ================================================================== auth */

function viewAuth(mode = "signin") {
  const email = h("input", { type: "email", autocomplete: "email", required: true });
  const pass = h("input", { type: "password", autocomplete: mode === "signup" ? "new-password" : "current-password", required: true, minlength: 6 });
  const name = h("input", { type: "text", maxlength: 60, autocomplete: "nickname" });
  const submit = async (e) => {
    e.preventDefault();
    try {
      if (mode === "signup") {
        sessionStorage.setItem("pendingName", name.value.trim());
        await createUserWithEmailAndPassword(auth, email.value.trim(), pass.value);
      } else await signInWithEmailAndPassword(auth, email.value.trim(), pass.value);
    } catch (err) { fail(err); }
  };
  render(h("div", { class: "auth-card panel stack" },
    h("h1", {}, mode === "signup" ? "Create an account" : "Sign in"),
    h("p", { class: "muted small" }, mode === "signup"
      ? (currentInvite() ? "You're signing up through a house invite, so you can start right away." : "After you sign up, the app's admin approves your account. If someone sent you a house invite link, open that link first and sign up there: then no approval is needed.")
      : "Rules, house rules and game rooms for board game groups."),
    currentInvite() ? h("p", { class: "small" }, "You opened a house invite link. Sign in, or create an account if you don't have one, and you'll join the house straight away.") : null,
    h("form", { class: "stack", onsubmit: submit },
      mode === "signup" ? h("label", {}, "Your name (shown to others)", name) : null,
      h("label", {}, "Email", email), h("label", {}, "Password", pass),
      h("button", { class: "primary", type: "submit" }, mode === "signup" ? "Create account" : "Sign in")),
    h("div", { class: "spread small" },
      h("button", { class: "link", type: "button", onclick: () => viewAuth(mode === "signup" ? "signin" : "signup") },
        mode === "signup" ? "I already have an account" : "Create an account"),
      mode === "signin" ? h("button", { class: "link", type: "button", onclick: async () => {
        if (!email.value.trim()) return toast("Type your email first, then press this again.");
        try { await sendPasswordResetEmail(auth, email.value.trim()); toast("Password reset email sent."); } catch (err) { fail(err); }
      } }, "Forgot password?") : null)));
}

function viewWaiting() {
  const blocked = state.profile?.role === "blocked";
  render(h("div", { class: "auth-card panel stack center" },
    h("h1", {}, blocked ? "No access" : "Waiting for approval"),
    h("p", {}, blocked ? "The app's admin has removed your access."
      : `Hi ${myName()}. Your account is created. The app's admin needs to approve it before you can use the app. Ask them, then reload this page.`),
    h("button", { onclick: () => location.reload() }, "Reload")));
}

async function ensureProfile(user) {
  const ref = doc(db, "users", user.uid);
  const snap = await getDoc(ref);
  if (snap.exists()) return snap.data();
  if (user.isAnonymous) return null; // a guest: the guest join page creates the profile
  const name = (sessionStorage.getItem("pendingName") || user.email.split("@")[0]).slice(0, 60);
  sessionStorage.removeItem("pendingName");
  const base = { email: user.email, name, createdAt: serverTimestamp() };
  const invite = currentInvite();
  try { await setDoc(ref, { ...base, role: "admin" }); } // only allowed for the owner email
  catch {
    // Signing up through a house invite link approves the account straight away.
    try { if (!invite) throw new Error("no invite"); await setDoc(ref, { ...base, role: "member", viaHouse: invite.hid, viaCode: invite.code }); }
    catch { await setDoc(ref, { ...base, role: "pending" }); }
  }
  return (await getDoc(ref)).data();
}
function currentInvite() {
  const r = parseRoute();
  return r.name === "join" && r.id && r.sub ? { hid: r.id, code: r.sub } : null;
}
// Someone already waiting for approval opens an invite link: the link approves them.
async function approveViaInvite() {
  const invite = currentInvite();
  if (!invite || state.profile?.role !== "pending") return false;
  try {
    await updateDoc(doc(db, "users", uid()), { role: "member", viaHouse: invite.hid, viaCode: invite.code });
    state.profile = (await getDoc(doc(db, "users", uid()))).data();
    drawNav(); drawPickers(); startGlobalListeners();
    return true;
  } catch { return false; }
}

/* ========================================================= data & listeners */

function stopListeners(list) { while (list.length) { try { list.pop()(); } catch { /* ignore */ } } }

// Darts is one of the games: an app admin's app adds it (rules, setup, open questions) the first time it's missing.
let dartsAdding = false;
async function maybeAddDarts() {
  if (dartsAdding || !isAppAdmin() || state.games.some((g) => g.id === "darts")) return;
  dartsAdding = true;
  try { await importRules(DARTS_DATA, () => {}); toast("🎯 Darts is now one of your games."); }
  catch (e) { console.warn("Couldn't add Darts:", e); dartsAdding = false; }
}
const isDarts = () => state.gameId === "darts";

function startGlobalListeners() {
  stopListeners(state.subs);
  state.subs.push(onSnapshot(collection(db, "games"), (s) => {
    state.games = s.docs.map((d) => ({ id: d.id, ...d.data() })).sort(byText((g) => g.name));
    if (!game() && state.games.length) { state.gameId = (state.games.find((g) => g.id !== "darts") || state.games[0]).id; localStorage.setItem("gameId", state.gameId); restartHouse(); }
    drawPickers(); drawNav();
    if (!importing) refreshIf(["rules", "admin", "sets", "rooms", "stats", "decide"]);
    if (!s.metadata?.fromCache) maybeAddDarts();
  }, fail));
  state.subs.push(onSnapshot(query(collection(db, "houses"), where("memberUids", "array-contains", uid())), (s) => {
    const hadHouse = !!house();
    state.houses = s.docs.map((d) => ({ id: d.id, ...d.data() })).sort(byText((x) => x.name));
    const had = state.houseId;
    if (!house()) state.houseId = state.houses[0]?.id || "";
    localStorage.setItem("houseId", state.houseId);
    drawPickers();
    if (had !== state.houseId || !state.houseSubs.length) restartHouse();
    if (!hadHouse && house()) route();   // a page opened before the houses had loaded
    else refreshIf(["house", "houses", "sets", "rule"]);
  }, fail));
}

function restartHouse() {
  stopListeners(state.houseSubs);
  if (state.roomSub) { state.roomSub(); state.roomSub = null; }
  Object.assign(state, { rulesets: [], rules: [], rooms: [], players: [], activeDecisions: [] });
  state.activeRoomId = localStorage.getItem(`activeRoom:${state.houseId}`) || "";
  if (!state.houseId) return;
  if (!isGuest()) state.houseSubs.push(onSnapshot(query(hcol("rooms"), where("invitedUids", "array-contains", uid())), (s) => {
    showInvites(s.docs.map((d) => ({ id: d.id, ...d.data() })).filter((r) => isLive(r)));
  }, () => {}));
  state.houseSubs.push(onSnapshot(hcol("players"), (s) => {
    state.players = s.docs.map((d) => ({ id: d.id, ...d.data() })).sort(byText((p) => p.name));
    refreshIf(["stats"]);
  }, fail));
  if (!state.gameId) return;
  state.houseSubs.push(onSnapshot(query(hcol("rulesets"), where("game", "==", state.gameId)), (s) => {
    state.rulesets = s.docs.map((d) => ({ id: d.id, ...d.data() }));
    refreshIf(["sets", "rules"]);
  }, fail));
  state.houseSubs.push(onSnapshot(query(hcol("houseRules"), where("game", "==", state.gameId)), (s) => {
    state.rules = s.docs.map((d) => ({ id: d.id, ...d.data() })).sort(byText((r) => r.title));
    refreshIf(["sets", "rules"]);
  }, fail));
  state.houseSubs.push(onSnapshot(query(hcol("rooms"), where("game", "==", state.gameId)), (s) => {
    state.rooms = s.docs.map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (toDate(b.startedAt)?.getTime() || 0) - (toDate(a.startedAt)?.getTime() || 0));
    checkRoomSound();
    updateNavCounts();
    refreshIf(["rooms", "stats", "decide"]);
  }, fail));
  watchActiveRoom();
}

function selectHouse(id) {
  if (id === state.houseId) return;
  state.houseId = id; localStorage.setItem("houseId", id);
  restartHouse(); drawPickers(); go("#/rooms");
}
function selectGame(id, to = "#/rules") {
  if (id === state.gameId) return;
  avatarCache.gid = null;
  state.gameId = id; localStorage.setItem("gameId", id);
  state.pagesFor = null;
  restartHouse(); drawPickers(); drawNav(); if (to) go(to);
}

async function loadPages() {
  if (state.pagesFor === state.gameId) return;
  const snap = await getDocs(query(collection(db, "rulePages"), where("game", "==", state.gameId)));
  const order = Object.fromEntries(books().map((b, i) => [b.id, i]));
  state.pages = snap.docs.map((d) => { const p = d.data(); return { ...p, key: pageKey(p) }; })
    .sort((a, b) => ((order[a.book] ?? 99) - (order[b.book] ?? 99)) || (a.page - b.page));
  state.pagesFor = state.gameId;
}

/* Pictures of the original pages (imported separately in Admin), loaded one page at a time. */
const pictureCache = new Map();
async function pagePicture(book, page, gid = state.gameId) {
  const id = `${gid}__${book}-${String(page).padStart(2, "0")}`;
  if (pictureCache.has(id)) return pictureCache.get(id);
  const pr = getDoc(doc(db, "pagePictures", id)).then((d) => (d.exists() ? d.data() : null)).catch(() => null);
  pictureCache.set(id, pr);
  const v = await pr;
  if (!v) pictureCache.delete(id);
  return v;
}
const hasPictures = () => (game()?.pictureCount || 0) > 0;
const allBooks = () => [...books(), ...(game()?.extraBooks || [])];
function pictureBox(book, page, alt) {
  const box = h("div", { class: "page-picture" }, h("div", { class: "muted small pad" }, "Loading the page picture…"));
  pagePicture(book, page).then((pic) => {
    box.replaceChildren(pic ? h("img", { src: pic.data, alt, width: pic.w, height: pic.h, loading: "lazy" })
      : h("p", { class: "muted small pad" }, navigator.onLine ? "No picture for this page." : "This picture isn't on this phone yet. Open it once while online."));
  });
  return box;
}

function setActiveRoom(id) {
  state.activeRoomId = id || "";
  const key = `activeRoom:${state.houseId}`;
  if (id) localStorage.setItem(key, id); else localStorage.removeItem(key);
  watchActiveRoom();
}
function watchActiveRoom() {
  if (state.roomSub) { state.roomSub(); state.roomSub = null; }
  state.activeDecisions = [];
  if (!state.activeRoomId || !state.houseId) return;
  state.roomSub = onSnapshot(hcol("rooms", state.activeRoomId, "decisions"), (s) => {
    state.activeDecisions = s.docs.map((d) => ({ id: d.id, ...d.data() }));
    refreshIf(["rules"]);
  }, () => setActiveRoom(""));
}
const activeRoom = () => state.rooms.find((r) => r.id === state.activeRoomId && isLive(r)) || null;

function refreshIf(routes) {
  const r = parseRoute();
  if (!routes.includes(r.name)) return;
  if (r.name === "rooms" && r.id) return;
  if (r.name === "rule" && (r.id === "new" || r.sub === "edit")) return;
  if (document.querySelector(".dialog-bg")) return;
  const a = document.activeElement;
  if (a && ["INPUT", "TEXTAREA", "SELECT"].includes(a.tagName) && $("main").contains(a)) return;
  route();
}

/* ================================================================== chrome */

function drawPickers() {
  const box = $("pickers");
  box.replaceChildren();
  if (!approved()) return;
  if (!isGuest()) {
    const hs = h("select", { "aria-label": "House", onchange: () => {
      if (hs.value === "__new") { hs.value = state.houseId || ""; newHouseDialog(); return; }
      if (hs.value === "__all") { hs.value = state.houseId || ""; go("#/houses"); return; }
      selectHouse(hs.value);
    } },
      state.houses.length ? null : h("option", { value: "" }, "No house yet"),
      state.houses.map((x) => h("option", { value: x.id }, x.name)),
      h("option", { disabled: true }, "──────────"),
      h("option", { value: "__new" }, "＋ New house…"),
      state.houses.length > 1 ? h("option", { value: "__all" }, "All my houses…") : null);
    hs.value = state.houseId || "";
    box.append(hs);
  }
  if (state.games.length) {
    const gs = h("select", { "aria-label": "Game", onchange: () => {
      if (gs.value === "__add") { gs.value = state.gameId; go("#/addgame"); return; }
      if (gs.value === "__darts") { go("#/darts"); return; }
      if (parseRoute().name === "darts" && gs.value !== "darts") { if (gs.value !== state.gameId) selectGame(gs.value); else go("#/rules"); return; }
      selectGame(gs.value);
    } }, state.games.map((g) => h("option", { value: g.id }, g.name)),
      state.games.some((g) => g.id === "darts") ? null : h("option", { value: "__darts" }, "🎯 Darts"),
      isAppAdmin() ? [h("option", { disabled: true }, "──────────"), h("option", { value: "__add" }, "＋ Add a game…")] : null);
    gs.value = parseRoute().name === "darts" && !state.games.some((g) => g.id === "darts") ? "__darts" : state.gameId;
    box.append(gs);
  }
}
function updateNavCounts() {
  const live = state.rooms.filter((r) => isLive(r)).length;
  $("rooms-count").textContent = live ? String(live) : "";
  $("rooms-count").hidden = !live;
}
const APP_VERSION = "51";
function drawNav() {
  $("nav").hidden = !approved();
  const roomsLink = document.querySelector('#nav a[data-route="rooms"]');
  const dartsLink = document.querySelector('#nav a[data-route="darts"]');
  if (dartsLink) dartsLink.hidden = state.games.some((g) => g.id === "darts");   // Darts is picked in the game list then
  const v = $("app-version"); if (v) v.textContent = `v${APP_VERSION}`;
  document.querySelectorAll("[data-ai]").forEach((el) => (el.hidden = !AI_ENABLED));
  document.querySelectorAll("[data-app-admin]").forEach((el) => (el.hidden = !isAppAdmin()));
}
function roomBanner() {
  const r = activeRoom();
  const rt = parseRoute();
  if (!r || (rt.name === "rooms" && rt.id === r.id) || rt.name === "room") return null;
  return h("div", { class: "room-banner" },
    h("span", {}, "Playing in: ", h("strong", {}, r.title), h("span", { class: "muted small" }, ` · rules: ${rulesetName(r.rulesetId)}`)),
    h("span", { class: "row" },
      h("a", { class: "btn small-btn primary", href: isGuest() ? "#/room" : `#/rooms/${r.id}` }, "← Back to the game"),
      isGuest() ? null : h("button", { class: "small-btn", onclick: () => { setActiveRoom(""); route(); toast("Left the room on this phone. The game keeps running."); } }, "Leave")));
}

/* ================================================================= routing */

function parseRoute() {
  const raw = location.hash.replace(/^#\/?/, "");
  const [path, qs] = raw.split("?");
  const [name = "rules", id = null, sub = null] = path.split("/").filter(Boolean).map(decodeURIComponent);
  return { name, id, sub, params: new URLSearchParams(qs || "") };
}
function go(hash) { if (location.hash === hash) route(); else location.hash = hash; }

async function route() {
  document.body.classList.remove("darts-mode");
  if (state.user && approved()) drawPickers();   // the game list shows "Darts" while on the darts page
  if (avatarCache.gid !== state.gameId && state.gameId && approved()) loadAvatars().then(() => { if (Object.keys(avatarCache.map).length) route(); });
  stopListeners(state.viewSubs);
  const r = parseRoute();
  if (r.name === "guest") return viewGuestJoin(r.id, r.sub, r.params);
  if (!state.user) return viewAuth();
  if (isGuest()) return routeGuest(r);
  if (state.user.isAnonymous) return viewGuestEnded();
  if (!approved() && !(await approveViaInvite())) return viewWaiting();
  document.querySelectorAll("#nav a").forEach((a) => a.classList.toggle("active", a.dataset.route === r.name || (a.dataset.route === "sets" && r.name === "rule")));
  try {
    if (r.name === "join") return viewJoin(r.id, r.sub);
    if (r.name === "accounts") return isAppAdmin() ? viewAccounts() : go("#/rules");
    if (r.name === "admin") return isAppAdmin() ? viewAdmin() : go("#/rules");
    if (r.name === "addgame") return isAppAdmin() ? viewAddGame() : go("#/rules");
    if (r.name === "houses") return viewHouses();
    if (!house()) return viewHouses();
    if (r.name === "house") return viewHouseSettings();
    if (r.name === "darts") return viewDarts();
    if (!game()) return viewNoGame();
    switch (r.name) {
      case "sets": return viewSets(r.id);
      case "rule": return r.id === "new" ? viewRuleEdit(null) : r.sub === "edit" ? viewRuleEdit(r.id) : viewRule(r.id);
      case "rooms": return r.id ? viewRoom(r.id) : viewRoomList();
      case "decide": return viewDecide();
      case "stats": { const out = viewStats(); if (isDarts()) appendDartsLeaderboard(); return out; }
      case "ask": return viewAsk();
      case "books": return viewBooks(r.id, r.sub);
      default: return viewRules(r.id, r.params);
    }
  } catch (e) { fail(e); }
}
window.addEventListener("hashchange", route);

function viewBooks(bookId, pageStr) {
  const list = allBooks();
  if (!hasPictures()) {
    return render(h("div", { class: "panel stack center pad" }, h("h2", {}, "No page pictures yet"),
      h("p", { class: "muted" }, "The app's admin can import the pictures of the original rulebook pages in Admin."),
      isAppAdmin() ? h("a", { class: "btn", href: "#/admin" }, "Go to Admin") : null));
  }
  const book = list.find((b) => b.id === bookId) || list.find((b) => b.id === localStorage.getItem("lastBook")) || list[0];
  try { localStorage.setItem("lastBook", book.id); } catch {}
  const range = (game()?.pictureBooks || {})[book.id] || {};
  const first = range.first || 1;
  const last = range.last || 60;
  const page = Math.min(Math.max(parseInt(pageStr || localStorage.getItem(`lastPage:${book.id}`) || first, 10) || first, first), last);
  try { localStorage.setItem(`lastPage:${book.id}`, String(page)); } catch {}
  const go2 = (pg) => go(`#/books/${book.id}/${pg}`);
  const sel = h("select", { "aria-label": "Page", onchange: () => go2(sel.value) },
    Array.from({ length: last - first + 1 }, (_, i) => h("option", { value: first + i }, `Page ${first + i}`)));
  sel.value = String(page);
  const key = `${book.id}-${String(page).padStart(2, "0")}`;
  const hasText = !book.viewOnly;
  const navRow = h("div", { class: "row" },
    h("button", { disabled: page <= first, onclick: () => go2(page - 1) }, "← Previous"), sel,
    h("button", { disabled: page >= last, onclick: () => go2(page + 1) }, "Next →"),
    hasText ? h("a", { class: "btn", href: `#/rules/${key}` }, "Text & house rules for this page") : null);
  render(h("div", { class: "stack" },
    h("div", { class: "chips" }, list.map((b) => h("a", { class: "chip" + (b.id === book.id ? " on" : ""), href: `#/books/${b.id}` }, b.short || b.title))),
    h("div", { class: "spread" }, h("h1", {}, `${book.title}, page ${page}`), navRow),
    book.viewOnly ? h("p", { class: "muted small" }, "For reference only: this edition isn't searchable and the AI doesn't use it.") : null,
    h("div", { class: "panel" }, pictureBox(book.id, page, `${book.title}, page ${page}`)),
    navRow.cloneNode(true)));
  // cloned buttons lose their handlers: wire the bottom row again
  const rows = document.querySelectorAll("#main .stack > .row");
  const bottom = rows[rows.length - 1];
  if (bottom) {
    const [prevB, selB, nextB] = bottom.children;
    prevB.onclick = () => go2(page - 1); nextB.onclick = () => go2(page + 1);
    selB.value = String(page); selB.onchange = () => go2(selB.value);
  }
  // prefetch neighbours for smooth flipping and offline use
  if (page < last) pagePicture(book.id, page + 1);
}

function viewNoGame() {
  render(h("div", { class: "panel stack center pad" },
    h("h2", {}, "No games yet"),
    isAppAdmin() ? [h("p", {}, "Import a game's rules file to get started."), h("a", { class: "btn", href: "#/admin" }, "Go to Admin")]
      : h("p", { class: "muted" }, "The app's admin needs to import a game's rules first.")));
}


/* ================================================================= guests */

// Guests open a room's guest link, type a name once, and can follow that one game: rules, house rules, decisions.
async function viewGuestJoin(hid, rid, params) {
  const code = params.get("c") || "";
  if (state.user && !state.user.isAnonymous && approved()) {
    render(h("div", { class: "auth-card panel stack center" }, h("h1", {}, "You have an account"),
      h("p", {}, "This is a guest link. Since you're signed in, open the game room from Game rooms instead (you may need to join the house first)."),
      h("a", { class: "btn", href: "#/rooms" }, "Game rooms")));
    return;
  }
  if (isGuest() && state.profile.guestRoom === rid) return go("#/room");
  const name = h("input", { type: "text", maxlength: 40, autocomplete: "nickname", required: true, placeholder: "e.g. Dawid" });
  render(h("div", { class: "auth-card panel stack" },
    h("h1", {}, "Join the game as a guest"),
    h("p", { class: "muted small" }, "No account needed. Type the name the others know you by. You'll appear as a guest, and guest wins aren't added to the house's win table."),
    h("form", { class: "stack", onsubmit: async (e) => {
      e.preventDefault();
      const n = name.value.trim().slice(0, 40);
      if (!n) return;
      try {
        if (!state.user) await signInAnonymously(auth);
        await waitFor(() => state.user);
        await setDoc(doc(db, "users", state.user.uid), { name: n, role: "guest", guestHouse: hid, guestRoom: rid, createdAt: serverTimestamp() });
        const roomRef = doc(db, "houses", hid, "rooms", rid);
        await updateDoc(roomRef, { guests: arrayUnion(state.user.uid), lastGuestCode: code });
        // while the room is still being prepared, the guest also goes on the player list
        const rs = await getDoc(roomRef).catch(() => null);
        if (rs?.data()?.status === "prep") await updateDoc(roomRef, { lastGuestCode: code, players: arrayUnion({ playerId: `guest-${state.user.uid}`, name: n, civ: "", guest: true }) });
        state.profile = (await getDoc(doc(db, "users", state.user.uid))).data();
        await startGuest();
        go("#/room");
      } catch (err) {
        console.error(err);
        render(h("div", { class: "auth-card panel stack center" }, h("h1", {}, "Couldn't join"),
          h("p", {}, "The guest link is wrong, has been replaced, or the game has ended. Ask the host for the current link.")));
      }
    } },
      h("label", {}, "Your name", name),
      h("button", { class: "primary", type: "submit" }, "Join the game"))));
}
function waitFor(fn, ms = 8000) {
  return new Promise((res, rej) => {
    const t0 = Date.now();
    const tick = () => (fn() ? res(fn()) : Date.now() - t0 > ms ? rej(new Error("Timed out")) : setTimeout(tick, 50));
    tick();
  });
}
async function startGuest() {
  stopListeners(state.subs); stopListeners(state.houseSubs);
  const p = state.profile;
  state.houseId = p.guestHouse;
  const hs = await getDoc(doc(db, "houses", p.guestHouse));
  state.houses = [{ id: p.guestHouse, name: hs.data()?.name || "House", members: {} }];
  state.subs.push(onSnapshot(collection(db, "games"), (s) => {
    state.games = s.docs.map((d) => ({ id: d.id, ...d.data() }));
    refreshIf(["rules", "room"]);
  }, fail));
  state.subs.push(onSnapshot(hdoc("rooms", p.guestRoom), (s) => {
    const room = s.exists() ? { id: s.id, ...s.data() } : null;
    state.rooms = room ? [room] : [];
    checkRoomSound();
    if (room && (room.game !== state.gameId || !state.houseSubs.length)) {
      state.gameId = room.game; state.pagesFor = null;
      stopListeners(state.houseSubs);
      state.houseSubs.push(onSnapshot(query(hcol("rulesets"), where("game", "==", room.game)), (x) => { state.rulesets = x.docs.map((d) => ({ id: d.id, ...d.data() })); refreshIf(["rules"]); }, fail));
      state.houseSubs.push(onSnapshot(query(hcol("houseRules"), where("game", "==", room.game)), (x) => { state.rules = x.docs.map((d) => ({ id: d.id, ...d.data() })); refreshIf(["rules"]); }, fail));
    }
    if (room && isLive(room)) { if (state.activeRoomId !== room.id) setActiveRoom(room.id); }
    refreshIf(["rules"]);
  }, fail));
  $("nav").hidden = true; $("guest-nav").hidden = false; $("signout").textContent = "Leave game";
  document.querySelectorAll("[data-ai]").forEach((el) => (el.hidden = !AI_ENABLED));
  $("who-name").textContent = myDisplayName();
}
function routeGuest(r) {
  if (!game()) return render(h("p", { class: "muted center pad" }, "Loading…"));
  document.querySelectorAll("#guest-nav a").forEach((a) => a.classList.toggle("active", a.dataset.route === r.name));
  if (r.name === "rules") return viewRules(r.id, r.params);
  if (r.name === "ask") return viewAsk();
  if (r.name === "books") return viewBooks(r.id, r.sub);
  return viewRoom(state.profile.guestRoom);
}
function viewGuestEnded() {
  render(h("div", { class: "auth-card panel stack center" }, h("h1", {}, "Guest session ended"),
    h("p", {}, "Open the game's guest link again to rejoin, or sign in with an account."),
    h("button", { onclick: () => signOut(auth) }, "Sign in with an account")));
}

/* ================================================================= houses */

function viewHouses() {
  render(h("div", { class: "stack" },
    h("div", { class: "spread" }, h("h1", {}, "Your houses"), h("button", { class: "primary", onclick: () => newHouseDialog() }, "Create a house")),
    h("p", { class: "muted" }, "A house is a group that plays together. Each house has its own house rules, game rooms, players and wins. You can be in several houses. To join a house, ask one of its admins for the invite link."),
    h("div", { class: "panel list" }, state.houses.length ? state.houses.map((x) => h("div", { class: "item spread" },
      h("div", {}, h("strong", {}, x.name), h("div", { class: "muted small" }, `${Object.keys(x.members || {}).length} member(s) · you're ${houseRole(x)}`)),
      x.id === state.houseId ? h("span", { class: "tag house" }, "current") : h("button", { onclick: () => selectHouse(x.id) }, "Switch to it")))
      : h("p", { class: "muted" }, "You're not in any house yet. Create one, or open an invite link from someone else."))));
}

async function newHouseDialog() {
  const name = h("input", { type: "text", maxlength: 60, placeholder: "e.g. House X" });
  const tpl = h("select", {}, h("option", { value: "" }, "Start empty"), state.houses.map((x) => h("option", { value: x.id }, `Copy from ${x.name}`)));
  const withPlayers = h("input", { type: "checkbox" });
  const id = await dialog("Create a house", h("div", { class: "stack" },
    h("label", {}, "Name", name),
    h("label", {}, "Start from", tpl),
    h("p", { class: "muted small" }, "Copying takes every game's rule sets and house rules from that house as they are now. Game rooms and wins are not copied. After that the two houses are independent."),
    h("label", { class: "row" }, withPlayers, h("span", {}, "Also copy its player names"))), [
    { label: "Create house", class: "primary", run: async () => {
      if (!name.value.trim()) { toast("Give the house a name.", true); return false; }
      try { return await createHouse(name.value.trim(), tpl.value, withPlayers.checked); } catch (e) { fail(e); return false; }
    } },
    { label: "Cancel", value: null }]);
  if (id) { toast("House created."); state.houseId = id; localStorage.setItem("houseId", id); restartHouse(); drawPickers(); go("#/house"); }
}

async function createHouse(name, templateId, withPlayers) {
  const ref = await addDoc(collection(db, "houses"), {
    name, inviteCode: randomCode(), createdAt: serverTimestamp(), createdBy: uid(),
    members: { [uid()]: { role: "admin", name: myName() } }, memberUids: [uid()],
    ...(templateId ? { templateFrom: state.houses.find((x) => x.id === templateId)?.name || "", owned: state.houses.find((x) => x.id === templateId)?.owned || {} } : {}),
  });
  if (templateId) {
    const src = (...p) => collection(db, "houses", templateId, ...p);
    const dst = (...p) => doc(db, "houses", ref.id, ...p);
    const srcName = state.houses.find((x) => x.id === templateId)?.name || "another house";
    const sets = await getDocs(src("rulesets"));
    for (const s of sets.docs) await setDoc(dst("rulesets", s.id), { ...s.data(), copiedFrom: srcName, createdAt: serverTimestamp() });
    const rules = await getDocs(src("houseRules"));
    for (const r of rules.docs) {
      const d = r.data();
      if (d.status === "archived") continue;
      await setDoc(dst("houseRules", r.id), {
        ...d, version: 1, copiedFrom: srcName, sourceRoom: null, lastNote: `Copied from ${srcName}`,
        createdAt: serverTimestamp(), createdBy: uid(), createdByName: myName(), updatedAt: serverTimestamp(), updatedBy: uid(), updatedByName: myName(),
      });
    }
    if (withPlayers) {
      const ps = await getDocs(src("players"));
      for (const p of ps.docs) await setDoc(dst("players", p.id), { name: p.data().name, createdAt: serverTimestamp(), createdBy: uid() });
    }
  }
  return ref.id;
}

function viewHouseSettings() {
  const hs = house();
  if ((hs.createdBy === uid() || isAppAdmin()) && houseRole(hs) && houseRole(hs) !== "admin") {
    updateDoc(doc(db, "houses", hs.id), { [`members.${uid()}.role`]: "admin" }).catch(() => {});
  }
  const admin = isHouseAdmin() || isAppAdmin();
  const link = `${location.origin}${location.pathname}#/join/${hs.id}/${hs.inviteCode || ""}`;
  const name = h("input", { type: "text", maxlength: 60, value: hs.name, disabled: !admin });
  const members = Object.entries(hs.members || {}).sort(byText(([, m]) => m.name));
  render(h("div", { class: "stack" },
    h("label", { class: "panel row small" }, h("input", { type: "checkbox", checked: !soundMuted(), onchange: (e) => { try { localStorage.setItem("soundsMuted", e.target.checked ? "0" : "1"); } catch {} if (!e.target.checked) stopGameSound(); } }),
      h("span", {}, "Play game sounds on this device (e.g. a theme tune when a game room is opened)")),
    h("h1", {}, hs.name),
    hs.templateFrom ? h("p", { class: "muted small" }, `Started as a copy of ${hs.templateFrom}.`) : null,
    admin ? h("div", { class: "panel stack" },
      h("h2", {}, "Invite people"),
      h("p", { class: "small" }, "Send this link to people you want in this house. If they don't have an account, they create one from the link and are in straight away, with no approval needed. Anyone with the link can get in, so only share it with people you trust, and make a new link if it leaks."),
      h("div", { class: "row" }, h("input", { type: "text", readonly: true, value: link, class: "grow", onfocus: (e) => e.target.select() }),
        h("button", { onclick: () => navigator.clipboard?.writeText(link).then(() => toast("Link copied.")).catch(() => toast("Copy the link by hand.")) }, "Copy")),
      h("button", { class: "link", onclick: async () => {
        if (!(await confirmBox("Make a new invite link?", "The old link stops working. People already in the house stay in it.", "New link"))) return;
        updateDoc(doc(db, "houses", hs.id), { inviteCode: randomCode() }).then(() => toast("New link made.")).catch(fail);
      } }, "Make a new link (stops the old one)")) : null,
    admin ? addAccountsPanel(hs) : null,
    h("div", { class: "panel stack" },
      h("h2", {}, "Members"),
      h("table", {}, h("tbody", {}, members.map(([id, m]) => {
        const sel = h("select", { disabled: !admin || id === uid(), onchange: async () => {
          try { await updateDoc(doc(db, "houses", hs.id), { [`members.${id}.role`]: sel.value }); toast(`${m.name} is now ${sel.value} in ${hs.name}.`); } catch (e) { fail(e); sel.value = m.role; }
        } }, ["member", "admin"].map((r) => h("option", { value: r }, r)));
        sel.value = m.role;
        if (id === hs.createdBy) { sel.value = "admin"; sel.disabled = true; sel.title = "Created this house"; }
        return h("tr", {}, h("td", {}, m.name, id === uid() ? " (you)" : ""), h("td", {}, sel),
          h("td", {}, admin && id !== uid() ? h("button", { class: "danger small-btn", onclick: async () => {
            if (!(await confirmBox(`Remove ${m.name}?`, `${m.name} loses access to ${hs.name}. Their past games and decisions stay.`, "Remove", true))) return;
            updateDoc(doc(db, "houses", hs.id), { [`members.${id}`]: deleteField(), memberUids: arrayRemove(id) }).catch(fail);
          } }, "Remove") : null));
      })))),
    game() && components().length ? (() => {
      const list = componentChecklist(houseOwnedIds(hs), { disabled: !admin });
      return h("div", { class: "panel stack" },
        h("h2", {}, `${game().name}: what we own`),
        h("p", { class: "small muted" }, "Factions and add-ons this house plays with. Rules pages, faction lists, win types and the AI only use these. Each game room can leave some out."),
        list,
        admin ? h("div", {}, h("button", { onclick: () => updateDoc(doc(db, "houses", hs.id), { [`owned.${state.gameId}`]: list.value() }).then(() => toast("Saved.")).catch(fail) }, "Save")) : null);
    })() : null,
    admin ? h("div", { class: "panel stack" },
      h("h2", {}, "House name"), name,
      h("div", {}, h("button", { onclick: () => updateDoc(doc(db, "houses", hs.id), { name: name.value.trim() || hs.name }).then(() => toast("Renamed.")).catch(fail) }, "Save name"))) : null,
    h("div", { class: "panel stack" },
      h("h2", {}, "Player names"),
      h("p", { class: "muted small" }, "Members with an account, plus names that were saved before one-time names stopped being kept (newer games keep a typed name only in that game and its result). Removing a name doesn't change past results. To remove someone with an account, remove them from the house in Members above."),
      state.players.length ? h("div", { class: "list" }, state.players.map((p) => {
        const inp = h("input", { type: "text", value: p.name, maxlength: 60, disabled: !admin });
        return h("div", { class: "item row" }, h("div", { class: "grow" }, inp), p.uid ? h("span", { class: "tag" }, "has account") : null,
          admin ? h("button", { onclick: () => updateDoc(hdoc("players", p.id), { name: inp.value.trim() || p.name }).then(() => toast("Renamed.")).catch(fail) }, "Save") : null,
          admin && !p.uid ? h("button", { class: "danger", "aria-label": `Remove ${p.name}`, onclick: async () => {
            if (await confirmBox(`Remove “${p.name}”?`, "They're no longer offered as a player. Past results keep the name.", "Remove", true)) deleteDoc(hdoc("players", p.id)).then(() => toast("Removed.")).catch(fail);
          } }, "🗑 Remove") : null);
      })) : h("p", { class: "muted small" }, "None yet."),
      admin && state.players.some((p) => !p.uid) ? h("div", {}, h("button", { class: "danger", onclick: async () => {
        const list = state.players.filter((p) => !p.uid);
        if (!(await confirmBox(`Remove ${list.length} name(s) without an account?`, list.map((p) => p.name).join(", ") + ". Past results keep the names.", "Remove all", true))) return;
        try { for (const p of list) await deleteDoc(hdoc("players", p.id)); toast(`Removed ${list.length}.`); } catch (e) { fail(e); }
      } }, "Remove all names without an account")) : null),
    h("div", { class: "panel stack" },
      h("h2", {}, "Backup"),
      h("p", { class: "small muted" }, `Download ${hs.name}'s rule sets, house rules with history, game rooms with decisions and results, and player names.`),
      h("div", { class: "row" },
        h("button", { onclick: () => exportBackup(hs).catch(fail) }, "Download backup"),
        game() ? h("button", { onclick: exportMarkdown }, `${game().name} house rules (text)`) : null)),
    h("div", { class: "panel stack" },
      h("h2", {}, "Leave or delete"),
      h("div", { class: "row" },
        h("button", { onclick: async () => {
          const admins = Object.values(hs.members || {}).filter((m) => m.role === "admin").length;
          if (isHouseAdmin() && admins < 2) return toast("Make someone else an admin first.", true);
          if (!(await confirmBox(`Leave ${hs.name}?`, "You'll need a new invite link to come back.", "Leave", true))) return;
          try { await updateDoc(doc(db, "houses", hs.id), { [`members.${uid()}`]: deleteField(), memberUids: arrayRemove(uid()) }); state.houseId = ""; go("#/houses"); } catch (e) { fail(e); }
        } }, "Leave house"),
        admin ? h("button", { class: "danger", onclick: () => deleteHouse(hs) }, "Delete house") : null))));
}

async function deleteHouse(hs) {
  const typed = h("input", { type: "text", placeholder: hs.name });
  const ok = await dialog(`Delete ${hs.name}?`, h("div", { class: "stack" },
    h("p", {}, "This deletes the house with all its house rules, rule sets, game rooms, decisions, players and wins, for every member. It can't be undone. Download a backup first if you might want it."),
    h("label", {}, "Type the house name to confirm", typed)), [
    { label: "Delete everything", class: "danger", run: () => (typed.value.trim() === hs.name ? true : (toast("The name doesn't match.", true), false)) },
    { label: "Cancel", value: null }]);
  if (!ok) return;
  try {
    const del = async (path) => { for (const d of (await getDocs(collection(db, ...path))).docs) await deleteDoc(d.ref); };
    for (const r of (await getDocs(collection(db, "houses", hs.id, "rooms"))).docs) await del(["houses", hs.id, "rooms", r.id, "decisions"]);
    for (const r of (await getDocs(collection(db, "houses", hs.id, "houseRules"))).docs) await del(["houses", hs.id, "houseRules", r.id, "history"]);
    for (const c of ["rooms", "houseRules", "rulesets", "players", "votes", "darts"]) await del(["houses", hs.id, c]);
    await deleteDoc(doc(db, "houses", hs.id));
    state.houseId = ""; localStorage.removeItem("houseId");
    toast("House deleted."); go("#/houses");
  } catch (e) { fail(e); }
}

// House admins add people who already have an account (e.g. they signed up without the invite link
// and have no house yet). Same change as joining by link, so no extra Firestore rules are needed.
function addAccountsPanel(hs) {
  const box = h("div", { class: "stack-tight" }, h("p", { class: "muted small" }, "Loading accounts…"));
  const search = h("input", { type: "search", placeholder: "Search by name or email", "aria-label": "Search accounts", oninput: () => draw() });
  let users = [];
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const list = users.filter((u) => !hs.members?.[u.id] && u.role !== "blocked" && (u.role !== "pending" || isAppAdmin()) && !u.guest
      && (!q || `${u.name || ""} ${u.email || ""}`.toLowerCase().includes(q)));
    box.replaceChildren(list.length ? h("div", { class: "list" }, list.map((u) => h("div", { class: "item row" },
      h("div", { class: "grow" }, h("strong", {}, u.name || "?"), h("div", { class: "small muted" }, u.email || ""),
        u.role === "pending" ? h("span", { class: "tag" }, "waiting for approval") : null),
      h("button", { class: "primary", onclick: async (e) => {
        e.target.disabled = true;
        try {
          if (u.role === "pending") await updateDoc(doc(db, "users", u.id), { role: "member" });
          await updateDoc(doc(db, "houses", hs.id), { [`members.${u.id}`]: { role: "member", name: u.name || u.email || "Player" }, memberUids: arrayUnion(u.id) });
          toast(`${u.name || "They"} joined ${hs.name}. It shows up in their app straight away.`);
          hs.members = { ...(hs.members || {}), [u.id]: { role: "member", name: u.name } }; draw();
        } catch (err) { e.target.disabled = false; fail(err); }
      } }, u.role === "pending" ? "Approve and add" : "Add to house"))))
      : h("p", { class: "muted small" }, q ? "Nobody matches." : "Everyone with an account is already in this house."));
  };
  getDocs(collection(db, "users")).then((snap) => { users = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((u) => u.email).sort((a, b) => (a.name || "").localeCompare(b.name || "")); draw(); })
    .catch((e) => { box.replaceChildren(h("p", { class: "muted small" }, "Couldn't load the list of accounts.")); console.error(e); });
  return h("div", { class: "panel stack" },
    h("h2", {}, "Add people who already have an account"),
    h("p", { class: "small" }, "For people who signed up without the invite link. Adding them puts them straight into the house."
      + (isAppAdmin() ? " Accounts waiting for approval are approved at the same time." : "")),
    search, box);
}

async function viewJoin(hid, code) {
  const already = state.houses.find((x) => x.id === hid);
  if (already) { selectHouse(hid); return; }
  // The house list may not have loaded yet: never re-join a house you're already in (it would reset your role).
  try { const d = await getDoc(doc(db, "houses", hid)); if (d.exists() && d.data().members?.[uid()]) { selectHouse(hid); return; } } catch { /* not a member yet */ }
  render(h("div", { class: "auth-card panel stack center" }, h("h1", {}, "Joining house…")));
  try {
    await updateDoc(doc(db, "houses", hid), {
      [`members.${uid()}`]: { role: "member", name: myName() }, memberUids: arrayUnion(uid()), lastJoinCode: code || "",
    });
    state.houseId = hid; localStorage.setItem("houseId", hid);
    toast("You joined the house.");
    setTimeout(() => go("#/rooms"), 300);
  } catch (e) {
    render(h("div", { class: "auth-card panel stack center" }, h("h1", {}, "Couldn't join"),
      h("p", {}, "The invite link is wrong or has been replaced. Ask the house's admin for a new one."),
      h("a", { class: "btn", href: "#/houses" }, "Your houses")));
    console.error(e);
  }
}

/* ================================================================== rules */

const rulesUi = { q: "", book: "", showAll: false, question: "", open: {}, view: (() => { try { return localStorage.getItem("pageView2") || "text"; } catch { return "text"; } })() };

async function viewRules(currentKey, params) {
  if (params.has("q")) rulesUi.q = params.get("q");
  await loadPages();
  if (!state.pages.length) {
    return render(h("div", { class: "panel stack center pad" }, h("h2", {}, `No rules loaded for ${game().name}`),
      isAppAdmin() ? h("a", { class: "btn", href: "#/admin" }, "Import them in Admin") : h("p", { class: "muted" }, "The app's admin needs to import them.")));
  }
  if (rulesUi.book && !bookById(rulesUi.book)) rulesUi.book = "";
  const setId = selectedSet();
  const inRoomNow = !!activeRoom();
  const byPage = rulesByPage(setId);
  const roomDec = roomDecisionsByPage();
  const setSel = h("select", { disabled: inRoomNow, "aria-label": "Rule set", onchange: () => { setSelectedSet(setSel.value); route(); } },
    rulesetsForGame().map((s) => h("option", { value: s.id }, setLabel(s))));
  setSel.value = setId;
  const searchBox = h("input", { type: "search", placeholder: "Search rules and house rules…", value: rulesUi.q, "aria-label": "Search" });
  const chips = h("div", { class: "chips" });
  const results = h("div", { class: "results" });
  const reader = h("div", { class: "stack" });

  const drawChips = () => chips.replaceChildren(...[{ id: "", short: "All books" }, ...books()].map((b) =>
    h("button", { class: "chip" + (rulesUi.book === b.id ? " on" : ""), onclick: () => { rulesUi.book = b.id; drawChips(); drawResults(); } }, b.short)));
  const upd = game()?.lastUpdate;
  const updAt = toDate(upd?.at);
  const updKey = `seenUpdate:${state.gameId}:${updAt?.getTime() || 0}`;
  const showUpd = upd && updAt && Date.now() - updAt.getTime() < 30 * 864e5 && !localStorage.getItem(updKey);
  const updatedPages = new Set(updAt && Date.now() - updAt.getTime() < 30 * 864e5 ? upd.changedPages || [] : []);
  const updNotice = showUpd ? h("div", { class: "notice small spread" },
    h("span", {}, h("strong", {}, "Official rules updated "), `${fmtDate(updAt)}${upd.byName ? ` by ${upd.byName}` : ""}: ${upd.summary}.`,
      updatedPages.size ? " Changed pages are marked \"updated\"." : ""),
    h("button", { class: "link small", onclick: (e) => { try { localStorage.setItem(updKey, "1"); } catch {} e.target.closest(".notice").remove(); } }, "OK")) : null;
  const active = activeComponentIds();
  const visible = rulesUi.showAll ? state.pages : state.pages.filter((p) => pageInUse(p, active));
  const hiddenCount = state.pages.length - state.pages.filter((p) => pageInUse(p, active)).length;
  const tocView = () => {
    const toc = (game()?.toc || []).filter((b) => !rulesUi.book || b.book === rulesUi.book);
    const keyOf = (book, page) => `${book}-${String(page).padStart(2, "0")}`;
    const byKey = Object.fromEntries(state.pages.map((x) => [x.key, x]));
    const link = (book, t, page, cls) => {
      const k = keyOf(book, page), pg = byKey[k];
      const hidden = pg && !rulesUi.showAll && !pageInUse(pg, active);
      if (hidden) return null;
      return h("a", { class: cls + (k === currentKey ? " current" : ""), href: `#/rules/${k}` },
        h("span", {}, t), h("span", { class: "row" },
          byPage[k] ? h("span", { class: "tag house", title: "House rules on this page" }, `${byPage[k].length}`) : null,
          roomDec[k] ? h("span", { class: "tag game" }, "tonight") : null,
          h("span", { class: "muted small" }, `p.${page}`)));
    };
    return toc.map((b) => h("div", { class: "toc-book stack-tight" },
      h("h3", {}, bookById(b.book)?.title || b.book),
      b.chapters.map((c) => {
        const id = `${b.book}:${c.t}`;
        const subs = (c.sub || []).map((x) => link(b.book, x.t, x.p, "toc-sub")).filter(Boolean);
        const head = link(b.book, c.t, c.p, "toc-chap");
        if (!head && !subs.length) return null;
        if (!subs.length) return head;
        const startLink = link(b.book, "Start of chapter", c.p, "toc-sub");
        const det = h("details", { open: !!rulesUi.open[id] || (currentKey && currentKey.startsWith(b.book) && c.sub.some((x) => keyOf(b.book, x.p) === currentKey)), ontoggle: () => { rulesUi.open[id] = det.open; } },
          h("summary", { class: "toc-chap" }, h("span", {}, c.t), h("span", { class: "muted small" }, `p.${c.p}`)),
          h("div", { class: "stack-tight toc-subs" }, startLink, subs));
        return det;
      })));
  };
  const drawResults = () => {
    results.replaceChildren();
    if (!rulesUi.q.trim() && game()?.toc?.length) { append(results, tocView()); return; }
    const found = searchPages(rulesUi.q, rulesUi.book, byPage, visible);
    const question = (rulesUi.question || rulesUi.q).trim();
    append(results, [
      AI_ENABLED && question.split(/\s+/).length >= 3 ? h("button", { class: "ask-ai", onclick: () => askAI(question) },
        h("strong", {}, "✨ Ask the AI"), h("span", { class: "small" }, `“${question}”`),
        h("span", { class: "muted small" }, "Reads the rulebooks and your house rules, answers with page links")) : null,
      h("p", { class: "muted small" }, rulesUi.q ? `${found.length} page(s) match` : `${found.length} pages`),
      found.slice(0, 200).map((p) => h("a", { class: "result" + (p.key === currentKey ? " current" : ""), href: `#/rules/${p.key}` },
        h("span", { class: "spread" }, h("span", { class: "ref" }, refLabel(p)),
          h("span", { class: "row" },
            roomDec[p.key] ? h("span", { class: "tag game" }, "tonight") : null,
            updatedPages.has(p.key) ? h("span", { class: "tag later" }, "updated") : null,
            byPage[p.key] ? h("span", { class: "tag house" }, `${byPage[p.key].length} house rule${byPage[p.key].length > 1 ? "s" : ""}`) : null)),
        h("span", {}, p.headings.slice(0, 3).join(" · ") || "(pictures)"),
        rulesUi.q ? h("span", { class: "snip" }, snippet(p.text, rulesUi.q)) : null)),
    ]);
  };
  const drawReader = () => {
    reader.replaceChildren();
    const p = state.pages.find((x) => x.key === currentKey);
    if (!p) {
      const eff = effectiveRules(setId);
      append(reader, h("div", { class: "panel stack" },
        h("h2", {}, "Find a rule"),
        h("p", { class: "muted" }, `Search, or pick a book. Green tags mark pages changed by ${house().name}'s house rules (set: ${rulesetName(setId)}). "Tonight" marks decisions from the room you're playing in.`),
        h("h3", {}, `House rules in "${rulesetName(setId)}"`),
        eff.length ? h("div", { class: "list" }, eff.map((r) => h("div", { class: "item stack-tight" }, isGuest() ? h("strong", {}, r.title) : h("a", { class: "title", href: `#/rule/${r.id}` }, r.title), " ", refLinks(r.refs), isGuest() ? h("div", { class: "pre small" }, r.body) : null)))
          : h("p", { class: "muted small" }, "None yet.")));
      return;
    }
    const nav = visible.includes(p) ? visible : state.pages;
    const idx = nav.indexOf(p);
    const prev = nav[idx - 1], next = nav[idx + 1];
    const notInUse = !pageInUse(p, active);
    append(reader, [
      notInUse ? h("div", { class: "notice small" }, `This page is for ${pageComponents(p).map((id) => compById(id)?.name).join(" / ")}, which ${activeRoom() ? "this game room isn't using" : `${house()?.name || "your house"} hasn't marked as owned`}.`) : null,
      h("div", { class: "spread" },
        h("h1", {}, `${bookById(p.book)?.title || p.book}, page ${p.page}`),
        h("div", { class: "row" },
          prev ? h("a", { class: "btn", href: `#/rules/${prev.key}` }, "← ", refLabel(prev)) : null,
          next ? h("a", { class: "btn", href: `#/rules/${next.key}` }, refLabel(next), " →") : null)),
      (roomDec[p.key] || []).map((d) => h("div", { class: "decision-box stack" },
        h("div", { class: "spread" }, h("h3", {}, "Tonight's decision"), h("span", { class: `tag ${STATUS[d.status]?.cls}` }, STATUS[d.status]?.label)),
        h("div", { class: "pre" }, d.text), d.raisedBy ? h("div", { class: "muted small" }, `Raised by ${d.raisedBy}`) : null)),
      (byPage[p.key] || []).map((r) => h("div", { class: "house-box stack" },
        h("div", { class: "spread" }, h("h3", {}, "House rule: ", r.title),
          h("span", { class: "row small" }, r.origin === "own" ? h("span", { class: "tag custom" }, rulesetName(r.rulesetId)) : null, isGuest() ? null : h("a", { href: `#/rule/${r.id}` }, "Open"))),
        h("div", { class: "pre" }, highlight(r.body || "", rulesUi.q)))),
      h("div", { class: "row" },
        isGuest() && !activeRoom() ? null : h("button", { class: "primary", onclick: () => logDecisionDialog(null, [{ book: p.book, page: p.page }]) }, "Log a decision about this page"),
        AI_ENABLED ? h("a", { class: "btn", href: "#/ask" }, "Ask the AI") : null,
        isHouseAdmin() ? h("a", { class: "btn", href: `#/rule/new?set=${encodeURIComponent(setId)}&refs=${encodeURIComponent(`${p.book} ${p.page}`)}`, title: `Adds a house rule to “${rulesetName(setId)}”. The official text stays as it is.` }, "Write a house rule") : null),
      h("p", { class: "muted small" }, `Decisions go to your house's decision log, and house rules go to the rule set “${rulesetName(setId)}”. Both show up on this page, but the official text never changes.`),
      (() => {
        const pics = hasPictures() && !!(game()?.pictureBooks || {})[p.book];
        const showPic = pics && rulesUi.view === "picture";
        const setView = (v) => { rulesUi.view = v; try { localStorage.setItem("pageView2", v); } catch {} drawReader(); };
        return [
          pics ? h("div", { class: "row toggle" },
            h("button", { class: "chip" + (!showPic ? " on" : ""), onclick: () => setView("text") }, "Text"),
            h("button", { class: "chip" + (showPic ? " on" : ""), onclick: () => setView("picture") }, "Original page")) : null,
          showPic
            ? h("div", { class: "panel" }, pictureBox(p.book, p.page, `${bookById(p.book)?.title || p.book}, page ${p.page}`))
            : h("div", { class: "panel" },
              h("p", { class: "muted small" }, `Official text${game().source ? ` (${game().source})` : ""}. Never changed by your house.`),
              h("div", { class: "official md" }, p.text?.trim() ? mdBlocks(p.text, rulesUi.q, p.book) : h("p", { class: "muted" }, pics ? "(This page is pictures only. Switch to \u201cOriginal page\u201d.)" : "(This page is pictures only.)"))),
        ];
      })(),
    ]);
  };
  let t;
  searchBox.addEventListener("keydown", (e) => { if (e.key === "Enter" && AI_ENABLED && searchBox.value.trim().split(/\s+/).length >= 3) askAI(searchBox.value.trim()); });
  searchBox.addEventListener("input", () => { rulesUi.question = ""; clearTimeout(t); t = setTimeout(() => { rulesUi.q = searchBox.value; drawResults(); drawReader(); }, 180); });
  drawChips(); drawResults(); drawReader();
  render(h("div", { class: "rules-layout" + (currentKey ? " reading" : "") },
    h("div", { class: "panel stack" },
      h("label", { class: "row small" }, h("span", {}, "House rules:"), h("div", { class: "grow" }, setSel)),
      inRoomNow ? h("p", { class: "muted small" }, "Set by the room you're playing in.") : null,
      updNotice,
      h("div", { class: "row search-row" }, h("div", { class: "grow" }, searchBox),
        voiceControls(async (said) => {
          searchBox.value = said; toast(AI_ENABLED && !voiceLang().startsWith("en") ? `Heard: “${said}”. Searching in English…` : `Heard: “${said}”`);
          const words = await toSearchWords(said);
          searchBox.value = words; rulesUi.q = words; rulesUi.question = said; drawResults(); drawReader();
        })),
      chips,
      (game()?.extraBooks || []).length && hasPictures() ? h("div", { class: "row small" }, (game().extraBooks || []).map((b) => h("a", { class: "btn small-btn", href: `#/books/${b.id}/1` }, `📖 ${b.title || b.short || b.id}`))) : null,
      hiddenCount ? h("label", { class: "row small muted" },
        h("input", { type: "checkbox", checked: rulesUi.showAll, onchange: (e) => { rulesUi.showAll = e.target.checked; route(); } }),
        h("span", {}, `Show ${hiddenCount} page(s) for add-ons not in use`)) : null,
      results),
    reader));
  const cur = results.querySelector(".current");
  if (cur) results.scrollTop = cur.offsetTop - results.offsetTop - 60;
  if (currentKey) window.scrollTo({ top: 0 });
}

/* ============================================================ rule sets */

function viewSets(setIdParam) {
  const sets = rulesetsForGame();
  const setId = sets.some((s) => s.id === setIdParam) ? setIdParam : selectedSet();
  const set = sets.find((s) => s.id === setId);
  const isDefault = setId === defaultSetId();
  const isAltDefault = !!setId && setId === altSetId();
  const eff = effectiveRules(setId);
  const admin = isHouseAdmin();
  const starters = game().starterRules || [];
  const defaultEmpty = !state.rules.some((r) => (r.rulesetId || defaultSetId()) === defaultSetId());
  render(h("div", { class: "stack" },
    h("div", { class: "spread" }, h("h1", {}, `House rules: ${house().name}`),
      admin ? h("button", { onclick: newSetDialog }, "New rule set") : null),
    h("div", { class: "chips" }, sets.map((s) => h("a", { class: "chip" + (s.id === setId ? " on" : ""), href: `#/sets/${s.id}` }, setLabel(s)))),
    h("div", { class: "panel stack" },
      h("div", { class: "spread" },
        h("div", {}, h("h2", {}, setLabel(set)), h("p", { class: "muted small" }, isAltDefault
          ? `The original ${sourceName(altComp().id)} rules with ${house().name}'s house rules for them. Kept apart from Final Frontier: pick it when you open a game room to play with ${sourceName(altComp().id)}.`
          : isDefault
          ? `The standard house rules for ${game().name} in ${house().name}. Every room uses these unless it picks a custom set.`
          : `A custom set: everything in Default, plus the rules below marked "${set.name}". It's live: pick it when you open a game room.${set.copiedFrom ? ` Copied from ${set.copiedFrom}.` : ""}`)),
        h("div", { class: "row" },
          admin ? h("a", { class: "btn", href: `#/rule/new?set=${encodeURIComponent(setId)}` }, "New house rule") : null,
          h("button", { onclick: () => copySetDialog(setId) }, "Copy set to another house"),
          admin && !isBuiltInSet(setId) ? h("button", { onclick: () => renameSet(set) }, "Rename") : null,
          admin && !isBuiltInSet(setId) ? h("button", { class: "danger", onclick: () => deleteSet(set) }, "Delete set") : null)),
      isDefault && defaultEmpty && admin && starters.length ? h("div", { class: "notice row" },
        h("span", { class: "grow" }, `There are ${starters.length} suggested starter house rules for ${game().name}.`),
        h("button", { class: "house", onclick: addStarters }, "Add them to Default")) : null,
      eff.length ? h("div", { class: "list" }, eff.map((r) => h("div", { class: "item stack-tight" },
        h("div", { class: "spread" },
          h("a", { class: "title", href: `#/rule/${r.id}` }, r.title),
          h("span", { class: "row" },
            r.origin === "own" ? h("span", { class: "tag custom" }, set.name) : null,
            r.origin === "inherited" ? h("span", { class: "tag" }, "from Default") : null,
            r.replaces ? h("span", { class: "tag custom" }, "replaces a Default rule") : null,
            (r.tags || []).map((x) => h("span", { class: "tag" }, x)))),
        refLinks(r.refs),
        h("div", { class: "row" },
          admin && r.origin === "inherited" ? h("a", { class: "btn small-btn", href: `#/rule/new?set=${encodeURIComponent(setId)}&replaces=${r.id}` }, `Change it in ${set.name}`) : null,
          admin && r.origin === "own" ? h("button", { class: "small-btn", onclick: () => mergeIntoDefault(r) }, "Merge into Default") : null))))
        : h("p", { class: "muted" }, "No house rules in this set yet.")),
    archivedList(setId)));
}

function archivedList(setId) {
  const arch = state.rules.filter((r) => r.status === "archived" && (r.rulesetId || defaultSetId()) === setId);
  if (!arch.length) return null;
  return h("details", { class: "panel" }, h("summary", {}, `Archived (${arch.length})`),
    h("div", { class: "list" }, arch.map((r) => h("div", { class: "item" }, h("a", { class: "title", href: `#/rule/${r.id}` }, r.title), h("span", { class: "muted small" }, ` · ${r.lastNote || ""}`)))));
}

async function newSetDialog(presetBase = "official", open = true) {
  if (typeof presetBase !== "string") { presetBase = "official"; open = true; }
  const name = h("input", { type: "text", maxlength: 60, placeholder: "e.g. Quick game, Borg night" });
  const desc = h("input", { type: "text", maxlength: 200, placeholder: "What's different (optional)" });
  const base = h("select", {}, sourceList().map((x) => h("option", { value: x.id }, x.name)));
  base.value = presetBase;
  const inherit = h("input", { type: "checkbox", checked: true });
  const inheritRow = h("label", { class: "row" }, inherit, h("span", {}, "Start with the Default house rules (and follow later changes to Default)"));
  const sync = () => { inheritRow.hidden = base.value !== "official"; };
  base.addEventListener("change", sync); sync();
  const id = await dialog("New rule set", h("div", { class: "stack" },
    h("p", { class: "muted small" }, "A rule set is the original rulebooks plus your changes. The original rulebooks themselves are never changed."),
    h("label", {}, "Name", name),
    sourceList().length > 1 ? h("label", {}, "Built on", base) : null,
    inheritRow,
    h("label", {}, "Description", desc)), [
    { label: "Create", class: "primary", run: async () => {
      if (!name.value.trim()) { toast("Give the set a name.", true); return false; }
      try {
        const ref = await addDoc(hcol("rulesets"), { game: state.gameId, name: name.value.trim(), description: desc.value.trim(), kind: "custom",
          base: base.value, inherits: base.value === "official" && inherit.checked, createdAt: serverTimestamp(), createdBy: uid() });
        state.rulesets.push({ id: ref.id, game: state.gameId, name: name.value.trim(), base: base.value, inherits: base.value === "official" && inherit.checked });
        return ref.id;
      } catch (e) { fail(e); return false; }
    } }, { label: "Cancel", value: null }]);
  if (id && open) go(`#/sets/${id}`);
  return id;
}

// A full, independent copy of a set (its current rules become the copy's own rules).
async function cloneSet(fromId, name) {
  const base = rulesetBase(fromId);
  const ref = await addDoc(hcol("rulesets"), { game: state.gameId, name, description: `Copy of ${rulesetName(fromId)}`, kind: "custom",
    base, inherits: false, copiedFromSet: fromId, createdAt: serverTimestamp(), createdBy: uid() });
  state.rulesets.push({ id: ref.id, game: state.gameId, name, base, inherits: false });
  for (const r of effectiveRules(fromId)) {
    const { id, origin, version, updatedAt, createdAt, replaces, ...rest } = r;
    await saveHouseRule(null, { ...rest, rulesetId: ref.id }, `Copied from ${rulesetName(fromId)}`);
  }
  return ref.id;
}

// For a definite change: change the set in use, or copy it into a new set with the change. Returns the set id, or null.
async function chooseChangeTarget(setId) {
  const mode = h("select", {},
    h("option", { value: "same" }, `Change "${rulesetName(setId)}"`),
    h("option", { value: "clone" }, `Copy "${rulesetName(setId)}" into a new set with this change`));
  const name = h("input", { type: "text", maxlength: 60, value: `${rulesetName(setId)} (new)` });
  const nameRow = h("label", { hidden: true }, "Name of the new set", name);
  mode.addEventListener("change", () => { nameRow.hidden = mode.value !== "clone"; });
  return dialog("Where should this change go?", h("div", { class: "stack" },
    h("p", { class: "small muted" }, `Built on ${sourceName(rulesetBase(setId))}. The original rulebooks are never changed; only your rule set is.`),
    mode, nameRow), [
    { label: "Continue", class: "primary", run: async () => {
      if (mode.value === "same") return setId;
      if (!name.value.trim()) { toast("Name the new set.", true); return false; }
      try { const id = await cloneSet(setId, name.value.trim()); toast(`New set "${name.value.trim()}" made.`); return id; } catch (e) { fail(e); return false; }
    } }, { label: "Cancel", value: null }]);
}
async function renameSet(set) {
  const name = h("input", { type: "text", maxlength: 60, value: set.name });
  const ok = await dialog("Rename set", name, [{ label: "Save", class: "primary", run: () => updateDoc(hdoc("rulesets", set.id), { name: name.value.trim() || set.name }).then(() => true).catch((e) => (fail(e), false)) }, { label: "Cancel", value: null }]);
  if (ok) route();
}
async function deleteSet(set) {
  const own = state.rules.filter((r) => r.rulesetId === set.id);
  if (!(await confirmBox(`Delete "${set.name}"?`, `Its ${own.length} own rule(s) are deleted. Default isn't touched. Rooms that used this set keep their decisions.`, "Delete", true))) return;
  try {
    for (const r of own) {
      for (const hd of (await getDocs(hcol("houseRules", r.id, "history"))).docs) await deleteDoc(hd.ref);
      await deleteDoc(hdoc("houseRules", r.id));
    }
    await deleteDoc(hdoc("rulesets", set.id));
    toast("Set deleted."); go("#/sets");
  } catch (e) { fail(e); }
}
async function addStarters() {
  try {
    const owned = houseOwnedIds();
    for (const r of game().starterRules || []) {
      if (r.component && !owned.includes(r.component)) continue;
      await saveHouseRule(null, { ...r, rulesetId: defaultSetId() }, "Starter house rule");
    }
    toast("Starter house rules added.");
  } catch (e) { fail(e); }
}

async function mergeIntoDefault(r) {
  const base = r.replaces ? state.rules.find((x) => x.id === r.replaces) : null;
  const msg = base
    ? `"${base.title}" in Default is replaced by this version for everyone. The old Default text stays in its history. This rule is then archived in "${rulesetName(r.rulesetId)}".`
    : `This rule moves to Default, so every game in ${house().name} follows it, not only "${rulesetName(r.rulesetId)}".`;
  if (!(await confirmBox("Merge into Default?", msg, "Merge"))) return;
  try {
    const from = rulesetName(r.rulesetId);
    if (base) {
      await saveHouseRule(base.id, { title: r.title, body: r.body, refs: r.refs, tags: r.tags, status: "active" }, `Merged from set "${from}"`);
      await saveHouseRule(r.id, { ...r, status: "archived" }, "Merged into Default");
    } else {
      await saveHouseRule(r.id, { ...r, status: "active" }, `Merged into Default from set "${from}"`, { rulesetId: defaultSetId(), replaces: null });
    }
    toast("Merged into Default.");
  } catch (e) { fail(e); }
}

// Copy one rule or a whole set into another house where you're an admin.
async function copyTargetsDialog(title, intro, allowDefault = true) {
  const targets = state.houses.filter((x) => isHouseAdmin(x) && x.id !== state.houseId);
  if (!targets.length) { toast("You need to be an admin of another house to copy into it.", true); return null; }
  const hs = h("select", {}, targets.map((x) => h("option", { value: x.id }, x.name)));
  const ss = h("select", {});
  const newName = h("input", { type: "text", maxlength: 60, placeholder: "Name of the new set" });
  const fillSets = async () => {
    const sets = (await getDocs(query(collection(db, "houses", hs.value, "rulesets"), where("game", "==", state.gameId)))).docs.map((d) => ({ id: d.id, ...d.data() }));
    ss.replaceChildren(...[
      allowDefault ? h("option", { value: defaultSetId() }, "Default") : null,
      ...sets.filter((s) => s.id !== defaultSetId()).map((s) => h("option", { value: s.id }, s.name)),
      h("option", { value: "__new" }, "+ New set"),
    ].filter(Boolean));
    newName.parentElement.hidden = ss.value !== "__new";
  };
  ss.addEventListener("change", () => (newName.parentElement.hidden = ss.value !== "__new"));
  hs.addEventListener("change", fillSets);
  const body = h("div", { class: "stack" }, h("p", { class: "muted small" }, intro),
    h("label", {}, "House", hs), h("label", {}, "Into", ss), h("label", { hidden: true }, "New set name", newName));
  await fillSets();
  return dialog(title, body, [
    { label: "Copy", class: "primary", run: () => {
      if (ss.value === "__new" && !newName.value.trim()) { toast("Name the new set.", true); return false; }
      return { houseId: hs.value, houseName: hs.selectedOptions[0].textContent, setId: ss.value, newName: newName.value.trim() };
    } },
    { label: "Cancel", value: null }]);
}
async function resolveTargetSet(t) {
  if (t.setId !== "__new") return t.setId;
  return (await addDoc(collection(db, "houses", t.houseId, "rulesets"), {
    game: state.gameId, name: t.newName, kind: "custom", description: "", copiedFrom: house().name, createdAt: serverTimestamp(), createdBy: uid(),
  })).id;
}
function copyDoc(r, setId) {
  return {
    game: state.gameId, rulesetId: setId, title: r.title, body: r.body, refs: r.refs || [], tags: r.tags || [], status: "active",
    version: 1, copiedFrom: house().name, lastNote: `Copied from ${house().name}`,
    createdAt: serverTimestamp(), createdBy: uid(), createdByName: myName(), updatedAt: serverTimestamp(), updatedBy: uid(), updatedByName: myName(),
  };
}
async function copyRuleDialog(r) {
  const t = await copyTargetsDialog("Copy rule to another house", `A copy of "${r.title}" goes into the other house. After that each house edits its own copy.`);
  if (!t) return;
  try {
    const setId = await resolveTargetSet(t);
    await addDoc(collection(db, "houses", t.houseId, "houseRules"), copyDoc(r, setId));
    toast(`Copied to ${t.houseName}.`);
  } catch (e) { fail(e); }
}
async function copySetDialog(setId) {
  const eff = effectiveRules(setId);
  if (!eff.length) return toast("This set has no rules to copy.", true);
  const t = await copyTargetsDialog(`Copy "${rulesetName(setId)}" to another house`,
    `All ${eff.length} rule(s) players follow in this set are copied, including the ones it takes from Default. After that each house edits its own copy.`);
  if (!t) return;
  try {
    const target = await resolveTargetSet(t);
    for (const r of eff) await addDoc(collection(db, "houses", t.houseId, "houseRules"), copyDoc(r, target));
    toast(`Copied ${eff.length} rule(s) to ${t.houseName}.`);
  } catch (e) { fail(e); }
}

/* ============================================================ house rules */

async function viewRule(id) {
  const r = state.rules.find((x) => x.id === id) || (await getDoc(hdoc("houseRules", id))).data();
  if (!r) return render(h("p", {}, "That house rule doesn't exist."));
  const admin = isHouseAdmin();
  const setId = r.rulesetId || defaultSetId();
  const base = r.replaces ? state.rules.find((x) => x.id === r.replaces) : null;
  const room = r.sourceRoom ? state.rooms.find((x) => x.id === r.sourceRoom) : null;
  const histBox = h("div", { class: "stack" }, h("p", { class: "muted small" }, "Loading history…"));
  render(h("div", { class: "stack" },
    h("a", { href: `#/sets/${setId}`, class: "small" }, `← ${rulesetName(setId)}`),
    h("div", { class: "panel stack" },
      h("div", { class: "spread" }, h("h1", {}, r.title),
        h("div", { class: "row" },
          admin ? h("a", { class: "btn", href: `#/rule/${id}/edit` }, "Edit") : null,
          admin && !isBuiltInSet(setId) && rulesetBase(setId) === "official" && r.status !== "archived" ? h("button", { onclick: () => mergeIntoDefault({ id, ...r }) }, "Merge into Default") : null,
          h("button", { onclick: () => copyRuleDialog(r) }, "Copy to another house"),
          admin ? h("button", { onclick: () => setArchived(id, r, r.status !== "archived") }, r.status === "archived" ? "Restore" : "Archive") : null)),
      h("div", { class: "row" },
        h("span", { class: setId === defaultSetId() ? "tag house" : "tag custom" }, `Set: ${rulesetName(setId)}`),
        (r.tags || []).map((x) => h("span", { class: "tag" }, x)), r.status === "archived" ? h("span", { class: "tag" }, "archived") : null),
      base ? h("p", { class: "small" }, "In this set it replaces the Default rule ", h("a", { href: `#/rule/${base.id}` }, base.title), ".") : null,
      h("div", { class: "house-box" }, h("div", { class: "pre" }, r.body)),
      h("div", {}, h("strong", {}, "Changes these pages: "), refLinks(r.refs) || h("span", { class: "muted" }, "none")),
      room ? h("div", { class: "small" }, "Decided in: ", h("a", { href: `#/rooms/${room.id}` }, room.title)) : null,
      r.copiedFrom ? h("div", { class: "small muted" }, `Copied from ${r.copiedFrom}.`) : null,
      h("p", { class: "muted small" }, `Version ${r.version || 1} · last changed ${fmtDateTime(r.updatedAt)} by ${r.updatedByName || "?"}${r.lastNote ? ` · ${r.lastNote}` : ""}`)),
    h("div", { class: "panel stack" }, h("h2", {}, "Earlier versions"), histBox)));
  const snap = await getDocs(hcol("houseRules", id, "history"));
  const versions = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (b.version || 0) - (a.version || 0));
  histBox.replaceChildren();
  append(histBox, versions.length ? versions.map((v) => h("div", { class: "history-entry stack" },
    h("div", { class: "spread" }, h("strong", {}, `Version ${v.version || "?"}: ${v.title}`),
      admin ? h("button", { onclick: async () => {
        if (!(await confirmBox("Restore this version?", `The current text goes into the history, and version ${v.version} becomes the current text again.`, "Restore"))) return;
        try { await saveHouseRule(id, { title: v.title, body: v.body, refs: v.refs || [], tags: v.tags || [], status: v.status || "active" }, `Restored version ${v.version}`); toast("Restored."); route(); }
        catch (e) { fail(e); }
      } }, "Restore") : null),
    h("div", { class: "muted small" }, `Replaced ${fmtDateTime(v.savedAt)} by ${v.savedByName || "?"}${v.note ? ` · ${v.note}` : ""}`),
    h("div", { class: "pre small" }, v.body)))
    : h("p", { class: "muted small" }, "No earlier versions."));
}

async function setArchived(id, r, archive) {
  try {
    await saveHouseRule(id, { ...r, status: archive ? "archived" : "active" }, archive ? "Archived" : "Restored from archive");
    toast(archive ? "Archived." : "Restored."); route();
  } catch (e) { fail(e); }
}

// Creates or updates a house rule in the current house and game. Updates copy the old version into history first.
async function saveHouseRule(id, data, note = "", extra = {}) {
  const clean = {
    title: String(data.title || "").trim().slice(0, 140) || "Untitled house rule",
    body: String(data.body || "").trim(),
    refs: data.refs || [],
    tags: (data.tags || []).map((x) => String(x).trim()).filter(Boolean).slice(0, 10),
    status: data.status || "active",
  };
  const now = serverTimestamp();
  const who = { updatedAt: now, updatedBy: uid(), updatedByName: myName() };
  if (!id) {
    return (await addDoc(hcol("houseRules"), {
      ...clean, rulesetId: data.rulesetId || defaultSetId(), replaces: data.replaces || null, ...extra,
      game: state.gameId, version: 1, createdAt: now, createdBy: uid(), createdByName: myName(), ...who, lastNote: note || "Created",
    })).id;
  }
  const ref = hdoc("houseRules", id);
  const cur = (await getDoc(ref)).data();
  const batch = writeBatch(db);
  batch.set(doc(hcol("houseRules", id, "history")), {
    version: cur.version || 1, title: cur.title, body: cur.body, refs: cur.refs || [], tags: cur.tags || [], status: cur.status || "active",
    rulesetId: cur.rulesetId || defaultSetId(), savedAt: now, savedBy: uid(), savedByName: myName(), note: note || "",
  });
  batch.update(ref, { ...clean, ...extra, version: (cur.version || 1) + 1, ...who, lastNote: note || "" });
  await batch.commit();
  return id;
}

async function viewRuleEdit(id, preset = null) {
  if (!isHouseAdmin()) return go("#/sets");
  const r = id ? (await getDoc(hdoc("houseRules", id))).data() : null;
  const params = parseRoute().params;
  const replaces = preset?.replaces ?? params.get("replaces") ?? r?.replaces ?? null;
  const base = replaces ? state.rules.find((x) => x.id === replaces) : null;
  const sets = rulesetsForGame();
  const setSel = h("select", { disabled: !!id || !!replaces }, sets.map((s) => h("option", { value: s.id }, s.name)));
  setSel.value = preset?.rulesetId || r?.rulesetId || params.get("set") || selectedSet();
  const title = h("input", { type: "text", maxlength: 140, value: preset?.title ?? r?.title ?? base?.title ?? "" });
  const body = h("textarea", { rows: 10, value: preset?.body ?? r?.body ?? base?.body ?? "" });
  const refs = h("input", { type: "text", value: refsToText(preset?.refs ?? r?.refs ?? base?.refs) || params.get("refs") || "", placeholder: refsHelp() });
  const tags = h("input", { type: "text", value: (preset?.tags ?? r?.tags ?? base?.tags ?? []).join(", "), placeholder: "e.g. Federation, Borg, Provisional" });
  const note = h("input", { type: "text", maxlength: 200, placeholder: "Why the change (optional)" });
  const refsPreview = h("div", { class: "small" });
  const upd = () => { refsPreview.replaceChildren(); append(refsPreview, refLinks(parseRefs(refs.value)) || h("span", { class: "muted" }, "No pages recognised yet.")); };
  refs.addEventListener("input", upd); upd();
  const back = preset?.back || (id ? `#/rule/${id}` : `#/sets/${setSel.value}`);
  render(h("div", { class: "stack" },
    h("a", { href: back, class: "small" }, "← Back"),
    h("form", { class: "panel stack", onsubmit: async (e) => {
      e.preventDefault();
      if (!title.value.trim() || !body.value.trim()) return toast("Give the house rule a title and text.", true);
      try {
        const newId = await saveHouseRule(id, {
          title: title.value, body: body.value, refs: parseRefs(refs.value), tags: tags.value.split(","),
          status: r?.status || "active", rulesetId: setSel.value, replaces,
        }, note.value.trim() || (replaces && !id ? `Changes "${base?.title}" in this set` : ""), preset?.extra || {});
        if (preset?.after) await preset.after(newId);
        toast("House rule saved.");
        go(preset?.back || `#/rule/${newId}`);
      } catch (err) { fail(err); }
    } },
      h("h1", {}, id ? "Edit house rule" : replaces ? `Change "${base?.title || "rule"}" in a custom set` : "New house rule"),
      base && !id ? h("p", { class: "muted small" }, "Default keeps its version. Games using this set follow your version instead.") : null,
      h("label", {}, "Rule set", setSel),
      h("label", {}, "Title", title),
      h("label", {}, "Our rule (this is what players follow)", body),
      h("label", {}, "Official pages it changes", refs), refsPreview,
      h("label", {}, "Tags, separated by commas", tags),
      id ? h("label", {}, "Change note", note) : null,
      h("div", { class: "row" }, h("button", { class: "house", type: "submit" }, "Save house rule")))));
}

/* ================================================================== rooms */

// Rooms: "prep" (preparing: people join, players and factions are set) → "live" (playing: the player list is locked) → "ended".
const isLive = (r) => r?.status === "live" || r?.status === "prep";   // open (not finished)
const isPrep = (r) => r?.status === "prep";
const inRoom = (r) => !!r && (r.hostUid === uid() || (r.participants || []).includes(uid()) || (r.guests || []).includes(uid()));
const canRun = (r) => isLive(r) && (isHouseAdmin() || inRoom(r));

function viewRoomList() {
  const live = state.rooms.filter(isLive);
  const past = state.rooms.filter((r) => !isLive(r));
  const roomRow = (r) => h("div", { class: "item spread" },
    h("div", { class: "stack-tight" },
      h("a", { class: "title", href: `#/rooms/${r.id}` }, r.title || "Game"),
      h("div", { class: "muted small" }, isLive(r) ? `${isPrep(r) ? "Preparing" : "Playing"} · host ${r.hostName || "?"} · ${isPrep(r) ? "opened" : "started"} ${fmtTime(r.startedAt)} · rules: ${rulesetName(r.rulesetId)}`
        : `${fmtDate(r.date)}${winnersText(r) === "draw" ? " · draw" : winnersText(r) ? ` · won by ${winnersText(r)}` : ""}`),
      (r.players || []).length ? h("div", { class: "small" }, (r.players || []).map((p) => (p.civ ? `${playerLabel(p)} (${p.civ})` : playerLabel(p))).join(", ")) : null),
    isLive(r) ? (inRoom(r) ? h("a", { class: "btn", href: `#/rooms/${r.id}` }, "Open") : needsApproval(r) ? h("a", { class: "btn", href: `#/rooms/${r.id}` }, "Ask to join") : h("button", { class: "primary", onclick: () => joinRoom(r) }, "Join")) : null);
  render(h("div", { class: "stack" },
    h("div", { class: "spread" }, h("h1", {}, `Game rooms: ${house().name}`), h("button", { class: "primary", onclick: () => newRoomDialog() }, "Open a game room")),
    h("p", { class: "muted" }, `${game().name}. One phone can run the whole table: the host adds players by name and nobody else has to log in. Members of ${house().name} can also join from their own phone.`),
    h("div", { class: "panel stack" }, h("h2", {}, "Open now"), live.length ? h("div", { class: "list" }, live.map(roomRow)) : h("p", { class: "muted" }, "No game running right now.")),
    h("div", { class: "panel stack" }, h("h2", {}, "Finished games"), past.length ? h("div", { class: "list" }, past.map(roomRow)) : h("p", { class: "muted" }, "None yet."))));
}

function winnersText(r) {
  if (r.result?.draw) return "draw";
  const ids = r.result?.winners || [];
  return (r.players || []).filter((p) => ids.includes(p.playerId)).map(playerLabel).join(" & ");
}

// A name typed into a game room: a member with an account keeps their own entry; anyone else is a temporary
// name that only lives in that game (and in Results once it's finished), never in the house's name list.
function roomPlayerFor(name) {
  const clean = name.trim().slice(0, 60);
  const member = state.players.find((x) => x.uid && x.name.toLowerCase() === clean.toLowerCase());
  return member ? { playerId: member.id, name: member.name } : { playerId: `t-${randomCode()}`, name: clean, temp: true };
}

async function playerFor(name, withUid = null) {
  const clean = name.trim().slice(0, 60);
  let p = withUid ? state.players.find((x) => x.uid === withUid) : null;
  p ||= state.players.find((x) => x.name.toLowerCase() === clean.toLowerCase() && (!withUid || !x.uid || x.uid === withUid));
  if (p) {
    if (withUid && !p.uid) { await updateDoc(hdoc("players", p.id), { uid: withUid }); p.uid = withUid; }
    return p;
  }
  const ref = await addDoc(hcol("players"), { name: clean, ...(withUid ? { uid: withUid } : {}), createdAt: serverTimestamp(), createdBy: uid() });
  const np = { id: ref.id, name: clean, ...(withUid ? { uid: withUid } : {}) };
  state.players.push(np);
  return np;
}

function setChooser() {
  const sel = h("select", {}, rulesetsForGame().map((s) => h("option", { value: s.id }, setLabel(s))),
    isHouseAdmin() ? [h("option", { disabled: true }, "──────────"),
      sourceList().map((x) => h("option", { value: `__new:${x.id}` }, `＋ New rule set from ${x.name}…`))] : null);
  sel.value = selectedSet();
  // "＋ New rule set" opens the dialog and selects the new set
  sel.addEventListener("change", async () => {
    if (!sel.value.startsWith("__new:")) return;
    const base = sel.value.slice(6);
    sel.value = selectedSet();
    const id = await newSetDialog(base, false);
    if (id) { const s2 = state.rulesets.find((x) => x.id === id) || { id, name: "New set" }; sel.prepend(h("option", { value: id }, setLabel(s2))); sel.value = id; }
  });
  return sel;
}
// Add-ons ticked when opening a room: this phone's saved choice, else the house default, else base game only.
function roomDefaultIds() {
  const owned = houseOwnedIds();
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(`roomAddons:${state.houseId}:${state.gameId}`) || "null"); } catch {}
  if (!Array.isArray(saved)) saved = house()?.roomDefaults?.[state.gameId];
  if (!Array.isArray(saved)) saved = [];
  return owned.filter((id) => compById(id)?.base || saved.includes(id));
}
async function saveRoomDefault(ids) {
  try { localStorage.setItem(`roomAddons:${state.houseId}:${state.gameId}`, JSON.stringify(ids)); } catch {}
  if (isHouseAdmin()) {
    try { localStorage.removeItem(`roomAddons:${state.houseId}:${state.gameId}`); } catch {}
    await updateDoc(doc(db, "houses", state.houseId), { [`roomDefaults.${state.gameId}`]: ids });
  }
}

// Gives players a random faction from the add-ons in play, each faction once.
// all=false: only players without one; all=true: deal everyone again. Returns how many got none.
function dealCivs(players, compIds, all) {
  const pool = civsInUse(compIds);
  const taken = all ? [] : players.filter((p) => !p.npc).map((p) => p.civ).filter(Boolean);
  const free = pool.filter((c) => !taken.includes(c));
  for (let i = free.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [free[i], free[j]] = [free[j], free[i]]; }
  let missing = 0;
  for (const p of players) {
    if (p.npc) continue;
    if (!all && p.civ) continue;
    if (free.length) p.civ = free.pop(); else { p.civ = all ? "" : p.civ; missing++; }
  }
  return missing;
}

async function createRoom(title, rulesetId, players = [], comps = roomDefaultIds(), extra = {}) {
  players = withNpcs(players, comps);
  return (await addDoc(hcol("rooms"), {
    ...extra,
    game: state.gameId, title, date: today(), status: "prep", rulesetId, guestCode: randomCode(), components: comps,
    hostUid: uid(), hostName: myName(), participants: [], guests: [], players, notes: "",
    startedAt: serverTimestamp(), createdAt: serverTimestamp(),
  })).id;
}

async function newRoomDialog() {
  // the game can still be changed here: the window reopens with that game's add-ons, rule sets and setups
  const gamePick = h("select", { "aria-label": "Game", onchange: async () => {
    gamePick.closest(".dialog-bg")?.remove();
    selectGame(gamePick.value, "#/rooms");
    await new Promise((r) => setTimeout(r, 700));   // let the new game's rule sets load
    newRoomDialog();
  } }, state.games.map((g) => h("option", { value: g.id }, g.name)));
  gamePick.value = state.gameId;
  const title = h("input", { type: "text", maxlength: 120, value: `${game().short || game().name} – ${fmtDate(new Date())}` });
  const sets = setChooser();
  const meToo = h("input", { type: "checkbox", checked: true });
  const randomCivs = h("input", { type: "checkbox", checked: localStorage.getItem("randomCivs") === "1" });
  const approval = h("input", { type: "checkbox" });
  const owned = houseOwnedIds();
  const comps = components().length ? componentChecklist(roomDefaultIds(), { only: owned }) : null;
  const remember = h("input", { type: "checkbox" });
  const id = await dialog("Open a game room", h("div", { class: "stack" },
    h("label", {}, "Game", gamePick),
    h("label", {}, "Name", title),
    h("label", {}, "House rules to use", sets),
    comps ? h("div", { class: "stack-tight" },
      h("span", { class: "small muted" }, "Add-ons in this game (tick what you're playing with)"), comps,
      h("label", { class: "row small" }, remember, h("span", {}, isHouseAdmin() ? "Use this choice as the default for new rooms in this house" : "Use this choice as my default on this phone"))) : null,
    h("label", { class: "row" }, meToo, h("span", {}, "I'm playing too (add me as a player)")),
    (game()?.civs?.length || components().length) ? h("label", { class: "row" }, randomCivs, h("span", {}, "Deal factions at random when the game starts (from the add-ons ticked above)")) : null,
    h("label", { class: "row" }, approval, h("span", {}, "Host approves who joins (members ask to join, you let them in)")),
    h("p", { class: "muted small" }, "You can add the other players inside the room.")), [
    { label: "Open room", class: "primary", run: async () => {
      try {
        const players = [];
        if (meToo.checked) { const me = await playerFor(myName(), uid()); players.push({ playerId: me.id, name: me.name, civ: "" }); }
        const chosen = comps ? comps.value() : houseOwnedIds();
        if (comps && remember.checked) await saveRoomDefault(chosen);
        try { localStorage.setItem("randomCivs", randomCivs.checked ? "1" : "0"); } catch {}
        const rid = await createRoom(title.value.trim() || game().name, sets.value, players, chosen, { randomCivs: randomCivs.checked, joinApproval: approval.checked });
        if (rid) playGameSound("room", rid);   // the game's theme, until this room is cancelled or finished
        return rid;
      } catch (e) { fail(e); return false; }
    } },
    { label: "Cancel", value: null }]);
  if (id) { setActiveRoom(id); go(`#/rooms/${id}`); }
}

async function joinRoom(r) {
  try {
    const answer = (r.invites || {})[uid()] ? { [`invites.${uid()}.status`]: "accepted", invitedUids: arrayRemove(uid()) } : {};
    if (isPrep(r)) {
      const me = await playerFor(myName(), uid());
      const players = [...(r.players || [])];
      if (!players.some((p) => p.playerId === me.id)) players.push({ playerId: me.id, name: me.name, civ: "" });
      // (if the Firebase rules don't know invitations yet, join the normal way)
      await updateDoc(hdoc("rooms", r.id), { participants: arrayUnion(uid()), players, ...answer })
        .catch((e) => (Object.keys(answer).length ? updateDoc(hdoc("rooms", r.id), { participants: arrayUnion(uid()), players }) : Promise.reject(e)));
    } else {
      // the game is already being played: follow it, without joining the (locked) player list
      await updateDoc(hdoc("rooms", r.id), { participants: arrayUnion(uid()), ...answer })
        .catch((e) => (Object.keys(answer).length ? updateDoc(hdoc("rooms", r.id), { participants: arrayUnion(uid()) }) : Promise.reject(e)));
    }
    setActiveRoom(r.id);
    toast("Joined."); go(`#/rooms/${r.id}`);
  } catch (e) { fail(e); }
}

async function viewRoom(id) {
  const box = h("div", { class: "stack" }, h("p", { class: "muted" }, "Loading…"));
  render(h("div", { class: "stack" }, isGuest() ? null : h("a", { href: "#/rooms", class: "small" }, "← All game rooms"), box));
  let room = null, decisions = [], photos = [];
  const draw = () => {
    if (document.querySelector(".dialog-bg")) return;
    const a = document.activeElement;
    if (a && box.contains(a) && ["INPUT", "TEXTAREA", "SELECT"].includes(a.tagName)) return;
    box.replaceChildren();
    if (!room) return append(box, h("p", {}, "That game room doesn't exist."));
    roomUi.redraw = () => { box.replaceChildren(); append(box, roomContent(room, decisions)); const pp = isPrep(room) ? null : photosPanel(room, photos); if (pp) box.append(pp); };
    append(box, roomContent(room, decisions));
    const pp = isPrep(room) ? null : photosPanel(room, photos);
    if (pp) box.append(pp);
  };
  state.viewSubs.push(onSnapshot(hdoc("rooms", id), (s) => {
    room = s.exists() ? { id, ...s.data() } : null;
    if (room && isLive(room) && inRoom(room) && state.activeRoomId !== id) setActiveRoom(id);
    draw();
  }, fail));
  state.viewSubs.push(onSnapshot(hcol("rooms", id, "photos"), (s) => {
    photos = s.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (toDate(a.createdAt)?.getTime() || 0) - (toDate(b.createdAt)?.getTime() || 0));
    draw();
  }, () => {}));
  state.viewSubs.push(onSnapshot(hcol("rooms", id, "decisions"), (s) => {
    decisions = s.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (toDate(a.createdAt)?.getTime() || 0) - (toDate(b.createdAt)?.getTime() || 0));
    draw();
  }, fail));
}

/* Setup sheet shown in a new room: how to set up the table and what each player starts with. */
function setupOptions(r) {
  const comps = Array.isArray(r.components) ? r.components : houseOwnedIds();
  const built = (game()?.setup?.boards || []).filter((b) => !b.component || comps.includes(b.component));
  const custom = (house()?.setups?.[state.gameId] || []).map((c, i) => ({ id: `custom-${i}`, name: `${c.name} (ours)`, steps: c.steps, custom: true, index: i }));
  return [...built, ...custom];
}
function setupPanel(r) {
  const su = game().setup;
  const run = canRun(r);
  const opts = setupOptions(r);
  const chosen = opts.find((o) => o.id === r.setupBoard) || opts[0];
  const det = h("details", { class: "setup", open: !r.setupDone });
  const sel = h("select", { "aria-label": "Table setup", disabled: !run, onchange: () => updateDoc(hdoc("rooms", r.id), { setupBoard: sel.value }).catch(fail) },
    opts.map((o) => h("option", { value: o.id }, o.name)));
  sel.value = chosen?.id || "";
  const steps = (o) => h("ol", { class: "setup-steps" }, (o.steps || []).map((x) => h("li", {}, x)));
  const players = (r.players || []).filter((p) => !p.npc);
  const sheet = players.map((p) => {
    const f = su.factions?.[p.civ];
    return h("div", { class: "setup-player" },
      p.civ ? avatar(p.civ, 30) : null, " ", h("strong", {}, playerLabel(p)), p.civ ? h("span", { class: "muted" }, ` · ${p.civ}`) : h("span", { class: "muted small" }, " · no faction yet"),
      p.color ? h("span", { class: "muted small" }, ` · ${p.color}`) : null,
      f ? h("ul", { class: "small" },
        f.commands != null ? h("li", {}, `${f.commands} Commands · Warp Speed ${f.warp} · ${f.ascendancy || 1} Ascendancy`) : null,
        f.advancement ? h("li", {}, `Starting Advancement: ${f.advancement}`) : null,
        (f.items || []).map((n) => h("li", {}, n)),
        (f.notes || []).map((n) => h("li", {}, n)), f.refs?.length ? h("li", {}, refLinks(f.refs)) : null) : null);
  });
  append(det, [
    h("summary", {}, h("h2", { class: "inline" }, "Setup"), r.setupDone ? h("span", { class: "muted small" }, " · done (tap to show)") : null),
    h("div", { class: "stack" },
      h("div", { class: "stack-tight" },
        h("h3", {}, "Table setup"),
        h("div", { class: "row" }, sel,
          run && isHouseAdmin() ? h("button", { class: "small-btn", onclick: () => customSetupDialog() }, "＋ Our own setup") : null,
          chosen?.custom && isHouseAdmin() ? h("button", { class: "small-btn danger", onclick: () => deleteCustomSetup(chosen.index) }, "Delete this setup") : null),
        steps(chosen && (chosen.id === "standard" || chosen.custom) ? chosen : (su.boards || [])[0] || { steps: [] }),
        chosen && chosen.id !== "standard" && !chosen.custom ? [h("p", { class: "small muted" }, `Then, for ${chosen.name}:`), steps(chosen)] : null,
        chosen?.refs ? refLinks(chosen.refs) : null),
      h("div", { class: "stack-tight" },
        h("h3", {}, su.everyone?.title || "Everyone starts with"),
        h("ul", { class: "small" }, (su.everyone?.items || []).map((x) => h("li", {}, x))), refLinks(su.everyone?.refs)),
      h("div", { class: "stack-tight" },
        h("h3", {}, "Each player"),
        players.length ? sheet : h("p", { class: "muted small" }, "Add players (and their factions) to see what each one starts with."),
        players.some((p) => !p.civ) && run ? h("div", {}, h("button", { class: "small-btn", onclick: () => playersDialog(r) }, "Set factions")) : null),
      run ? h("div", {}, h("button", { onclick: () => updateDoc(hdoc("rooms", r.id), { setupDone: !r.setupDone }).catch(fail) }, r.setupDone ? "Show setup again" : "Setup done, hide this")) : null)]);
  return det;
}
async function customSetupDialog() {
  const name = h("input", { type: "text", maxlength: 60, placeholder: "e.g. Small table, 4 players" });
  const text = h("textarea", { rows: 8, placeholder: "One step per line" });
  const ok = await dialog("Our own galaxy setup", h("div", { class: "stack" },
    h("p", { class: "small muted" }, "Saved for this house and game. It shows up in the setup list of every new room."),
    h("label", {}, "Name", name), h("label", {}, "Steps", text)), [
    { label: "Save", class: "primary", run: async () => {
      const steps = text.value.split("\n").map((x) => x.trim()).filter(Boolean);
      if (!name.value.trim() || !steps.length) { toast("Give it a name and at least one step."); return false; }
      const list = [...(house().setups?.[state.gameId] || []), { name: name.value.trim(), steps }];
      try { await updateDoc(doc(db, "houses", state.houseId), { [`setups.${state.gameId}`]: list }); return true; } catch (e) { fail(e); return false; }
    } },
    { label: "Cancel", value: null }]);
  if (ok) toast("Setup saved.");
}
async function deleteCustomSetup(i) {
  if (!(await confirmBox("Delete this setup?", "Rooms that used it fall back to the standard setup.", "Delete", true))) return;
  const list = [...(house().setups?.[state.gameId] || [])]; list.splice(i, 1);
  updateDoc(doc(db, "houses", state.houseId), { [`setups.${state.gameId}`]: list }).catch(fail);
}

// The room page: a header (state, rules, add-ons, Start / End game), then tabs.
// Preparing: Players (invite + list) · Table setup. Live: Rules · Decisions · Players · Table setup.
const roomUi = { tab: {}, redraw: null };
function roomContent(r, decisions) {
  const live = isLive(r), prep = isPrep(r);
  const run = canRun(r);
  const host = r.hostUid === uid() || isHouseAdmin();
  const open = decisions.filter((d) => WAITING.includes(d.status)).length;
  const tabs = prep ? [["players", "Players"], ["setup", "Table setup"], ["decisions", `Decisions${decisions.length ? ` (${decisions.length})` : ""}`]]
    : live ? [...(isDarts() ? [["scoreboard", "🎯 Scoreboard"]] : []), ["rules", "Rules"], ["decisions", `Decisions${decisions.length ? ` (${decisions.length})` : ""}`], ["players", "Players"], ["setup", "Table setup"]]
    : [["players", "Players"], ["decisions", `Decisions${decisions.length ? ` (${decisions.length})` : ""}`]];
  let tab = roomUi.tab[r.id];
  if (!tabs.some(([k]) => k === tab)) tab = prep ? "players" : live ? (isDarts() ? "scoreboard" : "rules") : "players";
  const pick = (k) => { roomUi.tab[r.id] = k; roomUi.redraw?.(); };
  const searchIn = h("input", { type: "search", placeholder: "Search the rules (a word or a whole question)", "aria-label": "Search the rules" });
  const doSearch = () => { const q = searchIn.value.trim(); setActiveRoom(r.id); go(`#/rules?q=${encodeURIComponent(q)}`); };
  searchIn.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); doSearch(); } });
  const body = {
    scoreboard: () => h("div", { class: "stack" },
      h("p", {}, "Keep score on this phone. The room's players are already filled in; pick the game (cut-throat, cricket, 501…) and the order, then Start. Every finished game is saved to Results."),
      h("div", {}, h("a", { class: "btn primary big", href: `#/darts?room=${r.id}`, onclick: () => setActiveRoom(r.id) }, "🎯 Open the scoreboard"))),
    players: () => prep ? prepPanel(r) : [playersBlock(r),
      live && isHouseAdmin() && !isGuest() ? h("div", {}, h("button", { class: "link small", onclick: () => playersDialog(r) }, "Edit players (house admin)")) : null,
      live && run && !isGuest() ? guestLinkBlock(r) : null],
    setup: () => game()?.setup ? setupPanel(r) : h("p", { class: "muted small" }, "This game has no setup sheet."),
    rules: () => h("div", { class: "stack" },
      h("div", { class: "row" }, h("div", { class: "grow" }, searchIn), h("button", { class: "primary", onclick: doSearch }, "Search")),
      h("div", { class: "row" },
        h("a", { class: "btn", href: "#/rules", onclick: () => setActiveRoom(r.id) }, "📖 Browse the rules"),
        AI_ENABLED ? h("a", { class: "btn", href: "#/ask", onclick: () => setActiveRoom(r.id) }, "✨ Ask the AI") : null,
        isGuest() ? null : h("a", { class: "btn", href: `#/sets/${r.rulesetId || defaultSetId()}`, onclick: () => setActiveRoom(r.id) }, `House rules: ${rulesetName(r.rulesetId)}`)),
      h("p", { class: "muted small" }, "Anything you open from here has a “← Back to the game” bar at the top.")),
    decisions: () => h("div", { class: "stack" },
      run ? h("div", {}, h("button", { onclick: () => logDecisionDialog(r) }, "＋ Log a decision")) : null,
      open ? h("span", { class: "tag later" }, `${open} to decide after the game`) : null,
      decisions.length ? decisions.map((d) => decisionCard(r, d)) : h("p", { class: "muted small" }, live ? "Nothing decided yet. When a rules question comes up, log what you agreed here." : "No decisions in this game.")),
  };
  return [
    h("div", { class: "panel stack" },
      h("div", { class: "spread" }, h("h1", {}, r.title),
        h("span", { class: `tag ${prep ? "later" : live ? "live" : ""}` }, prep ? "preparing" : live ? "live" : `finished ${fmtDate(r.endedAt || r.date)}`)),
      h("div", { class: "muted small" }, `${game()?.name || ""} · ${house().name} · host ${r.hostName || "?"} · ${prep ? "opened" : "started"} ${fmtDateTime(r.startedAt)}`),
      h("div", { class: "small" }, "Rules: ", isGuest() ? rulesetName(r.rulesetId) : h("a", { href: `#/sets/${r.rulesetId || defaultSetId()}` }, rulesetName(r.rulesetId)),
        altComp() ? h("span", { class: "muted" }, ` (built on ${sourceName(rulesetBase(r.rulesetId || defaultSetId()))})`) : null),
      Array.isArray(r.components) && components().length ? h("div", { class: "small" }, "Add-ons: ", componentNames(r.components).join(", ") || "base game only") : null,
      live && !inRoom(r) && !isGuest() ? h("div", {}, needsApproval(r)
        ? ((r.joinRequests || {})[uid()]?.status === "pending" ? h("span", { class: "tag later" }, "Asked to join · waiting for the host")
          : (r.joinRequests || {})[uid()]?.status === "declined" ? h("span", { class: "muted small" }, "The host said no this time.")
          : h("button", { class: "primary", onclick: () => askToJoin(r) }, "Ask to join"))
        : h("button", { class: "primary", onclick: () => joinRoom(r) }, prep ? "Join this game" : "Follow this game")) : null,
      prep && host && run && !isGuest() ? h("div", { class: "row" }, h("button", { class: "primary big", onclick: () => startGame(r) }, "▶ Start game"),
        isHouseAdmin() ? h("button", { class: "danger", onclick: () => deleteRoom(r) }, "Cancel this room") : null) : null,
      prep && !host && run ? h("p", { class: "muted small" }, `${r.hostName || "The host"} starts the game when everyone's in.`) : null,
      live && !prep && run && !isGuest() ? h("div", { class: "row" }, h("span", { class: "grow" }), h("button", { onclick: () => endGameDialog(r, open) }, "🏁 End game")) : null,
      !live && isGuest() ? h("p", { class: "muted" }, "This game has ended. Thanks for playing!") : null,
      !live && r.result ? resultBlock(r) : null,
      !live && isHouseAdmin() ? h("div", { class: "row" },
        h("button", { onclick: () => endGameDialog(r, open, true) }, "Edit result"),
        h("button", { onclick: () => updateDoc(hdoc("rooms", r.id), { status: "live" }).then(() => toast("Room reopened.")).catch(fail) }, "Reopen room"),
        h("button", { class: "danger", onclick: () => deleteRoom(r) }, "Delete room")) : null),
    h("div", { class: "room-tabs", role: "tablist" }, tabs.map(([k, label]) => h("button", { role: "tab", "aria-selected": String(k === tab), class: "room-tab" + (k === tab ? " on" : ""), onclick: () => pick(k) }, label))),
    h("div", { class: "panel stack" }, body[tab]()),
  ];
}

function guestLinkBlock(r) {
  const link = `${location.origin}${location.pathname}#/guest/${state.houseId}/${r.id}?c=${r.guestCode || ""}`;
  return h("details", { class: "guest-link" },
    h("summary", {}, "Invite guests without an account"),
    h("div", { class: "stack" },
      h("p", { class: "small muted" }, "Anyone with this link can type a name and follow this game on their own phone: read the rules and log decisions. They appear as \"Name (Guest Account)\" and their wins aren't counted. The link stops working when the game ends."),
      h("div", { class: "row" }, h("input", { type: "text", readonly: true, value: link, class: "grow", onfocus: (e) => e.target.select() }),
        h("button", { onclick: () => navigator.clipboard?.writeText(link).then(() => toast("Guest link copied.")).catch(() => toast("Copy the link by hand.")) }, "Copy")),
      h("button", { class: "link", onclick: () => updateDoc(hdoc("rooms", r.id), { guestCode: randomCode() }).then(() => toast("New guest link made. The old one no longer works.")).catch(fail) }, "Make a new guest link")));
}

/* Faction avatars: a picture the app admin uploaded for that faction, or else a badge drawn by the app. */
const avatarCache = { gid: null, map: {} };
async function loadAvatars() {
  if (avatarCache.gid === state.gameId) return;
  avatarCache.gid = state.gameId; avatarCache.map = {};
  try {
    const s = await getDocs(query(collection(db, "avatars"), where("game", "==", state.gameId)));
    s.docs.forEach((d) => { avatarCache.map[d.data().name] = d.data().data; });
  } catch { /* none yet */ }
}
const PALETTE = ["#4F8EF7", "#E5534B", "#3FB97F", "#E8A33D", "#A371F7", "#2BB3C0", "#D16BA5", "#8C9A3B", "#C9713D", "#6E7BD9", "#3E9E5A", "#B5494F"];
function avatarColor(name) {
  const set = game()?.civColors?.[name];
  if (set) return set;
  let h2 = 0; for (const ch of name) h2 = (h2 * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h2 % PALETTE.length];
}
function initials(name) {
  const words = name.replace(/[()]/g, "").split(/\s+/).filter((w) => w && !/^(the|of|and|i|z|w|ród|plemię)$/i.test(w));
  const pick = words.length > 1 && /^(United|Star|Empire|Union|Confederacy|Alliance|Hegemony|Assembly|Command|Republic|Syndicate)$/i.test(words[0]) ? words.slice(1) : words;
  return (pick.slice(0, 2).map((w) => w[0]).join("") || "?").toUpperCase();
}
function avatar(name, size = 28) {
  if (!name) return null;
  const pic = avatarCache.map[name];
  if (pic) return h("img", { class: "avatar", src: pic, alt: name, title: name, width: size, height: size });
  const el = h("span", { class: "avatar badge", title: name, style: `width:${size}px;height:${size}px;font-size:${Math.round(size * 0.4)}px;background:${avatarColor(name)}` }, initials(name));
  return el;
}

// What each rulebook says about who goes first (shown under the turn order while preparing).
const FIRST_PLAYER_HINT = {
  "star-trek-ascendancy": ["Rulebook (core p.11): everyone draws a Turn Order card, lowest number takes the Turn Order marker. Then play goes around the table.", "rotate"],
  sta: ["Rulebook (core p.11): everyone draws a Turn Order card, lowest number takes the Turn Order marker. Then play goes around the table.", "rotate"],
  "dune-imperium": ["Instrukcja (s. 5): wylosujcie, kto zaczyna (znacznik pierwszego gracza). Dalej zgodnie z ruchem wskazówek zegara.", "rotate"],
  "dune-uprising": ["Instrukcja (s. 5): zaczyna gracz, który wylosuje kartę celu z symbolem pierwszego gracza. Dalej zgodnie z ruchem wskazówek zegara.", "rotate"],
  revive: ["Instrukcja (s. 6): pierwszego gracza wyłońcie losowo (albo dowolnie).", "rotate"],
  waterdeep: ["Instrukcja (s. 7): zaczyna gracz, który ostatnio odwiedził inne miasto. Złoto na start: 4, 5, 6… w kolejności gry.", "choose"],
  darts: ["Rules (p.2): bull-off (closest to the bull starts) or a random order.", "shuffle"],
};
const ordinal = (n) => `${n}${["th", "st", "nd", "rd"][(n % 100 >= 11 && n % 100 <= 13) ? 0 : n % 10] || "th"}`;
function shuffled(list) { return list.map((x) => [Math.random(), x]).sort((a, b) => a[0] - b[0]).map((x) => x[1]); }

/* Preparing a room: invite link, the player list (the host edits it here, saves straight away), table setup, Start. */
function prepPanel(r) {
  const run = canRun(r) && !isGuest();
  const host = r.hostUid === uid() || isHouseAdmin();
  const roomComps = Array.isArray(r.components) ? r.components : houseOwnedIds();
  const civs = civsInUse(roomComps);
  const colors = game()?.colors || [];
  const save = (players) => updateDoc(hdoc("rooms", r.id), { players }).catch(fail);
  const current = () => (state.rooms.find((x) => x.id === r.id)?.players || r.players || []).map((p) => ({ ...p }));
  const link = `${location.origin}${location.pathname}#/guest/${state.houseId}/${r.id}?c=${r.guestCode || ""}`;
  const ps = r.players || [];
  const joined = (p) => p.guest || (p.playerId && state.players.find((x) => x.id === p.playerId)?.uid && ((r.participants || []).includes(state.players.find((x) => x.id === p.playerId).uid) || r.hostUid === state.players.find((x) => x.id === p.playerId).uid));
  // The list order is the turn order (seating). NPCs stay at the end.
  const humans = () => current().filter((p) => !p.npc), npcs = () => current().filter((p) => p.npc);
  const saveOrder = (hs) => save([...hs, ...npcs()]);
  const move = (i, d) => { const hs = humans(); const j = i + d; if (j < 0 || j >= hs.length) return; [hs[i], hs[j]] = [hs[j], hs[i]]; saveOrder(hs); };
  const humanIndex = (p) => ps.filter((x) => !x.npc).indexOf(p);
  const rowFor = (p, i) => {
    if (p.npc) return h("div", { class: "prep-row" }, avatar(p.name, 30), h("div", { class: "grow" }, h("strong", {}, playerLabel(p)), h("div", { class: "muted small" }, "Played by the game")));
    const k = humanIndex(p), nH = ps.filter((x) => !x.npc).length;
    const civSel = civs.length ? h("select", { "aria-label": "Faction", disabled: !run, onchange: (e) => { const list = current(); list[i].civ = e.target.value; save(list); } },
      h("option", { value: "" }, "Faction…"), civs.map((c) => h("option", { value: c, disabled: ps.some((x, j) => j !== i && x.civ === c) }, c))) : null;
    if (civSel) civSel.value = p.civ || "";
    const colSel = colors.length ? h("select", { "aria-label": "Colour", disabled: !run, onchange: (e) => { const list = current(); list[i].color = e.target.value; save(list); } },
      h("option", { value: "" }, "Colour…"), colors.map((c) => h("option", { value: c, disabled: ps.some((x, j) => j !== i && x.color === c) }, c))) : null;
    if (colSel) colSel.value = p.color || "";
    return h("div", { class: "prep-row" },
      h("span", { class: "order-no" + (k === 0 ? " first" : ""), title: k === 0 ? "Goes first" : `${ordinal(k + 1)} in turn order` }, k === 0 ? "1st" : ordinal(k + 1)),
      avatar(p.civ || p.name, 30),
      h("div", { class: "grow" }, h("strong", {}, playerLabel(p)), h("div", { class: "muted small" }, joined(p) ? "✓ joined on their phone" : p.temp ? "added by name (just for this game)" : "added by name")),
      civSel, colSel,
      run && nH > 1 ? h("span", { class: "row order-btns" },
        h("button", { class: "small-btn", "aria-label": `Move ${p.name} up`, disabled: k === 0, onclick: () => move(k, -1) }, "↑"),
        h("button", { class: "small-btn", "aria-label": `Move ${p.name} down`, disabled: k === nH - 1, onclick: () => move(k, 1) }, "↓")) : null,
      run ? h("button", { class: "small-btn danger", "aria-label": `Remove ${p.name}`, onclick: () => { const list = current(); list.splice(i, 1); save(list); } }, "✕") : null);
  };
  const hint = FIRST_PLAYER_HINT[state.gameId];
  const nHumans = ps.filter((p) => !p.npc).length;
  const orderTools = run && nHumans > 1 ? h("div", { class: "stack-tight" },
    h("div", { class: "row" },
      h("button", { class: hint?.[1] === "rotate" ? "primary" : "", onclick: () => { const hs = humans(); const k = Math.floor(Math.random() * hs.length); saveOrder([...hs.slice(k), ...hs.slice(0, k)]); toast(`${hs[k].name} goes first.`); } }, "🎲 Random first player"),
      h("button", { onclick: () => { const hs = humans(); saveOrder([hs[0], ...shuffled(hs.slice(1))]); } }, `Keep ${humans()[0]?.name || "#1"} first, shuffle the rest`),
      h("button", { onclick: () => saveOrder(shuffled(humans())) }, "Shuffle everyone")),
    h("p", { class: "muted small" }, "The list is the turn order (and seating, going around the table). “Random first player” keeps the seating and only picks who starts.", hint ? h("br") : null, hint ? hint[0] : null)) : null;
  const roster = h("datalist", { id: "prep-roster" }, state.players.filter((x) => x.uid && !ps.some((p) => p.playerId === x.id)).map((x) => h("option", { value: x.name })));
  const name = h("input", { type: "text", maxlength: 60, list: "prep-roster", placeholder: "Add a player by name", "aria-label": "Player name" });
  const add = async () => {
    const n = name.value.trim(); if (!n) return;
    try {
      const p = roomPlayerFor(n);
      const list = current();
      if (list.some((x) => x.playerId === p.playerId || (!x.npc && x.name.toLowerCase() === p.name.toLowerCase()))) return toast(`${p.name} is already in this game.`);
      list.push({ ...p, civ: "" });
      name.value = "";
      await save(list);
    } catch (e) { fail(e); }
  };
  name.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); add(); } });
  // invite members of the house: they get a message in their app with Join / No thanks
  const inRoomUid = (u) => r.hostUid === u || (r.participants || []).includes(u) || ps.some((p) => p.playerId && state.players.find((x) => x.id === p.playerId)?.uid === u);
  const members = Object.entries(house()?.members || {}).filter(([u]) => u !== uid() && !inRoomUid(u)).sort((a, b) => (a[1].name || "").localeCompare(b[1].name || ""));
  const invite = (u, m) => updateDoc(hdoc("rooms", r.id), { [`invites.${u}`]: { status: "pending", name: m.name || "", byName: myName(), at: Date.now() }, invitedUids: arrayUnion(u) })
    .then(() => toast(`Invitation sent to ${m.name || "them"}.`)).catch(fail);
  const requests = Object.entries(r.joinRequests || {}).filter(([u, q]) => q.status === "pending" && !inRoomUid(u));
  const letIn = (u, q) => updateDoc(hdoc("rooms", r.id), { [`joinRequests.${u}.status`]: "approved", [`invites.${u}`]: { status: "pending", name: q.name || "", byName: myName(), at: Date.now(), approved: true }, invitedUids: arrayUnion(u) })
    .then(() => toast(`${q.name || "They"} can come in.`)).catch(fail);
  const requestList = run && requests.length ? h("div", { class: "stack-tight request-list" },
    h("strong", { class: "small" }, "Asking to join"),
    requests.map(([u, q]) => h("div", { class: "prep-row" }, h("span", { class: "grow" }, q.name || "?"),
      h("button", { class: "small-btn primary", onclick: () => letIn(u, q) }, "Let in"),
      h("button", { class: "small-btn", onclick: () => updateDoc(hdoc("rooms", r.id), { [`joinRequests.${u}.status`]: "declined" }).catch(fail) }, "No")))) : null;
  const approvalToggle = run && (r.hostUid === uid() || isHouseAdmin()) ? h("label", { class: "row small" },
    h("input", { type: "checkbox", checked: !!r.joinApproval, onchange: (e) => updateDoc(hdoc("rooms", r.id), { joinApproval: e.target.checked }).catch(fail) }),
    h("span", {}, "Host approves who joins (otherwise members of the house can join straight away)")) : null;
  const inviteList = INVITES_ON && run && members.length ? h("div", { class: "stack-tight" },
    h("strong", { class: "small" }, `Invite from ${house().name}`),
    members.map(([u, m]) => {
      const st = (r.invites || {})[u]?.status;
      return h("div", { class: "prep-row" },
        h("span", { class: "grow" }, m.name || "?", st ? h("span", { class: `muted small invite-${st}` }, st === "pending" ? " · invited, waiting…" : st === "declined" ? " · said no" : st === "accepted" ? " · joined" : "") : null),
        h("button", { class: "small-btn", onclick: () => invite(u, m) }, st === "pending" ? "Remind" : st === "declined" ? "Invite again" : "Invite"));
    })) : null;
  return h("div", { class: "stack prep" },
    run ? h("div", { class: "panel-inner stack" },
      h("h2", {}, "1 · Invite people without an account"),
      h("p", { class: "small muted" }, `Members of ${house().name} don't need this: they see the game under Game rooms and tap Join. For anyone without an account: send them this link, they type a name and they're in. Or just add people by name below.`),
      h("div", { class: "row" }, h("input", { type: "text", readonly: true, value: link, class: "grow", "aria-label": "Invite link", onfocus: (e) => e.target.select() }),
        h("button", { onclick: () => navigator.clipboard?.writeText(link).then(() => toast("Link copied.")).catch(() => toast("Copy the link by hand.")) }, "Copy"),
        navigator.share ? h("button", { onclick: () => navigator.share({ title: r.title, text: `Join our game: ${r.title}`, url: link }).catch(() => {}) }, "Share") : null)) : null,
    h("div", { class: "panel-inner stack" },
      h("div", { class: "spread" }, h("h2", {}, `${run ? "2 · " : ""}Players (${ps.filter((p) => !p.npc).length})`), h("span", { class: "muted small" }, run ? "Waiting for people to join…" : "")),
      ps.length ? h("div", { class: "stack-tight" }, ps.map(rowFor)) : h("p", { class: "muted small" }, "Nobody yet."),
      run ? [roster, h("div", { class: "row" }, h("div", { class: "grow" }, name), h("button", { onclick: add }, "Add"))] : null,
      requestList,
      inviteList,
      approvalToggle,
      INVITES_ON && run && !members.length ? h("p", { class: "muted small" }, `Nobody else from ${house().name} to invite yet. Members join the house with the house invite link (`,
        h("a", { href: "#/house" }, "House page"), "); after that they show up here with an Invite button.") : null,
      orderTools,
      run && civs.length && ps.some((p) => !p.npc) ? h("div", { class: "stack-tight" }, h("div", { class: "row" },
        h("button", { onclick: () => { const list = current(); if (dealCivs(list, roomComps, true)) toast("Not enough factions for everyone."); save(list); } }, "🎲 Random factions for everyone"),
        h("button", { onclick: () => { const list = current(); if (dealCivs(list, roomComps, false)) toast("Not enough factions left."); save(list); } }, "🎲 Random factions for the rest")),
        h("p", { class: "muted small" }, "“For the rest” keeps any faction you've already picked (for example one player chooses, the others get random ones).")) : null),
  );
}

async function startGame(r) {
  const roomComps = Array.isArray(r.components) ? r.components : houseOwnedIds();
  const civs = civsInUse(roomComps);
  const current = () => (state.rooms.find((x) => x.id === r.id)?.players || r.players || []).map((p) => ({ ...p }));
    const list = current().filter((p) => !p.npc);
    if (!list.length && !(await confirmBox("Start without players?", "Nobody is on the player list, so no winner can be recorded.", "Start anyway"))) return;
    const noCiv = civs.length && !r.randomCivs ? list.filter((p) => !p.civ).map((p) => p.name) : [];
    if (noCiv.length && !(await confirmBox("Start without factions?", `${noCiv.join(", ")} ${noCiv.length > 1 ? "have" : "has"} no faction yet.`, "Start anyway"))) return;
    if (!(await confirmBox("Start the game?", "The player list is locked once the game starts. People can still open the link to follow the game.", "Start game"))) return;
    try {
      const players = current();
      if (r.randomCivs && civs.length) dealCivs(players, roomComps, false);  // anyone still without a faction gets one
      roomUi.tab[r.id] = isDarts() ? "scoreboard" : "rules";
      playGameSound("start", r.id);
      await updateDoc(hdoc("rooms", r.id), { status: "live", startedAt: serverTimestamp(), players });
      toast("Game started. Have fun!");
    } catch (e) { fail(e); }
}

function playersBlock(r) {
  const ps = r.players || [];
  if (!ps.length) return h("p", { class: "muted small" }, "No players added yet.");
  let n = 0;
  return h("div", { class: "stack-tight" }, h("h2", {}, `Players (${ps.filter((p) => !p.npc).length})`), ps.map((p) => h("div", { class: "prep-row" + ((r.result?.winners || []).includes(p.playerId) ? " winner" : "") },
    p.npc ? h("span", { class: "order-no" }, "NPC") : (n++, h("span", { class: "order-no" + (n === 1 ? " first" : "") }, n === 1 ? "1st" : ordinal(n))),
    avatar(p.civ || p.name, 30),
    h("div", { class: "grow" }, h("strong", {}, (r.result?.winners || []).includes(p.playerId) ? "🏆 " : "", playerLabel(p)),
      h("div", { class: "muted small" }, [p.civ, p.color, p.npc ? "played by the game" : null].filter(Boolean).join(" · "))),
    r.result?.scores?.[p.playerId] ? h("strong", {}, r.result.scores[p.playerId]) : null)));
}
function resultBlock(r) {
  const w = winnersText(r);
  return h("div", { class: "result-box" },
    h("strong", {}, w === "draw" ? "Draw: nobody won" : w ? `Winner: ${w}` : "No winner recorded"),
    r.result?.how ? h("span", { class: "muted" }, ` · ${r.result.how}`) : null,
    r.result?.note ? h("div", { class: "small pre" }, r.result.note) : null);
}

async function playersDialog(r) {
  const roomComps = Array.isArray(r.components) ? r.components : houseOwnedIds();
  const list = withNpcs((r.players || []).map((p) => ({ ...p })), roomComps);
  const civList = h("datalist", { id: "civ-options" }, civsInUse(roomComps).map((c) => h("option", { value: c })));
  const rosterList = h("datalist", { id: "roster-options" }, state.players.filter((p) => p.uid).map((p) => h("option", { value: p.name })));
  const rows = h("div", { class: "stack" });
  const drawRows = () => {
    rows.replaceChildren();
    append(rows, list.length ? list.map((p, i) => {
      if (p.npc) return h("div", { class: "row" }, h("strong", { class: "grow" }, playerLabel(p)), h("span", { class: "grow muted small" }, "Played by the game (comes with the add-on)"));
      const civ = h("input", { type: "text", value: p.civ || "", list: "civ-options", placeholder: "Civilization / faction", oninput: () => (p.civ = civ.value.trim()) });
      const colors = game()?.colors || [];
      const color = colors.length ? h("select", { "aria-label": "Colour", onchange: () => (p.color = color.value) },
        h("option", { value: "" }, "Colour…"), colors.map((c) => h("option", { value: c, disabled: list.some((x) => x !== p && x.color === c) }, c))) : null;
      if (color) color.value = p.color || "";
      return h("div", { class: "row" }, h("strong", { class: "grow" }, playerLabel(p)),
        (game()?.civs || []).length || components().length ? h("div", { class: "grow" }, civ) : null, color,
        h("button", { class: "danger", type: "button", onclick: () => { list.splice(i, 1); drawRows(); } }, "Remove"));
    }) : h("p", { class: "muted small" }, "No players yet."));
  };
  const newName = h("input", { type: "text", maxlength: 60, list: "roster-options", placeholder: "Name (pick or type a new one)" });
  const newCiv = h("input", { type: "text", list: "civ-options", placeholder: "Civilization / faction" });
  const add = async () => {
    const n = newName.value.trim();
    if (!n) return;
    try {
      const p = roomPlayerFor(n);
      if (list.some((x) => x.playerId === p.playerId || (!x.npc && x.name.toLowerCase() === p.name.toLowerCase()))) return toast(`${p.name} is already in this game.`);
      const entry = { ...p, civ: newCiv.value.trim() };
      list.push(entry);
      newName.value = ""; newCiv.value = ""; drawRows(); newName.focus();
    } catch (e) { fail(e); }
  };
  newName.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); add(); } });
  drawRows();
  await dialog("Players", h("div", { class: "stack" }, civList, rosterList, rows,
    civsInUse(roomComps).length ? h("div", { class: "row" },
      h("button", { type: "button", onclick: () => { if (!list.length) return toast("Add players first."); if (dealCivs(list, roomComps, true)) toast("Not enough factions for everyone."); drawRows(); } }, "🎲 Deal factions at random"),
      h("button", { type: "button", class: "link small", onclick: () => { dealCivs(list, roomComps, false); drawRows(); } }, "Only fill the empty ones")) : null,
    r.randomCivs ? h("p", { class: "muted small" }, "This room deals factions at random: new players get one automatically.") : null,
    h("h3", {}, "Add a player"),
    h("div", { class: "row" }, h("div", { class: "grow" }, newName), h("div", { class: "grow" }, newCiv), h("button", { type: "button", onclick: add }, "Add")),
    h("p", { class: "muted small" }, "Players don't need an account. A typed name is only kept for this game and its result.")), [
    { label: "Save players", class: "primary", run: async () => {
      if (newName.value.trim()) await add();
      try { await updateDoc(hdoc("rooms", r.id), { players: list }); toast("Players saved."); return true; } catch (e) { fail(e); return false; }
    } },
    { label: "Cancel", value: null }]);
}

async function endGameDialog(r, openCount, editing = false) {
  const ps = r.players || [];
  const res = r.result || {};
  const rows = ps.map((p) => ({
    p,
    win: h("input", { type: "checkbox", checked: (res.winners || []).includes(p.playerId) }),
    score: h("input", { type: "text", maxlength: 20, value: res.scores?.[p.playerId] ?? "", placeholder: "Score (optional)" }),
  }));
  const howOpts = victoryOptions(Array.isArray(r.components) ? r.components : houseOwnedIds());
  const how = howOpts.length ? h("select", {}, h("option", { value: "" }, "How did they win? (optional)"), howOpts.map((v) => h("option", { value: v }, v)))
    : h("input", { type: "text", maxlength: 60, placeholder: "How did they win? (optional)" });
  how.value = res.how || "";
  const note = h("textarea", { rows: 2, value: res.note || "", placeholder: "Anything to remember about this game (optional)" });
  const draw = h("input", { type: "checkbox", checked: !!res.draw, onchange: () => rows.forEach((x) => { x.win.disabled = draw.checked; if (draw.checked) x.win.checked = false; }) });
  rows.forEach((x) => { x.win.disabled = draw.checked; });
  const photos = photoPicker();
  const ok = await dialog(editing ? "Edit result" : "End game", h("div", { class: "stack" },
    ps.length ? h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Player"), h("th", {}, "Won"), h("th", {}, "Score"))),
      h("tbody", {}, rows.map((x) => h("tr", {}, h("td", {}, playerLabel(x.p), x.p.civ ? h("span", { class: "muted small" }, ` (${x.p.civ})`) : null), h("td", {}, x.win), h("td", {}, x.score)))))
      : h("p", { class: "muted" }, "No players were added, so no winner can be recorded."),
    ps.length ? h("label", { class: "row" }, draw, h("span", {}, "Draw: nobody won")) : null,
    how, note,
    h("div", { class: "stack-tight" }, h("span", { class: "small muted" }, "Photo of the final board or a screenshot (optional)"), photos),
    !editing && openCount ? h("p", { class: "small" }, `${openCount} decision(s) are marked "decide after the game". They'll wait in the To decide list.`) : null,
    !editing ? h("p", { class: "muted small" }, "After ending, the room becomes read-only. A house admin can reopen it.") : null), [
    { label: editing ? "Save result" : "End game", class: "primary", run: async () => {
      const scores = {};
      rows.forEach((x) => { if (x.score.value.trim()) scores[x.p.playerId] = x.score.value.trim(); });
      const result = { winners: draw.checked ? [] : rows.filter((x) => x.win.checked).map((x) => x.p.playerId), draw: draw.checked, scores, how: how.value.trim(), note: note.value.trim() };
      try {
        await savePhotos(r, photos.files());
        await updateDoc(hdoc("rooms", r.id), editing ? { result } : { result, status: "ended", endedAt: serverTimestamp(), endedByName: myName() });
        return true;
      } catch (e) { fail(e); return false; }
    } },
    { label: "Cancel", value: null }]);
  if (ok && !editing) { if (state.activeRoomId === r.id) setActiveRoom(""); toast("Game ended. Result saved."); }
}

/* Photos: shrunk on the phone to a small JPEG and kept in the database (no extra storage service needed). */
function photoPicker() {
  const picked = [];
  const thumbs = h("div", { class: "thumbs" });
  const drawThumbs = () => thumbs.replaceChildren(...picked.map((p, i) => h("div", { class: "thumb" },
    h("img", { src: p, alt: "Photo to add" }),
    h("button", { type: "button", class: "thumb-x", "aria-label": "Remove photo", onclick: () => { picked.splice(i, 1); drawThumbs(); } }, "×"))));
  const onFiles = async (input) => {
    for (const f of Array.from(input.files || [])) {
      if (picked.length >= 6) { toast("Up to 6 photos per game."); break; }
      try { picked.push(await shrinkImage(f)); } catch { toast(`Couldn't read ${f.name}.`); }
    }
    input.value = ""; drawThumbs();
  };
  const camera = h("input", { type: "file", accept: "image/*", capture: "environment", hidden: true, onchange: (e) => onFiles(e.target) });
  const gallery = h("input", { type: "file", accept: "image/*", multiple: true, hidden: true, onchange: (e) => onFiles(e.target) });
  const el = h("div", { class: "stack-tight" },
    h("div", { class: "row" },
      h("button", { type: "button", onclick: () => camera.click() }, "📷 Take a photo"),
      h("button", { type: "button", onclick: () => gallery.click() }, "🖼 Picture or screenshot")),
    camera, gallery, thumbs);
  el.files = () => picked.slice();
  return el;
}
async function shrinkImage(file, max = 1600) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    let size = max, q = 0.75, out = "";
    for (let tries = 0; tries < 6; tries++) {
      const k = Math.min(1, size / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement("canvas");
      c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      out = c.toDataURL("image/jpeg", q);
      if (out.length < 700000) return out;
      size = Math.round(size * 0.8); q = Math.max(0.5, q - 0.08);
    }
    return out;
  } finally { URL.revokeObjectURL(url); }
}
async function savePhotos(r, list) {
  for (const data of list) {
    await addDoc(hcol("rooms", r.id, "photos"), { data, createdBy: uid(), createdByName: myName(), createdAt: serverTimestamp() });
  }
}
function photosPanel(r, photos) {
  const canAdd = !isGuest() || canRun(r);
  if (!photos.length && !canAdd) return null;
  const picker = canAdd ? photoPicker() : null;
  return h("div", { class: "panel stack" },
    h("h2", {}, "Photos"),
    photos.length ? h("div", { class: "thumbs big" }, photos.map((p) => h("div", { class: "thumb" },
      h("img", { src: p.data, alt: `Photo by ${p.createdByName || "someone"}`, onclick: () => showPhoto(p) }),
      (isHouseAdmin() || p.createdBy === uid()) ? h("button", { type: "button", class: "thumb-x", "aria-label": "Delete photo", onclick: async () => {
        if (await confirmBox("Delete this photo?", "", "Delete", true)) deleteDoc(hdoc("rooms", r.id, "photos", p.id)).catch(fail);
      } }, "×") : null))) : h("p", { class: "muted small" }, "No photos yet."),
    picker ? h("div", { class: "stack-tight" }, picker,
      h("div", {}, h("button", { class: "primary", onclick: async () => {
        const list = picker.files();
        if (!list.length) return toast("Pick a photo first.");
        try { await savePhotos(r, list); toast("Photo saved."); route(); } catch (e) { fail(e); }
      } }, "Save photos"))) : null);
}
function showPhoto(p) {
  const bg = h("div", { class: "photo-view", onclick: () => bg.remove() },
    h("img", { src: p.data, alt: "Photo" }),
    h("div", { class: "small" }, `${p.createdByName || ""} · ${fmtDateTime(p.createdAt)} · tap to close`));
  document.body.append(bg);
}

async function deleteRoom(r) {
  if (!(await confirmBox("Delete this game room?", "The room, its result and its decisions are deleted. House rules made from it stay.", "Delete", true))) return;
  try {
    const ds = await getDocs(hcol("rooms", r.id, "decisions"));
    const ph = await getDocs(hcol("rooms", r.id, "photos"));
    const batch = writeBatch(db);
    ds.docs.forEach((d) => batch.delete(d.ref));
    ph.docs.forEach((d) => batch.delete(d.ref));
    batch.delete(hdoc("rooms", r.id));
    await batch.commit();
    if (state.activeRoomId === r.id) setActiveRoom("");
    toast("Room deleted."); go("#/rooms");
  } catch (e) { fail(e); }
}

/* ============================================================== decisions */

async function logDecisionDialog(room, refs = [], presetText = "") {
  const live = state.rooms.filter((r) => isLive(r) && canRun(r));
  let r = room || activeRoom();
  if (r && !canRun(r)) r = null;
  const roomSel = h("select", {}, live.map((x) => h("option", { value: x.id }, x.title)), isGuest() ? null : h("option", { value: "__new" }, "+ Open a new game room"));
  if (r) roomSel.value = r.id;
  const raised = h("select", {});
  const setNote = h("p", { class: "muted small" });
  const fillRoom = () => {
    const rr = state.rooms.find((x) => x.id === roomSel.value);
    raised.replaceChildren(h("option", { value: "" }, "Who raised it? (optional)"), ...(rr?.players || []).map((p) => h("option", { value: playerLabel(p) }, playerLabel(p))));
    setNote.textContent = `A house rule made here goes into the set "${rulesetName(rr?.rulesetId || selectedSet())}".`;
  };
  roomSel.addEventListener("change", fillRoom); fillRoom();
  const text = h("textarea", { rows: 4, value: presetText, placeholder: "What did you decide? e.g. 'Hunter Killer auto-hits also apply against Starbases.'" });
  const refsIn = h("input", { type: "text", value: refsToText(refs), placeholder: refsHelp() });
  const choice = (val, label, help, checked = false) => h("label", { class: "choice" },
    h("input", { type: "radio", name: "dstatus", value: val, checked }), h("span", {}, h("strong", {}, label), h("span", { class: "muted small block" }, help)));
  const houseTitle = h("input", { type: "text", maxlength: 140, placeholder: "House rule title" });
  const choices = h("div", { class: "stack-tight" },
    choice("game", "Only for this game", "Applies until the game ends.", true),
    choice("later", "Decide after the game", "Use it for now; it goes to the To decide list."),
    DOUBLE_CONFIRM && !isGuest() ? choice("proposed", "Propose as a house rule", "Applies tonight. A second player confirms it, then a house admin adds it.") : null,
    DOUBLE_CONFIRM && isHouseAdmin() ? choice("house", "Make it a house rule now (admin, skip the second confirmation)", `Permanent for ${house().name}.`) : null,
    !DOUBLE_CONFIRM ? (isHouseAdmin() ? choice("house", "Make it a house rule now", `Permanent for ${house().name}.`)
      : choice("requested", "Ask an admin to make it a house rule", "Applies tonight; a house admin decides later.")) : null);
  const titleWrap = h("label", { hidden: true }, "House rule title", houseTitle);
  choices.addEventListener("change", () => { titleWrap.hidden = choices.querySelector("input:checked")?.value !== "house"; });
  const done = await dialog("Log a decision", h("div", { class: "stack" },
    h("label", {}, "Game room", roomSel),
    text, h("label", {}, "Raised by", raised), h("label", {}, "Rule pages it's about (optional)", refsIn),
    choices, titleWrap, isHouseAdmin() ? setNote : null), [
    { label: "Save decision", class: "primary", run: async () => {
      if (!text.value.trim()) { toast("Write the decision first.", true); return false; }
      const status = choices.querySelector("input:checked")?.value || "game";
      try {
        let roomId = roomSel.value;
        if (roomId === "__new") roomId = await createRoom(`${game().short || game().name} – ${fmtDate(new Date())}`, selectedSet());
        const rr = state.rooms.find((x) => x.id === roomId);
        const parsed = parseRefs(refsIn.value);
        let houseRuleId = null;
        if (status === "house" && DOUBLE_CONFIRM && !(await confirmBox("Skip the second confirmation?", "Normally a second player confirms before a decision becomes a house rule. As a house admin you can add it right away.", "Add it now"))) return false;
        if (status === "house") {
          const target = await chooseChangeTarget(rr?.rulesetId || selectedSet());
          if (!target) return false;
          houseRuleId = await saveHouseRule(null, {
            title: houseTitle.value.trim() || text.value.trim().split(/\n|\.\s/)[0].slice(0, 80), body: text.value, refs: parsed,
            rulesetId: target,
          }, "Made in a game room", { sourceRoom: roomId });
          if (rr && target !== (rr.rulesetId || defaultSetId())) await updateDoc(hdoc("rooms", roomId), { rulesetId: target });
        }
        await addDoc(hcol("rooms", roomId, "decisions"), {
          text: text.value.trim().slice(0, 4000), refs: parsed, raisedBy: raised.value || "", status,
          ...(houseRuleId ? { houseRuleId } : {}),
          ...(status === "proposed" ? { confirms: { [uid()]: myDisplayName() } } : {}),
          createdBy: uid(), createdByName: myDisplayName(), createdAt: serverTimestamp(),
        });
        if (state.activeRoomId !== roomId) setActiveRoom(roomId);
        return roomId;
      } catch (e) { fail(e); return false; }
    } },
    { label: "Cancel", value: null }]);
  if (done) toast("Decision saved.");
}

function decisionCard(r, d) {
  const dref = hdoc("rooms", r.id, "decisions", d.id);
  const linked = d.houseRuleId ? state.rules.find((x) => x.id === d.houseRuleId) : null;
  const open = ["later", "requested", "game", "proposed", "confirmed"].includes(d.status);
  const admin = isHouseAdmin();
  const confirms = d.confirms || {};
  const nConf = Object.keys(confirms).length;
  const confirm = () => updateDoc(dref, { [`confirms.${uid()}`]: myDisplayName(), ...(nConf + 1 >= 2 ? { status: "confirmed" } : {}) })
    .then(() => toast(nConf + 1 >= 2 ? "Confirmed by 2. A house admin can now add it as a house rule." : "Confirmed.")).catch(fail);
  const override = async (fn) => { if (d.status !== "proposed" || await confirmBox("Skip the second confirmation?", `Only ${Object.values(confirms).join(", ") || "one person"} confirmed this. As a house admin you can add it anyway.`, "Add it anyway")) fn(); };
  const setStatus = (s) => updateDoc(dref, { status: s }).then(() => { if (parseRoute().name === "decide") route(); }).catch(fail);
  return h("div", { class: "decision stack" },
    h("div", { class: "spread" },
      h("span", { class: `tag ${STATUS[d.status]?.cls || ""}` }, STATUS[d.status]?.label || d.status),
      h("span", { class: "muted small" }, `${d.raisedBy ? `raised by ${d.raisedBy} · ` : ""}logged by ${d.createdByName || "?"} · ${fmtTime(d.createdAt)}`)),
    h("div", { class: "pre" }, d.text),
    refLinks(d.refs),
    d.status === "proposed" || d.status === "confirmed" ? h("div", { class: "small" }, `Confirmed by ${Object.values(confirms).join(", ") || "nobody yet"} (${Math.min(nConf, 2)} of 2)`) : null,
    linked ? h("div", { class: "small" }, "House rule: ", h("a", { href: `#/rule/${linked.id}` }, linked.title), ` (${rulesetName(linked.rulesetId)})`) : null,
    h("div", { class: "row" },
      d.status === "proposed" && !isGuest() && !confirms[uid()] && house()?.members?.[uid()] ? h("button", { class: "primary", onclick: confirm }, "✓ Confirm") : null,
      admin && open ? h("button", { class: "house", onclick: () => override(() => decisionToHouseRule(r, d)) }, d.status === "proposed" ? "Make house rule (override)" : "Make house rule") : null,
      admin && open && state.rules.length ? h("button", { onclick: () => override(() => mergeDecision(r, d)) }, "Add to a house rule") : null,
      admin && WAITING.includes(d.status) ? h("button", { onclick: () => setStatus("game") }, "Keep for that game only") : null,
      admin && WAITING.includes(d.status) ? h("button", { onclick: () => setStatus("dismissed") }, "Dismiss") : null,
      !admin && !isGuest() && canRun(r) && d.status === "game" ? h("button", { onclick: () => (DOUBLE_CONFIRM ? updateDoc(dref, { status: "proposed", [`confirms.${uid()}`]: myDisplayName() }).catch(fail) : setStatus("requested")) }, DOUBLE_CONFIRM ? "Propose as a house rule" : "Ask to make it a house rule") : null,
      !admin && !isGuest() && canRun(r) && d.status === "game" ? h("button", { onclick: () => setStatus("later") }, "Decide after the game") : null,
      admin && d.status === "dismissed" ? h("button", { onclick: () => setStatus("later") }, "Reopen") : null,
      (admin || (canRun(r) && d.status !== "house" && (!isGuest() || d.createdBy === uid()))) ? h("button", { class: "danger", onclick: async () => {
        if (await confirmBox("Delete decision?", "This removes the decision from the game. House rules are not affected.", "Delete", true)) deleteDoc(dref).catch(fail);
      } }, "Delete") : null));
}

async function decisionToHouseRule(r, d) {
  const target = await chooseChangeTarget(r.rulesetId || defaultSetId());
  if (!target) return;
  stopListeners(state.viewSubs);
  const back = parseRoute().name === "decide" ? "#/decide" : `#/rooms/${r.id}`;
  viewRuleEdit(null, {
    title: d.text.split(/\n|\.\s/)[0].slice(0, 80), body: d.text, refs: d.refs || [], tags: [], back,
    rulesetId: target, extra: { sourceRoom: r.id },
    after: (newId) => updateDoc(hdoc("rooms", r.id, "decisions", d.id), { status: "house", houseRuleId: newId }),
  });
}

async function mergeDecision(r, d) {
  const eff = effectiveRules(r.rulesetId || defaultSetId());
  const sel = h("select", {}, eff.map((x) => h("option", { value: x.id }, `${x.title} (${rulesetName(x.rulesetId)})`)));
  const targetId = await dialog("Add to an existing house rule", h("div", { class: "stack" },
    h("p", { class: "small muted" }, "The decision is added to the end of the house rule's text. You can tidy the wording afterwards."),
    h("label", {}, "House rule", sel)), [{ label: "Add", class: "house", run: () => sel.value }, { label: "Cancel", value: null }]);
  if (!targetId) return;
  try {
    const cur = (await getDoc(hdoc("houseRules", targetId))).data();
    const refs = [...(cur.refs || [])];
    for (const x of d.refs || []) if (!refs.some((y) => y.book === x.book && y.page === x.page)) refs.push(x);
    await saveHouseRule(targetId, { ...cur, body: `${cur.body}\n\n${d.text}`, refs }, "Added a decision from a game room");
    await updateDoc(hdoc("rooms", r.id, "decisions", d.id), { status: "house", houseRuleId: targetId });
    toast("Added to the house rule.");
    if (parseRoute().name === "decide") route();
  } catch (e) { fail(e); }
}

const decideUi = { tab: "", status: "", q: "" };
const openQuestions = () => (game()?.openQuestions || []).filter((q) => !q.component || houseOwnedIds().includes(q.component));
const voteId = (q) => `${state.gameId}__${q.id}`;

async function viewDecide() {
  render(h("div", { class: "stack" }, h("h1", {}, "Decisions"), h("p", { class: "muted" }, "Loading…")));
  const all = [];
  for (const r of state.rooms) {
    const s = await getDocs(hcol("rooms", r.id, "decisions"));
    s.docs.forEach((d) => all.push({ r, d: { id: d.id, ...d.data() } }));
  }
  const votes = {};
  try { (await getDocs(hcol("votes"))).docs.forEach((d) => { votes[d.id] = d.data(); }); } catch { /* rules not published yet */ }
  if (parseRoute().name !== "decide") return;
  all.sort((a, b) => (toDate(b.d.createdAt)?.getTime() || 0) - (toDate(a.d.createdAt)?.getTime() || 0));
  const waiting = all.filter(({ d }) => WAITING.includes(d.status));
  const questions = openQuestions();
  const undecidedQ = questions.filter((q) => !votes[voteId(q)]?.decided);
  if (!decideUi.tab) decideUi.tab = undecidedQ.length ? "vote" : waiting.length ? "waiting" : "log";
  const tabs = [["vote", `Rulebook questions (${undecidedQ.length})`], ["waiting", `Waiting (${waiting.length})`], ["log", `Decision log (${all.length})`]];
  const body = h("div", { class: "stack" });
  const draw = () => {
    body.replaceChildren();
    if (decideUi.tab === "vote") append(body, voteTab(questions, votes));
    else if (decideUi.tab === "waiting") append(body, [
      h("p", { class: "muted" }, isHouseAdmin()
        ? "Decisions put off until after the game, or that someone asked to become a house rule. A house rule made here goes into the set the game used."
        : "Decisions waiting for a house admin. They still applied in the game they were made in."),
      waiting.length ? waiting.map(({ r, d }) => h("div", { class: "panel stack" },
        h("div", { class: "small" }, "From ", h("a", { href: `#/rooms/${r.id}` }, r.title), ` · ${fmtDate(r.date)} · set: ${rulesetName(r.rulesetId)}`), decisionCard(r, d)))
        : h("div", { class: "panel" }, h("p", { class: "muted" }, "Nothing waiting."))]);
    else append(body, logTab(all));
  };
  render(h("div", { class: "stack" },
    h("h1", {}, `Decisions: ${house().name}`),
    h("div", { class: "chips" }, tabs.map(([id, label]) => h("button", { class: "chip" + (decideUi.tab === id ? " on" : ""), onclick: () => { decideUi.tab = id; route(); } }, label))),
    body));
  draw();
}

function logTab(all) {
  const search = h("input", { type: "search", placeholder: "Search decisions…", value: decideUi.q });
  const st = h("select", { "aria-label": "Status" }, h("option", { value: "" }, "All"), Object.entries(STATUS).map(([k, v]) => h("option", { value: k }, v.label)));
  st.value = decideUi.status;
  const list = h("div", { class: "stack" });
  const drawList = () => {
    const q = decideUi.q.toLowerCase();
    const rows = all.filter(({ r, d }) => (!decideUi.status || d.status === decideUi.status)
      && (!q || `${d.text} ${r.title} ${d.raisedBy || ""} ${d.createdByName || ""}`.toLowerCase().includes(q)));
    list.replaceChildren();
    append(list, rows.length ? h("div", { class: "panel stack" }, rows.map(({ r, d }) => h("div", { class: "log-row stack-tight" },
      h("div", { class: "spread" },
        h("span", { class: "small" }, h("a", { href: `#/rooms/${r.id}` }, r.title), ` · ${fmtDate(d.createdAt || r.date)}${d.raisedBy ? ` · raised by ${d.raisedBy}` : ""}`),
        h("span", { class: `tag ${STATUS[d.status]?.cls || ""}` }, STATUS[d.status]?.label || d.status)),
      h("div", { class: "pre" }, d.text), refLinks(d.refs),
      d.houseRuleId ? h("div", { class: "small" }, "Became house rule: ", h("a", { href: `#/rule/${d.houseRuleId}` }, state.rules.find((x) => x.id === d.houseRuleId)?.title || "open")) : null)))
      : h("div", { class: "panel" }, h("p", { class: "muted" }, all.length ? "No decisions match." : "No decisions yet. They're logged in game rooms with \"Log a decision\".")));
  };
  search.addEventListener("input", () => { decideUi.q = search.value; drawList(); });
  st.addEventListener("change", () => { decideUi.status = st.value; drawList(); });
  drawList();
  return [h("div", { class: "row" }, h("div", { class: "grow" }, search), st,
    h("button", { onclick: () => download(`decisions-${house().name}.txt`, all.map(({ r, d }) => `${fmtDate(d.createdAt || r.date)} | ${r.title} | ${STATUS[d.status]?.label || d.status}\n${d.text}\n`).join("\n"), "text/plain") }, "Download")), list];
}

// Rulebook questions the official text doesn't settle: everyone in the house votes, a house admin makes it a house rule.
function voteTab(questions, votes) {
  if (!questions.length) return h("div", { class: "panel" }, h("p", { class: "muted" }, "No open rulebook questions for the add-ons this house owns."));
  const admin = isHouseAdmin();
  const me = uid();
  return [
    h("p", { class: "muted" }, "Places where the rulebooks contradict each other or don't say. Everyone in the house votes; a house admin then makes the result a house rule. Until then, the AI tells you it's undecided."),
    questions.map((q) => {
      const v = votes[voteId(q)] || {};
      const tally = q.options.map((_, i) => Object.values(v.votes || {}).filter((x) => x.opt === i));
      const mine = v.votes?.[me]?.opt;
      const decided = v.decided;
      const vote = async (i) => {
        try {
          const ref = hdoc("votes", voteId(q));
          const entry = { opt: i, name: myName() };
          if (v.game) await updateDoc(ref, { [`votes.${me}`]: entry });
          else await setDoc(ref, { game: state.gameId, qid: q.id, votes: { [me]: entry } });
          route();
        } catch (e) { fail(e); }
      };
      const decide = async (i) => {
        if (!(await confirmBox(`Make "${q.options[i]}" the house rule?`, "It's added to the Default house rules, and the AI will use it.", "Make house rule"))) return;
        try {
          const ruleId = await saveHouseRule(null, {
            title: q.title, body: `${q.question}\n\nOur ruling: ${q.options[i]}.`, refs: q.refs || [], tags: ["Group vote", ...(q.component ? [compById(q.component)?.name || q.component] : [])], rulesetId: defaultSetId(),
          }, "Decided by group vote");
          await setDoc(hdoc("votes", voteId(q)), { game: state.gameId, qid: q.id, votes: v.votes || {}, decided: { opt: i, ruleId, byName: myName(), at: serverTimestamp() } });
          toast("House rule saved."); route();
        } catch (e) { fail(e); }
      };
      return h("div", { class: "panel stack" },
        h("div", { class: "spread" }, h("h2", {}, q.title), decided ? h("span", { class: "tag house" }, "decided") : h("span", { class: "tag later" }, "open")),
        h("p", {}, q.question), refLinks(q.refs),
        h("div", { class: "stack-tight" }, q.options.map((o, i) => h("div", { class: "vote-row" + (decided?.opt === i ? " won" : "") },
          h("button", { class: mine === i ? "primary" : "", disabled: !!decided, onclick: () => vote(i) }, mine === i ? "✓ " : "", o),
          h("span", { class: "small muted" }, `${tally[i].length} vote${tally[i].length === 1 ? "" : "s"}${tally[i].length ? `: ${tally[i].map((x) => x.name).join(", ")}` : ""}`),
          q.suggestion === i ? h("span", { class: "tag" }, "suggested") : null,
          admin && !decided ? h("button", { class: "small-btn", onclick: () => decide(i) }, "Make it the house rule") : null))),
        decided ? h("p", { class: "small" }, `Decided: ${q.options[decided.opt]} (by ${decided.byName}). `, h("a", { href: `#/rule/${decided.ruleId}` }, "Open the house rule")) : null);
    }),
  ];
}


/* ============================================================ AI assistant */

const chat = { key: "", turns: [] }; // kept while the app is open, per house + game
function chatTurns() {
  const k = `${state.houseId}:${state.gameId}:${selectedSet()}`;
  if (chat.key !== k) { chat.key = k; chat.turns = []; }
  return chat.turns;
}

// Step 1: the AI picks the pages to read from a list of page headings (works for questions in any language).
async function pickPages(model, question, history, source = coreSource()) {
  const index = pagesOfSource(source).map((p) => {
    const comps = pageComponents(p).map((id) => compById(id)?.name).filter(Boolean);
    return `${p.key} | ${bookById(p.book)?.short || p.book} p.${p.page}${comps.length && !(comps.length === 1 && compById(pageComponents(p)[0])?.base) ? ` (${comps.join(" / ")})` : ""} | ${p.headings.slice(0, 20).join("; ")}`;
  }).join("\n");
  const prompt = `You help players find rules in the board game "${game().name}".
Below is an index of the rulebook pages: page id | book and page | headings on that page.
Pick the pages most likely to answer the question. Include both the general rule and any faction- or add-on-specific pages about it (special rules are often in the Civilizations book). Also give English search keywords for it.
Earlier in this conversation: ${history || "(nothing)"}
Question: ${question}

Reply with JSON only: {"pages": ["page id", ...up to 8], "keywords": ["word", ...up to 8]}

INDEX
${index}`;
  const out = await model.json(prompt);
  return { pages: Array.isArray(out.pages) ? out.pages.map(String) : [], keywords: Array.isArray(out.keywords) ? out.keywords.map(String) : [] };
}

// The whole rulebook (only the add-ons in use) goes to Gemini, so it can find every place a rule is mentioned.
// If that is too big for the free allowance at the moment, it falls back to sending only the most likely pages.
// Books from a "secondary" add-on (e.g. fan rules) only fill gaps: the AI gets the official books whole,
// plus the secondary pages that look most relevant.
/* Rule sources: a game can have an alternative rulebook set (e.g. the fan-made UCR next to the official books).
   Each house picks its core source per game. The AI answers from the core source only; if that doesn't settle it,
   it offers to look in the other source, and answers from that one alone, so the two are never mixed. */
const altComp = () => components().find((c) => c.secondary) || null;
const altIds = () => components().filter((c) => c.secondary).map((c) => c.id);
const isAltPage = (p) => { const ids = pageComponents(p); return ids.length > 0 && ids.every((id) => altIds().includes(id)); };
const sourceList = () => altComp() ? [
  { id: "official", name: game()?.officialName || "Official rules" },
  { id: altComp().id, name: altComp().name.replace(/\s*\(.*\)/, "") }] : [{ id: "official", name: "Official rules" }];
// The rulebooks the current rule set (the room's, or the one picked in Rules) is built on.
const coreSource = () => { const v = rulesetBase(selectedSet()); return sourceList().some((x) => x.id === v) ? v : "official"; };
const otherSource = () => sourceList().find((x) => x.id !== coreSource())?.id || null;
const sourceName = (id) => sourceList().find((x) => x.id === id)?.name || id;
const pagesOfSource = (id) => state.pages.filter((p) => (id === "official" ? !isAltPage(p) && pageInUse(p) : isAltPage(p)));

// source: which rulebooks to answer from ("official" or the alternative's id); default = the house's core source
// opt.model: use this model instead of the saved one; opt.mode: "whole" | "two" (default: two-step for any
// model other than the fast default); opt.bench: model comparison, so no silent fallback to another model.
async function answerQuestion(question, source = coreSource(), opt = {}) {
  const name = opt.model || aiModel();
  const model = await loadAI(fbApp, name, APP_CHECK_SITE_KEY);
  await loadPages();
  if (opt.mode ? opt.mode === "two" : name !== AI_MODEL) {
    const finder = await loadAI(fbApp, AI_MODEL, APP_CHECK_SITE_KEY);
    let res;
    try { res = await answerSelected(model, question, source, finder); }
    catch (e) {
      // the smart model is over its free limit: answer with the fast one instead
      if (!e?.quota || opt.bench) throw e;
      toast(`${name} is busy, answering with the faster model.`);
      res = await answerSelected(finder, question, source, finder);
    }
    res.source = source;
    return res;
  }
  const pool = pagesOfSource(source);
  const fullSize = pool.reduce((n, p) => n + (p.text || "").length, 0);
  let res = null;
  const busy = (e) => e?.quota === "minute" || /too large|token/i.test(String(e?.message || e));
  // right after the per-minute limit, skip the whole-rulebook request for 2 minutes and go straight to the pages that matter
  if (fullSize < 650000 && (opt.mode === "whole" || Date.now() - (window.__aiBusyAt || 0) > 120000)) {
    try { res = await answerFrom(model, question, pool, true, source); }
    catch (e) {
      if (!busy(e)) throw e;
      window.__aiBusyAt = Date.now();
      console.warn("Whole rulebook too much for the AI right now, using the pages that matter", e);
    }
  }
  if (!res) {
    try { res = await answerSelected(model, question, source); }
    catch (e) {
      if (e?.quota !== "minute") throw e;
      // the per-minute limit: wait and try once more by ourselves
      toast("Waiting for the AI (too many questions in the last minute)…");
      await new Promise((ok) => setTimeout(ok, 30000));
      res = await answerSelected(model, question, source);
    }
  }
  res.source = source;
  return res;
}

const linkCache = {};
function pageLinks(source) {
  const pool = pagesOfSource(source);
  const id = `${state.gameId}|${source}|${pool.length}`;
  if (!linkCache[id]) linkCache[id] = buildLinks(pool, (pool.find((p) => p.book === "core") ? "core" : pool[0]?.book) || "core");
  return linkCache[id];
}

async function answerSelected(model, question, source = coreSource(), finder = model) {
  const turns = chatTurns();
  const history = turns.slice(-4).map((t) => `${t.role === "user" ? "Q" : "A"}: ${t.text}`).join("\n");
  const pick = await pickPages(finder, question, history, source);
  const byKey = Object.fromEntries(state.pages.map((p) => [p.key, p]));
  const chosen = [];
  for (const k of pick.pages) if (byKey[k] && !chosen.includes(byKey[k])) chosen.push(byKey[k]);
  const setId = selectedSet();
  const rules = effectiveRules(setId);
  // Pages that a relevant house rule or known conflict points to belong in the answer too.
  const qWords = terms(`${question} ${pick.keywords.join(" ")}`);
  const relevant = (text) => { const t = text.toLowerCase(); return qWords.filter((w) => w.length > 3 && t.includes(w)).length >= 2; };
  const notes = (game()?.notes || []).filter((n) => !n.component || activeComponentIds().includes(n.component));
  for (const x of [...rules.filter((r) => relevant(`${r.title} ${r.body}`)), ...notes.filter((n) => relevant(`${n.title} ${n.text}`))]) {
    for (const ref of x.refs || []) { const pg = byKey[pageKey(ref)]; if (pg && !chosen.includes(pg) && chosen.length < 10) chosen.push(pg); }
  }
  for (const p of searchPages(pick.keywords.join(" "), "", rulesByPage(setId), pagesOfSource(source)).slice(0, 8)) {
    if (chosen.length >= 10) break;
    if (!chosen.includes(p)) chosen.push(p);
  }
  // plus the pages these point to ("see rule 15.4", "see page 30") or that point to them
  const linked = withLinked(chosen, pageLinks(source), byKey, 15);
  return answerFrom(model, question, linked, false, source);
}

async function answerFrom(model, question, chosen, whole, source = coreSource()) {
  const turns = chatTurns();
  const history = turns.slice(-4).map((t) => `${t.role === "user" ? "Q" : "A"}: ${t.text}`).join("\n");
  const byKey = Object.fromEntries(state.pages.map((p) => [p.key, p]));
  const setId = selectedSet();
  const rules = effectiveRules(setId);
  const forSource = (x) => (source === "official" ? !(x.component && compById(x.component)?.secondary) : x.component === source);
  const notes = (game()?.notes || []).filter((n) => forSource(n) && (!n.component || compById(n.component)?.secondary || activeComponentIds().includes(n.component)));
  const decisions = state.activeDecisions.filter((d) => !["dismissed", "house"].includes(d.status));
  let votes = {};
  try { (await getDocs(hcol("votes"))).docs.forEach((d) => { votes[d.id] = d.data(); }); } catch { /* ignore */ }
  const openQs = source === "official" ? openQuestions().filter((q) => !votes[voteId(q)]?.decided) : [];
  const prompt = `You are the rules assistant for the board game "${game().name}" in the group "${house().name}".
Answer the player's question using ONLY the material below. House rules override the official text; tonight's decisions override both for this game only.
If the material doesn't settle the question, say so plainly and suggest what the group could decide. Never invent rules.
${altComp() ? (source === coreSource()
  ? `RULE SOURCE: answer only from ${sourceName(source)}, the group's core rules (the pages below). Don't use outside knowledge of other rule versions. If these pages don't settle the question, set notFound or unclear to true; the group can then ask you to check ${sourceName(otherSource())}.\n`
  : `RULE SOURCE: the group's core rules are ${sourceName(coreSource())}, but they didn't settle this, so the group asked you to look in ${sourceName(source)} instead. Answer only from the ${sourceName(source)} pages below, and start the answer by saying it comes from ${sourceName(source)}, not from their core rules.\n`) : ""}IMPORTANT: these rulebooks are messy drafts. The same rule is often written in several places (general rules in the Core Rulebook, each faction's special rules in the Civilizations book, optional rules, NPC and Borg rules), sometimes differently. Never answer from the first mention you find. Search ALL the material below for every mention of the topic (the faction, the action, the add-on) before answering.
Follow the books' cross-references ("see rule 15.4", "see page 30") to the pages they point to. Many situations are several steps that happen one after another, each with its own rules (for example a Borg attack is a space battle against the ships first and then, if the cube is still there, an invasion against the planet's nodes; an attack can be a space battle followed by a planetary invasion). Work out which steps happen, in order, and answer step by step, saying which rules apply in which step. Don't merge separate steps into one.
A faction's or add-on's own special rule is more specific than a general rule and takes priority over it. If two official pages disagree, say so, name both pages, and say which one applies (house rules settle it if they cover it). Always mention exceptions (for example from the Borg or another add-on) when they exist.
Check the house rules and the known differences first: if one covers the question, base the answer on it and list it in houseRulesUsed.
${components().length ? `This group plays with: base game${componentNames(activeComponentIds()).length ? `, ${componentNames(activeComponentIds()).join(", ")}` : ""}. Factions in play: ${civsInUse().join(", ")}. Ignore rules that only matter for factions or add-ons not listed, unless the question asks about them.` : ""}
Reply in the same language as the question. Keep it short and practical.
Refer to pages by their page id in square brackets, one id per bracket, e.g. [core-28] [civ-28].

Earlier in this conversation:
${history || "(nothing)"}

QUESTION: ${question}

HOUSE RULES (set "${rulesetName(setId)}"):
${rules.length ? rules.map((r) => `- ${r.title}: ${r.body.replace(/\s+/g, " ")} (pages: ${(r.refs || []).map(pageKey).join(", ") || "none"})`).join("\n") : "(none)"}

KNOWN DIFFERENCES BETWEEN THE BOOKS:
${notes.length ? notes.map((n) => `- ${n.title}: ${n.text.replace(/\s+/g, " ")} (pages: ${(n.refs || []).map(pageKey).join(", ")})`).join("\n") : "(none)"}

OPEN QUESTIONS (the rulebooks contradict each other here and the group hasn't voted yet; if the question touches one, say it's undecided, give the options, and point them to the vote under Decisions):
${openQs.length ? openQs.map((q) => `- ${q.title}: ${q.question.replace(/\s+/g, " ")} Options: ${q.options.join(" / ")}`).join("\n") : "(none)"}

TONIGHT'S DECISIONS:
${decisions.length ? decisions.map((d) => `- ${d.text.replace(/\s+/g, " ")}`).join("\n") : "(none)"}

OFFICIAL RULE PAGES (${whole ? "the complete rulebooks for the add-ons in use" : "the pages most likely to matter"}):
${chosen.map((p) => `=== [${p.key}] ${bookById(p.book)?.title || p.book}, page ${p.page}${pageComponents(p).length ? ` (${pageComponents(p).map((id) => compById(id)?.name).join(" / ")})` : ""}\n${whole ? p.text : p.text.slice(0, 4500)}`).join("\n\n")}

QUESTION (again): ${question}
Before answering, check the house rules, the known differences, and every page above that mentions the topic.

Reply with JSON only:
{"answer": "your answer",
 "pages": ["page ids you relied on"],
 "houseRulesUsed": ["titles of house rules you relied on"],
 "notFound": true or false (true if the material above doesn't answer the question at all),
 "unclear": true or false (true if the rules don't clearly settle it),
 "suggestedRuling": "if unclear: one sentence the group could adopt as a ruling; otherwise empty"}`;
  const out = await model.json(prompt);
  const refs = (Array.isArray(out.pages) ? out.pages : []).map((k) => byKey[String(k).replace(/[[\]]/g, "")]).filter(Boolean).map((p) => ({ book: p.book, page: p.page }));
  return { answer: String(out.answer || "").trim() || "(No answer.)", refs, houseRulesUsed: out.houseRulesUsed || [], unclear: !!out.unclear, notFound: !!out.notFound, suggestedRuling: String(out.suggestedRuling || "").trim(), read: chosen.map((p) => ({ book: p.book, page: p.page })) };
}

// Shows "[core-28]" style references as links to the page.
function linkify(text) {
  const parts = text.split(/(\[[a-z0-9]+-\d{2,3}\])/gi);
  return parts.map((part) => {
    const m = part.match(/^\[([a-z0-9]+)-(\d{2,3})\]$/i);
    if (!m) return part;
    const ref = { book: m[1].toLowerCase(), page: parseInt(m[2], 10) };
    return bookById(ref.book) ? h("a", { href: `#/rules/${pageKey(ref)}` }, refLabel(ref)) : part;
  });
}

function askAI(question) {
  try { sessionStorage.setItem("askPrefill", question); } catch {}
  go("#/ask");
}

function viewAsk() {
  if (!AI_ENABLED) return render(h("div", { class: "panel center pad" }, h("p", {}, "The AI assistant isn't switched on for this app.")));
  const turns = chatTurns();
  const log = h("div", { class: "chat-log stack" });
  const input = h("textarea", { rows: 2, placeholder: "Ask about a rule, e.g. \"Can the Federation invade a Borg world?\"" });
  const send = h("button", { class: "primary" }, "Ask");
  const drawLog = () => {
    log.replaceChildren();
    append(log, turns.length ? turns.map(turnView) : h("p", { class: "muted" }, "Ask anything about the rules. The assistant reads the official text, your house rules and tonight's decisions, and shows which pages it used."));
    log.lastElementChild?.scrollIntoView({ block: "nearest" });
  };
  const turnView = (t) => t.role === "user"
    ? h("div", { class: "bubble user" }, t.text)
    : h("div", { class: "bubble ai stack" + (t.error ? " error" : "") },
      h("div", { class: "pre" }, t.pending ? "Reading the rules…" : linkify(t.text)),
      t.refs?.length ? h("div", { class: "small" }, "Pages: ", refLinks(t.refs)) : null,
      t.houseRulesUsed?.length ? h("div", { class: "small" }, "House rules used: ", t.houseRulesUsed.join(", ")) : null,
      !t.pending && !t.error && altComp() ? h("div", { class: "small " + (t.source === coreSource() ? "muted" : "warn") }, "Source: ",
        t.source === coreSource() ? `${sourceName(t.source)} (what your rule set "${rulesetName(selectedSet())}" is built on)` : `${sourceName(t.source)}, NOT what your rule set is built on (${sourceName(coreSource())})`) : null,
      !t.pending && !t.error && altComp() && t.source === coreSource() && (t.unclear || t.notFound)
        ? h("div", { class: "notice small" }, `${sourceName(coreSource())} doesn't settle this. Should I look in ${sourceName(otherSource())}? It won't be mixed with your rules.`) : null,
      t.unclear ? h("div", { class: "notice small" }, "The rules don't clearly settle this.", t.suggestedRuling ? [h("br"), h("strong", {}, "Possible ruling: "), t.suggestedRuling] : null) : null,
      !t.pending && !t.error ? h("div", { class: "row" },
        (activeRoom() || !isGuest()) ? h("button", { class: "small-btn", onclick: () => logDecisionDialog(null, t.refs || [], t.suggestedRuling || `${t.question}\n→ ${t.text}`) }, "Log as a decision") : null,
        altComp() && t.source === coreSource() ? h("button", { class: "small-btn" + (t.unclear || t.notFound ? " primary" : ""), onclick: () => ask(t.question, otherSource()) }, `Look in ${sourceName(otherSource())}`) : null,
        !isGuest() && isHouseAdmin() ? h("button", { class: "small-btn", onclick: () => viewRuleEdit(null, {
          title: (t.suggestedRuling || t.question).slice(0, 80), body: t.suggestedRuling || t.text, refs: t.refs || [], tags: [], rulesetId: selectedSet(), back: "#/ask",
        }) }, "Draft a house rule") : null) : null);
  const ask = async (again, sources) => {
    const q = typeof again === "string" ? again : input.value.trim();
    if (!q) return;
    if (typeof again !== "string") input.value = "";
    send.disabled = true;
    turns.push({ role: "user", text: sources && sources !== coreSource() ? `${q}\n(look in ${sourceName(sources)})` : q });
    const reply = { role: "ai", pending: true, question: q };
    turns.push(reply); drawLog();
    try { Object.assign(reply, await answerQuestion(q, sources || coreSource()), { pending: false }); reply.text = reply.answer; }
    catch (e) {
      console.error(e);
      const quota = /quota|429|exhausted/i.test(String(e?.message || e));
      Object.assign(reply, { pending: false, error: true, text: quota ? "The free AI allowance is used up for now. Try again later (it resets daily)." : `The AI couldn't answer: ${e?.message || e}` });
    }
    send.disabled = false; drawLog(); input.focus();
  };
  send.addEventListener("click", () => ask());
  input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); ask(); } });
  drawLog();
  let prefill = "";
  try { prefill = sessionStorage.getItem("askPrefill") || ""; sessionStorage.removeItem("askPrefill"); } catch {}
  if (prefill) setTimeout(() => { input.value = prefill; ask(); }, 0);
  render(h("div", { class: "stack ask" },
    h("div", { class: "spread" }, h("h1", {}, "Ask the rules"),
      h("span", { class: "muted small" }, `${game().name} · house rules: ${rulesetName(selectedSet())}${activeRoom() ? ` · room: ${activeRoom().title}` : ""}`)),
    h("div", { class: "panel stack" }, log,
      h("div", { class: "row" }, h("div", { class: "grow" }, input), voiceControls((said) => { input.value = said; ask(); }), send),
      h("p", { class: "muted small" }, "Answers come from Google Gemini and can be wrong: check the linked pages. Your question and the relevant rule text are sent to Google; on the free tier Google may use them to improve its products, so don't type anything private."),
      turns.length ? h("button", { class: "link small", onclick: () => { turns.length = 0; drawLog(); } }, "Start a new conversation") : null)));
  input.focus();
}

/* ================================================================== voice */

// Speaking instead of typing. Uses the browser's own speech recognition (Chrome, Edge, Safari);
// where there is none, records a few seconds and lets Gemini write it down (needs the AI switched on).
const VOICE_LANGS = [["pl-PL", "Polski"], ["en-US", "English"]];
function voiceLang() {
  const saved = localStorage.getItem("voiceLang");
  if (saved && VOICE_LANGS.some(([c]) => c === saved)) return saved;
  return (navigator.language || "").toLowerCase().startsWith("pl") ? "pl-PL" : "en-US";
}
const voiceLangName = (code = voiceLang()) => VOICE_LANGS.find(([c]) => c === code)?.[1] || "English";
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
const canRecord = () => !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
const voiceAvailable = () => !!SpeechRec || (AI_ENABLED && canRecord());

// A mic button plus a small language picker. onText(text) gets what was said.
function voiceControls(onText, { onStart } = {}) {
  if (!voiceAvailable()) return null;
  const btn = h("button", { type: "button", class: "mic", title: "Speak", "aria-label": "Speak" }, "🎤");
  const lang = h("select", { class: "mic-lang", "aria-label": "Voice language", onchange: () => { try { localStorage.setItem("voiceLang", lang.value); } catch {} } },
    VOICE_LANGS.map(([c, n]) => h("option", { value: c }, n)));
  lang.value = voiceLang();
  let stop = null;
  const setBusy = (on, label = "■") => { btn.classList.toggle("on", on); btn.textContent = on ? label : "🎤"; };
  btn.addEventListener("click", async () => {
    if (stop) { stop(); return; }
    onStart?.();
    if (SpeechRec) {
      const rec = new SpeechRec();
      rec.lang = lang.value; rec.interimResults = false; rec.maxAlternatives = 1;
      let said = "";
      rec.onresult = (e) => { said = Array.from(e.results).map((r) => r[0].transcript).join(" ").trim(); };
      rec.onerror = (e) => { if (e.error === "not-allowed") toast("The app isn't allowed to use the microphone. Allow it in the browser's site settings."); else if (e.error !== "no-speech" && e.error !== "aborted") toast(`Voice didn't work (${e.error}).`); };
      rec.onend = () => { stop = null; setBusy(false); if (said) onText(said); };
      stop = () => rec.stop();
      setBusy(true);
      try { rec.start(); } catch (e) { stop = null; setBusy(false); fail(e); }
      return;
    }
    // No built-in recognition: record, then Gemini transcribes.
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch { toast("The app isn't allowed to use the microphone. Allow it in the browser's site settings."); return; }
    const chunks = [];
    const mr = new MediaRecorder(stream);
    mr.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const limit = setTimeout(() => stop?.(), 15000);
    mr.onstop = async () => {
      clearTimeout(limit); stream.getTracks().forEach((t) => t.stop()); stop = null;
      setBusy(true, "…"); btn.disabled = true;
      try {
        const ai = await loadAI(fbApp, aiModel(), APP_CHECK_SITE_KEY);
        const text = await ai.transcribe(new Blob(chunks, { type: mr.mimeType }), voiceLangName(lang.value));
        if (text) onText(text); else toast("Didn't catch that. Try again.");
      } catch (e) { console.error(e); toast("Couldn't turn the recording into text. Try again or type it."); }
      btn.disabled = false; setBusy(false);
    };
    stop = () => mr.state !== "inactive" && mr.stop();
    setBusy(true);
    mr.start();
  });
  return h("span", { class: "mic-wrap" }, btn, lang);
}

// Rulebooks are in English: a spoken question in another language becomes English search words (with the AI on).
async function toSearchWords(text) {
  if (!AI_ENABLED || voiceLang().startsWith("en")) return text;
  try {
    const ai = await loadAI(fbApp, aiModel(), APP_CHECK_SITE_KEY);
    const out = await ai.json(`Turn this question about the board game "${game()?.name || ""}" into 2-6 English search keywords as they would appear in an English rulebook. Reply as JSON: {"keywords": "word word word"}.\nQuestion: ${text}`);
    return String(out.keywords || text);
  } catch { return text; }
}

/* ================================================================== stats */

function viewStats() {
  const rooms = state.rooms.filter((r) => r.status === "ended");
  const t = {};
  for (const r of rooms) {
    for (const p of r.players || []) {
      if (p.guest) continue;
      const key = p.temp ? `name:${p.name.toLowerCase()}` : p.playerId;
      const row = (t[key] ||= { name: p.npc ? playerLabel(p) : p.name, npc: !!p.npc, games: 0, wins: 0, draws: 0, last: null, civs: {} });
      row.games++;
      if (r.result?.draw) row.draws++;
      if ((r.result?.winners || []).includes(p.playerId)) { row.wins++; if (p.civ) row.civs[p.civ] = (row.civs[p.civ] || 0) + 1; }
      const d = toDate(r.endedAt) || (r.date ? new Date(r.date) : null);
      if (d && (!row.last || d > row.last)) row.last = d;
    }
  }
  for (const [id, row] of Object.entries(t)) { const pl = !row.npc && state.players.find((x) => x.id === id); if (pl) row.name = pl.name; }
  const rows = Object.values(t).sort((a, b) => b.wins - a.wins || (b.wins / b.games) - (a.wins / a.games) || a.name.localeCompare(b.name));
  render(h("div", { class: "stack" },
    h("h1", {}, `Results: ${house().name} · ${game().name}`),
    h("p", { class: "muted" }, `${game().name} · ${rooms.length} finished game(s). Only games ended with "End game" count. Guest accounts aren't counted. NPCs like the Borg have their own row: when the Borg win, every player lost.`),
    h("div", { class: "panel scroll-x" }, rows.length ? h("table", {},
      h("thead", {}, h("tr", {}, h("th", {}, "Player"), h("th", {}, "Wins"), h("th", {}, "Games"), h("th", {}, "Draws"), h("th", {}, "Win rate"), h("th", {}, "Won with"), h("th", {}, "Last game"))),
      h("tbody", {}, rows.map((x) => h("tr", {},
        h("td", {}, x.npc ? h("span", { class: "muted" }, x.name) : x.name), h("td", {}, h("strong", {}, x.wins)), h("td", {}, x.games), h("td", {}, x.draws || "–"),
        h("td", {}, x.games ? `${Math.round((100 * x.wins) / x.games)}%` : "–"),
        h("td", { class: "small" }, Object.entries(x.civs).sort((a, b) => b[1] - a[1]).map(([c, n]) => h("span", { class: "won-with" }, avatar(c, 20), ` ${c} ×${n}`))),
        h("td", { class: "small" }, fmtDate(x.last))))))
      : h("p", { class: "muted" }, "No finished games yet.")),
    h("div", { class: "panel stack" }, h("h2", {}, "Recent results"),
      rooms.length ? h("div", { class: "list" }, rooms.slice(0, 20).map((r) => h("div", { class: "item" },
        h("a", { class: "title", href: `#/rooms/${r.id}` }, r.title), " ",
        h("span", { class: "muted small" }, `${fmtDate(r.endedAt || r.date)} · ${winnersText(r) === "draw" ? "draw" : winnersText(r) ? `won by ${winnersText(r)}` : "no winner recorded"}`))))
        : h("p", { class: "muted small" }, "None yet."))));
}

/* ===================================================== app admin: accounts */

async function viewAccounts() {
  const snap = await getDocs(collection(db, "users"));
  const order = ["pending", "admin", "member", "blocked"];
  const users = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role) || (a.name || "").localeCompare(b.name || ""));
  const pending = users.filter((u) => u.role === "pending").length;
  render(h("div", { class: "stack" },
    h("h1", {}, "Accounts"),
    h("p", { class: "muted" }, pending ? `${pending} account(s) waiting for approval.` : "Everyone who signs up shows up here for you to approve. Approved people can create houses and join houses they're invited to. \"admin\" here means app admin: approving accounts and importing games."),
    h("div", { class: "panel scroll-x" }, h("table", {},
      h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Email"), h("th", {}, "Joined"), h("th", {}, "Account"))),
      h("tbody", {}, users.map((u) => {
        const self = u.id === uid();
        const sel = h("select", { disabled: self, "aria-label": `Account status for ${u.name}`, onchange: async () => {
          try { await updateDoc(doc(db, "users", u.id), { role: sel.value }); toast(`${u.name}: ${sel.value}.`); } catch (e) { fail(e); sel.value = u.role; }
        } }, order.map((r) => h("option", { value: r }, r === "member" ? "approved" : r)));
        sel.value = u.role;
        return h("tr", {}, h("td", {}, u.name || "?", self ? " (you)" : ""), h("td", { class: "small" }, u.email), h("td", { class: "small" }, fmtDate(u.createdAt)), h("td", {}, sel));
      }))))));
}

/* ================================================================== admin */

let importing = false;
let importMsg = "";
function allFactionNames() {
  const names = [...(game()?.civs || []), ...components().flatMap((c) => c.civs || []), ...components().flatMap((c) => c.npcPlayers || [])];
  return [...new Set(names)];
}
function avatarAdminPanel() {
  const names = allFactionNames();
  if (!names.length) return null;
  return h("div", { class: "panel stack" },
    h("h2", {}, `${game().name}: faction pictures`),
    h("p", { class: "small muted" }, "Each faction gets a coloured badge automatically. Upload your own picture to replace it: you can move and zoom it before saving. Everyone in the app sees it."),
    h("div", { class: "avatar-grid" }, names.map((n) => {
      const input = h("input", { type: "file", accept: "image/*", hidden: true, onchange: async () => {
        const f = input.files[0]; input.value = ""; if (!f) return;
        try {
          const data = await cropImage(f, 256, n);
          if (!data) return;
          await setDoc(doc(db, "avatars", `${state.gameId}__${n.toLowerCase().replace(/[^a-z0-9ąćęłńóśźż]+/g, "-")}`), { game: state.gameId, name: n, data });
          avatarCache.gid = null; await loadAvatars(); toast("Picture saved."); route();
        } catch (e) { fail(e); }
      } });
      return h("div", { class: "avatar-cell" }, avatar(n, 56), h("div", { class: "small" }, n),
        h("div", { class: "row" }, h("button", { class: "small-btn", onclick: () => input.click() }, avatarCache.map[n] ? "Change" : "Upload"),
          avatarCache.map[n] ? h("button", { class: "small-btn danger", onclick: async () => {
            await deleteDoc(doc(db, "avatars", `${state.gameId}__${n.toLowerCase().replace(/[^a-z0-9ąćęłńóśźż]+/g, "-")}`)).catch(fail);
            avatarCache.gid = null; await loadAvatars(); route();
          } }, "Remove") : null), input);
    })));
}
// Crop window: drag the picture to move it, slider / mouse wheel / pinch to zoom. The circle shows what the badge
// will look like; zooming out below "fill" keeps the whole picture (the corners stay see-through).
async function cropImage(file, size, title = "") {
  const url = URL.createObjectURL(file);
  let img;
  try { img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error("That file isn't a picture I can open.")); i.src = url; }); }
  finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
  const V = 280, W = img.naturalWidth, H = img.naturalHeight;
  const cover = V / Math.min(W, H), contain = V / Math.max(W, H);
  const minS = Math.min(contain, cover), maxS = cover * 6;
  let s = cover, cx = W / 2, cy = H / 2;
  const view = h("canvas", { width: V, height: V, class: "crop-canvas" });
  const prevBig = h("canvas", { width: 56, height: 56, class: "crop-prev" });
  const prevSmall = h("canvas", { width: 28, height: 28, class: "crop-prev" });
  const toSlider = (v) => Math.round((1000 * Math.log(v / minS)) / Math.log(maxS / minS));
  const fromSlider = (x) => minS * Math.pow(maxS / minS, x / 1000);
  const zoom = h("input", { type: "range", min: 0, max: 1000, value: toSlider(s), "aria-label": "Zoom", oninput: () => { s = fromSlider(+zoom.value); clamp(); draw(); } });
  const clamp = () => { cx = Math.max(0, Math.min(W, cx)); cy = Math.max(0, Math.min(H, cy)); s = Math.max(minS, Math.min(maxS, s)); };
  const paint = (cv, k) => {
    const c = cv.getContext("2d"); c.clearRect(0, 0, cv.width, cv.height);
    c.imageSmoothingQuality = "high";
    c.drawImage(img, (V / 2 - cx * s) * k, (V / 2 - cy * s) * k, W * s * k, H * s * k);
  };
  const draw = () => { paint(view, 1); paint(prevBig, 56 / V); paint(prevSmall, 28 / V); zoom.value = toSlider(s); };
  // dragging and pinching
  const pts = new Map(); let last = null, pinch = null;
  view.addEventListener("pointerdown", (e) => { view.setPointerCapture(e.pointerId); pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); last = { x: e.clientX, y: e.clientY }; pinch = null; });
  view.addEventListener("pointermove", (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const scale = view.getBoundingClientRect().width / V || 1;
    if (pts.size >= 2) {
      const [a, b] = [...pts.values()]; const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinch) { s *= d / pinch; clamp(); draw(); }
      pinch = d; return;
    }
    if (last) { cx -= (e.clientX - last.x) / scale / s; cy -= (e.clientY - last.y) / scale / s; clamp(); draw(); }
    last = { x: e.clientX, y: e.clientY };
  });
  const up = (e) => { pts.delete(e.pointerId); pinch = null; last = pts.size ? [...pts.values()][0] : null; };
  view.addEventListener("pointerup", up); view.addEventListener("pointercancel", up);
  view.addEventListener("wheel", (e) => { e.preventDefault(); s *= Math.exp(-e.deltaY / 500); clamp(); draw(); }, { passive: false });
  const preset = (label, fn) => h("button", { type: "button", class: "small-btn", onclick: () => { fn(); clamp(); draw(); } }, label);
  const body = h("div", { class: "stack" },
    h("div", { class: "crop-wrap" }, view, h("div", { class: "crop-ring" })),
    h("div", { class: "row" }, h("span", { class: "small muted" }, "−"), h("div", { class: "grow" }, zoom), h("span", { class: "small muted" }, "+")),
    h("div", { class: "row" },
      preset("Fill", () => { s = cover; cx = W / 2; cy = H / 2; }),
      preset("Whole picture", () => { s = contain; cx = W / 2; cy = H / 2; }),
      h("span", { class: "grow" }),
      h("span", { class: "small muted" }, "Preview"), h("span", { class: "crop-prev-wrap" }, prevBig), h("span", { class: "crop-prev-wrap" }, prevSmall)),
    h("p", { class: "small muted" }, "Drag to move. Zoom with the slider, the mouse wheel or two fingers."));
  draw();
  const ok = await dialog(title ? `Picture for ${title}` : "Crop picture", body, [{ label: "Cancel" }, { label: "Save", class: "primary", value: true }]);
  if (!ok) return null;
  const out = h("canvas", { width: size, height: size });
  paint(out, size / V);
  return out.toDataURL("image/webp", 0.85);
}

async function squareImage(file, size) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const c = document.createElement("canvas"); c.width = c.height = size;
    c.getContext("2d").drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, size, size);
    return c.toDataURL("image/webp", 0.8);
  } finally { URL.revokeObjectURL(url); }
}

async function viewAdmin() {
  await loadAvatars();
  const file = h("input", { type: "file", accept: ".json,application/json" });
  const status = h("p", { class: "small muted" }, importMsg);
  const counts = {};
  for (const g of state.games) counts[g.id] = (await getDocs(query(collection(db, "rulePages"), where("game", "==", g.id)))).size;
  render(h("div", { class: "stack" },
    h("h1", {}, "Admin"),
    h("div", { class: "panel stack" },
      h("h2", {}, "Games and rulebooks"),
      h("p", { class: "small muted" }, "Official rule text is shared by every house. Each house keeps its own house rules on top."),
      state.games.length ? h("table", {}, h("tbody", {}, state.games.map((g) => h("tr", {},
        h("td", {}, h("strong", {}, g.name)), h("td", { class: "small" }, `${counts[g.id] || 0} pages`),
        h("td", { class: "small muted" }, g.importedAt ? `imported ${fmtDate(g.importedAt)}` : ""),
        h("td", { class: "small muted" }, g.source || "", g.lastUpdate ? h("div", {}, `Last replaced ${fmtDate(g.lastUpdate.at)}: ${g.lastUpdate.summary}`) : null)))))
        : h("p", { class: "muted" }, "No games yet."),
      h("p", { class: "small" }, "Choose a game's rules file (.json) to add the game, or to replace its official text with a newer version. A pictures file (….pictures.json) adds pictures of the original pages (the “Original page” switch in Rules). House rules, rooms and results are never touched. A backup file (game-rules-backup-….json) opens the restore window."),
      file,
      h("div", {}, h("button", { class: "primary", onclick: async () => {
        if (!file.files[0]) return toast("Choose the rules file first.", true);
        importing = true;
        try {
          const data = JSON.parse(await file.files[0].text());
          const say = (m) => (status.textContent = importMsg = m);
          if (data.format === "page-images/1") await importPictures(data, say);
          else if (data.format === "backup/1") { importing = false; await restoreDialog(data); return; }
          else await importRules(data, say);
        }
        catch (err) { fail(err); status.textContent = importMsg = ""; }
        finally { importing = false; }
        route();
      } }, "Import")),
      status),
    game() ? avatarAdminPanel() : null,
    state.games.some((g) => g.id === "darts") ? null : h("div", { class: "panel row" }, h("span", { class: "grow" }, "🎯 Darts isn't in the game list yet."),
      h("button", { class: "primary", onclick: async (e) => { e.currentTarget.disabled = true; try { await importRules(DARTS_DATA, () => {}); toast("Darts added."); } catch (err) { fail(err); } } }, "Add Darts to the games")),
    game() ? gameSoundPanel() : null,
    AI_ENABLED ? aiModelPanel() : null,
    AI_ENABLED && BENCH_GAME.test(game()?.name || "") ? benchPanel() : null,
    await backupsPanel()));
}

// Pictures of the original pages: one document per page (each well under Firestore's 1 MB limit).
async function importPictures(data, progress) {
  const gid = data.game;
  const g = state.games.find((x) => x.id === gid);
  if (!g) throw new Error(`Import the rules file for this game first (game id "${gid}").`);
  const imgs = data.images || [];
  for (let i = 0; i < imgs.length; i += 12) {
    const batch = writeBatch(db);
    for (const im of imgs.slice(i, i + 12)) {
      batch.set(doc(db, "pagePictures", `${gid}__${im.book}-${String(im.page).padStart(2, "0")}`), { game: gid, book: im.book, page: im.page, w: im.w || 0, h: im.h || 0, data: im.data });
    }
    progress(`Saving pictures ${i + 1}–${Math.min(i + 12, imgs.length)} of ${imgs.length}…`);
    await batch.commit();
  }
  const prevGame = state.games.find((x) => x.id === gid) || {};
  const perBook = { ...(prevGame.pictureBooks || {}) };
  for (const b of new Set(imgs.map((im) => im.book))) delete perBook[b];
  imgs.forEach((im) => {
    const r = (perBook[im.book] ||= { first: im.page, last: im.page, count: 0 });
    r.first = Math.min(r.first, im.page); r.last = Math.max(r.last, im.page); r.count++;
  });
  const extra = [...(prevGame.extraBooks || []).filter((b) => !(data.books || []).some((x) => x.id === b.id)), ...(data.books || [])];
  const count = Object.values(perBook).reduce((n, r) => n + (r.count || 0), 0);
  await updateDoc(doc(db, "games", gid), { pictureCount: count, pictureBooks: perBook, extraBooks: extra });
  pictureCache.clear();
  progress(`Done: ${imgs.length} page pictures saved for ${g.name}. Switch to “Original page” in Rules to see them.`);
  toast("Pictures imported.");
}

async function importRules(data, progress) {
  if (data.format !== "rules-data/2" || !data.game?.id || !Array.isArray(data.pages)) throw new Error("That isn't a rules data file for this app.");
  const g = data.game;
  if (!/^[a-z0-9-]{2,30}$/.test(g.id)) throw new Error("The file has an invalid game id.");
  // Compare with what's already there, so the admin and every house see what changed.
  const before = await getDoc(doc(db, "games", g.id));
  const old = await getDocs(query(collection(db, "rulePages"), where("game", "==", g.id)));
  let lastUpdate = null;
  if (before.exists()) {
    const prev = before.data();
    const when = fmtDate(prev.importedAt);
    if (!(await confirmBox(`Replace the official rules for ${g.name}?`,
      `They were imported ${when}${prev.source ? ` (${prev.source})` : ""}. The new file${data.source ? ` (${data.source})` : ""} replaces that text. House rules, rooms and results are not touched.`, "Replace"))) {
      progress("Import cancelled. Nothing was changed."); return;
    }
    const oldPages = new Map(old.docs.map((d) => [d.id.split("__")[1], d.data()]));
    const changed = [], added = [];
    for (const p of data.pages) {
      const k = pageKey(p), o = oldPages.get(k);
      if (!o) added.push(k);
      else if ((o.text || "") !== (p.text || "") || (o.headings || []).join("|") !== (p.headings || []).join("|")) changed.push(k);
    }
    const newKeys = new Set(data.pages.map(pageKey));
    const removed = [...oldPages.keys()].filter((k) => !newKeys.has(k));
    const oldComps = (prev.components || []).map((c) => c.id), newComps = (g.components || []).map((c) => c.id);
    const addonsAdded = (g.components || []).filter((c) => !oldComps.includes(c.id)).map((c) => c.name);
    const addonsRemoved = (prev.components || []).filter((c) => !newComps.includes(c.id)).map((c) => c.name);
    const settingsChanged = JSON.stringify([prev.components, prev.victoryTypes, prev.civs, prev.starterRules]) !== JSON.stringify([g.components || [], g.victoryTypes || [], g.civs || [], (data.houseRules || []).map((r) => ({ title: r.title, body: r.body, refs: r.refs || [], tags: r.tags || [], ...(r.component ? { component: r.component } : {}) }))]);
    const parts = [];
    if (changed.length) parts.push(`${changed.length} page(s) changed`);
    if (added.length) parts.push(`${added.length} added`);
    if (removed.length) parts.push(`${removed.length} removed`);
    if (addonsAdded.length) parts.push(`new add-ons: ${addonsAdded.join(", ")}`);
    if (addonsRemoved.length) parts.push(`add-ons dropped: ${addonsRemoved.join(", ")}`);
    if (!parts.length && settingsChanged) parts.push("factions, add-ons or win types updated");
    lastUpdate = {
      summary: parts.join(", ") || "no changes to the text",
      changedPages: [...changed, ...added].slice(0, 200), removedPages: removed.slice(0, 200),
      previousImport: prev.importedAt || null, previousSource: prev.source || "",
    };
  }
  progress("Saving game…");
  await setDoc(doc(db, "games", g.id), {
    ...(lastUpdate ? { lastUpdate: { ...lastUpdate, at: serverTimestamp(), byName: myName() } } : {}),
    name: g.name, short: g.short || g.name, books: g.books || [], civs: g.civs || [], victoryTypes: g.victoryTypes || [],
    components: g.components || [],
    toc: g.toc || [],
    officialName: g.officialName || "",
    civColors: g.civColors || {},
    setup: g.setup || null,
    colors: g.colors || [],
    playerCount: g.playerCount || null,
    openQuestions: g.openQuestions || [],
    notes: (g.notes || []).map((n) => ({ title: n.title, text: n.text, refs: n.refs || [], ...(n.component ? { component: n.component } : {}) })),
    starterRules: (data.houseRules || []).map((r) => ({ title: r.title, body: r.body, refs: r.refs || [], tags: r.tags || [], ...(r.component ? { component: r.component } : {}) })),
    source: data.source || "", importedAt: serverTimestamp(), importedByName: myName(), pageCount: data.pages.length,
    // keep the page pictures that were imported separately
    ...(before.exists() ? Object.fromEntries(["pictureCount", "pictureBooks", "extraBooks"].filter((k) => before.data()[k] !== undefined).map((k) => [k, before.data()[k]])) : {}),
  });
  const keep = new Set(data.pages.map((p) => `${g.id}__${pageKey(p)}`));
  const ops = [
    ...data.pages.map((p) => (b) => b.set(doc(db, "rulePages", `${g.id}__${pageKey(p)}`), { game: g.id, book: p.book, page: p.page, headings: p.headings || [], text: p.text || "" })),
    ...old.docs.filter((d) => !keep.has(d.id)).map((d) => (b) => b.delete(d.ref)),
  ];
  for (let i = 0; i < ops.length; i += 400) {
    const batch = writeBatch(db);
    ops.slice(i, i + 400).forEach((op) => op(batch));
    progress(`Saving pages ${i + 1}–${Math.min(i + 400, ops.length)} of ${ops.length}…`);
    await batch.commit();
  }
  if (state.gameId !== g.id) { state.gameId = g.id; localStorage.setItem("gameId", g.id); restartHouse(); }
  state.pagesFor = null;
  drawPickers();
  progress(`Done: ${data.pages.length} pages loaded for ${g.name}.${lastUpdate ? ` Replaced the earlier version: ${lastUpdate.summary}.` : ""}${data.houseRules?.length ? ` Its ${data.houseRules.length} starter house rules can be added from each house's House rules page.` : ""}`);
  toast("Rules imported.");
}

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h("a", { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
function plain(v) {
  if (v?.toDate) return v.toDate().toISOString();
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
}
async function exportBackup(only = null) {
  toast("Preparing backup…");
  const snap = await makeSnapshot(only ? [only] : null);
  download(`game-rules-backup-${only ? `${only.name}-`.replace(/[^\w. -]/g, "") : ""}${today()}.json`, JSON.stringify(snap), "application/json");
}

function aiModelPanel() {
  const input = h("input", { type: "text", value: aiModel(), "aria-label": "AI model", spellcheck: false });
  const out = h("p", { class: "small muted" }, `Default in the app's code: ${AI_MODEL}.`);
  const test = async () => {
    out.textContent = `Asking ${input.value.trim()}…`;
    const ai = await loadAI(fbApp, input.value.trim(), APP_CHECK_SITE_KEY);
    const r = await ai.json('Reply exactly with this JSON: {"ok": true}');
    if (!r?.ok) throw new Error("The model answered, but not as expected.");
    out.textContent = `✓ ${input.value.trim()} works.`;
  };
  return h("div", { class: "panel stack" },
    h("h2", {}, "AI model"),
    h("p", { class: "small" }, "Google retires Gemini models every year or so. When that happens, Ask AI shows a message saying the model isn't available. Then put a newer model name here (the list is in ",
      h("a", { href: "https://firebase.google.com/docs/ai-logic/models", target: "_blank", rel: "noopener" }, "Firebase's model list"), "; pick a “flash-lite” or “flash” one), test it and save."),
    h("p", { class: "small" }, `With the default (${AI_MODEL}), the AI reads the whole rulebook for every question. With a smarter model here, it works in two steps instead: ${AI_MODEL} quickly finds the pages that matter (plus the pages they refer to), then the smarter model reads only those and thinks. That keeps the smarter model fast. If it's over its free limit, the fast one answers.`),
    h("div", { class: "row" }, h("div", { class: "grow" }, input),
      h("button", { onclick: () => test().catch((e) => { out.textContent = `✗ ${e.message}`; }) }, "Test"),
      h("button", { class: "primary", onclick: async () => {
        const name = input.value.trim();
        if (!/^[a-z0-9][a-z0-9.\-]{2,60}$/i.test(name)) return toast("That doesn't look like a model name.", true);
        try {
          await setDoc(doc(db, "settings", "app"), { aiModel: name === AI_MODEL ? "" : name, updatedAt: serverTimestamp(), updatedByName: myName() }, { merge: true });
          state.settings = { ...(state.settings || {}), aiModel: name === AI_MODEL ? "" : name };
          toast(`Ask AI now uses ${name}.`);
        } catch (e) { fail(e); }
      } }, "Save")),
    out);
}


// Compare AI models on questions from a real game night, scored against reviewed answers.
const benchUi = { models: BENCH_MODELS.join("\n"), running: false, results: null, log: "" };
function benchPanel() {
  // the Admin page can be redrawn while the test runs, so always write into the elements on screen now
  const box0 = h("div", { class: "stack", id: "bench-box" });
  const live = (id, fallback) => document.getElementById(id) || fallback;
  const area = h("textarea", { rows: 6, spellcheck: false, "aria-label": "Models to compare", oninput: (e) => { benchUi.models = e.target.value; } }, benchUi.models);
  const progress = h("p", { class: "small muted", id: "bench-progress" }, benchUi.log);
  const say = (t) => { benchUi.log = t; live("bench-progress", progress).textContent = t; };
  const altId = () => sourceList().find((x) => x.id !== "official")?.id || "official";
  const draw = () => {
    const R = benchUi.results;
    const box = live("bench-box", box0);
    if (!R) return box.replaceChildren();
    const rows = R.models.map((m) => {
      const done = R.items.map((it) => it.by[m.label]).filter(Boolean);
      const pts = done.reduce((n, x) => n + (x.score || 0), 0), of = R.items.reduce((n, it) => n + it.of, 0);
      const okTimes = done.filter((x) => !x.error).map((x) => x.ms);
      return { m, pct: of ? Math.round((100 * pts) / of) : 0, pts, of, sec: okTimes.length ? okTimes.reduce((a, b) => a + b, 0) / okTimes.length / 1000 : 0, errs: done.filter((x) => x.error).length };
    }).sort((a, b) => b.pct - a.pct || a.sec - b.sec);
    box.replaceChildren(
      h("div", { class: "table-wrap" }, h("table", {},
        h("thead", {}, h("tr", {}, h("th", {}, "Model"), h("th", {}, "Score"), h("th", {}, "Avg time"), h("th", {}, "Errors"), h("th", {}, ""))),
        h("tbody", {}, rows.map((r, i) => h("tr", {},
          h("td", {}, (i === 0 ? "🏆 " : "") + r.m.label),
          h("td", {}, `${r.pct}% (${r.pts}/${r.of})`),
          h("td", {}, r.sec ? `${r.sec.toFixed(1)} s` : "–"),
          h("td", {}, String(r.errs)),
          h("td", {}, h("button", { class: "small-btn", onclick: async () => {
            try {
              await setDoc(doc(db, "settings", "app"), { aiModel: r.m.name === AI_MODEL ? "" : r.m.name, updatedAt: serverTimestamp(), updatedByName: myName() }, { merge: true });
              state.settings = { ...(state.settings || {}), aiModel: r.m.name === AI_MODEL ? "" : r.m.name };
              toast(`Ask AI now uses ${r.m.name}.`);
            } catch (e) { fail(e); }
          } }, "Use this"))))))),
      h("p", { class: "small muted" }, "The score checks whether each answer says the key points of the reviewed answer, so it's a rough guide: open the questions below to read the answers yourself."),
      ...R.items.map((it) => h("details", {},
        h("summary", {}, `${it.q} (${it.source === "alt" ? "UCR" : "official"})`),
        h("p", { class: "small" }, h("strong", {}, "Reviewed answer: "), it.ref),
        ...R.models.map((m) => {
          const x = it.by[m.label];
          if (!x) return null;
          return h("div", { class: "item stack-tight" },
            h("strong", {}, `${m.label}: ${x.error ? "error" : `${x.score}/${it.of}`} · ${(x.ms / 1000).toFixed(1)} s`),
            x.error ? h("p", { class: "small muted" }, x.error) : h("div", { class: "small pre" }, x.answer),
            x.hits ? h("p", { class: "small muted" }, x.hits.map((p) => `${p.ok ? "✓" : "✗"} ${p.label}`).join(" · ")) : null);
        }))));
  };
  const run = async () => {
    if (benchUi.running) return;
    const models = benchUi.models.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
      const two = /\s+two-?step$/i.test(l), name = l.replace(/\s+two-?step$/i, "").trim();
      return { label: l, name, mode: two ? "two" : name === AI_MODEL ? "whole" : "two" };
    });
    if (!models.length) return toast("Add at least one model.", true);
    benchUi.running = true;
    benchUi.results = { models, items: BENCH.map((b) => ({ ...b, of: b.points.length, by: {} })) };
    const saved = { key: chat.key, turns: chat.turns };
    const total = models.length * BENCH.length;
    let n = 0;
    try {
      for (const m of models) {
        for (const it of benchUi.results.items) {
          n++;
          say(`${n}/${total}: ${m.label}, “${it.q.slice(0, 50)}…”`);
          chat.key = null; // no chat history in the test
          const source = it.source === "alt" ? altId() : "official";
          const t0 = performance.now();
          let res = null, error = null;
          for (let attempt = 0; attempt < 2 && !res; attempt++) {
            try { res = await answerQuestion(it.q, source, { model: m.name, mode: m.mode, bench: true }); }
            catch (e) {
              error = e?.quota === "minute" ? "Over the per-minute free limit." : e?.quota === "day" ? "Over the daily free limit." : String(e?.message || e);
              if (e?.quota === "minute" && attempt === 0) { say(`${n}/${total}: free limit, waiting 40 s…`); await new Promise((ok) => setTimeout(ok, 40000)); }
              else break;
            }
          }
          const ms = performance.now() - t0;
          it.by[m.label] = res ? { answer: res.answer, ms, ...grade(it, res.answer) } : { error, ms, score: 0 };
          draw();
          await new Promise((ok) => setTimeout(ok, 3000));
        }
      }
      say(`Done: ${total} answers.`);
    } finally {
      chat.key = saved.key; chat.turns = saved.turns;
      benchUi.running = false;
    }
  };
  draw();
  return h("div", { class: "panel stack" },
    h("h2", {}, "Compare AI models"),
    h("p", { class: "small" }, `Asks each model ${BENCH.length} Star Trek questions from a real game night and scores the answers against reviewed ones. One model per line; add “two-step” to make ${AI_MODEL} find the pages first. Takes a few minutes; keep this page open. Uses your free AI limits.`),
    area,
    h("div", { class: "row" }, h("button", { class: "primary", onclick: () => run().catch(fail) }, "Run the test"), progress),
    box0);
}

/* =============================================================== add a game */

// Two ways in: ready-made files (.rules.json + .pictures.json), or rulebook PDFs that the app reads
// (text + page pictures) and Gemini turns into game info, following FORMAT_GUIDE (game-format.js).
const addUi = { books: [], name: "", language: "", hint: "", pictures: true, read: null, info: null, json: "", log: [] };
let pdfMod = null;
const pdfLib = async () => (pdfMod ||= await import("./pdf-import.js"));

async function waitForGame(gid, ms = 15000) {
  const t0 = Date.now();
  while (!state.games.some((g) => g.id === gid)) { if (Date.now() - t0 > ms) throw new Error("The game didn't show up after saving. Reload and import the pictures file again."); await new Promise((r) => setTimeout(r, 300)); }
}

async function importGameFiles(files, say) {
  const parsed = [];
  for (const f of files) {
    say(`Reading ${f.name}…`);
    try { parsed.push({ name: f.name, data: JSON.parse(await f.text()) }); } catch { throw new Error(`${f.name} isn't valid JSON.`); }
  }
  const rules = parsed.filter((x) => x.data.format === "rules-data/2");
  const pics = parsed.filter((x) => x.data.format === "page-images/1");
  const other = parsed.filter((x) => !rules.includes(x) && !pics.includes(x));
  if (other.length) throw new Error(`${other.map((x) => x.name).join(", ")}: not a rules or pictures file for this app.`);
  for (const r of rules) {
    const v = validateRulesData(r.data);
    if (v.errors.length) throw new Error(`${r.name}: ${v.errors.join(" ")}`);
    if (v.warnings.length && !(await confirmBox(`${r.name}: ${v.warnings.length} thing(s) to check`, h("ul", { class: "small" }, v.warnings.slice(0, 12).map((w) => h("li", {}, w))), "Import anyway"))) return say("Import cancelled.");
    await importRules(r.data, say);
  }
  for (const p of pics) { await waitForGame(p.data.game); await importPictures(p.data, say); }
  return rules[0]?.data.game.id || pics[0]?.data.game;
}

function viewAddGame() {
  const status = h("p", { class: "small muted" });
  const say = (t) => { status.textContent = t; };
  const ready = h("input", { type: "file", accept: ".json,application/json", multiple: true });
  const guideBtn = h("div", { class: "row" },
    h("button", { onclick: () => download("game-rules-format-guide.md", FORMAT_GUIDE, "text/markdown") }, "Download the instructions"),
    h("button", { onclick: () => navigator.clipboard.writeText(FORMAT_GUIDE).then(() => toast("Copied. Paste it into the AI with your PDFs.")).catch(fail) }, "Copy them"));
  render(h("div", { class: "stack" },
    h("h1", {}, "Add a game"),
    h("div", { class: "panel stack" },
      h("h2", {}, "1 · I have the game files"),
      h("p", { class: "small muted" }, "Pick the game's .rules.json and, if you have it, its .pictures.json (both at once is fine). The rules go in first, then the pictures."),
      ready,
      h("div", { class: "row" }, h("button", { class: "primary", onclick: async (e) => {
        if (!ready.files.length) return toast("Choose the files first.", true);
        e.currentTarget.disabled = true;
        try { const gid = await importGameFiles([...ready.files], say); if (gid) { selectGame(gid); toast("Game added."); } } catch (err) { say(err.message); fail(err); }
        e.target.disabled = false;
      } }, "Import")),
      status),
    AI_ENABLED ? addFromPdfPanel() : h("div", { class: "panel" }, h("h2", {}, "2 · From rulebook PDFs"), h("p", { class: "muted small" }, "This needs the AI, which is switched off in config.js.")),
    h("div", { class: "panel stack" },
      h("h2", {}, "3 · Prepare the files with another AI"),
      h("p", { class: "small" }, "The instructions the app gives Gemini, written out in full. Give them to any AI (Claude, ChatGPT, Gemini…) together with the rulebook PDFs and ask for the .rules.json file, then import it in step 1. Bigger AIs usually do a better job on long or messy rulebooks."),
      guideBtn)));
}

function addFromPdfPanel() {
  const box = h("div", { class: "panel stack" });
  const log = h("div", { class: "small muted add-log" });
  const say = (t) => { addUi.log.push(t); log.replaceChildren(...addUi.log.slice(-6).map((x) => h("div", {}, x))); };
  const draw = () => {
    const pdfIn = h("input", { type: "file", accept: "application/pdf,.pdf", multiple: true, onchange: () => {
      for (const f of pdfIn.files) {
        const base = f.name.replace(/\.pdf$/i, "").replace(/^[0-9a-f]{8}-/, "").replace(/[_]+/g, " ").trim();
        addUi.books.push({ file: f, title: base, short: base.slice(0, 18), id: "" });
      }
      addUi.read = null; addUi.info = null; draw();
    } });
    const bookRows = addUi.books.map((b, i) => h("div", { class: "row add-book" },
      h("span", { class: "small muted" }, `${i + 1}.`),
      h("div", { class: "grow stack" },
        h("input", { type: "text", value: b.title, placeholder: "Full title (edition)", "aria-label": "Book title", oninput: (e) => { b.title = e.target.value; } }),
        h("div", { class: "row" }, h("input", { type: "text", value: b.short, placeholder: "Short name", "aria-label": "Short name", maxlength: 20, oninput: (e) => { b.short = e.target.value; } }),
          h("span", { class: "small muted" }, `${b.file.name} · ${(b.file.size / 1048576).toFixed(1)} MB`))),
      h("button", { class: "small-btn", "aria-label": "Remove", onclick: () => { addUi.books.splice(i, 1); addUi.read = null; draw(); } }, "✕")));
    const read = addUi.read;
    const empty = read ? read.pages.filter((p) => p.chars < 30) : [];
    box.replaceChildren(
      h("h2", {}, "2 · From rulebook PDFs (AI builds the game)"),
      h("p", { class: "small muted" }, "The app reads each PDF here on this device: the text of every page and a picture of it. Then Gemini works out the factions, add-ons, ways to win, setup, contradictions and open questions. You check the result before anything is saved."),
      h("div", { class: "row" },
        h("div", { class: "grow" }, h("input", { type: "text", value: addUi.name, placeholder: "Game name, e.g. Lords of Waterdeep", "aria-label": "Game name", oninput: (e) => { addUi.name = e.target.value; } })),
        h("div", {}, h("input", { type: "text", value: addUi.language, placeholder: "Language (e.g. Polish)", "aria-label": "Language", oninput: (e) => { addUi.language = e.target.value; } }))),
      h("textarea", { rows: 2, placeholder: "Anything the AI should know (optional): which book is an expansion, a variant you never play…", oninput: (e) => { addUi.hint = e.target.value; } }, addUi.hint),
      h("div", { class: "stack" }, h("strong", {}, "Rulebooks (one PDF each: base rules, expansions, FAQ…)"), bookRows, pdfIn),
      h("label", { class: "row" }, h("input", { type: "checkbox", checked: addUi.pictures, onchange: (e) => { addUi.pictures = e.target.checked; } }), h("span", { class: "small" }, "Also make page pictures (for the “Original page” switch)")),
      h("div", { class: "row" },
        h("button", { class: read ? "" : "primary", disabled: !addUi.books.length, onclick: (e) => run(e, readPdfs) }, read ? "Read the PDFs again" : "Read the PDFs"),
        read && empty.length && addUi.pictures ? h("button", { onclick: (e) => run(e, () => transcribe(empty)) }, `Let the AI read ${empty.length} page(s) without text`) : null,
        read ? h("button", { class: addUi.info ? "" : "primary", onclick: (e) => run(e, buildInfo) }, addUi.info ? "Build the game info again" : "Build the game info with AI") : null),
      read ? h("p", { class: "small" }, `Read ${read.pages.length} pages from ${addUi.books.length} PDF(s): ${read.pages.filter((p) => p.chars >= 30).length} with text${empty.length ? `, ${empty.length} without (pictures or scans${addUi.pictures ? "; the AI can read those from their pictures" : ""})` : ""}.`) : null,
      log,
      addUi.info ? reviewPanel() : null);
  };
  const run = async (e, fn) => {
    const btn = e.currentTarget; btn.disabled = true;
    try { await fn(); } catch (err) { say(`✗ ${err.message}`); fail(err); }
    btn.disabled = false; draw();
  };
  const books = () => {
    const used = new Set();
    return addUi.books.map((b, i) => {
      let id = slug(b.short || b.title, 12); if (used.has(id)) id = `${id}${i + 1}`; used.add(id);
      return { id, short: (b.short || b.title).slice(0, 20), title: b.title || b.short, aliases: [] };
    });
  };
  const readPdfs = async () => {
    const { readPdf } = await pdfLib();
    const bs = books(); const pages = [], images = [];
    for (let i = 0; i < addUi.books.length; i++) {
      const r = await readPdf(addUi.books[i].file, { book: bs[i].id, pictures: addUi.pictures, progress: say });
      pages.push(...r.pages); images.push(...r.images);
      say(`✓ ${addUi.books[i].file.name}: ${r.pageCount} pages`);
    }
    addUi.read = { books: bs, pages, images }; addUi.info = null;
  };
  const transcribe = async (list) => {
    const ai = await loadAI(fbApp, aiModel(), APP_CHECK_SITE_KEY);
    let n = 0;
    for (const p of list) {
      const img = addUi.read.images.find((x) => x.book === p.book && x.page === p.page);
      if (!img) continue;
      say(`AI reading ${p.book} p.${p.page} (${++n} of ${list.length})…`);
      const r = await ai.json([{ text: promptTranscribe(addUi.language) }, { inlineData: { mimeType: "image/webp", data: img.data.split(",")[1] } }]);
      p.text = String(r?.text || "").trim(); p.headings = Array.isArray(r?.headings) ? r.headings.map(String).slice(0, 30) : [];
      p.chars = p.text.replace(/\s/g, "").length; p.aiRead = true;
    }
    say(`✓ The AI read ${n} page(s).`);
  };
  const buildInfo = async () => {
    const ai = await loadAI(fbApp, aiModel(), APP_CHECK_SITE_KEY);
    const rd = addUi.read;
    const pagesText = pagesBlock(rd.pages.filter((p) => p.chars >= 30), rd.books);
    const ctx = { books: rd.books, name: addUi.name, language: addUi.language, hint: addUi.hint, pagesText };
    say("AI: factions, add-ons, ways to win, contents… (this can take a minute)");
    const ov = await ai.json(promptOverview(ctx));
    const civs = (Array.isArray(ov.civs) ? ov.civs : []).map(String);
    let components = Array.isArray(ov.components) && ov.components.length ? ov.components : [{ id: "base", name: "Base game", base: true, civs, pages: [] }];
    if (!components.some((c) => c.base)) components[0].base = true;
    say("AI: setup for every player, factions and premade setups…");
    const su = await ai.json(promptSetup({ ...ctx, civs, components }));
    say("AI: looking for contradictions and unclear rules…");
    const nq = await ai.json(promptNotes({ ...ctx, components }));
    const name = String(ov.name || addUi.name || rd.books[0].title);
    const id = slug(addUi.name || name);
    addUi.info = {
      format: "rules-data/2",
      source: `${rd.books.map((b) => b.title).join("; ")} — read from PDF ${today()}, game info by ${aiModel()}`,
      game: { id, name, short: String(ov.short || name).slice(0, 16), books: rd.books, civs, colors: ov.colors || [], playerCount: ov.playerCount || {},
        victoryTypes: ov.victoryTypes || [], components, toc: ov.toc || [], setup: su.setup || su || {}, notes: nq.notes || [], openQuestions: nq.openQuestions || [] },
      pages: rd.pages.filter((p) => p.chars >= 30).map((p) => ({ book: p.book, page: p.page, headings: p.headings, text: p.text })),
      houseRules: [],
    };
    addUi.json = JSON.stringify(addUi.info.game, null, 2);
    say("✓ Done. Check the result below.");
  };
  const reviewPanel = () => {
    const d = addUi.info, g = d.game;
    const v = validateRulesData(d);
    const exists = state.games.some((x) => x.id === g.id);
    const ta = h("textarea", { rows: 16, class: "mono small", spellcheck: false, "aria-label": "Game info (JSON)" }, addUi.json);
    const applyEdits = () => {
      try { const ng = JSON.parse(ta.value); d.game = { ...ng, books: ng.books || g.books }; addUi.json = ta.value; return true; }
      catch (e) { toast(`The game info isn't valid JSON: ${e.message}`, true); return false; }
    };
    const pics = () => ({ format: "page-images/1", game: d.game.id, books: [], images: addUi.read.images });
    const list = (label, arr) => h("li", {}, h("strong", {}, `${label}: `), arr.length ? arr.join(", ") : h("span", { class: "muted" }, "none"));
    return h("div", { class: "stack add-review" },
      h("h3", {}, "Check before saving"),
      h("ul", { class: "small" },
        h("li", {}, h("strong", {}, "Game: "), `${g.name} (id ${g.id}${exists ? " — replaces the game already in the app" : ""})`),
        h("li", {}, h("strong", {}, "Players: "), `${g.playerCount?.min ?? "?"}–${g.playerCount?.max ?? "?"}`),
        list("Factions", g.civs || []),
        list("Add-ons", (g.components || []).map((c) => `${c.name}${c.base ? " (base)" : ""}`)),
        list("Ways to win", g.victoryTypes || []),
        list("Premade setups", (g.setup?.boards || []).map((b) => b.name)),
        h("li", {}, h("strong", {}, "Settled contradictions: "), String((g.notes || []).length), " · ", h("strong", {}, "Open questions to vote on: "), String((g.openQuestions || []).length)),
        h("li", {}, h("strong", {}, "Pages: "), `${d.pages.length} with text`, addUi.read.images.length ? `, ${addUi.read.images.length} pictures` : "")),
      v.errors.length ? h("div", { class: "notice" }, h("strong", {}, "Must fix: "), h("ul", { class: "small" }, v.errors.map((x) => h("li", {}, x)))) : null,
      v.warnings.length ? h("details", {}, h("summary", { class: "small" }, `${v.warnings.length} thing(s) worth a look`), h("ul", { class: "small" }, v.warnings.map((x) => h("li", {}, x)))) : null,
      h("details", {}, h("summary", { class: "small" }, "Edit the game info (JSON)"),
        h("p", { class: "small muted" }, "Everything except the page text. Fix names, add a faction, remove a wrong add-on… then press Check."), ta,
        h("button", { class: "small-btn", onclick: () => { if (applyEdits()) { toast("Checked."); draw(); } } }, "Check")),
      h("div", { class: "row" },
        h("button", { class: "primary", disabled: !!v.errors.length, onclick: async (e) => {
          if (!applyEdits()) return;
          const btn = e.currentTarget; btn.disabled = true;
          try {
            await importRules(d, say);
            if (addUi.read.images.length) { await waitForGame(d.game.id); await importPictures(pics(), say); }
            selectGame(d.game.id); toast(`${d.game.name} added.`);
          } catch (err) { say(`✗ ${err.message}`); fail(err); }
          btn.disabled = false;
        } }, exists ? "Replace the game in the app" : "Save the game to the app"),
        h("button", { onclick: () => { if (!applyEdits()) return; download(`${d.game.id}.rules.json`, JSON.stringify(d), "application/json");
          if (addUi.read.images.length) setTimeout(() => download(`${d.game.id}.pictures.json`, JSON.stringify(pics()), "application/json"), 400); } }, "Download the files")),
      h("p", { class: "small muted" }, "Keep the downloaded files: they're your copy, and another AI can improve them later (step 3)."));
  };
  draw();
  return box;
}

/* ================================================================== darts */

// One phone keeps score, like a chalkboard app. The game in progress lives on this device (it survives a reload);
// finished games are saved to the house (houses/{hid}/darts) for the history and the leaderboard.
const dartsKey = () => `darts-live-${state.houseId}`;
const dartsLoad = () => { try { return JSON.parse(localStorage.getItem(dartsKey()) || "null"); } catch { return null; } };
const dartsStore = (g) => { try { g ? localStorage.setItem(dartsKey(), JSON.stringify(g)) : localStorage.removeItem(dartsKey()); } catch {} };
const dartsPrefs = () => { try { return JSON.parse(localStorage.getItem("darts-prefs") || "{}"); } catch { return {}; } };
const dartsUi = { mult: 1, history: [], sub: null };
const MARK = ["", "/", "✕", "ⓧ"];

// The darts page can be opened from a game room (#/darts?room=ID): the room's players are filled in.
function dartsRoom() { const id = parseRoute().params?.get?.("room") || dartsUi.roomId; return id ? state.rooms.find((r) => r.id === id) || null : null; }
function viewDarts() {
  stopListeners(state.viewSubs);
  dartsUi.roomId = parseRoute().params?.get?.("room") || null;
  dartsUi.setup = null;
  state.viewSubs.push(onSnapshot(hcol("darts"), (snap) => {
    dartsUi.history = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (toDate(b.createdAt)?.getTime() || Date.now()) - (toDate(a.createdAt)?.getTime() || Date.now()));
    if (!dartsLoad() && document.querySelector(".darts-setup")) dartsSetup();
  }, () => {}));
  const g = dartsLoad();
  const room = dartsRoom();
  if (g && (!room || g.roomId === room.id)) return dartsBoard(g);
  if (room) return dartsSetup({ mode: dartsPrefs().mode, doubleOut: dartsPrefs().doubleOut, players: (room.players || []).filter((p) => !p.npc).map((p) => ({ name: p.name, playerId: p.temp || p.guest ? null : p.playerId })) });
  return dartsSetup();
}
const dartsBack = () => { const r = dartsRoom(); return r ? h("a", { class: "btn small-btn primary", href: isGuest() ? "#/room" : `#/rooms/${r.id}`, onclick: () => document.body.classList.remove("darts-mode") }, "← Back to the game") : null; };

function appendDartsLeaderboard() {
  const main = document.getElementById("main"); if (!main) return;
  const slot = h("div", { class: "stack" }); main.append(slot);
  state.viewSubs.push(onSnapshot(hcol("darts"), (snap) => {
    dartsUi.history = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (toDate(b.createdAt)?.getTime() || Date.now()) - (toDate(a.createdAt)?.getTime() || Date.now()));
    slot.replaceChildren(dartsHistoryPanel());
  }, () => {}));
}

function dartsSetup(preset = null) {
  const prefs = dartsPrefs();
  const from = preset || dartsUi.setup || prefs;   // a redraw (new history) keeps what's on screen
  let mode = from.mode || prefs.mode || "cutthroat";
  let doubleOut = from.doubleOut ?? prefs.doubleOut ?? true;
  let chosen = (from.players || []).map((p) => ({ name: p.name, playerId: p.playerId || null }));
  const box = h("div", { class: "stack" });
  const draw = () => {
    dartsUi.setup = { mode, doubleOut, players: chosen };
    const modeRow = h("div", { class: "chips" }, Object.entries(DART_MODES).map(([id, m]) =>
      h("button", { class: "chip" + (id === mode ? " on" : ""), onclick: () => { mode = id; draw(); } }, m.label)));
    const known = state.players || [];
    const isOn = (p) => chosen.some((c) => (c.playerId && c.playerId === p.id) || c.name === p.name);
    const nameIn = h("input", { type: "text", placeholder: "Add a name", maxlength: 30, onkeydown: (e) => { if (e.key === "Enter") addName(); } });
    const addName = () => { const n = nameIn.value.trim(); if (!n) return; if (chosen.length >= 8) return toast("8 players at most.", true);
      const p = known.find((k) => k.name.toLowerCase() === n.toLowerCase());
      if (!chosen.some((c) => c.name.toLowerCase() === n.toLowerCase())) chosen.push({ name: p?.name || n, playerId: p?.id || null }); draw(); };
    const move = (i, d) => { const j = i + d; if (j < 0 || j >= chosen.length) return; [chosen[i], chosen[j]] = [chosen[j], chosen[i]]; draw(); };
    box.replaceChildren(
      h("div", { class: "panel stack darts-setup" },
        dartsBack(),
        h("div", { class: "spread" }, h("h2", {}, dartsRoom() ? `🎯 Scoreboard · ${dartsRoom().title}` : "🎯 New darts game"),
          state.games.some((g) => g.id === "darts") ? h("a", { class: "small", href: "#/rules", onclick: () => { if (!isDarts()) selectGame("darts"); } }, "📖 Rules") : null),
        modeRow,
        h("p", { class: "muted small" }, DART_MODES[mode].help),
        DART_MODES[mode].kind === "x01" ? h("label", { class: "row" }, h("input", { type: "checkbox", checked: doubleOut, onchange: (e) => { doubleOut = e.target.checked; } }), h("span", {}, "Double out")) : null,
        h("h3", {}, "Players"),
        known.length ? h("div", { class: "chips" }, known.map((p) => h("button", { class: "chip" + (isOn(p) ? " on" : ""), onclick: () => {
          if (isOn(p)) chosen = chosen.filter((c) => !((c.playerId && c.playerId === p.id) || c.name === p.name));
          else if (chosen.length < 8) chosen.push({ name: p.name, playerId: p.id });
          draw(); } }, p.name))) : null,
        h("div", { class: "row" }, h("div", { class: "grow" }, nameIn), h("button", { onclick: addName }, "Add")),
        chosen.length ? h("ol", { class: "darts-order" }, chosen.map((c, i) => h("li", { class: "row" },
          h("span", { class: "grow" }, c.name, i === 0 ? h("span", { class: "muted small" }, " · throws first") : null),
          h("button", { class: "small-btn", "aria-label": "Move up", onclick: () => move(i, -1) }, "↑"),
          h("button", { class: "small-btn", "aria-label": "Move down", onclick: () => move(i, 1) }, "↓"),
          h("button", { class: "small-btn", "aria-label": "Remove", onclick: () => { chosen.splice(i, 1); draw(); } }, "✕")))) : h("p", { class: "muted small" }, "Pick players above or add names."),
        h("div", { class: "row" },
          chosen.length > 1 ? h("button", { onclick: () => { chosen = shuffled(chosen); draw(); } }, "🎲 Shuffle order") : null,
          chosen.length > 2 ? h("button", { onclick: () => { chosen = [chosen[0], ...shuffled(chosen.slice(1))]; draw(); } }, `Keep ${chosen[0].name} first, shuffle the rest`) : null,
          chosen.length > 1 ? h("button", { onclick: () => { const k = Math.floor(Math.random() * chosen.length); chosen = [...chosen.slice(k), ...chosen.slice(0, k)]; draw(); toast(`${chosen[0].name} throws first.`); } }, "🎲 Random first") : null,
          h("button", { class: "primary", disabled: !chosen.length, onclick: () => {
            try { localStorage.setItem("darts-prefs", JSON.stringify({ mode, doubleOut, players: chosen })); } catch {}
            const g = { id: randomCode(), mode, doubleOut, players: chosen, throws: [], startedAt: Date.now(), roomId: dartsRoom()?.id || null };
            dartsStore(g); dartsBoard(g);
          } }, "Start"))),
      dartsHistoryPanel());
  };
  draw();
  render(box);
}

function dartsBoard(g) {
  const st = dartsReplay(g);
  const mode = DART_MODES[g.mode];
  const N = g.players.length;
  const save = () => { dartsStore(g); dartsBoard(g); };
  const throwDart = (n, m) => {
    if (st.winner !== null) return;
    const t = { n, m: n === 0 ? 1 : m };
    if (!validThrow(t)) return toast("That isn't on the board.", true);
    g.throws.push(t); dartsUi.mult = 1;
    const after = dartsReplay(g);
    if (after.winner !== null) { dartsStore(g); dartsSaveResult(g, after); }
    else if (after.bust && after.lastBust === st.cur) toast(`Bust! ${g.players[st.cur].name} goes back to ${after.scores[st.cur]}.`);
    save();
  };
  const undo = async () => {
    if (!g.throws.length) return;
    if (g.savedId) {
      try { await deleteDoc(hdoc("darts", g.savedId)); } catch (e) { return fail(e); }
      delete g.savedId;
    }
    g.throws.pop(); dartsUi.mult = 1; save();
  };
  const endTurn = () => { if (st.winner === null) { g.throws.push({ end: true }); save(); } };
  const quit = async () => {
    if (g.throws.length && st.winner === null && !(await confirmBox("Quit this game?", "The score so far isn't saved.", "Quit", true))) return;
    dartsStore(null); document.body.classList.remove("darts-mode"); dartsSetup(g);
  };
  const multBtn = (m, label) => h("button", { class: "mult" + (dartsUi.mult === m ? " on" : ""), onclick: () => { dartsUi.mult = dartsUi.mult === m ? 1 : m; dartsBoard(g); } }, label);
  const nameCell = (i) => h("div", { class: "darts-name" + (i === st.cur && st.winner === null ? " cur" : "") + (i === st.winner ? " won" : "") },
    h("div", { class: "who" }, i === st.winner ? "🏆 " : "", g.players[i].name),
    h("div", { class: "score" }, String(st.scores[i])),
    h("div", { class: "muted small" }, mode.kind === "cricket" ? `${st.stats[i].mpr} MPR` : `avg ${st.stats[i].avg}`));

  let board;
  if (mode.kind === "cricket") {
    const cols = N === 2 ? [0, "n", 1] : ["n", ...g.players.map((_, i) => i)];
    const closedByAll = (n) => g.players.every((_, i) => st.marks[i][n] >= 3);
    board = h("table", { class: "darts-board" + (N === 2 ? " two" : "") },
      h("thead", {}, h("tr", {}, cols.map((c) => c === "n" ? h("th", { class: "num" }) : h("th", {}, nameCell(c))))),
      h("tbody", {}, st.targets.map((n) => h("tr", { class: closedByAll(n) ? "dead" : "" }, cols.map((c) => c === "n"
        ? h("th", { class: "num" }, n === 25 ? "B" : String(n))
        : h("td", { class: "mark" + (c === st.cur && st.winner === null ? " cur" : ""), onclick: c === st.cur ? () => throwDart(n, dartsUi.mult) : null },
          MARK[Math.min(3, st.marks[c][n])]))))));
  } else {
    board = h("div", { class: "darts-x01" }, g.players.map((_, i) => nameCell(i)));
  }

  const turnDarts = st.winner === null ? st.turn : [];
  const strip = h("div", { class: "darts-turn row" },
    st.winner === null ? h("strong", {}, g.players[st.cur].name) : h("strong", {}, `🏆 ${g.players[st.winner].name} wins!`),
    st.winner === null ? h("span", { class: "darts-dots" }, [0, 1, 2].map((k) => h("span", { class: "dot" + (k < turnDarts.length ? " used" : "") }, turnDarts[k] ? dartLabel(turnDarts[k]) : "·"))) : null,
    h("span", { class: "muted small grow right" }, `Round ${st.round}`));

  const pad = st.winner !== null ? dartsResult(g, st) : h("div", { class: "darts-pad stack" },
    h("div", { class: "row mults" }, multBtn(2, "Double"), multBtn(3, "Treble")),
    mode.kind === "cricket"
      ? h("div", { class: "pad-grid seven" }, [20, 19, 18, 17, 16, 15].map((n) => h("button", { class: "num-btn", onclick: () => throwDart(n, dartsUi.mult) }, `${["", "", "D", "T"][dartsUi.mult]}${n}`)),
          h("button", { class: "num-btn", disabled: dartsUi.mult === 3, onclick: () => throwDart(25, dartsUi.mult) }, dartsUi.mult === 2 ? "Bull" : "25"))
      : h("div", { class: "pad-grid" }, Array.from({ length: 20 }, (_, k) => k + 1).map((n) => h("button", { class: "num-btn", onclick: () => throwDart(n, dartsUi.mult) }, `${["", "", "D", "T"][dartsUi.mult]}${n}`)),
          h("button", { class: "num-btn", disabled: dartsUi.mult === 3, onclick: () => throwDart(25, dartsUi.mult) }, dartsUi.mult === 2 ? "Bull" : "25")),
    h("div", { class: "row" },
      h("button", { class: "grow", onclick: () => throwDart(0, 1) }, "Miss"),
      h("button", { class: "grow", disabled: !g.throws.length, onclick: undo }, "↶ Undo"),
      h("button", { class: "grow", onclick: endTurn }, "End turn")));

  document.body.classList.add("darts-mode");
  render(h("div", { class: "stack darts" },
    h("div", { class: "spread darts-top" }, h("strong", {}, `🎯 ${mode.label}${mode.kind === "x01" && g.doubleOut ? " · double out" : ""}`),
      h("span", { class: "row" }, dartsBack(), h("button", { class: "small-btn", onclick: quit }, st.winner !== null ? "Close" : "Quit"))),
    board, strip, pad));
}

function dartsResult(g, st) {
  const order = dartsStandings(g, st);
  const mode = DART_MODES[g.mode];
  const rematch = () => {
    const players = g.players.slice(1).concat(g.players[0]);  // the next player starts
    const ng = { id: randomCode(), mode: g.mode, doubleOut: g.doubleOut, players, throws: [], startedAt: Date.now(), roomId: g.roomId || null };
    dartsStore(ng); dartsBoard(ng);
  };
  return h("div", { class: "panel stack" },
    h("table", {}, h("tbody", {}, order.map((i, place) => h("tr", {},
      h("td", {}, place === 0 ? "🏆" : `${place + 1}.`), h("td", {}, g.players[i].name),
      h("td", { class: "right" }, String(st.scores[i])),
      h("td", { class: "right muted small" }, mode.kind === "cricket" ? `${st.stats[i].mpr} MPR` : `avg ${st.stats[i].avg}`),
      h("td", { class: "right muted small" }, `${st.stats[i].darts} darts`))))),
    h("p", { class: "muted small" }, g.savedId ? "Saved to the house's darts history." : "Saving…"),
    h("div", { class: "row" },
      h("button", { class: "primary", onclick: rematch }, "Rematch"),
      h("button", { onclick: () => { dartsStore(null); document.body.classList.remove("darts-mode"); dartsSetup(g); } }, "New game"),
      h("button", { onclick: async () => { if (g.savedId) { try { await deleteDoc(hdoc("darts", g.savedId)); } catch (e) { return fail(e); } delete g.savedId; } g.throws.pop(); dartsStore(g); dartsBoard(g); } }, "↶ Undo last dart")));
}

async function dartsSaveResult(g, st) {
  if (g.savedId) return;
  const order = dartsStandings(g, st);
  const players = g.players.map((p, i) => ({ name: p.name, playerId: p.playerId || null, score: st.scores[i], darts: st.stats[i].darts,
    place: order.indexOf(i) + 1, ...(st.kind === "cricket" ? { mpr: st.stats[i].mpr } : { avg: st.stats[i].avg }) }));
  const ref = doc(hcol("darts"));
  g.savedId = ref.id; dartsStore(g);
  try {
    await setDoc(ref, { mode: g.mode, doubleOut: !!g.doubleOut, players, winner: g.players[st.winner].name,
      winnerPlayerId: g.players[st.winner].playerId || null, rounds: st.round, roomId: g.roomId || null, createdAt: serverTimestamp(), createdBy: uid(), createdByName: myName() });
    if (document.querySelector(".darts")) dartsBoard(g);
  } catch (e) { delete g.savedId; dartsStore(g); fail(e); }
}

function viewDartsResults() {
  stopListeners(state.viewSubs);
  const box = h("div", { class: "stack" }, h("h1", {}, `Results: ${house().name} · Darts`));
  const draw = () => box.replaceChildren(h("h1", {}, `Results: ${house().name} · Darts`), dartsHistoryPanel(),
    h("p", {}, h("a", { class: "btn primary", href: "#/darts" }, "🎯 Open the scoreboard")));
  state.viewSubs.push(onSnapshot(hcol("darts"), (snap) => {
    dartsUi.history = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (toDate(b.createdAt)?.getTime() || Date.now()) - (toDate(a.createdAt)?.getTime() || Date.now()));
    draw();
  }, () => {}));
  draw();
  render(box);
}

function dartsHistoryPanel() {
  const list = dartsUi.history;
  if (!list.length) return h("div", { class: "panel" }, h("h2", {}, "Darts history"), h("p", { class: "muted small" }, "Finished games show up here, with a leaderboard."));
  const byMode = {};
  for (const r of list) for (const p of r.players || []) {
    const m = (byMode[r.mode] ||= {});
    const k = p.playerId || p.name.toLowerCase();
    const row = (m[k] ||= { name: p.name, played: 0, wins: 0, best: null });
    row.played++; if (p.place === 1) row.wins++;
    const stat = p.mpr ?? p.avg;
    if (stat != null && (row.best == null || stat > row.best)) row.best = stat;
  }
  const canDelete = (r) => r.createdBy === uid() || isHouseAdmin();
  return h("div", { class: "panel stack" },
    h("h2", {}, "Darts leaderboard"),
    Object.entries(byMode).map(([m, rows]) => h("div", { class: "stack" },
      h("h3", {}, DART_MODES[m]?.label || m),
      h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Player"), h("th", { class: "right" }, "Wins"), h("th", { class: "right" }, "Played"), h("th", { class: "right" }, "Win %"), h("th", { class: "right" }, DART_MODES[m]?.kind === "x01" ? "Best avg" : "Best MPR"))),
        h("tbody", {}, Object.values(rows).sort((a, b) => b.wins - a.wins || b.wins / b.played - a.wins / a.played).map((r) => h("tr", {},
          h("td", {}, r.name), h("td", { class: "right" }, String(r.wins)), h("td", { class: "right" }, String(r.played)),
          h("td", { class: "right" }, `${Math.round((100 * r.wins) / r.played)}%`), h("td", { class: "right" }, r.best ?? "–"))))))),
    h("h2", {}, "Recent games"),
    h("table", {}, h("tbody", {}, list.slice(0, 25).map((r) => h("tr", {},
      h("td", { class: "small" }, fmtDate(r.createdAt)),
      h("td", { class: "small muted" }, DART_MODES[r.mode]?.label || r.mode),
      h("td", {}, "🏆 ", r.winner, h("span", { class: "muted small" }, (r.players || []).filter((p) => p.place !== 1).sort((a, b) => a.place - b.place).map((p) => ` · ${p.name} ${p.score}`).join(""))),
      h("td", {}, canDelete(r) ? h("button", { class: "small-btn danger", "aria-label": "Delete game", onclick: async () => {
        if (await confirmBox("Delete this darts game?", "It's removed from the history and the leaderboard.", "Delete", true)) deleteDoc(hdoc("darts", r.id)).catch(fail);
      } }, "✕") : null))))));
}



/* ============================================================ invitations */

// A room's host can invite house members (room.invites + room.invitedUids). The invited person's app
// shows a pop-up and a bar with Join / No thanks, whatever page or game they're on.
// "Host approves who joins": members without an invitation ask; the host's "Let in" sends them an invitation,
// which their app accepts by itself because they asked.
const needsApproval = (r) => !!r.joinApproval && isPrep(r) && !(r.invites || {})[uid()];
function askToJoin(r) {
  return updateDoc(hdoc("rooms", r.id), { [`joinRequests.${uid()}`]: { status: "pending", name: myName(), at: Date.now() } })
    .then(() => toast("Asked. You'll be let in when the host says yes.")).catch(fail);
}

// Switched on once the Firestore rules with invitations (answersOwnInvite) are published.
const INVITES_ON = true;
const inviteUi = { shown: new Set(), bar: null };
function showInvites(rooms) {
  // asked to join and the host let me in: join straight away
  for (const r of rooms) if ((r.invites || {})[uid()]?.status === "pending" && (r.invites[uid()].approved || (r.joinRequests || {})[uid()]?.status === "approved") && !inviteUi.shown.has(`auto:${r.id}`)) {
    inviteUi.shown.add(`auto:${r.id}`);
    (async () => { if (r.game !== state.gameId) { selectGame(r.game, null); await new Promise((ok) => setTimeout(ok, 600)); } toast("You're in!"); joinRoom({ ...r, ...(state.rooms.find((x) => x.id === r.id) || {}) }); })();
    return;
  }
  const pending = rooms.filter((r) => (r.invites || {})[uid()]?.status === "pending");
  inviteUi.bar?.remove(); inviteUi.bar = null;
  if (!pending.length) return;
  const gname = (r) => state.games.find((g) => g.id === r.game)?.name || r.game;
  const accept = async (r) => {
    inviteUi.bar?.remove(); inviteUi.bar = null;
    if (r.game !== state.gameId) { selectGame(r.game, null); await new Promise((ok) => setTimeout(ok, 600)); }
    joinRoom({ ...r, ...(state.rooms.find((x) => x.id === r.id) || {}) });
  };
  const decline = (r) => updateDoc(hdoc("rooms", r.id), { [`invites.${uid()}.status`]: "declined", invitedUids: arrayRemove(uid()) })
    .then(() => toast("Said no. They can invite you again.")).catch(fail);
  inviteUi.bar = h("div", { class: "invite-bar stack-tight" }, pending.map((r) => h("div", { class: "row" },
    h("span", { class: "grow" }, "🎲 ", h("strong", {}, r.invites[uid()].byName || r.hostName || "Someone"), " invites you to ", h("strong", {}, r.title), ` (${gname(r)})`),
    h("button", { class: "small-btn primary", onclick: () => accept(r) }, "Join"),
    h("button", { class: "small-btn", onclick: () => decline(r) }, "No thanks"))));
  document.body.append(inviteUi.bar);
  // a pop-up the first time each invitation (or reminder) arrives
  for (const r of pending) {
    const key = `${r.id}:${r.invites[uid()].at}`;
    if (inviteUi.shown.has(key)) continue;
    inviteUi.shown.add(key);
    dialog("You're invited", h("p", {}, h("strong", {}, r.invites[uid()].byName || r.hostName || "Someone"), " invites you to play ", h("strong", {}, r.title), ` (${gname(r)}).`),
      [{ label: "Join", class: "primary", value: "join" }, { label: "No thanks", value: "no" }, { label: "Later", value: null }])
      .then((v) => { if (v === "join") accept(r); else if (v === "no") decline(r); });
  }
}

/* ============================================================= game sounds */

// A sound per game (e.g. a theme tune), uploaded by an app admin and kept privately in Firestore
// (sounds/{game} + parts), never in the public site. It plays when someone opens a game room for that game
// (or when the game starts). It's cached on the phone after the first time; anyone can mute it for themselves.
const soundUi = { audio: null, url: {}, bar: null };
const soundMuted = () => { try { return localStorage.getItem("soundsMuted") === "1"; } catch { return false; } };
async function loadGameSound(gid) {
  if (soundUi.url[gid] !== undefined) return soundUi.url[gid];
  const key = new Request(`${location.origin}${location.pathname}__sound/${gid}`);
  let meta = null;
  try { meta = (await getDoc(doc(db, "sounds", gid))).data() || null; } catch { meta = null; }
  if (!meta) { soundUi.url[gid] = null; return null; }
  try {
    const cache = await caches.open("game-sounds");
    let res = await cache.match(key);
    if (!res || res.headers.get("x-version") !== String(meta.version || "")) {
      const parts = (await getDocs(collection(db, "sounds", gid, "parts"))).docs.sort((a, b) => a.id.localeCompare(b.id)).map((d) => d.data().data).join("");
      const bin = Uint8Array.from(atob(parts), (c) => c.charCodeAt(0));
      res = new Response(new Blob([bin], { type: meta.mime || "audio/mpeg" }), { headers: { "x-version": String(meta.version || "") } });
      await cache.put(key, res.clone());
    }
    soundUi.url[gid] = { src: URL.createObjectURL(await res.blob()), when: meta.when || "room", volume: meta.volume ?? 0.8, name: meta.name };
  } catch (e) { console.warn("Game sound:", e); soundUi.url[gid] = null; }
  return soundUi.url[gid];
}
function stopGameSound() {
  soundUi.roomId = null;
  if (soundUi.audio) { soundUi.audio.pause(); soundUi.audio = null; }
  soundUi.bar?.remove(); soundUi.bar = null;
}
// Music that belongs to a room stops when that room is deleted, cancelled or finished.
function checkRoomSound() {
  if (soundUi.roomId && !state.rooms.some((r) => r.id === soundUi.roomId && isLive(r))) stopGameSound();
}
async function playGameSound(moment, roomId = null) {
  if (soundMuted() || !state.gameId) return;
  const snd = await loadGameSound(state.gameId);
  if (!snd || (snd.when !== moment && snd.when !== "both")) return;
  stopGameSound();
  soundUi.roomId = roomId;
  const a = new Audio(snd.src); a.volume = snd.volume;
  soundUi.audio = a;
  a.addEventListener("ended", stopGameSound);
  try { await a.play(); } catch { soundUi.audio = null; return; }  // the browser didn't allow sound right now
  soundUi.bar = h("div", { class: "sound-bar" },
    h("span", {}, "🔊 ", snd.name || "Music"),
    h("button", { class: "small-btn", onclick: stopGameSound }, "Stop music"),
    h("button", { class: "link small", onclick: () => { try { localStorage.setItem("soundsMuted", "1"); } catch {} stopGameSound(); toast("Game sounds muted on this device. Turn them back on under House."); } }, "Mute for me"));
  document.body.append(soundUi.bar);
}

function gameSoundPanel() {
  const box = h("div", { class: "panel stack" });
  const draw = async () => {
    let meta = null;
    try { meta = (await getDoc(doc(db, "sounds", state.gameId))).data() || null; } catch { meta = null; }
    const file = h("input", { type: "file", accept: "audio/*" });
    const when = h("select", { "aria-label": "When it plays" },
      h("option", { value: "room" }, "When someone opens a game room"),
      h("option", { value: "start" }, "When the game starts"),
      h("option", { value: "both" }, "Both"));
    when.value = meta?.when || "room";
    box.replaceChildren(
      h("h2", {}, `Game sound: ${game()?.name || ""}`),
      h("p", { class: "small muted" }, "A sound or theme tune for this game (MP3 or another audio file, up to 3 MB). It's stored privately in your Firebase, like the page pictures, never on the public site. Everyone can mute it for themselves."),
      meta ? h("p", { class: "small" }, `Now: ${meta.name} · ${(meta.size / 1048576).toFixed(1)} MB · plays ${({ room: "when a room is opened", start: "when the game starts", both: "when a room is opened and when the game starts" })[meta.when || "room"]}`) : h("p", { class: "small muted" }, "No sound for this game."),
      h("div", { class: "row" }, h("label", { class: "small" }, "Plays: "), when,
        meta ? h("button", { class: "small-btn", onclick: () => updateDoc(doc(db, "sounds", state.gameId), { when: when.value }).then(() => { delete soundUi.url[state.gameId]; toast("Saved."); draw(); }).catch(fail) }, "Save") : null),
      h("div", { class: "row" }, file,
        h("button", { class: "primary", onclick: async (e) => {
          const f = file.files[0]; if (!f) return toast("Choose a sound file first.", true);
          if (f.size > 3 * 1048576) return toast("That file is over 3 MB. Use a shorter or smaller one.", true);
          e.currentTarget.disabled = true;
          try {
            const buf = new Uint8Array(await f.arrayBuffer());
            let bin = ""; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
            const b64 = btoa(bin), PART = 700000;
            const old = await getDocs(collection(db, "sounds", state.gameId, "parts"));
            for (const d of old.docs) await deleteDoc(doc(db, "sounds", state.gameId, "parts", d.id));
            for (let i = 0; i * PART < b64.length; i++) await setDoc(doc(db, "sounds", state.gameId, "parts", String(i).padStart(3, "0")), { data: b64.slice(i * PART, (i + 1) * PART) });
            await setDoc(doc(db, "sounds", state.gameId), { name: f.name.replace(/\.[^.]+$/, "").replace(/^[0-9a-f]{8}-/, ""), mime: f.type || "audio/mpeg", size: f.size,
              when: when.value, volume: 0.8, version: Date.now(), updatedAt: serverTimestamp(), updatedByName: myName() });
            delete soundUi.url[state.gameId];
            toast("Sound saved.");
          } catch (err) { fail(err); }
          draw();
        } }, meta ? "Replace" : "Upload"),
        meta ? h("button", { onclick: async () => { delete soundUi.url[state.gameId]; const snd = await loadGameSound(state.gameId); if (snd) { stopGameSound(); soundUi.audio = new Audio(snd.src); soundUi.audio.play(); } } }, "▶ Play") : null,
        meta ? h("button", { onclick: stopGameSound }, "■ Stop") : null,
        meta ? h("button", { class: "danger", onclick: async () => {
          if (!(await confirmBox("Remove this game's sound?", "It stops playing for everyone.", "Remove", true))) return;
          try { for (const d of (await getDocs(collection(db, "sounds", state.gameId, "parts"))).docs) await deleteDoc(doc(db, "sounds", state.gameId, "parts", d.id));
            await deleteDoc(doc(db, "sounds", state.gameId)); delete soundUi.url[state.gameId]; toast("Removed."); } catch (err) { fail(err); }
          draw();
        } }, "Remove") : null));
  };
  draw();
  return box;
}

/* ================================================================ backups */

// A backup is a list of { path, data } for every document of the houses: the house itself, its rule sets,
// house rules (with history), players, votes, and game rooms (with decisions). Dates are kept as { __ts }.
// Photos are left out (they're large). Snapshots are saved in Firestore (backups/…), app admins only.
const HOUSE_SUBS = { rulesets: [], players: [], votes: [], darts: [], houseRules: ["history"], rooms: ["decisions"] };
const BACKUP_KEEP = 30, BACKUP_EVERY_H = 20, PART = 400000;
const encTs = (v) => (v?.toDate ? { __ts: v.toDate().toISOString() } : Array.isArray(v) ? v.map(encTs)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encTs(x)])) : v);
const decTs = (v) => (v && typeof v === "object" && !Array.isArray(v) && typeof v.__ts === "string" && Object.keys(v).length === 1
  ? Timestamp.fromDate(new Date(v.__ts)) : Array.isArray(v) ? v.map(decTs)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decTs(x)])) : v);

async function makeSnapshot(only = null) {
  const houses = only || (isAppAdmin()
    ? (await getDocs(collection(db, "houses"))).docs.map((d) => ({ id: d.id, ...d.data() }))
    : state.houses);
  const docs = [];
  for (const hs of houses) {
    const hd = await getDoc(doc(db, "houses", hs.id));
    if (!hd.exists()) continue;
    docs.push({ path: `houses/${hs.id}`, data: encTs(hd.data()) });
    for (const [sub, kids] of Object.entries(HOUSE_SUBS)) {
      for (const d of (await getDocs(collection(db, "houses", hs.id, sub))).docs) {
        docs.push({ path: `houses/${hs.id}/${sub}/${d.id}`, data: encTs(d.data()) });
        for (const kid of kids) for (const k of (await getDocs(collection(db, "houses", hs.id, sub, d.id, kid))).docs)
          docs.push({ path: `houses/${hs.id}/${sub}/${d.id}/${kid}/${k.id}`, data: encTs(k.data()) });
      }
    }
  }
  return { format: "backup/1", createdAt: new Date().toISOString(), byName: myName(),
    houses: houses.map((x) => ({ id: x.id, name: x.name || x.id })), docs };
}

async function listBackups() {
  const list = (await getDocs(collection(db, "backups"))).docs.map((d) => ({ id: d.id, ...d.data() }));
  return list.sort((a, b) => (toDate(b.createdAt)?.getTime() || 0) - (toDate(a.createdAt)?.getTime() || 0));
}
async function saveBackup(auto) {
  const snap = await makeSnapshot();
  const text = JSON.stringify(snap);
  const id = `${new Date().toISOString().replace(/[:.]/g, "-")}${auto ? "-auto" : ""}`;
  const parts = Math.max(1, Math.ceil(text.length / PART));
  for (let i = 0; i < parts; i++) await setDoc(doc(db, "backups", id, "parts", String(i).padStart(3, "0")), { data: text.slice(i * PART, (i + 1) * PART) });
  await setDoc(doc(db, "backups", id), { createdAt: serverTimestamp(), byName: myName(), auto: !!auto, parts,
    houses: snap.houses, docCount: snap.docs.length, size: text.length });
  // keep the newest BACKUP_KEEP automatic backups (manual ones stay until deleted)
  const autos = (await listBackups()).filter((b) => b.auto);
  for (const old of autos.slice(BACKUP_KEEP)) await deleteBackup(old.id);
  return id;
}
async function loadBackup(id) {
  const parts = (await getDocs(collection(db, "backups", id, "parts"))).docs.sort((a, b) => a.id.localeCompare(b.id));
  return JSON.parse(parts.map((d) => d.data().data).join(""));
}
async function deleteBackup(id) {
  for (const d of (await getDocs(collection(db, "backups", id, "parts"))).docs) await deleteDoc(d.ref || doc(db, "backups", id, "parts", d.id));
  await deleteDoc(doc(db, "backups", id));
}
// Runs quietly when an app admin opens the app: a new snapshot if the last one is older than BACKUP_EVERY_H hours.
let autoBackupDone = false;
async function autoBackup() {
  if (autoBackupDone || !isAppAdmin() || !navigator.onLine) return;
  autoBackupDone = true;
  const newest = (await listBackups())[0];
  if (newest && Date.now() - (toDate(newest.createdAt)?.getTime() || 0) < BACKUP_EVERY_H * 3600e3) return;
  await saveBackup(true);
}

// Puts back every document of the chosen houses as it was in the backup. Things created after the backup stay.
async function restoreDialog(snap) {
  if (snap?.format !== "backup/1" || !Array.isArray(snap.docs)) return toast("That isn't a backup file from this app.", true);
  const boxes = snap.houses.map((x) => h("label", { class: "row" }, h("input", { type: "checkbox", value: x.id, checked: true }),
    h("span", {}, x.name, h("span", { class: "muted small" }, ` · ${snap.docs.filter((d) => d.path === `houses/${x.id}` || d.path.startsWith(`houses/${x.id}/`)).length} items`))));
  const ok = await dialog("Restore from backup", h("div", { class: "stack" },
    h("p", {}, `Backup from ${new Date(snap.createdAt).toLocaleString()}${snap.byName ? ` by ${snap.byName}` : ""}.`),
    h("p", { class: "small muted" }, "Everything in the ticked houses goes back to how it was in the backup: deleted rules, rule sets, rooms and the house itself come back, and changes made since are undone. Things created after the backup stay. Photos aren't in backups."),
    h("div", { class: "stack" }, boxes)),
    [{ label: "Cancel" }, { label: "Restore", class: "danger", value: true }]);
  if (!ok) return;
  const ids = boxes.map((b) => b.querySelector("input")).filter((i) => i.checked).map((i) => i.value);
  const docs = snap.docs.filter((d) => ids.some((id) => d.path === `houses/${id}` || d.path.startsWith(`houses/${id}/`)));
  if (!docs.length) return;
  // the house documents first (their rules decide the rest)
  docs.sort((a, b) => a.path.split("/").length - b.path.split("/").length);
  for (let i = 0; i < docs.length; i += 400) {
    const batch = writeBatch(db);
    for (const d of docs.slice(i, i + 400)) batch.set(doc(db, ...d.path.split("/")), decTs(d.data));
    await batch.commit();
    toast(`Restoring… ${Math.min(i + 400, docs.length)} of ${docs.length}`);
  }
  toast(`Restored ${docs.length} items.`);
  route();
}

async function backupsPanel() {
  const box = h("div", { class: "stack" }, h("p", { class: "muted small" }, "Loading backups…"));
  const draw = async () => {
    let list = [];
    try { list = await listBackups(); } catch (e) { box.replaceChildren(h("p", { class: "notice small" }, `Can't read backups: ${e.message}`)); return; }
    box.replaceChildren(
      list.length ? h("table", {}, h("tbody", {}, list.map((b) => h("tr", {},
        h("td", {}, fmtDate(b.createdAt), b.auto ? h("span", { class: "muted small" }, " · automatic") : h("span", { class: "muted small" }, ` · by ${b.byName || "?"}`)),
        h("td", { class: "small muted" }, `${(b.houses || []).map((x) => x.name).join(", ") || "no houses"} · ${b.docCount || 0} items`),
        h("td", {}, h("div", { class: "row" },
          h("button", { class: "small-btn", onclick: async () => { try { const s = await loadBackup(b.id); download(`game-rules-backup-${b.id}.json`, JSON.stringify(s), "application/json"); } catch (e) { fail(e); } } }, "Download"),
          h("button", { class: "small-btn", onclick: async () => { try { await restoreDialog(await loadBackup(b.id)); } catch (e) { fail(e); } } }, "Restore…"),
          h("button", { class: "small-btn danger", onclick: async () => { if (await confirmBox("Delete this backup?", "It can't be brought back.", "Delete", true)) { await deleteBackup(b.id).catch(fail); draw(); } } }, "Delete")))))))
        : h("p", { class: "muted small" }, "No backups yet."));
  };
  draw();
  return h("div", { class: "panel stack" },
    h("h2", {}, "Backups"),
    h("p", { class: "small" }, `Every house is backed up automatically: when you (or another app admin) open the app and the last backup is over ${BACKUP_EVERY_H} hours old, a new one is saved here. The newest ${BACKUP_KEEP} automatic backups are kept. They cover houses, rule sets, house rules with history, votes, game rooms with decisions and results, and player names (not photos). Download one now and then to keep a copy off Firebase too. A downloaded backup can be restored with Import above.`),
    h("div", { class: "row" },
      h("button", { onclick: async (e) => { e.currentTarget.disabled = true; try { await saveBackup(false); toast("Backup saved."); } catch (err) { fail(err); } draw(); e.target.disabled = false; } }, "Back up now"),
      h("button", { onclick: () => exportBackup().catch(fail) }, "Download a fresh backup"),
      game() && house() ? h("button", { onclick: exportMarkdown }, `${house().name}: ${game().name} house rules (text)`) : null),
    box);
}

function exportMarkdown() {
  const lines = [`# ${house().name}: ${game().name} house rules`, "", `Exported ${new Date().toLocaleDateString()}`, ""];
  for (const s of rulesetsForGame()) {
    const list = isBuiltInSet(s.id) ? effectiveRules(s.id) : effectiveRules(s.id).filter((r) => r.origin === "own");
    if (!list.length) continue;
    lines.push(`# Set: ${s.name}${s.id === defaultSetId() ? "" : " (on top of Default)"}`, "");
    for (const r of list) {
      lines.push(`## ${r.title}`, "", r.body, "", `Pages: ${(r.refs || []).map(refLabel).join(", ") || "none"}`,
        `Version ${r.version || 1}, changed ${fmtDate(r.updatedAt)} by ${r.updatedByName || "?"}`, "");
    }
  }
  download(`${house().name}-${game().id}-house-rules.md`.replace(/[^\w. -]/g, ""), lines.join("\n"), "text/markdown");
}

/* ================================================================ offline */

// Rules, house rules and rooms you've already opened stay readable offline (Firestore keeps a copy on the device).
// Anything saved offline is kept on the phone and sent when the connection is back.
function drawOffline() {
  const off = !navigator.onLine;
  $("offline").hidden = !off;
  $("offline").textContent = off ? "Offline: you can read what this phone has already loaded. Changes are saved on the phone and sent when you're back online. AI and sign-in need a connection." : "";
}
window.addEventListener("online", () => { drawOffline(); toast("Back online. Changes are syncing."); });
window.addEventListener("offline", drawOffline);

/* ================================================================ install */

// Android/desktop Chrome: use the browser's own install prompt. Elsewhere (or if it was dismissed): show how to do it by hand.
let installEvent = null;
const isInstalled = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
function drawInstall() { $("install").hidden = isInstalled(); }
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvent = e; drawInstall(); });
window.addEventListener("appinstalled", () => { installEvent = null; drawInstall(); toast("Installed. Open Game Rules from your home screen."); });
$("install").addEventListener("click", async () => {
  if (installEvent) {
    installEvent.prompt();
    const { outcome } = await installEvent.userChoice.catch(() => ({}));
    if (outcome === "accepted") installEvent = null;
    return;
  }
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const android = /android/i.test(navigator.userAgent);
  const firefox = /firefox|fxios/i.test(navigator.userAgent);
  const opera = /OPR\/|Opera/i.test(navigator.userAgent);
  dialog("Install Game Rules", h("div", { class: "stack" },
    opera && android ? h("ol", {}, h("li", {}, "Tap the \u22ee menu in Opera."), h("li", {}, "Tap \u201cAdd to\u2026\u201d, then \u201cHome screen\u201d."), h("li", {}, "Tap \u201cAdd\u201d.")) :
    firefox && android ? h("ol", {}, h("li", {}, "Tap the \u22ee menu in Firefox."), h("li", {}, "Tap \u201cAdd app to Home screen\u201d (in older Firefox: \u201cInstall\u201d)."), h("li", {}, "Tap \u201cAdd\u201d (or drag the icon onto your home screen).")) :
    ios ? h("ol", {}, h("li", {}, "Open this page in Safari."), h("li", {}, "Tap the Share button (square with an arrow)."), h("li", {}, "Tap \u201cAdd to Home Screen\u201d, then \u201cAdd\u201d."))
      : android ? h("ol", {}, h("li", {}, "Open this page in Chrome."), h("li", {}, "Tap the \u22ee menu at the top right."), h("li", {}, "Tap \u201cInstall app\u201d (or \u201cAdd to Home screen\u201d), then \u201cInstall\u201d."))
      : h("ol", {}, h("li", {}, "Open this page in Chrome or Edge."), h("li", {}, "Click the install icon at the right end of the address bar, or the \u22ee menu \u2192 \u201cInstall Game Rules\u201d.")),
    h("p", { class: "muted small" }, "It opens in its own window without the browser bar, works offline, and stays signed in. Updates arrive by themselves.")),
    [{ label: "OK", class: "primary" }]);
});

/* ================================================================== start */

document.title = APP_TITLE;
drawOffline();
drawInstall();
$("brand").textContent = APP_TITLE;
$("signout").addEventListener("click", async () => {
  if (isGuest() && !(await confirmBox("Leave the game?", "You'll stop following this game on this phone. Open the guest link again to come back.", "Leave"))) return;
  signOut(auth);
});

if (String(firebaseConfig.apiKey || "").startsWith("PASTE")) {
  render(h("div", { class: "auth-card panel stack" }, h("h1", {}, "Almost there"),
    h("p", {}, "This copy of the app isn't connected to Firebase yet. Paste your Firebase settings into config.js (see SETUP.md).")));
} else {
  onAuthStateChanged(auth, async (user) => {
    stopListeners(state.subs); stopListeners(state.houseSubs); stopListeners(state.viewSubs);
    if (state.roomSub) { state.roomSub(); state.roomSub = null; }
    Object.assign(state, { user, profile: null, games: [], houses: [], pages: [], pagesFor: null, rulesets: [], rules: [], rooms: [], players: [] });
    $("who").hidden = !user;
    $("guest-nav").hidden = true; $("signout").textContent = "Sign out";
    if (user) {
      render(h("p", { class: "muted center pad" }, user.metadata?.creationTime === user.metadata?.lastSignInTime ? "Creating your account…" : "Signing you in…"));
      try {
        state.profile = await Promise.race([ensureProfile(user), new Promise((_, rej) => setTimeout(() => rej(new Error(
          navigator.onLine ? "Can't reach the database. Check that the Firestore database exists and its rules are published, then reload." : "You're offline and this phone hasn't loaded your account yet. Connect once, then it works offline.")), 20000))]);
      } catch (e) { fail(e); }
      $("who-name").textContent = `${myDisplayName()}${isAppAdmin() ? " · app admin" : ""}`;
    }
    state.settings = null;
    if (user && (approved() || isGuest())) { try { state.settings = (await getDoc(doc(db, "settings", "app"))).data() || null; } catch { /* offline or not set */ } }
    drawNav(); drawPickers();
    if (approved()) startGlobalListeners();
    if (isAppAdmin()) setTimeout(() => autoBackup().catch((e) => console.warn("Automatic backup failed:", e)), 6000);
    if (isGuest()) { try { await startGuest(); } catch (e) { fail(e); } }
    route();
  });
}
