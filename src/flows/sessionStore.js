import { config } from '../config/env.js';

const sessions = new Map();

function defaultTtlMs() {
  return (config.whatsapp.sessionTimeoutMinutes || 15) * 60 * 1000;
}

export function getSession(jid) {
  const entry = sessions.get(jid);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    sessions.delete(jid);
    return null;
  }
  return entry.data;
}

/**
 * Guarda la sesión de un chat.
 * @param {object} [opts]
 * @param {number} [opts.ttlMs] Duración personalizada (ej. recordatorios o atención con asesor).
 *                              Por defecto usa SESSION_TIMEOUT_MINUTES.
 */
export function setSession(jid, data, { ttlMs } = {}) {
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : defaultTtlMs();
  sessions.set(jid, {
    data,
    expiresAt: Date.now() + ttl,
  });
}

export function clearSession(jid) {
  sessions.delete(jid);
}
