import path from 'node:path';

const parsedPort = Number.parseInt(process.env.PORT || '3050', 10);

export const config = {
  port: Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 3050,
  adminPassword: process.env.ADMIN_PASSWORD || '',
  discordToken: (process.env.DISCORD_TOKEN || '').trim(),
  musicGuildId: (process.env.MUSIC_GUILD_ID || '').trim(),
  dbPath: process.env.DB_PATH || path.join(process.cwd(), 'data', 'bot.sqlite'),
  cookieSecure: process.env.COOKIE_SECURE === 'true',
  trustProxy: process.env.TRUST_PROXY === 'true',
  sessionTtlMs: 30 * 24 * 60 * 60 * 1000
};

export function validateConfig() {
  if (!config.adminPassword) {
    throw new Error('ADMIN_PASSWORD is required');
  }
}
