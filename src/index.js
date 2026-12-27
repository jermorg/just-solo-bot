import { EventEmitter } from 'node:events';
import path from 'node:path';
import { BotManager } from './bot.js';
import { config, validateConfig } from './config.js';
import { BotDB } from './db.js';
import { createMusicConfigStore } from './music/config.js';
import { MusicManager } from './music/player.js';
import { createApp } from './server.js';

validateConfig();

const bus = new EventEmitter();
const db = new BotDB(config.dbPath);
const musicConfig = createMusicConfigStore({
  db: db.getRawDb(),
  dataDir: path.dirname(config.dbPath)
});
const musicManager = new MusicManager(musicConfig, {
  onEvent: (level, eventType, guildId, message) => db.addEvent(level, eventType, guildId, message)
});
const bot = new BotManager(db, { musicManager, musicConfig });

db.setEventListener((event) => bus.emit('log', event));
bot.setListeners({
  onStatus: (status) => bus.emit('status', status),
  onBulk: (job) => bus.emit('bulk', job),
  onGuilds: () => bus.emit('guilds')
});

const app = createApp({ db, bot, bus, musicConfig });

const server = app.listen(config.port, '0.0.0.0', () => {
  console.log(`Panel listening on http://0.0.0.0:${config.port}`);
});

if (db.getSetting('bot_enabled', '1') === '1' && config.discordToken) {
  bot.start({ persist: false }).catch((err) => {
    console.error(`Bot start failed: ${err.message}`);
  });
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  bus.emit('shutdown');
  musicManager.shutdown();
  await bot.stop({ persist: false }).catch(() => {});
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);