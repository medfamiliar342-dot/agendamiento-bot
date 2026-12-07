import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config/env.js';

/**
 * Chats en los que una persona tomó el control desde el número del bot (#pausa).
 * Mientras estén aquí, el bot no responde en ese chat. Se guarda en disco para
 * que un reinicio del bot no lo haga volver a interrumpir.
 * Formato: { "<jid>": { pausedAt, expiresAt|null } }
 */

let cache = null;
let writeChain = Promise.resolve();

function load() {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(config.takeover.pausedChatsFile, 'utf8')) || {};
  } catch {
    cache = {};
  }
  return cache;
}

function persist() {
  const snapshot = JSON.stringify(cache, null, 2);
  writeChain = writeChain
    .catch(() => {})
    .then(async () => {
      await fsPromises.mkdir(path.dirname(config.takeover.pausedChatsFile), { recursive: true });
      await fsPromises.writeFile(config.takeover.pausedChatsFile, snapshot, 'utf8');
    })
    .catch(() => {});
  return writeChain;
}

/** Pausa el bot en uno o varios identificadores del mismo chat (número y @lid). */
export async function pauseChat(jids) {
  const data = load();
  const now = Date.now();
  const maxMs = (config.takeover.maxHours || 0) * 60 * 60 * 1000;
  for (const jid of [].concat(jids).filter(Boolean)) {
    data[jid] = {
      pausedAt: new Date(now).toISOString(),
      expiresAt: maxMs > 0 ? new Date(now + maxMs).toISOString() : null,
    };
  }
  await persist();
}

export async function resumeChat(jids) {
  const data = load();
  let changed = false;
  for (const jid of [].concat(jids).filter(Boolean)) {
    if (data[jid]) {
      delete data[jid];
      changed = true;
    }
  }
  if (changed) await persist();
  return changed;
}

/** true si alguno de los identificadores del chat está en pausa (y no ha vencido). */
export function isChatPaused(...jids) {
  const data = load();
  let expired = false;
  let paused = false;
  for (const jid of jids.filter(Boolean)) {
    const entry = data[jid];
    if (!entry) continue;
    if (entry.expiresAt && Date.parse(entry.expiresAt) < Date.now()) {
      delete data[jid];
      expired = true;
      continue;
    }
    paused = true;
  }
  if (expired) persist();
  return paused;
}
