import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { fetchTrackInput } from './extractor.js';
import {
  errorEmbed,
  infoEmbed,
  playlistSummaryEmbed,
  queuedPlaylistEmbed,
  queuedTrackEmbed,
  warningEmbed
} from './messages.js';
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

function ephemeralPayload(embed) {
  return {
    embeds: [embed],
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] }
  };
}

function editPayload(embed) {
  return {
    embeds: [embed],
    allowedMentions: { parse: [] }
  };
}

function playlistSummary(result, queued, from, to) {
  return playlistSummaryEmbed({
    playlistTitle: result.playlistTitle,
    rangeStart: result.rangeStart,
    rangeEnd: result.rangeEnd,
    totalInPlaylist: result.totalInPlaylist,
    addedCount: result.tracks.length,
    skippedCount: result.skippedCount,
    capped: result.capped,
    from,
    to,
    firstPosition: queued.started ? null : queued.firstPosition,
    lastPosition: queued.started ? null : queued.lastPosition,
    started: queued.started
  });
}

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

    const replyEphemeral = (embed) => interaction.reply(ephemeralPayload(embed));
    const editEphemeral = (embed) => interaction.editReply(editPayload(embed));

    if (!interaction.inGuild()) {
      await replyEphemeral(warningEmbed('Сервер', 'Команди працюють лише на сервері.'));
      return true;
    }

    const allowedRaw = configStore.getSettings().allowed_user_ids;
    const allowedUsers = new Set(allowedRaw ? allowedRaw.split(',').filter(Boolean) : []);
    if (allowedUsers.size > 0 && !allowedUsers.has(interaction.user.id)) {
      await replyEphemeral(warningEmbed('Доступ', 'Цей бот доступний лише власнику.'));
      return true;
    }

    try {
      if (interaction.commandName === 'leave') {
        const access = checkVoiceAccess(interaction, { requireExisting: true });
        if (access.error) {
          await replyEphemeral(warningEmbed('Голосовий канал', access.error));
          return true;
        }
        const left = musicManager.leave(interaction.guildId);
        await replyEphemeral(
          left
            ? infoEmbed('Вихід із каналу', 'Вийшов із каналу та очистив чергу.')
            : infoEmbed('Голосовий канал', 'Бот не був у голосовому каналі.')
        );
        return true;
      }

      if (interaction.commandName === 'pause') {
        const access = checkVoiceAccess(interaction, { requireExisting: true });
        if (access.error) {
          await replyEphemeral(warningEmbed('Голосовий канал', access.error));
          return true;
        }
        const res = musicManager.togglePause(interaction.guildId);
        if (!res.ok) {
          await replyEphemeral(warningEmbed('Пауза', res.message));
          return true;
        }
        const resumed = res.message === 'Відтворення продовжено.';
        await replyEphemeral(
          resumed
            ? infoEmbed('Відтворення продовжено', 'Музику знову чути в голосовому каналі.')
            : infoEmbed('Пауза', 'Відтворення призупинено.')
        );
        return true;
      }

      if (interaction.commandName === 'next' || interaction.commandName === 'prev') {
        const access = checkVoiceAccess(interaction, { requireExisting: true });
        if (access.error) {
          await replyEphemeral(warningEmbed('Голосовий канал', access.error));
          return true;
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const res =
          interaction.commandName === 'next'
            ? await musicManager.next(interaction.guildId)
            : await musicManager.prev(interaction.guildId);

        if (!res.ok) {
          await editEphemeral(errorEmbed('Не вдалося перемкнути трек', res.message || 'Перемикання скасовано.'));
          return true;
        }
        if (res.message === 'Це був останній трек у черзі.') {
          await editEphemeral(infoEmbed('Кінець черги', 'Це був останній трек у черзі.'));
          return true;
        }
        const restarted = res.message.startsWith('Перезапущено перший трек');
        await editEphemeral(
          infoEmbed(
            interaction.commandName === 'next' ? 'Наступний трек' : 'Попередній трек',
            restarted ? 'Перший трек перезапущено.' : 'Трек перемкнуто.'
          )
        );
        return true;
      }

      if (interaction.commandName === 'play') {
        const access = checkVoiceAccess(interaction);
        if (access.error) {
          await replyEphemeral(warningEmbed('Голосовий канал', access.error));
          return true;
        }

        const rawUrl = interaction.options.getString('url', true).trim();
        const from = interaction.options.getInteger('from');
        const to = interaction.options.getInteger('to');

        if (from !== null && to !== null && to < from) {
          await replyEphemeral(warningEmbed('Невірний діапазон', 'Параметр to не може бути меншим за from.'));
          return true;
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const input = await inspectInputUrl(rawUrl, from, to);
        if (input.kind === 'unsupported_spotify') {
          await editEphemeral(
            warningEmbed('Spotify не підтримується', 'Кинь прямий лінк на YouTube, SoundCloud або аудіофайл.')
          );
          return true;
        }

        const result = await fetchTrackInput(input, { from, to }, configStore);
        const queued = await musicManager.enqueueAndPlay(access.memberChannel, interaction.channel, result.tracks);

        if (!queued.started) {
          const publicEmbed = result.isPlaylist
            ? queuedPlaylistEmbed({
                playlistTitle: result.playlistTitle,
                tracks: result.tracks,
                firstPosition: queued.firstPosition,
                lastPosition: queued.lastPosition
              })
            : queuedTrackEmbed({
                track: result.tracks[0],
                position: queued.firstPosition,
                total: queued.total
              });

          if (interaction.channel?.send) {
            await interaction.channel
              .send({ embeds: [publicEmbed], allowedMentions: { parse: [] } })
              .catch(() => {});
          }

          await editEphemeral(
            result.isPlaylist
              ? playlistSummary(result, queued, from, to)
              : infoEmbed('Черга', `Трек додано в чергу на позицію #${queued.firstPosition}.`)
          );
          return true;
        }

        if (!queued.ok) {
          await editEphemeral(
            errorEmbed('Не вдалося почати відтворення', queued.message || 'Спробуй ще раз.')
          );
          return true;
        }

        await editEphemeral(
          result.isPlaylist
            ? playlistSummary(result, queued, from, to)
            : infoEmbed('Відтворення', 'Трек запущено.')
        );
        return true;
      }
    } catch (err) {
      const text = err?.message || 'Сталася помилка.';
      const embed = errorEmbed('Помилка команди', text);
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(editPayload(embed)).catch(() => {});
      } else {
        await interaction.reply(ephemeralPayload(embed)).catch(() => {});
      }
      return true;
    }

    return false;
  };
}
