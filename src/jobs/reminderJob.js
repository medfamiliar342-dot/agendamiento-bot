import { getConnectionState, resolveSendJid } from '../whatsapp/client.js';
import { isChatPaused } from '../flows/takeoverStore.js';
import {
  getUpcomingAppointmentsForReminder,
  updateEventPrivateProperties,
} from '../calendar/appointments.js';
import { sendAppointmentReminder } from '../flows/reminderFlow.js';
import { getSession } from '../flows/sessionStore.js';
import { nowBogota, fromISO } from '../utils/dateHelper.js';
import { computeReminderAt, isQuietTime } from '../utils/reminderTiming.js';

// Si el bot estuvo caído y el recordatorio se atrasó, no enviarlo si faltan menos de 15 min para la cita
const MIN_MINUTES_LEFT_TO_SEND = 15;

// Pasos en los que el paciente está escribiendo datos o confirmando algo: no interrumpir
const BLOCKING_STEPS = new Set([
  'ONBOARD_NAME',
  'ONBOARD_PHONE',
  'ASK_NAME',
  'ASK_COMMS_AUTH',
  'CONFIRM_BOOKING',
  'CONFIRM_CANCEL',
  'ADVISOR_ASK_MESSAGE',
]);

function isBlockingStep(step) {
  return BLOCKING_STEPS.has(step) || String(step || '').startsWith('ADMIN_');
}

let isReminderRunning = false;
// Evita reenviar en este proceso si el envío funcionó pero falló marcar SENT en Calendar
const sentThisProcess = new Set();

/**
 * Se ejecuta cada pocos minutos (REMINDER_CRON_SCHEDULE). Para cada cita próxima calcula
 * la hora de su recordatorio (24 h antes o la mitad del tiempo desde que se agendó) y lo
 * envía cuando ya llegó esa hora.
 */
export async function runReminderJob({ logger }) {
  if (isReminderRunning) return;
  if (getConnectionState().status !== 'connected') {
    return;
  }

  isReminderRunning = true;
  try {
    const now = nowBogota();
    const events = await getUpcomingAppointmentsForReminder();

    for (const ev of events) {
      const priv = ev.extendedProperties?.private || {};
      const startISO = ev.start.dateTime;
      const dedupeKey = `${ev.id}|${startISO}`;
      if (sentThisProcess.has(dedupeKey)) continue;

      const reminderAt = computeReminderAt(startISO, priv.bookedAt || ev.created);

      if (!reminderAt) {
        // Cita pedida con muy poca anticipación: no vale la pena recordar
        await updateEventPrivateProperties(ev.id, { reminderStatus: 'SKIPPED' }).catch(() => {});
        logger.info({ eventId: ev.id }, 'Cita agendada con poca anticipación; sin recordatorio');
        continue;
      }

      if (reminderAt > now) continue; // Aún no es hora
      if (isQuietTime(now)) continue; // Se reintenta al terminar las horas de silencio

      const minutesLeft = fromISO(startISO).diff(now, 'minutes').minutes;
      if (minutesLeft < MIN_MINUTES_LEFT_TO_SEND) {
        await updateEventPrivateProperties(ev.id, { reminderStatus: 'SKIPPED' }).catch(() => {});
        continue;
      }

      const jid = priv.whatsappJid || `${priv.whatsappNumber}@s.whatsapp.net`;

      // Chat atendido por una persona (#pausa): esperar a que se reactive el bot
      if (isChatPaused(jid, resolveSendJid(jid))) continue;

      // Solo se aplaza si el paciente está a mitad de algo que se perdería (registro, confirmación,
      // mensaje al asesor...). Si solo está viendo un menú, el recordatorio se envía de una vez.
      const current = getSession(jid);
      if (current && isBlockingStep(current.step)) {
        logger.info({ eventId: ev.id, jid, step: current.step }, 'Paciente ocupado en otro flujo; recordatorio aplazado');
        continue;
      }

      try {
        await sendAppointmentReminder(jid, ev);
        sentThisProcess.add(dedupeKey);
        await updateEventPrivateProperties(ev.id, {
          reminderStatus: 'SENT',
          reminderSentAt: nowBogota().toISO(),
        });
        logger.info({ eventId: ev.id, jid }, 'Recordatorio enviado y marcado como SENT');
      } catch (err) {
        logger.error({ eventId: ev.id, err: err?.message }, 'Error enviando recordatorio (se reintentará)');
      }
    }
  } catch (err) {
    logger.error({ err: err?.message }, 'Error en job de recordatorios');
  } finally {
    isReminderRunning = false;
  }
}
