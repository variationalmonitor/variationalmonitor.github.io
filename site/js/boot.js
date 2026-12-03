// The first module to run. It needs only the catalog and the loader, so it starts the first page's files, the
// shell's meta and events, and the page's faces while card.js, chart.js and the rest are still on their way.
// app.js finds them in the loader's cache. An old `#/` link becomes its path first, before anything is drawn.

import { parse, prefetch, adopt } from './route.js';
import { load } from './data.js';

adopt();
load('meta');
load('events');
prefetch(parse());
