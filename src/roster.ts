import { z } from 'zod';

import type { Atlas, Knobs, Tone } from './cat-brain.js';

/** What walks the strip: a cat (the default) or a rabbit with its carrot. */
export type Animal = 'cat' | 'rabbit';
/**
 * One animal of the strip; `knobs` (a cat's personality) defaults by
 * position. A rabbit keeps to its carrot and has no use for knobs.
 */
export type CatSpec = {
  name: string;
  color: string;
  knobs?: Knobs;
  animal?: Animal;
};
export type DefaultCat = CatSpec & { knobs: Knobs };
/** A cat in a roster a host stores and edits; `id` keys its row. */
export type RosterCat = CatSpec & { id: string };

export const MAX_CATS = 12;

const unit = z.number().min(0).max(1);
const knobsSchema = z.object({
  boldness: unit,
  activity: unit,
  human: unit,
  cat: unit,
  grooming: unit,
}) satisfies z.ZodType<Knobs>;

const catSpecSchema = z.object({
  name: z.string().max(24),
  color: z.string().regex(/^#[0-9a-f]{6}$/i),
  knobs: knobsSchema.exactOptional(),
  animal: z.enum(['cat', 'rabbit']).exactOptional(),
}) satisfies z.ZodType<CatSpec>;

/** What the strip accepts; unknown keys (a host's `id`) are stripped. */
export const rosterSchema = z.array(catSpecSchema).max(MAX_CATS);

/** A roster a host persisted: at least one cat, each with its `id`. */
export const storedRosterSchema = z
  .array(catSpecSchema.extend({ id: z.string() }))
  .min(1)
  .max(MAX_CATS) satisfies z.ZodType<RosterCat[]>;

// Biscuit: sociable, playful, restless. Shadow: sociable, playful, lazy.
// Butter: loves humans, not cats, grooms all the time.
// Pepper: solitary, likes neither cats nor humans, not very active, grumpy.
const BISCUIT: DefaultCat = {
  name: 'Biscuit',
  color: '#D9822B',
  knobs: {
    boldness: 0.85,
    activity: 0.9,
    human: 0.85,
    cat: 0.8,
    grooming: 0.3,
  },
};

export const DEFAULT_CATS: readonly DefaultCat[] = [
  BISCUIT,
  {
    name: 'Pepper',
    color: '#8A8F98',
    knobs: {
      boldness: 0.3,
      activity: 0.2,
      human: 0.1,
      cat: 0.1,
      grooming: 0.4,
    },
  },
  {
    name: 'Shadow',
    color: '#2B2B30',
    knobs: {
      boldness: 0.75,
      activity: 0.3,
      human: 0.85,
      cat: 0.8,
      grooming: 0.3,
    },
  },
  {
    name: 'Butter',
    color: '#E8D3A9',
    knobs: {
      boldness: 0.6,
      activity: 0.4,
      human: 0.9,
      cat: 0.25,
      grooming: 0.95,
    },
  },
];

/** The default cat for position `i`, cycling through `DEFAULT_CATS`. */
export function defaultCatAt(i: number): DefaultCat {
  return DEFAULT_CATS[i % DEFAULT_CATS.length] ?? BISCUIT;
}

/** The personality of the cat at `i`: its own, else the default's for that position. */
export function knobsAt(roster: readonly CatSpec[], i: number): Knobs {
  return roster[i]?.knobs ?? defaultCatAt(i).knobs;
}

const hex = (v: number) =>
  Math.round(v * 255)
    .toString(16)
    .padStart(2, '0');

function hsl(color: string): [number, number, number] {
  const n = Number.parseInt(color.slice(1), 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === r) h = ((g - b) / d + 6) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h, s, l];
}

/** `h` in sixths of a turn. */
function fromHsl(h: number, s: number, l: number): string {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs((h % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] =
    h < 1
      ? [c, x, 0]
      : h < 2
        ? [x, c, 0]
        : h < 3
          ? [0, c, x]
          : h < 4
            ? [0, x, c]
            : h < 5
              ? [x, 0, c]
              : [c, 0, x];
  return `#${hex(r + m)}${hex(g + m)}${hex(b + m)}`.toUpperCase();
}

/**
 * The three painted tones of a coat of body `color`: an atlas coat's own when
 * its body matches, else shaded from `color` (darker and lighter in HSL).
 */
export function coatTones(color: string, atlas: Atlas): Record<Tone, string> {
  const wanted = color.toUpperCase();
  for (const coat of Object.values(atlas.coats)) {
    if (coat.body.toUpperCase() === wanted) return { ...coat };
  }
  const [h, s, l] = hsl(color);
  return {
    dark: fromHsl(h, s, l * 0.6),
    body: wanted,
    light: fromHsl(h, s, l + (1 - l) * 0.5),
  };
}
