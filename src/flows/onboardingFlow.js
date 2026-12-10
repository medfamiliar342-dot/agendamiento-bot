import { config } from '../config/env.js';
import { sendText } from '../whatsapp/client.js';
import { getSession, setSession, clearSession } from './sessionStore.js';
import {
  getPatientProfile,
  savePatientProfile,
  isProfileComplete,
  firstName,
} from './patientStore.js';
import { normalizePhone } from '../utils/phoneHelper.js';
import { sendWelcomeImage } from './welcome.js';
import { classifyPatientIntent } from '../ai/deepseekClient.js';
import { startAdvisorHandoff } from './bookingFlow.js';

// Mensajes que claramente no son un nombre ni un teléfono sino una petición o pregunta
const LOOKS_LIKE_REQUEST = /[?¿]|(?<!\p{L})(quiero|quisiera|necesito|hablar|asesor|asesora|persona|alguien|humano|recepci[oó]n|llamen|llamar|cita|agendar|precio|cu[aá]nto|d[oó]nde|horario|ayuda|informaci[oó]n|direcci[oó]n|eps)(?!\p{L})/iu;

/**
 * Si durante el registro el paciente pide algo en vez de dar sus datos, lo atendemos:
 * hablar con un asesor, o una respuesta breve a su pregunta. Devuelve true si lo atendió.
 */
async function handleRequestDuringOnboarding(jid, text, session) {
  if (!LOOKS_LIKE_REQUEST.test(text)) return false;
  const ai = await classifyPatientIntent(text, { step: session.step });
  if (!ai) return false;

  if (ai.intent === 'ADVISOR') {
    await startAdvisorHandoff(jid);
    return true;
  }

  const ask = session.step === 'ONBOARD_NAME'
    ? '📝 ¿Me regalas tu *nombre completo*?'
    : '📱 ¿Me regalas tu *número de celular*?';
  const lead = ['QUESTION', 'OTHER'].includes(ai.intent) && ai.reply
    ? ai.reply
    : '¡Claro que sí! Te ayudo con eso en un momento.';
  await sendText(jid, `${lead}\n\nPara continuar, necesito unos datos. ${ask}`);
  return true;
}

/**
 * Registro inicial del paciente: antes de mostrar el menú de citas pedimos
 * nombre completo y número de celular, y los guardamos para próximas conversaciones.
 */

// Palabras que suelen escribirse como primer mensaje y no son un nombre
const NOT_A_NAME = /^(hola|holi|buen[oa]s?( d[ií]as| tardes| noches)?|menu|menú|inicio|cita|citas|agendar|s[ií]|no|ok|gracias|info|informaci[oó]n|ayuda|asesor)$/i;
const VALID_NAME = /^[\p{L}][\p{L}\s.'-]{2,59}$/u;

// "Mi nombre es José Angarita" / "Me llamo José" / "Soy José" -> "José Angarita" / "José"
const NAME_PREFIX = /^(hola[,.!\s]*)?(buen[oa]s?\s+(d[ií]as|tardes|noches)[,.!\s]*)?(mi\s+nombre\s+(completo\s+)?es|me\s+llamo|yo\s+soy|soy|nombre\s*:?)\s+/i;

function stripNamePrefix(text) {
  return String(text || '').trim().replace(NAME_PREFIX, '').replace(/[.!,]+$/, '').trim();
}

function toTitleCase(name) {
  return name
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .replace(/(^|\s|-)(\p{L})/gu, (_m, sep, ch) => sep + ch.toUpperCase());
}

function isValidName(text) {
  const t = String(text || '').trim();
  return VALID_NAME.test(t) && !NOT_A_NAME.test(t) && t.replace(/[^\p{L}]/gu, '').length >= 3;
}

function formatPhone(digits) {
  return `+${digits}`;
}

export function needsOnboarding(jid) {
  return !isProfileComplete(getPatientProfile(jid));
}

export function isOnboardingStep(session) {
  return String(session?.step || '').startsWith('ONBOARD_');
}

async function askName(jid, { suggestedName, suggestedPhone }) {
  setSession(jid, { step: 'ONBOARD_NAME', suggestedName, suggestedPhone });

  // Primero la imagen del consultorio con el saludo; si no hay imagen, el saludo va en el texto
  const welcomed = await sendWelcomeImage(jid);
  const lines = welcomed
    ? ['📝 Para agendar tu cita, ¿me regalas tu *nombre completo*?']
    : [
      `👋 ¡Hola! Te damos la bienvenida a *${config.clinic.name}* ${config.clinic.emoji}`,
      '',
      '📝 Para agendar tu cita, ¿me regalas tu *nombre completo*?',
    ];
  if (suggestedName) {
    lines.push('', `*(O responde *1* para usar "${suggestedName}")*`);
  }
  await sendText(jid, lines.join('\n'));
}

async function askPhone(jid, { name, suggestedPhone }) {
  setSession(jid, { step: 'ONBOARD_PHONE', name, suggestedPhone });

  const lines = [
    `Mucho gusto, *${firstName(name)}* 😊`,
    '',
    '📱 Ahora escribe tu *número de celular* de contacto (ej. *3001234567*).',
  ];
  if (suggestedPhone) {
    lines.push('', `*(O responde *1* para usar este mismo WhatsApp: ${formatPhone(suggestedPhone)})*`);
  }
  await sendText(jid, lines.join('\n'));
}

/**
 * Inicia (o retoma) el registro. `phoneNumber` es el número real del WhatsApp si se conoce.
 */
export async function startOnboarding(jid, { pushName, phoneNumber }) {
  const profile = getPatientProfile(jid);
  const suggestedName = pushName && isValidName(pushName) ? toTitleCase(pushName) : null;
  const suggestedPhone = phoneNumber || null;

  if (profile?.name) {
    await askPhone(jid, { name: profile.name, suggestedPhone });
    return;
  }
  await askName(jid, { suggestedName, suggestedPhone });
}

/**
 * Procesa las respuestas del registro. Devuelve:
 *  - { handled: false } si no hay registro en curso
 *  - { handled: true, completed: false } si sigue pidiendo datos
 *  - { handled: true, completed: true, profile } cuando el registro terminó
 */
export async function handleOnboardingStep({ jid, text }) {
  const session = getSession(jid);
  if (!isOnboardingStep(session)) return { handled: false };

  const trimmed = String(text || '').trim();

  if (await handleRequestDuringOnboarding(jid, trimmed, session)) {
    return { handled: true, completed: false };
  }

  if (session.step === 'ONBOARD_NAME') {
    let candidate = stripNamePrefix(trimmed);
    if (trimmed === '1' && session.suggestedName) {
      candidate = session.suggestedName;
    }

    if (!isValidName(candidate)) {
      await sendText(jid, '✍️ Por favor escribe tu *nombre y apellido* (ej. *Carlos Pérez*).');
      return { handled: true, completed: false };
    }

    const name = toTitleCase(candidate);
    await savePatientProfile(jid, { name });
    await askPhone(jid, { name, suggestedPhone: session.suggestedPhone });
    return { handled: true, completed: false };
  }

  if (session.step === 'ONBOARD_PHONE') {
    let phone = null;
    if (trimmed === '1' && session.suggestedPhone) {
      phone = session.suggestedPhone;
    } else {
      phone = normalizePhone(trimmed);
    }

    // Exigimos indicativo de país (normalizePhone lo agrega solo a celulares colombianos de 10 dígitos)
    if (!phone || phone.length < 11) {
      await sendText(
        jid,
        '📱 Ese número no parece válido. Escribe tu celular de 10 dígitos (ej. *3001234567*) o con indicativo de país (ej. *+573001234567*).'
      );
      return { handled: true, completed: false };
    }

    const profile = await savePatientProfile(jid, { name: session.name, phone });
    clearSession(jid);
    return { handled: true, completed: true, profile };
  }

  return { handled: false };
}
