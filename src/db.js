import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MAX_EVENTS = 500;

const KNOWN_EVENT_TYPES = [
  'autorole_assigned',
  'autorole_error',
  'autorole_wait',
  'bot_error',
  'bot_ready',
  'bot_stopped',
  'bulk_autorole',
  'client_error',
  'config_saved',
  'log_error',
  'member_ban',
  'member_join',
  'member_leave',
  'member_nick',
  'member_unban',
  'music_config_saved',
  'music_error',
  'music_play',
  'role_change',
  'shard_disconnect',
  'shard_error',
  'test_log',
  'voice_join',
  'voice_leave',
  'voice_move'
];

export class BotDB {
  #db;
  #stmts = new Map();
  #onEvent = null;

  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.#db = new DatabaseSync(dbPath);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS guild_configs (
        guild_id TEXT PRIMARY KEY,
        autorole_enabled INTEGER NOT NULL DEFAULT 0,
        autorole_id TEXT,
        bot_autorole_id TEXT,
        autorole_delay_sec INTEGER NOT NULL DEFAULT 0,
        ignore_bots INTEGER NOT NULL DEFAULT 1,
        require_screening INTEGER NOT NULL DEFAULT 0,
        log_enabled INTEGER NOT NULL DEFAULT 0,
        log_channel_id TEXT,
        log_join INTEGER NOT NULL DEFAULT 1,
        log_leave INTEGER NOT NULL DEFAULT 1,
        log_roles INTEGER NOT NULL DEFAULT 1,
        log_nicknames INTEGER NOT NULL DEFAULT 1,
        log_voice INTEGER NOT NULL DEFAULT 0,
        log_bans INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        level TEXT NOT NULL,
        event_type TEXT NOT NULL,
        guild_id TEXT,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);

    this.#migrate();
  }

  #migrate() {
    const columns = new Set(
      this.#db.prepare('PRAGMA table_info(guild_configs)').all().map((col) => col.name)
    );

    if (!columns.has('bot_autorole_id')) {
      this.#db.exec('ALTER TABLE guild_configs ADD COLUMN bot_autorole_id TEXT');
    }
    if (!columns.has('log_nicknames')) {
      this.#db.exec('ALTER TABLE guild_configs ADD COLUMN log_nicknames INTEGER NOT NULL DEFAULT 1');
    }
    if (!columns.has('log_voice')) {
      this.#db.exec('ALTER TABLE guild_configs ADD COLUMN log_voice INTEGER NOT NULL DEFAULT 0');
    }
  }

  setEventListener(listener) {
    this.#onEvent = typeof listener === 'function' ? listener : null;
  }

  getRawDb() {
    return this.#db;
  }

  #prepare(sql) {
    let stmt = this.#stmts.get(sql);
    if (!stmt) {
      stmt = this.#db.prepare(sql);
      this.#stmts.set(sql, stmt);
    }
    return stmt;
  }

  #mapGuildConfig(row) {
    return {
      guildId: row.guild_id,
      autoroleEnabled: Boolean(row.autorole_enabled),
      autoroleId: row.autorole_id || null,
      botAutoroleId: row.bot_autorole_id || null,
      autoroleDelaySec: Number(row.autorole_delay_sec) || 0,
      requireScreening: Boolean(row.require_screening),
      logEnabled: Boolean(row.log_enabled),
      logChannelId: row.log_channel_id || null,
      logJoin: Boolean(row.log_join),
      logLeave: Boolean(row.log_leave),
      logRoles: Boolean(row.log_roles),
      logNicknames: row.log_nicknames === undefined ? true : Boolean(row.log_nicknames),
      logVoice: Boolean(row.log_voice),
      logBans: Boolean(row.log_bans),
      updatedAt: row.updated_at || null
    };
  }

  getSetting(key, fallback = null) {
    const row = this.#prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : fallback;
  }

  setSetting(key, value) {
    this.#prepare(`
      INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, String(value));
  }

  getGuildConfig(guildId) {
    const row = this.#prepare('SELECT * FROM guild_configs WHERE guild_id = ?').get(guildId);
    if (!row) {
      return {
        guildId,
        autoroleEnabled: false,
        autoroleId: null,
        botAutoroleId: null,
        autoroleDelaySec: 0,
        requireScreening: false,
        logEnabled: false,
        logChannelId: null,
        logJoin: true,
        logLeave: true,
        logRoles: true,
        logNicknames: true,
        logVoice: false,
        logBans: false,
        updatedAt: null
      };
    }

    return this.#mapGuildConfig(row);
  }

  upsertGuildConfig(guildId, data) {
    const updatedAt = new Date().toISOString();
    this.#prepare(`
      INSERT INTO guild_configs (
        guild_id,
        autorole_enabled,
        autorole_id,
        bot_autorole_id,
        autorole_delay_sec,
        ignore_bots,
        require_screening,
        log_enabled,
        log_channel_id,
        log_join,
        log_leave,
        log_roles,
        log_nicknames,
        log_voice,
        log_bans,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(guild_id) DO UPDATE SET
        autorole_enabled = excluded.autorole_enabled,
        autorole_id = excluded.autorole_id,
        bot_autorole_id = excluded.bot_autorole_id,
        autorole_delay_sec = excluded.autorole_delay_sec,
        ignore_bots = excluded.ignore_bots,
        require_screening = excluded.require_screening,
        log_enabled = excluded.log_enabled,
        log_channel_id = excluded.log_channel_id,
        log_join = excluded.log_join,
        log_leave = excluded.log_leave,
        log_roles = excluded.log_roles,
        log_nicknames = excluded.log_nicknames,
        log_voice = excluded.log_voice,
        log_bans = excluded.log_bans,
        updated_at = excluded.updated_at
    `).run(
      guildId,
      data.autoroleEnabled ? 1 : 0,
      data.autoroleId || null,
      data.botAutoroleId || null,
      data.autoroleDelaySec,
      data.botAutoroleId ? 0 : 1,
      data.requireScreening ? 1 : 0,
      data.logEnabled ? 1 : 0,
      data.logChannelId || null,
      data.logJoin ? 1 : 0,
      data.logLeave ? 1 : 0,
      data.logRoles ? 1 : 0,
      data.logNicknames ? 1 : 0,
      data.logVoice ? 1 : 0,
      data.logBans ? 1 : 0,
      updatedAt
    );

    return this.getGuildConfig(guildId);
  }

  createSession(tokenHash, expiresAt) {
    this.#prepare('INSERT INTO sessions (token_hash, expires_at) VALUES (?, ?)').run(tokenHash, expiresAt);
  }

  hasValidSession(tokenHash) {
    const row = this.#prepare('SELECT expires_at FROM sessions WHERE token_hash = ?').get(tokenHash);
    if (!row) return false;
    if (row.expires_at <= Date.now()) {
      this.deleteSession(tokenHash);
      return false;
    }
    return true;
  }

  deleteSession(tokenHash) {
    this.#prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  }

  pruneSessions() {
    this.#prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
  }

  addEvent(level, eventType, guildId, message) {
    const createdAt = new Date().toISOString();
    const info = this.#prepare(
      'INSERT INTO events (level, event_type, guild_id, message, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(level, eventType, guildId || null, message, createdAt);

    this.#prepare(
      'DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT ?)'
    ).run(MAX_EVENTS);

    const event = {
      id: Number(info.lastInsertRowid),
      level,
      eventType,
      guildId: guildId || null,
      message,
      createdAt
    };

    if (this.#onEvent) {
      try {
        this.#onEvent(event);
      } catch {}
    }

    return event;
  }

  queryEvents({ limit = 100, level = '', eventType = '', search = '' } = {}) {
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 100, 1), MAX_EVENTS);
    const levelStr = typeof level === 'string' ? level : '';
    const typeStr = typeof eventType === 'string' ? eventType : '';
    const searchStr = typeof search === 'string' ? search : '';
    const cleanLevel = ['info', 'warn', 'error'].includes(levelStr) ? levelStr : '';
    const cleanType = /^[a-z0-9_]{1,40}$/.test(typeStr) ? typeStr : '';
    const cleanSearch = searchStr.trim().toLocaleLowerCase('uk-UA');

    const rows = this.#prepare(
      'SELECT id, level, event_type, guild_id, message, created_at FROM events ORDER BY id DESC LIMIT ?'
    ).all(MAX_EVENTS);

    const typeSet = new Set(KNOWN_EVENT_TYPES);
    for (const row of rows) {
      typeSet.add(row.event_type);
    }

    const filtered = [];
    for (const row of rows) {
      if (cleanLevel && row.level !== cleanLevel) continue;
      if (cleanType && row.event_type !== cleanType) continue;
      if (cleanSearch) {
        const msgMatch = row.message.toLocaleLowerCase('uk-UA').includes(cleanSearch);
        const typeMatch = row.event_type.toLocaleLowerCase('uk-UA').includes(cleanSearch);
        if (!msgMatch && !typeMatch) continue;
      }
      filtered.push({
        id: row.id,
        level: row.level,
        eventType: row.event_type,
        guildId: row.guild_id,
        message: row.message,
        createdAt: row.created_at
      });
    }

    return {
      events: filtered.slice(0, safeLimit),
      eventTypes: [...typeSet].sort(),
      total: filtered.length
    };
  }

  getEvents(limit = 50) {
    return this.queryEvents({ limit }).events;
  }

  exportConfigJson() {
    const settingsRows = this.#prepare('SELECT key, value FROM settings ORDER BY key ASC').all();
    const settings = {};
    for (const row of settingsRows) {
      settings[row.key] = row.value;
    }

    const guildRows = this.#prepare('SELECT * FROM guild_configs ORDER BY guild_id ASC').all();
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      settings,
      guildConfigs: guildRows.map((row) => this.#mapGuildConfig(row))
    };
  }

  createBackupFile() {
    const filename = `just-solo-bot-backup-${crypto.randomBytes(8).toString('hex')}.sqlite`;
    const tempPath = path.join(os.tmpdir(), filename);
    fs.rmSync(tempPath, { force: true });
    const escapedPath = tempPath.replaceAll("'", "''");
    this.#db.exec(`VACUUM INTO '${escapedPath}'`);
    return tempPath;
  }

  close() {
    this.#stmts.clear();
    this.#db.close();
  }
}
