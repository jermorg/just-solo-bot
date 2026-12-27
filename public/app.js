const el = (id) => document.getElementById(id);

const state = {
  guildId: null,
  guilds: [],
  guildsLoaded: false,
  online: false,
  section: 'overview',
  eventSource: null,
  authCheckInFlight: false,
  events: [],
  eventTypes: [],
  eventsTotal: 0,
  eventSearchTimer: null,
  bulkJobs: new Map(),
  lastBulkStatus: new Map()
};

const sections = {
  overview: {
    title: 'Огляд',
    subtitle: 'Стан бота, сервер і резервні копії'
  },
  autorole: {
    title: 'Автороль',
    subtitle: 'Автоматична та масова видача ролей'
  },
  logs: {
    title: 'Логи',
    subtitle: 'Події сервера в текстовому каналі'
  },
  music: {
    title: 'Музика',
    subtitle: 'Cobalt, екстрактор, ліміти та cookies'
  },
  events: {
    title: 'Останні події',
    subtitle: 'Живий журнал дій бота та помилок'
  }
};

function showToast(message, type = 'success') {
  const toast = el('toast');
  toast.textContent = message;
  toast.className = `toast ${type === 'error' ? 'error' : 'success'}`;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => toast.classList.add('hidden'), 3400);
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

async function downloadBackup(url, fallbackName) {
  const res = await fetch(url);
  if (res.status === 401) {
    showLogin();
    return;
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `HTTP ${res.status}`);
  }

  const disposition = res.headers.get('Content-Disposition') || '';
  const match = disposition.match(/filename="([^"]+)"/i);
  const filename = match ? match[1] : fallbackName;
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  showToast(`Збережено ${filename}`);
}

function setSseBadge(mode) {
  const badge = el('sse-badge');
  const text = el('sse-text');
  if (mode === 'live') {
    badge.className = 'status-badge online';
    text.textContent = 'Live';
  } else if (mode === 'reconnecting') {
    badge.className = 'status-badge starting';
    text.textContent = 'З’єднання...';
  } else {
    badge.className = 'status-badge stopped';
    text.textContent = 'Офлайн';
  }
}

function disconnectStream() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  setSseBadge('offline');
}

function connectStream() {
  disconnectStream();
  setSseBadge('reconnecting');

  const es = new EventSource('/api/stream');
  state.eventSource = es;

  es.onopen = () => {
    setSseBadge('live');
  };

  es.addEventListener('status', (event) => {
    try {
      const data = JSON.parse(event.data);
      renderStatus(data);
    } catch {}
  });

  es.addEventListener('log', (event) => {
    try {
      const item = JSON.parse(event.data);
      handleIncomingEvent(item);
    } catch {}
  });

  es.addEventListener('bulk', (event) => {
    try {
      const job = JSON.parse(event.data);
      handleBulkUpdate(job);
    } catch {}
  });

  es.addEventListener('guilds', () => {
    refreshGuilds().catch(() => {});
  });

  es.onerror = () => {
    setSseBadge('reconnecting');
    if (state.authCheckInFlight) return;
    state.authCheckInFlight = true;
    fetch('/api/auth/me')
      .then((res) => res.json())
      .then((data) => {
        if (!data.authenticated) showLogin();
      })
      .catch(() => {})
      .finally(() => {
        state.authCheckInFlight = false;
      });
  };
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

  el('empty-guilds').classList.toggle('hidden', !(noGuilds && key !== 'events' && key !== 'music'));

  if (needsGuild && state.guilds.length === 0) return;
  el(`section-${key}`).classList.remove('hidden');
}

function showLogin() {
  disconnectStream();
  clearTimeout(state.eventSearchTimer);
  el('app-view').classList.add('hidden');
  el('login-view').classList.remove('hidden');
  el('login-password').focus();
}

function showApp() {
  el('login-view').classList.add('hidden');
  el('app-view').classList.remove('hidden');
  showSection(state.section);
  connectStream();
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
  state.online = Boolean(data.online);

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

  renderBulkJob(state.guildId ? state.bulkJobs.get(state.guildId) || null : null);

  if (data.lastError) {
    el('error-banner-text').textContent = data.lastError;
    el('error-banner').classList.remove('hidden');
  } else {
    el('error-banner').classList.add('hidden');
  }
}

function fillRoleSelect(selectEl, roles, emptyLabel, selectedValue) {
  selectEl.innerHTML = '';
  const emptyOption = document.createElement('option');
  emptyOption.value = '';
  emptyOption.textContent = emptyLabel;
  selectEl.appendChild(emptyOption);

  for (const role of roles) {
    const option = document.createElement('option');
    option.value = role.id;
    const suffix = role.managed ? ' (бот-інтеграція)' : !role.assignable ? ' (немає прав)' : '';
    option.textContent = `${role.name}${suffix}`;
    if (!role.assignable) option.disabled = true;
    selectEl.appendChild(option);
  }

  selectEl.value = selectedValue && roles.some((r) => r.id === selectedValue) ? selectedValue : '';
}

function handleBulkUpdate(job) {
  if (!job?.guildId) return;
  const prevStatus = state.lastBulkStatus.get(job.guildId);
  state.bulkJobs.set(job.guildId, job);
  state.lastBulkStatus.set(job.guildId, job.status);

  if (job.guildId === state.guildId) {
    renderBulkJob(job);
  }

  if (prevStatus === 'running' && !job.running) {
    if (job.status === 'completed') {
      showToast(`Масова видача завершена: видано ${job.assigned} із ${job.total}`);
    } else if (job.status === 'cancelled') {
      showToast(`Масову видачу зупинено: видано ${job.assigned} із ${job.total}`);
    } else if (job.status === 'error') {
      showToast(job.error || 'Помилка масової видачі', 'error');
    }
  }
}

function renderBulkJob(job) {
  const startBtn = el('btn-bulk-start');
  const cancelBtn = el('btn-bulk-cancel');
  const progressBox = el('bulk-progress');
  const fill = el('bulk-bar-fill');

  if (!job) {
    startBtn.disabled = !state.online;
    cancelBtn.classList.add('hidden');
    progressBox.classList.add('hidden');
    return;
  }

  startBtn.disabled = !state.online || job.running;
  cancelBtn.classList.toggle('hidden', !job.running);
  progressBox.classList.remove('hidden');

  const percent = job.total > 0 ? Math.round((job.processed / job.total) * 100) : (job.running ? 0 : 100);
  el('bulk-percent').textContent = `${percent}%`;
  fill.style.width = `${percent}%`;
  fill.className = `bulk-bar-fill ${job.running ? '' : job.status}`;

  const statusLabels = {
    running: 'Виконується масова видача...',
    completed: 'Завершено',
    cancelled: 'Зупинено',
    error: 'Помилка'
  };
  el('bulk-status-text').textContent = statusLabels[job.status] || job.status;

  const base = `Оброблено: ${job.processed}/${job.total} · Видано: ${job.assigned} · Вже мали: ${job.alreadyHas} · Пропущено: ${job.skipped} · Помилок: ${job.failed}`;
  el('bulk-detail').textContent = job.error && job.status === 'error' ? `${base} · ${job.error}` : base;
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
  const cfg = details.config;
  fillRoleSelect(el('cfg-autorole-id'), details.roles, '— Не видавати учасникам —', cfg.autoroleId);
  fillRoleSelect(el('cfg-bot-autorole-id'), details.roles, '— Не видавати ботам —', cfg.botAutoroleId);

  const warning = el('role-perm-warning');
  if (!details.canManageRoles) {
    warning.textContent = 'Боту бракує права Manage Roles на цьому сервері.';
  } else {
    warning.textContent = `Підніміть роль "${details.botHighestRole}" вище за авторолі у Discord.`;
  }
  warning.classList.remove('hidden');

  const auditWarning = el('audit-perm-warning');
  if (!details.canViewAuditLog) {
    auditWarning.textContent = 'Боту бракує права View Audit Log — він не зможе визначати, хто змінив роль, нікнейм чи забанив.';
    auditWarning.classList.remove('hidden');
  } else {
    auditWarning.classList.add('hidden');
  }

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

  el('cfg-autorole-enabled').checked = Boolean(cfg.autoroleEnabled);
  el('cfg-autorole-delay').value = cfg.autoroleDelaySec || 0;
  el('cfg-require-screening').checked = Boolean(cfg.requireScreening);

  el('cfg-log-enabled').checked = Boolean(cfg.logEnabled);
  channelSelect.value = cfg.logChannelId && details.channels.some((c) => c.id === cfg.logChannelId)
    ? cfg.logChannelId
    : '';
  el('cfg-log-join').checked = Boolean(cfg.logJoin);
  el('cfg-log-leave').checked = Boolean(cfg.logLeave);
  el('cfg-log-roles').checked = Boolean(cfg.logRoles);
  el('cfg-log-nicknames').checked = cfg.logNicknames !== false;
  el('cfg-log-voice').checked = Boolean(cfg.logVoice);
  el('cfg-log-bans').checked = Boolean(cfg.logBans);

  if (details.bulkJob) {
    state.bulkJobs.set(guildId, details.bulkJob);
    state.lastBulkStatus.set(guildId, details.bulkJob.status);
  }
  renderBulkJob(state.bulkJobs.get(guildId) || null);
}

async function saveConfig() {
  if (!state.guildId) return;
  const payload = {
    autoroleEnabled: el('cfg-autorole-enabled').checked,
    autoroleId: el('cfg-autorole-id').value || null,
    botAutoroleId: el('cfg-bot-autorole-id').value || null,
    autoroleDelaySec: Number.parseInt(el('cfg-autorole-delay').value || '0', 10),
    requireScreening: el('cfg-require-screening').checked,
    logEnabled: el('cfg-log-enabled').checked,
    logChannelId: el('cfg-log-channel').value || null,
    logJoin: el('cfg-log-join').checked,
    logLeave: el('cfg-log-leave').checked,
    logRoles: el('cfg-log-roles').checked,
    logNicknames: el('cfg-log-nicknames').checked,
    logVoice: el('cfg-log-voice').checked,
    logBans: el('cfg-log-bans').checked
  };

  await api(`/api/guilds/${state.guildId}/config`, {
    method: 'PUT',
    body: JSON.stringify(payload)
  });
  showToast('Налаштування збережено');
}

function setSecretBadge(badgeEl, wrapEl, clearEl, inputEl, hasValue) {
  const saved = Boolean(hasValue);
  badgeEl.className = `status-badge ${saved ? 'online' : 'stopped'}`;
  badgeEl.querySelector('span:last-child').textContent = saved ? 'Збережено' : 'Не задано';
  wrapEl.classList.toggle('hidden', !saved);
  clearEl.checked = false;
  inputEl.value = '';
  inputEl.disabled = false;
}

function renderMusicSettings(data = {}) {
  el('cfg-extractor-mode').value = data.extractor_mode || 'cobalt_fallback';
  el('cfg-cobalt-url').value = data.cobalt_url || '';
  el('cfg-cobalt-auth-scheme').value = data.cobalt_auth_scheme || 'Api-Key';
  el('cfg-max-duration').value = data.max_duration_sec ?? 900;
  el('cfg-max-playlist').value = data.max_playlist_items ?? 25;
  el('cfg-idle-timeout').value = data.idle_timeout_sec ?? 180;
  el('cfg-allowed-users').value = Array.isArray(data.allowed_user_ids)
    ? data.allowed_user_ids.join(', ')
    : (data.allowed_user_ids || '');

  setSecretBadge(
    el('cobalt-key-badge'),
    el('clear-api-key-wrap'),
    el('cfg-clear-api-key'),
    el('cfg-cobalt-api-key'),
    data.has_cobalt_api_key
  );

  setSecretBadge(
    el('cookies-badge'),
    el('clear-cookies-wrap'),
    el('cfg-clear-cookies'),
    el('cfg-ytdlp-cookies'),
    data.has_ytdlp_cookies
  );
}

async function loadMusicSettings() {
  const data = await api('/api/music/settings');
  renderMusicSettings(data);
  return data;
}

async function saveMusicSettings() {
  const maxDuration = Number.parseInt(el('cfg-max-duration').value || '900', 10);
  const maxPlaylist = Number.parseInt(el('cfg-max-playlist').value || '25', 10);
  const idleTimeout = Number.parseInt(el('cfg-idle-timeout').value || '180', 10);

  const payload = {
    extractor_mode: el('cfg-extractor-mode').value,
    cobalt_url: el('cfg-cobalt-url').value.trim(),
    cobalt_auth_scheme: el('cfg-cobalt-auth-scheme').value,
    max_duration_sec: Number.isFinite(maxDuration) ? maxDuration : 900,
    max_playlist_items: Number.isFinite(maxPlaylist) ? maxPlaylist : 25,
    idle_timeout_sec: Number.isFinite(idleTimeout) ? idleTimeout : 180,
    allowed_user_ids: el('cfg-allowed-users').value.trim()
  };

  const clearApiKey = el('cfg-clear-api-key').checked;
  const apiKey = el('cfg-cobalt-api-key').value.trim();
  if (clearApiKey) {
    payload.clear_api_key = true;
  } else if (apiKey) {
    payload.cobalt_api_key = apiKey;
  }

  const clearCookies = el('cfg-clear-cookies').checked;
  const cookies = el('cfg-ytdlp-cookies').value.trim();
  if (clearCookies) {
    payload.clear_cookies = true;
  } else if (cookies) {
    payload.ytdlp_cookies = cookies;
  }

  const updated = await api('/api/music/settings', {
    method: 'PUT',
    body: JSON.stringify(payload)
  });
  renderMusicSettings(updated);
  showToast('Налаштування музики збережено');
}

function renderCobaltTestResult(mode, title, meta = '', services = []) {
  const box = el('cobalt-test-result');
  const servicesEl = el('cobalt-test-services');

  box.className = `cobalt-test-result ${mode === 'ok' ? 'ok' : mode === 'error' ? 'error' : ''}`.trim();
  el('cobalt-test-title').textContent = title;
  el('cobalt-test-meta').textContent = meta;

  servicesEl.innerHTML = '';
  if (Array.isArray(services) && services.length > 0) {
    for (const service of services) {
      const chip = document.createElement('span');
      chip.className = 'service-chip';
      chip.textContent = String(service);
      servicesEl.appendChild(chip);
    }
    servicesEl.classList.remove('hidden');
  } else {
    servicesEl.classList.add('hidden');
  }
}

async function testCobaltConnection() {
  const url = el('cfg-cobalt-url').value.trim();
  if (!url) {
    showToast('Спочатку вкажіть URL інстансу Cobalt', 'error');
    return;
  }

  const btn = el('btn-test-cobalt');
  const authScheme = el('cfg-cobalt-auth-scheme').value;
  const apiKey = el('cfg-cobalt-api-key').value.trim();
  const payload = { url, auth_scheme: authScheme };
  if (apiKey) payload.api_key = apiKey;

  btn.disabled = true;
  renderCobaltTestResult('loading', 'Перевіряю з’єднання з Cobalt...');

  try {
    const data = await api('/api/music/cobalt/test', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    const metaParts = [];
    if (data.version) metaParts.push(`v${String(data.version).replace(/^v/i, '')}`);
    if (typeof data.latency === 'number') metaParts.push(`${data.latency} мс`);
    renderCobaltTestResult('ok', 'З’єднання успішне', metaParts.join(' · '), data.services || []);
    showToast('Cobalt доступний');
  } catch (err) {
    renderCobaltTestResult('error', 'Не вдалося підключитися', err.message);
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

function getEventFilters() {
  return {
    level: el('events-level').value,
    type: el('events-type').value,
    q: el('events-search').value.trim()
  };
}

function updateClearFiltersVisibility() {
  const { level, type, q } = getEventFilters();
  el('btn-clear-events-filter').classList.toggle('hidden', !(level || type || q));
}

function renderEventTypeOptions(types) {
  const select = el('events-type');
  const current = select.value;
  select.innerHTML = '';

  const allOpt = document.createElement('option');
  allOpt.value = '';
  allOpt.textContent = 'Усі типи';
  select.appendChild(allOpt);

  for (const t of types) {
    const opt = document.createElement('option');
    opt.value = t;
    opt.textContent = t;
    select.appendChild(opt);
  }

  select.value = types.includes(current) ? current : '';
}

function matchesEventFilters(item) {
  const { level, type, q } = getEventFilters();
  if (level && item.level !== level) return false;
  if (type && item.eventType !== type) return false;
  if (q) {
    const needle = q.toLocaleLowerCase('uk-UA');
    const msgMatch = item.message.toLocaleLowerCase('uk-UA').includes(needle);
    const typeMatch = item.eventType.toLocaleLowerCase('uk-UA').includes(needle);
    if (!msgMatch && !typeMatch) return false;
  }
  return true;
}

function handleIncomingEvent(item) {
  if (!item?.id) return;
  if (!state.eventTypes.includes(item.eventType)) {
    state.eventTypes = [...state.eventTypes, item.eventType].sort();
    renderEventTypeOptions(state.eventTypes);
  }

  if (!matchesEventFilters(item)) return;
  if (state.events.some((existing) => existing.id === item.id)) return;

  state.events = [item, ...state.events].slice(0, 100);
  state.eventsTotal = Math.min(state.eventsTotal + 1, 500);
  renderEventsList();
}

function renderEventsList() {
  const container = el('events-list');
  container.innerHTML = '';

  el('events-count').textContent = state.eventsTotal === state.events.length
    ? `Показано: ${state.events.length}`
    : `Показано: ${state.events.length} із ${state.eventsTotal}`;

  if (!state.events.length) {
    const empty = document.createElement('p');
    empty.className = 'events-empty';
    const { level, type, q } = getEventFilters();
    empty.textContent = level || type || q ? 'За обраними фільтрами нічого не знайдено' : 'Подій поки немає';
    container.appendChild(empty);
    return;
  }

  const levels = {
    error: 'error',
    warn: 'warn',
    info: 'info'
  };

  for (const item of state.events) {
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

async function refreshEvents() {
  const { level, type, q } = getEventFilters();
  updateClearFiltersVisibility();
  const params = new URLSearchParams({ limit: '100' });
  if (level) params.set('level', level);
  if (type) params.set('type', type);
  if (q) params.set('q', q);

  const data = await api(`/api/events?${params.toString()}`);
  state.events = data.events || [];
  state.eventTypes = data.eventTypes || [];
  state.eventsTotal = Number(data.total) || state.events.length;
  renderEventTypeOptions(state.eventTypes);
  renderEventsList();
}

async function bootstrap() {
  showApp();
  await refreshStatus().catch(() => {});
  await refreshGuilds().catch(() => {});
  await loadMusicSettings().catch(() => {});
  await refreshEvents().catch(() => {});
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
  disconnectStream();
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
      showToast(action === 'stop' ? 'Бота зупинено' : 'Команду виконано');
    } catch (err) {
      showToast(err.message, 'error');
      await refreshStatus().catch(() => {});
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

el('btn-refresh-music').addEventListener('click', () => {
  loadMusicSettings()
    .then(() => showToast('Налаштування музики оновлено'))
    .catch((err) => showToast(err.message, 'error'));
});

el('btn-test-cobalt').addEventListener('click', () => {
  testCobaltConnection();
});

el('btn-save-music-cobalt').addEventListener('click', () => {
  saveMusicSettings().catch((err) => showToast(err.message, 'error'));
});

el('btn-save-music-limits').addEventListener('click', () => {
  saveMusicSettings().catch((err) => showToast(err.message, 'error'));
});

el('cfg-clear-api-key').addEventListener('change', (event) => {
  const checked = event.target.checked;
  const input = el('cfg-cobalt-api-key');
  input.disabled = checked;
  if (checked) input.value = '';
});

el('cfg-clear-cookies').addEventListener('change', (event) => {
  const checked = event.target.checked;
  const input = el('cfg-ytdlp-cookies');
  input.disabled = checked;
  if (checked) input.value = '';
});

el('btn-bulk-start').addEventListener('click', async () => {
  if (!state.guildId) return;
  try {
    const { job } = await api(`/api/guilds/${state.guildId}/bulk-autorole`, {
      method: 'POST',
      body: JSON.stringify({
        target: el('bulk-target').value,
        autoroleId: el('cfg-autorole-id').value || null,
        botAutoroleId: el('cfg-bot-autorole-id').value || null,
        respectScreening: el('cfg-require-screening').checked
      })
    });
    handleBulkUpdate(job);
    showToast('Масову видачу запущено');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

el('btn-bulk-cancel').addEventListener('click', async () => {
  if (!state.guildId) return;
  try {
    const { job } = await api(`/api/guilds/${state.guildId}/bulk-autorole/cancel`, {
      method: 'POST'
    });
    handleBulkUpdate(job);
    showToast('Зупиняю масову видачу...');
  } catch (err) {
    showToast(err.message, 'error');
  }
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
  } catch (err) {
    showToast(err.message, 'error');
  }
});

el('btn-backup-sqlite').addEventListener('click', () => {
  downloadBackup('/api/backup/sqlite', 'just-solo-bot.sqlite').catch((err) => showToast(err.message, 'error'));
});

el('btn-backup-json').addEventListener('click', () => {
  downloadBackup('/api/backup/json', 'just-solo-bot-config.json').catch((err) => showToast(err.message, 'error'));
});

el('btn-refresh-events').addEventListener('click', () => {
  refreshEvents().catch((err) => showToast(err.message, 'error'));
});

el('events-level').addEventListener('change', () => {
  refreshEvents().catch((err) => showToast(err.message, 'error'));
});

el('events-type').addEventListener('change', () => {
  refreshEvents().catch((err) => showToast(err.message, 'error'));
});

el('events-search').addEventListener('input', () => {
  updateClearFiltersVisibility();
  clearTimeout(state.eventSearchTimer);
  state.eventSearchTimer = setTimeout(() => {
    refreshEvents().catch((err) => showToast(err.message, 'error'));
  }, 200);
});

el('btn-clear-events-filter').addEventListener('click', () => {
  el('events-search').value = '';
  el('events-level').value = '';
  el('events-type').value = '';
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
