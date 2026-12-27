const el = (id) => document.getElementById(id);

const state = {
  guildId: null,
  guilds: [],
  guildsLoaded: false,
  section: 'overview',
  pollTimer: null
};

const sections = {
  overview: {
    title: 'Огляд',
    subtitle: 'Стан бота та вибір сервера'
  },
  autorole: {
    title: 'Автороль',
    subtitle: 'Автоматична видача ролі новим учасникам'
  },
  logs: {
    title: 'Логи',
    subtitle: 'Події сервера в текстовому каналі'
  },
  events: {
    title: 'Останні події',
    subtitle: 'Журнал дій бота та помилок'
  }
};

function showToast(message, type = 'success') {
  const toast = el('toast');
  toast.textContent = message;
  toast.className = `toast ${type === 'error' ? 'error' : 'success'}`;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => toast.classList.add('hidden'), 3200);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });

  if (res.status === 401 && url !== '/api/auth/login') {
    showLogin();
    throw new Error('Потрібна авторизація');
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function showSection(name) {
  const key = sections[name] ? name : 'overview';
  state.section = key;

  document.querySelectorAll('.nav-item[data-section]').forEach((button) => {
    const active = button.dataset.section === key;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });

  el('page-title').textContent = sections[key].title;
  el('page-subtitle').textContent = sections[key].subtitle;

  document.querySelectorAll('.panel-section').forEach((section) => {
    section.classList.add('hidden');
  });

  const noGuilds = state.guildsLoaded && state.guilds.length === 0;
  const needsGuild = key === 'autorole' || key === 'logs';

  el('empty-guilds').classList.toggle('hidden', !(noGuilds && key !== 'events'));

  if (needsGuild && state.guilds.length === 0) return;
  el(`section-${key}`).classList.remove('hidden');
}

function showLogin() {
  clearInterval(state.pollTimer);
  state.pollTimer = null;
  el('app-view').classList.add('hidden');
  el('login-view').classList.remove('hidden');
  el('login-password').focus();
}

function showApp() {
  el('login-view').classList.add('hidden');
  el('app-view').classList.remove('hidden');
  showSection(state.section);
  clearInterval(state.pollTimer);
  state.pollTimer = setInterval(() => {
    refreshStatus().catch(() => {});
    refreshEvents().catch(() => {});
  }, 15000);
}

function formatUptime(ms) {
  if (!ms || ms < 1000) return '0с';
  const totalSec = Math.floor(ms / 1000);
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (d > 0) return `${d}д ${h}г`;
  if (h > 0) return `${h}г ${m}хв`;
  if (m > 0) return `${m}хв ${s}с`;
  return `${s}с`;
}

function renderStatus(data) {
  const map = {
    online: { text: 'Онлайн', badge: 'online' },
    starting: { text: 'Запуск...', badge: 'starting' },
    stopping: { text: 'Зупинка...', badge: 'stopping' },
    error: { text: 'Помилка', badge: 'error' },
    stopped: { text: 'Зупинено', badge: 'stopped' }
  };

  const style = map[data.status] || map.stopped;
  el('status-badge').className = `status-badge ${style.badge}`;
  el('status-text').textContent = style.text;
  el('bot-name').textContent = data.tag || 'Just Solo Bot';

  if (data.avatarUrl) {
    el('bot-avatar').src = data.avatarUrl;
    el('bot-avatar').classList.remove('hidden');
    el('bot-avatar-fallback').classList.add('hidden');
  } else {
    el('bot-avatar').classList.add('hidden');
    el('bot-avatar-fallback').classList.remove('hidden');
  }

  const pingText = data.ping !== null && data.ping !== undefined ? `${data.ping} мс` : '—';
  const uptimeText = formatUptime(data.uptimeMs);
  el('stat-guilds').textContent = data.online ? data.guildCount : '—';
  el('stat-ping').textContent = data.online ? pingText : '—';
  el('stat-uptime').textContent = data.online ? uptimeText : '—';

  if (data.online) {
    el('bot-meta').textContent = `Серверів: ${data.guildCount} · Пінг: ${pingText} · Аптайм: ${uptimeText}`;
  } else if (!data.tokenConfigured) {
    el('bot-meta').textContent = 'Додайте DISCORD_TOKEN у .env';
  } else {
    el('bot-meta').textContent = 'Gateway відключено';
  }

  const busy = data.status === 'starting' || data.status === 'stopping';
  el('btn-start').disabled = busy || data.online;
  el('btn-stop').disabled = busy || data.status === 'stopped';
  el('btn-restart').disabled = busy;

  if (data.lastError) {
    el('error-banner-text').textContent = data.lastError;
    el('error-banner').classList.remove('hidden');
  } else {
    el('error-banner').classList.add('hidden');
  }
}

async function refreshStatus() {
  const data = await api('/api/status');
  renderStatus(data);
  return data;
}

async function refreshGuilds() {
  const { guilds } = await api('/api/guilds');
  state.guilds = guilds;
  state.guildsLoaded = true;
  const select = el('guild-select');
  select.innerHTML = '';

  if (!guilds.length) {
    state.guildId = null;
    showSection(state.section);
    return;
  }

  for (const guild of guilds) {
    const option = document.createElement('option');
    option.value = guild.id;
    option.textContent = `${guild.name} (${guild.memberCount})`;
    select.appendChild(option);
  }

  const stillExists = guilds.some((g) => g.id === state.guildId);
  state.guildId = stillExists ? state.guildId : guilds[0].id;
  select.value = state.guildId;
  await loadGuildDetails(state.guildId);
  showSection(state.section);
}

async function loadGuildDetails(guildId) {
  if (!guildId) return;
  const details = await api(`/api/guilds/${guildId}`);

  const roleSelect = el('cfg-autorole-id');
  roleSelect.innerHTML = '';
  const emptyRole = document.createElement('option');
  emptyRole.value = '';
  emptyRole.textContent = '— Оберіть роль —';
  roleSelect.appendChild(emptyRole);

  for (const role of details.roles) {
    const option = document.createElement('option');
    option.value = role.id;
    const suffix = role.managed ? ' (бот)' : !role.assignable ? ' (немає прав)' : '';
    option.textContent = `${role.name}${suffix}`;
    if (!role.assignable) option.disabled = true;
    roleSelect.appendChild(option);
  }

  const warning = el('role-perm-warning');
  if (!details.canManageRoles) {
    warning.textContent = 'Боту бракує права Manage Roles на цьому сервері.';
  } else {
    warning.textContent = `Підніміть роль "${details.botHighestRole}" вище за автороль у Discord.`;
  }
  warning.classList.remove('hidden');

  const channelSelect = el('cfg-log-channel');
  channelSelect.innerHTML = '';
  const emptyChannel = document.createElement('option');
  emptyChannel.value = '';
  emptyChannel.textContent = '— Оберіть канал —';
  channelSelect.appendChild(emptyChannel);

  for (const ch of details.channels) {
    const option = document.createElement('option');
    option.value = ch.id;
    const prefix = ch.parentName ? `${ch.parentName} / ` : '';
    const suffix = ch.canSend ? '' : ' (немає прав)';
    option.textContent = `${prefix}#${ch.name}${suffix}`;
    channelSelect.appendChild(option);
  }

  const cfg = details.config;
  el('cfg-autorole-enabled').checked = Boolean(cfg.autoroleEnabled);
  roleSelect.value = cfg.autoroleId || '';
  el('cfg-autorole-delay').value = cfg.autoroleDelaySec || 0;
  el('cfg-ignore-bots').checked = Boolean(cfg.ignoreBots);
  el('cfg-require-screening').checked = Boolean(cfg.requireScreening);

  el('cfg-log-enabled').checked = Boolean(cfg.logEnabled);
  channelSelect.value = cfg.logChannelId || '';
  el('cfg-log-join').checked = Boolean(cfg.logJoin);
  el('cfg-log-leave').checked = Boolean(cfg.logLeave);
  el('cfg-log-roles').checked = Boolean(cfg.logRoles);
  el('cfg-log-bans').checked = Boolean(cfg.logBans);
}

async function saveConfig() {
  if (!state.guildId) return;
  const payload = {
    autoroleEnabled: el('cfg-autorole-enabled').checked,
    autoroleId: el('cfg-autorole-id').value || null,
    autoroleDelaySec: Number.parseInt(el('cfg-autorole-delay').value || '0', 10),
    ignoreBots: el('cfg-ignore-bots').checked,
    requireScreening: el('cfg-require-screening').checked,
    logEnabled: el('cfg-log-enabled').checked,
    logChannelId: el('cfg-log-channel').value || null,
    logJoin: el('cfg-log-join').checked,
    logLeave: el('cfg-log-leave').checked,
    logRoles: el('cfg-log-roles').checked,
    logBans: el('cfg-log-bans').checked
  };

  await api(`/api/guilds/${state.guildId}/config`, {
    method: 'PUT',
    body: JSON.stringify(payload)
  });
  showToast('Налаштування збережено');
  await refreshEvents();
}

async function refreshEvents() {
  const { events } = await api('/api/events?limit=50');
  const container = el('events-list');
  container.innerHTML = '';

  if (!events.length) {
    const empty = document.createElement('p');
    empty.className = 'events-empty';
    empty.textContent = 'Подій поки немає';
    container.appendChild(empty);
    return;
  }

  const levels = {
    error: 'error',
    warn: 'warn',
    info: 'info'
  };

  for (const item of events) {
    const row = document.createElement('div');
    row.className = 'event-row';

    const left = document.createElement('div');
    left.className = 'event-left';

    const msg = document.createElement('p');
    msg.className = 'event-message';
    msg.textContent = item.message;

    const tag = document.createElement('span');
    tag.className = `event-tag ${levels[item.level] || levels.info}`;
    tag.textContent = item.eventType;

    left.appendChild(tag);
    left.appendChild(msg);

    const time = document.createElement('span');
    time.className = 'event-time';
    time.textContent = new Date(item.createdAt).toLocaleString('uk-UA', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });

    row.appendChild(left);
    row.appendChild(time);
    container.appendChild(row);
  }
}

async function bootstrap() {
  showApp();
  await refreshStatus();
  await refreshGuilds();
  await refreshEvents();
}

el('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  el('login-error').classList.add('hidden');
  try {
    await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password: el('login-password').value })
    });
    el('login-password').value = '';
    await bootstrap();
  } catch (err) {
    el('login-error').textContent = err.message;
    el('login-error').classList.remove('hidden');
  }
});

el('btn-logout').addEventListener('click', async () => {
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  showLogin();
});

for (const action of ['start', 'stop', 'restart']) {
  el(`btn-${action}`).addEventListener('click', async () => {
    try {
      el('btn-start').disabled = true;
      el('btn-stop').disabled = true;
      el('btn-restart').disabled = true;
      const status = await api(`/api/bot/${action}`, { method: 'POST' });
      renderStatus(status);
      await refreshGuilds();
      await refreshEvents();
      showToast(action === 'stop' ? 'Бота зупинено' : 'Команду виконано');
    } catch (err) {
      showToast(err.message, 'error');
      await refreshStatus().catch(() => {});
      await refreshEvents().catch(() => {});
    }
  });
}

el('guild-select').addEventListener('change', async (event) => {
  state.guildId = event.target.value;
  try {
    await loadGuildDetails(state.guildId);
  } catch (err) {
    showToast(err.message, 'error');
  }
});

el('btn-refresh').addEventListener('click', async () => {
  try {
    await refreshGuilds();
    showToast('Список оновлено');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

el('btn-save-autorole').addEventListener('click', () => {
  saveConfig().catch((err) => showToast(err.message, 'error'));
});

el('btn-save-logs').addEventListener('click', () => {
  saveConfig().catch((err) => showToast(err.message, 'error'));
});

el('btn-test-log').addEventListener('click', async () => {
  const channelId = el('cfg-log-channel').value;
  if (!state.guildId || !channelId) {
    showToast('Спочатку оберіть канал логів', 'error');
    return;
  }
  try {
    await api(`/api/guilds/${state.guildId}/test-log`, {
      method: 'POST',
      body: JSON.stringify({ channelId })
    });
    showToast('Тестове повідомлення надіслано');
    await refreshEvents();
  } catch (err) {
    showToast(err.message, 'error');
  }
});

el('btn-refresh-events').addEventListener('click', () => {
  refreshEvents().catch((err) => showToast(err.message, 'error'));
});

document.querySelectorAll('.nav-item[data-section]').forEach((button) => {
  button.addEventListener('click', () => showSection(button.dataset.section));
});

document.querySelectorAll('[data-goto]').forEach((button) => {
  button.addEventListener('click', () => showSection(button.dataset.goto));
});

api('/api/auth/me')
  .then((data) => {
    if (data.authenticated) return bootstrap();
    showLogin();
  })
  .catch(() => showLogin());
