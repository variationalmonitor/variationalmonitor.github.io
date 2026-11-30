// The first module to run. It needs only the catalog and the loader, so it starts the first page's files, the
// shell's meta and events, and the page's faces while card.js, chart.js and the rest are still on their way.
// app.js finds them in the loader's cache.

import { parse, prefetch } from './route.js';
import { load } from './data.js';

load('meta');
load('events');
prefetch(parse());
