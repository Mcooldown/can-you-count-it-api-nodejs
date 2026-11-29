import { sign, verify } from 'hono/jwt';

const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const HASH_BITS = 256;

const encoder = new TextEncoder();

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function derivePbkdf2(password, salt, iterations) {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    keyMaterial,
    HASH_BITS
  );
  return new Uint8Array(bits);
}

/**
 * Hash a plaintext password using native WebCrypto PBKDF2-SHA256 (fast enough for Cloudflare Workers free CPU limits).
 * @param {string} password
 * @returns {Promise<string>}
 */
export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const derived = await derivePbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${toHex(salt)}$${toHex(derived)}`;
}

/**
 * Verify a plaintext password against a stored PBKDF2 hash.
 * @param {string} password
 * @param {string} stored
 * @returns {Promise<boolean>}
 */
export async function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored.startsWith('pbkdf2$')) {
    return false;
  }
  const parts = stored.split('$');
  if (parts.length !== 4) return false;

  const iterations = Number.parseInt(parts[1], 10);
  if (!Number.isFinite(iterations) || iterations <= 0) return false;

  const salt = fromHex(parts[2]);
  const expected = fromHex(parts[3]);
  const actual = await derivePbkdf2(password, salt, iterations);
  return timingSafeEqual(actual, expected);
}

/**
 * Sign an HS256 JWT token matching Laravel tymon/jwt-auth standard claims.
 * @param {number} userId
 * @param {string} secret
 * @param {number} ttlSeconds
 * @returns {Promise<string>}
 */
export async function signJwt(userId, secret, ttlSeconds = 3600) {
  const now = Math.floor(Date.now() / 1000);
  return sign(
    {
      sub: userId,
      iat: now,
      nbf: now,
      exp: now + ttlSeconds,
      jti: crypto.randomUUID(),
    },
    secret,
    'HS256'
  );
}

/**
 * Verify an HS256 JWT token and return its payload.
 * @param {string} token
 * @param {string} secret
 */
export async function verifyJwt(token, secret) {
  return verify(token, secret, 'HS256');
}

/**
 * Extract bearer token from Authorization header, query string, or parsed request body.
 * @param {import('hono').Context} c
 * @param {Record<string, unknown>} [body]
 * @returns {string | null}
 */
export function extractToken(c, body) {
  const authHeader = c.req.header('authorization') || '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }

  const queryToken = c.req.query('token');
  if (queryToken) return queryToken;

  if (body && typeof body.token === 'string' && body.token.trim()) {
    return body.token.trim();
  }

  return null;
}

/**
 * Return a safe public user projection without the password hash.
 */
export const USER_PUBLIC_COLUMNS =
  'id, username, email, level, current_exp, target_exp, coins, email_verified_at, created_at, updated_at';
