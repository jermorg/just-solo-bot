import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { fetchTrackInput } from './extractor.js';
import { inspectInputUrl } from './url.js';

export const musicCommands = [
  new SlashCommandBuilder()
    .setName('play')
    .setDescription('Відтворити пряме посилання на трек або плейліст')
    .addStringOption((opt) =>
      opt.setName('url').setDescription('Пряме http/https посилання').setRequired(true)
    )
    .addIntegerOption((opt) =>
      opt.setName('from').setDescription('Початковий трек плейліста (з 1)').setMinValue(1).setRequired(false)
    )
    .addIntegerOption((opt) =>
      opt.setName('to').setDescription('Кінцевий трек плейліста').setMinValue(1).setRequired(false)
    ),
  new SlashCommandBuilder().setName('pause').setDescription('Пауза або продовження відтворення'),
  new SlashCommandBuilder().setName('next').setDescription('Наступний трек'),
  new SlashCommandBuilder().setName('prev').setDescription('Попередній трек'),
  new SlashCommandBuilder().setName('leave').setDescription('Вийти з голосового каналу та очистити чергу')
].map((cmd) => cmd.toJSON());

const MUSIC_COMMAND_NAMES = new Set(musicCommands.map((c) => c.name));

export function createMusicInteractionHandler({ musicManager, configStore }) {
  function checkVoiceAccess(interaction, { requireExisting = false } = {}) {
    const memberChannel = interaction.member?.voice?.channel;
    const botChannelId = interaction.guild?.members?.me?.voice?.channelId || null;

    if (requireExisting && !botChannelId) {
      return { error: 'Бот зараз не в голосовому каналі.' };
    }
    if (!memberChannel) {
      return { error: 'Спочатку зайди в голосовий канал.' };
    }
    if (botChannelId && memberChannel.id !== botChannelId) {
      return { error: 'Треба бути в тому самому голосовому каналі, що й бот.' };
    }
    if (!botChannelId && !memberChannel.joinable) {
      return { error: 'У мене немає прав підключитися до цього голосового каналу.' };
    }
    return { memberChannel };
  }

  return async function handleMusicInteraction(interaction) {
    if (!interaction.isChatInputCommand()) return false;
    if (!MUSIC_COMMAND_NAMES.has(interaction.commandName)) return false;

    if (!interaction.inGuild()) {
      await interaction.reply({ content: 'Команди працюють лише на сервері.', flags: MessageFlags.Ephemeral });
      return true;
    }

    const allowedRaw = configStore.getSettings().allowed_user_ids;
    const allowedUsers = new Set(allowedRaw ? allowedRaw.split(',').filter(Boolean) : []);
    if (allowedUsers.size > 0 && !allowedUsers.has(interaction.user.id)) {
      await interaction.reply({ content: 'Цей бот доступний лише власнику.', flags: MessageFlags.Ephemeral });
      return true;
    }

    try {
      if (interaction.commandName === 'leave') {
        const access = checkVoiceAccess(interaction, { requireExisting: true });
        if (access.error) {
          await interaction.reply({ content: access.error, flags: MessageFlags.Ephemeral });
          return true;
        }
        musicManager.leave(interaction.guildId);
        await interaction.reply('Вийшов із каналу та очистив чергу.');
        return true;
      }

      if (interaction.commandName === 'pause') {
        const access = checkVoiceAccess(interaction, { requireExisting: true });
        if (access.error) {
          await interaction.reply({ content: access.error, flags: MessageFlags.Ephemeral });
          return true;
        }
        const res = musicManager.togglePause(interaction.guildId);
        await interaction.reply(res.message);
        return true;
      }

      if (interaction.commandName === 'next' || interaction.commandName === 'prev') {
        const access = checkVoiceAccess(interaction, { requireExisting: true });
        if (access.error) {
          await interaction.reply({ content: access.error, flags: MessageFlags.Ephemeral });
          return true;
        }
        await interaction.deferReply();
        const res =
          interaction.commandName === 'next'
            ? await musicManager.next(interaction.guildId)
            : await musicManager.prev(interaction.guildId);
        await interaction.editReply(res.message);
        return true;
      }

      if (interaction.commandName === 'play') {
        const access = checkVoiceAccess(interaction);
        if (access.error) {
          await interaction.reply({ content: access.error, flags: MessageFlags.Ephemeral });
          return true;
        }

        const rawUrl = interaction.options.getString('url', true).trim();
        const from = interaction.options.getInteger('from');
        const to = interaction.options.getInteger('to');

        if (from !== null && to !== null && to < from) {
          await interaction.reply({ content: 'Параметр to не може бути меншим за from.', flags: MessageFlags.Ephemeral });
          return true;
        }

        await interaction.deferReply();

        const input = await inspectInputUrl(rawUrl, from, to);
        if (input.kind === 'unsupported_spotify') {
          await interaction.editReply('Посилання Spotify не підтримуються (текстовий пошук вимкнено). Кинь прямий лінк на YouTube, SoundCloud або аудіофайл.');
          return true;
        }

        const result = await fetchTrackInput(input, { from, to }, configStore);
        const queued = await musicManager.enqueueAndPlay(access.memberChannel, interaction.channel, result.tracks);

        const parts = [];
        if (result.isPlaylist) {
          parts.push(`Плейліст: взято ${result.rangeStart}–${result.rangeEnd} із ${result.totalInPlaylist} (${result.tracks.length} треків).`);
          if (result.skippedCount > 0) parts.push(`Пропущено недоступних/довгих: ${result.skippedCount}.`);
          if (result.capped || (from === null && to === null && result.rangeEnd < result.totalInPlaylist)) {
            parts.push('Щоб вибрати інший діапазон — вкажи from/to.');
          }
        }

        if (queued.started) {
          parts.push(queued.ok ? `Зараз грає: ${queued.line}` : queued.message || 'Не вдалося почати відтворення.');
        } else if (result.isPlaylist) {
          parts.push(`Додано в чергу: позиції ${queued.firstPosition}–${queued.lastPosition}.`);
        } else {
          parts.push(`Додано в чергу [#${queued.firstPosition}]: ${result.tracks[0].title}`);
        }

        await interaction.editReply(parts.join('\n'));
        return true;
      }
    } catch (err) {
      const text = err?.message || 'Сталася помилка.';
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(text).catch(() => {});
      } else {
        await interaction.reply({ content: text, flags: MessageFlags.Ephemeral }).catch(() => {});
      }
      return true;
    }

    return false;
  };
}
