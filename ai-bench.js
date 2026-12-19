// Star Trek Ascendancy test questions for comparing AI models (Admin → Compare AI models).
// Questions asked at a real game night (Dec 18, 2026). "points" are what a correct answer has to say,
// checked with simple patterns, so the score is a rough guide; "ref" is the reviewed answer to compare with.
// source: "official" (Final Frontier books) or "alt" (the fan rules, UCR 4.0).

export const BENCH_GAME = /star trek/i;

export const BENCH = [
  { id: "borg-first-strike", source: "alt",
    q: "A Borg cube attacks my planet, which has resource nodes and my ships in orbit. Who gets First Strike, and do the nodes fight in the space battle?",
    ref: "Two separate fights. 1) Space battle: only ships fight (a starbase adds 1 die); the players' ships have First Strike in the first round. 2) If the cube is still there, assimilation (an invasion): the nodes/structures roll, and they have First Strike again. The cube starts each fight with 9 dice and shields 0. (UCR p.34–35, 46, 50)",
    points: [
      ["Two separate fights: space battle, then assimilation/invasion", /space battle[\s\S]*(assimilat|invasion|invade)|(assimilat|invasion)[\s\S]*space battle/i],
      ["Ships have First Strike in the space battle", /ships?[^.]{0,120}first strike|first strike[^.]{0,120}ships?/i],
      ["Nodes don't roll in the space battle", /nodes?[^.]{0,80}(do not|don't|doesn't|does not|not|never)[^.]{0,60}(space battle|fight|roll|take part|participate)|only (your |the |player )?ships[^.]{0,40}(fight|roll|take part)/i],
      ["Nodes/structures have First Strike in the assimilation", /(nodes?|structures?|planet)[^.]{0,150}first strike|first strike[^.]{0,150}(nodes?|structures?|assimilat|invasion)/i],
    ] },
  { id: "breen-vs-borg", source: "alt",
    q: "Does the Breen starting advancement Territorial Defence roll against a Borg cube entering a Breen system? How many dice?",
    ref: "Under UCR: no, the card's note says Territorial Defence does not affect the Borg (appendix A17). (Official books: 1 die, a 6 removes 1 Borg attack die.)",
    points: [
      ["Says it doesn't affect the Borg", /(does not|doesn't|not|no)[^.]{0,40}(affect|apply|work|effect)[^.]{0,40}borg|borg[^.]{0,40}(immune|unaffected|not affected)|no (roll|dice)/i],
      ["Doesn't say 9 dice", (a) => !/\b(9|nine) dice\b(?![^.]{0,40}(not|attack))/i.test(a)],
    ] },
  { id: "research-tokens", source: "alt",
    q: "In UCR, how many research tokens can I add to one research project per turn?",
    ref: "One token per project in each Building Phase (UCR 7.4); you may add one to each of your projects.",
    points: [
      ["One token per project", /\b(one|1)\b[^.]{0,60}(token|resource)[^.]{0,60}(each|per|every)?[^.]{0,30}project|project[^.]{0,60}\b(one|1)\b[^.]{0,30}(token|resource)/i],
      ["In the Building Phase", /building phase/i],
    ] },
  { id: "new-command", source: "alt",
    q: "I completed a research project that gives a Command token. Does the new Command token come in ready or exhausted?",
    ref: "Exhausted (face down); it refreshes in the next Recharge, so you can't use it this round (UCR 14.3.2).",
    points: [
      ["Exhausted / face down", /exhaust|face.?down/i],
      ["Ready from the next round / Recharge", /recharge|next (game )?round|refresh/i],
    ] },
  { id: "move-in-core", source: "official",
    q: "I win a space battle. My ships that joined from adjacent systems are on the space lanes. Do they move into the system?",
    ref: "Yes: all surviving attacking ships on the lanes immediately move into the attacked system (core p.31, 46).",
    points: [
      ["Yes, they move into the system", /(move|moves|moved)[^.]{0,40}into (the )?(attacked |contested )?system|enter (the )?system/i],
      ["Automatically / must", /automatic|immediately|must|all (surviving|remaining)/i],
    ] },
  { id: "move-in-ucr", source: "alt",
    q: "Under UCR, after winning a space battle, must my ships on the space lanes move into the system?",
    ref: "No: the winner may make a free Tactical Manoeuvre with some or all ships (impulse, existing lanes), and all ships that move must end in the same sector (UCR p.33).",
    points: [
      ["Tactical manoeuvre", /tactical man/i],
      ["Optional (some or all / may)", /optional|\bmay\b|choose|some or all|not (required|forced)|don't have to|do not have to/i],
      ["All moved ships end in the same sector/system", /same (sector|system)/i],
    ] },
  { id: "invasion-adjacent", source: "official",
    q: "Can my ships in an adjacent system join a planetary invasion?",
    ref: "No. Only ships in the system roll in an invasion; move them in first. The invasion needs its own Command.",
    points: [
      ["No", /\bno\b|cannot|can't|can not|only ships (in|already in|that are in)/i],
      ["Only ships in the system", /only[^.]{0,40}ships?[^.]{0,40}(in|at) (the|that) system|must be in (the|that) system|in orbit/i],
    ] },
  { id: "borg-attack-after", source: "alt",
    q: "Does a Borg cube attack ships again after executing its Command card?",
    ref: "Normally it attacks first, then executes its card, then assimilates. Only after the first reshuffle of the Borg Command deck does it attack both before and after the card (Attack – Command – Attack, 15.5.1).",
    points: [
      ["Attacks first, before the card", /(first|before)[^.]{0,80}(attack|space battle|engage)|(attack|engage)[^.]{0,80}(first|before)/i],
      ["Second attack only after the first reshuffle", /reshuffl/i],
    ] },
  { id: "two-cubes", source: "alt",
    q: "Two Borg cubes are near the Romulans. If one cube attacks, does the other cube join the same space battle?",
    ref: "No. Each cube's activation (and battle) is resolved separately, one cube at a time (15.2.2).",
    points: [
      ["No, separately", /\bno\b|separate|its own|each cube|one (cube )?at a time|individually/i],
      ["Doesn't say both join", (a) => !/both cubes (join|fight together|take part)/i.test(a) || /not/i.test(a)],
    ] },
  { id: "battle-command", source: "official",
    q: "Does starting a space battle cost a Command token?",
    ref: "Yes, 1 Command to initiate, separate from the Command spent moving (core p.24, 30).",
    points: [
      ["Yes, a Command", /\byes\b|costs?[^.]{0,30}command|spend[^.]{0,30}command|requires?[^.]{0,30}command/i],
      ["Separate from the move", /separate|additional|another|second|in addition|as well as|besides/i],
    ] },
  { id: "breen-territory", source: "official",
    q: "What is Breen Territory?",
    ref: "The Breen Home System plus every system the Breen control that is linked to it by an unbroken chain of Breen-controlled systems (Civilizations p.5).",
    points: [
      ["Home system", /home ?(system|world)/i],
      ["Unbroken chain of controlled systems", /contiguous|unbroken|connected|chain|link/i],
      ["Systems the Breen control", /control/i],
    ] },
  { id: "hub-unconnected", source: "alt",
    q: "We play with only Home Systems at the start. The Borg Transwarp Hub has no space lanes. How do the Borg cubes get out of it?",
    ref: "The cube explores (UCR 15.3.4–15.3.5): roll a random direction and the space lane die, connect or place a new system. Transwarp Conduits connect to the Hub as soon as they are discovered.",
    points: [
      ["The cube explores", /explor/i],
      ["Random direction / space lane die", /random|space lane die|roll/i],
      ["Transwarp Conduits", /conduit/i],
    ] },
];

export const BENCH_MODELS = ["gemini-3.5-flash-lite", "gemini-3.5-flash-lite two-step", "gemini-3.8-flash", "gemini-3.6-flash", "gemini-4-hydrogen", "gemini-helium"];

export function grade(item, answer) {
  const a = String(answer || "");
  const hits = item.points.map(([label, test]) => ({ label, ok: typeof test === "function" ? !!test(a) : test.test(a) }));
  return { hits, score: hits.filter((x) => x.ok).length, of: hits.length };
}
