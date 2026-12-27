import fs from 'node:fs';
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
import { registerMusicRoutes } from './music/routes.js';

const SNOWFLAKE_RE = /^\d{17,20}$/;

const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

function sanitizeGuildConfig(body = {}) {
  const autoroleEnabled = Boolean(body.autoroleEnabled);
  const autoroleId = body.autoroleId ? String(body.autoroleId).trim() : null;
  const botAutoroleId = body.botAutoroleId ? String(body.botAutoroleId).trim() : null;
  const logEnabled = Boolean(body.logEnabled);
  const logChannelId = body.logChannelId ? String(body.logChannelId).trim() : null;
  const delayRaw = Number.parseInt(body.autoroleDelaySec ?? 0, 10);

  if (autoroleId && !SNOWFLAKE_RE.test(autoroleId)) {
    throw new Error('Некоректний ID ролі учасників');
  }
  if (botAutoroleId && !SNOWFLAKE_RE.test(botAutoroleId)) {
    throw new Error('Некоректний ID ролі ботів');
  }
  if (logChannelId && !SNOWFLAKE_RE.test(logChannelId)) {
    throw new Error('Некоректний ID каналу');
  }
  if (autoroleEnabled && !autoroleId && !botAutoroleId) {
    throw new Error('Оберіть роль для учасників або для ботів');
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
    botAutoroleId,
    autoroleDelaySec: delayRaw,
    requireScreening: Boolean(body.requireScreening),
    logEnabled,
    logChannelId,
    logJoin: body.logJoin !== false,
    logLeave: body.logLeave !== false,
    logRoles: body.logRoles !== false,
    logNicknames: body.logNicknames !== false,
    logVoice: Boolean(body.logVoice),
    logBans: Boolean(body.logBans)
  };
}

function sendSse(res, eventName, payload) {
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
}

function dateStamp() {
  return new Date().toISOString().slice(0, 10);
}

export function createApp({ db, bot, bus, musicConfig }) {
  const app = express();
  const requireAuth = createRequireAuth(db);
  const sseClients = new Set();

  function broadcast(eventName, payload) {
    for (const client of sseClients) {
      if (client.res.writableEnded || client.res.destroyed) {
        sseClients.delete(client);
        continue;
      }
      try {
        sendSse(client.res, eventName, payload);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  const heartbeat = setInterval(() => {
    if (!sseClients.size) return;
    const status = bot.getStatus();
    for (const client of sseClients) {
      if (client.res.writableEnded || client.res.destroyed || !db.hasValidSession(client.tokenHash)) {
        try {
          client.res.end();
        } catch {}
        sseClients.delete(client);
        continue;
      }
      try {
        client.res.write(': ping\n\n');
        sendSse(client.res, 'status', status);
      } catch {
        sseClients.delete(client);
      }
    }
  }, 20000);
  heartbeat.unref();

  if (bus) {
    bus.on('status', (data) => broadcast('status', data));
    bus.on('log', (data) => broadcast('log', data));
    bus.on('bulk', (data) => broadcast('bulk', data));
    bus.on('guilds', () => broadcast('guilds', { updatedAt: Date.now() }));
    bus.on('shutdown', () => {
      clearInterval(heartbeat);
      for (const client of sseClients) {
        try {
          client.res.end();
        } catch {}
      }
      sseClients.clear();
    });
  }

  if (config.trustProxy) {
    app.set('trust proxy', 1);
  }

  app.disable('x-powered-by');
  app.use(express.json({ limit: '512kb' }));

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
    if (token) {
      const tokenHash = hashToken(token);
      db.deleteSession(tokenHash);
      for (const client of sseClients) {
        if (client.tokenHash === tokenHash) {
          try {
            client.res.end();
          } catch {}
          sseClients.delete(client);
        }
      }
    }
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  app.get('/api/stream', requireAuth, (req, res) => {
    const token = getSessionToken(req);
    const tokenHash = token ? hashToken(token) : '';

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const client = { res, tokenHash };
    sseClients.add(client);

    res.write('retry: 3000\n\n');
    sendSse(res, 'status', bot.getStatus());

    req.on('close', () => {
      sseClients.delete(client);
    });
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

  app.get('/api/guilds/:guildId/bulk-autorole', requireAuth, (req, res) => {
    const { guildId } = req.params;
    if (!SNOWFLAKE_RE.test(guildId)) {
      return res.status(400).json({ error: 'Некоректний ID сервера' });
    }
    res.json({ job: bot.getBulkStatus(guildId) });
  });

  app.post(
    '/api/guilds/:guildId/bulk-autorole',
    requireAuth,
    asyncHandler(async (req, res) => {
      const { guildId } = req.params;
      if (!SNOWFLAKE_RE.test(guildId)) {
        return res.status(400).json({ error: 'Некоректний ID сервера' });
      }

      const target = ['humans', 'bots', 'all'].includes(req.body?.target) ? req.body.target : 'all';
      const body = req.body || {};
      const autoroleId = Object.prototype.hasOwnProperty.call(body, 'autoroleId')
        ? (body.autoroleId ? String(body.autoroleId).trim() : null)
        : undefined;
      const botAutoroleId = Object.prototype.hasOwnProperty.call(body, 'botAutoroleId')
        ? (body.botAutoroleId ? String(body.botAutoroleId).trim() : null)
        : undefined;

      if (autoroleId && !SNOWFLAKE_RE.test(autoroleId)) {
        return res.status(400).json({ error: 'Некоректний ID ролі учасників' });
      }
      if (botAutoroleId && !SNOWFLAKE_RE.test(botAutoroleId)) {
        return res.status(400).json({ error: 'Некоректний ID ролі ботів' });
      }

      const job = await bot.startBulkAutorole(guildId, {
        target,
        autoroleId,
        botAutoroleId,
        respectScreening: body.respectScreening !== false
      });
      res.status(202).json({ job });
    })
  );

  app.post('/api/guilds/:guildId/bulk-autorole/cancel', requireAuth, (req, res) => {
    const { guildId } = req.params;
    if (!SNOWFLAKE_RE.test(guildId)) {
      return res.status(400).json({ error: 'Некоректний ID сервера' });
    }
    const job = bot.cancelBulkAutorole(guildId);
    res.json({ job });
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
    const result = db.queryEvents({
      limit: req.query.limit,
      level: req.query.level,
      eventType: req.query.type,
      search: req.query.q
    });
    res.json(result);
  });

  app.get('/api/backup/json', requireAuth, (req, res) => {
    const payload = db.exportConfigJson();
    const filename = `just-solo-bot-config-${dateStamp()}.json`;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(JSON.stringify(payload, null, 2));
  });

  app.get('/api/backup/sqlite', requireAuth, (req, res, next) => {
    let tempPath = null;
    try {
      tempPath = db.createBackupFile();
      const filename = `just-solo-bot-${dateStamp()}.sqlite`;
      res.download(tempPath, filename, (err) => {
        if (tempPath) {
          fs.unlink(tempPath, () => {});
        }
        if (err && !res.headersSent) {
          next(err);
        }
      });
    } catch (err) {
      if (tempPath) {
        fs.unlink(tempPath, () => {});
      }
      next(err);
    }
  });

  if (musicConfig) {
    registerMusicRoutes(app, { requireAuth, configStore: musicConfig, db });
  }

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
    const status = err?.status || (isClientError ? 400 : 500);
    res.status(status).json({ error: message });
  });

  return app;
}
