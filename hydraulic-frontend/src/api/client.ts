// Unified API client for Hydraulic Hose Shop mounted at /api/hydraulic inside WorkshopOne (:1949).
// Authenticates automatically via WorkshopOne's HttpOnly session cookie (wo_session_1949).

export const HYDRAULIC_API_BASE = '/api/hydraulic';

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

export function hydraulicApiUrl(path: string): string {
  if (path.startsWith(HYDRAULIC_API_BASE)) return path;
  if (path.startsWith('/api/')) return `${HYDRAULIC_API_BASE}${path.slice(4)}`;
  if (path.startsWith('/')) return `${HYDRAULIC_API_BASE}${path}`;
  return `${HYDRAULIC_API_BASE}/${path}`;
}

export async function apiRequest<T = unknown>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const url = hydraulicApiUrl(path);

  const headers = new Headers(options.headers || {});
  if (!headers.has('Content-Type') && !(options.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(url, {
    ...options,
    headers,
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
