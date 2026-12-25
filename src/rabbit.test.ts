import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import catJson from '../assets/atlas.json';
import rabbitJson from '../assets/rabbit.json';
import { atlasSchema } from './atlas.js';
import { type Cat, createEngine, type World } from './cat-brain.js';
import { createRabbitEngine, type Rabbit } from './rabbit.js';
import { DEFAULT_CATS } from './roster.js';

const atlas = atlasSchema.parse(rabbitJson);
const CELL = atlas.cols;
const ROWS = atlas.rows;
/** CSS px per sprite px, as the strip draws them. */
const SCALE = 2;

function need<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(`no ${what} in the rabbit atlas`);
  return v;
}
const release = need(atlas.actions.drop?.release, 'drop release');
const grab = need(atlas.actions['pick-up']?.grab, 'pick-up grab');
const tumble = need(atlas.actions['carrot-tumble'], 'carrot-tumble');
const travel = (n: string) =>
  need(atlas.actions[n]?.steps, `${n} steps`).reduce((s, v) => s + v, 0);

/** Every run of pixels the rabbit's masks draw, in atlas px. */
const runs = atlas.tones.flatMap((tone) =>
  [
    ...readFileSync(`assets/rabbit-${tone}.svg`, 'utf8').matchAll(
      /M(\d+) (\d+)h/g
    ),
  ].map(([, x, y]) => ({ x: Number(x), y: Number(y) }))
);

/** Whether an image has a paw on the floor, the bottom two lines of its cell. */
const grounded = (action: string, frame: number) => {
  const left = frame * atlas.pitch_x + atlas.gutter;
  const { row } = need(atlas.actions[action], action);
  const floor = row * atlas.pitch_y + atlas.gutter + ROWS;
  return runs.some(
    ({ x, y }) => x >= left && x < left + CELL && y >= floor - 2 && y < floor
  );
};

type Tick = {
  action: string;
  frame: number;
  x: number;
  carrot: Rabbit['carrot'];
};

/**
 * `seconds` of a rabbit on a strip `width` sprite px wide, at 20 Hz like a
 * busy page; it starts in the middle unless `x` says where, alone unless
 * `cats` share the strip.
 */
function watch(
  width: number,
  seconds: number,
  {
    seed = 3,
    x = width / 2 - CELL / 2,
    cats = [],
  }: { seed?: number; x?: number; cats?: Cat[] } = {}
): Tick[] {
  const engine = createRabbitEngine(atlas);
  const rabbit = engine.createRabbit({
    name: 'Hop',
    color: '#9C7A5B',
    x,
    seed,
  });
  const world: World = { width, cursor: null, cats, events: [] };
  const ticks: Tick[] = [];
  for (let t = 50; t <= seconds * 1000; t += 50) {
    engine.advance(rabbit, world, t);
    ticks.push({
      action: rabbit.action,
      frame: rabbit.frame,
      x: rabbit.x,
      carrot: { ...rabbit.carrot },
    });
  }
  return ticks;
}

/** How close a cat may sit to where a chase starts or ends, sprite px. */
const room = CELL * 0.6;

/** Butter, one of the default cats, sitting still at `x`. */
function sittingButter(x: number): Cat {
  const butter = DEFAULT_CATS.find((c) => c.name === 'Butter');
  if (!butter) throw new Error('no Butter in the default cats');
  return createEngine(atlasSchema.parse(catJson)).createCat({
    ...butter,
    x,
    brain: false,
  });
}

const sequence = (ticks: Tick[]) =>
  ticks
    .map((t) => t.action)
    .filter((a, i, all) => a !== all[i - 1])
    .join(' ');

// The captain's ask: a rabbit holding a carrot "from time to time is losing
// the carrot and running after it and getting back and eating it and finding
// a new one and so on".
describe('Le lapin à la carotte', () => {
  it('tient sa carotte, la perd, lui court après, la reprend, la mange et en trouve une autre, en boucle', () => {
    const seen = sequence(watch(700, 240));
    const cycle =
      'hold-idle (drop crouch-idle hop-intro (hop-loop )*hop-outro pick-up hold-idle )?eat (turn )?find ';
    // Whole cycles, then the start of the next one where the watch ends.
    expect(`${seen} `).toMatch(new RegExp(`^(${cycle})+hold-idle `));
    expect(seen.match(/pick-up hold-idle eat/g)?.length).toBeGreaterThanOrEqual(
      4
    );
  });

  it('retrouve sa carotte là où ses bonds finissent : la reprise ne fait pas sauter la carotte', () => {
    const ticks = watch(700, 240);
    let chases = 0;
    ticks.forEach((t, i) => {
      if (t.action !== 'hop-outro' || ticks[i + 1]?.action !== 'pick-up')
        return;
      chases += 1;
      expect(t.carrot.action).toBe('carrot-rest');
      // As the strip draws them: whole CSS px.
      expect(Math.round(t.carrot.x * SCALE)).toBe(Math.round(t.x * SCALE));
    });
    expect(chases).toBeGreaterThanOrEqual(4);
  });

  // The model review of the hop: "the rabbit's paws and belly slide
  // horizontally along the floor line" before it jumps.
  it('ne glisse pas avant de décoller : pattes au sol, il reste sur place', () => {
    const { frames } = need(atlas.actions['hop-intro'], 'hop-intro');
    let liftOff = 0;
    while (liftOff < frames && grounded('hop-intro', liftOff)) liftOff++;
    let from = Number.NaN;
    let planted = 0;
    for (const t of watch(700, 240)) {
      if (t.action !== 'hop-intro') from = t.x;
      else if (t.frame < liftOff) {
        planted += 1;
        expect(Math.abs(t.x - from)).toBeLessThan(1);
      }
    }
    expect(planted).toBeGreaterThan(0);
  });

  it('ne dessine la carotte qu’entre le moment où elle échappe au lapin et celui où il la reprend', () => {
    for (const t of watch(700, 240)) {
      const loose =
        (t.action === 'drop' && t.frame >= release.frame) ||
        t.action === 'crouch-idle' ||
        t.action.startsWith('hop-') ||
        (t.action === 'pick-up' && t.frame < grab);
      expect(t.carrot.shown).toBe(loose);
    }
  });

  it('fait tomber la carotte sans jamais l’enfoncer dans le sol', () => {
    const pivotY = need(tumble.pivot, 'carrot-tumble pivot')[1];
    const low = need(tumble.low, 'carrot-tumble low');
    let tumbling = 0;
    for (const { carrot } of watch(700, 120)) {
      if (!carrot.shown) continue;
      if (carrot.action === 'carrot-rest') {
        expect(carrot.lift).toBe(0);
        continue;
      }
      tumbling += 1;
      const centre = ROWS - pivotY + carrot.lift;
      expect(centre).toBeGreaterThanOrEqual(need(low[carrot.frame], 'low'));
    }
    expect(tumbling).toBeGreaterThan(0);
  });

  // The model review of the page: the rabbit "hops right over the middle cat
  // to pick it up".
  it('ne bondit pas par-dessus un chat quand une course plus courte s’arrête avant lui', () => {
    const x = 100;
    // A cat just past where the shortest chase ends: only that chase stops
    // before it, and the longest ends clear on its far side, where a rabbit
    // that kept clear of cats only where it stops would hop.
    const shortest = travel('hop-intro') + travel('hop-outro');
    const catX = x + shortest + room + 1;
    const cat = sittingButter(catX);
    for (let seed = 1; seed <= 12; seed++) {
      const ticks = watch(700, 30, { seed, x, cats: [cat] });
      const grab = ticks.find((t) => t.action === 'pick-up');
      if (!grab) throw new Error(`seed ${seed}: no chase in 30 s`);
      expect(grab.x).toBeLessThanOrEqual(catX - room);
    }
  });

  it('tourne le dos à un chat assis juste devant lui et court après sa carotte de l’autre côté', () => {
    const x = 300;
    const cat = sittingButter(x + room + 5);
    for (let seed = 1; seed <= 12; seed++) {
      const ticks = watch(700, 60, { seed, x, cats: [cat] });
      const grab = ticks.find((t) => t.action === 'pick-up');
      if (!grab) throw new Error(`seed ${seed}: no chase in 60 s`);
      expect(grab.x).toBeLessThan(x);
    }
  });

  it('reste sur un bandeau étroit, carotte comprise, et y fait demi-tour', () => {
    // Room for the shortest chase and a little more, never for two in a row;
    // it starts with that little more split either side of its first chase.
    const width = CELL + travel('hop-intro') + travel('hop-outro') + 20;
    const ticks = watch(width, 240, { x: 10 });
    for (const t of ticks) {
      expect(t.x).toBeGreaterThanOrEqual(0);
      expect(t.x).toBeLessThanOrEqual(width - CELL);
      if (!t.carrot.shown) continue;
      // The carrot itself, not its cell: a cell may reach past the edge
      // with nothing drawn there.
      const [px] = need(
        atlas.actions[t.carrot.action]?.pivot,
        `${t.carrot.action} pivot`
      );
      const centre = t.carrot.x + (t.carrot.dir === 1 ? px : CELL - px);
      expect(centre).toBeGreaterThanOrEqual(0);
      expect(centre).toBeLessThanOrEqual(width);
    }
    expect(sequence(ticks)).toContain('turn');
    expect(sequence(ticks)).toContain('pick-up');
  });
});
