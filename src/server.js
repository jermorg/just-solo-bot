import path from 'node:path';
import express from 'express';
import {
  clearFailedAttempts,
  clearSessionCookie,
  createRequireAuth,
  generateToken,
  getSessionToken,
  hashToken,
  isAuthenticated,
  isRateLimited,
  recordFailedAttempt,
  setSessionCookie,
  verifyPassword
} from './auth.js';
import { config } from './config.js';

const SNOWFLAKE_RE = /^\d{17,20}$/;

const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

function sanitizeGuildConfig(body = {}) {
  const autoroleEnabled = Boolean(body.autoroleEnabled);
  const autoroleId = body.autoroleId ? String(body.autoroleId).trim() : null;
  const logEnabled = Boolean(body.logEnabled);
  const logChannelId = body.logChannelId ? String(body.logChannelId).trim() : null;
  const delayRaw = Number.parseInt(body.autoroleDelaySec ?? 0, 10);

  if (autoroleId && !SNOWFLAKE_RE.test(autoroleId)) {
    throw new Error('Некоректний ID ролі');
  }
  if (logChannelId && !SNOWFLAKE_RE.test(logChannelId)) {
    throw new Error('Некоректний ID каналу');
  }
  if (autoroleEnabled && !autoroleId) {
    throw new Error('Оберіть роль для автовидачі');
  }
  if (logEnabled && !logChannelId) {
    throw new Error('Оберіть канал для логів');
  }
  if (!Number.isInteger(delayRaw) || delayRaw < 0 || delayRaw > 86400) {
    throw new Error('Затримка має бути від 0 до 86400 секунд');
  }

  return {
    autoroleEnabled,
    autoroleId,
    autoroleDelaySec: delayRaw,
    ignoreBots: body.ignoreBots !== false,
    requireScreening: Boolean(body.requireScreening),
    logEnabled,
    logChannelId,
    logJoin: body.logJoin !== false,
    logLeave: body.logLeave !== false,
    logRoles: body.logRoles !== false,
    logBans: Boolean(body.logBans)
  };
}

export function createApp({ db, bot }) {
  const app = express();
  const requireAuth = createRequireAuth(db);

  if (config.trustProxy) {
    app.set('trust proxy', 1);
  }

  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  app.get('/api/auth/me', (req, res) => {
    res.json({ authenticated: isAuthenticated(req, db) });
  });

  app.post('/api/auth/login', (req, res) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    if (isRateLimited(ip)) {
      return res.status(429).json({ error: 'Забагато спроб. Спробуйте через 15 хвилин' });
    }

    if (!verifyPassword(req.body?.password)) {
      recordFailedAttempt(ip);
      return res.status(401).json({ error: 'Невірний пароль' });
    }

    clearFailedAttempts(ip);
    db.pruneSessions();

    const token = generateToken();
    db.createSession(hashToken(token), Date.now() + config.sessionTtlMs);
    setSessionCookie(res, token);
    res.json({ ok: true });
  });

  app.post('/api/auth/logout', (req, res) => {
    const token = getSessionToken(req);
    if (token) db.deleteSession(hashToken(token));
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  app.get('/api/status', requireAuth, (req, res) => {
    res.json(bot.getStatus());
  });

  app.post(
    '/api/bot/start',
    requireAuth,
    asyncHandler(async (req, res) => {
      const status = await bot.start({ persist: true });
      res.json(status);
    })
  );

  app.post(
    '/api/bot/stop',
    requireAuth,
    asyncHandler(async (req, res) => {
      const status = await bot.stop({ persist: true });
      res.json(status);
    })
  );

  app.post(
    '/api/bot/restart',
    requireAuth,
    asyncHandler(async (req, res) => {
      const status = await bot.restart();
      res.json(status);
    })
  );

  app.get('/api/guilds', requireAuth, (req, res) => {
    res.json({ guilds: bot.getGuilds() });
  });

  app.get(
    '/api/guilds/:guildId',
    requireAuth,
    asyncHandler(async (req, res) => {
      const { guildId } = req.params;
      if (!SNOWFLAKE_RE.test(guildId)) {
        return res.status(400).json({ error: 'Некоректний ID сервера' });
      }
      const details = await bot.getGuildDetails(guildId);
      if (!details) {
        return res.status(404).json({ error: 'Сервер не знайдено' });
      }
      res.json(details);
    })
  );

  app.put('/api/guilds/:guildId/config', requireAuth, (req, res) => {
    const { guildId } = req.params;
    if (!SNOWFLAKE_RE.test(guildId)) {
      return res.status(400).json({ error: 'Некоректний ID сервера' });
    }
    const clean = sanitizeGuildConfig(req.body);
    const saved = db.upsertGuildConfig(guildId, clean);
    db.addEvent('info', 'config_saved', guildId, 'Оновлено налаштування сервера');
    res.json({ config: saved });
  });

  app.post(
    '/api/guilds/:guildId/test-log',
    requireAuth,
    asyncHandler(async (req, res) => {
      const { guildId } = req.params;
      const channelId = String(req.body?.channelId || '').trim();
      if (!SNOWFLAKE_RE.test(guildId) || !SNOWFLAKE_RE.test(channelId)) {
        return res.status(400).json({ error: 'Оберіть коректний канал' });
      }
      await bot.sendTestLog(guildId, channelId);
      res.json({ ok: true });
    })
  );

  app.get('/api/events', requireAuth, (req, res) => {
    res.json({ events: db.getEvents(req.query.limit) });
  });

  app.use(express.static(path.join(process.cwd(), 'public')));

  app.use((req, res) => {
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ error: 'Not found' });
    }
    res.sendFile(path.join(process.cwd(), 'public', 'index.html'));
  });

  app.use((err, req, res, _next) => {
    const message = err?.message || 'Внутрішня помилка сервера';
    const isClientError =
      message.includes('Некоректний') ||
      message.includes('Оберіть') ||
      message.includes('Затримка');
    res.status(isClientError ? 400 : 500).json({ error: message });
  });

  return app;
}
