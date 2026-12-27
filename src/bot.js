import {
  ChannelType,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  PermissionFlagsBits
} from 'discord.js';
import { config } from './config.js';

const LOGIN_TIMEOUT_MS = 30000;

export class BotManager {
  #db;
  #client = null;
  #status = 'stopped';
  #lastError = null;
  #startedAt = null;
  #transitionPromise = null;
  #pendingTimers = new Map();

  constructor(db) {
    this.#db = db;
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

  async #doStart(persist) {
    if (persist) this.#db.setSetting('bot_enabled', '1');

    if (!config.discordToken) {
      this.#status = 'error';
      this.#lastError = 'DISCORD_TOKEN не задано в змінних середовища';
      this.#db.addEvent('error', 'bot_error', null, this.#lastError);
      throw new Error(this.#lastError);
    }

    this.#status = 'starting';
    this.#lastError = null;

    const client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildModeration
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
      return this.getStatus();
    } catch (err) {
      this.#clearTimers();
      await client.destroy().catch(() => {});
      if (this.#client === client) this.#client = null;
      this.#status = 'error';
      this.#startedAt = null;
      this.#lastError = this.#formatGatewayError(err);
      this.#db.addEvent('error', 'bot_error', null, this.#lastError);
      throw new Error(this.#lastError);
    }
  }

  async #doStop(persist) {
    if (persist) this.#db.setSetting('bot_enabled', '0');
    this.#clearTimers();

    if (!this.#client) {
      this.#status = 'stopped';
      this.#startedAt = null;
      return this.getStatus();
    }

    this.#status = 'stopping';
    const client = this.#client;
    this.#client = null;
    await client.destroy().catch(() => {});
    this.#status = 'stopped';
    this.#startedAt = null;
    this.#db.addEvent('info', 'bot_stopped', null, 'Бота зупинено');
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
    });

    client.on(Events.ShardError, (err) => {
      if (this.#client !== client) return;
      this.#lastError = err.message;
      this.#db.addEvent('error', 'shard_error', null, err.message);
    });

    client.on(Events.ShardReconnecting, () => {
      if (this.#client !== client || this.#status === 'stopping') return;
      this.#status = 'starting';
    });

    client.on(Events.ShardResume, () => {
      if (this.#client !== client) return;
      this.#status = 'online';
      this.#lastError = null;
    });

    client.on(Events.ShardDisconnect, (event) => {
      if (this.#client !== client || this.#status === 'stopping') return;
      if (event?.code === 4004 || event?.code === 4014) {
        this.#status = 'error';
        this.#lastError = event.code === 4004
          ? 'Невірний DISCORD_TOKEN'
          : 'У Discord Developer Portal не ввімкнено Server Members Intent';
        this.#db.addEvent('error', 'shard_disconnect', null, this.#lastError);
      }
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

    client.on(Events.GuildBanAdd, (ban) => {
      void this.#handleBanChange(ban, true);
    });

    client.on(Events.GuildBanRemove, (ban) => {
      void this.#handleBanChange(ban, false);
    });
  }

  async #handleMemberAdd(member) {
    const guild = member.guild;
    const cfg = this.#db.getGuildConfig(guild.id);
    const label = member.user.tag;

    this.#db.addEvent('info', 'member_join', guild.id, `Приєднався: ${label} (${member.id})`);

    if (cfg.logEnabled && cfg.logJoin && cfg.logChannelId) {
      const embed = new EmbedBuilder()
        .setColor(0x2ea043)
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

    if (!cfg.autoroleEnabled || !cfg.autoroleId) return;
    if (cfg.ignoreBots && member.user.bot) return;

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
        .setColor(0xda3633)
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
      if (cfg.autoroleEnabled && cfg.autoroleId && cfg.requireScreening) {
        if (!(cfg.ignoreBots && newMember.user.bot)) {
          this.#scheduleAutorole(guild.id, newMember.id, cfg.autoroleId, cfg.autoroleDelaySec);
        }
      }
    }

    if (oldMember.partial || !cfg.logEnabled || !cfg.logRoles || !cfg.logChannelId) return;

    const oldRoles = oldMember.roles.cache;
    const newRoles = newMember.roles.cache;
    const added = newRoles.filter((role) => role.id !== guild.id && !oldRoles.has(role.id));
    const removed = oldRoles.filter((role) => role.id !== guild.id && !newRoles.has(role.id));

    if (!added.size && !removed.size) return;

    const embed = new EmbedBuilder()
      .setColor(0x58a6ff)
      .setTitle('Зміна ролей')
      .setDescription(`${newMember} (${newMember.user.tag})`)
      .setTimestamp();

    if (added.size) {
      embed.addFields({
        name: 'Додано',
        value: [...added.values()].map((r) => `<@&${r.id}>`).join(', ').slice(0, 1024)
      });
    }

    if (removed.size) {
      embed.addFields({
        name: 'Знято',
        value: [...removed.values()].map((r) => `<@&${r.id}>`).join(', ').slice(0, 1024)
      });
    }

    await this.#sendLog(guild, cfg.logChannelId, embed);
  }

  async #handleBanChange(ban, isBanned) {
    const guild = ban.guild;
    const cfg = this.#db.getGuildConfig(guild.id);
    const label = ban.user?.tag || ban.user?.id || 'невідомо';

    this.#db.addEvent(
      'warn',
      isBanned ? 'member_ban' : 'member_unban',
      guild.id,
      `${isBanned ? 'Бан' : 'Розбан'}: ${label}`
    );

    if (!cfg.logEnabled || !cfg.logBans || !cfg.logChannelId) return;

    const embed = new EmbedBuilder()
      .setColor(isBanned ? 0xf85149 : 0x3fb950)
      .setTitle(isBanned ? 'Бан учасника' : 'Розбан учасника')
      .setDescription(`<@${ban.user.id}> (${label})`)
      .addFields({ name: 'Причина', value: ban.reason || 'Не вказана' })
      .setTimestamp();

    await this.#sendLog(guild, cfg.logChannelId, embed);
  }

  #scheduleAutorole(guildId, userId, roleId, delaySec) {
    const key = `${guildId}:${userId}`;
    const existing = this.#pendingTimers.get(key);
    if (existing) clearTimeout(existing);

    const delayMs = Math.max(0, Number(delaySec) || 0) * 1000;
    if (delayMs === 0) {
      void this.#assignAutorole(guildId, userId, roleId);
      return;
    }

    const timer = setTimeout(() => {
      this.#pendingTimers.delete(key);
      void this.#assignAutorole(guildId, userId, roleId);
    }, delayMs);

    this.#pendingTimers.set(key, timer);
  }

  async #assignAutorole(guildId, userId, roleId) {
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

      await member.roles.add(roleId, 'Autorole');
      this.#db.addEvent('info', 'autorole_assigned', guildId, `Видано роль "${role.name}" для ${member.user.tag}`);
    } catch (err) {
      this.#db.addEvent('error', 'autorole_error', guildId, `Помилка авторолі: ${err.message}`);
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
        config: this.#db.getGuildConfig(guild.id)
      };
    });
  }

  async getGuildDetails(guildId) {
    if (!this.#client?.isReady()) {
      throw new Error('Бот зараз не запущений');
    }
    const guild = this.#client.guilds.cache.get(guildId);
    if (!guild) return null;

    const me = guild.members.me || (await guild.members.fetchMe());
    const canManageRoles = me.permissions.has(PermissionFlagsBits.ManageRoles);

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
      botHighestRole: me.roles.highest.name,
      roles,
      channels,
      config: this.#db.getGuildConfig(guild.id)
    };
  }

  async sendTestLog(guildId, channelId) {
    if (!this.#client?.isReady()) {
      throw new Error('Бот зараз не запущений');
    }
    const guild = this.#client.guilds.cache.get(guildId);
    if (!guild) {
      throw new Error('Сервер не знайдено');
    }
    const channel = guild.channels.cache.get(channelId) || (await guild.channels.fetch(channelId).catch(() => null));
    if (!channel || !channel.isTextBased()) {
      throw new Error('Текстовий канал не знайдено');
    }

    const me = guild.members.me || (await guild.members.fetchMe());
    const perms = channel.permissionsFor(me);
    if (!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
      throw new Error(`У бота немає прав View/Send/Embed у каналі #${channel.name}`);
    }

    const embed = new EmbedBuilder()
      .setColor(0x58a6ff)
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
