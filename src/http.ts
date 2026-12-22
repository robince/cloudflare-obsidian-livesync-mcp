import type { CouchErrorBody, JsonObject } from './types';

export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json');
  headers.set('cache-control', 'no-store');
  return Response.json(data, { ...init, headers });
}

export function couchError(status: number, error: string, reason: string): Response {
  return json({ error, reason } satisfies CouchErrorBody, { status, headers: status === 503 ? { 'retry-after': '60' } : undefined });
}

export function pouchError(error: unknown): Response {
  if (typeof error === 'object' && error !== null) {
    const value = error as { status?: unknown; name?: unknown; message?: unknown; reason?: unknown };
    const status = typeof value.status === 'number' ? value.status : 500;
    return couchError(
      status,
      typeof value.name === 'string' ? value.name : status === 500 ? 'internal_server_error' : 'unknown_error',
      typeof value.reason === 'string'
        ? value.reason
        : typeof value.message === 'string'
          ? value.message
          : 'unknown error'
    );
  }
  return couchError(500, 'internal_server_error', String(error));
}

export function badRequest(message: string): Error {
  return Object.assign(new Error(message), { status: 400, name: 'bad_request' });
}

/** Malformed percent-encoding is a client error, not an internal URIError. */
export function decodePathPart(part: string): string {
  try { return decodeURIComponent(part); } catch { throw badRequest('Invalid URL encoding'); }
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function readJson<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    throw badRequest('invalid JSON');
  }
}

export async function readJsonObject<T extends object>(request: Request): Promise<T> {
  const value = await readJson<unknown>(request);
  if (!isJsonObject(value)) throw badRequest('Request body must be a JSON object');
  return value as T;
}

export function booleanParam(url: URL, key: string): boolean | undefined {
  if (!url.searchParams.has(key)) return undefined;
  return url.searchParams.get(key) === 'true';
}

export function jsonParam<T>(url: URL, key: string): T | undefined {
  const value = url.searchParams.get(key);
  if (value === null) return undefined;
  try { return JSON.parse(value) as T; } catch { throw badRequest(`${key} must be valid JSON`); }
}
