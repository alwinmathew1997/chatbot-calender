/** Central configuration, loaded from environment / .env. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(ROOT, '.env'), quiet: true });

const env = process.env;

export const config = {
  openaiApiKey: env.OPENAI_API_KEY ?? '',
  openaiModel: env.OPENAI_MODEL || 'gpt-4o-mini',

  credentialsFile: path.join(ROOT, env.GOOGLE_CREDENTIALS_FILE || 'credentials.json'),
  tokenFile: path.join(ROOT, 'token.json'),
  scopes: [
    'https://www.googleapis.com/auth/gmail.modify', // read, label, trash
    'https://www.googleapis.com/auth/gmail.send', // send / reply
    'https://www.googleapis.com/auth/gmail.compose', // drafts
    'https://www.googleapis.com/auth/calendar', // full calendar CRUD
  ],

  dbPath: env.DB_PATH || path.join(ROOT, 'data', 'assistant.db'),
  port: Number(env.PORT || 8000),

  timezone: env.TIMEZONE || '',
  briefHour: Number(env.BRIEF_HOUR || 9),
  briefMinute: Number(env.BRIEF_MINUTE || 0),
  briefGraceMinutes: 120, // still send the brief if the machine wakes up within this window
  briefEmailTo: env.BRIEF_EMAIL_TO || '',
  memorySyncMinutes: Number(env.MEMORY_SYNC_MINUTES || 120),

  historyTurns: 20, // past messages sent to the LLM each turn
  maxToolRounds: 8, // safety cap on the agent loop
};

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
