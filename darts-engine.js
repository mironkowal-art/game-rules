// Darts scoring. A game is its settings plus the list of throws; the scoreboard is worked out by replaying
// the throws, so Undo just drops the last one. Throw: { n: number hit (0 = miss, 25 = bull), m: 1 single / 2 double / 3 treble }
// or { end: true } to end a turn early.

export const CRICKET_TARGETS = [20, 19, 18, 17, 16, 15, 25];
export const MODES = {
  cutthroat: { label: "Cut-throat cricket", kind: "cricket", help: "Close 15–20 and Bull (3 marks each). Extra marks on a number you've closed give those points to every opponent who hasn't closed it. Lowest score wins once you've closed everything." },
  cricket: { label: "Cricket", kind: "cricket", help: "Close 15–20 and Bull. Extra marks on a number you've closed score for you while an opponent still has it open. Highest score wins once you've closed everything." },
  noscore: { label: "No-score cricket", kind: "cricket", help: "First to close 15–20 and Bull wins. No points." },
  x501: { label: "501", kind: "x01", start: 501, help: "Count down from 501 to exactly 0. With double out, the last dart must be a double (or the bullseye)." },
  x301: { label: "301", kind: "x01", start: 301, help: "Count down from 301 to exactly 0. With double out, the last dart must be a double (or the bullseye)." },
};

export const dartLabel = (t) => (t.end ? "—" : !t.n ? "Miss" : t.n === 25 ? (t.m === 2 ? "Bull" : "25") : `${["", "", "D", "T"][t.m]}${t.n}`);
const valueOf = (t) => (t.n || 0) * (t.m || 1);
export const validThrow = (t) => t.end || (t.n === 0) || (t.n === 25 && (t.m === 1 || t.m === 2)) || (t.n >= 1 && t.n <= 20 && [1, 2, 3].includes(t.m));

export function replay(game) {
  const mode = MODES[game.mode];
  const N = game.players.length;
  const targets = mode.kind === "cricket" ? (game.targets || CRICKET_TARGETS) : [];
  const st = {
    kind: mode.kind, targets,
    marks: game.players.map(() => Object.fromEntries(targets.map((n) => [n, 0]))),
    scores: game.players.map(() => (mode.kind === "x01" ? mode.start : 0)),
    darts: game.players.map(() => 0),          // darts thrown
    hitMarks: game.players.map(() => 0),       // cricket: marks that counted (for marks per round)
    points: game.players.map(() => 0),         // x01: points scored (for the 3-dart average)
    turns: game.players.map(() => []),         // per player: list of turns, each a list of throws
    cur: 0, turn: [], round: 1, winner: null, bust: false, lastBust: null,
  };
  let turnStart = st.scores.slice();
  const nextPlayer = () => {
    st.turns[st.cur].push(st.turn);
    st.turn = []; st.bust = false;
    st.cur = (st.cur + 1) % N;
    if (st.cur === 0) st.round++;
    turnStart = st.scores.slice();
  };
  for (const t of game.throws) {
    if (st.winner !== null) break;
    if (t.end) { nextPlayer(); continue; }
    const p = st.cur;
    st.turn.push(t); st.darts[p]++;
    if (mode.kind === "cricket") {
      if (targets.includes(t.n)) {
        const hits = t.m;
        const before = st.marks[p][t.n];
        const closing = Math.max(0, Math.min(3 - before, hits));
        const extra = hits - closing;
        st.marks[p][t.n] = before + hits;
        const others = game.players.map((_, i) => i).filter((i) => i !== p);
        const openFor = others.filter((i) => st.marks[i][t.n] < 3);
        let counted = closing;
        if (extra > 0 && openFor.length) {
          counted += extra;
          const pts = extra * t.n;
          if (game.mode === "cutthroat") openFor.forEach((i) => (st.scores[i] += pts));
          else if (game.mode === "cricket") st.scores[p] += pts;
        }
        st.hitMarks[p] += counted;
      }
      const closedAll = targets.every((n) => st.marks[p][n] >= 3);
      if (closedAll) {
        const others = game.players.map((_, i) => i).filter((i) => i !== p);
        const ok = game.mode === "cutthroat" ? others.every((i) => st.scores[p] <= st.scores[i])
          : game.mode === "cricket" ? others.every((i) => st.scores[p] >= st.scores[i]) : true;
        if (ok) st.winner = p;
      }
    } else {
      const v = valueOf(t);
      const left = st.scores[p] - v;
      const isDouble = t.m === 2;  // includes the bullseye (25 × 2)
      const bust = left < 0 || (game.doubleOut && left === 1) || (left === 0 && game.doubleOut && !isDouble);
      if (bust) {
        st.points[p] -= turnStart[p] - st.scores[p];
        st.scores[p] = turnStart[p];
        st.bust = true; st.lastBust = p;
        nextPlayer();
        continue;
      }
      st.scores[p] = left; st.points[p] += v;
      if (left === 0) st.winner = p;
    }
    if (st.winner === null && st.turn.length === 3) nextPlayer();
  }
  if (st.winner !== null && st.turn.length) { st.turns[st.cur].push(st.turn); }
  st.stats = game.players.map((_, i) => {
    const rounds = st.darts[i] / 3;
    return mode.kind === "cricket"
      ? { mpr: rounds ? +(st.hitMarks[i] / rounds).toFixed(2) : 0, darts: st.darts[i] }
      : { avg: rounds ? +(st.points[i] / rounds).toFixed(1) : 0, darts: st.darts[i] };
  });
  return st;
}

// Who's in which place at the end (or right now): cricket cut-throat lowest first, standard highest first, x01 lowest left first.
export function standings(game, st) {
  const idx = game.players.map((_, i) => i);
  const closed = (i) => st.targets.filter((n) => st.marks[i][n] >= 3).length;
  const cmp = st.kind === "x01" ? (a, b) => st.scores[a] - st.scores[b]
    : game.mode === "cutthroat" ? (a, b) => closed(b) - closed(a) || st.scores[a] - st.scores[b]
    : game.mode === "cricket" ? (a, b) => closed(b) - closed(a) || st.scores[b] - st.scores[a]
    : (a, b) => closed(b) - closed(a);
  const order = idx.sort(cmp);
  if (st.winner !== null) { order.splice(order.indexOf(st.winner), 1); order.unshift(st.winner); }
  return order;
}
