// failover-fetch — a primary and a fallback base URL for the same service.
// Requests go to the current one; a request that stops receiving bytes for
// `idleTimeout` ms is treated as stalled, the client switches to the other
// base and remembers it for `remember` ms. No dependencies.

const DAY = 24 * 60 * 60 * 1000;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export class StallError extends Error {
  constructor(url, idleTimeout) {
    super(`no data from ${url} for ${idleTimeout} ms`);
    this.name = 'StallError';
    this.url = url;
  }
}

/**
 * @param {object} o
 * @param {string} o.primary   base URL used by default, e.g. "https://api.example.com"
 * @param {string} o.fallback  base URL used when the primary stalls
 * @param {string} o.key       storage key for the remembered choice
 * @param {number} [o.idleTimeout=4000]  ms without a new byte that counts as a stall
 * @param {number} [o.remember=86400000] ms to keep using the fallback before trying the primary again
 * @param {'primary'|'fallback'} [o.start] skip the remembered choice and start here
 * @param {{get(k: string): any, set(k: string, v: any): void}} [o.storage] defaults to localStorage, then memory
 * @param {typeof fetch} [o.fetch] defaults to globalThis.fetch
 */
export function failover(o) {
  const { primary, fallback, key } = o;
  if (!primary || !fallback || !key) throw new TypeError('primary, fallback and key are required');
  const idleTimeout = o.idleTimeout ?? 4000;
  const remember = o.remember ?? DAY;
  const storage = o.storage ?? defaultStorage();
  const doFetch = o.fetch ?? ((...a) => globalThis.fetch(...a));

  let base = o.start === 'fallback' ? fallback : o.start === 'primary' ? primary : recalled();

  function recalled() {
    let v;
    try { v = storage.get(key); } catch { v = null; }
    if (v && (v.base === primary || v.base === fallback) && Date.now() - v.at < remember) return v.base;
    return primary;
  }

  function use(next) {
    base = next;
    try { storage.set(key, { base: next, at: Date.now() }); } catch { /* storage may be unavailable */ }
  }

  // The whole exchange, body included, is guarded by the idle timer: a stall
  // often comes after the headers. The body is buffered, so this is meant for
  // API calls, not for streaming large downloads.
  async function idleFetch(url, init = {}) {
    const ctl = new AbortController();
    const outer = init.signal;
    let reader = null;
    const onOuterAbort = () => { ctl.abort(outer.reason); reader?.cancel().catch(() => {}); };
    if (outer) {
      if (outer.aborted) throw outer.reason;
      outer.addEventListener('abort', onOuterAbort, { once: true });
    }
    let stalled = false;
    let timer;
    // Cancel the body read explicitly: not every fetch implementation ends a
    // pending read on abort, and a stalled read would hang forever.
    const stop = () => { ctl.abort(); reader?.cancel().catch(() => {}); };
    const kick = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { stalled = true; stop(); }, idleTimeout);
    };
    try {
      kick();
      const res = await doFetch(url, { ...init, signal: ctl.signal });
      const chunks = [];
      if (res.body) {
        reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          // A cancelled read ends as done — it is a cut, not a complete body.
          if (ctl.signal.aborted) break;
          if (done) break;
          chunks.push(value);
          kick();
        }
      }
      if (ctl.signal.aborted) throw stalled ? new StallError(url, idleTimeout) : outer?.reason ?? new Error('aborted');
      return new Response(chunks.length ? new Blob(chunks) : null, {
        status: res.status, statusText: res.statusText, headers: res.headers,
      });
    } catch (e) {
      if (stalled) throw new StallError(url, idleTimeout);
      throw e;
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuterAbort);
    }
  }

  return {
    /** Current base URL. */
    get base() { return base; },

    /** Absolute URL on the current base, e.g. for a WebSocket after check(). */
    url: (path = '') => base + path,

    /**
     * fetch on the current base. On a stall: switch to the other base,
     * remember it, and — for safe methods, or with { retry: true } — repeat
     * the request there. Unsafe requests are not repeated: the first one may
     * have reached the server.
     */
    async fetch(path, init = {}, { retry } = {}) {
      const from = base;
      try {
        return await idleFetch(from + path, init);
      } catch (e) {
        if (!(e instanceof StallError)) throw e;
        const other = from === primary ? fallback : primary;
        use(other);
        const safe = SAFE_METHODS.has(String(init.method ?? 'GET').toUpperCase());
        if (!(retry ?? safe)) throw e;
        return idleFetch(other + path, init);
      }
    },

    /**
     * Before a long-lived or heavy step: fetch `probePath` from both bases at
     * once and switch to whichever delivers the whole body first. Make the
     * probe large enough to cross whatever limit stalls the connection.
     */
    async check(probePath) {
      const attempt = (b) => idleFetch(b + probePath, { cache: 'no-store' }).then((r) => {
        if (!r.ok) throw new Error(`${b}${probePath}: HTTP ${r.status}`);
        return b;
      });
      const winner = await Promise.any([attempt(primary), attempt(fallback)]);
      if (winner !== base) use(winner);
      return base;
    },

    /** Forget the remembered choice and go back to the primary. */
    reset() { use(primary); },
  };
}

function defaultStorage() {
  const memory = new Map();
  let ls = null;
  try {
    ls = globalThis.localStorage ?? null;
    ls?.getItem('');
  } catch { ls = null; }
  return {
    get(k) {
      if (ls) {
        try { const s = ls.getItem(`failover:${k}`); return s ? JSON.parse(s) : null; } catch { /* fall through */ }
      }
      return memory.get(k) ?? null;
    },
    set(k, v) {
      memory.set(k, v);
      if (ls) { try { ls.setItem(`failover:${k}`, JSON.stringify(v)); } catch { /* quota, privacy mode */ } }
    },
  };
}
