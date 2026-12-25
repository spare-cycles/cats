// A rabbit for the strip. It sits up holding a carrot; now and then the carrot
// slips from its paws, tumbles to the floor and slides away; the rabbit hops
// after it, picks it up, eats it, digs up a new one and sits up again.
//
// Unlike a cat it has no needs or moods: a fixed loop whose timing varies.
// The atlas draws the carrot in the rabbit's frames while it is in the paws.
// Between the drop's `release` image and the pick-up's `grab` image the page
// draws it from the carrot rows, along a path planned at the release so that
// it comes to rest exactly where the rabbit's hops will end: the pick-up's
// first frame finds it in the very cell the generator composited it into.
import type { Atlas, AtlasAction, World } from './cat-brain.js';

/** Where the page draws the carrot when the rabbit's frames do not hold it. */
export type CarrotView = {
  shown: boolean;
  action: string;
  frame: number;
  /** Left of the cell, sprite px, like a rabbit's `x`. */
  x: number;
  /** Sprite px above where the row draws the carrot in its cell. */
  lift: number;
  dir: 1 | -1;
};

type Segment = {
  /** Rabbit clock at which the segment starts, ms. */
  at: number;
  /** Seconds. */
  dur: number;
  /** Carrot centre on the floor axis, sprite px. */
  cx: number;
  /** Horizontal speed, sprite px/s, toward `dir`. */
  vx: number;
  /** Carrot centre above the floor line, sprite px; vertical speed up, px/s. */
  h: number;
  vy: number;
  /** Tumble image at the start (a real number) and images turned per second. */
  turn: number;
  spin: number;
};

type Flight = {
  dir: 1 | -1;
  air: Segment[];
  slide: { at: number; dur: number; cx: number; v: number; a: number };
  /** Rabbit clock at which the carrot lies still, ms. */
  restAt: number;
  /** Rabbit clock at which the rabbit starts hopping after it, ms. */
  chaseAt: number;
  /** The carrot's centre at rest, and the left of its cell then, sprite px. */
  restCx: number;
  restX: number;
};

export type Rabbit = {
  name: string;
  color: string;
  x: number;
  dir: 1 | -1;
  /** Without one (reduced motion) the rabbit sits still with its carrot. */
  brain: boolean;
  rng: () => number;
  action: string;
  frame: number;
  queue: string[];
  /** Rabbit time, ms: advances with the page but not across a hidden tab. */
  clock: number;
  lastNow: number;
  nextFrame: number;
  /** While sitting up: when it stops holding, and what it does then. */
  until: number;
  afterHold: 'drop' | 'eat';
  /** Loops of the hop planned for the chase under way. */
  hops: number;
  flight: Flight | null;
  carrot: CarrotView;
};

export type RabbitInit = {
  name: string;
  color: string;
  x: number;
  dir?: 1 | -1;
  seed?: number;
  brain?: boolean;
};

export type RabbitEngine = {
  createRabbit(init: RabbitInit): Rabbit;
  advance(rabbit: Rabbit, world: World, now: number): void;
  resized(rabbit: Rabbit, world: World): void;
};

/** Sprite px/s²: a cartoon gravity, slow enough to see the carrot fall. */
const GRAVITY = 360;
/** Upward speed the carrot leaves the paws with, px/s. */
const TOSS = 25;
/** Share of the vertical speed a landing gives back. */
const BOUNCE = 0.45;
/** Share of the horizontal speed a landing keeps. */
const SKID = 0.6;
/** A bounce lower than this, sprite px, is not drawn. */
const MIN_BOUNCE = 0.75;
/** Deceleration of the carrot sliding on the floor, px/s². */
const FRICTION = 120;
/** Fastest a slipping carrot leaves the paws, px/s: a drop, not a throw. */
const MAX_SPEED = 140;
/** Tumble images per second while falling. */
const SPIN = 14;
const MAX_LOOPS = 3;
/**
 * Ms the rabbit watches the carrot land before it hops after it, and at least
 * how long the carrot lies still before the rabbit reaches it.
 */
const LOOK_MS = 250;
const MAX_STEP_MS = 100;
const HOLD_S: [number, number] = [7, 16];
const FIRST_HOLD_S: [number, number] = [3, 8];
const SAVOUR_S: [number, number] = [1.5, 3.5];
/** Chance that a rabbit with room both ways turns around after eating. */
const WANDER = 0.25;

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

/** The nearest whole `k` to `want` with `(start - k) % 8 === 0`, `k >= 0`. */
function turnsToFlat(start: number, want: number, frames: number): number {
  const first = ((start % frames) + frames) % frames;
  const m = Math.max(0, Math.round((want - first) / frames));
  return first + m * frames;
}

export function createRabbitEngine(atlas: Atlas): RabbitEngine {
  const A = atlas.actions;
  const CELL = atlas.cols;
  const ROWS = atlas.rows;
  const actionOf = (n: string): AtlasAction => {
    const a = A[n];
    if (!a) throw new Error(`no action ${n} in the rabbit atlas`);
    return a;
  };
  const drop = actionOf('drop');
  const pickUp = actionOf('pick-up');
  const tumble = actionOf('carrot-tumble');
  const rest = actionOf('carrot-rest');
  for (const n of ['hold-idle', 'crouch-idle', 'eat', 'find', 'turn'])
    actionOf(n);
  const need = <T>(v: T | undefined, what: string): T => {
    if (v === undefined) throw new Error(`the rabbit atlas has no ${what}`);
    return v;
  };
  const release = need(drop.release, 'drop release');
  const grab = need(pickUp.grab, 'pick-up grab');
  const tumblePivot = need(tumble.pivot, 'carrot-tumble pivot');
  const restPivot = need(rest.pivot, 'carrot-rest pivot');
  const tumbleLow = tumble.low ?? [];
  const restLow = rest.low?.[0] ?? ROWS - restPivot[1];
  const lowOf = (f: number) => tumbleLow[f] ?? restLow;
  const travel = (n: string) => (A[n]?.steps ?? []).reduce((s, v) => s + v, 0);
  const lasts = (n: string) => {
    const a = actionOf(n);
    return (a.frames * 1000) / (a.fps * (a.rate ?? 1));
  };
  const hopMs = (n: number) =>
    lasts('hop-intro') + n * lasts('hop-loop') + lasts('hop-outro');
  const reach = (n: number) =>
    travel('hop-intro') + n * travel('hop-loop') + travel('hop-outro');
  // Where `n` loops of the hop end, summed step by step in the order the
  // rabbit moves: the same floats, so the carrot waits on the very pixel the
  // rabbit stops on (a total summed otherwise can round to the next one).
  const landing = (x: number, dir: number, n: number) => {
    let at = x;
    const parts = [
      'hop-intro',
      ...Array<string>(n).fill('hop-loop'),
      'hop-outro',
    ];
    for (const part of parts)
      for (const s of A[part]?.steps ?? []) at += s * dir;
    return at;
  };
  // A carrot row's centre on the floor axis, for a cell at `x` facing `dir`.
  const across = (x: number, dir: number, p: [number, number]) =>
    x + (dir === 1 ? p[0] : CELL - p[0]);
  const between = (r: Rabbit, [lo, hi]: [number, number]) =>
    (lo + r.rng() * (hi - lo)) * 1000;

  function createRabbit({
    name,
    color,
    x,
    dir = 1,
    seed = 1,
    brain = true,
  }: RabbitInit): Rabbit {
    const rng = seeded(seed);
    return {
      name,
      color,
      x,
      dir,
      brain,
      rng,
      action: 'hold-idle',
      frame: 0,
      queue: [],
      clock: 0,
      lastNow: Number.NaN,
      nextFrame: 0,
      until:
        (FIRST_HOLD_S[0] + rng() * (FIRST_HOLD_S[1] - FIRST_HOLD_S[0])) * 1000,
      afterHold: 'drop',
      hops: 0,
      flight: null,
      carrot: {
        shown: false,
        action: 'carrot-rest',
        frame: 0,
        x,
        lift: 0,
        dir,
      },
    };
  }

  // Hop loops that end on the floor going `dir`, best first, and how good
  // the best are: 2 when the carrot and the hops pass no cat, 1 when they at
  // least end away from the cats, so the rabbit neither hops through one nor
  // sits inside one; 0 with no room at all.
  function chases(
    r: Rabbit,
    world: World,
    dir: number
  ): { loops: number[]; clear: number } {
    const end = (n: number) => r.x + dir * reach(n);
    const fits = [];
    for (let n = 0; n <= MAX_LOOPS; n++)
      if (end(n) >= 0 && end(n) <= world.width - CELL) fits.push(n);
    const room = CELL * 0.6;
    const passes = (n: number) => {
      const lo = Math.min(r.x, end(n)) - room;
      const hi = Math.max(r.x, end(n)) + room;
      return world.cats.some((c) => c.x > lo && c.x < hi);
    };
    const clear = fits.filter((n) => !passes(n));
    if (clear.length) return { loops: clear, clear: 2 };
    const apart = fits.filter((n) =>
      world.cats.every((c) => Math.abs(c.x - end(n)) >= room)
    );
    return { loops: apart.length ? apart : fits, clear: fits.length ? 1 : 0 };
  }

  // The carrot's whole path from the release, planned at once: a fall that
  // lands it flat, small flat bounces, then a slide that stops it where the
  // rabbit's planned hops end, in the cell the pick-up expects it in.
  function launch(r: Rabbit) {
    const { dir } = r;
    const restX = landing(r.x, dir, r.hops);
    const restCx = across(restX, dir, restPivot);
    const cx = across(r.x, dir, release.pivot);
    const h = ROWS - release.pivot[1];
    const fall =
      (TOSS + Math.sqrt(TOSS ** 2 + 2 * GRAVITY * Math.max(0, h - restLow))) /
      GRAVITY;
    const ups = [];
    for (
      let v = BOUNCE * (GRAVITY * fall - TOSS);
      v ** 2 / (2 * GRAVITY) >= MIN_BOUNCE;
      v *= BOUNCE
    )
      ups.push(v);
    // Ground covered in the air per unit of speed, and by the slide per unit
    // of speed squared: the speed that puts the carrot at rest on its spot.
    let keep = 1;
    let air = fall;
    for (const v of ups) {
      keep *= SKID;
      air += (keep * 2 * v) / GRAVITY;
    }
    const slideK = keep ** 2 / (2 * FRICTION);
    const dist = Math.max(0, dir * (restCx - cx));
    const speed = Math.min(
      MAX_SPEED,
      (-air + Math.sqrt(air ** 2 + 4 * slideK * dist)) / (2 * slideK)
    );
    // The tumble turns backward through its images (they turn anticlockwise)
    // so the carrot rolls forward, and lands on image 0: the rest row's
    // carrot, raised by the generator pixel for pixel.
    const frames = tumble.frames;
    const turns = turnsToFlat(release.turn, SPIN * fall, frames);
    const at = r.clock;
    const segs: Segment[] = [
      {
        at,
        dur: fall,
        cx,
        vx: speed,
        h,
        vy: TOSS,
        turn: release.turn,
        spin: turns / fall,
      },
    ];
    let t = at + fall * 1000;
    let x = cx + dir * speed * fall;
    let vx = speed;
    for (const v of ups) {
      vx *= SKID;
      const dur = (2 * v) / GRAVITY;
      segs.push({ at: t, dur, cx: x, vx, h: restLow, vy: v, turn: 0, spin: 0 });
      t += dur * 1000;
      x += dir * vx * dur;
    }
    const left = Math.max(0, dir * (restCx - x));
    const slideDur = vx > 0 && left > 0 ? (2 * left) / vx : 0;
    const restAt = t + slideDur * 1000;
    // It sets off once the carrot has landed and it has seen where, and
    // arrives once the carrot lies still: it chases a carrot still sliding.
    const chaseAt = Math.max(
      at + fall * 1000 + LOOK_MS,
      restAt + LOOK_MS - hopMs(r.hops)
    );
    r.flight = {
      dir,
      air: segs,
      slide: {
        at: t,
        dur: slideDur,
        cx: x,
        v: vx,
        a: slideDur > 0 ? vx / slideDur : 0,
      },
      restAt,
      chaseAt,
      restCx,
      restX,
    };
    r.carrot.shown = true;
    r.carrot.dir = dir;
    place(r);
  }

  // The carrot as the page draws it now, from the planned path.
  function place(r: Rabbit) {
    const f = r.flight;
    if (!f || !r.carrot.shown) return;
    const { dir } = f;
    const c = r.carrot;
    const seg = [...f.air].reverse().find((s) => r.clock >= s.at);
    const end = seg ? seg.at + seg.dur * 1000 : 0;
    if (seg && r.clock < end) {
      const tau = (r.clock - seg.at) / 1000;
      const frames = tumble.frames;
      const frame =
        ((Math.round(seg.turn - seg.spin * tau) % frames) + frames) % frames;
      const h = seg.h + seg.vy * tau - (GRAVITY * tau ** 2) / 2;
      // Never below the floor: an image turned on end needs more room
      // under its centre than the flat one the path lands on.
      const above = Math.max(h, lowOf(frame));
      c.action = 'carrot-tumble';
      c.frame = frame;
      c.x = seg.cx + dir * seg.vx * tau - across(0, dir, tumblePivot);
      c.lift = above - (ROWS - tumblePivot[1]);
      return;
    }
    const { slide } = f;
    const tau = Math.min(slide.dur, Math.max(0, (r.clock - slide.at) / 1000));
    const cx = slide.cx + dir * (slide.v * tau - (slide.a * tau ** 2) / 2);
    c.action = 'carrot-rest';
    c.frame = 0;
    c.x = r.clock >= f.restAt ? f.restX : cx - across(0, dir, restPivot);
    c.lift = 0;
  }

  // Whether a loop's wait is over: the hold has lasted, or it is time to set
  // off after the carrot.
  function ready(r: Rabbit): boolean {
    if (r.action === 'hold-idle') return r.clock >= r.until;
    if (r.action === 'crouch-idle')
      return !r.flight || r.clock >= r.flight.chaseAt;
    return true;
  }

  function begin(r: Rabbit, action: string) {
    r.action = action;
    r.frame = 0;
    if (action === 'pick-up' && grab === 0) r.carrot.shown = false;
  }

  function sitUp(r: Rabbit, span: [number, number], then: Rabbit['afterHold']) {
    begin(r, 'hold-idle');
    r.until = r.clock + between(r, span);
    r.afterHold = then;
  }

  function next(r: Rabbit, world: World) {
    const queued = r.queue.shift();
    if (queued !== undefined) {
      begin(r, queued);
      return;
    }
    switch (r.action) {
      case 'hold-idle': {
        if (r.afterHold === 'eat') {
          begin(r, 'eat');
          return;
        }
        // No room for a chase ahead, or a better one behind: it eats this
        // carrot where it sits and turns round before the next.
        const ahead = chases(r, world, r.dir);
        const behind = chases(r, world, -r.dir);
        const n = ahead.loops[Math.floor(r.rng() * ahead.loops.length)];
        if (n === undefined || behind.clear > ahead.clear) {
          begin(r, 'eat');
          return;
        }
        r.hops = n;
        begin(r, 'drop');
        return;
      }
      case 'drop':
        begin(r, 'crouch-idle');
        return;
      case 'crouch-idle':
        r.queue = [...Array<string>(r.hops).fill('hop-loop'), 'hop-outro'];
        begin(r, 'hop-intro');
        return;
      case 'hop-outro':
        begin(r, 'pick-up');
        return;
      case 'pick-up':
        r.carrot.shown = false;
        r.flight = null;
        sitUp(r, SAVOUR_S, 'eat');
        return;
      case 'eat': {
        const ahead = chases(r, world, r.dir).clear;
        const behind = chases(r, world, -r.dir).clear;
        const wander = behind > 0 && behind === ahead && r.rng() < WANDER;
        begin(r, behind > ahead || wander ? 'turn' : 'find');
        return;
      }
      case 'turn':
        begin(r, 'find');
        return;
      default:
        // find, and anything an atlas adds: sit up with a new carrot.
        sitUp(r, HOLD_S, 'drop');
    }
  }

  function step(r: Rabbit, world: World) {
    const a = actionOf(r.action);
    r.x += (a.steps?.[r.frame] ?? 0) * r.dir;
    r.frame++;
    const done = r.frame >= a.frames;
    if (done || (a.loop && !r.queue.length && ready(r))) {
      if (done && r.action === 'turn') r.dir = r.dir === 1 ? -1 : 1;
      if (a.loop && !r.queue.length && !ready(r)) r.frame = 0;
      else next(r, world);
    }
    if (r.action === 'drop' && r.frame === release.frame) launch(r);
    if (r.action === 'pick-up' && r.frame === grab) r.carrot.shown = false;
    r.x = Math.max(0, Math.min(world.width - CELL, r.x));
  }

  function advance(r: Rabbit, world: World, now: number) {
    if (!r.brain) return;
    // Rabbit time stops while the tab is hidden: the carrot's path and the
    // holds resume where they were rather than jumping to the end.
    const dt = Number.isFinite(r.lastNow)
      ? Math.min(MAX_STEP_MS, Math.max(0, now - r.lastNow))
      : 0;
    r.lastNow = now;
    r.clock += dt;
    // A one-image loop (the crouch watching the carrot) lasts a whole second
    // per image: its wait is checked at once, not on its next image.
    if (actionOf(r.action).loop && !r.queue.length && ready(r))
      r.nextFrame = Math.min(r.nextFrame, r.clock);
    while (r.clock >= r.nextFrame) {
      step(r, world);
      const a = actionOf(r.action);
      r.nextFrame += 1000 / (a.fps * (a.rate ?? 1));
    }
    place(r);
  }

  // The strip changed size: a chase that no longer fits starts over with the
  // carrot back in the paws, a jump that only a resize can cause.
  function resized(r: Rabbit, world: World) {
    const hi = world.width - CELL;
    const f = r.flight;
    r.x = Math.max(0, Math.min(hi, r.x));
    if (f && (f.restX < 0 || f.restX > hi)) {
      r.flight = null;
      r.queue = [];
      r.carrot.shown = false;
      sitUp(r, SAVOUR_S, 'drop');
    }
  }

  return { createRabbit, advance, resized };
}
