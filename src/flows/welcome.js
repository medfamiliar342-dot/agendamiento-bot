import fs from 'node:fs';
import { config } from '../config/env.js';
import { sendImage } from '../whatsapp/client.js';
import { getPatientProfile, savePatientProfile, firstName } from './patientStore.js';

/**
 * Imagen de bienvenida del consultorio (assets/bienvenida.png) con un saludo.
 * Se envía al iniciar una conversación, como máximo una vez cada WELCOME_IMAGE_EVERY_HOURS
 * por paciente, para no repetirla en cada "hola".
 */

let cachedImage;

function loadImage() {
  if (cachedImage !== undefined) return cachedImage;
  try {
    cachedImage = fs.readFileSync(config.clinic.welcomeImagePath);
  } catch {
    cachedImage = null;
  }
  return cachedImage;
}

export function buildWelcomeCaption(name = '') {
  const first = firstName(name);

  // Texto personalizable por cliente (assets/bienvenida.txt)
  if (config.clinic.welcomeText) {
    return config.clinic.welcomeText
      .replaceAll('{saludo}', first ? `¡Hola *${first}*!` : '¡Hola!')
      .replaceAll('{asistente}', config.clinic.assistantName)
      .replaceAll('{consultorio}', config.clinic.name)
      .replaceAll('{emoji}', config.clinic.emoji);
  }

  const lines = [`👋 ¡Hola${first ? ` *${first}*` : ''}! Te damos la bienvenida a *${config.clinic.name}* ${config.clinic.emoji}`];
  if (config.clinic.tagline) lines.push('', config.clinic.tagline);
  return lines.join('\n');
}

/**
 * Envía la imagen con el saludo si corresponde. Devuelve true si se envió
 * (para no repetir el saludo en el siguiente mensaje).
 */
export async function sendWelcomeImage(jid, { name = '', logger } = {}) {
  const image = loadImage();
  if (!image) return false;

  const profile = getPatientProfile(jid);
  const everyMs = (config.clinic.welcomeImageEveryHours || 0) * 60 * 60 * 1000;
  const lastSent = profile?.welcomeImageAt ? Date.parse(profile.welcomeImageAt) : 0;
  if (lastSent && everyMs > 0 && Date.now() - lastSent < everyMs) return false;

  try {
    await sendImage(jid, image, buildWelcomeCaption(name || profile?.name));
    await savePatientProfile(jid, { welcomeImageAt: new Date().toISOString() });
    return true;
  } catch (err) {
    logger?.warn?.({ err: err?.message }, 'No se pudo enviar la imagen de bienvenida');
    return false;
  }
}
