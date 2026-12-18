// Cross-references between rule pages, read from the rulebooks' own text:
//   "[see rule 15.4]", "see rules 9.8.1 and 9.8.5", "rule A3.3.1"  -> the page whose heading is that rule number
//   "(see page 30)", "see page 42 of the rulebook"                  -> that page of the same book (or the core book)
// Used by Ask AI so that when it picks a page, the pages that page points to come along too.

const RULE_HEADING = /^#{1,6}\s*([A-Z]?\d+(?:\.\d+)+)\b/gm;
const RULE_REF = /\brules?\s+((?:[A-Z]?\d+(?:\.\d+)+)(?:\s*(?:,|and|&)\s*[A-Z]?\d+(?:\.\d+)+)*)/gi;
const PAGE_REF = /\bsee\s+(?:also\s+)?(?:pages?|p\.)\s*(\d{1,3})(\s+of\s+the\s+(?:core\s+)?rule\s?book)?/gi;

// pages: [{key, book, page, text}], coreBook: id of the main rulebook ("of the rulebook" refs)
export function buildLinks(pages, coreBook = "core") {
  const byBookPage = new Map(pages.map((p) => [`${p.book}|${p.page}`, p]));
  const ruleAt = new Map();
  for (const p of pages) {
    for (const m of (p.text || "").matchAll(RULE_HEADING)) if (!ruleAt.has(m[1])) ruleAt.set(m[1], p);
  }
  const findRule = (num) => {
    // "9.8.1" not a heading of its own? use the nearest parent that is ("9.8", "9")
    for (let n = num; n; n = n.includes(".") ? n.slice(0, n.lastIndexOf(".")) : "") if (ruleAt.has(n)) return ruleAt.get(n);
    return null;
  };
  const links = new Map();
  for (const p of pages) {
    const out = new Set();
    const t = p.text || "";
    for (const m of t.matchAll(RULE_REF)) {
      for (const num of m[1].split(/\s*(?:,|and|&)\s*/)) { const q = findRule(num.trim()); if (q && q !== p) out.add(q.key); }
    }
    for (const m of t.matchAll(PAGE_REF)) {
      const q = byBookPage.get(`${m[2] ? coreBook : p.book}|${parseInt(m[1], 10)}`);
      if (q && q !== p) out.add(q.key);
    }
    links.set(p.key, [...out]);
  }
  // both directions: a page that points here is related too (e.g. the Borg invasion page points back to first strike)
  for (const [k, outs] of [...links]) for (const o of outs) { const back = links.get(o); if (back && !back.includes(k)) back.push(k); }
  return links;
}

// Adds the pages the chosen pages point to (one step), most-referenced first, up to max pages in total.
export function withLinked(chosen, links, byKey, max = 14) {
  const result = [...chosen];
  const score = new Map();
  for (const p of chosen) for (const k of links.get(p.key) || []) if (!result.some((x) => x.key === k)) score.set(k, (score.get(k) || 0) + 1);
  for (const [k] of [...score].sort((a, b) => b[1] - a[1])) {
    if (result.length >= max) break;
    if (byKey[k]) result.push(byKey[k]);
  }
  return result;
}
