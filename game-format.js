// The game file format ("rules-data/2"), written as instructions an AI can follow.
// The app sends sections of FORMAT_GUIDE to Gemini when it builds a game from PDFs, and the
// Add a game page offers the whole guide as a download, to use with any other AI.

export const FORMAT_GUIDE = `# How to turn a board game rulebook into a Game Rules file

You are preparing a board game for the "Game Rules" app. A group of friends uses it at the table to look up rules,
ask an AI about them, set up the game and settle arguments. Your output is ONE JSON file in the format below.

## Golden rules
1. **Never invent rules.** Everything must come from the rulebook pages you were given. If something isn't in them, leave it out.
2. **Copy rule text exactly.** Page text is the rulebook's own words. Fix only PDF damage: broken line ends, hyphenation, bullets that
   got separated from their text, page headers/footers and copyright lines. Never shorten, summarise, translate or reword.
3. **Write in the rulebook's language.** Names of factions, add-ons, setups, notes and questions use the same language as the book.
   Faction and component names exactly as printed.
4. **Page numbers are PDF page numbers.** "page" always means the page's position in that PDF file, counting from 1
   (the cover is page 1), not the number printed on the page. All references use { "book": bookId, "page": n }.
5. **Be useful at the table.** Prefer short, concrete wording in names, setup steps and notes. Players read them mid-game on a phone.
6. **Output valid JSON only.** No comments, no trailing commas, no Markdown fences around the file.

## The file
{
  "format": "rules-data/2",
  "source": "Where the text comes from: book titles, edition/version, date, language",
  "game": { ...game info, see below... },
  "pages": [ ...one entry per PDF page that has text... ],
  "houseRules": []
}
Leave "houseRules" empty: house rules are the group's own decisions, made in the app.

## game
- "id": short lowercase id, letters/digits/hyphens, 2–30 chars, e.g. "lords-of-waterdeep". Never change it later: it links the group's
  house rules and results to this game.
- "name": full game name as printed (in the book's language). "short": a short name for small screens (max ~14 chars).
- "books": one entry per PDF: { "id": "rules", "short": "Rules", "title": "Full title of this book (edition)", "aliases": ["words players use for it"] }.
  Book ids: lowercase, short, unique ("rules", "core", "expansion", "solo", "faq"...).
- "civs": EVERY playable faction / character / leader / house / civilization / tribe the books name — whatever a player picks or is dealt
  to play as. Exact printed names. Empty list if players are all the same (just colours).
- "colors": player colours as printed, e.g. ["red", "blue"]. Empty list if the game has none.
- "playerCount": { "min": 1, "max": 4 } — include solo if the books have solo rules.
- "victoryTypes": every way to win, as short phrases ("Most victory points after round 8", "Destroy all rival home worlds").
  Players pick one of these when they record who won.
- "components": the base game and every expansion / module / mode the books describe, so a group can tick which ones they own
  and use tonight:
  { "id": "base", "name": "Base game", "base": true, "civs": [factions that come with it], "pages": [{ "book": "rules", "from": 1, "to": 24 }] }
  { "id": "solo", "name": "Solo mode", "civs": [], "pages": [{ "book": "rules", "from": 20, "to": 22 }] }
  - Exactly one component has "base": true.
  - Every faction in "civs" belongs to exactly one component.
  - "pages" lists the page ranges that ONLY matter when that component is in use (base: everything else).
    Pages not covered by any non-base component belong to the base game.
  - "npcPlayers": ["Name"] on a component whose rules add an automated opponent (bot, NPC, Automa) that can win.
  - "secondary": true only for an alternative rule source that REPLACES the rules instead of adding to them (e.g. a fan-made
    rules overhaul). Its pages are never mixed with the main rules. Normal expansions are never secondary.
- "toc": the contents, per book, for a tree view:
  [{ "book": "rules", "chapters": [{ "t": "Setup", "p": 4, "sub": [{ "t": "The board", "p": 4 }] }] }]
  Use the book's own chapter titles and the PDF page numbers where they start.

### game.setup (the setup sheet shown after a game room is created)
- "everyone": { "title": "Every player starts with", "items": ["short line per thing", ...], "refs": [...] }
  What each player takes at the start: pieces, cards, money, resources, markers. Include player-count differences
  ("Agents: 2 players – 4, 3 players – 3").
- "factions": { "<exact faction name>": { "items": ["what this faction starts with that others don't"],
  "notes": ["special starting rules, one short line each"], "refs": [...] } }
  Only for factions whose start differs. Omit factions that start like everyone else.
- "boards": premade table setups / scenarios / variants, each:
  { "id": "standard", "name": "Standard setup", "component": "base", "steps": ["Step 1, as an order", "Step 2", ...], "refs": [...] }
  The first board is the normal setup. Add one per printed variant, scenario, player-count layout or expansion setup.
  "component" is the component id that must be in use for it (omit for base).

### game.notes (settled contradictions)
Rulebooks contradict themselves. When two passages disagree and the books themselves make it clear which one applies (a more
specific rule, a later errata/FAQ, an example that only fits one reading, a typo obvious from other pages), write a note:
{ "title": "Short topic", "text": "What is settled and why, citing both places.", "refs": [{ "book": "rules", "page": 10 }, ...],
  "component": "id (only if it's about an expansion)" }
Notes must cite at least one page. Don't write notes that just repeat a rule.

### game.openQuestions (for the group to vote on)
When a rule is genuinely unclear or two passages contradict with no way to tell which wins, don't decide: ask.
{ "id": "short-id", "title": "Short topic", "question": "What's unclear, citing the pages.",
  "options": ["Reading A", "Reading B"], "suggestion": 0, "refs": [...], "component": "id (optional)" }
2–4 options, each a complete ruling a group could play by. "suggestion" is the index of the option the text leans towards.
Keep it to real table arguments (aim for 3–10 per game), not trivia.

### game (optional extras)
- "officialName": a name for the main rule source when an alternative "secondary" source exists (e.g. the edition name).
- "civColors": { "<faction>": "#rrggbb" } badge colours, if the faction has a clear colour.

## pages
One entry per PDF page that has text:
{ "book": "rules", "page": 7, "headings": ["SETUP", "THE BOARD"], "text": "light Markdown" }
- "headings": the headings on that page, in order, as printed.
- "text": the page's full rule text in light Markdown: "### Heading" lines, paragraphs separated by a blank line,
  "- item" bullet lists, "1. step" numbered lists. Nothing else (no bold, tables as "a | b | c" lines).
- Pages that are only pictures (cover, component photos) may be left out or have an empty text.
- Contents pages: one "- Chapter — p. N" line per entry, sorted by page.
`;

// Pieces of the guide the in-app AI gets for each of its tasks.
const part = (from, to) => { const a = FORMAT_GUIDE.indexOf(from); const b = to ? FORMAT_GUIDE.indexOf(to, a + 1) : FORMAT_GUIDE.length; return FORMAT_GUIDE.slice(a, b).trim(); };
const GOLDEN = part("## Golden rules", "## The file");

export function pagesBlock(pages, books, limit = 600000) {
  const title = (id) => books.find((b) => b.id === id)?.short || id;
  let out = "";
  for (const p of pages) {
    if (!p.text?.trim()) continue;
    const chunk = `\n=== ${title(p.book)} (book "${p.book}") page ${p.page} ===\n${p.text.trim()}\n`;
    if (out.length + chunk.length > limit) { out += "\n[… the rest of the pages were cut to fit]\n"; break; }
    out += chunk;
  }
  return out;
}

export function promptOverview(ctx) {
  return `${GOLDEN}

${part("## game", "### game.setup")}

TASK: Read the rulebook pages below and return the game info as JSON:
{ "name": "", "short": "", "civs": [], "colors": [], "playerCount": { "min": 0, "max": 0 }, "victoryTypes": [],
  "components": [], "toc": [] }
Use exactly these books (ids and titles are fixed): ${JSON.stringify(ctx.books)}.
The players call this game "${ctx.name || "(not given)"}". The books are in ${ctx.language || "the language of the text"}.
${ctx.hint ? `Extra notes from the person adding the game: ${ctx.hint}\n` : ""}
RULEBOOK PAGES:
${ctx.pagesText}`;
}

export function promptSetup(ctx) {
  return `${GOLDEN}

${part("### game.setup", "### game.notes")}

TASK: Using the rulebook pages below, return { "setup": { "everyone": {...}, "factions": {...}, "boards": [...] } } as JSON.
Factions (use these exact names as keys): ${JSON.stringify(ctx.civs)}.
Components (use these ids in "component"): ${JSON.stringify(ctx.components.map((c) => ({ id: c.id, name: c.name })))}.
Books: ${JSON.stringify(ctx.books.map((b) => b.id))}.

RULEBOOK PAGES:
${ctx.pagesText}`;
}

export function promptNotes(ctx) {
  return `${GOLDEN}

${part("### game.notes", "### game (optional extras)")}

TASK: Read ALL of the rulebook pages below carefully, looking for rules that contradict each other, examples that don't match
the rules, rules that are unclear, and gaps that would cause an argument at the table. Return JSON:
{ "notes": [...], "openQuestions": [...] }
Components (use these ids): ${JSON.stringify(ctx.components.map((c) => ({ id: c.id, name: c.name })))}. Books: ${JSON.stringify(ctx.books.map((b) => b.id))}.
If nothing is unclear, return empty lists. Don't make things up to fill them.

RULEBOOK PAGES:
${ctx.pagesText}`;
}

export function promptTranscribe(language) {
  return `${GOLDEN}

TASK: This is a photo of one rulebook page${language ? ` (in ${language})` : ""}. Copy all of its rule text exactly, as light Markdown
("### Heading", paragraphs, "- item" lists, "1. step" lists, tables as "a | b" lines). Skip decorations, page numbers and copyright lines.
Return JSON: { "headings": ["headings on the page in order"], "text": "the page text" }. If the page has no text, return { "headings": [], "text": "" }.`;
}

// Checks a rules file. Errors stop an import; warnings are worth a look.
export function validateRulesData(d) {
  const errors = [], warnings = [];
  const err = (m) => errors.push(m), warn = (m) => warnings.push(m);
  if (!d || typeof d !== "object") return { errors: ["Not a JSON object."], warnings };
  if (d.format !== "rules-data/2") err('"format" must be "rules-data/2".');
  const g = d.game;
  if (!g || typeof g !== "object") return { errors: [...errors, 'Missing "game".'], warnings };
  if (!/^[a-z0-9-]{2,30}$/.test(g.id || "")) err('"game.id" must be 2–30 lowercase letters, digits or hyphens.');
  if (!g.name) err('"game.name" is missing.');
  const books = Array.isArray(g.books) ? g.books : [];
  if (!books.length) err('"game.books" is empty.');
  const bookIds = new Set(books.map((b) => b.id));
  if (books.some((b) => !b.id || !b.title)) err("Every book needs an id and a title.");
  if (!Array.isArray(d.pages) || !d.pages.length) err('"pages" is empty.');
  const pageSet = new Set();
  for (const p of d.pages || []) {
    if (!bookIds.has(p.book)) { err(`A page refers to an unknown book "${p.book}".`); break; }
    if (!Number.isInteger(p.page) || p.page < 1) { err(`Page numbers must be whole numbers from 1 (found ${JSON.stringify(p.page)}).`); break; }
    const k = `${p.book}-${p.page}`;
    if (pageSet.has(k)) warn(`Page ${k} appears twice.`);
    pageSet.add(k);
    if (typeof p.text !== "string") { err(`Page ${k} has no text field.`); break; }
  }
  const civs = Array.isArray(g.civs) ? g.civs : [];
  const comps = Array.isArray(g.components) ? g.components : [];
  if (comps.length) {
    if (comps.filter((c) => c.base).length !== 1) err("Exactly one component must have \"base\": true.");
    const ids = new Set();
    for (const c of comps) {
      if (!/^[a-z0-9-]{1,30}$/.test(c.id || "")) err(`Component "${c.name || "?"}" needs a short lowercase id.`);
      if (ids.has(c.id)) err(`Component id "${c.id}" is used twice.`); ids.add(c.id);
      for (const n of c.civs || []) if (!civs.includes(n)) warn(`Component "${c.id}" lists "${n}", which isn't in game.civs.`);
      for (const r of c.pages || []) if (!bookIds.has(r.book) || !(r.from <= r.to)) warn(`Component "${c.id}" has an odd page range ${JSON.stringify(r)}.`);
    }
    const owned = comps.flatMap((c) => c.civs || []);
    for (const n of civs) if (!owned.includes(n)) warn(`Faction "${n}" isn't in any component (it will count as base game).`);
  }
  const checkRefs = (refs, where) => { for (const r of refs || []) if (!pageSet.has(`${r.book}-${r.page}`)) { warn(`${where} points to ${r.book} p.${r.page}, which has no text page.`); break; } };
  for (const n of g.notes || []) { if (!n.title || !n.text) warn("A note is missing its title or text."); checkRefs(n.refs, `Note "${n.title}"`); if (!(n.refs || []).length) warn(`Note "${n.title}" cites no page.`); }
  const qids = new Set();
  for (const q of g.openQuestions || []) {
    if (!q.id || qids.has(q.id)) warn(`Open question "${q.title}" needs a unique id.`); qids.add(q.id);
    if (!Array.isArray(q.options) || q.options.length < 2) warn(`Open question "${q.title}" needs at least 2 options.`);
    checkRefs(q.refs, `Question "${q.title}"`);
  }
  const su = g.setup || {};
  for (const name of Object.keys(su.factions || {})) if (civs.length && !civs.includes(name)) warn(`Setup lists faction "${name}", which isn't in game.civs.`);
  for (const b of su.boards || []) { if (!b.id || !b.name || !Array.isArray(b.steps)) warn(`Setup "${b.name || b.id}" needs an id, a name and steps.`);
    if (b.component && comps.length && !comps.some((c) => c.id === b.component)) warn(`Setup "${b.name}" refers to an unknown component "${b.component}".`); }
  if (!g.playerCount?.min || !g.playerCount?.max) warn("game.playerCount is missing.");
  if (!(g.victoryTypes || []).length) warn("game.victoryTypes is empty (players won't have win types to pick).");
  return { errors, warnings };
}

// Book ids and game ids from free text.
export const slug = (s, max = 30) => (s || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/ł/g, "l")
  .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max) || "x";
