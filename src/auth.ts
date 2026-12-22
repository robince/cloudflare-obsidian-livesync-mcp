import { clientRateLimitKey } from '@cloudflare-obsidian-livesync/contracts';
import { couchError, json } from './http';
import type { AppEnv } from './types';

const BLOCK_MS = 60_000;
const MAX_BLOCKED_CLIENTS = 10_000;
/** Clients the rate limiter has refused. The binding cannot be read without
 * counting a request, so each isolate remembers a refusal and rejects further
 * guesses before comparing them. Successful sync traffic is never counted. */
const blockedUntil = new Map<string, number>();

async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

async function equalSecret(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([digest(left), digest(right)]);
  let difference = 0;
  for (let index = 0; index < a.length; index++) difference |= a[index] ^ b[index];
  return difference === 0;
}

export async function authenticate(request: Request, env: AppEnv): Promise<Response | undefined> {
  if (!env.COUCHDB_PASSWORD) {
    return couchError(503, 'service_unavailable', 'COUCHDB_PASSWORD is not configured');
  }
  const header = request.headers.get('authorization');
  if (!header?.startsWith('Basic ')) return unauthorized();
  const client = clientRateLimitKey(request);
  const blocked = blockedUntil.get(client);
  if (blocked !== undefined) {
    if (blocked > Date.now()) return tooManyAttempts();
    blockedUntil.delete(client);
  }
  if (await validCredentials(header, env)) return undefined;
  return await failureAllowed(client, env) ? unauthorized() : tooManyAttempts();
}

async function validCredentials(header: string, env: AppEnv): Promise<boolean> {
  try {
    const decoded = atob(header.slice(6));
    const separator = decoded.indexOf(':');
    const username = separator < 0 ? decoded : decoded.slice(0, separator);
    const password = separator < 0 ? '' : decoded.slice(separator + 1);
    return (await matchesSecret(username, env.COUCHDB_USERNAME))
      && (await matchesSecret(password, env.COUCHDB_PASSWORD));
  } catch {
    return false;
  }
}

/** Basic credentials arrive as bytes; clients encode them as UTF-8 or Latin-1. */
async function matchesSecret(binary: string, expected: string): Promise<boolean> {
  if (await equalSecret(binary, expected)) return true;
  try {
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return await equalSecret(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), expected);
  } catch {
    return false;
  }
}

/** Counts one failed guess. Deployments without the binding keep working. */
async function failureAllowed(client: string, env: AppEnv): Promise<boolean> {
  const limiter = env.AUTH_RATE_LIMITER as RateLimit | undefined;
  if (!limiter) return true;
  try {
    if ((await limiter.limit({ key: client })).success) return true;
  } catch {
    return true;
  }
  const now = Date.now();
  if (blockedUntil.size >= MAX_BLOCKED_CLIENTS) {
    for (const [key, until] of blockedUntil) if (until <= now) blockedUntil.delete(key);
    if (blockedUntil.size >= MAX_BLOCKED_CLIENTS) blockedUntil.clear();
  }
  blockedUntil.set(client, now + BLOCK_MS);
  return false;
}

function tooManyAttempts(): Response {
  return json(
    { error: 'too_many_requests', reason: 'Too many failed sign-in attempts. Retry in a minute.' },
    { status: 429, headers: { 'retry-after': '60' } },
  );
}

function unauthorized(): Response {
  return json(
    { error: 'unauthorized', reason: 'Name or password is incorrect.' },
    {
      status: 401,
      headers: { 'www-authenticate': 'Basic realm="couchdb"' },
    }
  );
}
