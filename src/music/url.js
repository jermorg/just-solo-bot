import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';

const DIRECT_AUDIO_EXT_RE = /\.(mp3|ogg|opus|flac|wav|m4a|aac|webm)$/i;
const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be'
]);
const SPOTIFY_HOSTS = new Set(['open.spotify.com', 'spotify.link', 'spoti.fi']);

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIp(rawIp) {
  const ip = rawIp.replace(/^\[|\]$/g, '').toLowerCase();
  const version = net.isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version === 6) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true;
    if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) return true;
    if (ip.startsWith('64:ff9b:')) return true;
    if (ip.startsWith('::ffff:')) {
      const tail = ip.slice(7);
      if (net.isIP(tail) === 4) return isPrivateIpv4(tail);
      const hex = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
      if (hex) {
        const hi = parseInt(hex[1], 16);
        const lo = parseInt(hex[2], 16);
        return isPrivateIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
      }
      return true;
    }
    return false;
  }
  return true;
}

export async function assertSafePublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('Потрібне коректне пряме http:// або https:// посилання.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Дозволені лише посилання з http:// або https://.');
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new Error('Локальні адреси заборонені.');
  }

  if (net.isIP(hostname) && isPrivateIp(hostname)) {
    throw new Error('Приватні та локальні IP-адреси заборонені.');
  }

  if (!net.isIP(hostname)) {
    let records;
    try {
      records = await dns.lookup(hostname, { all: true, verbatim: true });
    } catch {
      throw new Error('Не вдалося знайти домен за цим посиланням.');
    }
    if (!records.length || records.some((r) => isPrivateIp(r.address))) {
      throw new Error('Домен веде на заборонену локальну або приватну адресу.');
    }
  }

  return parsed;
}

export async function inspectInputUrl(rawUrl, from, to) {
  const parsed = await assertSafePublicUrl(rawUrl);
  const host = parsed.hostname.toLowerCase();

  if (SPOTIFY_HOSTS.has(host)) {
    return { kind: 'unsupported_spotify', url: parsed.toString() };
  }

  if (YOUTUBE_HOSTS.has(host)) {
    const listId = parsed.searchParams.get('list');
    const isPlaylistPath = parsed.pathname === '/playlist';
    const isVideo =
      host === 'youtu.be' ||
      parsed.searchParams.has('v') ||
      parsed.pathname.startsWith('/shorts/') ||
      parsed.pathname.startsWith('/live/');

    if (isPlaylistPath && listId) {
      return {
        kind: 'playlist',
        url: `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}`
      };
    }

    if (listId && isVideo) {
      if (from !== null || to !== null) {
        return {
          kind: 'playlist',
          url: `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}`
        };
      }
      if (host === 'youtu.be') {
        const videoId = parsed.pathname.slice(1).split('/')[0];
        if (videoId) {
          return {
            kind: 'single',
            url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`
          };
        }
      }
      const clean = new URL(parsed.toString());
      clean.searchParams.delete('list');
      clean.searchParams.delete('index');
      return { kind: 'single', url: clean.toString() };
    }

    return { kind: 'single', url: parsed.toString() };
  }

  if ((host === 'soundcloud.com' || host === 'm.soundcloud.com' || host === 'www.soundcloud.com') && /\/sets\/[^/]+/i.test(parsed.pathname)) {
    return { kind: 'playlist', url: parsed.toString() };
  }

  if (DIRECT_AUDIO_EXT_RE.test(parsed.pathname)) {
    return { kind: 'direct', url: parsed.toString() };
  }

  return { kind: 'single', url: parsed.toString() };
}

export function titleFromUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const base = path.basename(decodeURIComponent(parsed.pathname)).replace(/\.[a-z0-9]{2,5}$/i, '');
    return base && base !== '/' ? base : parsed.hostname;
  } catch {
    return 'Трек';
  }
}

export function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '?:??';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}
