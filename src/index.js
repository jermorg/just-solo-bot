import { BotManager } from './bot.js';
import { config, validateConfig } from './config.js';
import { BotDB } from './db.js';
import { createApp } from './server.js';

validateConfig();

const db = new BotDB(config.dbPath);
const bot = new BotManager(db);
const app = createApp({ db, bot });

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
  await bot.stop({ persist: false }).catch(() => {});
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
