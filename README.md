# discord-role-bot

Легкий self-hosted Discord-бот на Node.js 22 (`node:sqlite`, `discord.js`, `express`) із простою вебпанеллю для одного адміністратора.

## Можливості
- Автовидача ролі при вході на сервер (із опційною затримкою, ігноруванням ботів та очікуванням прийняття правил).
- Логи подій у вибраний текстовий канал (вхід, вихід, зміна ролей, бани/розбани) та кнопка тестового повідомлення.
- Запуск, зупинка й перезапуск Discord-клієнта прямо з вебпанелі (без доступу до `docker.sock`).
- Вхід у панель за одним паролем (`ADMIN_PASSWORD`), збереження сесій і подій у SQLite.

## Швидкий запуск
1. У **Discord Developer Portal** створіть додаток, скопіюйте **Bot Token** і ввімкніть **Server Members Intent**.
2. В **OAuth2 -> URL Generator** оберіть скоуп `bot` та права: **Manage Roles**, **View Channels**, **Send Messages**, **Embed Links**, і запросіть бота на сервер.
3. У налаштуваннях сервера Discord перетягніть роль бота **вище** за роль, яку він видаватиме.
4. Скопіюйте `.env.example` у `.env` і заповніть `ADMIN_PASSWORD` та `DISCORD_TOKEN`.
   - Для доступу по локальній мережі або Tailscale (`http://IP:3050`) залиште `COOKIE_SECURE=false` і `TRUST_PROXY=false`.
   - Для Cloudflare Tunnel (`https://...`) встановіть `COOKIE_SECURE=true` і `TRUST_PROXY=true`.
5. Запустіть стек через Dockge або командою:
   ```bash
   docker compose up -d --build
   ```
6. Відкрийте панель на порту `3050`, увійдіть за `ADMIN_PASSWORD`, оберіть сервер, увімкніть автороль і за потреби канал логів.
