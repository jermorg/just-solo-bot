import { normalizeCobaltUrl } from './config.js';
import { testCobaltInstance } from './extractor.js';

export function registerMusicRoutes(app, { requireAuth, configStore, db }) {
  app.get('/api/music/settings', requireAuth, (req, res) => {
    res.json(configStore.getPublicSettings());
  });

  app.put('/api/music/settings', requireAuth, (req, res) => {
    try {
      const updated = configStore.updateSettings(req.body || {});
      db?.addEvent('info', 'music_config_saved', null, 'Оновлено налаштування музики');
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/music/cobalt/test', requireAuth, async (req, res) => {
    try {
      const current = configStore.getSettings();
      const targetUrl = normalizeCobaltUrl(req.body?.url ?? current.cobalt_url);
      if (!targetUrl) {
        return res.status(400).json({ error: 'Вкажи URL інстансу Cobalt.' });
      }
      const sameAsSaved = targetUrl === current.cobalt_url;
      const providedKey = typeof req.body?.api_key === 'string' ? req.body.api_key.trim() : '';
      const apiKey = providedKey || (sameAsSaved ? current.cobalt_api_key : '');
      const authScheme = req.body?.auth_scheme || current.cobalt_auth_scheme;
      const result = await testCobaltInstance({ url: targetUrl, authScheme, apiKey });
      return res.json(result);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  });
}
