import { config } from '../config/env.js';
import { getSocket, sendText, ensureSendJid } from './client.js';

const NUMBER_EMOJIS = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];

function formatNumberedMenu({ header, body, options, footer }) {
  const lines = [];
  if (header) lines.push(header);
  if (body) lines.push(body);
  lines.push('');

  options.forEach((opt, idx) => {
    const bullet = NUMBER_EMOJIS[idx] || `${idx + 1}.`;
    const desc = opt.description ? ` — _${opt.description}_` : '';
    lines.push(`${bullet} ${opt.title}${desc}`);
  });

  if (footer) {
    lines.push('');
    lines.push(footer);
  }

  return lines.join('\n');
}

/**
 * Envía una lista seleccionable respetando WHATSAPP_MENU_MODE:
 * - numbered (recomendado en Baileys): menú numerado 100% compatible.
 * - interactive / auto: intenta lista interactiva y cae a numerado si falla.
 */
export async function sendMenu(jid, { header = '', body = '', buttonText = 'Ver opciones', options = [], footer = 'Responde con el número de tu opción.' }) {
  const mode = config.whatsapp.menuMode;

  if (mode === 'interactive' || mode === 'auto') {
    try {
      const sock = getSocket();
      if (sock) {
        await sock.sendMessage(await ensureSendJid(jid), {
          text: [header, body].filter(Boolean).join('\n\n'),
          footer: footer || config.clinic.name,
          title: header || config.clinic.name,
          buttonText,
          sections: [
            {
              title: 'Opciones disponibles',
              rows: options.map((opt, idx) => ({
                title: opt.title,
                rowId: opt.id || String(idx + 1),
                description: opt.description || '',
              })),
            },
          ],
        });
        return;
      }
    } catch {
      if (mode === 'interactive') {
        // Incluso en interactive hacemos fallback para no dejar al paciente sin respuesta
      }
    }
  }

  const text = formatNumberedMenu({ header, body, options, footer });
  await sendText(jid, text);
}

/**
 * Extrae el texto o ID seleccionado desde cualquier tipo de mensaje entrante de Baileys.
 */
export function extractIncomingText(msg) {
  const m = msg?.message;
  if (!m) return '';

  if (m.conversation) return m.conversation.trim();
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text.trim();
  if (m.listResponseMessage?.singleSelectReply?.selectedRowId) {
    return m.listResponseMessage.singleSelectReply.selectedRowId.trim();
  }
  if (m.listResponseMessage?.title) return m.listResponseMessage.title.trim();
  if (m.buttonsResponseMessage?.selectedButtonId) {
    return m.buttonsResponseMessage.selectedButtonId.trim();
  }
  if (m.buttonsResponseMessage?.selectedDisplayText) {
    return m.buttonsResponseMessage.selectedDisplayText.trim();
  }
  if (m.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson) {
    try {
      const parsed = JSON.parse(m.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson);
      if (parsed?.id) return String(parsed.id).trim();
    } catch {
      // ignorar
    }
  }
  return '';
}

/**
 * Devuelve info de la nota de voz / audio si el mensaje es un audio, o null.
 */
export function getAudioInfo(msg) {
  const m = msg?.message;
  const audio = m?.audioMessage
    || m?.ephemeralMessage?.message?.audioMessage
    || m?.viewOnceMessageV2?.message?.audioMessage;
  if (!audio) return null;
  return {
    seconds: Number(audio.seconds || 0),
    mimetype: audio.mimetype || 'audio/ogg; codecs=opus',
    isVoiceNote: Boolean(audio.ptt),
  };
}

/**
 * Resuelve la opción seleccionada a partir de un número ("1"), un ID o una coincidencia parcial.
 */
export function resolveMenuSelection(input, options) {
  const cleaned = String(input || '').trim().toLowerCase();
  if (!cleaned) return null;

  // Coincidencia exacta por ID
  const byId = options.find((o) => o.id && String(o.id).toLowerCase() === cleaned);
  if (byId) return byId;

  // Coincidencia por número (1..N)
  const numMatch = cleaned.match(/^(\d{1,2})\.?$/);
  if (numMatch) {
    const idx = Number.parseInt(numMatch[1], 10) - 1;
    if (idx >= 0 && idx < options.length) {
      return options[idx];
    }
  }

  // Coincidencia por texto incluido
  const byTitle = options.find((o) => o.title.toLowerCase().includes(cleaned) && cleaned.length >= 3);
  if (byTitle) return byTitle;

  return null;
}
