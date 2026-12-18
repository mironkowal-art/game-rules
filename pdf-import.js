// Reads rulebook PDFs in the browser with pdf.js: the text of every page as light Markdown,
// and a picture of every page (for the "Original page" switch).
export const PDFJS_URL = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs";
export const PDFJS_WORKER = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs";

let pdfjs = null;
async function lib() {
  if (pdfjs) return pdfjs;
  pdfjs = await import(PDFJS_URL);
  pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
  return pdfjs;
}

// Lines from pdf.js text items. Pieces are grouped by height on the page; a piece printed twice at almost the
// same spot (fake bold) is kept once; a wide gap inside a line becomes " | " (table columns).
function pageLines(items) {
  const lines = [], recent = [];
  let cur = null;
  for (const it of items) {
    if (!("str" in it) || !it.str) continue;
    const x = it.transform[4], y = it.transform[5];
    const size = Math.hypot(it.transform[2], it.transform[3]) || it.height || 10;
    if (!it.str.trim()) { if (cur) cur.text += " "; continue; }
    if (recent.some((r) => r.str === it.str && Math.abs(r.x - x) < 1.6 && Math.abs(r.y - y) < 1.6)) continue;
    recent.push({ str: it.str, x, y }); if (recent.length > 12) recent.shift();
    if (!cur || Math.abs(y - cur.y) > size * 0.45) {
      if (cur) lines.push(cur);
      cur = { y, size, text: "", end: x };
    } else {
      const gap = x - cur.end;
      if (gap > size * 2.5) cur.text = cur.text.replace(/\s+$/, "") + " | ";
      else if (gap > size * 0.2 && !/\s$/.test(cur.text)) cur.text += " ";
    }
    cur.text += it.str;
    cur.size = Math.max(cur.size, size);
    cur.end = x + (it.width || it.str.length * size * 0.5);
  }
  if (cur) lines.push(cur);
  return lines;
}

function linesToRaw(lines, pageNo) {
  const sizes = lines.filter((l) => l.text.trim().length > 20).map((l) => l.size).sort((a, b) => a - b);
  const body = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 10;
  const heads = [];
  let out = "", lastY = null, lastSize = body;
  for (const l of lines) {
    const t = l.text.replace(/[ \t]+/g, " ").trim();
    if (!t) continue;
    if (/^\d{1,3}$/.test(t) && (+t === pageNo || +t === pageNo - 1 || +t === pageNo + 1 || lastY === null)) continue;  // page numbers
    if (lastY !== null && Math.abs(lastY - l.y) > Math.max(l.size, lastSize) * 1.75) out += "\n";
    if (l.size > body * 1.18 && t.length >= 3 && t.length <= 70 && !/[.!?,;]$/.test(t) && !/^[•●▪◦■►\u2022\uf0b7\-–]/.test(t)) heads.push(t);
    out += t + "\n";
    lastY = l.y; lastSize = l.size;
  }
  return { raw: out, heads };
}

// ---- raw text → light Markdown (same rules the app's built-in rulebooks were made with)
const BULLET = /^\s*[•●▪◦■►\u2022\uf0b7\-–]\s*$/;
const BULLET_TEXT = /^\s*[•●▪◦■►\u2022\uf0b7]\s*(.+)$/;
const NUM_ITEM = /^\s*(\d{1,2}[.)]|[a-z][.)])\s+\S/;
const SECTION_NUM = /^\d+(\.\d+)+\.?\s+\S/;
const END_SENT = /[.!?:;)”"]$/;
const GLYPHS = "•●▪◦■►\u2022\uf0b7";
const isUpper = (c) => c !== c.toLowerCase() && c === c.toUpperCase();
const isLowerStart = (s) => { const c = s[0] || ""; return c !== c.toUpperCase() && c === c.toLowerCase(); };

function isHeading(line, heads) {
  const s = line.trim();
  if (!s || s.length > 70 || /^[•●▪◦■►\u2022\uf0b7]/.test(s)) return false;
  if (heads.has(s)) return !(s.endsWith(".") && s.length > 40);
  if (SECTION_NUM.test(s) && s.length < 60 && !END_SENT.test(s)) return true;
  const letters = [...s].filter((c) => c.toLowerCase() !== c.toUpperCase());
  return letters.length >= 4 && letters.every(isUpper) && !END_SENT.test(s.replace(/:$/, "")) && s.split(/\s+/).length <= 8;
}
function joinLines(lines) {
  let out = "";
  for (let ln of lines) {
    ln = ln.trim();
    if (!out) out = ln;
    else if (/[A-Za-zÀ-ž]-$/.test(out) && isLowerStart(ln)) out = out.slice(0, -1) + ln;
    else out += " " + ln;
  }
  return out;
}
const LEADER = /(?:\.\s*){4,}\d/g;
const ENTRY = /([^\s.\d][^.]*?(?:\.[^\s.][^.]*?)*?)\s*\.(?:\s*\.)*\s*(\d{1,3})(?=\s|$)/g;
function tocMd(text) {
  let flat = text.replace(/\s+/g, " ").trim(), title = "";
  const m0 = flat.match(/^(CONTENTS|TABLE OF CONTENTS|SPIS TREŚCI|SPIS TRESCI|INHALT|SOMMAIRE|ÍNDICE)\s+/i);
  if (m0) { title = m0[1]; flat = flat.slice(m0[0].length); }
  const entries = []; let intro = "";
  for (const m of flat.matchAll(ENTRY)) {
    let name = m[1].replace(/^[\s.,]+|[\s.,]+$/g, "");
    if (!entries.length && m.index > 0) intro += flat.slice(0, m.index).trim() + " ";
    if (!entries.length && name.includes(": ")) { intro += name.slice(0, name.lastIndexOf(": ") + 1) + " "; name = name.slice(name.lastIndexOf(": ") + 2).trim(); }
    if (name.length > 90) { const cut = Math.max(name.lastIndexOf(": "), name.lastIndexOf(". ")); if (cut > 0) { intro += name.slice(0, cut + 1) + " "; name = name.slice(cut + 1).trim(); } else name = name.slice(-60); }
    for (let part of name.split(/(?<=[a-z])\s+(?=[A-Z0-9][A-Z0-9’' &:-]{3,}$)/)) {
      part = part.trim();
      const sub = /^o\s+\S/.test(part);
      entries.push([+m[2], (sub ? "  " : "") + part.replace(/^o\s+/, "")]);
    }
  }
  if (entries.length < 5) return null;
  entries.sort((a, b) => a[0] - b[0]);
  const out = [];
  if (title) out.push("### " + title.toUpperCase());
  intro = intro.trim();
  const mh = intro.match(/^([A-Z][A-Z &’'-]{3,})\s+(?=[A-Z][a-z])/);
  if (mh && !title) { out.push("### " + mh[1].trim()); intro = intro.slice(mh[0].length); }
  if (intro) out.push(intro);
  out.push(entries.map(([p, n]) => `${n.startsWith("  ") ? "  " : ""}- ${n.trim()} — p. ${p}`).join("\n"));
  return out.join("\n\n");
}

export function toMarkdown(text, headings = []) {
  const heads = new Set(headings.map((x) => x.trim()));
  // contents pages: dot leaders, or titles and page numbers in columns ("Setup | 6")
  if ((text.match(/\S \| \d{1,3}(?=\s|$)/g) || []).length >= 5) text = text.replace(/\s*\|\s*(\d{1,3})(?=\s|$)/g, " . . . . $1");
  if ((text.match(LEADER) || []).length >= 5) { const t = tocMd(text); if (t) return t; }
  let lines = text.replace(/\r/g, "").split("\n").map((l) => l.replace(/\s+$/, ""));
  lines = lines.filter((l) => !/^\s*(©|\(c\)|TM & ©)\s*\d{4}/i.test(l));
  // lone bullet glyphs separated from their items
  for (let i = 0; i < lines.length;) {
    const t = lines[i].trim();
    if (t && GLYPHS.includes(t) && t.length === 1) {
      const a = i; let n = 0;
      while (i < lines.length && (!lines[i].trim() || (lines[i].trim().length === 1 && GLYPHS.includes(lines[i].trim())))) { n += lines[i].trim() ? 1 : 0; i++; }
      const blocks = []; let cur = [];
      for (let j = i; j < lines.length && blocks.length < 4; j++) { if (lines[j].trim()) cur.push(j); else if (cur.length) { blocks.push(cur); cur = []; } }
      if (cur.length && blocks.length < 4) blocks.push(cur);
      const target = blocks.filter((b) => !isHeading(lines[b[0]], heads)).find((b) => b.length >= n)?.slice(0, n) || [];
      for (const k of target) if (!BULLET_TEXT.test(lines[k])) lines[k] = "• " + lines[k].trim();
      lines.splice(a, i - a); i = a; continue;
    }
    i++;
  }
  // "o Item" bullets (a bullet font read as the letter o): when the page has two or more, with a capital after the o
  const oItem = /^\s*[o\uf0a7\uf0d8]\s+(?=[A-ZÀ-ÝĄĆĘŁŃÓŚŹŻ0-9"„“])/;
  if (lines.filter((l) => oItem.test(l)).length >= 2) lines = lines.map((l) => (oItem.test(l) ? "• " + l.replace(oItem, "") : l));
  const lens = lines.map((l) => l.trim().length).filter((n) => n > 25).sort((a, b) => a - b);
  const full = lens.length >= 5 ? lens[Math.floor(lens.length * 0.8)] : 70;
  // three or more short lines in a row that aren't a wrapped sentence: a list
  for (let k = 0; k < lines.length;) {
    let e = k;
    const short = (l) => { const t = l.trim(); return t && t.length < full * 0.55 && !/^#|^• |^- /.test(t) && !/[,\-–]$/.test(t) && !isHeading(t, heads); };
    while (e < lines.length && short(lines[e])) e++;
    if (e - k >= 3 && (lines.slice(k + 1, e).every((l) => !isLowerStart(l.trim())) || lines.slice(k, e).every((l) => /^[^:]{1,30}:\s/.test(l.trim())))) for (let j = k; j < e; j++) lines[j] = "• " + lines[j].trim();
    k = Math.max(e, k + 1);
  }
  const blocks = []; let para = [], items = [], curItem = null;
  const flush = () => { if (para.length) { blocks.push(joinLines(para)); para = []; } if (items.length) { blocks.push(items.join("\n")); items = []; } };
  for (const ln of lines) {
    const s = ln.trim();
    if (!s) { if (curItem !== null) { items.push(curItem); curItem = null; } flush(); continue; }
    if (isHeading(s, heads)) { if (curItem !== null) { items.push(curItem); curItem = null; } flush(); blocks.push("### " + s); continue; }
    const m = s.match(BULLET_TEXT);
    if (m || NUM_ITEM.test(s)) {
      if (curItem !== null) items.push(curItem);
      if (para.length) { blocks.push(joinLines(para)); para = []; }
      curItem = m ? "- " + m[1].trim() : s; continue;
    }
    if (curItem !== null) {
      if (isLowerStart(s) || !/[.!?)]$/.test(curItem)) { curItem = joinLines([curItem, s]); continue; }
      items.push(curItem); curItem = null;
      if (items.length) { blocks.push(items.join("\n")); items = []; }
    }
    if (para.length && END_SENT.test(para[para.length - 1].trim()) && para[para.length - 1].trim().length < full * 0.8) { blocks.push(joinLines(para)); para = []; }
    para.push(s);
  }
  if (curItem !== null) items.push(curItem);
  flush();
  return blocks.filter((b) => b.trim()).join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

// Reads one PDF. progress(text) reports as it goes. Returns { pageCount, pages: [{page, headings, text, chars}], images: [...] }.
export async function readPdf(file, { book, pictures = true, pictureWidth = 1100, progress = () => {} } = {}) {
  const pdf = await (await lib()).getDocument({ data: await file.arrayBuffer() }).promise;
  const pages = [], images = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    progress(`${file.name}: page ${n} of ${pdf.numPages}`);
    const page = await pdf.getPage(n);
    const tc = await page.getTextContent();
    const { raw, heads } = linesToRaw(pageLines(tc.items), n);
    const text = toMarkdown(raw, heads);
    const headings = text.split("\n").filter((l) => l.startsWith("### ")).map((l) => l.slice(4)).slice(0, 30);
    pages.push({ book, page: n, headings, text, chars: text.replace(/\s/g, "").length });
    if (pictures) {
      const vp1 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: pictureWidth / vp1.width });
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(vp.width); canvas.height = Math.round(vp.height);
      await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;
      let q = 0.72, data = canvas.toDataURL("image/webp", q);
      while (data.length > 850000 && q > 0.3) { q -= 0.12; data = canvas.toDataURL("image/webp", q); }
      images.push({ book, page: n, w: canvas.width, h: canvas.height, data });
      canvas.width = canvas.height = 0;
    }
    page.cleanup();
  }
  const count = pdf.numPages;
  await pdf.destroy();
  return { pageCount: count, pages, images };
}
