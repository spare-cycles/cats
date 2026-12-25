/* eslint-disable no-restricted-syntax, no-plusplus, no-continue, no-bitwise, no-param-reassign, @typescript-eslint/no-use-before-define, no-unused-vars --
 * Simulation code: the engine advances the cat it is handed in place, walks
 * short arrays in `for…of`, and its decisions refer to one another. The base
 * no-unused-vars can't see a type's parameters. */
// Cat brains for the footer strip.
//
// Decision: needs drift -> each decision scored as a product of considerations,
// each a normalised input through a response curve (Infinite Axis Utility
// System; Lewis, Game AI Pro 3 ch. 13) -> dual-utility pick: highest rank band,
// then weighted random among options within half of the best (Dill, Game AI
// Pro 2 ch. 3). Execution: the chosen goal (where to go, which gait, which pose
// to end in, what to face) is reached through the atlas pose graph.
//
// Personality knobs follow Mikkola et al. 2021 (doi:10.3390/ani11071991):
// boldness (= -fearfulness), activity/playfulness, sociability toward humans,
// sociability toward cats (low end = dominant: holds ground), grooming.
// Those studies are owner-rated; how a knob bends a curve here is this
// strip's design, not a published mapping.
//
// The cat-day (`cat-day.ts`) modulates the whole: boredom grows, and the moves
// score, with the day's activity; naps restore faster and score higher at night.
import { type CatDayPhase, catDayPhase } from './cat-day.js';

export type Tone = 'dark' | 'body' | 'light';
export type AtlasAction = {
  row: number;
  frames: number;
  fps: number;
  loop: boolean;
  from: string;
  to: string;
  steps?: number[];
  rate?: number;
  /** Par image, le haut de la tête `[x, y]` en px de sprite : où accrocher le nom. */
  head?: [number, number][];
  /**
   * A drop: from image `frame` on the page draws the carrot, which was centred
   * at `pivot` (sprite px in the cell) and turned like tumble image `turn`.
   */
  release?: { frame: number; pivot: [number, number]; turn: number };
  /** A pick-up: from this image on the carrot is in the paws, drawn by the row. */
  grab?: number;
  /** A carrot row: where the carrot's centre sits in the cell, sprite px. */
  pivot?: [number, number];
  /** A carrot row, per image: sprite px from the centre down to the carrot's lowest pixel. */
  low?: number[];
};
export type Atlas = {
  cols: number;
  rows: number;
  pitch_x: number;
  pitch_y: number;
  gutter: number;
  width: number;
  height: number;
  /** One mask per tone: the coat's three, then any painted the same on every coat. */
  tones: string[];
  coats: Record<string, Record<Tone, string>>;
  /** Colours of the tones that are not the coat's (a rabbit's carrot and its leaves). */
  paints?: Record<string, string>;
  actions: Record<string, AtlasAction>;
};
export type Knobs = {
  boldness: number;
  activity: number;
  human: number;
  cat: number;
  grooming: number;
};
export type Cursor = {
  x: number;
  inZone: boolean;
  still: number;
} | null;
export type WorldEvent =
  | { type: 'scroll'; strength: number }
  | { type: 'flick'; x: number };
export type World = {
  width: number;
  cursor: Cursor;
  cats: Cat[];
  events: WorldEvent[];
  /** Floor x of the rabbits' centres: a cat does not settle on a rabbit. */
  rabbits?: number[];
};
export type Gait = 'walk' | 'run';
export type Goal = {
  pose: string;
  x: number | null;
  face: number | null;
  gait?: Gait;
  tol?: number;
  target?: Cat;
  arrived?: boolean;
};
/** What a decision asks for; `x` and `face` default to null when it says nothing. */
type GoalSpec = Omit<Goal, 'x' | 'face'> & {
  x?: number | null;
  face?: number | null;
};
export type Decision = {
  id: string;
  since: number;
  dur: number;
  atPoseSince: number | null;
  done: boolean;
};
export type Needs = {
  energy: number;
  boredom: number;
  lonely: number;
  dirt: number;
};
export type Score = {
  id: string;
  rank: number;
  u: number;
  terms: Record<string, number>;
};
export type Cat = {
  color: string;
  name: string;
  knobs: Knobs;
  x: number;
  dir: 1 | -1;
  brain: boolean;
  rng: () => number;
  action: string;
  frame: number;
  nextFrame: number;
  queue: string[];
  goal: Goal;
  goalChanged: boolean;
  urgent: boolean;
  decision: Decision;
  lastLeft: Record<string, number>;
  needs: Needs;
  fear: number;
  fearX: number;
  lastStartle: number;
  lastStartleStrength: number;
  thinkAt: number;
};
export type CatInit = {
  color: string;
  name: string;
  knobs: Knobs;
  x: number;
  dir?: 1 | -1;
  seed?: number;
  brain?: boolean;
  action?: string;
};
export type Engine = {
  createCat(init: CatInit): Cat;
  advance(cat: Cat, world: World, now: number): void;
  separate(cats: Cat[], world: World): void;
  resized(cat: Cat, world: World): void;
};

type Other = { o: Cat; x: number; d: number };
type Sense = {
  cx: number;
  cur: Cursor;
  cursorD: number;
  others: Other[];
  nearest: Other | undefined;
  rabbits: number[];
  W: number;
  day: CatDayPhase;
};
type DecisionDef = {
  id: string;
  rank: number;
  dur?: [number, number];
  cd: number;
  moves?: boolean;
  track?: 'cursor' | 'cat';
  considerations: (c: Cat, s: Sense) => Record<string, number>;
  goal: (c: Cat, s: Sense) => GoalSpec | null;
};
type Category = 'lie' | 'groom' | 'walk' | 'run' | 'sit' | 'pose';

// Non-finite in, 0 out: one NaN (a stimulus missing a field) would otherwise
// stick in fear or a need forever and silently disable decisions.
const clamp = (v: number) =>
  Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
const near = (d: number, r: number) => clamp(1 - d / r);
const logistic = (x: number, mid: number, k: number) =>
  1 / (1 + Math.exp(-k * (x - mid)));

function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Loops whose frames all sit close to their pose: leaving one mid-cycle does
// not pop, so a new decision need not wait for the cycle to end.
const INTERRUPTIBLE = new Set([
  'sit-idle',
  'lie-idle',
  'stand-idle',
  'walk-loop',
  'run-loop',
]);
const THINK_MS = 500;
const MAX_DECISION_S = 25; // no decision, moving or not, outlives this

const DRAIN: Record<Category, number> = {
  lie: 1 / 30,
  sit: 1 / 500,
  groom: 1 / 500,
  walk: -1 / 110,
  run: -1 / 40,
  pose: -1 / 400,
};
const BORED: Record<Category, number> = {
  lie: 0.3,
  sit: 1,
  groom: 0.3,
  walk: -2,
  run: -8,
  pose: 0.5,
};

function category(n: string): Category {
  if (n.startsWith('lie')) return 'lie';
  if (n === 'sit-lick') return 'groom';
  if (n.startsWith('walk')) return 'walk';
  if (n.startsWith('run')) return 'run';
  if (n === 'sit-idle') return 'sit';
  return 'pose';
}

export function createEngine(atlas: Atlas): Engine {
  const A = atlas.actions;
  const CELL = atlas.cols;
  const node = (n: string) => (n === 'stand-mirror' ? 'stand' : n);
  // Every action name the engine plays comes from the atlas or a route through
  // it; a miss is an atlas mistake, said by name rather than as a TypeError.
  const actionOf = (n: string): AtlasAction => {
    const a = A[n];
    if (!a) throw new Error(`no action ${n} in the atlas`);
    return a;
  };
  const travel = (n: string) => (A[n]?.steps ?? []).reduce((s, v) => s + v, 0);
  // The least a gait can cover: its start and its stop, which already hold
  // several strides. Anything shorter is not a move the sprites can draw.
  const minMove: Record<Gait, number> = {
    walk: travel('walk-intro') + travel('walk-outro'),
    run: travel('run-intro') + travel('run-outro'),
  };
  const centre = (cat: Cat) => cat.x + CELL / 2;
  // Playback rate comes from the atlas: each gait's parts are baked to one
  // ground speed, because the clip's own gallop is slower than its run-up.
  // Frame time alone changes with the rate, so paws stay planted. Activity
  // only nudges the walk.
  const rate = (cat: Cat, name: string) =>
    (A[name]?.rate ?? 1) *
    (name.startsWith('walk') ? 0.85 + 0.3 * cat.knobs.activity : 1);

  function path(fromNode: string, goal: string): string[] {
    const start = node(fromNode);
    if (!A[goal]) throw new Error(`no action ${goal} in the atlas`);
    const edges = Object.entries(A).filter(([, a]) => a.from !== a.to); // loops lead nowhere
    const seen = new Map<string, string[]>([[start, []]]);
    const q = [start];
    while (q.length) {
      const at = q.shift();
      if (at === undefined) break;
      const sofar = seen.get(at) ?? [];
      if (at === A[goal].from) return [...sofar, goal];
      for (const [name, a] of edges) {
        const to = node(a.to);
        if (a.from === at && !seen.has(to) && a.from !== to) {
          seen.set(to, [...sofar, name]);
          q.push(to);
        }
      }
    }
    // No path: an atlas or graph mistake (a node without a way out). Playing
    // the goal from the wrong pose would pop; say so instead.
    throw new Error(`no route from ${start} to ${goal}`);
  }

  function route(cat: Cat, at: string, goal: string): string {
    const [first, ...rest] = path(at, goal);
    if (first === undefined) throw new Error(`empty route to ${goal}`);
    cat.queue = rest;
    return first;
  }

  function createCat({
    color,
    name,
    knobs,
    x,
    dir = 1,
    seed = 1,
    brain = true,
    action,
  }: CatInit): Cat {
    const rng = seeded(seed);
    const start =
      (action && A[action] ? action : undefined) ??
      ['sit-idle', 'lie-idle'].find((n) => A[n]) ??
      Object.keys(A)[0];
    if (start === undefined) throw new Error('the atlas has no action');
    return {
      color,
      name,
      knobs: { ...knobs },
      x,
      dir,
      brain,
      rng,
      action: start,
      frame: 0,
      nextFrame: 0,
      queue: [],
      goal: {
        pose: start === 'lie-idle' ? 'lie-idle' : 'sit-idle',
        x: null,
        face: null,
      },
      goalChanged: false,
      decision: {
        id: 'rest',
        since: 0,
        dur: 5,
        atPoseSince: null,
        done: false,
      },
      lastLeft: {},
      needs: {
        energy: 0.4 + 0.5 * rng(),
        boredom: 0.5 * rng(),
        lonely: 0.5 * rng(),
        dirt: 0.5 * rng(),
      },
      fear: 0,
      fearX: x,
      lastStartle: -1e9,
      lastStartleStrength: 0,
      urgent: false,
      thinkAt: 0,
    };
  }

  // ---- execution: next action at an action boundary

  // A cat without a brain (reduced motion) plays its current loop and, after
  // a one-shot, settles on the idle its end pose offers.
  function nextIdle(cat: Cat): string {
    const queued = cat.queue.shift();
    if (queued !== undefined) return queued;
    const a = actionOf(cat.action);
    if (a.loop) return cat.action;
    const at = node(a.to);
    const idle = Object.entries(A).find(
      ([, b]) => b.loop && b.from === at
    )?.[0];
    if (idle) return idle;
    const out = Object.entries(A)
      .filter(([n, b]) => b.from === at && n !== cat.action)
      .map(([n]) => n);
    return out[Math.floor(cat.rng() * out.length)] ?? cat.action;
  }

  function nextBrain(cat: Cat): string {
    const queued = cat.queue.shift();
    if (queued !== undefined) return queued;
    const g = cat.goal;
    const at = node(actionOf(cat.action).to);
    const m = /^(walk|run)-(intro|loop)$/.exec(cat.action);
    const gait: Gait = g.gait ?? 'walk';
    if (g.x != null && !g.arrived) {
      const dx = g.x - centre(cat);
      const need = Math.sign(dx) || cat.dir;
      if (m) {
        const playing = m[1];
        const stop =
          need !== cat.dir ||
          playing !== g.gait ||
          Math.abs(dx) <=
            travel(`${playing}-outro`) + travel(`${playing}-loop`) / 2;
        return stop ? `${playing}-outro` : `${playing}-loop`;
      }
      if (Math.abs(dx) < Math.max(g.tol ?? 0, minMove[gait] * 0.5))
        g.arrived = true;
      else return route(cat, at, need !== cat.dir ? 'turn' : `${gait}-intro`);
    }
    if (m) return `${m[1]}-outro`; // goal changed mid-stride: stop first
    // The end pose of a move is decided on arrival, from the state the cat is
    // in then (on its feet, energy left), not from the state it set off in.
    if (g.pose === 'auto') g.pose = restPose(cat);
    if (
      g.face != null &&
      Math.abs(g.face - centre(cat)) > 8 &&
      Math.sign(g.face - centre(cat)) !== cat.dir
    ) {
      return route(cat, at, 'turn');
    }
    if (cat.action === g.pose) return g.pose;
    return route(cat, at, g.pose);
  }

  function stepFrame(cat: Cat, world: World) {
    const a = actionOf(cat.action);
    cat.x += (a.steps?.[cat.frame] ?? 0) * cat.dir;
    cat.frame++;
    // A startle (higher rank) may cut any action; a lesser change of mind
    // waits for a loop boundary so a pose change never pops.
    const cut =
      cat.goalChanged && (INTERRUPTIBLE.has(cat.action) || cat.urgent);
    if (cat.frame >= a.frames || cut) {
      if (cat.action === 'turn' && cat.frame >= a.frames)
        cat.dir = cat.dir === 1 ? -1 : 1;
      // A route planned for the previous goal is void at any boundary once
      // the goal changed, interruptible or not: nextBrain re-plans from here.
      if (cat.goalChanged) cat.queue = [];
      cat.goalChanged = false;
      cat.urgent = false;
      const n = cat.brain ? nextBrain(cat) : nextIdle(cat);
      if (!A[n]) throw new Error(`${cat.name}: no action ${n}`);
      // A cut that resolves to the loop already playing keeps its phase.
      const keep = cut && n === cat.action && cat.frame < a.frames;
      cat.action = n;
      if (!keep) cat.frame = 0;
    }
    cat.x = Math.max(0, Math.min(world.width - CELL, cat.x));
  }

  function advance(cat: Cat, world: World, now: number) {
    // After a hidden tab, resume from now rather than replaying the gap: a
    // second of frames in one paint would teleport the cat.
    if (!cat.nextFrame || now - cat.nextFrame > 1000) cat.nextFrame = now;
    while (now >= cat.nextFrame) {
      // The frame just shown lasts its own clip's period, including the one
      // on which the action changes: measured before stepping. A one-frame
      // loop (stand-idle) has no cadence of its own: leaving it, the first
      // frame of the next clip is paced by that clip, not held a whole second.
      const was = cat.action;
      stepFrame(cat, world);
      const paced =
        actionOf(was).frames === 1 && cat.action !== was ? cat.action : was;
      cat.nextFrame += 1000 / (actionOf(paced).fps * rate(cat, paced));
    }
    if (!cat.brain) return;
    // Stimuli arrive on the page's frame clock and are cheap to react to at
    // once; decisions are re-scored only every THINK_MS. A click is not a
    // stimulus: the back office is clicked all day long.
    for (const e of world.events) {
      if (e.type === 'scroll')
        startle(
          cat,
          centre(cat) + (cat.rng() < 0.5 ? -1 : 1) * 200,
          0.6 * e.strength,
          now
        );
      if (e.type === 'flick' && Math.abs(e.x - centre(cat)) < 90)
        startle(cat, e.x, 0.5, now);
    }
    if (now >= cat.thinkAt) {
      think(
        cat,
        world,
        now,
        cat.thinkAt ? (now - cat.thinkAt + THINK_MS) / 1000 : 0
      );
      cat.thinkAt = now + THINK_MS;
    }
  }

  // ---- perception and needs

  function sense(cat: Cat, world: World, now: number): Sense {
    const cx = centre(cat);
    const cur = world.cursor;
    const cursorD = cur?.inZone ? Math.abs(cur.x - cx) : Infinity;
    const others = world.cats
      .filter((o) => o !== cat)
      .map((o) => ({ o, x: centre(o), d: Math.abs(centre(o) - cx) }))
      .sort((p, q) => p.d - q.d);
    return {
      cx,
      cur,
      cursorD,
      others,
      nearest: others[0],
      rabbits: world.rabbits ?? [],
      W: world.width,
      day: catDayPhase(now),
    };
  }

  function startle(cat: Cat, x: number, strength: number, now: number) {
    // Throttled, except that a stronger stimulus always wins: a flick right
    // after a small scroll must not be lost to the scroll's lockout.
    if (now - cat.lastStartle < 800 && strength <= cat.lastStartleStrength)
      return;
    cat.lastStartle = now;
    cat.lastStartleStrength = strength;
    cat.fear = clamp(
      cat.fear + strength * (0.25 + 0.75 * (1 - cat.knobs.boldness))
    );
    cat.fearX = x;
  }

  function updateNeeds(cat: Cat, s: Sense, dt: number) {
    const k = cat.knobs;
    const n = cat.needs;
    const c = category(cat.action);
    const { day } = s;
    // A nap restores faster at night.
    const drain =
      c === 'lie' ? (1 / 30) * (0.5 + 0.5 * day.sleepiness) : DRAIN[c];
    n.energy = clamp(n.energy + drain * dt);
    const bored = BORED[c];
    n.boredom = clamp(
      n.boredom +
        ((bored > 0 ? bored * (0.4 + 1.2 * k.activity) * day.activity : bored) *
          dt) /
          30
    );
    const company =
      (s.nearest && s.nearest.d < 110 ? 1 : 0) * (0.3 + 0.7 * k.cat) +
      (s.cursorD < 70 ? k.human : 0);
    n.lonely = clamp(n.lonely + (company ? -company / 25 : 1 / 120) * dt);
    n.dirt = clamp(n.dirt + (c === 'groom' ? -1 / 12 : 1 / 200) * dt);
    cat.fear *= 0.5 ** (dt / (1.5 + 6 * (1 - k.boldness)));
  }

  // ---- decisions

  // Returns a floor x, or null only when `prefer` vetoes every sample
  // (-Infinity). Otherwise the best sample at least a start+stop away, else
  // the best of all: a short hop beats a freeze.
  function pickX(
    cat: Cat,
    s: Sense,
    gait: Gait,
    prefer: (x: number) => number
  ): number | null {
    const lo = CELL;
    const hi = s.W - CELL;
    const min = minMove[gait];
    // Two cats in the same place read as one broken cat: a spot scores higher
    // the more room it leaves to the nearest other cat or rabbit, whatever the
    // decision.
    const bodies = [...s.others.map((o) => o.x), ...s.rabbits];
    const room = (x: number) =>
      bodies.length
        ? Math.min(
            1,
            Math.min(...bodies.map((o) => Math.abs(o - x))) / (CELL * 1.5)
          )
        : 1;
    let best: number | null = null;
    let bestScore = -Infinity;
    let far: number | null = null;
    let farScore = -Infinity;
    for (let i = 0; i < 16; i++) {
      const x = lo + cat.rng() * (hi - lo);
      // Stopping on top of another cat costs a lot but is not forbidden: on a
      // narrow strip there may be nowhere else, and a move still beats a freeze.
      const p = prefer(x);
      if (p === -Infinity) continue; // vetoed
      const sc = p + 1.2 * room(x) + 0.3 * cat.rng();
      if (sc > farScore) {
        far = x;
        farScore = sc;
      }
      if (Math.abs(x - s.cx) < min) continue;
      if (sc > bestScore) {
        best = x;
        bestScore = sc;
      }
    }
    return best ?? far;
  }

  // A spot away from `from`, never past it: a cornered cat gets null and holds
  // its ground facing the threat rather than running through it.
  const awayFrom = (cat: Cat, s: Sense, from: number, gait: Gait) =>
    pickX(cat, s, gait, (x) =>
      Math.sign(x - s.cx) === Math.sign(from - s.cx)
        ? -Infinity
        : Math.abs(x - from) / s.W
    );

  // Where a cat settles after doing something. A cat that is already up and not
  // tired stays up: sitting down only to stand up again a moment later is the
  // one thing that makes a strip of cats look mechanical.
  // `settle` asks for a long rest: that sits down, because the sit breathes
  // while the stand is a single still frame. A short pause keeps the cat on its
  // feet, so a strip of walking cats is not constant sit-down/stand-up churn.
  function restPose(cat: Cat, settle = false): string {
    if (!A['stand-idle'] || settle) return 'sit-idle';
    return node(actionOf(cat.action).to) === 'stand' && cat.needs.energy > 0.35
      ? 'stand-idle'
      : 'sit-idle';
  }

  // A pointer past the edge of the strip is still something to walk toward:
  // the cat goes as far as the floor allows and faces it from there.
  const onStrip = (s: Sense, x: number) =>
    Math.max(CELL / 2, Math.min(s.W - CELL / 2, x));

  function sideOf(s: Sense, x: number, gap: number, target?: Cat): GoalSpec {
    const others = s.others.filter((o) => o.o !== target);
    const free = (p: number) =>
      others.length
        ? Math.min(...others.map((o) => Math.abs(o.x - p)))
        : Infinity;
    const mine = Math.sign(s.cx - x) || 1;
    // Sit on the near side unless another cat is already there.
    const side =
      free(x + mine * gap) >= CELL * 0.9 || free(x - mine * gap) < CELL * 0.9
        ? mine
        : -mine;
    return {
      x: onStrip(s, x + side * gap),
      face: x,
      gait: 'walk',
      pose: 'auto',
      tol: gap,
      ...(target ? { target } : {}),
    };
  }

  // Each decision: rank (dual utility band), considerations (name -> [0,1];
  // their product is the score), goal, and how long it holds.
  const DECISIONS: DecisionDef[] = [
    {
      id: 'rest',
      rank: 1,
      dur: [6, 14],
      cd: 0,
      considerations: (c) => ({
        base: 0.16,
        tired: 0.6 + 0.4 * (1 - c.needs.energy),
        calm: 1 - c.fear,
      }),
      goal: (c) => ({ pose: restPose(c, true) }),
    },
    {
      id: 'nap',
      rank: 1,
      dur: [25, 70],
      cd: 30,
      considerations: (c, s) => ({
        // Night alone is a reason to nap: sitting restores energy, so a cat
        // whose day keeps it still is never tired enough on its own.
        tired: Math.max((1 - c.needs.energy) ** 1.5, 0.5 * s.day.sleepiness),
        calm: 1 - 0.8 * c.fear,
        safe: 1 - (1 - c.knobs.boldness) * near(s.cursorD, 160),
        night: 0.4 + 0.6 * s.day.sleepiness,
      }),
      goal: () => ({ pose: 'lie-idle' }),
    },
    {
      id: 'groom',
      rank: 1,
      dur: [5, 11],
      cd: 20,
      // A vain cat grooms on habit alone; the others wait to feel dirty.
      considerations: (c) => ({
        dirty: Math.max(c.needs.dirt ** 1.2, c.knobs.grooming ** 3),
        habit: 0.2 + 0.8 * c.knobs.grooming,
        calm: 1 - c.fear,
      }),
      goal: () => ({ pose: 'sit-lick' }),
    },
    {
      id: 'wander',
      rank: 1,
      cd: 6,
      moves: true,
      considerations: (c, s) => ({
        bored: c.needs.boredom,
        energy: c.needs.energy ** 0.5,
        active: 0.3 + 0.7 * c.knobs.activity,
        awake: 0.25 + 0.75 * s.day.activity,
      }),
      goal: (c, s) => {
        const x = pickX(
          c,
          s,
          'walk',
          (x) =>
            Math.abs(x - s.cx) / s.W -
            (1 - c.knobs.boldness) *
              near(Math.abs(x - (s.cur?.inZone ? s.cur.x : -1e9)), 300)
        );
        return x == null ? null : { x, gait: 'walk', pose: 'auto' };
      },
    },
    {
      id: 'zoomies',
      rank: 1,
      cd: 30,
      moves: true,
      considerations: (c, s) => ({
        bored: c.needs.boredom ** 2,
        energy: c.needs.energy ** 1.5,
        active: c.knobs.activity ** 2,
        boost: 1.5,
        awake: 0.25 + 0.75 * s.day.activity,
      }),
      goal: (c, s) => {
        const x = pickX(c, s, 'run', (x) => Math.abs(x - s.cx) / s.W);
        return x == null ? null : { x, gait: 'run', pose: 'auto' };
      },
    },
    {
      id: 'seek-cursor',
      rank: 1,
      dur: [8, 30],
      cd: 8,
      moves: true,
      track: 'cursor',
      considerations: (c, s) => ({
        present: s.cur?.inZone ? 1 : 0,
        still: s.cur?.inZone ? logistic(s.cur.still, 1.5, 3) : 0,
        lonely: 0.3 + 0.7 * c.needs.lonely,
        likes: c.knobs.human,
        bold: 0.4 + 0.6 * c.knobs.boldness,
      }),
      goal: (_c, s) => (s.cur ? sideOf(s, s.cur.x, 40) : null),
    },
    {
      id: 'avoid-cursor',
      rank: 1,
      cd: 4,
      moves: true,
      considerations: (c, s) => ({
        close: near(s.cursorD, 220),
        shy: 1 - c.knobs.boldness,
        aloof: 1 - 0.6 * c.knobs.human,
        boost: 1.3,
      }),
      goal: (c, s) => {
        if (!s.cur) return null;
        const x = awayFrom(c, s, s.cur.x, 'walk');
        return x == null
          ? null
          : { x, gait: 'walk', pose: 'auto', face: s.cur.x };
      },
    },
    {
      id: 'seek-cat',
      rank: 1,
      dur: [10, 25],
      cd: 10,
      moves: true,
      track: 'cat',
      // A cat that likes cats goes to them for company, lonely or not.
      considerations: (c, s) => ({
        other: s.nearest ? 1 : 0,
        lonely: Math.max(c.needs.lonely, c.knobs.cat ** 2),
        likes: c.knobs.cat,
        apart: s.nearest ? clamp((s.nearest.d - 70) / 200) : 0,
      }),
      goal: (_c, s) =>
        s.nearest ? sideOf(s, s.nearest.x, 45, s.nearest.o) : null,
    },
    {
      id: 'avoid-cat',
      rank: 1,
      cd: 6,
      moves: true,
      // The less a cat likes cats, the farther it keeps them.
      considerations: (c, s) => ({
        crowded: s.nearest
          ? near(s.nearest.d, CELL * (1.6 + 2 * (1 - c.knobs.cat)))
          : 0,
        aloof: 1 - c.knobs.cat,
      }),
      goal: (c, s) => {
        if (!s.nearest) return null;
        const x = awayFrom(c, s, s.nearest.x, 'walk');
        return x == null ? null : { x, gait: 'walk', pose: 'auto' };
      },
    },
    {
      id: 'look-back',
      rank: 1,
      dur: [2, 4],
      cd: 12,
      considerations: (c) => ({
        base: 0.12,
        curious: 0.3 + 0.7 * c.knobs.activity,
        calm: 1 - c.fear,
      }),
      goal: (c, s) => ({ pose: restPose(c), face: s.cx - c.dir * 100 }),
    },
    {
      id: 'flee',
      rank: 3,
      cd: 0,
      moves: true,
      considerations: (c) => ({ scared: c.fear > 0.35 ? c.fear : 0 }),
      goal: (c, s) => {
        const x =
          awayFrom(c, s, c.fearX, 'run') ?? awayFrom(c, s, c.fearX, 'walk');
        if (x == null) return { pose: 'auto', face: c.fearX };
        return {
          x,
          gait: Math.abs(x - s.cx) >= minMove.run ? 'run' : 'walk',
          pose: 'auto',
          face: c.fearX,
        };
      },
    },
  ];
  const BY_ID: Record<string, DecisionDef> = Object.fromEntries(
    DECISIONS.map((d) => [d.id, d])
  );

  function score(cat: Cat, s: Sense, d: DecisionDef, now: number): Score {
    const terms = d.considerations(cat, s);
    let u = 1;
    for (const v of Object.values(terms)) u *= v;
    const cur = cat.decision;
    if (d.id === cur.id && !cur.done) {
      const t = (now - cur.since) / 1000;
      // Commitment bonus with a runtime curve: a decision keeps a small edge
      // while it runs, then loses it as it overstays. A move has no duration
      // (it ends on arrival), so it keeps the flat bonus.
      u *= cur.dur > 0 ? 1.25 * (1 - clamp(t / (cur.dur * 1.5)) ** 6) : 1.25;
    } else if (d.cd) {
      // A finished decision competes as if it had just been left: its own
      // cooldown applies, so zoomies cannot chain into zoomies.
      const left = d.id === cur.id ? now : cat.lastLeft[d.id];
      if (left != null) u *= clamp((now - left) / 1000 / d.cd) ** 5; // cooldown curve
    }
    return { id: d.id, rank: d.rank, u, terms };
  }

  function pick(options: Score[], rng: () => number): Score {
    const valid = options.filter((o) => o.u > 0.02);
    const rest = options.find((o) => o.id === 'rest') ?? options[0];
    if (!rest) throw new Error('no decision to pick from');
    if (!valid.length) return rest;
    const top = Math.max(...valid.map((o) => o.rank));
    const band = valid.filter((o) => o.rank === top);
    const best = Math.max(...band.map((o) => o.u));
    const plausible = band.filter((o) => o.u >= 0.5 * best);
    let r = rng() * plausible.reduce((t, o) => t + o.u, 0);
    for (const o of plausible) {
      r -= o.u;
      if (r <= 0) return o;
    }
    return plausible[plausible.length - 1] ?? rest;
  }

  function settled(cat: Cat): boolean {
    const g = cat.goal;
    return (
      (g.x == null || g.arrived === true) &&
      cat.action === g.pose &&
      !cat.queue.length
    );
  }

  function think(cat: Cat, world: World, now: number, dt: number): void {
    const s = sense(cat, world, now);
    if (dt) updateNeeds(cat, s, Math.min(dt, 2));
    const options = DECISIONS.map((d) => score(cat, s, d, now)).sort(
      (p, q) => q.rank - p.rank || q.u - p.u
    );
    const cur = cat.decision;
    const curOpt = options.find((o) => o.id === cur.id) ?? options[0];
    if (!curOpt) throw new Error('no decision to score');
    const t = (now - cur.since) / 1000;
    if (settled(cat) && cur.atPoseSince == null) cur.atPoseSince = now;
    const def = BY_ID[cur.id];
    if (!def) throw new Error(`no decision ${cur.id}`);
    // A decision is over when it has done its job (arrived and paused, or run
    // its duration) or when it has plainly overrun. It is NOT abandoned just
    // because its score fell: a walking cat's boredom drains as it walks, and
    // stopping on that would cut every stroll after two steps.
    const overrun =
      t > (def.dur ? Math.max(MAX_DECISION_S, cur.dur * 1.5) : MAX_DECISION_S);
    const done =
      def.moves && !def.dur
        ? (cur.atPoseSince != null && now - cur.atPoseSince > 1500) || overrun
        : t >= cur.dur || overrun;
    if (done && !cur.done) {
      // Re-score with the current decision on its cooldown, not on its bonus.
      cur.done = true;
      think(cat, world, now, 0);
      return;
    }
    const top = options.find((o) => o.u > 0.02);
    // A cat that changes its mind twice a second reads as broken, not lively.
    // A higher rank (a startle) cuts in at once; anything else needs the
    // decision to have been running a moment and to be clearly better.
    const preempt = top !== undefined && top.rank > curOpt.rank && t > 0.5;
    // A move in progress is finished, not reconsidered: a cat that sets off,
    // changes its mind halfway and sits down where it stands is how clumps
    // form. Only a higher rank (a startle) can cut a move short.
    const enRoute = def.moves && cat.goal.x != null && !cat.goal.arrived;
    const better =
      !enRoute &&
      t > 4 &&
      options.some(
        (o) => o.rank === curOpt.rank && o.id !== cur.id && o.u > 3 * curOpt.u
      );
    if (!(done || preempt || better)) {
      if (cur.id === 'flee' && cat.lastStartle > cur.since) {
        // Startled again mid-flight: re-aim away from the new threat.
        cur.since = now;
        const away = BY_ID.flee?.goal(cat, s);
        if (away) cat.goal = { face: null, x: null, ...away };
        cat.goalChanged = true;
        cat.urgent = true;
        return;
      }
      retarget(cat, s, def);
      return;
    }
    const choice = preempt && top ? top : pick(options, cat.rng);
    if (choice.id === cur.id && !done) return;
    const d = BY_ID[choice.id];
    if (!d) throw new Error(`no decision ${choice.id}`);
    const goal = d.goal(cat, s);
    if (!goal) {
      // No valid goal for the pick (a move with nowhere to go): fall back to
      // resting rather than keeping a decision it cannot carry out.
      cat.lastLeft[cur.id] = now;
      cat.decision = {
        id: 'rest',
        since: now,
        dur: 3 + cat.rng() * 4,
        atPoseSince: null,
        done: false,
      };
      cat.goal = { x: null, face: null, pose: restPose(cat, true) };
      cat.goalChanged = true;
      return;
    }
    cat.lastLeft[cur.id] = now;
    const [lo, hi] = d.dur ?? [0, 0];
    cat.decision = {
      id: d.id,
      since: now,
      dur: lo + cat.rng() * (hi - lo),
      atPoseSince: null,
      done: false,
    };
    cat.goal = { face: null, x: null, ...goal };
    cat.goalChanged = true;
    cat.urgent = d.rank > def.rank; // a startle cuts the current action at once
  }

  // Tracking decisions follow a target that moves: re-aim when it drifts
  // farther than the goal's tolerance.
  function retarget(cat: Cat, s: Sense, def: DecisionDef) {
    const g = cat.goal;
    if (!def.track) return;
    let x: number | null = null;
    if (def.track === 'cursor') x = s.cur?.inZone ? s.cur.x : null;
    else if (g.target) x = centre(g.target);
    if (x == null) return;
    g.face = x;
    const tol = g.tol ?? 0;
    // Same side choice as the original aim, so a drift never pulls the cat
    // back to the side sideOf rejected because another cat sits there.
    const want = sideOf(s, x, tol, g.target).x ?? x;
    if (Math.abs(want - (g.x ?? s.cx)) > 2 * tol) {
      g.x = want;
      g.arrived = false;
      cat.goalChanged = true;
    }
  }

  // ---- commands from the page

  // The strip changed size: keep the cat and its goal on the floor.
  function resized(cat: Cat, world: World) {
    cat.x = Math.max(0, Math.min(world.width - CELL, cat.x));
    if (cat.goal.x != null)
      cat.goal.x = Math.max(
        CELL / 2,
        Math.min(world.width - CELL / 2, cat.goal.x)
      );
  }

  // Safety net under the decisions: nothing may occupy the same floor. A small
  // nudge keeps bodies apart even when two cats want the same spot.
  function separate(cats: Cat[], world: World) {
    const gap = CELL * 0.42; // passing close is cat-like; standing inside another cat is not
    const lo = 0;
    const hi = world.width - CELL;
    for (let i = 0; i < cats.length; i++)
      for (let j = i + 1; j < cats.length; j++) {
        const a = cats[i];
        const b = cats[j];
        if (!a || !b) continue;
        const d = centre(b) - centre(a);
        if (Math.abs(d) >= gap) continue;
        // Only cats that have settled are eased apart: a walking cat is
        // passing (a 1-D strip has no "around"), and a cat mid-transition or
        // still routing must not be slid under its own animation.
        if (!settled(a) || !settled(b)) continue;
        const push = (gap - Math.abs(d)) * 0.3 * (d >= 0 ? 1 : -1);
        a.x = Math.max(lo, Math.min(hi, a.x - push));
        b.x = Math.max(lo, Math.min(hi, b.x + push));
      }
  }

  return { createCat, advance, separate, resized };
}
