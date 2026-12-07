/**
 * Google OAuth (installed-app flow) and API client factories.
 *
 * Run `npm run auth` once: it opens a browser, you grant access, and a refresh token is
 * stored in token.json. After that the google-auth client refreshes access tokens silently.
 */
import fs from 'node:fs/promises';
import { authenticate } from '@google-cloud/local-auth';
import { google } from 'googleapis';
import { config } from './config.js';

export class NotAuthorizedError extends Error {}

type AuthClient = ReturnType<typeof google.auth.fromJSON>;
let cached: AuthClient | null = null;

export async function getAuthClient(): Promise<AuthClient> {
  if (cached) return cached;
  let raw: string;
  try {
    raw = await fs.readFile(config.tokenFile, 'utf8');
  } catch {
    throw new NotAuthorizedError('Google account not connected. Run `npm run auth` first.');
  }
  cached = google.auth.fromJSON(JSON.parse(raw));
  return cached;
}

/** Interactive browser sign-in; saves a refreshable token to token.json. */
export async function authorizeInteractive(): Promise<void> {
  const client = await authenticate({ scopes: config.scopes, keyfilePath: config.credentialsFile });
  const keys = JSON.parse(await fs.readFile(config.credentialsFile, 'utf8'));
  const key = keys.installed ?? keys.web;
  if (!client.credentials.refresh_token) {
    throw new Error('Google returned no refresh token. Remove the app at https://myaccount.google.com/permissions and run again.');
  }
  await fs.writeFile(config.tokenFile, JSON.stringify({
    type: 'authorized_user',
    client_id: key.client_id,
    client_secret: key.client_secret,
    refresh_token: client.credentials.refresh_token,
  }));
  cached = null;
}

export async function isAuthorized(): Promise<boolean> {
  try {
    await getAuthClient();
    return true;
  } catch {
    return false;
  }
}

export async function gmailApi() {
  return google.gmail({ version: 'v1', auth: (await getAuthClient()) as never });
}

export async function calendarApi() {
  return google.calendar({ version: 'v3', auth: (await getAuthClient()) as never });
}
