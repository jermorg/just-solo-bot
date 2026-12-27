import crypto from 'node:crypto';
import { config } from './config.js';

const COOKIE_NAME = 'bot_session';
const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 8;

const loginAttempts = new Map();

function sha256Buffer(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

export function verifyPassword(input) {
  if (typeof input !== 'string' || !config.adminPassword) return false;
  return crypto.timingSafeEqual(sha256Buffer(input), sha256Buffer(config.adminPassword));
}

export function parseCookies(header = '') {
  const result = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const rawValue = part.slice(idx + 1).trim();
    try {
      result[key] = decodeURIComponent(rawValue);
    } catch {
      result[key] = rawValue;
    }
  }
  return result;
}

export function getSessionToken(req) {
  const cookies = parseCookies(req.headers.cookie || '');
  return cookies[COOKIE_NAME] || null;
}

export function setSessionCookie(res, token) {
  const maxAge = Math.floor(config.sessionTtlMs / 1000);
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Strict',
    `Max-Age=${maxAge}`
  ];
  if (config.cookieSecure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res) {
  const parts = [
    `${COOKIE_NAME}=`,
    'HttpOnly',
    'Path=/',
    'SameSite=Strict',
    'Max-Age=0'
  ];
  if (config.cookieSecure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function isRateLimited(ip) {
  const now = Date.now();
  if (loginAttempts.size > 200) {
    for (const [key, entry] of loginAttempts) {
      if (entry.resetAt <= now) loginAttempts.delete(key);
    }
  }
  const entry = loginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) return false;
  return entry.count >= MAX_ATTEMPTS;
}

export function recordFailedAttempt(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    loginAttempts.set(ip, { count: 1, resetAt: now + WINDOW_MS });
    return;
  }
  entry.count += 1;
}

export function clearFailedAttempts(ip) {
  loginAttempts.delete(ip);
}

export function isAuthenticated(req, db) {
  const token = getSessionToken(req);
  if (!token) return false;
  return db.hasValidSession(hashToken(token));
}

export function createRequireAuth(db) {
  return (req, res, next) => {
    if (!isAuthenticated(req, db)) {
      return res.status(401).json({ error: 'Потрібна авторизація' });
    }
    next();
  };
}
