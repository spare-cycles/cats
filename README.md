# @spare-cycles/cats

Pixel-art cats (by default Biscuit, Pepper, Shadow and Butter; the host picks how many, their names and colours) that live along the bottom of a page. Each runs a utility-AI brain with its own personality, paced by a two-hour cat day (active at dawn and dusk, sleepy at night). The sprites come from a 52×34 atlas painted per coat from three SVG masks (`dark`, `body`, `light`).

A roster may also hold rabbits. A rabbit sits up holding a carrot; now and then the carrot slips from its paws, tumbles and slides away, and the rabbit hops after it, picks it up, eats it, digs up a new one and starts again. Its sprites come from a second atlas, `rabbit.json`, with two more masks for the carrot (`carrot`, `leaf`), painted the same on every coat.

Three entry points:

| Import                     | What                                                             |
| -------------------------- | ---------------------------------------------------------------- |
| `@spare-cycles/cats`       | Engine, cat day, `atlasSchema`, roster (`DEFAULT_CATS`, schemas) |
| `@spare-cycles/cats/dom`   | DOM renderer: `mountCatStrip`, `loadAtlas`                       |
| `@spare-cycles/cats/react` | React binding (default export `CatStrip`)                        |

## Install

The package is published to npm:

```
npm install @spare-cycles/cats
```

`react` is an optional peer dependency (≥ 18), needed only for `/react`.

## Serve the assets

Copy `node_modules/@spare-cycles/cats/assets/*` to a static directory and pass its URL as `assets`, without a trailing slash. The renderer fetches `${assets}/atlas.json` and `${assets}/atlas-{dark,body,light}.svg`, once per page and per URL. `atlas.json` is validated with `atlasSchema` (Zod) on load; a malformed atlas is reported like an unreachable one. A roster with a rabbit also fetches `${assets}/rabbit.json` and `${assets}/rabbit-{dark,body,light,carrot,leaf}.svg`; a roster without one never asks for them.

## Usage

React:

```tsx
import CatStrip from '@spare-cycles/cats/react';

<CatStrip
  assets="/cats"
  zIndex={40}
  cats={[{ name: 'Tom', color: '#3366cc' }]}
/>;
```

The strip is mounted where the component sits (`display: contents` host), so `zIndex` competes in the caller's stacking context. Without `zIndex` no `z-index` is set. A changed `cats` updates the cats in place; a new array with the same content does nothing, so hosts may rebuild it every render.

`cats` is the roster, left to right (`DEFAULT_CATS` when omitted, at most `MAX_CATS` = 12, an empty array means no cats). Each cat is `{ name, color, knobs?, animal? }`: `name` up to 24 characters (empty: no tag), `color` a `#rrggbb` body colour. A colour equal to an atlas coat's `body` keeps that coat's painted shading; any other is shaded from it. `knobs` (personality) defaults to the default cat at the same position, cycling through the four. `animal` is `'cat'` (the default) or `'rabbit'`; a rabbit ignores `knobs`, and its coats are `wild brown` (`#9C7A5B`), `grey` (`#8D8E94`) and `white` (`#EFECE6`). Unknown keys (a host's `id`) are ignored.

```tsx
<CatStrip
  assets="/cats"
  cats={[
    { name: 'Tom', color: '#3366cc' },
    { name: 'Hop', color: '#9C7A5B', animal: 'rabbit' },
  ]}
/>;
```

A chase needs room: the shortest is about 50 sprite pixels (100 CSS pixels) of hopping, the longest about 125 (250 CSS pixels). A rabbit keeps from hopping past a cat: it picks a chase that passes none, and when only the way behind is clear it eats its carrot where it sits and turns round. A rabbit with no room ahead eats its carrot where it sits, then turns round; one with no room either way never drops its carrot, eating it where it sits and digging up the next.

DOM:

```ts
import { mountCatStrip } from '@spare-cycles/cats/dom';

const strip = mountCatStrip({ assets: '/cats' }); // optional: parent, zIndex, cats
strip.setCats([{ name: 'Tom', color: '#3366cc' }]); // same count: cats keep their place
strip.destroy(); // safe before the atlas has loaded, and safe twice
```

Engine only, units are sprite pixels:

```ts
import {
  atlasSchema,
  createEngine,
  DEFAULT_CATS,
  knobsAt,
} from '@spare-cycles/cats';

const engine = createEngine(atlasSchema.parse(json));
const cat = engine.createCat({
  color: '#2B2B30',
  name: 'Shadow',
  knobs: knobsAt(DEFAULT_CATS, 2),
  x: 100,
});
engine.advance(cat, world, now); // per frame, per cat
engine.separate(cats, world); // after advancing every cat
engine.resized(cat, world); // when world.width changes
```

Styling hook: `--cats-tag-color` sets the name tags' colour (default `#707070`).

What a host can rely on:

- `pointer-events: none` and `aria-hidden="true"`: the strip never takes a click and is invisible to screen readers.
- `prefers-reduced-motion: reduce` → standing cats and rabbits sitting still with their carrot, no animation loop; the setting is followed live.
- A hidden tab does no work and resumes without the cats teleporting.
- An error (atlas fault) stops the loop with `console.error('cats: stopped', …)`, never the page. An unreachable or invalid atlas logs `cats: atlas unavailable` and removes the strip. An unreachable or invalid rabbit atlas logs `cats: rabbit atlas unavailable`; the cats run and the rabbits are left out.
- An invalid roster logs `cats: invalid roster`: at mount the strip stays empty, on `setCats` the current cats stay.

## TypeScript and Jest on older toolchains

Consumers on TypeScript `moduleResolution: "node"` find the subpath types through `typesVersions`. Create React App's Jest 27 resolves neither `exports` subpaths nor ESM in `node_modules`, so such a host needs both:

```json
"jest": {
  "moduleNameMapper": {
    "^@spare-cycles/cats/(dom|react)$": "<rootDir>/node_modules/@spare-cycles/cats/dist/$1.js"
  },
  "transformIgnorePatterns": ["node_modules/(?!(@spare-cycles/cats|zod)/)"]
}
```

## Demo

`npm run demo` serves the React binding on <http://localhost:5173/> with the default cats and a rabbit. Move the pointer fast along the bottom, leave it still near a cat, or scroll.

## Regenerating the atlas

`scripts/cat-sprites.py` is a `uv` script. It needs `uv`, a recent `ffmpeg` (`-fps_mode`) and `OPENROUTER_API_KEY`, and writes to `.work/` (gitignored). Paid steps cost roughly:

| Command                                              | Does                                    | Rough cost  |
| ---------------------------------------------------- | --------------------------------------- | ----------- |
| `uv run --script scripts/cat-sprites.py stand --n 3` | candidate standing stills               | ~$0.07 each |
| `… stand --use N`                                    | keeps candidate N                       | free        |
| `… clips --budget 15`                                | generates the action clips              | ~$4–5       |
| `… build`                                            | cuts frames, builds the atlas and masks | free        |
| `… review`                                           | model review of the built atlas         | ~$1.3–1.5   |

Ship with `cp .work/atlas.json .work/atlas-{dark,body,light}.svg assets/`.

The rabbit is the same pipeline with `--animal rabbit` before the command, in `.work/rabbit`. Its carrot is a second still, which the generator lays on the floor and turns for the rows the page draws while the carrot is out of the paws:

| Command                                                              | Does                     | Rough cost  |
| -------------------------------------------------------------------- | ------------------------ | ----------- |
| `uv run --script scripts/cat-sprites.py --animal rabbit stand --n 3` | candidate sitting stills | ~$0.07 each |
| `… --animal rabbit stand --use N`                                    | keeps candidate N        | free        |
| `… --animal rabbit stand --prop --n 2`                               | candidate carrot stills  | ~$0.07 each |
| `… --animal rabbit stand --prop --use N`                             | keeps carrot N           | free        |
| `… --animal rabbit clips --budget 15`                                | the seven action clips   | ~$3–4       |
| `… --animal rabbit build`, `… review`                                | as for the cats          | as above    |

Ship with `cp .work/rabbit/rabbit.json .work/rabbit/rabbit-{dark,body,light,carrot,leaf}.svg assets/`.

An atlas coat only supplies hand-painted tones for its body colour: one entry in the species' `coats` (generator) or `coats` (`assets/atlas.json`, `assets/rabbit.json`).

## Scripts

| Script                | Does                                                  |
| --------------------- | ----------------------------------------------------- |
| `npm test`            | Vitest on jsdom                                       |
| `npm run check-types` | `tsc --noEmit`, strictest settings                    |
| `npm run lint`        | Biome lint + format check; type assertions are errors |
| `npm run format`      | Biome fixes                                           |
| `npm run build`       | emits `dist/` (also on `prepack`)                     |

No type assertions anywhere: Biome's `noUnsafeTypeAssertion` (only `as const` passes), `noNonNullAssertion`, `noExplicitAny` and `noTsIgnore` are errors. Narrow, parse with Zod or use `satisfies` instead.
