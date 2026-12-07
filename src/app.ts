/** Express app: web chat UI + REST API. (server.ts starts it together with the scheduler.) */
import path from 'node:path';
import express, { type Response } from 'express';
import * as agent from './agent.js';
import * as briefing from './briefing.js';
import { getTimezone } from './calendar.js';
import { config, ROOT } from './config.js';
import { getMyEmail } from './gmail.js';
import { isAuthorized } from './googleAuth.js';
import * as memory from './memory.js';
import { nextBriefTime } from './scheduler.js';
import { formatWithOffset } from './time.js';

const fail = (res: Response, err: unknown, code = 500) => {
  const e = err as Error;
  res.status(code).json({ detail: `${e.name ?? 'Error'}: ${e.message ?? String(err)}` });
};

export function createApp() {
  const app = express();
  app.use(express.json());
  app.use(express.static(path.join(ROOT, 'public')));

  app.post('/api/chat', async (req, res) => {
    const message = String(req.body?.message ?? '').trim();
    const sessionId = String(req.body?.session_id ?? 'default');
    if (!message) return void res.status(400).json({ detail: 'Empty message' });
    try {
      const { reply, toolCalls } = await agent.runTurn(sessionId, message);
      res.json({ reply, tools_used: toolCalls.map((t) => t.tool) });
      // Memory is updated after every interaction, without delaying the reply.
      agent.updateMemoryFromTurn(message, reply, toolCalls)
        .catch((err) => console.error('[memory] update failed:', (err as Error).message));
    } catch (err) {
      fail(res, err);
    }
  });

  app.get('/api/history', (req, res) => {
    res.json(memory.getHistory(String(req.query.session_id ?? 'default'), Number(req.query.limit ?? 100)));
  });

  app.get('/api/memories', (_req, res) => res.json(memory.listMemories()));

  app.delete('/api/memories/:id', (req, res) => {
    if (!memory.deleteMemory(Number(req.params.id))) return void res.status(404).json({ detail: 'Not found' });
    res.json({ deleted: Number(req.params.id) });
  });

  app.post('/api/brief/run', async (req, res) => {
    try {
      res.json({ brief: await briefing.runDailyBrief({ sendEmail: req.query.send_email !== 'false' }) });
    } catch (err) {
      fail(res, err);
    }
  });

  app.post('/api/memory/sync', async (_req, res) => {
    try {
      res.json(await briefing.syncMemory());
    } catch (err) {
      fail(res, err);
    }
  });

  app.get('/api/status', async (_req, res) => {
    const connected = await isAuthorized();
    let email: string | null = null;
    if (connected) email = await getMyEmail().catch(() => null);
    const tz = await getTimezone();
    res.json({
      google_connected: connected,
      email,
      openai_configured: Boolean(config.openaiApiKey),
      model: config.openaiModel,
      timezone: tz,
      next_brief: formatWithOffset(nextBriefTime(tz), tz),
    });
  });

  return app;
}
