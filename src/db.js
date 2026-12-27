import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class BotDB {
  #db;
  #stmts = new Map();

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
        autorole_delay_sec INTEGER NOT NULL DEFAULT 0,
        ignore_bots INTEGER NOT NULL DEFAULT 1,
        require_screening INTEGER NOT NULL DEFAULT 0,
        log_enabled INTEGER NOT NULL DEFAULT 0,
        log_channel_id TEXT,
        log_join INTEGER NOT NULL DEFAULT 1,
        log_leave INTEGER NOT NULL DEFAULT 1,
        log_roles INTEGER NOT NULL DEFAULT 1,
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
  }

  #prepare(sql) {
    let stmt = this.#stmts.get(sql);
    if (!stmt) {
      stmt = this.#db.prepare(sql);
      this.#stmts.set(sql, stmt);
    }
    return stmt;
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
        autoroleDelaySec: 0,
        ignoreBots: true,
        requireScreening: false,
        logEnabled: false,
        logChannelId: null,
        logJoin: true,
        logLeave: true,
        logRoles: true,
        logBans: false,
        updatedAt: null
      };
    }

    return {
      guildId: row.guild_id,
      autoroleEnabled: Boolean(row.autorole_enabled),
      autoroleId: row.autorole_id || null,
      autoroleDelaySec: Number(row.autorole_delay_sec) || 0,
      ignoreBots: Boolean(row.ignore_bots),
      requireScreening: Boolean(row.require_screening),
      logEnabled: Boolean(row.log_enabled),
      logChannelId: row.log_channel_id || null,
      logJoin: Boolean(row.log_join),
      logLeave: Boolean(row.log_leave),
      logRoles: Boolean(row.log_roles),
      logBans: Boolean(row.log_bans),
      updatedAt: row.updated_at
    };
  }

  upsertGuildConfig(guildId, data) {
    const updatedAt = new Date().toISOString();
    this.#prepare(`
      INSERT INTO guild_configs (
        guild_id,
        autorole_enabled,
        autorole_id,
        autorole_delay_sec,
        ignore_bots,
        require_screening,
        log_enabled,
        log_channel_id,
        log_join,
        log_leave,
        log_roles,
        log_bans,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(guild_id) DO UPDATE SET
        autorole_enabled = excluded.autorole_enabled,
        autorole_id = excluded.autorole_id,
        autorole_delay_sec = excluded.autorole_delay_sec,
        ignore_bots = excluded.ignore_bots,
        require_screening = excluded.require_screening,
        log_enabled = excluded.log_enabled,
        log_channel_id = excluded.log_channel_id,
        log_join = excluded.log_join,
        log_leave = excluded.log_leave,
        log_roles = excluded.log_roles,
        log_bans = excluded.log_bans,
        updated_at = excluded.updated_at
    `).run(
      guildId,
      data.autoroleEnabled ? 1 : 0,
      data.autoroleId || null,
      data.autoroleDelaySec,
      data.ignoreBots ? 1 : 0,
      data.requireScreening ? 1 : 0,
      data.logEnabled ? 1 : 0,
      data.logChannelId || null,
      data.logJoin ? 1 : 0,
      data.logLeave ? 1 : 0,
      data.logRoles ? 1 : 0,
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
    this.#prepare(
      'INSERT INTO events (level, event_type, guild_id, message, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(level, eventType, guildId || null, message, new Date().toISOString());

    this.#prepare(
      'DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT 200)'
    ).run();
  }

  getEvents(limit = 50) {
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 50, 1), 200);
    return this.#prepare(
      'SELECT id, level, event_type, guild_id, message, created_at FROM events ORDER BY id DESC LIMIT ?'
    )
      .all(safeLimit)
      .map((row) => ({
        id: row.id,
        level: row.level,
        eventType: row.event_type,
        guildId: row.guild_id,
        message: row.message,
        createdAt: row.created_at
      }));
  }

  close() {
    this.#stmts.clear();
    this.#db.close();
  }
}
