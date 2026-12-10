import { config } from '../config/env.js';
import { sendText } from '../whatsapp/client.js';
import { sendMenu, resolveMenuSelection } from '../whatsapp/menuAdapter.js';
import { getSession, setSession, clearSession } from './sessionStore.js';
import { sendMainBookingMenu } from './bookingFlow.js';
import { confirmAppointment, cancelAppointment } from '../calendar/appointments.js';
import { formatFullDateTime, fromISO, nowBogota } from '../utils/dateHelper.js';
import { relativeDayLabel } from '../utils/reminderTiming.js';
import { firstName } from './patientStore.js';

export const REMINDER_OPTIONS = [
  { id: 'rem_confirm', title: 'Confirmar asistencia' },
  { id: 'rem_reschedule', title: 'Reprogramar cita' },
  { id: 'rem_cancel', title: 'Cancelar cita' },
];

export async function sendAppointmentReminder(jid, event) {
  const priv = event.extendedProperties?.private || {};
  const patientName = priv.patientName || 'Paciente';
  const startISO = event.start.dateTime;

  // La respuesta al recordatorio sigue siendo válida hasta la hora de la cita
  // (no solo los SESSION_TIMEOUT_MINUTES normales)
  const dayLabel = relativeDayLabel(startISO);
  const untilAppointmentMs = fromISO(startISO).toMillis() - nowBogota().toMillis();
  setSession(
    jid,
    {
      step: 'REMINDER_RESPONSE',
      eventId: event.id,
      eventStartISO: startISO,
      patientName,
      options: REMINDER_OPTIONS,
    },
    { ttlMs: Math.max(untilAppointmentMs, 60 * 60 * 1000) }
  );

  await sendMenu(jid, {
    header: `${config.clinic.emoji} *Recordatorio de tu cita — ${config.clinic.name}*`,
    body: `Hola *${firstName(patientName) || patientName}*, te recordamos tu cita programada${dayLabel ? ` para *${dayLabel}*` : ''}:\n📅 *${formatFullDateTime(startISO)}*${config.clinic.address ? `\n📍 ${config.clinic.address}` : ''}\n\nPor favor indícanos qué deseas hacer:`,
    buttonText: 'Responder recordatorio',
    options: REMINDER_OPTIONS,
    footer: 'Responde 1 (Confirmar), 2 (Reprogramar) o 3 (Cancelar).',
  });
}

export async function handleReminderStep({ jid, text }) {
  const session = getSession(jid);
  if (!session || session.step !== 'REMINDER_RESPONSE') return false;

  const trimmed = String(text || '').trim();
  const lower = trimmed.toLowerCase();

  // Permitir salir del recordatorio hacia el menú normal
  if (['menu', 'menú', 'inicio', 'volver'].includes(lower)) {
    clearSession(jid);
    return false;
  }

  const selected = resolveMenuSelection(trimmed, session.options);

  const isConfirm = selected?.id === 'rem_confirm' || /confirm|asist|s[ií]\s*voy|all[aá]\s*estar/i.test(lower);
  const isReschedule = selected?.id === 'rem_reschedule' || /reprogram|cambiar|mover|otro\s*d[ií]a/i.test(lower);
  const isCancel = selected?.id === 'rem_cancel' || /cancel|no\s*puedo|desagend/i.test(lower);

  if (isConfirm) {
    await confirmAppointment(session.eventId);
    clearSession(jid);
    await sendText(
      jid,
      `✅ *¡Asistencia confirmada!* Muchas gracias, *${session.patientName}*.\n\nTe esperamos el *${formatFullDateTime(session.eventStartISO)}* en *${config.clinic.name}*.`
    );
    return true;
  }

  if (isReschedule) {
    await sendMainBookingMenu(jid, {
      rescheduleEventId: session.eventId,
      patientName: session.patientName,
    });
    return true;
  }

  if (isCancel) {
    await cancelAppointment(session.eventId);
    clearSession(jid);
    await sendText(
      jid,
      `❌ Tu cita del *${formatFullDateTime(session.eventStartISO)}* ha sido cancelada en nuestro calendario.\n\nCuando quieras volver a agendar, escríbenos por este medio.`
    );
    return true;
  }

  await sendText(
    jid,
    'Por favor responde con una de las opciones:\n1️⃣ Confirmar asistencia\n2️⃣ Reprogramar cita\n3️⃣ Cancelar cita'
  );
  return true;
}
