import { spawn } from 'node:child_process';
import { normalizeCobaltUrl } from './config.js';
import { titleFromUrl } from './url.js';

const MAX_JSON_BYTES = 16 * 1024 * 1024;
const MAX_PLAYLIST_FETCH = 500;
const SKIPPED_TITLE_RE = /^\[(deleted\vert{}private)\s+video\]$/i;

function buildYtdlpBaseArgs(cookiesPath) {
  const args = ['--no-warnings', '--ignore-config', '--socket-timeout', '15', '--js-runtimes', 'node'];
  if (cookiesPath) args.push('--cookies', cookiesPath);
  return args;
}

function buildYtdlpPipeArgs(trackUrl, cookiesPath) {
  return [
    ...buildYtdlpBaseArgs(cookiesPath),
    '--no-playlist',
    '--no-progress',
    '-f',
    'bestaudio/best',
    '-o',
    '-',
    '--',
    trackUrl
  ];
}

function spawnJson(command, args, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });

    const chunks = [];
    let totalBytes = 0;
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`Перевищено час очікування ${command}.`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_JSON_BYTES) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          child.kill('SIGKILL');
          reject(new Error('Відповідь екстрактора занадто велика.'));
        }
        return;
      }
      chunks.push(chunk);
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 8192) stderr = stderr.slice(-8192);
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Не вдалося запустити ${command}: ${err.message}`));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (code !== 0) {
        const lastLine = stderr.trim().split('\n').pop() || `код ${code}`;
        reject(new Error(`Помилка ${command}: ${lastLine}`));
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error(`Не вдалося розібрати JSON від ${command}.`));
      }
    });
  });
}

function isLiveEntry(info) {
  return info?.is_live === true || info?.live_status === 'is_live';
}

function resolvePlaylistEntryUrl(entry, playlistUrl) {
  if (typeof entry.url === 'string' && /^https?:\/\//i.test(entry.url)) return entry.url;
  if (typeof entry.webpage_url === 'string' && /^https?:\/\//i.test(entry.webpage_url)) return entry.webpage_url;
  if (entry.id && (String(entry.ie_key || '').toLowerCase().includes('youtube') || playlistUrl.includes('youtube.com'))) {
    return `https://www.youtube.com/watch?v=${encodeURIComponent(entry.id)}`;
  }
  return null;
}

function cleanFilenameTitle(filename, fallback) {
  if (!filename) return fallback;
  return String(filename).replace(/\.[a-z0-9]{2,5}$/i, '').trim() || fallback;
}

function pickThumbnail(info) {
  const candidates = [];
  if (typeof info?.thumbnail === 'string') candidates.push(info.thumbnail);
  if (Array.isArray(info?.thumbnails)) {
    for (const thumb of info.thumbnails) {
      if (typeof thumb?.url === 'string') candidates.push(thumb.url);
    }
  }
  return candidates.find((url) => /^https?:\/\//i.test(url)) || null;
}

async function fetchSingleMetadata(url, config, cookiesPath) {
  const args = [...buildYtdlpBaseArgs(cookiesPath), '--no-playlist', '--dump-single-json', '--skip-download', '--', url];
  const data = await spawnJson('yt-dlp', args, 20000);
  if (isLiveEntry(data)) {
    throw new Error('Прямі ефіри не підтримуються.');
  }
  const duration = Number.isFinite(data.duration) ? Math.floor(data.duration) : null;
  if (duration && duration > config.max_duration_sec) {
    throw new Error(`Трек занадто довгий (${Math.ceil(duration / 60)} хв). Ліміт: ${Math.floor(config.max_duration_sec / 60)} хв.`);
  }
  return {
    url: data.webpage_url || url,
    title: data.title || titleFromUrl(url),
    duration,
    thumbnail: pickThumbnail(data),
    direct: false
  };
}

export async function fetchTrackInput(input, range, configStore) {
  const config = configStore.getSettings();
  const cookiesPath = configStore.getCookiesPath();

  if (input.kind === 'direct') {
    return {
      isPlaylist: false,
      tracks: [{ url: input.url, title: titleFromUrl(input.url), duration: null, direct: true }],
      totalInPlaylist: 1,
      rangeStart: 1,
      rangeEnd: 1,
      skippedCount: 0,
      capped: false
    };
  }

  if (input.kind === 'single') {
    if (config.extractor_mode === 'cobalt_only') {
      if (!config.cobalt_url) {
        throw new Error('Увімкнено режим «Тільки Cobalt», але URL інстансу не задано в панелі.');
      }
      return {
        isPlaylist: false,
        tracks: [{ url: input.url, title: titleFromUrl(input.url), duration: null, direct: false }],
        totalInPlaylist: 1,
        rangeStart: 1,
        rangeEnd: 1,
        skippedCount: 0,
        capped: false
      };
    }

    try {
      const meta = await fetchSingleMetadata(input.url, config, cookiesPath);
      return {
        isPlaylist: false,
        tracks: [meta],
        totalInPlaylist: 1,
        rangeStart: 1,
        rangeEnd: 1,
        skippedCount: 0,
        capped: false
      };
    } catch (err) {
      if (config.extractor_mode === 'cobalt_fallback' && config.cobalt_url && !/Прямі ефіри|занадто довгий/.test(err.message)) {
        return {
          isPlaylist: false,
          tracks: [{ url: input.url, title: titleFromUrl(input.url), duration: null, direct: false }],
          totalInPlaylist: 1,
          rangeStart: 1,
          rangeEnd: 1,
          skippedCount: 0,
          capped: false
        };
      }
      throw err;
    }
  }

  if (config.extractor_mode === 'cobalt_only') {
    throw new Error('Плейлісти потребують yt-dlp (зміни режим у панелі на «Cobalt → yt-dlp» або «Тільки yt-dlp»).');
  }

  const args = [
    ...buildYtdlpBaseArgs(cookiesPath),
    '--flat-playlist',
    '--dump-single-json',
    '--playlist-end',
    String(MAX_PLAYLIST_FETCH),
    '--',
    input.url
  ];

  const data = await spawnJson('yt-dlp', args, 30000);
  const entries = Array.isArray(data.entries) ? data.entries.filter(Boolean) : [];
  if (!entries.length) {
    throw new Error('Плейліст порожній або недоступний.');
  }

  const total = entries.length;
  const start = range.from !== null ? range.from : 1;
  if (start < 1) throw new Error('Параметр from має бути не менше 1.');
  if (range.to !== null && range.to < start) throw new Error('Параметр to не може бути меншим за from.');
  if (start > total) throw new Error(`У плейлісті лише ${total} треків, а from = ${start}.`);

  const requestedEnd = range.to !== null ? Math.min(range.to, total) : total;
  const end = Math.min(requestedEnd, start + config.max_playlist_items - 1);
  const capped = end < requestedEnd;
  const slice = entries.slice(start - 1, end);

  const tracks = [];
  let skippedCount = 0;

  for (const entry of slice) {
    const entryUrl = resolvePlaylistEntryUrl(entry, input.url);
    const title = String(entry.title || '').trim();
    const duration = Number.isFinite(entry.duration) ? Math.floor(entry.duration) : null;

    if (!entryUrl || SKIPPED_TITLE_RE.test(title) || isLiveEntry(entry)) {
      skippedCount += 1;
      continue;
    }
    if (duration && duration > config.max_duration_sec) {
      skippedCount += 1;
      continue;
    }

    tracks.push({
      url: entryUrl,
      title: title || titleFromUrl(entryUrl),
      duration,
      thumbnail: pickThumbnail(entry),
      direct: false
    });
  }

  if (!tracks.length) {
    throw new Error('У вибраному діапазоні немає доступних треків у межах лімітів.');
  }

  return {
    isPlaylist: true,
    playlistTitle: data.title || 'Плейліст',
    tracks,
    totalInPlaylist: total,
    rangeStart: start,
    rangeEnd: end,
    skippedCount,
    capped
  };
}

async function resolveWithCobalt(trackUrl, config) {
  const baseUrl = normalizeCobaltUrl(config.cobalt_url);
  if (!baseUrl) throw new Error('URL інстансу Cobalt не задано.');

  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json'
  };
  if (config.cobalt_api_key) {
    headers.Authorization = `${config.cobalt_auth_scheme} ${config.cobalt_api_key}`;
  }

  const res = await fetch(`${baseUrl}/`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      url: trackUrl,
      downloadMode: 'audio',
      audioFormat: 'opus',
      audioBitrate: '128'
    }),
    signal: AbortSignal.timeout(12000)
  });

  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`Cobalt повернув не-JSON відповідь (HTTP ${res.status}).`);
  }

  if (!res.ok || data.status === 'error') {
    const code = data?.error?.code || `HTTP ${res.status}`;
    throw new Error(`Cobalt помилка: ${code}`);
  }

  if ((data.status === 'tunnel' || data.status === 'redirect') && typeof data.url === 'string' && /^https?:\/\//i.test(data.url)) {
    return { streamUrl: data.url, filename: data.filename || null };
  }

  if (data.status === 'local-processing' && Array.isArray(data.tunnel) && data.tunnel.length === 1 && /^https?:\/\//i.test(data.tunnel[0])) {
    return { streamUrl: data.tunnel[0], filename: data.filename || null };
  }

  throw new Error(`Cobalt повернув непідтримуваний статус: ${data.status}`);
}

export async function resolveAudioStream(track, configStore) {
  if (track.direct) {
    return {
      mode: 'url',
      streamUrl: track.url,
      headers: {},
      fallbackError: null,
      source: 'direct',
      title: track.title,
      duration: track.duration
    };
  }

  const config = configStore.getSettings();
  const cookiesPath = configStore.getCookiesPath();
  let cobaltErr = null;

  if (config.extractor_mode === 'cobalt_fallback' || config.extractor_mode === 'cobalt_only') {
    if (config.cobalt_url) {
      try {
        const res = await resolveWithCobalt(track.url, config);
        return {
          mode: 'url',
          streamUrl: res.streamUrl,
          headers: {},
          fallbackError: null,
          source: 'cobalt',
          title: track.title === titleFromUrl(track.url) ? cleanFilenameTitle(res.filename, track.title) : track.title,
          duration: track.duration
        };
      } catch (err) {
        cobaltErr = err;
        if (config.extractor_mode === 'cobalt_only') throw err;
      }
    } else if (config.extractor_mode === 'cobalt_only') {
      throw new Error('URL інстансу Cobalt не задано в панелі.');
    }
  }

  return {
    mode: 'pipe',
    streamUrl: null,
    headers: {},
    ytdlpArgs: buildYtdlpPipeArgs(track.url, cookiesPath),
    fallbackError: cobaltErr ? cobaltErr.message : null,
    source: 'yt-dlp',
    title: track.title,
    duration: track.duration
  };
}

export async function testCobaltInstance({ url, authScheme, apiKey }) {
  const baseUrl = normalizeCobaltUrl(url);
  if (!baseUrl) throw new Error('Вкажи URL інстансу Cobalt.');

  const headers = { Accept: 'application/json' };
  if (apiKey) headers.Authorization = `${authScheme || 'Api-Key'} ${apiKey}`;

  const res = await fetch(`${baseUrl}/`, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(8000)
  });

  if (!res.ok) {
    throw new Error(`Сервер відповів HTTP ${res.status}.`);
  }

  const data = await res.json();
  return {
    ok: true,
    version: data?.cobalt?.version || 'невідома',
    services: Array.isArray(data?.cobalt?.services) ? data.cobalt.services : []
  };
}
