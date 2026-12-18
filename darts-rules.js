// Darts as a game in the app: rules written for the app (plain-language summary of the usual pub/league rules),
// in the same "rules-data/2" format as the other games. An app admin's app adds it once if it's missing.
const R = (page, headings, text) => ({ book: "rules", page, headings, text: text.trim() });

export const DARTS_DATA = {
  format: "rules-data/2",
  source: "Darts rules for the Game Rules app (written for the app: the usual pub and league rules, plain-language summary), version 1",
  game: {
    id: "darts",
    name: "Darts",
    short: "Darts",
    books: [{ id: "rules", short: "Rules", title: "Darts rules (Cricket, Cut-throat, 501/301)", aliases: ["darts", "rules"] }],
    civs: [],
    colors: [],
    playerCount: { min: 1, max: 8 },
    victoryTypes: ["Cut-throat cricket: closed everything with the lowest score", "Cricket: closed everything with the highest score",
      "No-score cricket: first to close everything", "501 / 301: checked out to exactly 0"],
    components: [{ id: "base", name: "Darts", base: true, civs: [], pages: [] }],
    toc: [{ book: "rules", chapters: [
      { t: "The board and the throw", p: 1, sub: [{ t: "Scoring areas", p: 1 }, { t: "A turn", p: 1 }, { t: "Which darts count", p: 1 }] },
      { t: "Who throws first", p: 2, sub: [] },
      { t: "Cricket", p: 3, sub: [{ t: "Marks and closing", p: 3 }, { t: "Scoring", p: 3 }, { t: "Winning", p: 3 }] },
      { t: "Cut-throat cricket", p: 4, sub: [] },
      { t: "No-score cricket", p: 5, sub: [] },
      { t: "501 and 301", p: 6, sub: [{ t: "Bust", p: 6 }, { t: "Double out", p: 6 }, { t: "Double in (variant)", p: 6 }] },
      { t: "The scoreboard in this app", p: 7, sub: [] },
    ] }],
    setup: {
      everyone: { title: "Every player needs", items: ["3 darts", "A place in the throwing order (see “Who throws first”)"], refs: [{ book: "rules", page: 2 }] },
      factions: {},
      boards: [
        { id: "standard", name: "Standard board and oche", steps: ["Hang the board so the centre of the bullseye is 1.73 m (5 ft 8 in) above the floor.",
          "Mark the throwing line (oche) 2.37 m (7 ft 9¼ in) from the face of the board, measured along the floor.",
          "The 20 segment is at the top.", "Decide the throwing order.", "Open 🎯 Darts in the app and start the scoreboard."], refs: [{ book: "rules", page: 1 }, { book: "rules", page: 2 }] },
      ],
    },
    notes: [
      { title: "Bull in cricket", text: "In all cricket games the outer bull (25) is one mark and the bullseye (50) is two marks. There is no treble bull. Extra marks on a closed bull score 25 each.", refs: [{ book: "rules", page: 3 }] },
      { title: "Bullseye as a finishing double", text: "In 501/301 with double out, the bullseye (50) counts as a double (2 × 25), so it can finish a game on 50.", refs: [{ book: "rules", page: 6 }] },
      { title: "Darts after the winning dart", text: "Once a dart wins the game, the game is over: any darts thrown after it in the same turn don't count.", refs: [{ book: "rules", page: 3 }, { book: "rules", page: 6 }] },
    ],
    openQuestions: [
      { id: "bounce-out", title: "Bounce-outs and fall-outs", question: "A dart that bounces off the board or falls out before the turn ends scores nothing (page 1). Do we allow a re-throw?",
        options: ["No re-throw: the dart is used and scores nothing (league rule)", "Re-throw a bounce-out from the wire, but not one that just missed", "Always re-throw"], suggestion: 0, refs: [{ book: "rules", page: 1 }] },
      { id: "first-throw", title: "Who throws first", question: "How do we decide the order (page 2)?", options: ["Closest to the bull throws first (bull-off)", "Random order (the app's 🎲 Shuffle)", "Loser of the last game throws first"], suggestion: 0, refs: [{ book: "rules", page: 2 }] },
      { id: "double-in", title: "Double in for 501/301", question: "Do we play with double in (your score only starts counting with a double, page 6)?", options: ["No, straight in", "Yes, double in for 301 only", "Yes, double in for both"], suggestion: 0, refs: [{ book: "rules", page: 6 }] },
      { id: "cricket-points-tie", title: "Cricket: everyone closed and points tied", question: "If several players have everything closed and the same points, who wins?", options: ["The first one to have closed everything", "Play on: the next player to score points wins", "A draw"], suggestion: 0, refs: [{ book: "rules", page: 3 }, { book: "rules", page: 4 }] },
    ],
  },
  pages: [
    R(1, ["THE BOARD AND THE THROW", "Scoring areas", "A turn", "Which darts count"], `
### THE BOARD AND THE THROW

### Scoring areas
The board is split into 20 numbered segments, with 20 at the top.
- Single: the big areas of a segment score its number.
- Double: the thin outer ring scores twice the number.
- Treble: the thin inner ring scores three times the number.
- Outer bull: the green ring around the centre scores 25.
- Bullseye: the red centre scores 50 and counts as a double (double 25).
- Outside the outer wire: no score.

### A turn
A turn is up to three darts, thrown one at a time from behind the oche (throwing line). Players take turns in a fixed order. You may stop throwing early, for example when you're about to bust in 501.

### Which darts count
- A dart scores where its point is in the board, after all three darts of the turn have been thrown.
- A dart on a wire scores the area its point is in.
- A dart that bounces off the board, falls out before you've finished the turn, or misses the board scores nothing, and it counts as one of your three darts.
- Darts are only taken out of the board after the score has been agreed.
- Your foot may touch the oche but not step over it.
`),
    R(2, ["WHO THROWS FIRST"], `
### WHO THROWS FIRST
The usual way is a bull-off: each player throws one dart at the bull, and the closest throws first, the next closest second, and so on. A dart that stays in the bullseye or outer bull must be taken out before the next player throws, so it can't be knocked out.

Groups also often use a random order, or let the loser of the last game start. Agree on one before the game.

In this app, the order on the setup screen is the throwing order; 🎲 Shuffle order makes it random. Rematch keeps the same players and lets the next player start.
`),
    R(3, ["CRICKET", "Marks and closing", "Scoring", "Winning"], `
### CRICKET
Cricket is played on the numbers 15 to 20 and the bull. Every other number scores nothing.

### Marks and closing
- A single is 1 mark on its number, a double 2 marks, a treble 3 marks.
- The outer bull is 1 mark on the bull, the bullseye is 2 marks.
- With 3 marks on a number you have closed it (on a chalkboard: / then ✕ then a circled ✕).
- Numbers can be closed in any order.
- A number that every player has closed is dead: nobody can score on it any more.

### Scoring
Once you have closed a number, every extra mark on it scores its value (bull: 25) for you, as long as at least one opponent hasn't closed it yet. If the closing dart has marks left over (for example a treble when you already had 2 marks), the extra marks score straight away.

### Winning
You win when you have closed all seven targets (15–20 and the bull) and you have at least as many points as every other player. If you've closed everything but someone has more points, keep scoring on numbers they haven't closed until you're level or ahead. Once a dart wins the game, the rest of that turn doesn't count.
`),
    R(4, ["CUT-THROAT CRICKET"], `
### CUT-THROAT CRICKET
Played exactly like Cricket (same targets, marks and closing), with one difference: points go to your opponents, not to you.

- Once you have closed a number, every extra mark on it gives its value to each opponent who hasn't closed that number yet. Opponents who have closed it get nothing.
- A low score is good: you want to stay low and load points onto everyone else.

### Winning
You win when you have closed all seven targets and you have the lowest score, or are level for the lowest. If you've closed everything but someone has fewer points, keep throwing: hitting numbers they haven't closed gives them points until you're lowest.

It works best with three or more players; with two it plays like Cricket in reverse.
`),
    R(5, ["NO-SCORE CRICKET"], `
### NO-SCORE CRICKET
Also called "Mickey Mouse" in some pubs. Same targets, marks and closing as Cricket, but nobody scores points. The first player to close all seven targets (15–20 and the bull) wins.

A good game for beginners or for a quick round.
`),
    R(6, ["501 AND 301", "Bust", "Double out", "Double in (variant)"], `
### 501 AND 301
Every player starts on 501 (or 301) and subtracts the total of each dart from it. The first to reach exactly 0 wins.

### Bust
If a dart would take you below 0, or to 1 (or to 0 without a double, when playing double out), you have bust: your turn ends at once, and your score goes back to what it was at the start of that turn. Darts already thrown in that turn don't count.

### Double out
The standard rule: the dart that brings you to exactly 0 must be a double (the bullseye counts as double 25). For example, on 32 you need double 16; on 50 you can use the bullseye. Without double out ("straight out"), any dart that reaches exactly 0 wins.

### Double in (variant)
Some groups also play double in: your score only starts going down once you hit a double, and that double counts. Agree on it before the game; the app's scoreboard plays straight in.

### Checkout
The highest checkout with three darts is 170 (treble 20, treble 20, bullseye).
`),
    R(7, ["THE SCOREBOARD IN THIS APP"], `
### THE SCOREBOARD IN THIS APP
Open 🎯 Darts (in the menu, or Scoreboard while Darts is the chosen game).

- Setup: choose the game, add players (from your house or just by name), set the order, Start.
- Scoring a dart: tap the number for a single. For a double or treble, tap Double or Treble first. In cricket you can also tap a square in the current player's column.
- Miss for a dart outside the scoring numbers, Undo for the last dart, End turn to finish a turn early.
- After the third dart the next player is up by itself. Busts in 501/301 are worked out for you.
- The board shows marks per round (MPR) in cricket and the three-dart average in 501/301.
- When someone wins the game is saved to your house's results; Undo last dart takes it back if the win was a mistake.
`),
  ],
  houseRules: [],
};
