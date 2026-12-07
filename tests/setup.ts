import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach } from 'vitest';

process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-')), 'test.db');
process.env.TIMEZONE = 'Asia/Kolkata';
process.env.OPENAI_API_KEY ||= 'test-key';

beforeEach(async () => {
  const { initDb } = await import('../src/memory.js');
  initDb().exec('DELETE FROM memories; DELETE FROM messages; DELETE FROM kv;');
});
