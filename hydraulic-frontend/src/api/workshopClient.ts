export class WorkshopApiError extends Error {
  constructor(message: string, readonly status: number, readonly data: unknown = null) {
    super(message);
    this.name = 'WorkshopApiError';
  }
}

export async function workshopRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers || {});
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const response = await fetch(path.startsWith('/api/') ? path : `/api/${path.replace(/^\//, '')}`, {
    ...init,
    headers,
    credentials: 'include',
  });
  const contentType = response.headers.get('content-type') || '';
  const payload: unknown = contentType.includes('application/json') ? await response.json() : await response.text();
  if (!response.ok) {
    const message = typeof payload === 'object' && payload !== null && 'error' in payload && typeof payload.error === 'string'
      ? payload.error
      : response.statusText || 'Request failed';
    throw new WorkshopApiError(message, response.status, payload);
  }
  return payload as T;
}
