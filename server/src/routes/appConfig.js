import { Router } from 'express';

const router = Router();

/*
  GET /api/app-config
  Lets the mobile app know whether it must (min_version) or should (latest_version) be updated.
  Everything comes from environment variables on Render, so raising the minimum is a settings
  change, not a deploy:
    APP_MIN_VERSION   oldest app version allowed to run, e.g. 4.1.0 (default: no minimum)
    APP_LATEST_VERSION newest published version, e.g. 4.2.0 (default: none, no nudge)
    APP_STORE_URL_ANDROID / APP_STORE_URL_IOS  where "Update" sends the customer
*/
router.get('/', (req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  res.json({
    min_version: String(process.env.APP_MIN_VERSION || '0.0.0').trim(),
    latest_version: String(process.env.APP_LATEST_VERSION || '').trim() || null,
    store_url_android: process.env.APP_STORE_URL_ANDROID || null,
    store_url_ios: process.env.APP_STORE_URL_IOS || null
  });
});

export default router;
