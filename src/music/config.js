import fs from 'node:fs';
import path from 'node:path';

const DEFAULTS = {
  cobalt_url: '',
  cobalt_auth_scheme: 'Api-Key',
  cobalt_api_key: '',
  extractor_mode: 'cobalt_fallback',
  max_duration_sec: 900,
  max_playlist_items: 25,
  idle_timeout_sec: 180,
  allowed_user_ids: '',
  ytdlp_cookies: ''
};

const VALID_AUTH_SCHEMES = new Set(['Api-Key', 'Bearer']);
const VALID_MODES = new Set(['cobalt_fallback', 'ytdlp_only', 'cobalt_only']);

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

export function normalizeCobaltUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Некоректний URL інстансу Cobalt.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('URL інстансу Cobalt має починатися з http:// або https://.');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function normalizeAllowedUsers(raw) {
  const items = String(raw || '')
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter((s) => /^\d{15,22}$/.test(s));
  return [...new Set(items)].join(',');
}

export function createMusicConfigStore({ db, dataDir }) {
  if (!db) {
    throw new Error('Не передано інстанс DatabaseSync із src/db.js.');
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const cookiesPath = path.join(dataDir, 'cookies.txt');

  db.exec(`
    CREATE TABLE IF NOT EXISTS music_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const selectAll = db.prepare('SELECT key, value FROM music_settings');
  const upsert = db.prepare(`
    INSERT INTO music_settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);

  function syncCookiesFile(content) {
    if (content && content.trim()) {
      fs.writeFileSync(cookiesPath, content, { mode: 0o600 });
      try {
        fs.chmodSync(cookiesPath, 0o600);
      } catch {}
    } else if (fs.existsSync(cookiesPath)) {
      fs.unlinkSync(cookiesPath);
    }
  }

  function getSettings() {
    const rows = selectAll.all();
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    return {
      cobalt_url: map.cobalt_url ?? DEFAULTS.cobalt_url,
      cobalt_auth_scheme: VALID_AUTH_SCHEMES.has(map.cobalt_auth_scheme)
        ? map.cobalt_auth_scheme
        : DEFAULTS.cobalt_auth_scheme,
      cobalt_api_key: map.cobalt_api_key ?? DEFAULTS.cobalt_api_key,
      extractor_mode: VALID_MODES.has(map.extractor_mode)
        ? map.extractor_mode
        : DEFAULTS.extractor_mode,
      max_duration_sec: clampInt(map.max_duration_sec, DEFAULTS.max_duration_sec, 60, 7200),
      max_playlist_items: clampInt(map.max_playlist_items, DEFAULTS.max_playlist_items, 1, 100),
      idle_timeout_sec: clampInt(map.idle_timeout_sec, DEFAULTS.idle_timeout_sec, 30, 1800),
      allowed_user_ids: map.allowed_user_ids ?? DEFAULTS.allowed_user_ids,
      ytdlp_cookies: map.ytdlp_cookies ?? DEFAULTS.ytdlp_cookies
    };
  }

  function getPublicSettings() {
    const s = getSettings();
    return {
      cobalt_url: s.cobalt_url,
      cobalt_auth_scheme: s.cobalt_auth_scheme,
      has_cobalt_api_key: Boolean(s.cobalt_api_key),
      extractor_mode: s.extractor_mode,
      max_duration_sec: s.max_duration_sec,
      max_playlist_items: s.max_playlist_items,
      idle_timeout_sec: s.idle_timeout_sec,
      allowed_user_ids: s.allowed_user_ids,
      has_ytdlp_cookies: Boolean(s.ytdlp_cookies.trim())
    };
  }

  function updateSettings(patch = {}) {
    const current = getSettings();
    const next = { ...current };

    if (patch.cobalt_url !== undefined) {
      next.cobalt_url = normalizeCobaltUrl(patch.cobalt_url);
    }

    if (patch.cobalt_auth_scheme !== undefined) {
      if (!VALID_AUTH_SCHEMES.has(patch.cobalt_auth_scheme)) {
        throw new Error('Некоректна схема авторизації Cobalt.');
      }
      next.cobalt_auth_scheme = patch.cobalt_auth_scheme;
    }

    if (patch.clear_api_key === true) {
      next.cobalt_api_key = '';
    } else if (typeof patch.cobalt_api_key === 'string' && patch.cobalt_api_key.trim()) {
      next.cobalt_api_key = patch.cobalt_api_key.trim();
    }

    if (patch.extractor_mode !== undefined) {
      if (!VALID_MODES.has(patch.extractor_mode)) {
        throw new Error('Некоректний режим екстрактора.');
      }
      next.extractor_mode = patch.extractor_mode;
    }

    if (patch.max_duration_sec !== undefined) {
      next.max_duration_sec = clampInt(patch.max_duration_sec, current.max_duration_sec, 60, 7200);
    }

    if (patch.max_playlist_items !== undefined) {
      next.max_playlist_items = clampInt(patch.max_playlist_items, current.max_playlist_items, 1, 100);
    }

    if (patch.idle_timeout_sec !== undefined) {
      next.idle_timeout_sec = clampInt(patch.idle_timeout_sec, current.idle_timeout_sec, 30, 1800);
    }

    if (patch.allowed_user_ids !== undefined) {
      next.allowed_user_ids = normalizeAllowedUsers(patch.allowed_user_ids);
    }

    if (patch.clear_cookies === true) {
      next.ytdlp_cookies = '';
    } else if (typeof patch.ytdlp_cookies === 'string' && patch.ytdlp_cookies.trim()) {
      next.ytdlp_cookies = patch.ytdlp_cookies.replace(/\r\n/g, '\n');
    }

    db.exec('BEGIN');
    try {
      for (const [k, v] of Object.entries(next)) {
        upsert.run(k, String(v));
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    syncCookiesFile(next.ytdlp_cookies);
    return getPublicSettings();
  }

  function getCookiesPath() {
    return fs.existsSync(cookiesPath) ? cookiesPath : null;
  }

  syncCookiesFile(getSettings().ytdlp_cookies);

  return {
    getSettings,
    getPublicSettings,
    updateSettings,
    getCookiesPath
  };
}
