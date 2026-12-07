import { DateTime } from 'luxon';
import { config } from '../config/env.js';
import { getCalendarClient } from './googleAuth.js';
import { isSlotAvailable, getBusyEvents } from './availability.js';
import { withSlotLock } from '../utils/slotLock.js';
import { TZ, nowBogota, fromISO } from '../utils/dateHelper.js';
import { extractPhoneFromEventText, normalizePhone } from '../utils/phoneHelper.js';

let botChangeListener = null;

export function registerBotChangeListener(listener) {
  botChangeListener = listener;
}

function notifyBotChange(event) {
  if (typeof botChangeListener === 'function' && event?.id) {
    try {
      botChangeListener(event);
    } catch {
      // No interrumpir flujo principal
    }
  }
}

export async function findActiveAppointmentsByPhone(rawPhone, jid = null) {
  const phone = normalizePhone(rawPhone);
  if (!phone && !jid) return [];

  const calendar = getCalendarClient();
  const res = await calendar.events.list({
    calendarId: config.google.calendarId,
    timeMin: nowBogota().minus({ minutes: 15 }).toISO(),
    timeZone: TZ,
    singleEvents: true,
    orderBy: 'startTime',
    maxResults: 250,
  });

  const items = res.data.items || [];
  return items.filter((ev) => {
    if (ev.status === 'cancelled' || ev.transparency === 'transparent') return false;
    const priv = ev.extendedProperties?.private || {};
    if (priv.type === 'admin_block') return false;
    if (priv.appointmentStatus === 'CANCELLED') return false;

    if (jid && priv.whatsappJid && priv.whatsappJid === jid) {
      return true;
    }
    if (phone && priv.whatsappNumber && normalizePhone(priv.whatsappNumber) === phone) {
      return true;
    }
    if (phone && priv.contactPhone && normalizePhone(priv.contactPhone) === phone) {
      return true;
    }

    if (phone) {
      const extracted = extractPhoneFromEventText(ev.description, ev.summary);
      return extracted === phone;
    }
    return false;
  });
}

export async function getEventById(eventId) {
  const calendar = getCalendarClient();
  const res = await calendar.events.get({
    calendarId: config.google.calendarId,
    eventId,
  });
  return res.data;
}

export async function createAppointment({
  patientName,
  whatsappNumber,
  contactPhone = null,
  whatsappJid,
  startISO,
  endISO,
  commsAuthorized = true,
}) {
  const normalizedPhone = normalizePhone(whatsappNumber);
  const normalizedContact = normalizePhone(contactPhone) || normalizedPhone || '';
  const slotKey = fromISO(startISO).toFormat('yyyy-MM-dd_HH:mm');

  return withSlotLock(slotKey, async () => {
    const calendar = getCalendarClient();

    // 1. Verificar si ya existe un evento del mismo paciente en esa misma franja (ej. creado desde Google Booking Page)
    const existingForPatient = await findActiveAppointmentsByPhone(normalizedPhone || normalizedContact, whatsappJid);
    const sameSlotEvent = existingForPatient.find((ev) => {
      if (!ev.start?.dateTime) return false;
      return fromISO(ev.start.dateTime).toMillis() === fromISO(startISO).toMillis();
    });

    if (sameSlotEvent) {
      const existingPriv = sameSlotEvent.extendedProperties?.private || {};
      const patched = await calendar.events.patch({
        calendarId: config.google.calendarId,
        eventId: sameSlotEvent.id,
        requestBody: {
          extendedProperties: {
            private: {
              ...existingPriv,
              patientName: existingPriv.patientName || patientName,
              whatsappNumber: normalizedPhone || existingPriv.whatsappNumber || '',
              contactPhone: normalizedContact || existingPriv.contactPhone || '',
              whatsappJid,
              appointmentStatus: existingPriv.appointmentStatus || 'PENDING',
              reminderStatus: existingPriv.reminderStatus || 'PENDING',
              bookedAt: existingPriv.bookedAt || sameSlotEvent.created || nowBogota().toISO(),
              commsAuthorized: String(Boolean(commsAuthorized)),
              lastUpdatedAt: nowBogota().toISO(),
            },
          },
        },
      });
      notifyBotChange(patched.data);
      return { created: false, deduplicated: true, event: patched.data };
    }

    // 2. Confirmar disponibilidad real en Google Calendar antes de crear
    const stillFree = await isSlotAvailable(startISO, endISO);
    if (!stillFree) {
      return { created: false, conflict: true, event: null };
    }

    // 3. Crear evento con metadatos privados
    const contactLine = [
      normalizedContact ? `Celular: +${normalizedContact}` : null,
      normalizedPhone ? `WhatsApp: +${normalizedPhone}` : `WhatsApp JID: ${whatsappJid}`,
    ]
      .filter(Boolean)
      .join('\n');

    const res = await calendar.events.insert({
      calendarId: config.google.calendarId,
      requestBody: {
        summary: `Consulta - ${patientName}`,
        description: `Cita agendada vía WhatsApp.\nPaciente: ${patientName}\n${contactLine}`,
        start: {
          dateTime: fromISO(startISO).toISO(),
          timeZone: TZ,
        },
        end: {
          dateTime: fromISO(endISO).toISO(),
          timeZone: TZ,
        },
        transparency: 'opaque',
        extendedProperties: {
          private: {
            patientName,
            whatsappNumber: normalizedPhone || '',
            contactPhone: normalizedContact,
            whatsappJid,
            appointmentStatus: 'PENDING',
            reminderStatus: 'PENDING',
            reminderSentAt: '',
            bookedAt: nowBogota().toISO(),
            commsAuthorized: String(Boolean(commsAuthorized)),
            source: 'whatsapp_bot',
            createdByBot: 'true',
            lastUpdatedAt: nowBogota().toISO(),
          },
        },
      },
    });

    notifyBotChange(res.data);
    return { created: true, conflict: false, event: res.data };
  });
}

export async function confirmAppointment(eventId) {
  const calendar = getCalendarClient();
  const current = await getEventById(eventId);
  const priv = current.extendedProperties?.private || {};
  const cleanSummary = (current.summary || 'Consulta').replace(/^\[(CONFIRMADA|REPROGRAMADA|CANCELADA)\]\s*/i, '');

  const res = await calendar.events.patch({
    calendarId: config.google.calendarId,
    eventId,
    requestBody: {
      summary: `[CONFIRMADA] ${cleanSummary}`,
      colorId: '10',
      extendedProperties: {
        private: {
          ...priv,
          appointmentStatus: 'CONFIRMED',
          lastUpdatedAt: nowBogota().toISO(),
        },
      },
    },
  });

  notifyBotChange(res.data);
  return res.data;
}

export async function rescheduleAppointment(eventId, newStartISO, newEndISO) {
  const slotKey = fromISO(newStartISO).toFormat('yyyy-MM-dd_HH:mm');

  return withSlotLock(slotKey, async () => {
    const stillFree = await isSlotAvailable(newStartISO, newEndISO, eventId);
    if (!stillFree) {
      return { rescheduled: false, conflict: true, event: null };
    }

    const calendar = getCalendarClient();
    const current = await getEventById(eventId);
    const priv = current.extendedProperties?.private || {};
    const cleanSummary = (current.summary || 'Consulta').replace(/^\[(CONFIRMADA|REPROGRAMADA|CANCELADA)\]\s*/i, '');

    const res = await calendar.events.patch({
      calendarId: config.google.calendarId,
      eventId,
      requestBody: {
        summary: `[REPROGRAMADA] ${cleanSummary}`,
        start: {
          dateTime: fromISO(newStartISO).toISO(),
          timeZone: TZ,
        },
        end: {
          dateTime: fromISO(newEndISO).toISO(),
          timeZone: TZ,
        },
        transparency: 'opaque',
        colorId: '5',
        extendedProperties: {
          private: {
            ...priv,
            appointmentStatus: 'RESCHEDULED',
            reminderStatus: 'PENDING',
            reminderSentAt: '',
            // El recordatorio se recalcula desde el momento de la reprogramación
            bookedAt: nowBogota().toISO(),
            lastUpdatedAt: nowBogota().toISO(),
          },
        },
      },
    });

    notifyBotChange(res.data);
    return { rescheduled: true, conflict: false, event: res.data };
  });
}

export async function cancelAppointment(eventId) {
  const calendar = getCalendarClient();
  const current = await getEventById(eventId);
  const priv = current.extendedProperties?.private || {};
  const cleanSummary = (current.summary || 'Consulta').replace(/^\[(CONFIRMADA|REPROGRAMADA|CANCELADA)\]\s*/i, '');

  // Marcamos transparency='transparent' para liberar inmediatamente el espacio en Google Calendar y Booking Page
  // conservando trazabilidad en extendedProperties.private
  const res = await calendar.events.patch({
    calendarId: config.google.calendarId,
    eventId,
    requestBody: {
      summary: `[CANCELADA] ${cleanSummary}`,
      transparency: 'transparent',
      colorId: '8',
      extendedProperties: {
        private: {
          ...priv,
          appointmentStatus: 'CANCELLED',
          lastUpdatedAt: nowBogota().toISO(),
        },
      },
    },
  });

  notifyBotChange(res.data);
  return res.data;
}

export async function updateEventPrivateProperties(eventId, partialPrivateProps) {
  const calendar = getCalendarClient();
  const current = await getEventById(eventId);
  const priv = current.extendedProperties?.private || {};

  const res = await calendar.events.patch({
    calendarId: config.google.calendarId,
    eventId,
    requestBody: {
      extendedProperties: {
        private: {
          ...priv,
          ...partialPrivateProps,
          lastUpdatedAt: nowBogota().toISO(),
        },
      },
    },
  });

  notifyBotChange(res.data);
  return res.data;
}

/**
 * Citas próximas (dentro de la ventana máxima del recordatorio) que aún no tienen recordatorio
 * enviado ni descartado. El job decide cuáles ya están "vencidas" según computeReminderAt.
 */
export async function getUpcomingAppointmentsForReminder() {
  const calendar = getCalendarClient();
  const now = nowBogota();
  const timeMin = now.toISO();
  const timeMax = now.plus({ minutes: config.reminders.maxMinutesBefore + 60 }).toISO();

  const res = await calendar.events.list({
    calendarId: config.google.calendarId,
    timeMin,
    timeMax,
    timeZone: TZ,
    singleEvents: true,
    orderBy: 'startTime',
    maxResults: 250,
  });

  const items = res.data.items || [];
  return items.filter((ev) => {
    if (ev.status === 'cancelled' || ev.transparency === 'transparent') return false;
    if (!ev.start?.dateTime) return false;

    const priv = ev.extendedProperties?.private || {};
    if (priv.type === 'admin_block') return false;
    if (priv.appointmentStatus === 'CANCELLED') return false;
    if (priv.reminderStatus === 'SENT' || priv.reminderStatus === 'SKIPPED') return false;
    if (priv.commsAuthorized === 'false') return false;
    return Boolean(priv.whatsappJid || priv.whatsappNumber);
  });
}

export async function createAdminBlock({ dateISO, startTime, endTime, allDay = false, reason = 'Bloqueo de horario' }) {
  const calendar = getCalendarClient();
  const baseDay = DateTime.fromISO(dateISO, { zone: TZ }).startOf('day');
  if (!baseDay.isValid) {
    throw new Error(`Fecha inválida: ${dateISO}`);
  }

  let startDt;
  let endDt;
  let startField;
  let endField;

  if (allDay) {
    startDt = baseDay.startOf('day');
    endDt = baseDay.plus({ days: 1 }).startOf('day');
    startField = { date: baseDay.toISODate() };
    endField = { date: baseDay.plus({ days: 1 }).toISODate() };
  } else {
    const [sh, sm] = String(startTime || '08:00').split(':').map(Number);
    const [eh, em] = String(endTime || '12:00').split(':').map(Number);
    startDt = baseDay.set({ hour: sh || 0, minute: sm || 0, second: 0, millisecond: 0 });
    endDt = baseDay.set({ hour: eh || 0, minute: em || 0, second: 0, millisecond: 0 });
    if (endDt <= startDt) {
      throw new Error('La hora de fin del bloqueo debe ser posterior a la hora de inicio.');
    }
    startField = { dateTime: startDt.toISO(), timeZone: TZ };
    endField = { dateTime: endDt.toISO(), timeZone: TZ };
  }

  // Detectar si ya hay citas de pacientes en la franja a bloquear para avisar al gerente
  const overlapping = await getBusyEvents(startDt, endDt);
  const affectedAppointments = overlapping.filter((ev) => {
    const priv = ev.extendedProperties?.private || {};
    return priv.type !== 'admin_block' && !(ev.summary || '').startsWith('[BLOQUEO]');
  });

  const res = await calendar.events.insert({
    calendarId: config.google.calendarId,
    requestBody: {
      summary: `[BLOQUEO] ${reason}`,
      description: `Horario bloqueado por el administrador vía WhatsApp (${reason}).`,
      start: startField,
      end: endField,
      transparency: 'opaque',
      colorId: '11',
      extendedProperties: {
        private: {
          type: 'admin_block',
          reason,
          createdByBot: 'true',
          appointmentStatus: 'BLOCKED',
          lastUpdatedAt: nowBogota().toISO(),
        },
      },
    },
  });

  notifyBotChange(res.data);
  return { event: res.data, affectedAppointments };
}

export async function listUpcomingAdminBlocks() {
  const calendar = getCalendarClient();
  const res = await calendar.events.list({
    calendarId: config.google.calendarId,
    timeMin: nowBogota().startOf('day').toISO(),
    timeMax: nowBogota().plus({ days: 60 }).endOf('day').toISO(),
    timeZone: TZ,
    singleEvents: true,
    orderBy: 'startTime',
    maxResults: 100,
  });

  const items = res.data.items || [];
  return items.filter((ev) => {
    if (ev.status === 'cancelled' || ev.transparency === 'transparent') return false;
    const priv = ev.extendedProperties?.private || {};
    return priv.type === 'admin_block' || (ev.summary || '').startsWith('[BLOQUEO]');
  });
}

export async function deleteAdminBlocks({ dateISO = null, period = 'all' } = {}) {
  const calendar = getCalendarClient();
  const blocks = await listUpcomingAdminBlocks();

  const matches = blocks.filter((ev) => {
    const evDate = ev.start?.date || (ev.start?.dateTime ? fromISO(ev.start.dateTime).toISODate() : null);
    if (dateISO && evDate !== dateISO) return false;

    if (period === 'morning' && ev.start?.dateTime) {
      return fromISO(ev.start.dateTime).hour < 13;
    }
    if (period === 'afternoon' && ev.start?.dateTime) {
      return fromISO(ev.start.dateTime).hour >= 12;
    }
    return true;
  });

  const deleted = [];
  for (const ev of matches) {
    await calendar.events.delete({
      calendarId: config.google.calendarId,
      eventId: ev.id,
    });
    deleted.push(ev);
  }
  return deleted;
}
