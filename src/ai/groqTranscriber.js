import { config } from '../config/env.js';

/**
 * Transcribe una nota de voz de WhatsApp (ogg/opus) a texto en español usando Groq (Whisper).
 * Devuelve el texto o null si falla.
 */
export async function transcribeAudio(buffer, { mimetype = 'audio/ogg', logger } = {}) {
  if (!config.groq.enabled || !buffer?.length) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);

  try {
    const cleanMime = String(mimetype).split(';')[0].trim() || 'audio/ogg';
    const ext = cleanMime.includes('mp4') || cleanMime.includes('m4a') ? 'm4a'
      : cleanMime.includes('mpeg') || cleanMime.includes('mp3') ? 'mp3'
        : cleanMime.includes('wav') ? 'wav'
          : cleanMime.includes('webm') ? 'webm'
            : 'ogg';

    const form = new FormData();
    form.append('file', new Blob([buffer], { type: cleanMime }), `audio.${ext}`);
    form.append('model', config.groq.whisperModel);
    form.append('language', 'es');
    form.append('temperature', '0');
    form.append('response_format', 'json');
    // Contexto para mejorar la precisión con fechas, horas y nombres
    form.append('prompt', `Mensaje de voz de un paciente para agendar, reprogramar o cancelar una cita en ${config.clinic.name}.`);

    const res = await fetch(`${config.groq.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.groq.apiKey}` },
      body: form,
      signal: controller.signal,
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      logger?.error?.({ status: res.status, detail: detail.slice(0, 300) }, 'Groq rechazó la transcripción');
      return null;
    }

    const data = await res.json();
    const text = String(data?.text || '').trim();
    return text || null;
  } catch (err) {
    logger?.error?.({ err: err?.message }, 'Error transcribiendo audio con Groq');
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

const NUMBER_WORDS = {
  uno: '1', una: '1', primero: '1', primera: '1',
  dos: '2', segundo: '2', segunda: '2',
  tres: '3', tercero: '3', tercera: '3',
  cuatro: '4', cuarto: '4', cuarta: '4',
  cinco: '5', quinto: '5', quinta: '5',
  seis: '6', sexto: '6', sexta: '6',
  siete: '7', ocho: '8', nueve: '9', diez: '10',
};

/**
 * Adapta el texto transcrito para que funcione con los menús numerados:
 * "Uno." -> "1", "La opción dos" -> "2", "Sí." -> "Sí", "Carlos Pérez." -> "Carlos Pérez".
 */
export function normalizeVoiceText(text) {
  let t = String(text || '').trim().replace(/^[¿¡\s]+/, '').replace(/[.!?,;\s]+$/, '');

  const simple = t
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/^(la |el )?(opcion |numero |la opcion |el numero )?(numero )?/, '')
    .trim();

  if (NUMBER_WORDS[simple]) return NUMBER_WORDS[simple];
  if (/^\d{1,2}$/.test(simple)) return simple;
  return t;
}
