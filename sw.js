// Favorites app, v47: stored starts (Ian, Nov 21: 'a via media between permanent storage and asking TikTok for each video
// every time'). iPhone, Nov 21: a video whose first 1 MB is already on the phone shows its first picture in ~83 ms; from
// TikTok it took 0.8-2.6 s. This worker keeps the first 1 MB of the videos the app expects next and answers the player's
// requests for addresses of the form  v?id=<video>&u=<TikTok redirect link>  from it; the rest of the video it fetches
// from TikTok itself. EVERY OTHER REQUEST IS LEFT ALONE (no respondWith): the app, its files, the library, version.json.
// TikTok's video server lets pages read the bytes (Access-Control-Allow-Origin: *) but hides Content-Range, so the total
// size comes from Content-Length of a request without a range, and Content-Range is written here.
// Older releases never ask for v?… addresses, so going back to one is harmless while this worker stays installed.
const VERSION = 'sw-90';
// v53: a start can be smaller than 1 MB (`head` per item: a resting grid's tiles get 640 KB in 'few' mode (v54; v53: 384 KB), enough for the
// first picture and a few seconds); the rest of a video is then fetched from wherever its stored part ends.
// v49 (v47 froze ~6 s in on Ian's phone, Nov 21 night: the rest of a video was asked for only when the player ran out of
// the stored 1 MB, and TikTok then took 3-7 s): when the app says a video is on screen (and which is next), the rest
// of each (the next 3 MB) is fetched at once into a growing buffer, and the player's requests are answered from it as it
// arrives. Nothing stored for a video: fetched from TikTok here too (v47 answered with a redirect).
// v64 (Ian, Dec 3: 'on device for first few secs is probably ok'): the start of EVERY video may be kept (the app's 'fill'),
// so the cap is far above the library's size (was 150) and the stored ones are counted once, not listed after every save.
const CACHE = 'starts-v1', HEAD = 1048576, KEEP = 20000;
let nStored = -1;                                                 // how many starts are stored; -1 = not counted yet
const meta = new Map();                                           // id -> { total, final } (also kept in the cached response's headers)
const mem = new Map();                                            // id -> Uint8Array, the most recent few, for speed
let queue = [], busy = 0;
const TAIL = 3 * 1048576, tails = new Map();                     // id -> { start, end, buf, got, done, err, wait: [] } (the newest 8; v67: see tailFrom)
const LANES = 10;                                                 // v50: 5 at once (v49: 2 could not keep up with quick flicking at night; the phone loads several at once barely slower, Nov 21)
const keyOf = (id) => new Request(self.registration.scope + '__start/' + encodeURIComponent(id));
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => { e.waitUntil(self.clients.claim()); pageSeed(0); });      // v90: the page is kept as soon as this worker takes over (not waited for)

async function stored(id) {
  if (mem.has(id) && meta.has(id)) return { buf: mem.get(id), ...meta.get(id) };
  const c = await caches.open(CACHE), r = await c.match(keyOf(id)); if (!r) return null;
  const buf = new Uint8Array(await r.arrayBuffer()), m = { total: +r.headers.get('x-total') || buf.byteLength, final: r.headers.get('x-final') || '' };
  meta.set(id, m); remember(id, buf); return { buf, ...m };
}
function remember(id, buf) { mem.delete(id); mem.set(id, buf); while (mem.size > 8) mem.delete(mem.keys().next().value); }
async function hasStart(id) { if (meta.has(id) && mem.has(id)) return true; const c = await caches.open(CACHE); return !!(await c.match(keyOf(id))); }
async function storedIds() { const c = await caches.open(CACHE); return (await c.keys()).map(r => decodeURIComponent(r.url.split('/__start/')[1] || '')).filter(Boolean); }

// v58 (phone test, Dec 2, fast flicks over videos not stored yet: a player that reached a video while its start was
// still downloading asked TikTok for it again, so the two requests split the bandwidth and the player got none of the
// head start): a start being fetched is shared. Its bytes go into a buffer as they arrive, and the player's requests
// for that part are answered from it at once (streamed as it fills). A request for a video nobody asked for starts one.
const inflight = new Map();                                       // id -> { start: 0, buf, got, total, final, done, err, wait, ready, p }
function startFetch(id, u, head) {
  if (inflight.has(id)) return inflight.get(id);
  const H = Math.max(65536, Math.min(HEAD, +head || HEAD));
  const f = { start: 0, buf: null, got: 0, total: 0, final: '', done: false, err: false, wait: [] }; let ready;
  f.ready = new Promise(r => { ready = r; }); inflight.set(id, f);
  f.p = (async () => {
    const t0 = Date.now();
    try {
      const r = await fetch(u, { mode: 'cors', credentials: 'omit' });
      if (!r.ok || !r.body) throw new Error('status ' + r.status);
      f.total = +(r.headers.get('content-length') || 0); f.final = r.url && r.url !== u ? r.url : '';
      f.buf = new Uint8Array(f.total ? Math.min(H, f.total) : H); f.end = f.buf.byteLength - 1;
      if (f.total) meta.set(id, { total: f.total, final: f.final });
      ready(true);
      const reader = r.body.getReader();
      while (f.got < f.buf.byteLength) { const { done, value } = await reader.read(); if (done) break;
        const n = Math.min(value.byteLength, f.buf.byteLength - f.got); f.buf.set(value.subarray(0, n), f.got); f.got += n; wake(f.wait); }
      try { reader.cancel(); } catch (e) {}
      const buf = f.buf.slice(0, f.got), m = { total: f.total || buf.byteLength, final: f.final };
      const c = await caches.open(CACHE);
      await c.put(keyOf(id), new Response(buf, { headers: { 'content-type': 'video/mp4', 'x-total': String(m.total), 'x-final': m.final, 'x-at': String(Date.now()) } }));
      meta.set(id, m); remember(id, buf);
      if (nStored < 0) nStored = (await c.keys()).length; else nStored++;
      const keys = nStored > KEEP ? await c.keys() : []; if (keys.length) nStored = Math.min(keys.length, KEEP);
      for (let i = 0; i < keys.length - KEEP; i++) { await c.delete(keys[i]); const k = decodeURIComponent(keys[i].url.split('/__start/')[1] || ''); meta.delete(k); mem.delete(k); tell({ op: 'dropped', id: k }); }   // v52: the app is told
      return { ms: Date.now() - t0, bytes: buf.byteLength, total: m.total };
    } catch (e) { f.err = true; ready(false); throw e; }
    finally { f.done = true; wake(f.wait); inflight.delete(id); }
  })();
  return f;
}
function fetchStart(id, u, head) { return startFetch(id, u, head).p; }
async function tell(msg) { for (const c of await self.clients.matchAll({ includeUncontrolled: true })) c.postMessage(msg); }
function pump() {
  while (busy < LANES && queue.length) {
    const { id, u, head } = queue.shift(); busy++;
    (async () => {
      try { if (!(await stored(id))) { const x = await fetchStart(id, u, head); tell({ op: 'stored', id, ms: x.ms, total: x.total }); } else tell({ op: 'stored', id, ms: 0 }); }
      catch (e) { tell({ op: 'failed', id, err: String(e).slice(0, 80) }); }
      finally { busy--; pump(); }
    })();
  }
}
self.addEventListener('message', (e) => {
  const d = e.data || {};
  if (d.op === 'prepare') { queue = (d.items || []).filter(x => x && x.id && x.u); pump(); }       // a new list replaces the old one: videos passed by are dropped
  else if (d.op === 'focus') { focusIds = (d.items || []).filter(x => x && x.id).map(x => String(x.id)); tailTidy();                               // v67: what is on screen / next; the rest may be cancelled
    (d.items || []).forEach(x => x && x.id && x.u && stored(x.id).then(s => tailFrom(x.id, x.u, s ? s.buf.byteLength : HEAD)).catch(() => {})); }   // v53: from where its start ends
  // v64: fill = keep the start of every video. The APP paces it (a few at a time, never while a video feed is open) and
  // sends each one here; this worker only fetches and stores it, and stays alive until it has answered.
  else if (d.op === 'fill') e.waitUntil(Promise.all((d.items || []).filter(x => x && x.id && x.u).map(async ({ id, u, head }) => {
    try { if (await hasStart(id)) tell({ op: 'stored', id, ms: 0, fill: 1 }); else { const x = await fetchStart(id, u, head); tell({ op: 'stored', id, ms: x.ms, total: x.total, bytes: x.bytes, fill: 1 }); } }
    catch (err) { tell({ op: 'failed', id, err: String(err).slice(0, 80), fill: 1 }); } })))
  else if (d.op === 'lab') { labHold = Math.max(0, Math.min(8000, +d.hold || 0)); shape = d.shape === 'one' || d.shape === 'overlap' ? d.shape : ''; }
  else if (d.op === 'page') { const src = e.source, last = pageLast;                                                                             // v90: the page asks how it was answered, and has a copy of itself kept if none is
    e.waitUntil(pageSeed(+d.v || 0).then(() => pageKept(false)).then(k => src && src.postMessage({ op: 'page', kept: k ? k.v : 0, last, version: VERSION })).catch(() => {})); }
  else if (d.op === 'list') storedIds().then(ids => e.source && e.source.postMessage({ op: 'list', ids, version: VERSION }));
  else if (d.op === 'forget') caches.open(CACHE).then(c => Promise.all((d.ids || []).map(id => { mem.delete(id); meta.delete(id); return c.delete(keyOf(id)); }))).then(() => { nStored = -1; return storedIds(); }).then(ids => e.source && e.source.postMessage({ op: 'list', ids, version: VERSION }));   // v58: phone tests that must start cold
  else if (d.op === 'clear') caches.delete(CACHE).then(() => { mem.clear(); meta.clear(); nStored = -1; e.source && e.source.postMessage({ op: 'list', ids: [], version: VERSION }); });
});

async function sizeOf(u) {
  const ac = new AbortController(); const r = await fetch(u, { mode: 'cors', credentials: 'omit', signal: ac.signal });
  const total = +(r.headers.get('content-length') || 0); const fin = r.url && r.url !== u ? r.url : ''; try { ac.abort(); } catch (e) {} return { total, final: fin };
}
async function info(id, u) {                                       // total size and final address, from the stored start or TikTok
  const s = await stored(id); if (s) return s;
  if (meta.has(id)) return { buf: new Uint8Array(0), ...meta.get(id) };
  const x = await sizeOf(u); meta.set(id, x); return { buf: new Uint8Array(0), ...x };
}
// the rest of a video from `start`: one request, kept as it arrives; requests inside it wait for their bytes
// v67 (iPhone, Dec 4 night, Ian's case with every start stored: 12 videos in a row sat on their first frame, their stored
// start loaded but the rest never arriving, while the page's own request to TikTok was answered in under a second). A
// download of the rest (up to 3 MB) used to run to its end even after the video was swiped past, and TikTok's video
// server takes few connections at once, so in a burst over large videos the new ones queued behind the old. Now: a
// download nobody reads any more (and the app is not focused on) is cancelled; at most TAILMAX run at once, the videos
// on screen / next first; and the app is told how long each took to bring its first bytes ('tail').
async function tailFrom(id, u, start) {
  const old = tails.get(id); if (old && !old.err && start >= old.start && start <= old.start + old.got + 262144) return old;
  const s = await info(id, u); if (!s.total || start >= s.total) return null;
  const t = { id, u, final: s.final, start, end: Math.min(s.total, start + TAIL) - 1, buf: new Uint8Array(Math.min(s.total, start + TAIL) - start), got: 0, done: false, err: false, wait: [],
    users: 0, on: false, cut: false, ac: null, t0: Date.now() };
  tails.delete(id); tails.set(id, t); live.add(t);
  while (tails.size > 8) { const k = tails.keys().next().value, x = tails.get(k); tails.delete(k); if (x && !x.users) tailCut(x); }
  tailQ.push(t); tailPump();
  return t;
}
const TAILMAX = 4, live = new Set(); let tailQ = [], focusIds = [];
// v69, for phone tests only (op 'lab'; back to 0 / '' when the test ends or the worker restarts): `labHold` delays the
// rest of every video by that many ms (a slow TikTok on demand); `shape` = how a stored start and the rest are handed
// to the player: '' = two answers (the stored part, then the rest when asked: as released), 'overlap' = the second
// answer begins with the last 128 KB of the stored part, 'one' = a single answer, the stored part then the rest.
let labHold = 0, shape = '';
const tailsOn = () => { let n = 0; for (const x of live) if (x.on && !x.done) n++; return n; };
function tailPump() {
  for (;;) {
    let i = tailQ.findIndex(t => focusIds.includes(t.id)); const focused = i >= 0; if (i < 0) i = 0;
    const t = tailQ[i]; if (!t) return;
    const n = tailsOn(); if (n >= TAILMAX + (focused ? 2 : 0)) return;
    tailQ.splice(i, 1); tailRun(t, n);
  }
}
function tailRun(t, busyN) {
  t.on = true; t.ac = new AbortController(); const waited = Date.now() - t.t0;
  (async () => {
    if (labHold) { await new Promise(r => setTimeout(r, labHold)); if (t.cut) throw new Error('cut'); }
    let r = null, via = 'same server'; const o = { mode: 'cors', credentials: 'omit', headers: { Range: `bytes=${t.start}-${t.end}` }, signal: t.ac.signal };
    if (t.final) { try { r = await fetch(t.final, o); if (r.status !== 206) r = null; } catch (e) { if (t.cut) throw e; r = null; } }
    if (!r) { via = 'link'; r = await fetch(t.u, o); }
    if (r.status !== 206 || !r.body) throw new Error('status ' + r.status);
    const rd = r.body.getReader(); let first = true;
    for (;;) { const { done, value } = await rd.read(); if (done) break;
      if (first) { first = false; tell({ op: 'tail', id: t.id, ms: Date.now() - t.t0, waited, via, busy: busyN }); }
      const n = Math.min(value.byteLength, t.buf.byteLength - t.got); if (n > 0) { t.buf.set(value.subarray(0, n), t.got); t.got += n; } wake(t.wait); if (t.got >= t.buf.byteLength) break; }
    try { rd.cancel(); } catch (e) {}
  })().catch((e) => { t.err = true; if (!t.cut) tell({ op: 'tail', id: t.id, ms: Date.now() - t.t0, waited, err: String(e).slice(0, 60), busy: busyN }); })
     .finally(() => { t.done = true; live.delete(t); wake(t.wait); tailPump(); });
}
function tailCut(t) {                                               // nobody wants it any more
  if (t.done || t.cut) return; t.cut = true; t.err = true; if (tails.get(t.id) === t) tails.delete(t.id);
  const i = tailQ.indexOf(t);
  if (i >= 0) { tailQ.splice(i, 1); t.done = true; live.delete(t); wake(t.wait); }
  else { try { t.ac && t.ac.abort(); } catch (e) {} }
}
function tailTidy() { const now = Date.now(); for (const t of [...live]) if (!t.users && !focusIds.includes(t.id) && now - t.t0 > 400) tailCut(t); tailPump(); }
// v60 (phone, Dec 2): a player that stops reading (swiped away) cancels its stream; its waiting callback then threw
// inside the download loop ('ReadableStreamDefaultController is not in a state where chunk can be enqueued') and the
// whole stored start failed (and, twice, was never asked for again). A cancelled stream now stops listening, and
// waiters are called so that one failing can never break the download.
function streamTail(t, a, end) {                                    // bytes a..end (inside t) as they arrive
  let pos = a, gone = false; const tail = 'users' in t;            // v67: a rest-of-video download counts its readers (a start being stored does not)
  const leave = () => { if (gone) return; gone = true; if (tail) { t.users--; setTimeout(tailTidy, 500); } };
  if (tail) t.users++;
  return new ReadableStream({ pull(ctrl) { return new Promise((res) => {
    const go = () => { if (gone) { res(); return; } const have = t.start + t.got;
      try {
        if (pos < have) { const stop = Math.min(have, end + 1); ctrl.enqueue(t.buf.slice(pos - t.start, stop - t.start)); pos = stop; if (pos > end) { ctrl.close(); leave(); } res(); return; }
        if (t.err || t.done) { ctrl.error(new Error('tail ended')); leave(); res(); return; }
      } catch (e) { leave(); res(); return; }
      t.wait.push(go); };
    go(); }); }, cancel() { leave(); } });
}
function joined(first, rest) {                                       // `first` (bytes already here), then the stream `rest`
  let rd = null;
  return new ReadableStream({ start(ctrl) { if (first.byteLength) ctrl.enqueue(first); },
    pull(ctrl) { if (!rd) rd = rest.getReader(); return rd.read().then(({ done, value }) => { if (done) ctrl.close(); else ctrl.enqueue(value); }, (e) => { try { ctrl.error(e); } catch (x) {} }); },
    cancel() { try { if (rd) rd.cancel(); else rest.cancel(); } catch (e) {} } });
}
function wake(w) { w.splice(0).forEach(g => { try { g(); } catch (e) {} }); }
const hdr = (a, end, total) => ({ 'Content-Type': 'video/mp4', 'Content-Range': `bytes ${a}-${end}/${total}`, 'Content-Length': String(end - a + 1), 'Accept-Ranges': 'bytes' });
async function fromNet(u, final, a, b, total) {
  let r = null;
  if (final) { try { r = await fetch(final, { mode: 'cors', credentials: 'omit', headers: { Range: `bytes=${a}-${b}` } }); if (r.status !== 206) r = null; } catch (e) { r = null; } }
  if (!r) r = await fetch(u, { mode: 'cors', credentials: 'omit', headers: { Range: `bytes=${a}-${b}` } });
  if (r.status !== 206) return Response.error();                   // a whole file from byte 0 cannot stand in for a later range
  const len = +(r.headers.get('content-length') || (b - a + 1));
  return new Response(r.body, { status: 206, headers: hdr(a, a + len - 1, total) });
}
// v90 (Dec 10 2026): THE APP'S OWN PAGE. Ian's phone logged 'app opened, v74' just before 'app opened, v89' on four
// returns to the native app (Dec 7 twice, Dec 9, Dec 10). WebKit's own cache still holds the FIRST copy of the page it
// ever fetched (v74 on the phone; v65, of Dec 4, in the simulator's cache folder; why the record is never replaced is
// not known), and when iOS has dropped the page in the background the app is restored from that copy without asking the
// site. With a connection the old page updates itself half a second later; without one it would stay, and a fresh
// start without a connection has no page at all, although every video is on the phone.
// So this worker now answers for the page (the scope's own address and index.html, any query). It asks the site, past
// every cache, and keeps the newest copy it has ever received (cache 'page-v1'). The kept copy is the answer when the
// site does not answer within PAGEWAIT, fails, answers with something that is not the app (a Wi-Fi sign-in page) or
// with an older version. Nothing kept yet: the site's answer, as before. Any error in here: the request goes on untouched.
const PAGES = 'page-v1', PAGEWAIT = 1500;
const SCOPEPATH = new URL(self.registration.scope).pathname;
const pageKey = () => new Request(self.registration.scope + '__page');
const html = (buf) => new Response(buf, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
let pageLast = null;                                              // how the latest page request was answered (the page asks: op 'page')
async function pageKept(body) {
  const c = await caches.open(PAGES), r = await c.match(pageKey()); if (!r) return null;
  return { v: +r.headers.get('x-v') || 0, at: +r.headers.get('x-at') || 0, buf: body ? await r.arrayBuffer() : null };
}
async function pageFromSite(u) {                                  // the site's copy; kept when it is the app and newer than the kept one
  const r = await fetch(u, { cache: 'no-store', credentials: 'same-origin' });
  if (!r.ok) throw new Error('it answered with status ' + r.status);
  const buf = await r.arrayBuffer(), m = /APP_VERSION = (\d+)/.exec(new TextDecoder().decode(buf)), v = m ? +m[1] : 0;
  if (!v) throw new Error('what answered was not the app');
  const k = await pageKept(false);
  if (!k || v > k.v) { const c = await caches.open(PAGES);
    await c.put(pageKey(), new Response(buf.slice(0), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'x-v': String(v), 'x-at': String(Date.now()) } })); }
  return { v, buf };
}
let seeding = null;                                               // keep a copy now if none (or an older one than the page that asks) is kept; one request at a time
function pageSeed(v) { return seeding || (seeding = pageKept(false).then(k => (k && k.v >= v) ? null : pageFromSite(self.registration.scope)).catch(() => null).then(() => { seeding = null; })); }
async function page(e) {
  const t0 = Date.now(), ms = () => Date.now() - t0;
  let kept = null; try { kept = await pageKept(true); } catch (x) {}
  const site = pageFromSite(e.request.url);
  if (!kept) { const s = await site; pageLast = { from: 'site', v: s.v, ms: ms(), at: Date.now() }; return html(s.buf); }
  e.waitUntil(site.catch(() => {}));                              // a late answer is still kept
  let timer; const late = new Promise(r => { timer = setTimeout(() => r(null), PAGEWAIT); });
  const got = await Promise.race([site.then(s => s, (x) => ({ err: String((x && x.message) || x).slice(0, 80) })), late]); clearTimeout(timer);
  const why = !got ? 'the site did not answer within ' + PAGEWAIT + ' ms' : got.err ? (/^(it|what) /.test(got.err) ? got.err : 'the site could not be reached (' + got.err + ')') : got.v < kept.v ? 'the site answered with the older v' + got.v : '';
  if (why) { pageLast = { from: 'kept', v: kept.v, why, ms: ms(), at: Date.now() }; return html(kept.buf); }
  pageLast = { from: 'site', v: got.v, ms: ms(), at: Date.now() }; return html(got.buf);
}
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;                  // not ours: untouched
  if (e.request.mode === 'navigate' && e.request.method === 'GET' && (url.pathname === SCOPEPATH || url.pathname === SCOPEPATH + 'index.html')) {
    e.respondWith(page(e).catch(() => fetch(e.request))); return; }
  if (url.pathname !== new URL('v', self.registration.scope).pathname) return;   // not ours: untouched
  const id = url.searchParams.get('id') || '', u = url.searchParams.get('u') || '';
  const m = /bytes=(\d+)-(\d*)/.exec(e.request.headers.get('range') || '');
  e.respondWith((async () => {
    const a0 = m ? +m[1] : 0;
    if (a0 < HEAD && id && u) {                                     // v58: the start, from the store, or shared while it downloads
      let f = inflight.get(id);
      if (!f && !(await stored(id))) { const q = queue.findIndex(x => x.id === id), head = q >= 0 ? queue[q].head : 0; if (q >= 0) queue.splice(q, 1);
        f = startFetch(id, u, head); f.p.then(x => tell({ op: 'stored', id, ms: x.ms, total: x.total }), (err) => tell({ op: 'failed', id, err: String(err).slice(0, 80) })); }
      if (f && await f.ready && !f.err && a0 < f.buf.byteLength) {
        const total = f.total || f.buf.byteLength, b = m && m[2] ? Math.min(+m[2], total - 1) : total - 1, end = Math.min(b, f.buf.byteLength - 1);
        return new Response(streamTail(f, a0, end), { status: 206, headers: hdr(a0, end, total) }); }
    }
    const s = await info(id, u); if (!s.total) return fromNet(u, '', m ? +m[1] : 0, m && m[2] ? +m[2] : 0, 0);
    const a = m ? +m[1] : 0, b = m && m[2] ? Math.min(+m[2], s.total - 1) : s.total - 1;
    if (a < s.buf.byteLength) {
      const S = s.buf.byteLength, cut = S >= s.total ? S : shape === 'one' ? 0 : shape === 'overlap' ? Math.max(0, S - 131072) : S;   // from `cut` on, the stored part and the rest go out as one answer
      if (a >= cut && S < s.total && b >= S) { const t = await tailFrom(id, u, S);
        if (t && !t.err) { const end = Math.min(b, t.end); return new Response(joined(s.buf.slice(a), streamTail(t, S, end)), { status: 206, headers: hdr(a, end, s.total) }); } }
      const end = Math.min(b, (a < cut ? cut : S) - 1); return new Response(s.buf.slice(a, end + 1), { status: 206, headers: hdr(a, end, s.total) }); }
    const t = await tailFrom(id, u, a);
    if (t && !t.err && a >= t.start && a <= t.end) { const end = Math.min(b, t.end); return new Response(streamTail(t, a, end), { status: 206, headers: hdr(a, end, s.total) }); }
    return fromNet(u, s.final, a, b, s.total);
  })());
});
