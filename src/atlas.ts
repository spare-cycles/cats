import { z } from 'zod';

import type { Atlas } from './cat-brain.js';

const tone = z.string().regex(/^#[0-9a-f]{6}$/i);

/** An atlas as the generator writes it (`atlas.json`, `rabbit.json`); fields the engine never reads are stripped. */
export const atlasSchema = z.object({
  cols: z.number().int().positive(),
  rows: z.number().int().positive(),
  pitch_x: z.number().int().positive(),
  pitch_y: z.number().int().positive(),
  gutter: z.number().int().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  // A tone names its mask file: letters only, so it never reaches outside `assets`.
  tones: z.array(z.string().regex(/^[a-z]+$/)),
  coats: z.record(
    z.string(),
    z.object({ dark: tone, body: tone, light: tone })
  ),
  paints: z.record(z.string(), tone).exactOptional(),
  actions: z.record(
    z.string(),
    z.object({
      row: z.number().int().nonnegative(),
      frames: z.number().int().positive(),
      fps: z.number().positive(),
      loop: z.boolean(),
      from: z.string(),
      to: z.string(),
      steps: z.array(z.number()).exactOptional(),
      rate: z.number().positive().exactOptional(),
      head: z.array(z.tuple([z.number(), z.number()])).exactOptional(),
      release: z
        .object({
          frame: z.number().int().nonnegative(),
          pivot: z.tuple([z.number(), z.number()]),
          turn: z.number().int().nonnegative(),
        })
        .exactOptional(),
      grab: z.number().int().nonnegative().exactOptional(),
      pivot: z.tuple([z.number(), z.number()]).exactOptional(),
      low: z.array(z.number()).exactOptional(),
    })
  ),
}) satisfies z.ZodType<Atlas>;
