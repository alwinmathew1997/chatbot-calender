/** Entry point: one process = web UI + API + scheduler.  Run: npm start */
import { createApp } from './app.js';
import { getTimezone } from './calendar.js';
import { config } from './config.js';
import { isAuthorized } from './googleAuth.js';
import { initDb } from './memory.js';
import { startScheduler } from './scheduler.js';

initDb();
if (!(await isAuthorized())) console.warn('⚠️  Google not connected — run `npm run auth`, then restart.');
if (!config.openaiApiKey) console.warn('⚠️  OPENAI_API_KEY missing — copy .env.example to .env and add it.');

startScheduler(await getTimezone());
createApp().listen(config.port, () => console.log(`Atlas running at http://localhost:${config.port}`));
