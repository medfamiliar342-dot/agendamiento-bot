import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config/env.js';

/**
 * Perfiles de pacientes (nombre + celular) persistidos en un JSON ligero
 * (en Railway debe vivir en el Volume /data). Clave: JID de WhatsApp del paciente.
 */

let cache = null;
let writeChain = Promise.resolve();

function load() {
  if (cache !== null) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(config.patients.profilesFile, 'utf8')) || {};
  } catch {
    cache = {};
  }
  return cache;
}

function persist() {
  const snapshot = JSON.stringify(cache, null, 2);
  // Escrituras en serie para que dos guardados simultáneos no se pisen
  writeChain = writeChain
    .catch(() => {})
    .then(async () => {
      await fsPromises.mkdir(path.dirname(config.patients.profilesFile), { recursive: true });
      await fsPromises.writeFile(config.patients.profilesFile, snapshot, 'utf8');
    });
  return writeChain;
}

export function getPatientProfile(jid) {
  if (!jid) return null;
  return load()[jid] || null;
}

export function isProfileComplete(profile) {
  return Boolean(profile?.name && profile?.phone);
}

export async function savePatientProfile(jid, partial) {
  const profiles = load();
  const now = new Date().toISOString();
  profiles[jid] = {
    ...(profiles[jid] || { createdAt: now }),
    ...partial,
    updatedAt: now,
  };
  await persist();
  return profiles[jid];
}

/** Primer nombre para saludar de forma cercana ("Carlos Pérez" -> "Carlos"). */
export function firstName(fullName) {
  return String(fullName || '').trim().split(/\s+/)[0] || '';
}
