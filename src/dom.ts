import { atlasSchema } from './atlas.js';
import {
  type Atlas,
  type Cat,
  createEngine,
  type Engine,
  type World,
} from './cat-brain.js';
import {
  createRabbitEngine,
  type Rabbit,
  type RabbitEngine,
} from './rabbit.js';
import {
  type CatSpec,
  coatTones,
  DEFAULT_CATS,
  knobsAt,
  rosterSchema,
} from './roster.js';

/** Un pixel de sprite fait SCALE px CSS : entier, pour que chaque pixel reste un bloc net. */
const SCALE = 2;
/** Sprite (34 × 2) + marge au sol 4 + une ligne de 16 px pour le nom au-dessus. */
const STRIP_HEIGHT = 88;
/** Le pointeur compte comme « près des chats » jusqu'à cette hauteur au-dessus du bandeau. */
const ZONE_MARGIN = 30;
/** Pixels de sprite par seconde : un pointeur plus rapide fait sursauter un chat voisin. */
const FLICK = 700;
const REDUCED = '(prefers-reduced-motion: reduce)';
/** Espace entre le bas du nom et le haut de la tête, px CSS. */
const TAG_GAP = 2;
/** The rabbit's atlas, next to the cats' in `assets`: `rabbit.json`, `rabbit-${tone}.svg`. */
const RABBIT_ATLAS = 'rabbit';

/** An atlas and one mask per tone, as data URLs. */
export type LoadedAtlas = { atlas: Atlas; masks: Record<string, string> };

const cache = new Map<string, Promise<LoadedAtlas>>();

/**
 * Un atlas et ses masques, chargés une fois par page et par URL : un
 * remontage ne refait pas les requêtes. `assets` is a base URL without trailing
 * slash; fetches `${assets}/${name}.json`, then `${assets}/${name}-${tone}.svg`
 * for each of its tones.
 */
export function loadAtlas(
  assets: string,
  name = 'atlas'
): Promise<LoadedAtlas> {
  const key = `${assets}/${name}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const okText = (r: Response) => {
    if (!r.ok) throw new Error(`${r.url}: ${r.status}`);
    return r.text();
  };
  const mask = (t: string) =>
    fetch(`${key}-${t}.svg`)
      .then(okText)
      .then(
        (text) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`
      );
  const pending = fetch(`${key}.json`)
    .then(okText)
    // The atlas comes over the network: checked, not trusted. Its tones name
    // the mask files, so the masks wait for it.
    .then((text) => atlasSchema.parse(JSON.parse(text)))
    .then((atlas) =>
      Promise.all(atlas.tones.map(mask)).then((urls) => ({
        atlas,
        masks: Object.fromEntries(
          atlas.tones.map((t, i) => [t, urls[i] ?? ''])
        ),
      }))
    );
  pending.catch(() => {
    cache.delete(key);
  });
  cache.set(key, pending);
  return pending;
}

/** What a sprite draws: a cat, a rabbit or a rabbit's carrot. */
type Figure = {
  action: string;
  frame: number;
  x: number;
  dir: 1 | -1;
  /** Sprite px above the floor (a falling carrot). */
  lift?: number;
  /** False while the carrot is in the paws, drawn by the rabbit's frames. */
  shown?: boolean;
};

type Sprite = {
  fig: Figure;
  atlas: Atlas;
  el: HTMLDivElement;
  layers: HTMLDivElement[];
  tag: HTMLSpanElement | null;
  /** Ce qui a été écrit en dernier : le DOM n'est touché que si l'un change. */
  last: {
    frame: number;
    action: string;
    dir: number;
    px: number;
    py: number;
    shown: boolean;
  };
};

function draw(s: Sprite) {
  const { fig, atlas, el, tag, layers, last } = s;
  const shown = fig.shown ?? true;
  if (shown !== last.shown) {
    el.style.display = shown ? '' : 'none';
    last.shown = shown;
  }
  if (!shown) return;
  const action = atlas.actions[fig.action];
  // The engines only play atlas actions; a miss stops the loop, not the page.
  if (!action) throw new Error(`no action ${fig.action}`);
  const px = Math.round(fig.x * SCALE);
  const py = Math.round((fig.lift ?? 0) * SCALE);
  const frameChanged = fig.frame !== last.frame || fig.action !== last.action;
  const dirChanged = fig.dir !== last.dir;
  if (frameChanged) {
    const x = -(fig.frame * atlas.pitch_x + atlas.gutter) * SCALE;
    const y = -(action.row * atlas.pitch_y + atlas.gutter) * SCALE;
    const pos = `${x}px ${y}px`;
    layers.forEach((l) => {
      l.style.setProperty('mask-position', pos);
      l.style.setProperty('-webkit-mask-position', pos);
    });
    last.frame = fig.frame;
    last.action = fig.action;
  }
  if (px !== last.px || py !== last.py || dirChanged) {
    // Arrondi à l'écriture seulement : un translate fractionnaire lisse le pixel art.
    el.style.transform = py
      ? `translate(${px}px, ${-py}px) scaleX(${fig.dir})`
      : `translateX(${px}px) scaleX(${fig.dir})`;
    last.px = px;
    last.py = py;
  }
  if (tag && (frameChanged || dirChanged)) {
    // Le nom suit la tête de l'image affichée (mesurée par le générateur), et
    // hérite du miroir de l'animal : le re-mirrorer le garde à l'endroit.
    const [hx, hy] = action.head?.[fig.frame] ?? [atlas.cols / 2, 0];
    tag.style.left = `${hx * SCALE}px`;
    tag.style.top = `${hy * SCALE - TAG_GAP}px`;
    tag.style.transform = `translate(-50%, -100%) scaleX(${fig.dir})`;
  }
  last.dir = fig.dir;
}

function paint(s: Sprite, color: string) {
  const coat: Record<string, string> = coatTones(color, s.atlas);
  const paints = s.atlas.paints ?? {};
  s.layers.forEach((l, i) => {
    const t = s.atlas.tones[i];
    // Les robes sont des données du sprite, pas de la charte : seules couleurs hors jetons du composant.
    const c = t === undefined ? undefined : (coat[t] ?? paints[t]);
    if (c) l.style.backgroundColor = c;
  });
}

function mount(
  fig: Figure,
  loaded: LoadedAtlas,
  parent: HTMLElement,
  color: string,
  name: string | null
): Sprite {
  const { atlas, masks } = loaded;
  const el = document.createElement('div');
  el.style.position = 'absolute';
  el.style.bottom = '2px';
  el.style.left = '0';
  el.style.willChange = 'transform';
  el.style.width = `${atlas.cols * SCALE}px`;
  el.style.height = `${atlas.rows * SCALE}px`;
  el.style.transformOrigin = '50% 100%';
  const size = `${atlas.width * SCALE}px ${atlas.height * SCALE}px`;
  const layers = atlas.tones.map((t) => {
    const l = document.createElement('div');
    l.style.position = 'absolute';
    l.style.inset = '0';
    l.style.setProperty('image-rendering', 'pixelated');
    const url = `url("${masks[t]}")`;
    l.style.setProperty('mask-image', url);
    l.style.setProperty('-webkit-mask-image', url);
    l.style.setProperty('mask-size', size);
    l.style.setProperty('-webkit-mask-size', size);
    l.style.setProperty('mask-repeat', 'no-repeat');
    l.style.setProperty('-webkit-mask-repeat', 'no-repeat');
    el.appendChild(l);
    return l;
  });
  let tag: HTMLSpanElement | null = null;
  if (name !== null) {
    tag = document.createElement('span');
    tag.style.position = 'absolute';
    tag.style.userSelect = 'none';
    tag.style.whiteSpace = 'nowrap';
    tag.style.fontSize = '11px';
    tag.style.lineHeight = '1';
    // #707070 : le `--muted-foreground` clair du back office ; l'hôte le surcharge.
    tag.style.color = 'var(--cats-tag-color, #707070)';
    tag.textContent = name;
    el.appendChild(tag);
  }
  parent.appendChild(el);
  const sprite: Sprite = {
    fig,
    atlas,
    el,
    layers,
    tag,
    last: {
      frame: -1,
      action: '',
      dir: 1,
      px: Number.NaN,
      py: Number.NaN,
      shown: true,
    },
  };
  paint(sprite, color);
  draw(sprite);
  return sprite;
}

/** One animal of the strip and the sprites that draw it. */
type Member =
  | { kind: 'cat'; cat: Cat; sprite: Sprite }
  | { kind: 'rabbit'; rabbit: Rabbit; sprite: Sprite; carrot: Sprite };

type Running = {
  teardown: () => void;
  apply: (roster: readonly CatSpec[], rabbits: LoadedAtlas | null) => void;
};

/**
 * Lance les animaux de `initial` dans `strip` ; renvoie de quoi changer la
 * troupe sur place et de quoi tout arrêter et tout retirer. Sans l'atlas des
 * lapins (`rabbitsLoaded` nul), les lapins de la troupe sont laissés de côté.
 */
function run(
  strip: HTMLElement,
  loaded: LoadedAtlas,
  rabbitsLoaded: LoadedAtlas | null,
  initial: readonly CatSpec[]
): Running {
  const { atlas } = loaded;
  const engine: Engine = createEngine(atlas);
  let rabbitKit: { loaded: LoadedAtlas; engine: RabbitEngine } | null =
    rabbitsLoaded && {
      loaded: rabbitsLoaded,
      engine: createRabbitEngine(rabbitsLoaded.atlas),
    };
  const world: World = {
    width: strip.clientWidth / SCALE,
    cursor: null,
    cats: [],
    events: [],
    rabbits: [],
  };
  let members: Member[] = [];
  let rabbits: Rabbit[] = [];
  let raf = 0;
  let stripTop = strip.getBoundingClientRect().top;
  let lastMove = performance.now();
  let lastPt: { x: number; t: number } | null = null;
  let scrolled = 0;
  let prevFrame: number | null = null;
  const media = window.matchMedia(REDUCED);
  let roster = initial;

  const spritesOf = (m: Member) =>
    m.kind === 'cat' ? [m.sprite] : [m.sprite, m.carrot];

  const populate = (still: boolean) => {
    for (const m of members) for (const s of spritesOf(m)) s.el.remove();
    members = [];
    roster.forEach((spec, i) => {
      const x = (i + 0.5) * (world.width / roster.length) - atlas.cols / 2;
      const seed = i * 13 + 3;
      if (spec.animal === 'rabbit') {
        if (!rabbitKit) return;
        const kit = rabbitKit;
        // Facing the wider side: its first chase has room.
        const rabbit = kit.engine.createRabbit({
          name: spec.name,
          color: spec.color,
          x,
          dir: x + atlas.cols / 2 < world.width / 2 ? 1 : -1,
          seed,
          brain: !still,
        });
        const sprite = mount(rabbit, kit.loaded, strip, spec.color, spec.name);
        sprite.el.setAttribute('data-cats-animal', 'rabbit');
        const carrot = mount(
          rabbit.carrot,
          kit.loaded,
          strip,
          spec.color,
          null
        );
        carrot.el.setAttribute('data-cats-carrot', '');
        members.push({ kind: 'rabbit', rabbit, sprite, carrot });
        return;
      }
      const cat = engine.createCat({
        color: spec.color,
        name: spec.name,
        knobs: knobsAt(roster, i),
        x,
        dir: 1,
        seed,
        brain: !still,
        ...(still ? { action: 'stand-idle' } : {}),
      });
      const sprite = mount(cat, loaded, strip, spec.color, spec.name);
      sprite.el.setAttribute('data-cats-animal', 'cat');
      members.push({ kind: 'cat', cat, sprite });
    });
    world.cats = members.flatMap((m) => (m.kind === 'cat' ? [m.cat] : []));
    rabbits = members.flatMap((m) => (m.kind === 'rabbit' ? [m.rabbit] : []));
  };

  const frame = (now: number) => {
    raf = 0;
    try {
      const dt = prevFrame == null ? 16.7 : now - prevFrame;
      prevFrame = now;
      if (!document.hidden) {
        if (world.cursor) world.cursor.still = (now - lastMove) / 1000;
        if (scrolled > 0) {
          const strength = Math.min(1, scrolled / 300);
          if (scrolled >= 60) world.events.push({ type: 'scroll', strength });
          scrolled *= 0.5 ** (dt / 150);
          if (scrolled < 1) scrolled = 0;
        }
        world.rabbits = rabbits.map((r) => r.x + atlas.cols / 2);
        for (const c of world.cats) engine.advance(c, world, now);
        engine.separate(world.cats, world);
        for (const r of rabbits) rabbitKit?.engine.advance(r, world, now);
        for (const m of members) for (const s of spritesOf(m)) draw(s);
        world.events.length = 0;
      }
      raf = window.requestAnimationFrame(frame);
    } catch (error) {
      // Une faute d'atlas (pose sans issue) arrête la boucle, pas la page.
      console.error('cats: stopped', error);
    }
  };

  const start = () => {
    populate(media.matches);
    if (media.matches) return;
    prevFrame = null;
    raf = window.requestAnimationFrame(frame);
  };
  const stop = () => {
    if (raf) window.cancelAnimationFrame(raf);
    raf = 0;
  };
  const onMedia = () => {
    stop();
    start();
  };

  const onPointerMove = (e: PointerEvent) => {
    const now = performance.now();
    const x = e.clientX / SCALE;
    // Pixels de sprite par seconde, l'unité du seuil FLICK. Des échantillons
    // à moins de 8 ms sont du bruit de regroupement, pas du mouvement.
    const dtMs = lastPt ? e.timeStamp - lastPt.t : 0;
    let speed = 0;
    if (lastPt && dtMs >= 8)
      speed = ((Math.abs(e.clientX - lastPt.x) / dtMs) * 1000) / SCALE;
    if (!lastPt || dtMs >= 8) lastPt = { x: e.clientX, t: e.timeStamp };
    lastMove = now;
    const inZone = e.clientY > stripTop - ZONE_MARGIN;
    world.cursor = { x, inZone, still: 0 };
    // En mouvement réduit la boucle ne tourne pas : rien ne viderait la file.
    if (inZone && speed > FLICK && !media.matches)
      world.events.push({ type: 'flick', x });
  };
  const onPointerLeave = () => {
    world.cursor = null;
    lastPt = null;
  };
  // Le défilement arrive en petits deltas ; les chats réagissent au geste,
  // pas à chaque delta : la distance s'accumule, décroît, et s'émet par image.
  let lastScroll = new WeakMap<EventTarget, number>();
  const onScroll = (e: Event) => {
    const { target } = e;
    const top = target instanceof Element ? target.scrollTop : window.scrollY;
    if (!target) return;
    const prev = lastScroll.get(target);
    if (prev !== undefined) scrolled += Math.abs(top - prev);
    lastScroll.set(target, top);
  };
  const observer = new ResizeObserver(() => {
    world.width = strip.clientWidth / SCALE;
    for (const c of world.cats) engine.resized(c, world);
    for (const r of rabbits) rabbitKit?.engine.resized(r, world);
  });
  // Le bandeau est fixé en bas à hauteur constante : son propre cadre ne
  // bouge pas quand la fenêtre change de hauteur, seul `window` le voit.
  const onResize = () => {
    stripTop = strip.getBoundingClientRect().top;
  };

  document.addEventListener('pointermove', onPointerMove);
  document.documentElement.addEventListener('pointerleave', onPointerLeave);
  window.addEventListener('scroll', onScroll, {
    capture: true,
    passive: true,
  });
  observer.observe(strip);
  window.addEventListener('resize', onResize);
  media.addEventListener('change', onMedia);
  start();

  // Même nombre, mêmes animaux aux mêmes places : chacun garde sa place et son
  // état, seuls nom, robe et caractère changent. Sinon la troupe est refaite,
  // comme au changement de mouvement réduit.
  const apply = (next: readonly CatSpec[], nextRabbits: LoadedAtlas | null) => {
    roster = next;
    const arrived = !rabbitKit && nextRabbits !== null;
    if (!rabbitKit && nextRabbits)
      rabbitKit = {
        loaded: nextRabbits,
        engine: createRabbitEngine(nextRabbits.atlas),
      };
    const same =
      !arrived &&
      next.length === members.length &&
      members.every((m, i) => m.kind === (next[i]?.animal ?? 'cat'));
    if (!same) {
      populate(media.matches);
      return;
    }
    members.forEach((m, i) => {
      const spec = next[i];
      if (!spec) return;
      if (m.kind === 'cat') {
        m.cat.name = spec.name;
        m.cat.color = spec.color;
        m.cat.knobs = { ...knobsAt(next, i) };
      } else {
        m.rabbit.name = spec.name;
        m.rabbit.color = spec.color;
        paint(m.carrot, spec.color);
      }
      if (m.sprite.tag) m.sprite.tag.textContent = spec.name;
      paint(m.sprite, spec.color);
    });
  };

  const teardown = () => {
    stop();
    media.removeEventListener('change', onMedia);
    window.removeEventListener('resize', onResize);
    observer.disconnect();
    window.removeEventListener('scroll', onScroll, { capture: true });
    document.documentElement.removeEventListener(
      'pointerleave',
      onPointerLeave
    );
    document.removeEventListener('pointermove', onPointerMove);
    for (const m of members) for (const s of spritesOf(m)) s.el.remove();
    lastScroll = new WeakMap();
  };
  return { teardown, apply };
}

export type CatStripOptions = {
  /** Base URL of the shipped `assets/` directory, without trailing slash. */
  assets: string;
  /** Where to append the strip; `document.body` by default. */
  parent?: HTMLElement;
  /** Unset by default: the host decides what the strip sits above. */
  zIndex?: number;
  /** Roster, left to right; `DEFAULT_CATS` when omitted. */
  cats?: readonly CatSpec[];
};
export type CatStripHandle = {
  destroy(): void;
  /** Changes the cats without remounting; same count keeps each cat where it is. */
  setCats(cats: readonly CatSpec[]): void;
};

function parseRoster(input: readonly CatSpec[]): CatSpec[] {
  const r = rosterSchema.safeParse(input);
  if (r.success) return r.data;
  console.error('cats: invalid roster', r.error);
  return [];
}

/**
 * Des chats autonomes au bas de l'écran, sur toute la largeur, qui ne
 * reçoivent aucun clic. Le cerveau travaille en pixels de sprite ; la page
 * dessine à SCALE. Une seule `requestAnimationFrame`, des écritures DOM
 * seulement quand une image ou une position a changé, rien du tout quand
 * l'onglet est caché.
 */
export function mountCatStrip({
  assets,
  parent,
  zIndex,
  cats,
}: CatStripOptions): CatStripHandle {
  const strip = document.createElement('div');
  strip.setAttribute('aria-hidden', 'true');
  strip.setAttribute('data-cats-strip', '');
  strip.style.pointerEvents = 'none';
  strip.style.position = 'fixed';
  strip.style.left = '0';
  strip.style.right = '0';
  strip.style.bottom = '0';
  strip.style.overflow = 'hidden';
  strip.style.height = `${STRIP_HEIGHT}px`;
  strip.style.setProperty('contain', 'strict');
  if (zIndex !== undefined) strip.style.zIndex = String(zIndex);
  (parent ?? document.body).appendChild(strip);

  let alive = true;
  let roster = parseRoster(cats ?? DEFAULT_CATS);
  let running: Running | null = null;
  // The rabbits' atlas is fetched only for a roster with a rabbit. Without it
  // the cats still run: a missing rabbit is a smaller loss than a blank strip.
  let rabbits: LoadedAtlas | null = null;
  let rabbitsFailed = false;
  const settledFor = (r: readonly CatSpec[]) =>
    rabbits !== null || rabbitsFailed || !r.some((c) => c.animal === 'rabbit');
  const loadRabbits = (r: readonly CatSpec[]): Promise<void> =>
    settledFor(r)
      ? Promise.resolve()
      : loadAtlas(assets, RABBIT_ATLAS).then(
          (l) => {
            rabbits = l;
          },
          (error: unknown) => {
            rabbitsFailed = true;
            console.error('cats: rabbit atlas unavailable', error);
          }
        );
  Promise.all([loadAtlas(assets), loadRabbits(roster)]).then(
    ([l]) => {
      if (alive) running = run(strip, l, rabbits, roster);
    },
    (error: unknown) => {
      // Le bandeau disparaît sans bruit pour l'utilisateur ; la cause reste lisible.
      console.error('cats: atlas unavailable', error);
      strip.remove();
    }
  );

  return {
    destroy() {
      alive = false;
      running?.teardown();
      running = null;
      strip.remove();
    },
    setCats(next) {
      if (!alive) return;
      const r = rosterSchema.safeParse(next);
      if (!r.success) {
        console.error('cats: invalid roster', r.error);
        return;
      }
      roster = r.data;
      if (settledFor(roster)) {
        running?.apply(roster, rabbits);
        return;
      }
      const wanted = roster;
      loadRabbits(wanted).then(() => {
        if (alive && roster === wanted) running?.apply(wanted, rabbits);
      });
    },
  };
}
