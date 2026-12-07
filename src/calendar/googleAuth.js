import { google } from 'googleapis';
import { config } from '../config/env.js';

let cachedCalendar = null;

function loadServiceAccountCredentials() {
  if (config.google.serviceAccountJsonBase64) {
    const jsonStr = Buffer.from(config.google.serviceAccountJsonBase64, 'base64').toString('utf8');
    const parsed = JSON.parse(jsonStr);
    return {
      client_email: parsed.client_email,
      private_key: parsed.private_key,
    };
  }

  return {
    client_email: config.google.serviceAccountEmail,
    private_key: config.google.privateKey,
  };
}

export function getCalendarClient() {
  if (cachedCalendar) return cachedCalendar;

  const { client_email, private_key } = loadServiceAccountCredentials();
  if (!client_email || !private_key) {
    throw new Error('Faltan credenciales de Google Service Account en .env');
  }

  const auth = new google.auth.JWT({
    email: client_email,
    key: private_key,
    scopes: ['https://www.googleapis.com/auth/calendar'],
  });

  cachedCalendar = google.calendar({ version: 'v3', auth });
  return cachedCalendar;
}
