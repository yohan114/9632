import { MUTATING_METHODS, mutateWithIdempotency, type MutateOptions } from './idempotency';

const AUTH_EXEMPT_PATHS = new Set(['/api/auth/login', '/api/auth/logout', '/api/auth/mfa/verify']);

export class WorkshopApiError extends Error {
  constructor(message: string, readonly status: number, readonly data: unknown = null) {
    super(message);
    this.name = 'WorkshopApiError';
  }
}

export interface WorkshopRequestOptions extends RequestInit, MutateOptions {}

async function executeWorkshopFetch<T>(
  url: string,
  fetchInit: RequestInit,
  baseHeaders: Headers,
  idempotencyKey?: string,
  signal?: AbortSignal
): Promise<T> {
  const headers = new Headers(baseHeaders);
  if (fetchInit.body && !(fetchInit.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (idempotencyKey && !headers.has('Idempotency-Key')) {
    headers.set('Idempotency-Key', idempotencyKey);
  }
  const response = await fetch(url, {
    ...fetchInit,
    headers,
    signal,
    credentials: 'include',
  });
  if (response.status === 204) return null as T;
  const contentType = response.headers.get('content-type') || '';
  const payload: unknown = contentType.includes('application/json') ? await response.json() : await response.text();
  if (!response.ok) {
    const message =
      typeof payload === 'object' && payload !== null && 'error' in payload && typeof payload.error === 'string'
        ? payload.error
        : response.statusText || 'Request failed';
    throw new WorkshopApiError(message, response.status, payload);
  }
  return payload as T;
}

export async function workshopRequest<T>(path: string, init: WorkshopRequestOptions = {}): Promise<T> {
  const url = path.startsWith('/api/') ? path : `/api/${path.replace(/^\//, '')}`;
  const {
    idempotencyKey,
    actionKey,
    dedupe,
    retries,
    retryDelayMs,
    timeoutMs,
    ...fetchInit
  } = init;
  const method = (fetchInit.method || 'GET').toUpperCase();
  const baseHeaders = new Headers(fetchInit.headers || {});
  const basePath = url.split('?')[0];

  if (MUTATING_METHODS.has(method) && !AUTH_EXEMPT_PATHS.has(basePath)) {
    return mutateWithIdempotency<T>(
      method,
      url,
      fetchInit.body,
      baseHeaders,
      { idempotencyKey, actionKey, dedupe, retries, retryDelayMs, timeoutMs },
      fetchInit.signal,
      ({ idempotencyKey: key, signal }) =>
        executeWorkshopFetch<T>(url, { ...fetchInit, method }, baseHeaders, key, signal)
    );
  }

  return executeWorkshopFetch<T>(url, { ...fetchInit, method }, baseHeaders, idempotencyKey, fetchInit.signal || undefined);
}

export function workshopMutate<T>(path: string, init: WorkshopRequestOptions = {}): Promise<T> {
  return workshopRequest<T>(path, { method: 'POST', ...init });
}
