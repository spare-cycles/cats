import { createRoot } from 'react-dom/client';

import CatStrip from '../src/react.js';
import { type CatSpec, DEFAULT_CATS } from '../src/roster.js';

const cats: CatSpec[] = [
  ...DEFAULT_CATS,
  { name: 'Hop', color: '#9C7A5B', animal: 'rabbit' },
];

const root = document.getElementById('root');
if (!(root instanceof HTMLElement)) throw new Error('demo: no #root element');
createRoot(root).render(<CatStrip assets="" zIndex={40} cats={cats} />);
