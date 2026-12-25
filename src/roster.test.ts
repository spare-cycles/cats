import { describe, expect, it } from 'vitest';

import atlasJson from '../assets/atlas.json';
import { atlasSchema } from './atlas.js';
import { coatTones, MAX_CATS, rosterSchema } from './roster.js';

const atlas = atlasSchema.parse(atlasJson);

describe('Les robes', () => {
  it('garde les tons peints d’une robe de l’atlas, casse ignorée', () => {
    expect(coatTones('#d9822b', atlas)).toEqual(atlas.coats['orange tabby']);
  });

  it('ombre toute autre couleur depuis sa teinte', () => {
    expect(coatTones('#3366cc', atlas)).toEqual({
      dark: '#1F3D7A',
      body: '#3366CC',
      light: '#99B3E6',
    });
  });
});

describe('La troupe', () => {
  it('refuse une couleur qui n’est pas un hex', () => {
    expect(
      rosterSchema.safeParse([{ name: 'Tom', color: 'blue' }]).success
    ).toBe(false);
  });

  it('accepte un lapin et refuse un animal inconnu', () => {
    const one = (animal: string) =>
      rosterSchema.safeParse([{ name: 'Hop', color: '#9C7A5B', animal }])
        .success;
    expect(one('rabbit')).toBe(true);
    expect(one('dog')).toBe(false);
  });

  it(`refuse plus de ${MAX_CATS} chats`, () => {
    const cats = Array.from({ length: MAX_CATS + 1 }, () => ({
      name: 'Tom',
      color: '#3366cc',
    }));
    expect(rosterSchema.safeParse(cats).success).toBe(false);
  });
});
