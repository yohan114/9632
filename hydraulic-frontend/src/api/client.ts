// Unified API client for Hydraulic Hose Shop mounted at /api/hydraulic inside WorkshopOne (:1949).
// Authenticates automatically via WorkshopOne's HttpOnly session cookie (wo_session_1949).

import { MUTATING_METHODS, mutateWithIdempotency, type MutateOptions } from './idempotency';

export const HYDRAULIC_API_BASE = '/api/hydraulic';

const AUTH_EXEMPT_SUFFIXES = new Set(['/auth/login', '/auth/logout']);

export class ApiError extends Error {
  status: number;
  data: unknown;

  constructor(message: string, status: number, data: unknown = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

export interface HydraulicRequestOptions extends RequestInit, MutateOptions {}

export function hydraulicApiUrl(path: string): string {
  if (path.startsWith(HYDRAULIC_API_BASE)) return path;
  if (path.startsWith('/api/')) return `${HYDRAULIC_API_BASE}${path.slice(4)}`;
  if (path.startsWith('/')) return `${HYDRAULIC_API_BASE}${path}`;
  return `${HYDRAULIC_API_BASE}/${path}`;
}

async function executeHydraulicFetch<T>(
  url: string,
  fetchInit: RequestInit,
  baseHeaders: Headers,
  idempotencyKey?: string,
  signal?: AbortSignal
): Promise<T> {
  const headers = new Headers(baseHeaders);
  if (!headers.has('Content-Type') && !(fetchInit.body instanceof FormData)) {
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

  if (response.status === 204) {
    return {} as T;
  }

  let data: unknown = null;
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    data = await response.json();
  } else {
    data = await response.text();
  }

  if (!response.ok) {
    if (response.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('auth:revoked', { detail: data }));
    }
    const errorMsg =
      (typeof data === 'object' && data !== null && 'error' in data && typeof data.error === 'string' && data.error) ||
      response.statusText ||
      'Request failed';
    throw new ApiError(errorMsg, response.status, data);
  }

  return data as T;
}

export async function apiRequest<T = unknown>(
  path: string,
  options: HydraulicRequestOptions = {}
): Promise<T> {
  const url = hydraulicApiUrl(path);
  const {
    idempotencyKey,
    actionKey,
    dedupe,
    retries,
    retryDelayMs,
    timeoutMs,
    ...fetchInit
  } = options;
  const method = (fetchInit.method || 'GET').toUpperCase();
  const baseHeaders = new Headers(fetchInit.headers || {});
  const relPath = url.replace(HYDRAULIC_API_BASE, '').split('?')[0];

  if (MUTATING_METHODS.has(method) && !AUTH_EXEMPT_SUFFIXES.has(relPath)) {
    return mutateWithIdempotency<T>(
      method,
      url,
      fetchInit.body,
      baseHeaders,
      { idempotencyKey, actionKey, dedupe, retries, retryDelayMs, timeoutMs },
      fetchInit.signal,
      ({ idempotencyKey: key, signal }) =>
        executeHydraulicFetch<T>(url, { ...fetchInit, method }, baseHeaders, key, signal)
    );
  }

  return executeHydraulicFetch<T>(url, { ...fetchInit, method }, baseHeaders, idempotencyKey, fetchInit.signal || undefined);
}

export function apiMutate<T = unknown>(
  path: string,
  options: HydraulicRequestOptions = {}
): Promise<T> {
  return apiRequest<T>(path, { method: 'POST', ...options });
}
