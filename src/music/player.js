import { spawn } from 'node:child_process';
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel
} from '@discordjs/voice';
import { resolveAudioStream } from './extractor.js';
import { errorEmbed, infoEmbed, nowPlayingEmbed } from './messages.js';
import { formatDuration } from './url.js';

const MAX_HISTORY = 100;
const MAX_UPCOMING = 200;
const MAX_CONSECUTIVE_ERRORS = 5;
const BLOCKED_HEADERS = new Set(['host', 'content-length', 'connection', 'accept-encoding']);

function buildFfmpegHeaders(headersObj) {
  if (!headersObj || typeof headersObj !== 'object') return '';
  const lines = [];
  for (const [k, v] of Object.entries(headersObj)) {
    const key = String(k).trim();
    const val = String(v ?? '').trim();
    if (!key || !val || BLOCKED_HEADERS.has(key.toLowerCase())) continue;
    if (/[\r\n]/.test(key) || /[\r\n]/.test(val)) continue;
    lines.push(`${key}: ${val}`);
  }
  return lines.length ? `${lines.join('\r\n')}\r\n` : '';
}

function extractYtdlpError(raw) {
  const lines = String(raw || '').split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (/^ERROR:/i.test(lines[i])) return lines[i].slice(0, 200);
  }
  return (lines.at(-1) || '').slice(0, 200);
}

function callOnStatus(fn, text, info) {
  try {
    Promise.resolve(fn(text, info)).catch(() => {});
  } catch {}
}

function statusPayload(embed) {
  return { embeds: [embed], allowedMentions: { parse: [] } };
}

function sendStatusMessage(state, meta, embed, kind) {
  if (!state?.textChannel?.send || meta.statusDeleted) return;
  if (!meta.statusMsgPromise) {
    meta.statusKind = kind;
    meta.statusMsgPromise = state.textChannel
      .send(statusPayload(embed))
      .then((msg) => {
        if (meta.statusDeleted) return null;
        meta.statusMsg = msg;
        return msg;
      })
      .catch(() => null);
    return;
  }
  meta.statusMsgPromise.then((msg) => {
    if (!msg || meta.statusDeleted) return;
    msg.edit(statusPayload(embed)).catch(() => {});
  });
}

function clearStatusMessage(meta) {
  if (!meta || meta.statusDeleted) return;
  meta.statusDeleted = true;
  if (meta.statusMsg?.delete) {
    meta.statusMsg.delete().catch(() => {});
    meta.statusMsg = null;
    return;
  }
  if (meta.statusMsgPromise) {
    meta.statusMsgPromise.then((msg) => {
      if (msg?.delete) msg.delete().catch(() => {});
    });
  }
}

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class MusicManager {
  constructor(configStore, { onEvent } = {}) {
    this.configStore = configStore;
    this.onEvent = typeof onEvent === 'function' ? onEvent : null;
    this.guilds = new Map();
  }

  emitEvent(level, eventType, guildId, message) {
    if (!this.onEvent) return;
    try {
      this.onEvent(level, eventType, guildId, message);
    } catch {}
  }

  createGuildState(guildId) {
    const player = createAudioPlayer({
      behaviors: { noSubscriber: NoSubscriberBehavior.Pause }
    });

    const state = {
      guildId,
      textChannel: null,
      voiceChannelId: null,
      connection: null,
      player,
      queue: [],
      index: -1,
      ffmpeg: null,
      ytdlp: null,
      activeTrackMeta: null,
      playToken: 0,
      ended: true,
      idleTimer: null,
      consecutiveErrors: 0,
      intentionallyStopped: false
    };

    player.on(AudioPlayerStatus.Playing, () => {
      const meta = state.activeTrackMeta;
      if (!meta || state.intentionallyStopped || meta.audioStarted) return;
      meta.audioStarted = true;
      if (meta.onStatus) {
        callOnStatus(meta.onStatus, meta.readyLine, { phase: 'playing', embed: meta.readyEmbed });
        return;
      }
      if (meta.announce) {
        sendStatusMessage(state, meta, meta.readyEmbed, 'persistent');
        return;
      }
      if (meta.statusKind === 'temp') {
        clearStatusMessage(meta);
      }
    });

    player.on(AudioPlayerStatus.Idle, async () => {
      if (state.intentionallyStopped || state.ended) return;
      const meta = state.activeTrackMeta;
      const token = state.playToken;

      if (meta && (!meta.ffmpegClosed || !meta.ytdlpClosed)) {
        for (let i = 0; i < 10 && (!meta.ffmpegClosed || !meta.ytdlpClosed); i += 1) {
          await waitMs(50);
        }
      }
      if (token !== state.playToken || state.intentionallyStopped || state.ended) return;

      if (meta?.ytdlpFailed || meta?.ffmpegFailed) {
        state.consecutiveErrors += 1;
        const errParts = [];
        if (meta.fallbackError) errParts.push(meta.fallbackError);
        if (meta.ytdlpErrorLine) {
          errParts.push(meta.ytdlpErrorLine);
        } else if (meta.ytdlpFailed) {
          errParts.push(meta.ytdlpStderr || 'yt-dlp завершився з помилкою');
        } else {
          errParts.push(meta.stderr || 'FFmpeg завершився з помилкою');
        }
        const errorMessage = `${errParts.join(' | ')}. Пропускаю трек.`;
        const msg = `Помилка відтворення: ${errorMessage}`;
        this.emitEvent('error', 'music_error', guildId, msg);
        if (!meta.audioStarted && meta.onStatus) {
          callOnStatus(meta.onStatus, msg, {
            phase: 'error',
            embed: errorEmbed('Помилка відтворення', errorMessage)
          });
        } else {
          if (!meta.audioStarted) clearStatusMessage(meta);
          this.sendEmbed(state, errorEmbed('Помилка відтворення', errorMessage));
        }
        if (state.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
          state.ended = true;
          this.sendEmbed(state, errorEmbed('Відтворення зупинено', 'Забагато помилок підряд.'));
          this.scheduleIdleLeave(state);
          return;
        }
      } else {
        state.consecutiveErrors = 0;
      }

      await this.advanceAfterFinish(state);
    });

    player.on('error', async (err) => {
      if (state.intentionallyStopped) return;
      const meta = state.activeTrackMeta;
      const msg = `Збій плеєра: ${err.message}. Пропускаю трек.`;
      this.emitEvent('error', 'music_error', guildId, `Збій плеєра: ${err.message}`);
      this.killProcesses(state);
      state.consecutiveErrors += 1;
      if (meta?.onStatus && !meta.audioStarted) {
        callOnStatus(meta.onStatus, msg, {
          phase: 'error',
          embed: errorEmbed('Збій плеєра', `${err.message}. Пропускаю трек.`)
        });
      } else {
        this.sendEmbed(state, errorEmbed('Збій плеєра', `${err.message}. Пропускаю трек.`));
      }
      if (state.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        state.ended = true;
        this.sendEmbed(state, errorEmbed('Відтворення зупинено', 'Забагато помилок підряд.'));
        this.scheduleIdleLeave(state);
        return;
      }
      await this.advanceAfterFinish(state);
    });

    this.guilds.set(guildId, state);
    return state;
  }

  getState(guildId) {
    return this.guilds.get(guildId) || null;
  }

  sendEmbed(state, embed) {
    if (!state?.textChannel?.send) return;
    state.textChannel.send(statusPayload(embed)).catch(() => {});
  }

  clearIdleTimer(state) {
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
  }

  scheduleIdleLeave(state) {
    this.clearIdleTimer(state);
    const timeoutSec = this.configStore.getSettings().idle_timeout_sec;
    state.idleTimer = setTimeout(() => {
      this.sendEmbed(state, infoEmbed('Вихід із каналу', 'Бот вийшов із голосового каналу через простій.'));
      this.leave(state.guildId);
    }, timeoutSec * 1000);
    state.idleTimer.unref?.();
  }

  killProcesses(state) {
    if (state.activeTrackMeta) {
      state.activeTrackMeta.killedByUs = true;
      if (!state.activeTrackMeta.audioStarted || state.activeTrackMeta.statusKind === 'temp') {
        clearStatusMessage(state.activeTrackMeta);
      }
    }
    const ytdlpProc = state.ytdlp;
    const ffmpegProc = state.ffmpeg;
    state.ytdlp = null;
    state.ffmpeg = null;

    if (ytdlpProc && !ytdlpProc.killed) {
      try {
        ytdlpProc.stdout?.unpipe();
        ytdlpProc.stdout?.destroy();
        ytdlpProc.kill('SIGKILL');
      } catch {}
    }
    if (ffmpegProc && !ffmpegProc.killed) {
      try {
        ffmpegProc.stdin?.destroy();
        ffmpegProc.stdout?.destroy();
        ffmpegProc.kill('SIGKILL');
      } catch {}
    }
  }

  trimHistory(state) {
    if (state.index >= MAX_HISTORY) {
      const drop = state.index - MAX_HISTORY + 1;
      state.queue.splice(0, drop);
      state.index -= drop;
    }
  }

  async ensureConnection(voiceChannel, textChannel) {
    const guildId = voiceChannel.guild.id;
    let state = this.guilds.get(guildId) || this.createGuildState(guildId);
    state.textChannel = textChannel;

    if (
      state.connection &&
      state.voiceChannelId === voiceChannel.id &&
      state.connection.state.status !== VoiceConnectionStatus.Destroyed &&
      state.connection.state.status !== VoiceConnectionStatus.Disconnected
    ) {
      return state;
    }

    if (state.connection && state.connection.state.status !== VoiceConnectionStatus.Destroyed) {
      state.connection.destroy();
    }

    const connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId,
      adapterCreator: voiceChannel.guild.voiceAdapterCreator,
      selfDeaf: true,
      daveEncryption: true
    });

    state.connection = connection;
    state.voiceChannelId = voiceChannel.id;

    connection.on(VoiceConnectionStatus.Disconnected, () => {
      Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5000)
      ]).catch(() => {
        if (this.guilds.get(guildId)?.connection === connection) {
          this.leave(guildId);
        }
      });
    });

    connection.on(VoiceConnectionStatus.Destroyed, () => {
      if (this.guilds.get(guildId)?.connection === connection) {
        this.clearIdleTimer(state);
        this.killProcesses(state);
        this.guilds.delete(guildId);
      }
    });

    connection.on('error', (err) => {
      this.emitEvent('error', 'music_error', guildId, `Помилка голосового з'єднання: ${err.message}`);
    });

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 15000);
    } catch {
      this.leave(guildId);
      throw new Error('Не вдалося підключитися до голосового каналу.');
    }

    connection.subscribe(state.player);
    return state;
  }

  async enqueueAndPlay(voiceChannel, textChannel, tracks, { onStatus = null } = {}) {
    const state = await this.ensureConnection(voiceChannel, textChannel);
    const upcoming = Math.max(0, state.queue.length - Math.max(state.index, 0) - 1);
    if (upcoming + tracks.length > MAX_UPCOMING) {
      throw new Error(`Перевищено ліміт черги (максимум ${MAX_UPCOMING} треків попереду).`);
    }

    const firstNewIndex = state.queue.length;
    state.queue.push(...tracks);

    const idleNow =
      state.ended ||
      state.index === -1 ||
      state.player.state.status === AudioPlayerStatus.Idle;

    if (idleNow) {
      state.index = firstNewIndex;
      state.consecutiveErrors = 0;
      const started = await this.startCurrentTrack(state, { announce: true, notifyErrors: false, onStatus });
      return { started: true, ...started };
    }

    return {
      started: false,
      firstPosition: firstNewIndex + 1,
      lastPosition: state.queue.length,
      total: state.queue.length
    };
  }

  async startCurrentTrack(state, { announce = true, notifyErrors = announce, onStatus = null } = {}) {
    const token = ++state.playToken;
    state.intentionallyStopped = true;
    this.clearIdleTimer(state);
    this.killProcesses(state);
    state.player.stop(true);
    state.ended = false;
    this.trimHistory(state);

    const track = state.queue[state.index];
    if (!track) {
      state.ended = true;
      this.scheduleIdleLeave(state);
      return { ok: false, message: 'Черга порожня.' };
    }

    let resolved;
    try {
      resolved = await resolveAudioStream(track, this.configStore);
    } catch (err) {
      if (token !== state.playToken) return { ok: false, aborted: true };
      state.consecutiveErrors += 1;
      const msg = `Не вдалося отримати «${track.title}»: ${err.message}`;
      this.emitEvent('error', 'music_error', state.guildId, msg);
      if (announce && notifyErrors) {
        this.sendEmbed(state, errorEmbed('Не вдалося відтворити трек', `«${track.title}»: ${err.message}`));
      }
      if (state.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        state.ended = true;
        if (announce && notifyErrors) {
          this.sendEmbed(state, errorEmbed('Відтворення зупинено', 'Забагато помилок підряд.'));
        }
        this.scheduleIdleLeave(state);
        return { ok: false, message: `${msg}. Зупинено через серію помилок.` };
      }
      if (state.index + 1 < state.queue.length) {
        state.index += 1;
        return this.startCurrentTrack(state, { announce, notifyErrors });
      }
      state.ended = true;
      this.scheduleIdleLeave(state);
      return { ok: false, message: msg };
    }

    if (token !== state.playToken) return { ok: false, aborted: true };

    track.title = resolved.title || track.title;
    if (resolved.duration) track.duration = resolved.duration;

    const readyLine = `[${state.index + 1}/${state.queue.length}] ${track.title} — ${formatDuration(track.duration)} (${resolved.source})`;
    const readyEmbed = nowPlayingEmbed({
      track,
      position: state.index + 1,
      total: state.queue.length,
      source: resolved.source
    });
    const maxDurationSec = this.configStore.getSettings().max_duration_sec;
    const isPipe = resolved.mode === 'pipe' && Array.isArray(resolved.ytdlpArgs);
    const headersStr = isPipe ? '' : buildFfmpegHeaders(resolved.headers);
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      ...(isPipe
        ? ['-i', 'pipe:0']
        : [
            '-nostdin',
            '-protocol_whitelist', 'http,https,tcp,tls,crypto',
            '-reconnect', '1',
            '-reconnect_streamed', '1',
            '-reconnect_delay_max', '5',
            ...(headersStr ? ['-headers', headersStr] : []),
            '-i', resolved.streamUrl
          ]),
      '-vn',
      '-t', String(maxDurationSec + 5),
      '-f', 'ogg',
      '-c:a', 'libopus',
      '-b:a', '128k',
      '-ar', '48000',
      '-ac', '2',
      'pipe:1'
    ];

    const ffmpeg = spawn('ffmpeg', args, {
      stdio: [isPipe ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true
    });

    const meta = {
      killedByUs: false,
      stopYtdlpForFfmpeg: false,
      ffmpegSucceeded: false,
      ffmpegClosed: false,
      ffmpegFailed: false,
      ytdlpClosed: !isPipe,
      ytdlpFailed: false,
      fallbackError: resolved.fallbackError || null,
      stderr: '',
      ytdlpStderr: '',
      ytdlpErrorLine: '',
      audioStarted: false,
      sleepNotified: false,
      announce,
      onStatus,
      readyLine,
      readyEmbed,
      statusKind: null,
      statusMsg: null,
      statusMsgPromise: null,
      statusDeleted: false
    };

    let ytdlp = null;
    state.ffmpeg = ffmpeg;
    state.activeTrackMeta = meta;

    ffmpeg.stdout.on('error', () => {});
    ffmpeg.stderr.on('data', (chunk) => {
      const line = chunk.toString('utf8').trim();
      if (line) meta.stderr = line.split('\n').pop().slice(0, 200);
    });
    ffmpeg.on('error', (err) => {
      meta.stderr = err.message;
      meta.ffmpegFailed = !meta.killedByUs;
      meta.ffmpegClosed = true;
      if (ytdlp && !meta.ytdlpClosed) {
        meta.stopYtdlpForFfmpeg = true;
        try {
          ytdlp.stdout?.unpipe(ffmpeg.stdin);
          ytdlp.stdout?.destroy();
          ytdlp.kill('SIGKILL');
        } catch {}
      }
    });
    ffmpeg.on('close', (code) => {
      meta.ffmpegClosed = true;
      if (code === 0) {
        meta.ffmpegSucceeded = true;
      } else if (token === state.playToken && !meta.killedByUs && code !== null) {
        meta.ffmpegFailed = true;
      }
      if (ytdlp && !meta.ytdlpClosed) {
        meta.stopYtdlpForFfmpeg = true;
        try {
          ytdlp.stdout?.unpipe(ffmpeg.stdin);
          ytdlp.stdout?.destroy();
          ytdlp.kill('SIGKILL');
        } catch {}
      }
      if (state.ffmpeg === ffmpeg) state.ffmpeg = null;
    });

    if (isPipe) {
      ytdlp = spawn('yt-dlp', resolved.ytdlpArgs, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
      state.ytdlp = ytdlp;

      ytdlp.stdout.on('error', () => {});
      ffmpeg.stdin.on('error', () => {});

      let ytdlpStderrBuf = '';
      ytdlp.stderr.on('data', (chunk) => {
        ytdlpStderrBuf += chunk.toString('utf8');
        if (ytdlpStderrBuf.length > 8192) ytdlpStderrBuf = ytdlpStderrBuf.slice(-8192);

        const line = extractYtdlpError(ytdlpStderrBuf);
        if (/^ERROR:/i.test(line) && !/Broken pipe/i.test(line)) {
          meta.ytdlpErrorLine = line;
        }
        meta.ytdlpStderr = line;

        if (!meta.sleepNotified && !meta.audioStarted && token === state.playToken && !meta.killedByUs) {
          const sleepMatch = ytdlpStderrBuf.match(/Sleeping\s+([\d.]+)\s+seconds/i);
          if (sleepMatch) {
            const rawSeconds = Number(sleepMatch[1]);
            if (Number.isFinite(rawSeconds) && rawSeconds > 0) {
              meta.sleepNotified = true;
              const seconds = Math.ceil(rawSeconds);
              const readyAt = Math.floor(Date.now() / 1000) + seconds;
              const waitText = `⏳ YouTube просить зачекати ~${seconds} с (старт <t:${readyAt}:R>): ${track.title}`;
              const waitEmbed = infoEmbed(
                'YouTube просить зачекати',
                `Старт через ~${seconds} с (<t:${readyAt}:R>). Трек: ${track.title}`
              );
              if (meta.onStatus) {
                callOnStatus(meta.onStatus, waitText, { phase: 'waiting', seconds, readyAt, embed: waitEmbed });
              } else {
                sendStatusMessage(state, meta, waitEmbed, meta.announce ? 'persistent' : 'temp');
              }
            }
          }
        }
      });

      ytdlp.on('error', (err) => {
        meta.ytdlpErrorLine = `Не вдалося запустити yt-dlp: ${err.message}`;
        meta.ytdlpStderr = meta.ytdlpErrorLine;
        meta.ytdlpFailed = !meta.killedByUs && !meta.ffmpegSucceeded;
        meta.ytdlpClosed = true;
        try {
          ffmpeg.stdin.end();
        } catch {}
        if (state.ytdlp === ytdlp) state.ytdlp = null;
      });

      ytdlp.on('close', (code) => {
        meta.ytdlpClosed = true;
        if (token === state.playToken && !meta.killedByUs && !meta.stopYtdlpForFfmpeg && !meta.ffmpegSucceeded && code !== 0 && code !== null) {
          meta.ytdlpFailed = true;
        }
        if (!meta.ffmpegClosed && !meta.ffmpegSucceeded) {
          try {
            ffmpeg.stdin.end();
          } catch {}
        }
        if (state.ytdlp === ytdlp) state.ytdlp = null;
      });

      ytdlp.stdout.pipe(ffmpeg.stdin);
    }

    const resource = createAudioResource(ffmpeg.stdout, {
      inputType: StreamType.OggOpus,
      inlineVolume: false
    });

    state.intentionallyStopped = false;
    state.player.play(resource);

    this.emitEvent('info', 'music_play', state.guildId, readyLine);
    return { ok: true, line: readyLine, embed: readyEmbed, track, position: state.index + 1, total: state.queue.length };
  }

  async advanceAfterFinish(state) {
    if (state.index + 1 < state.queue.length) {
      state.index += 1;
      await this.startCurrentTrack(state, { announce: true });
      return;
    }
    state.ended = true;
    this.killProcesses(state);
    this.sendEmbed(state, infoEmbed('Черга завершилась', 'Більше треків у черзі немає.'));
    this.scheduleIdleLeave(state);
  }

  togglePause(guildId) {
    const state = this.guilds.get(guildId);
    if (!state || state.ended) return { ok: false, message: 'Зараз нічого не грає.' };
    if (state.player.state.status === AudioPlayerStatus.Paused) {
      state.player.unpause();
      this.clearIdleTimer(state);
      return { ok: true, message: 'Відтворення продовжено.' };
    }
    if (state.player.state.status === AudioPlayerStatus.Playing || state.player.state.status === AudioPlayerStatus.Buffering) {
      state.player.pause(true);
      this.scheduleIdleLeave(state);
      return { ok: true, message: 'Пауза.' };
    }
    return { ok: false, message: 'Немає активного потоку для паузи.' };
  }

  async next(guildId, { onStatus = null } = {}) {
    const state = this.guilds.get(guildId);
    if (!state || !state.queue.length) return { ok: false, message: 'Черга порожня.' };
    if (state.index + 1 >= state.queue.length) {
      state.playToken += 1;
      state.intentionallyStopped = true;
      state.ended = true;
      this.killProcesses(state);
      state.player.stop(true);
      this.scheduleIdleLeave(state);
      return { ok: true, message: 'Це був останній трек у черзі.' };
    }
    state.index += 1;
    state.consecutiveErrors = 0;
    const res = await this.startCurrentTrack(state, { announce: true, notifyErrors: false, onStatus });
    return res.ok ? { ok: true, message: res.line } : { ok: false, message: res.message || 'Перемикання скасовано.' };
  }

  async prev(guildId, { onStatus = null } = {}) {
    const state = this.guilds.get(guildId);
    if (!state || !state.queue.length) return { ok: false, message: 'Черга порожня.' };
    const restartedFirst = state.index <= 0;
    state.index = restartedFirst ? 0 : state.index - 1;
    state.consecutiveErrors = 0;
    const res = await this.startCurrentTrack(state, { announce: true, notifyErrors: false, onStatus });
    if (!res.ok) return { ok: false, message: res.message || 'Перемикання скасовано.' };
    return { ok: true, message: restartedFirst ? `Перезапущено перший трек: ${res.line}` : res.line };
  }

  leave(guildId) {
    const state = this.guilds.get(guildId);
    if (!state) return false;
    state.playToken += 1;
    state.intentionallyStopped = true;
    state.ended = true;
    this.clearIdleTimer(state);
    this.killProcesses(state);
    state.player.stop(true);
    const conn = state.connection;
    state.connection = null;
    this.guilds.delete(guildId);
    if (conn && conn.state.status !== VoiceConnectionStatus.Destroyed) {
      conn.destroy();
    }
    return true;
  }

  handleVoiceStateUpdate(oldState, newState, botUserId) {
    const guildId = newState.guild.id;
    const state = this.guilds.get(guildId);
    if (!state) return;

    if (newState.id === botUserId) {
      if (!newState.channelId) {
        this.leave(guildId);
        return;
      }
      state.voiceChannelId = newState.channelId;
    }

    const channel = newState.guild.channels.cache.get(state.voiceChannelId);
    if (!channel) return;
    const listeners = channel.members.filter((m) => !m.user.bot).size;

    if (listeners === 0) {
      if (!state.idleTimer) this.scheduleIdleLeave(state);
    } else if (
      state.player.state.status === AudioPlayerStatus.Playing ||
      state.player.state.status === AudioPlayerStatus.Buffering
    ) {
      this.clearIdleTimer(state);
    }
  }

  shutdown() {
    for (const guildId of [...this.guilds.keys()]) {
      this.leave(guildId);
    }
  }
}
