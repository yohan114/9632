'use strict';

/**
 * WorkshopOne Global Mutation & Idempotency Helper (Phase 4)
 *
 * Provides `window.apiMutate(path, opts)` and `window.WOFetchIdempotency`:
 *  - RFC-4122 UUIDv4 `Idempotency-Key` generation per logical mutation action.
 *  - In-flight deduplication by logical action key so rapid double-clicks share a
 *    single network request instead of double-posting or throwing spurious 409s.
 *  - Optional button/control busy lock (`opts.button` / `opts.disableEl`).
 *  - Bounded automatic retry on network failure, AbortController timeout, or 502/503/504
 *    reusing the EXACT same `Idempotency-Key`.
 *  - 5-minute retry-key retention after transport/timeout failure so a manual user retry
 *    of the same payload also reuses the exact same `Idempotency-Key`; cleared immediately
 *    on 2xx/3xx or terminal 4xx responses.
 */
(function (global) {
  const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  const DEFAULT_TIMEOUT_MS = 30000;
  const DEFAULT_RETRIES = 1;
  const DEFAULT_RETRY_DELAY_MS = 600;
  const RETRY_KEY_TTL_MS = 5 * 60 * 1000;

  const inFlight = new Map();
  const retryKeys = new Map();
  let customExecutor = null;

  function generateIdempotencyKey() {
    try {
      if (global.crypto && typeof global.crypto.randomUUID === 'function') {
        return global.crypto.randomUUID();
      }
      if (global.crypto && typeof global.crypto.getRandomValues === 'function') {
        const bytes = new Uint8Array(16);
        global.crypto.getRandomValues(bytes);
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      }
    } catch (_) {}
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  function stableSerialize(value, seen) {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    const t = typeof value;
    if (t === 'string' || t === 'number' || t === 'boolean') return JSON.stringify(value);
    if (t !== 'object') return JSON.stringify(String(value));
    if (value instanceof Date) return JSON.stringify(value.toISOString());
    if (typeof FormData !== 'undefined' && value instanceof FormData) {
      const entries = [];
      value.forEach((v, k) => {
        if (typeof File !== 'undefined' && v instanceof File) {
          entries.push([k, `file:${v.name}:${v.size}:${v.lastModified}`]);
        } else if (typeof Blob !== 'undefined' && v instanceof Blob) {
          entries.push([k, `blob:${v.size}:${v.type}`]);
        } else {
          entries.push([k, String(v)]);
        }
      });
      entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)));
      return 'FormData:' + JSON.stringify(entries);
    }
    if (typeof Blob !== 'undefined' && value instanceof Blob) {
      const name = typeof value.name === 'string' ? value.name : '';
      return `Blob:${name}:${value.size}:${value.type}`;
    }
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      return `Bytes:${value.byteLength}`;
    }
    const visited = seen || new WeakSet();
    if (visited.has(value)) return '"[Circular]"';
    visited.add(value);
    if (Array.isArray(value)) {
      return '[' + value.map((item) => stableSerialize(item, visited)).join(',') + ']';
    }
    const keys = Object.keys(value).sort();
    return '{' + keys.map((k) => `${JSON.stringify(k)}:${stableSerialize(value[k], visited)}`).join(',') + '}';
  }

  function buildActionKey(method, path, body) {
    const m = String(method || 'POST').toUpperCase();
    const p = String(path || '');
    return `${m} ${p}::${stableSerialize(body)}`;
  }

  function pruneRetryKeys(now) {
    for (const [k, entry] of retryKeys.entries()) {
      if (!entry || entry.expiresAt <= now) retryKeys.delete(k);
    }
  }

  function extractExplicitKey(opts) {
    if (!opts) return '';
    if (opts.idempotencyKey && String(opts.idempotencyKey).trim()) {
      return String(opts.idempotencyKey).trim();
    }
    const h = opts.headers;
    if (!h) return '';
    if (typeof Headers !== 'undefined' && h instanceof Headers) {
      return String(h.get('Idempotency-Key') || h.get('idempotency-key') || '').trim();
    }
    for (const k of Object.keys(h)) {
      if (k.toLowerCase() === 'idempotency-key' && h[k]) return String(h[k]).trim();
    }
    return '';
  }

  function isRetryableTransportError(err, externalSignal) {
    if (!err) return false;
    if (externalSignal && externalSignal.aborted) return false;
    if (err._woTimeout === true) return true;
    if (err.name === 'AbortError') return true;
    if (err.name === 'TypeError') return true;
    if (err.status === 502 || err.status === 503 || err.status === 504) return true;
    return false;
  }

  function isPendingIdempotencyConflict(err) {
    return Boolean(err && err.status === 409 && err.data && err.data.idempotency_key);
  }

  function normalizeButtons(target) {
    if (!target) return [];
    if (Array.isArray(target)) return target.filter(Boolean);
    if (typeof target.length === 'number' && typeof target !== 'string' && !target.tagName) {
      return Array.from(target).filter(Boolean);
    }
    return [target];
  }

  function lockButtons(target) {
    const els = normalizeButtons(target);
    const prev = els.map((el) => ({
      el,
      disabled: Boolean(el.disabled),
      ariaBusy: typeof el.getAttribute === 'function' ? el.getAttribute('aria-busy') : null,
    }));
    for (const { el } of prev) {
      try {
        el.disabled = true;
        if (typeof el.setAttribute === 'function') el.setAttribute('aria-busy', 'true');
      } catch (_) {}
    }
    return () => {
      for (const { el, disabled, ariaBusy } of prev) {
        try {
          el.disabled = disabled;
          if (typeof el.removeAttribute === 'function') {
            if (ariaBusy == null) el.removeAttribute('aria-busy');
            else el.setAttribute('aria-busy', ariaBusy);
          }
        } catch (_) {}
      }
    };
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function isBinaryBody(body, rawBody) {
    if (rawBody === true) return true;
    if (typeof FormData !== 'undefined' && body instanceof FormData) return true;
    if (typeof Blob !== 'undefined' && body instanceof Blob) return true;
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return true;
    return false;
  }

  async function defaultExecutor(ctx) {
    const { path, opts, method, idempotencyKey, signal } = ctx;
    const baseUrl = String(global.WORKSHOPONE_API_BASE || '').replace(/\/+$/, '');
    const fullUrl = /^https?:\/\//i.test(path)
      ? path
      : (baseUrl + (path.startsWith('/api/') || path === '/api' ? path : '/api' + (path.startsWith('/') ? path : '/' + path)));
    const binary = isBinaryBody(opts.body, opts.rawBody);
    const headers = {
      ...(opts.body && !binary ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {}),
    };
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const res = await global.fetch(fullUrl, {
      method,
      headers,
      body: opts.body === undefined ? undefined : (binary || typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)),
      credentials: opts.credentials || 'include',
      signal,
    });
    if (res.status === 204) return null;
    const ct = res.headers && typeof res.headers.get === 'function' ? (res.headers.get('content-type') || '') : '';
    const data = ct.includes('json') ? await res.json() : await res.text();
    if (!res.ok) {
      const e = new Error((data && typeof data === 'object' && data.error) || res.statusText || `HTTP ${res.status}`);
      e.status = res.status;
      e.data = data;
      throw e;
    }
    return data;
  }

  function setExecutor(fn) {
    customExecutor = typeof fn === 'function' ? fn : null;
  }

  function apiMutate(path, opts) {
    const options = opts && typeof opts === 'object' ? opts : {};
    const method = String(options.method || 'POST').toUpperCase();
    if (!MUTATING_METHODS.has(method)) {
      const exec = customExecutor || defaultExecutor;
      return exec({ path, opts: options, method, idempotencyKey: null, signal: options.signal, attempt: 0 });
    }

    const dedupe = options.dedupe !== false;
    const actionKey = options.actionKey || buildActionKey(method, path, options.body);
    if (dedupe && inFlight.has(actionKey)) {
      return inFlight.get(actionKey).promise;
    }

    const now = Date.now();
    pruneRetryKeys(now);
    const explicitKey = extractExplicitKey(options);
    const cachedRetry = !explicitKey ? retryKeys.get(actionKey) : null;
    const key = explicitKey || (cachedRetry && cachedRetry.expiresAt > now ? cachedRetry.key : generateIdempotencyKey());
    retryKeys.set(actionKey, { key, expiresAt: now + RETRY_KEY_TTL_MS });

    const maxRetries = options.retries !== undefined ? Math.max(0, Number(options.retries) || 0) : DEFAULT_RETRIES;
    const retryDelayMs = options.retryDelayMs !== undefined ? Math.max(0, Number(options.retryDelayMs) || 0) : DEFAULT_RETRY_DELAY_MS;
    const timeoutMs = options.timeoutMs !== undefined ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
    const unlockButtons = lockButtons(options.button || options.disableEl);
    const exec = customExecutor || defaultExecutor;

    const promise = (async () => {
      try {
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
          let ctrl = null;
          let timer = null;
          let timedOut = false;
          let signal = options.signal;

          if (!signal && timeoutMs > 0 && typeof AbortController === 'function') {
            ctrl = new AbortController();
            signal = ctrl.signal;
            timer = setTimeout(() => {
              timedOut = true;
              try { ctrl.abort(); } catch (_) {}
            }, timeoutMs);
          }

          try {
            const result = await exec({
              path,
              opts: options,
              method,
              idempotencyKey: key,
              signal,
              attempt,
            });
            retryKeys.delete(actionKey);
            return result;
          } catch (err) {
            if (timedOut && err && typeof err === 'object') {
              err._woTimeout = true;
            }
            const retryable = isRetryableTransportError(err, options.signal);
            if (retryable && attempt < maxRetries) {
              if (retryDelayMs > 0) await sleep(retryDelayMs * (attempt + 1));
              continue;
            }
            if (retryable || isPendingIdempotencyConflict(err)) {
              // Keep key cached so a manual user retry of the same action reuses it.
              retryKeys.set(actionKey, { key, expiresAt: Date.now() + RETRY_KEY_TTL_MS });
            } else {
              retryKeys.delete(actionKey);
            }
            throw err;
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
      } finally {
        inFlight.delete(actionKey);
        unlockButtons();
      }
    })();

    if (dedupe) {
      inFlight.set(actionKey, { promise, idempotencyKey: key, startedAt: now });
    }
    return promise;
  }

  function clearRetryKey(actionKey) {
    if (actionKey) retryKeys.delete(actionKey);
    else retryKeys.clear();
  }

  function getInFlightCount() {
    return inFlight.size;
  }

  function getRetryKey(actionKey) {
    const entry = retryKeys.get(actionKey);
    return entry && entry.expiresAt > Date.now() ? entry.key : null;
  }

  const helper = {
    MUTATING_METHODS,
    generateIdempotencyKey,
    buildActionKey,
    apiMutate,
    setExecutor,
    clearRetryKey,
    getInFlightCount,
    getRetryKey,
    isBinaryBody,
  };

  global.WOFetchIdempotency = helper;
  global.apiMutate = apiMutate;
})(typeof window !== 'undefined' ? window : globalThis);
