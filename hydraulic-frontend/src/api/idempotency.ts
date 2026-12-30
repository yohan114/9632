/**
 * Shared mutation idempotency, in-flight deduplication, and network-timeout retry engine
 * for the Hydraulic TypeScript frontend (`apiRequest` / `workshopRequest`).
 */

export const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_RETRIES = 1;
const DEFAULT_RETRY_DELAY_MS = 600;
const RETRY_KEY_TTL_MS = 5 * 60 * 1000;

export interface MutateOptions {
  idempotencyKey?: string;
  actionKey?: string;
  dedupe?: boolean;
  retries?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
}

interface InFlightEntry {
  promise: Promise<unknown>;
  idempotencyKey: string;
  startedAt: number;
}

interface RetryKeyEntry {
  key: string;
  expiresAt: number;
}

const inFlight = new Map<string, InFlightEntry>();
const retryKeys = new Map<string, RetryKeyEntry>();

export function generateIdempotencyKey(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  } catch {
    // Fallback below
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function stableSerialize(value: unknown, seen?: WeakSet<object>): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') return JSON.stringify(value);
  if (t !== 'object') return JSON.stringify(String(value));
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (typeof FormData !== 'undefined' && value instanceof FormData) {
    const entries: Array<[string, string]> = [];
    value.forEach((v, k) => {
      if (typeof File !== 'undefined' && v instanceof File) {
        entries.push([k, `file:${v.name}:${v.size}:${v.lastModified}`]);
      } else if (typeof Blob !== 'undefined' && v instanceof Blob) {
        entries.push([k, `blob:${v.size}:${v.type}`]);
      } else {
        entries.push([k, String(v)]);
      }
    });
    entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    return `FormData:${JSON.stringify(entries)}`;
  }
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return `Blob:${value.size}:${value.type}`;
  }
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return `Bytes:${value.byteLength}`;
  }
  const visited = seen || new WeakSet<object>();
  if (visited.has(value as object)) return '"[Circular]"';
  visited.add(value as object);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item, visited)).join(',')}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableSerialize(rec[k], visited)}`).join(',')}}`;
}

export function buildActionKey(method: string, url: string, body: unknown): string {
  const m = String(method || 'POST').toUpperCase();
  return `${m} ${url}::${stableSerialize(body)}`;
}

function pruneRetryKeys(now: number): void {
  for (const [k, entry] of retryKeys.entries()) {
    if (!entry || entry.expiresAt <= now) retryKeys.delete(k);
  }
}

function isRetryableTransportError(err: unknown, externalSignal?: AbortSignal | null): boolean {
  if (!err || typeof err !== 'object') return false;
  if (externalSignal && externalSignal.aborted) return false;
  const e = err as { _woTimeout?: boolean; name?: string; status?: number };
  if (e._woTimeout === true) return true;
  if (e.name === 'AbortError' || e.name === 'TypeError') return true;
  if (e.status === 502 || e.status === 503 || e.status === 504) return true;
  return false;
}

function isPendingIdempotencyConflict(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: number; data?: { idempotency_key?: string } | null };
  return e.status === 409 && Boolean(e.data && typeof e.data === 'object' && e.data.idempotency_key);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function mutateWithIdempotency<T>(
  method: string,
  url: string,
  body: BodyInit | null | undefined,
  existingHeaders: Headers,
  options: MutateOptions,
  externalSignal: AbortSignal | null | undefined,
  execute: (ctx: { idempotencyKey: string; signal?: AbortSignal; attempt: number }) => Promise<T>
): Promise<T> {
  const dedupe = options.dedupe !== false;
  const actionKey = options.actionKey || buildActionKey(method, url, body);
  if (dedupe && inFlight.has(actionKey)) {
    return inFlight.get(actionKey)!.promise as Promise<T>;
  }

  const now = Date.now();
  pruneRetryKeys(now);
  const explicitKey =
    (options.idempotencyKey && options.idempotencyKey.trim()) ||
    (existingHeaders.get('Idempotency-Key') || existingHeaders.get('idempotency-key') || '').trim();
  const cachedRetry = !explicitKey ? retryKeys.get(actionKey) : undefined;
  const key =
    explicitKey ||
    (cachedRetry && cachedRetry.expiresAt > now ? cachedRetry.key : generateIdempotencyKey());
  retryKeys.set(actionKey, { key, expiresAt: now + RETRY_KEY_TTL_MS });

  const maxRetries = options.retries !== undefined ? Math.max(0, Number(options.retries) || 0) : DEFAULT_RETRIES;
  const retryDelayMs =
    options.retryDelayMs !== undefined ? Math.max(0, Number(options.retryDelayMs) || 0) : DEFAULT_RETRY_DELAY_MS;
  const timeoutMs = options.timeoutMs !== undefined ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;

  const promise = (async (): Promise<T> => {
    try {
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        let ctrl: AbortController | null = null;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let timedOut = false;
        let signal: AbortSignal | undefined = externalSignal || undefined;

        if (!signal && timeoutMs > 0 && typeof AbortController === 'function') {
          ctrl = new AbortController();
          signal = ctrl.signal;
          timer = setTimeout(() => {
            timedOut = true;
            try {
              ctrl?.abort();
            } catch {
              // ignore
            }
          }, timeoutMs);
        }

        try {
          const result = await execute({ idempotencyKey: key, signal, attempt });
          retryKeys.delete(actionKey);
          return result;
        } catch (err) {
          if (timedOut && err && typeof err === 'object') {
            (err as { _woTimeout?: boolean })._woTimeout = true;
          }
          const retryable = isRetryableTransportError(err, externalSignal);
          if (retryable && attempt < maxRetries) {
            if (retryDelayMs > 0) await sleep(retryDelayMs * (attempt + 1));
            continue;
          }
          if (retryable || isPendingIdempotencyConflict(err)) {
            retryKeys.set(actionKey, { key, expiresAt: Date.now() + RETRY_KEY_TTL_MS });
          } else {
            retryKeys.delete(actionKey);
          }
          throw err;
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      throw new Error('Mutation exhausted retries');
    } finally {
      inFlight.delete(actionKey);
    }
  })();

  if (dedupe) {
    inFlight.set(actionKey, { promise, idempotencyKey: key, startedAt: now });
  }
  return promise;
}

export function clearRetryKey(actionKey?: string): void {
  if (actionKey) retryKeys.delete(actionKey);
  else retryKeys.clear();
}

export function getInFlightCount(): number {
  return inFlight.size;
}
