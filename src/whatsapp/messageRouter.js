import {
  sendText,
  sendPresence,
  downloadMessageMedia,
  rememberChatAddress,
  canonicalJid,
  deleteOwnMessage,
} from './client.js';
import { pauseChat, resumeChat, isChatPaused } from '../flows/takeoverStore.js';
import { extractIncomingText, getAudioInfo } from './menuAdapter.js';
import { transcribeAudio, normalizeVoiceText } from '../ai/groqTranscriber.js';
import { getSession, clearSession } from '../flows/sessionStore.js';
import {
  sendMainBookingMenu,
  handleBookingStep,
  startManageExistingAppointment,
  showMyAppointments,
  startAdvisorHandoff,
} from '../flows/bookingFlow.js';
import { handleReminderStep } from '../flows/reminderFlow.js';
import {
  isAdminSecretTrigger,
  isAdminPhoneAllowed,
  enterAdminMode,
  handleAdminStep,
} from '../flows/adminFlow.js';
import {
  needsOnboarding,
  startOnboarding,
  handleOnboardingStep,
} from '../flows/onboardingFlow.js';
import { getPatientProfile, firstName } from '../flows/patientStore.js';
import { sendWelcomeImage } from '../flows/welcome.js';
import { classifyPatientIntent } from '../ai/deepseekClient.js';
import { extractPhoneFromJid } from '../utils/phoneHelper.js';
import { config } from '../config/env.js';

/**
 * Descarga y transcribe una nota de voz. Si no se puede, le pide al paciente que escriba.
 * Devuelve el texto listo para el flujo normal, o null.
 */
async function transcribeIncomingAudio({ msg, jid, audio, logger }) {
  if (!config.groq.enabled) {
    await sendText(jid, '🎙️ Por ahora solo puedo leer mensajes de texto. ¿Me lo escribes, por favor?');
    return null;
  }

  if (audio.seconds > config.groq.maxAudioSeconds) {
    await sendText(
      jid,
      `🎙️ Tu audio es un poco largo. ¿Puedes enviarme uno de menos de ${Math.round(config.groq.maxAudioSeconds / 60) || 1} minuto(s) o escribirme?`
    );
    return null;
  }

  await sendPresence(jid, 'composing');
  let transcript = null;
  try {
    const buffer = await downloadMessageMedia(msg, logger);
    transcript = await transcribeAudio(buffer, { mimetype: audio.mimetype, logger });
  } catch (err) {
    logger.error({ err: err?.message, jid }, 'No se pudo descargar el audio');
  }

  if (!transcript) {
    await sendText(jid, '🎙️ No logré entender tu audio. ¿Me lo puedes escribir, por favor?');
    return null;
  }

  logger.info({ jid, seconds: audio.seconds, transcript: transcript.slice(0, 120) }, 'Audio transcrito');
  return normalizeVoiceText(transcript);
}

/**
 * Mensajes escritos DESDE el número del bot (teléfono o WhatsApp Web).
 * - "#pausa" en el chat de un paciente: el bot deja de responder en ese chat.
 * - "#bot" en ese chat: el bot vuelve a atenderlo.
 * El comando se borra del chat para que el paciente no lo vea.
 */
export function createOwnMessageHandler({ logger }) {
  return async function handleOwnMessage(msg) {
    const command = extractIncomingText(msg).trim().toLowerCase();
    const { pauseKey, resumeKey, maxHours } = config.takeover;
    if (command !== pauseKey && command !== resumeKey) return;

    // Al reconectarse, WhatsApp puede volver a entregar comandos antiguos: solo valen los recientes
    const sentAtMs = Number(msg.messageTimestamp?.toNumber?.() ?? msg.messageTimestamp ?? 0) * 1000;
    if (!sentAtMs || Date.now() - sentAtMs > 2 * 60 * 1000) {
      logger.info({ remoteJid: msg.key.remoteJid, command }, 'Comando de control antiguo ignorado (reenvío al reconectar)');
      return;
    }

    const rawJid = msg.key.remoteJid;
    const jid = canonicalJid(msg.key.remoteJidAlt || rawJid);
    const ids = [...new Set([jid, rawJid])];

    if (command === pauseKey) {
      await pauseChat(ids);
      clearSession(jid);
      logger.info({ jid, rawJid, maxHours }, '⏸️ Bot en pausa en este chat: lo atiende una persona');
    } else {
      await resumeChat(ids);
      clearSession(jid);
      logger.info({ jid, rawJid }, '▶️ Bot reactivado en este chat');
    }

    await deleteOwnMessage(rawJid, msg.key);
  };
}

export function createMessageRouter({ logger }) {
  return async function handleIncomingMessage(msg) {
    const rawJid = msg.key.remoteJid;
    // Identificador canónico del chat: el JID con número real (@s.whatsapp.net) cuando WhatsApp lo entrega.
    // Así la sesión, el perfil y el whatsappJid guardado en Calendar usan siempre la misma clave
    // (aunque el chat llegue como @lid).
    const jid = msg.key.remoteJidAlt || msg.key.senderPn || rawJid;
    const replyJid = jid;
    // Recordar a qué dirección hay que responder (la @lid real del chat)
    rememberChatAddress(jid, rawJid);

    // Una persona tomó el control de este chat desde el número del bot (#pausa): no intervenir
    if (isChatPaused(jid, rawJid)) {
      logger.info({ jid }, 'Chat en pausa (atendido por una persona); el bot no responde');
      return;
    }
    const pushName = msg.pushName || '';
    let text = extractIncomingText(msg);
    let fromAudio = false;

    // Notas de voz: transcribir con Groq y tratarlas como si fueran texto
    if (!text) {
      const audio = getAudioInfo(msg);
      if (!audio) return;
      text = await transcribeIncomingAudio({ msg, jid, audio, logger });
      if (!text) return;
      fromAudio = true;
    }

    const phoneNumber = extractPhoneFromJid(jid) || extractPhoneFromJid(rawJid);
    logger.info({ jid, rawJid, phoneNumber, fromAudio, text: text.slice(0, 80) }, 'Mensaje recibido');

    // 0. Modo Gerente (clave secreta + número autorizado)
    if (isAdminSecretTrigger(text)) {
      if (isAdminPhoneAllowed(phoneNumber)) {
        await enterAdminMode(jid);
        return;
      }
      logger.warn({ jid, phoneNumber }, 'Intento de Modo Administrador desde número no autorizado');
      // Se trata como mensaje normal para no revelar que la clave existe
    } else {
      const handledAdmin = await handleAdminStep({ jid, text });
      if (handledAdmin) return;
    }

    // 1. Si hay respuesta a un recordatorio activo, manejarla primero
    const handledReminder = await handleReminderStep({ jid, text });
    if (handledReminder) return;

    // 2. Registro inicial (nombre + celular)
    const onboarding = await handleOnboardingStep({ jid, text });
    if (onboarding.handled) {
      if (onboarding.completed) {
        await sendMainBookingMenu(jid, {
          greetingPrefix: `✅ ¡Gracias, *${firstName(onboarding.profile.name)}*! Ya quedaron registrados tus datos.`,
        });
      }
      return;
    }

    // 3. Si el usuario está dentro de un paso del flujo de agendamiento, procesarlo
    const handledBooking = await handleBookingStep({
      jid,
      replyJid,
      text,
      pushName,
      phoneNumber,
    });
    if (handledBooking) return;

    // 4. Paciente nuevo o con datos incompletos: pedir nombre y celular antes de todo
    if (needsOnboarding(jid)) {
      await startOnboarding(jid, { pushName, phoneNumber });
      return;
    }

    const profile = getPatientProfile(jid);
    const name = firstName(profile?.name);

    // 5. Sin sesión activa (o mensaje libre): usar DeepSeek rápido para clasificar intención
    const session = getSession(jid);
    const ai = await classifyPatientIntent(text, session?.step || 'IDLE');
    const intent = ai?.intent || 'BOOK';

    logger.debug({ intent, hasAi: Boolean(ai) }, 'Intención detectada');

    if (intent === 'MY_APPOINTMENT') {
      await showMyAppointments(jid, phoneNumber);
      return;
    }

    if (intent === 'ADVISOR') {
      await startAdvisorHandoff(jid);
      return;
    }

    if (intent === 'RESCHEDULE') {
      await startManageExistingAppointment(jid, phoneNumber, 'RESCHEDULE');
      return;
    }

    if (intent === 'CANCEL') {
      await startManageExistingAppointment(jid, phoneNumber, 'CANCEL');
      return;
    }

    if (intent === 'VIEW_CALENDAR' && config.google.bookingPageUrl) {
      await sendText(
        jid,
        `🗓️ ${name ? `${name}, puedes` : 'Puedes'} consultar el calendario completo y reservar directamente aquí:\n${config.google.bookingPageUrl}`
      );
      return;
    }

    if (intent === 'OTHER' && ai?.reply) {
      await sendText(jid, `${ai.reply}\n\nSi deseas agendar una cita, responde *cita* o *menú*.`);
      return;
    }

    // Por defecto (GREETING, BOOK, NEXT_SLOTS, etc.): imagen del consultorio con saludo
    // (máx. una vez al día) + menú principal
    const welcomed = await sendWelcomeImage(jid, { name: profile?.name, logger });
    await sendMainBookingMenu(jid, {
      greetingPrefix: welcomed
        ? '📋 *¿En qué te podemos ayudar hoy?*'
        : `👋 ¡Hola${name ? ` *${name}*` : ''}! Qué gusto saludarte de nuevo en *${config.clinic.name}* ${config.clinic.emoji}`,
    });
  };
}
