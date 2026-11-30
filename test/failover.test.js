import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failover, StallError } from '../src/index.js';

const P = 'https://primary.test';
const F = 'https://fallback.test';
const KB = 1024;

// A response that sends `bytes` and then either ends or goes silent (a stall).
function body(bytes, { stallAfter = Infinity } = {}) {
  let sent = 0;
  return new ReadableStream({
    pull(c) {
      if (sent >= Math.min(bytes, stallAfter)) {
        if (sent >= bytes) c.close();
        return new Promise(() => {}); // silence: no more bytes, no error
      }
      const n = Math.min(4 * KB, bytes - sent);
      sent += n;
      c.enqueue(new Uint8Array(n));
    },
  });
}

// Fake network: hosts in `stalls` freeze after 16 KB; every call is logged.
function net({ stalls = [], size = 64 * KB } = {}) {
  const calls = [];
  const fetch = (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET' });
    const stall = stalls.some((h) => url.startsWith(h));
    return new Promise((resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted')));
      resolve(new Response(body(size, { stallAfter: stall ? 16 * KB : Infinity })));
    });
  };
  return { fetch, calls };
}

function memStorage() {
  const m = new Map();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v), m };
}

const opts = (n, extra = {}) => ({ primary: P, fallback: F, key: 'k', idleTimeout: 50, fetch: n.fetch, storage: memStorage(), ...extra });

test('uses the primary while it works', async () => {
  const n = net();
  const s = failover(opts(n));
  const r = await s.fetch('/x');
  assert.equal((await r.arrayBuffer()).byteLength, 64 * KB);
  assert.equal(s.base, P);
  assert.deepEqual(n.calls.map((c) => c.url), [`${P}/x`]);
});

test('a stalled GET switches to the fallback, repeats there and remembers', async () => {
  const n = net({ stalls: [P] });
  const storage = memStorage();
  const s = failover(opts(n, { storage }));
  const r = await s.fetch('/x');
  assert.equal((await r.arrayBuffer()).byteLength, 64 * KB);
  assert.equal(s.base, F);
  assert.deepEqual(n.calls.map((c) => c.url), [`${P}/x`, `${F}/x`]);
  assert.equal(storage.m.get('k').base, F);
  // a new client on the same storage starts on the fallback
  const s2 = failover(opts(n, { storage }));
  assert.equal(s2.base, F);
});

test('a stalled POST switches but is not repeated', async () => {
  const n = net({ stalls: [P] });
  const s = failover(opts(n));
  await assert.rejects(s.fetch('/rooms', { method: 'POST' }), StallError);
  assert.equal(s.base, F);
  assert.equal(n.calls.length, 1);
  // the next call goes to the fallback directly
  await s.fetch('/rooms', { method: 'POST' });
  assert.equal(n.calls[1].url, `${F}/rooms`);
});

test('a POST marked retry: true is repeated', async () => {
  const n = net({ stalls: [P] });
  const s = failover(opts(n));
  await s.fetch('/events', { method: 'POST' }, { retry: true });
  assert.deepEqual(n.calls.map((c) => c.url), [`${P}/events`, `${F}/events`]);
});

test('a slow but moving response is not a stall', async () => {
  let i = 0;
  const slow = () => Promise.resolve(new Response(new ReadableStream({
    async pull(c) {
      if (i++ >= 6) return c.close();
      await new Promise((r) => setTimeout(r, 30)); // under idleTimeout each time, 180 ms in total
      c.enqueue(new Uint8Array(KB));
    },
  })));
  const s = failover({ primary: P, fallback: F, key: 'k', idleTimeout: 50, fetch: slow, storage: memStorage() });
  const r = await s.fetch('/x');
  assert.equal((await r.arrayBuffer()).byteLength, 6 * KB);
  assert.equal(s.base, P);
});

test('the remembered fallback expires and the primary is tried again', async () => {
  const n = net();
  const storage = memStorage();
  storage.set('k', { base: F, at: Date.now() - 2000 });
  assert.equal(failover(opts(n, { storage, remember: 1000 })).base, P);
  assert.equal(failover(opts(n, { storage, remember: 5000 })).base, F);
});

test('check() picks the base that delivers the probe', async () => {
  const n = net({ stalls: [P] });
  const s = failover(opts(n));
  assert.equal(await s.check('/probe'), F);
  assert.equal(s.url('/play'), `${F}/play`);
});

test('check() goes back to the primary when it works again', async () => {
  const n = net();
  const storage = memStorage();
  storage.set('k', { base: F, at: Date.now() });
  const s = failover(opts(n, { storage }));
  assert.equal(s.base, F);
  // both deliver: whichever finishes first wins; with equal fakes that is the primary
  assert.equal(await s.check('/probe'), P);
});

test('errors that are not stalls are passed through untouched', async () => {
  const s = failover({ primary: P, fallback: F, key: 'k', storage: memStorage(), fetch: () => Promise.reject(new TypeError('offline')) });
  await assert.rejects(s.fetch('/x'), TypeError);
  assert.equal(s.base, P);
});

test('an outer AbortSignal still aborts the request', async () => {
  const n = net({ stalls: [P] });
  const s = failover(opts(n, { idleTimeout: 10_000 }));
  const ctl = new AbortController();
  const p = s.fetch('/x', { signal: ctl.signal });
  setTimeout(() => ctl.abort(new Error('user')), 20);
  await assert.rejects(p, /user/);
  assert.equal(s.base, P);
});

test('works without storage (throwing storage falls back to defaults)', async () => {
  const n = net({ stalls: [P] });
  const broken = { get() { throw new Error('denied'); }, set() { throw new Error('denied'); } };
  const s = failover(opts(n, { storage: broken }));
  await s.fetch('/x');
  assert.equal(s.base, F);
});

test('a stall before any response headers is a stall too', async () => {
  const calls = [];
  const fetch = (url, init = {}) => {
    calls.push(url);
    if (url.startsWith(P)) {
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    }
    return Promise.resolve(new Response('ok'));
  };
  const s = failover({ primary: P, fallback: F, key: 'k', idleTimeout: 50, fetch, storage: memStorage() });
  assert.equal(await (await s.fetch('/x')).text(), 'ok');
  assert.deepEqual(calls, [`${P}/x`, `${F}/x`]);
});
