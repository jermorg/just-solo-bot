import {
  AuditLogEvent,
  ChannelType,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  PermissionFlagsBits
} from 'discord.js';
import { config } from './config.js';
import { createMusicInteractionHandler, musicCommands } from './music/commands.js';

const LOGIN_TIMEOUT_MS = 30000;
const BULK_DELAY_MS = 250;
const AUDIT_RETRY_MS = 650;
const AUDIT_MAX_AGE_MS = 15000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export class BotManager {
  #db;
  #musicManager = null;
  #musicHandler = null;
  #client = null;
  #status = 'stopped';
  #lastError = null;
  #startedAt = null;
  #transitionPromise = null;
  #pendingTimers = new Map();
  #bulkJobs = new Map();
  #onStatus = null;
  #onBulk = null;
  #onGuilds = null;

  constructor(db, { musicManager = null, musicConfig = null } = {}) {
    this.#db = db;
    this.#musicManager = musicManager;
    this.#musicHandler =
      musicManager && musicConfig
        ? createMusicInteractionHandler({ musicManager, configStore: musicConfig })
        : null;
  }

  setListeners({ onStatus, onBulk, onGuilds } = {}) {
    this.#onStatus = typeof onStatus === 'function' ? onStatus : null;
    this.#onBulk = typeof onBulk === 'function' ? onBulk : null;
    this.#onGuilds = typeof onGuilds === 'function' ? onGuilds : null;
  }

  #emitStatus() {
    if (!this.#onStatus) return;
    try {
      this.#onStatus(this.getStatus());
    } catch {}
  }

  #emitBulk(job) {
    if (!this.#onBulk || !job) return;
    try {
      this.#onBulk(this.#serializeBulkJob(job));
    } catch {}
  }

  #emitGuilds() {
    if (!this.#onGuilds) return;
    try {
      this.#onGuilds();
    } catch {}
  }

  #serializeBulkJob(job) {
    if (!job) return null;
    return {
      guildId: job.guildId,
      status: job.status,
      running: job.running,
      target: job.target,
      total: job.total,
      processed: job.processed,
      assigned: job.assigned,
      alreadyHas: job.alreadyHas,
      skipped: job.skipped,
      failed: job.failed,
      error: job.error,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt
    };
  }

  getBulkStatus(guildId) {
    return this.#serializeBulkJob(this.#bulkJobs.get(guildId) || null);
  }

  cancelBulkAutorole(guildId) {
    const job = this.#bulkJobs.get(guildId);
    if (!job || !job.running) {
      throw createHttpError(404, 'Активну масову видачу не знайдено');
    }
    job.cancelled = true;
    this.#emitBulk(job);
    return this.#serializeBulkJob(job);
  }

  getStatus() {
    const user = this.#client?.user;
    return {
      status: this.#status,
      online: this.#status === 'online',
      tag: user ? user.tag : null,
      userId: user ? user.id : null,
      avatarUrl: user ? user.displayAvatarURL({ size: 64 }) : null,
      ping: this.#client?.isReady() ? Math.round(this.#client.ws.ping) : null,
      uptimeMs: this.#startedAt && this.#status === 'online' ? Date.now() - this.#startedAt : 0,
      guildCount: this.#client?.isReady() ? this.#client.guilds.cache.size : 0,
      lastError: this.#lastError,
      tokenConfigured: Boolean(config.discordToken)
    };
  }

  async start({ persist = true } = {}) {
    if (this.#transitionPromise) return this.#transitionPromise;
    if (this.#status === 'online') return this.getStatus();

    this.#transitionPromise = this.#doStart(persist).finally(() => {
      this.#transitionPromise = null;
    });
    return this.#transitionPromise;
  }

  async stop({ persist = true } = {}) {
    if (this.#transitionPromise) {
      await this.#transitionPromise.catch(() => {});
    }
    this.#transitionPromise = this.#doStop(persist).finally(() => {
      this.#transitionPromise = null;
    });
    return this.#transitionPromise;
  }

  async restart() {
    await this.stop({ persist: false });
    return this.start({ persist: true });
  }

  async #registerMusicCommands(client) {
    if (!this.#musicHandler || !client.application) return;
    try {
      if (config.musicGuildId) {
        await client.application.commands.set(musicCommands, config.musicGuildId);
        this.#db.addEvent('info', 'bot_ready', config.musicGuildId, 'Музичні команди зареєстровано для сервера');
      } else {
        await client.application.commands.set(musicCommands);
        this.#db.addEvent('info', 'bot_ready', null, 'Музичні команди зареєстровано глобально');
      }
    } catch (err) {
      this.#db.addEvent('error', 'music_error', config.musicGuildId || null, `Помилка реєстрації команд: ${err.message}`);
    }
  }

  async #doStart(persist) {
    if (persist) this.#db.setSetting('bot_enabled', '1');

    if (!config.discordToken) {
      this.#status = 'error';
      this.#lastError = 'DISCORD_TOKEN не задано в змінних середовища';
      this.#db.addEvent('error', 'bot_error', null, this.#lastError);
      this.#emitStatus();
      throw createHttpError(400, this.#lastError);
    }

    this.#status = 'starting';
    this.#lastError = null;
    this.#emitStatus();

    const client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildModeration,
        GatewayIntentBits.GuildVoiceStates
      ]
    });

    this.#bindEvents(client);
    this.#client = client;

    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(err);
          else resolve();
        };

        const timer = setTimeout(() => {
          finish(new Error('Таймаут підключення до Discord Gateway'));
        }, LOGIN_TIMEOUT_MS);

        client.once(Events.ClientReady, () => finish());
        client.login(config.discordToken).catch((err) => finish(err));
      });

      this.#status = 'online';
      this.#startedAt = Date.now();
      this.#lastError = null;
      this.#db.addEvent('info', 'bot_ready', null, `Бот підключено як ${client.user.tag}`);
      this.#emitStatus();
      this.#emitGuilds();
      void this.#registerMusicCommands(client);
      return this.getStatus();
    } catch (err) {
      this.#musicManager?.shutdown();
      this.#clearTimers();
      await client.destroy().catch(() => {});
      if (this.#client === client) this.#client = null;
      this.#status = 'error';
      this.#startedAt = null;
      this.#lastError = this.#formatGatewayError(err);
      this.#db.addEvent('error', 'bot_error', null, this.#lastError);
      this.#emitStatus();
      throw new Error(this.#lastError);
    }
  }

  async #doStop(persist) {
    if (persist) this.#db.setSetting('bot_enabled', '0');
    this.#musicManager?.shutdown();
    this.#clearTimers();
    for (const job of this.#bulkJobs.values()) {
      if (job.running) job.cancelled = true;
    }

    if (!this.#client) {
      this.#status = 'stopped';
      this.#startedAt = null;
      this.#emitStatus();
      return this.getStatus();
    }

    this.#status = 'stopping';
    this.#emitStatus();
    const client = this.#client;
    this.#client = null;
    await client.destroy().catch(() => {});
    this.#status = 'stopped';
    this.#startedAt = null;
    this.#db.addEvent('info', 'bot_stopped', null, 'Бота зупинено');
    this.#emitStatus();
    return this.getStatus();
  }

  #formatGatewayError(err) {
    const raw = err?.message || String(err);
    if (raw.includes('Used disallowed intents') || raw.includes('Disallowed intent')) {
      return 'У Discord Developer Portal не ввімкнено Server Members Intent';
    }
    if (raw.includes('An invalid token') || raw.includes('TOKEN_INVALID')) {
      return 'Невірний DISCORD_TOKEN';
    }
    return raw;
  }

  #bindEvents(client) {
    client.on(Events.Error, (err) => {
      if (this.#client !== client) return;
      this.#lastError = err.message;
      this.#db.addEvent('error', 'client_error', null, err.message);
      this.#emitStatus();
    });

    client.on(Events.ShardError, (err) => {
      if (this.#client !== client) return;
      this.#lastError = err.message;
      this.#db.addEvent('error', 'shard_error', null, err.message);
      this.#emitStatus();
    });

    client.on(Events.ShardReconnecting, () => {
      if (this.#client !== client || this.#status === 'stopping') return;
      this.#status = 'starting';
      this.#emitStatus();
    });

    client.on(Events.ShardResume, () => {
      if (this.#client !== client) return;
      this.#status = 'online';
      this.#lastError = null;
      this.#emitStatus();
    });

    client.on(Events.ShardDisconnect, (event) => {
      if (this.#client !== client || this.#status === 'stopping') return;
      if (event?.code === 4004 || event?.code === 4014) {
        this.#musicManager?.shutdown();
        this.#status = 'error';
        this.#lastError = event.code === 4004
          ? 'Невірний DISCORD_TOKEN'
          : 'У Discord Developer Portal не ввімкнено Server Members Intent';
        this.#db.addEvent('error', 'shard_disconnect', null, this.#lastError);
        this.#emitStatus();
      }
    });

    client.on(Events.InteractionCreate, (interaction) => {
      if (this.#client !== client || !this.#musicHandler) return;
      void this.#musicHandler(interaction);
    });

    client.on(Events.GuildCreate, () => {
      if (this.#client !== client) return;
      this.#emitGuilds();
    });

    client.on(Events.GuildDelete, () => {
      if (this.#client !== client) return;
      this.#emitGuilds();
    });

    client.on(Events.GuildMemberAdd, (member) => {
      void this.#handleMemberAdd(member);
    });

    client.on(Events.GuildMemberRemove, (member) => {
      void this.#handleMemberRemove(member);
    });

    client.on(Events.GuildMemberUpdate, (oldMember, newMember) => {
      void this.#handleMemberUpdate(oldMember, newMember);
    });

    client.on(Events.VoiceStateUpdate, (oldState, newState) => {
      void this.#handleVoiceStateUpdate(oldState, newState);
    });

    client.on(Events.GuildBanAdd, (ban) => {
      void this.#handleBanChange(ban, true);
    });

    client.on(Events.GuildBanRemove, (ban) => {
      void this.#handleBanChange(ban, false);
    });
  }

  async #fetchAuditExecutor(guild, auditType, targetId, { maxAgeMs = AUDIT_MAX_AGE_MS, match } = {}) {
    try {
      const me = guild.members.me || (await guild.members.fetchMe().catch(() => null));
      if (!me?.permissions.has(PermissionFlagsBits.ViewAuditLog)) {
        return null;
      }

      const findEntry = async () => {
        const logs = await guild.fetchAuditLogs({ type: auditType, limit: 6 }).catch(() => null);
        if (!logs?.entries) return null;
        const now = Date.now();
        return (
          logs.entries.find((entry) => {
            const entryTargetId = entry.targetId || entry.target?.id;
            if (String(entryTargetId) !== String(targetId)) return false;
            if (now - entry.createdTimestamp > maxAgeMs) return false;
            if (match && !match(entry)) return false;
            return true;
          }) || null
        );
      };

      let entry = await findEntry();
      if (!entry) {
        await sleep(AUDIT_RETRY_MS);
        entry = await findEntry();
      }

      if (!entry) return null;
      return {
        executor: entry.executor || null,
        reason: entry.reason || null
      };
    } catch {
      return null;
    }
  }

  async #handleMemberAdd(member) {
    const guild = member.guild;
    const cfg = this.#db.getGuildConfig(guild.id);
    const label = member.user.tag;

    this.#db.addEvent('info', 'member_join', guild.id, `Приєднався: ${label} (${member.id})`);

    if (cfg.logEnabled && cfg.logJoin && cfg.logChannelId) {
      const embed = new EmbedBuilder()
        .setColor(0x3ba55d)
        .setTitle('Новий учасник')
        .setDescription(`${member} (${label})`)
        .addFields(
          { name: 'ID', value: member.id, inline: true },
          { name: 'Бот', value: member.user.bot ? 'Так' : 'Ні', inline: true }
        )
        .setThumbnail(member.user.displayAvatarURL())
        .setTimestamp();
      await this.#sendLog(guild, cfg.logChannelId, embed);
    }

    if (!cfg.autoroleEnabled) return;

    if (member.user.bot) {
      if (cfg.botAutoroleId) {
        void this.#assignAutorole(guild.id, member.id, cfg.botAutoroleId, 'Bot autorole');
      }
      return;
    }

    if (!cfg.autoroleId) return;

    if (cfg.requireScreening && member.pending) {
      this.#db.addEvent('info', 'autorole_wait', guild.id, `Очікування прийняття правил для ${label}`);
      return;
    }

    this.#scheduleAutorole(guild.id, member.id, cfg.autoroleId, cfg.autoroleDelaySec);
  }

  async #handleMemberRemove(member) {
    const guild = member.guild;
    const key = `${guild.id}:${member.id}`;
    const timer = this.#pendingTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.#pendingTimers.delete(key);
    }

    const cfg = this.#db.getGuildConfig(guild.id);
    const label = member.user?.tag || member.id;
    this.#db.addEvent('info', 'member_leave', guild.id, `Вийшов: ${label} (${member.id})`);

    if (cfg.logEnabled && cfg.logLeave && cfg.logChannelId) {
      const embed = new EmbedBuilder()
        .setColor(0xed4245)
        .setTitle('Учасник вийшов')
        .setDescription(`<@${member.id}> (${label})`)
        .addFields({ name: 'ID', value: member.id, inline: true })
        .setTimestamp();
      await this.#sendLog(guild, cfg.logChannelId, embed);
    }
  }

  async #handleMemberUpdate(oldMember, newMember) {
    const guild = newMember.guild;
    const cfg = this.#db.getGuildConfig(guild.id);

    if (oldMember.pending === true && newMember.pending === false) {
      if (!newMember.user.bot && cfg.autoroleEnabled && cfg.autoroleId && cfg.requireScreening) {
        this.#scheduleAutorole(guild.id, newMember.id, cfg.autoroleId, cfg.autoroleDelaySec);
      }
    }

    if (oldMember.partial || !cfg.logEnabled || !cfg.logChannelId) return;

    if (cfg.logRoles) {
      const oldRoles = oldMember.roles.cache;
      const newRoles = newMember.roles.cache;
      const added = newRoles.filter((role) => role.id !== guild.id && !oldRoles.has(role.id));
      const removed = oldRoles.filter((role) => role.id !== guild.id && !newRoles.has(role.id));

      if (added.size || removed.size) {
        const changedIds = new Set([...added.keys(), ...removed.keys()]);
        const audit = await this.#fetchAuditExecutor(guild, AuditLogEvent.MemberRoleUpdate, newMember.id, {
          match: (entry) => {
            if (!Array.isArray(entry.changes) || !entry.changes.length) return true;
            return entry.changes.some((change) => {
              if (change.key !== '$add' && change.key !== '$remove') return false;
              const list = Array.isArray(change.new)
                ? change.new
                : Array.isArray(change.old)
                  ? change.old
                  : [];
              return list.some((item) => item?.id && changedIds.has(String(item.id)));
            });
          }
        });

        const executor = audit?.executor || null;
        const embed = new EmbedBuilder()
          .setColor(0x5865f2)
          .setTitle('Зміна ролей')
          .setDescription(`${newMember} (${newMember.user.tag})`)
          .setTimestamp();

        const summaryParts = [];
        if (added.size) {
          embed.addFields({
            name: 'Додано',
            value: [...added.values()].map((r) => `<@&${r.id}>`).join(', ').slice(0, 1024)
          });
          summaryParts.push(`+${[...added.values()].map((r) => r.name).join(', ')}`);
        }

        if (removed.size) {
          embed.addFields({
            name: 'Знято',
            value: [...removed.values()].map((r) => `<@&${r.id}>`).join(', ').slice(0, 1024)
          });
          summaryParts.push(`-${[...removed.values()].map((r) => r.name).join(', ')}`);
        }

        if (executor) {
          embed.addFields({ name: 'Змінив', value: `${executor} (${executor.tag})` });
        }

        const bySuffix = executor ? ` (від ${executor.tag})` : '';
        this.#db.addEvent(
          'info',
          'role_change',
          guild.id,
          `Ролі ${newMember.user.tag}: ${summaryParts.join(' | ')}${bySuffix}`
        );

        await this.#sendLog(guild, cfg.logChannelId, embed);
      }
    }

    if (cfg.logNicknames && oldMember.nickname !== newMember.nickname) {
      const oldNick = oldMember.nickname || 'Без нікнейма';
      const newNick = newMember.nickname || 'Без нікнейма';
      const audit = await this.#fetchAuditExecutor(guild, AuditLogEvent.MemberUpdate, newMember.id, {
        match: (entry) => {
          if (!Array.isArray(entry.changes)) return false;
          return entry.changes.some(
            (change) => change.key === 'nick' && (change.new ?? null) === (newMember.nickname ?? null)
          );
        }
      });

      const executor = audit?.executor || null;
      const embed = new EmbedBuilder()
        .setColor(0xe3a33a)
        .setTitle('Зміна нікнейма')
        .setDescription(`${newMember} (${newMember.user.tag})`)
        .addFields(
          { name: 'Було', value: oldNick.slice(0, 1024), inline: true },
          { name: 'Стало', value: newNick.slice(0, 1024), inline: true }
        )
        .setTimestamp();

      if (executor) {
        embed.addFields({ name: 'Змінив', value: `${executor} (${executor.tag})` });
      }

      const bySuffix = executor ? ` (від ${executor.tag})` : '';
      this.#db.addEvent(
        'info',
        'member_nick',
        guild.id,
        `Нікнейм ${newMember.user.tag}: "${oldNick}" → "${newNick}"${bySuffix}`
      );

      await this.#sendLog(guild, cfg.logChannelId, embed);
    }
  }

  async #handleVoiceStateUpdate(oldState, newState) {
    const guild = newState.guild || oldState.guild;
    if (!guild) return;

    if (this.#musicManager && this.#client?.user) {
      this.#musicManager.handleVoiceStateUpdate(oldState, newState, this.#client.user.id);
    }

    const cfg = this.#db.getGuildConfig(guild.id);
    if (!cfg.logEnabled || !cfg.logVoice || !cfg.logChannelId) return;

    const oldChannelId = oldState.channelId;
    const newChannelId = newState.channelId;
    if (oldChannelId === newChannelId) return;

    const member = newState.member || oldState.member;
    const userId = newState.id || oldState.id;
    const userTag = member?.user?.tag || userId;
    const userLabel = member ? `${member} (${userTag})` : `<@${userId}>`;
    const oldName = oldState.channel?.name || oldChannelId;
    const newName = newState.channel?.name || newChannelId;

    let embed;
    if (!oldChannelId && newChannelId) {
      embed = new EmbedBuilder()
        .setColor(0x3ba55d)
        .setTitle('Вхід у голосовий канал')
        .setDescription(userLabel)
        .addFields({ name: 'Канал', value: `<#${newChannelId}> (${newName})` })
        .setTimestamp();
      this.#db.addEvent('info', 'voice_join', guild.id, `${userTag} зайшов у голос #${newName}`);
    } else if (oldChannelId && !newChannelId) {
      embed = new EmbedBuilder()
        .setColor(0xed4245)
        .setTitle('Вихід із голосового каналу')
        .setDescription(userLabel)
        .addFields({ name: 'Канал', value: `<#${oldChannelId}> (${oldName})` })
        .setTimestamp();
      this.#db.addEvent('info', 'voice_leave', guild.id, `${userTag} вийшов із голосу #${oldName}`);
    } else {
      embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle('Переміщення між голосовими каналами')
        .setDescription(userLabel)
        .addFields(
          { name: 'Звідки', value: `<#${oldChannelId}> (${oldName})`, inline: true },
          { name: 'Куди', value: `<#${newChannelId}> (${newName})`, inline: true }
        )
        .setTimestamp();
      this.#db.addEvent('info', 'voice_move', guild.id, `${userTag} перейшов із #${oldName} до #${newName}`);
    }

    await this.#sendLog(guild, cfg.logChannelId, embed);
  }

  async #handleBanChange(ban, isBanned) {
    const guild = ban.guild;
    const cfg = this.#db.getGuildConfig(guild.id);
    const label = ban.user?.tag || ban.user?.id || 'невідомо';
    const auditType = isBanned ? AuditLogEvent.MemberBanAdd : AuditLogEvent.MemberBanRemove;
    const audit = cfg.logEnabled && cfg.logBans && cfg.logChannelId
      ? await this.#fetchAuditExecutor(guild, auditType, ban.user.id)
      : null;

    const executor = audit?.executor || null;
    const reason = ban.reason || audit?.reason || 'Не вказана';
    const bySuffix = executor ? ` (від ${executor.tag})` : '';

    this.#db.addEvent(
      'warn',
      isBanned ? 'member_ban' : 'member_unban',
      guild.id,
      `${isBanned ? 'Бан' : 'Розбан'}: ${label}${bySuffix}`
    );

    if (!cfg.logEnabled || !cfg.logBans || !cfg.logChannelId) return;

    const embed = new EmbedBuilder()
      .setColor(isBanned ? 0xed4245 : 0x3ba55d)
      .setTitle(isBanned ? 'Бан учасника' : 'Розбан учасника')
      .setDescription(`<@${ban.user.id}> (${label})`)
      .addFields({ name: 'Причина', value: reason.slice(0, 1024) })
      .setTimestamp();

    if (executor) {
      embed.addFields({
        name: isBanned ? 'Забанив' : 'Розбанив',
        value: `${executor} (${executor.tag})`
      });
    }

    await this.#sendLog(guild, cfg.logChannelId, embed);
  }

  #scheduleAutorole(guildId, userId, roleId, delaySec) {
    const key = `${guildId}:${userId}`;
    const existing = this.#pendingTimers.get(key);
    if (existing) clearTimeout(existing);

    const delayMs = Math.max(0, Number(delaySec) || 0) * 1000;
    if (delayMs === 0) {
      void this.#assignAutorole(guildId, userId, roleId, 'Autorole');
      return;
    }

    const timer = setTimeout(() => {
      this.#pendingTimers.delete(key);
      void this.#assignAutorole(guildId, userId, roleId, 'Autorole');
    }, delayMs);

    this.#pendingTimers.set(key, timer);
  }

  async #assignAutorole(guildId, userId, roleId, reason) {
    try {
      if (!this.#client?.isReady()) return;
      const guild = this.#client.guilds.cache.get(guildId);
      if (!guild) return;

      const member = await guild.members.fetch(userId).catch(() => null);
      if (!member) return;
      if (member.roles.cache.has(roleId)) return;

      const role = guild.roles.cache.get(roleId) || (await guild.roles.fetch(roleId).catch(() => null));
      if (!role) {
        this.#db.addEvent('error', 'autorole_error', guildId, `Роль ${roleId} не знайдено`);
        return;
      }

      const me = guild.members.me || (await guild.members.fetchMe());
      if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) {
        this.#db.addEvent('error', 'autorole_error', guildId, 'Немає права Manage Roles');
        return;
      }

      if (role.managed || role.position >= me.roles.highest.position) {
        this.#db.addEvent('error', 'autorole_error', guildId, `Недостатньо прав для видачі ролі "${role.name}"`);
        return;
      }

      await member.roles.add(roleId, reason);
      const label = reason === 'Bot autorole' ? 'автороль бота' : 'роль';
      this.#db.addEvent('info', 'autorole_assigned', guildId, `Видано ${label} "${role.name}" для ${member.user.tag}`);
    } catch (err) {
      this.#db.addEvent('error', 'autorole_error', guildId, `Помилка авторолі: ${err.message}`);
    }
  }

  async startBulkAutorole(guildId, { target = 'all', autoroleId, botAutoroleId, respectScreening = true } = {}) {
    if (!this.#client?.isReady()) {
      throw createHttpError(400, 'Бот зараз не запущений');
    }
    const guild = this.#client.guilds.cache.get(guildId);
    if (!guild) {
      throw createHttpError(404, 'Сервер не знайдено');
    }

    const existingJob = this.#bulkJobs.get(guildId);
    if (existingJob?.running) {
      throw createHttpError(409, 'Масова видача вже виконується');
    }

    const saved = this.#db.getGuildConfig(guildId);
    const humanRoleId = autoroleId !== undefined ? autoroleId : saved.autoroleId;
    const botRoleId = botAutoroleId !== undefined ? botAutoroleId : saved.botAutoroleId;
    const wantsHumans = target === 'humans' || target === 'all';
    const wantsBots = target === 'bots' || target === 'all';

    if (target === 'humans' && !humanRoleId) {
      throw createHttpError(400, 'Оберіть роль для учасників');
    }
    if (target === 'bots' && !botRoleId) {
      throw createHttpError(400, 'Оберіть роль для ботів');
    }
    if (target === 'all' && !humanRoleId && !botRoleId) {
      throw createHttpError(400, 'Оберіть хоча б одну роль для масової видачі');
    }

    const me = guild.members.me || (await guild.members.fetchMe());
    if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) {
      throw createHttpError(400, 'У бота немає права Manage Roles');
    }

    const fetchAndValidateRole = async (roleId, label) => {
      if (!roleId) return null;
      const role = guild.roles.cache.get(roleId) || (await guild.roles.fetch(roleId).catch(() => null));
      if (!role) throw createHttpError(400, `${label} не знайдено`);
      if (role.managed || role.position >= me.roles.highest.position) {
        throw createHttpError(400, `Недостатньо прав для видачі ролі "${role.name}"`);
      }
      return role;
    };

    const humanRole = wantsHumans ? await fetchAndValidateRole(humanRoleId, 'Роль для учасників') : null;
    const botRole = wantsBots ? await fetchAndValidateRole(botRoleId, 'Роль для ботів') : null;

    const job = {
      guildId,
      status: 'running',
      running: true,
      cancelled: false,
      target,
      total: 0,
      processed: 0,
      assigned: 0,
      alreadyHas: 0,
      skipped: 0,
      failed: 0,
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null
    };

    this.#bulkJobs.set(guildId, job);
    this.#emitBulk(job);

    void this.#runBulkAutorole(guild, job, { humanRole, botRole, target, respectScreening });
    return this.#serializeBulkJob(job);
  }

  async #runBulkAutorole(guild, job, { humanRole, botRole, target, respectScreening }) {
    try {
      const members = await guild.members.fetch();
      const queue = [];

      for (const member of members.values()) {
        if (member.user.bot) {
          if (target === 'humans' || !botRole) continue;
          if (member.roles.cache.has(botRole.id)) {
            job.alreadyHas += 1;
          } else {
            queue.push({ member, role: botRole });
          }
          continue;
        }

        if (target === 'bots' || !humanRole) continue;
        if (respectScreening && member.pending) {
          job.skipped += 1;
          continue;
        }
        if (member.roles.cache.has(humanRole.id)) {
          job.alreadyHas += 1;
        } else {
          queue.push({ member, role: humanRole });
        }
      }

      job.total = queue.length;
      this.#emitBulk(job);
      this.#db.addEvent(
        'info',
        'bulk_autorole',
        guild.id,
        `Масова видача запущена: до видачі ${job.total}, вже мають ${job.alreadyHas}, пропущено ${job.skipped}`
      );

      for (let i = 0; i < queue.length; i += 1) {
        if (job.cancelled || !this.#client?.isReady()) {
          job.cancelled = true;
          break;
        }

        const item = queue[i];
        try {
          await item.member.roles.add(item.role.id, 'Bulk autorole');
          job.assigned += 1;
        } catch (err) {
          job.failed += 1;
          job.error = err.message;
        }

        job.processed += 1;
        const shouldEmit = job.total <= 20 || job.processed % 3 === 0 || i === queue.length - 1;
        if (shouldEmit) {
          this.#emitBulk(job);
        }

        if (i < queue.length - 1 && !job.cancelled) {
          await sleep(BULK_DELAY_MS);
        }
      }

      job.running = false;
      job.status = job.cancelled ? 'cancelled' : 'completed';
      job.finishedAt = new Date().toISOString();

      const level = job.failed > 0 ? 'warn' : 'info';
      const prefix = job.cancelled ? 'Масову видачу зупинено' : 'Масову видачу завершено';
      this.#db.addEvent(
        level,
        'bulk_autorole',
        guild.id,
        `${prefix}: видано ${job.assigned}/${job.total}, вже мали ${job.alreadyHas}, пропущено ${job.skipped}, помилок ${job.failed}`
      );
      this.#emitBulk(job);
    } catch (err) {
      job.running = false;
      job.status = 'error';
      job.error = err.message;
      job.finishedAt = new Date().toISOString();
      this.#db.addEvent('error', 'bulk_autorole', guild.id, `Помилка масової видачі: ${err.message}`);
      this.#emitBulk(job);
    }
  }

  async #sendLog(guild, channelId, embed) {
    try {
      const channel = guild.channels.cache.get(channelId) || (await guild.channels.fetch(channelId).catch(() => null));
      if (!channel || !channel.isTextBased()) {
        this.#db.addEvent('error', 'log_error', guild.id, `Канал логів ${channelId} не знайдено`);
        return;
      }

      const me = guild.members.me || (await guild.members.fetchMe());
      const perms = channel.permissionsFor(me);
      if (!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
        this.#db.addEvent('error', 'log_error', guild.id, `Немає прав на запис у #${channel.name}`);
        return;
      }

      await channel.send({ embeds: [embed] });
    } catch (err) {
      this.#db.addEvent('error', 'log_error', guild.id, `Помилка надсилання лога: ${err.message}`);
    }
  }

  getGuilds() {
    if (!this.#client?.isReady()) return [];
    return this.#client.guilds.cache.map((guild) => {
      const me = guild.members.me;
      return {
        id: guild.id,
        name: guild.name,
        iconUrl: guild.iconURL({ size: 64 }),
        memberCount: guild.memberCount,
        canManageRoles: Boolean(me?.permissions.has(PermissionFlagsBits.ManageRoles)),
        canViewAuditLog: Boolean(me?.permissions.has(PermissionFlagsBits.ViewAuditLog)),
        config: this.#db.getGuildConfig(guild.id)
      };
    });
  }

  async getGuildDetails(guildId) {
    if (!this.#client?.isReady()) {
      throw createHttpError(400, 'Бот зараз не запущений');
    }
    const guild = this.#client.guilds.cache.get(guildId);
    if (!guild) return null;

    const me = guild.members.me || (await guild.members.fetchMe());
    const canManageRoles = me.permissions.has(PermissionFlagsBits.ManageRoles);
    const canViewAuditLog = me.permissions.has(PermissionFlagsBits.ViewAuditLog);

    const fetchedRoles = await guild.roles.fetch().catch(() => guild.roles.cache);
    const roles = [...fetchedRoles.values()]
      .filter((role) => role.id !== guild.id)
      .sort((a, b) => b.position - a.position)
      .map((role) => ({
        id: role.id,
        name: role.name,
        color: role.hexColor,
        position: role.position,
        managed: role.managed,
        assignable: Boolean(canManageRoles && !role.managed && role.position < me.roles.highest.position)
      }));

    const fetchedChannels = await guild.channels.fetch().catch(() => guild.channels.cache);
    const channels = [...fetchedChannels.values()]
      .filter(
        (ch) =>
          ch &&
          (ch.type === ChannelType.GuildText || ch.type === ChannelType.GuildAnnouncement)
      )
      .sort((a, b) => a.rawPosition - b.rawPosition)
      .map((ch) => {
        const perms = ch.permissionsFor(me);
        const canSend = Boolean(
          perms?.has([
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.EmbedLinks
          ])
        );
        return {
          id: ch.id,
          name: ch.name,
          parentName: ch.parent?.name || '',
          canSend
        };
      });

    return {
      id: guild.id,
      name: guild.name,
      iconUrl: guild.iconURL({ size: 64 }),
      memberCount: guild.memberCount,
      canManageRoles,
      canViewAuditLog,
      botHighestRole: me.roles.highest.name,
      roles,
      channels,
      config: this.#db.getGuildConfig(guild.id),
      bulkJob: this.getBulkStatus(guildId)
    };
  }

  async sendTestLog(guildId, channelId) {
    if (!this.#client?.isReady()) {
      throw createHttpError(400, 'Бот зараз не запущений');
    }
    const guild = this.#client.guilds.cache.get(guildId);
    if (!guild) {
      throw createHttpError(404, 'Сервер не знайдено');
    }
    const channel = guild.channels.cache.get(channelId) || (await guild.channels.fetch(channelId).catch(() => null));
    if (!channel || !channel.isTextBased()) {
      throw createHttpError(404, 'Текстовий канал не знайдено');
    }

    const me = guild.members.me || (await guild.members.fetchMe());
    const perms = channel.permissionsFor(me);
    if (!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
      throw createHttpError(400, `У бота немає прав View/Send/Embed у каналі #${channel.name}`);
    }

    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('Тестовий лог')
      .setDescription('Канал логів працює коректно.')
      .setTimestamp();

    await channel.send({ embeds: [embed] });
    this.#db.addEvent('info', 'test_log', guildId, `Надіслано тест у #${channel.name}`);
  }

  #clearTimers() {
    for (const timer of this.#pendingTimers.values()) {
      clearTimeout(timer);
    }
    this.#pendingTimers.clear();
  }
}
