# failover-fetch

`fetch` with a fallback base URL. It notices when a connection silently stops
delivering data, switches to the fallback, and remembers the choice.

Some networks do not fail a connection to a host they restrict: there is no
error and no reset — the bytes just stop coming. A plain `fetch` then waits
forever, and `onerror` never fires. `failover-fetch` watches the gaps between
bytes instead of the total time, so a slow but moving response is fine and a
frozen one is caught within seconds.

No dependencies, ~150 lines, browsers and Node 20+.

## Usage

```js
import { failover } from 'failover-fetch';

const api = failover({
  primary: 'https://api.example.com',
  fallback: 'https://api-backup.example.net',
  key: 'api', // storage key for the remembered choice
});

const res = await api.fetch('/v1/items');        // GET: repeated on the fallback if it stalls
await api.fetch('/v1/events', { method: 'POST', body }, { retry: true }); // safe to repeat
```

### Before a long-lived connection

A WebSocket or a long session is better placed on a working path up front than
moved in the middle. `check()` downloads a probe from both bases at once and
settles on the first that delivers it in full:

```js
await api.check('/probe');                  // the probe should be large, e.g. 32 KB
const ws = new WebSocket(api.url('/play').replace(/^http/, 'ws'));
```

## Behaviour

- **Stall** = no new byte for `idleTimeout` ms (default 4000), while waiting for
  the headers or reading the body. Other errors (offline, DNS, HTTP 5xx) are
  passed through as they are — they are not a reason to switch.
- On a stall the client switches to the other base and remembers it for
  `remember` ms (default 24 h). After that it tries the primary again.
- **Only safe requests are repeated** (`GET`, `HEAD`, `OPTIONS`). An unsafe one
  may have reached the server before the response froze, so it is not repeated
  unless you pass `{ retry: true }` — do that only when the server deduplicates.
  The switch happens either way, so the next request goes to the fallback.
- The response body is **buffered** before it is returned, so the idle timer can
  guard it. Meant for API calls, not for streaming large downloads.
- The choice is kept in `localStorage` (keys prefixed with `failover:`). Where it
  is unavailable — private mode, sandboxed iframes — it lives in memory for the
  page. Pass `storage: { get(key), set(key, value) }` to use another store, e.g.
  a platform SDK's storage.
- An `AbortSignal` passed in `init` still aborts the request.

## API

`failover(options)` returns a client.

| Option | Default | |
|---|---|---|
| `primary` | — | base URL used by default |
| `fallback` | — | base URL used when the primary stalls |
| `key` | — | storage key for the remembered choice |
| `idleTimeout` | `4000` | ms without a new byte that count as a stall |
| `remember` | `86400000` | ms to keep the fallback before trying the primary again |
| `start` | remembered choice | `'primary'` or `'fallback'` to override it |
| `storage` | `localStorage`, then memory | `{ get(key), set(key, value) }` |
| `fetch` | `globalThis.fetch` | for tests or a custom transport |

| Client | |
|---|---|
| `fetch(path, init?, { retry? })` | `fetch` on the current base with stall detection and failover |
| `check(probePath)` | race both bases on a probe, switch to the first complete one; returns the base |
| `url(path)` | absolute URL on the current base |
| `base` | current base URL |
| `reset()` | forget the choice, go back to the primary |
| `StallError` | the error thrown for a stall (exported) |

## License

MIT
