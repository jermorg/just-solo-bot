import { EmbedBuilder } from 'discord.js';
import { formatDuration } from './url.js';

export const MUSIC_EMBED_COLOR = 0x5865f2;

const COLOR_INFO = MUSIC_EMBED_COLOR;
const COLOR_QUEUED = 0x3b9eff;
const COLOR_WARNING = 0xe3a33a;
const COLOR_ERROR = 0xed4245;

const SOURCE_LABELS = {
  'yt-dlp': 'yt-dlp',
  cobalt: 'Cobalt',
  direct: 'Пряме посилання'
};

function truncate(value, max = 256) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim() || 'Без назви';
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function safeHttpUrl(value) {
  try {
    const url = new URL(String(value ?? ''));
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.toString();
  } catch {}
  return null;
}

function sourceLabel(source) {
  return SOURCE_LABELS[source] || source || 'Невідомо';
}

function durationLabel(duration) {
  return Number.isFinite(duration) && duration > 0 ? formatDuration(duration) : 'Невідомо';
}

function baseEmbed(title, description, color) {
  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(truncate(title, 256));
  if (description) embed.setDescription(truncate(description, 4096));
  return embed;
}

export function infoEmbed(title, description) {
  return baseEmbed(title, description, COLOR_INFO);
}

export function warningEmbed(title, description) {
  return baseEmbed(title, description, COLOR_WARNING);
}

export function errorEmbed(title, description) {
  return baseEmbed(title, description, COLOR_ERROR);
}

export function nowPlayingEmbed({ track, position, total, source }) {
  const embed = new EmbedBuilder()
    .setColor(MUSIC_EMBED_COLOR)
    .setAuthor({ name: 'Зараз грає' })
    .setTitle(truncate(track?.title, 256))
    .addFields(
      { name: 'Тривалість', value: durationLabel(track?.duration), inline: true },
      { name: 'Черга', value: `${position} / ${total}`, inline: true },
      { name: 'Джерело', value: sourceLabel(source), inline: true }
    );

  const url = safeHttpUrl(track?.url);
  if (url) embed.setURL(url);
  const thumbnail = safeHttpUrl(track?.thumbnail);
  if (thumbnail) embed.setThumbnail(thumbnail);
  return embed;
}

export function queuedTrackEmbed({ track, position, total }) {
  const embed = new EmbedBuilder()
    .setColor(COLOR_QUEUED)
    .setAuthor({ name: 'Додано в чергу' })
    .setTitle(truncate(track?.title, 256))
    .addFields(
      { name: 'Позиція', value: total ? `${position} / ${total}` : `#${position}`, inline: true },
      { name: 'Тривалість', value: durationLabel(track?.duration), inline: true }
    );

  const url = safeHttpUrl(track?.url);
  if (url) embed.setURL(url);
  const thumbnail = safeHttpUrl(track?.thumbnail);
  if (thumbnail) embed.setThumbnail(thumbnail);
  return embed;
}

export function queuedPlaylistEmbed({ playlistTitle, tracks, firstPosition, lastPosition }) {
  const embed = new EmbedBuilder()
    .setColor(COLOR_QUEUED)
    .setAuthor({ name: 'Додано в чергу' })
    .setTitle(truncate(playlistTitle || 'Плейліст', 256))
    .addFields(
      { name: 'Треків', value: String(tracks.length), inline: true },
      { name: 'Позиції', value: `${firstPosition}–${lastPosition}`, inline: true }
    );

  const firstTrack = tracks[0];
  if (firstTrack?.title) {
    embed.addFields({ name: 'Перший трек', value: truncate(firstTrack.title, 1024) });
  }
  const thumbnail = safeHttpUrl(firstTrack?.thumbnail);
  if (thumbnail) embed.setThumbnail(thumbnail);
  return embed;
}

export function playlistSummaryEmbed({
  playlistTitle,
  rangeStart,
  rangeEnd,
  totalInPlaylist,
  addedCount,
  skippedCount = 0,
  capped = false,
  from = null,
  to = null,
  firstPosition = null,
  lastPosition = null,
  started = false
}) {
  const fields = [
    { name: 'Діапазон', value: `${rangeStart}–${rangeEnd} з ${totalInPlaylist}`, inline: true },
    { name: 'Додано', value: String(addedCount), inline: true }
  ];
  if (skippedCount > 0) {
    fields.push({ name: 'Пропущено', value: String(skippedCount), inline: true });
  }
  if (!started && Number.isInteger(firstPosition) && Number.isInteger(lastPosition)) {
    fields.push({ name: 'Позиції в черзі', value: `${firstPosition}–${lastPosition}`, inline: true });
  }

  const limited = capped || (from === null && to === null && rangeEnd < totalInPlaylist);
  const embed = new EmbedBuilder()
    .setColor(COLOR_QUEUED)
    .setAuthor({ name: 'Плейліст' })
    .setTitle(truncate(playlistTitle || 'Плейліст', 256))
    .addFields(fields);

  if (limited) {
    embed.setDescription('Щоб вибрати інший діапазон, вкажи from/to.');
  }
  return embed;
}
