import { waitFor } from '@testing-library/dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import atlas from '../assets/atlas.json';
import rabbitAtlas from '../assets/rabbit.json';
import { loadAtlas, mountCatStrip } from './dom.js';

const svg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="1620" height="540"></svg>';

const okFetch = (url: string) => {
  if (url.endsWith('/rabbit.json'))
    return Promise.resolve(new Response(JSON.stringify(rabbitAtlas)));
  return Promise.resolve(
    new Response(url.endsWith('.json') ? JSON.stringify(atlas) : svg)
  );
};
const fetchMock = vi.fn(okFetch);

const rafMock = vi.fn((): number => 1);

const quietMedia = (matches: boolean) => (query: string) => ({
  matches: matches && query.includes('reduced-motion'),
  media: query,
  onchange: null,
  addEventListener: () => {},
  removeEventListener: () => {},
  addListener: () => {},
  removeListener: () => {},
  dispatchEvent: () => false,
});

const stripEl = () => document.querySelector('[data-cats-strip]');

const fourCats = () =>
  waitFor(() => expect(stripEl()?.children).toHaveLength(4));

/** The body tone layer (second of dark, body, light) of the cat at `i`. */
const bodyOf = (i: number) => stripEl()?.children[i]?.children[1];

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(okFetch);
  rafMock.mockReset();
  rafMock.mockImplementation(() => 1);
  Reflect.set(globalThis, 'fetch', fetchMock);
  Reflect.set(window, 'requestAnimationFrame', rafMock);
  Reflect.set(window, 'cancelAnimationFrame', () => {});
  Reflect.set(window, 'matchMedia', quietMedia(false));
});

afterEach(() => {
  for (const el of document.querySelectorAll('[data-cats-strip]')) el.remove();
});

describe('Le bandeau des chats', () => {
  it('ne rend rien quand l’atlas est injoignable', async () => {
    fetchMock.mockImplementation(() => Promise.reject(new Error('offline')));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    mountCatStrip({ assets: '/offline' });
    await waitFor(() => expect(error).toHaveBeenCalled());
    expect(stripEl()).toBeNull();
    error.mockRestore();
  });

  it('monte quatre chats nommés, hors du flux et invisibles aux lecteurs d’écran', async () => {
    mountCatStrip({ assets: '/cats' });
    const strip = stripEl();
    expect(strip).toHaveAttribute('aria-hidden', 'true');
    await fourCats();
    expect(strip).toHaveTextContent('Biscuit');
    expect(strip).toHaveTextContent('Butter');
    expect(fetchMock).toHaveBeenCalledWith('/cats/atlas.json');
    // A host that ships only the cats' files sees no request for the rabbit's.
    expect(fetchMock).not.toHaveBeenCalledWith('/cats/rabbit.json');
    expect(rafMock).toHaveBeenCalled();
  });

  it('ne charge l’atlas qu’une fois sur deux montages', async () => {
    const first = mountCatStrip({ assets: '/twice' });
    await fourCats();
    first.destroy();
    fetchMock.mockClear();
    mountCatStrip({ assets: '/twice' });
    await fourCats();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('en mouvement réduit, pose les chats debout sans lancer la boucle', async () => {
    Reflect.set(window, 'matchMedia', quietMedia(true));
    mountCatStrip({ assets: '/reduced' });
    await fourCats();
    expect(rafMock).not.toHaveBeenCalled();
  });

  it('destroy avant le chargement ne laisse rien', async () => {
    mountCatStrip({ assets: '/early' }).destroy();
    // Same cached promise as the mount's: its handler, registered first, has run.
    await loadAtlas('/early');
    expect(stripEl()).toBeNull();
    expect(rafMock).not.toHaveBeenCalled();
  });

  it('monte la troupe demandée, nommée et colorée', async () => {
    const names = ['Tom', 'Zoé', 'Ana', 'Léo', 'Max', 'Rui'];
    mountCatStrip({
      assets: '/six',
      cats: names.map((name) => ({ name, color: '#3366cc' })),
    });
    await waitFor(() => expect(stripEl()?.children).toHaveLength(6));
    for (const n of names) expect(stripEl()).toHaveTextContent(n);
    expect(bodyOf(0)).toHaveStyle({ backgroundColor: 'rgb(51, 102, 204)' });
  });

  it('setCats au même nombre change nom et robe sans remonter les chats', async () => {
    const strip = mountCatStrip({ assets: '/same' });
    await fourCats();
    const before = [...(stripEl()?.children ?? [])];
    strip.setCats([
      { name: 'Tom', color: '#3366cc' },
      { name: 'Pepper', color: '#8A8F98' },
      { name: 'Shadow', color: '#2B2B30' },
      { name: 'Butter', color: '#E8D3A9' },
    ]);
    const after = [...(stripEl()?.children ?? [])];
    expect(after).toHaveLength(4);
    for (const [i, el] of after.entries()) expect(el).toBe(before[i]);
    expect(stripEl()).toHaveTextContent('Tom');
    expect(stripEl()).not.toHaveTextContent('Biscuit');
    expect(bodyOf(0)).toHaveStyle({ backgroundColor: 'rgb(51, 102, 204)' });
  });

  it('setCats à un autre nombre refait la troupe', async () => {
    const strip = mountCatStrip({ assets: '/fewer' });
    await fourCats();
    strip.setCats([
      { name: 'Tom', color: '#3366cc' },
      { name: 'Zoé', color: '#cc3366' },
    ]);
    expect(stripEl()?.children).toHaveLength(2);
  });

  it('une troupe invalide au montage laisse le bandeau vide et le dit', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    mountCatStrip({ assets: '/bad', cats: [{ name: 'Tom', color: 'blue' }] });
    await loadAtlas('/bad');
    expect(error).toHaveBeenCalledWith(
      'cats: invalid roster',
      expect.anything()
    );
    expect(stripEl()).not.toBeNull();
    expect(stripEl()?.children).toHaveLength(0);
    error.mockRestore();
  });

  // The captain's ask: a new animal in the library, a rabbit holding a carrot.
  it('monte un lapin nommé qui tient sa carotte, depuis rabbit.json', async () => {
    mountCatStrip({
      assets: '/rabbit',
      cats: [
        { name: 'Biscuit', color: '#D9822B' },
        { name: 'Hop', color: '#9C7A5B', animal: 'rabbit' },
      ],
    });
    // The cat, the rabbit and the rabbit's carrot.
    await waitFor(() => expect(stripEl()?.children).toHaveLength(3));
    expect(fetchMock).toHaveBeenCalledWith('/rabbit/rabbit.json');
    expect(fetchMock).toHaveBeenCalledWith('/rabbit/rabbit-carrot.svg');
    const rabbit = stripEl()?.querySelector('[data-cats-animal="rabbit"]');
    expect(rabbit).toHaveTextContent('Hop');
    // One mask per tone: the coat's three, the carrot and its leaves.
    expect(rabbit?.querySelectorAll('div')).toHaveLength(5);
    expect(rabbit?.children[3]).toHaveStyle({
      backgroundColor: 'rgb(240, 128, 32)',
    });
    // The carrot is in the paws, drawn by the rabbit's own frames.
    expect(stripEl()?.querySelector('[data-cats-carrot]')).toHaveStyle({
      display: 'none',
    });
  });

  it('garde les chats quand l’atlas des lapins est injoignable, et le dit', async () => {
    fetchMock.mockImplementation((url: string) =>
      url.includes('/rabbit')
        ? Promise.resolve(new Response('', { status: 404 }))
        : okFetch(url)
    );
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    mountCatStrip({
      assets: '/norabbit',
      cats: [
        { name: 'Biscuit', color: '#D9822B' },
        { name: 'Hop', color: '#9C7A5B', animal: 'rabbit' },
      ],
    });
    await waitFor(() => expect(stripEl()?.children).toHaveLength(1));
    expect(stripEl()).toHaveTextContent('Biscuit');
    expect(stripEl()).not.toHaveTextContent('Hop');
    expect(error).toHaveBeenCalledWith(
      'cats: rabbit atlas unavailable',
      expect.anything()
    );
    error.mockRestore();
  });

  it('setCats invalide garde les chats et le dit', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const strip = mountCatStrip({ assets: '/keep' });
    await fourCats();
    strip.setCats([{ name: 'Tom', color: 'blue' }]);
    expect(error).toHaveBeenCalledWith(
      'cats: invalid roster',
      expect.anything()
    );
    expect(stripEl()?.children).toHaveLength(4);
    expect(stripEl()).toHaveTextContent('Biscuit');
    error.mockRestore();
  });
});
