import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import { config } from '../config/env.js';

/**
 * Respuestas por nota de voz: Gemini convierte el texto en audio (PCM 24 kHz)
 * y ffmpeg lo pasa a OGG/Opus, el formato de las notas de voz de WhatsApp.
 */

const SAMPLE_RATE = 24000;

const NUMBER_EMOJI = {
  '1️⃣': '1', '2️⃣': '2', '3️⃣': '3', '4️⃣': '4', '5️⃣': '5',
  '6️⃣': '6', '7️⃣': '7', '8️⃣': '8', '9️⃣': '9', '🔟': '10',
};

/**
 * Convierte un mensaje de WhatsApp en un texto natural para leer en voz alta:
 * sin asteriscos, enlaces ni emojis, y con las opciones numeradas como "opción 1, ...".
 */
export function toSpeakableText(text) {
  let t = String(text || '');

  // Viñetas numéricas en emoji -> "Opción N:"
  for (const [emoji, num] of Object.entries(NUMBER_EMOJI)) {
    t = t.split(emoji).join(`Opción ${num}:`);
  }

  t = t
    .replace(/https?:\/\/\S+/g, '')               // enlaces
    .replace(/\(https?:[^)]*\)/g, '')
    .replace(/[*_~`]/g, '')                       // formato de WhatsApp
    .replace(/\+?57(\d{10})/g, '$1')              // indicativo colombiano
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{20E3}]/gu, '') // emojis
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // Que las líneas sueltas terminen en pausa para que la voz no las encadene
  t = t
    .split('\n')
    .map((line) => (line && !/[.,;:!?¿¡]$/.test(line) ? `${line}.` : line))
    .join('\n');

  const max = config.tts.maxChars;
  if (t.length > max) {
    const cut = t.slice(0, max);
    const lastStop = Math.max(cut.lastIndexOf('.'), cut.lastIndexOf('\n'));
    t = lastStop > max * 0.5 ? cut.slice(0, lastStop + 1) : cut;
  }
  return t;
}

async function synthesizePcm(text, logger) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.tts.timeoutMs);

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${config.tts.model}:generateContent`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': config.tts.apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: `[${config.tts.style}] ${text}` }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: config.tts.voice } },
          },
        },
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      logger?.warn?.({ status: res.status, detail: detail.slice(0, 300) }, 'Gemini rechazó la síntesis de voz');
      return null;
    }

    const data = await res.json();
    const part = data?.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
    if (!part) return null;
    return Buffer.from(part.inlineData.data, 'base64');
  } catch (err) {
    logger?.warn?.({ err: err?.message }, 'Error generando voz con Gemini');
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/** PCM 16-bit mono 24 kHz -> OGG/Opus (nota de voz de WhatsApp). */
function pcmToOggOpus(pcm) {
  return new Promise((resolve, reject) => {
    const ff = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 's16le', '-ar', String(SAMPLE_RATE), '-ac', '1', '-i', 'pipe:0',
      '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip',
      '-f', 'ogg', 'pipe:1',
    ]);
    const chunks = [];
    let stderr = '';
    ff.stdout.on('data', (c) => chunks.push(c));
    ff.stderr.on('data', (c) => { stderr += c; });
    ff.on('error', reject);
    ff.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`ffmpeg terminó con código ${code}: ${stderr.slice(0, 200)}`));
    });
    ff.stdin.on('error', () => {});
    ff.stdin.end(pcm);
  });
}

/**
 * Genera una nota de voz a partir de un mensaje del bot.
 * Devuelve { audio: Buffer(ogg/opus), seconds } o null si no se pudo.
 */
export async function textToVoiceNote(text, { logger } = {}) {
  if (!config.tts.enabled) return null;
  const speakable = toSpeakableText(text);
  if (!speakable) return null;

  const pcm = await synthesizePcm(speakable, logger);
  if (!pcm?.length) return null;

  try {
    const audio = await pcmToOggOpus(pcm);
    const seconds = Math.max(1, Math.round(pcm.length / 2 / SAMPLE_RATE));
    return { audio, seconds };
  } catch (err) {
    logger?.warn?.({ err: err?.message }, 'No se pudo convertir el audio a nota de voz');
    return null;
  }
}
