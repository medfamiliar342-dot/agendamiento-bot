import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config/env.js';
import { getCalendarClient } from './googleAuth.js';
import { updateEventPrivateProperties, registerBotChangeListener } from './appointments.js';
import { nowBogota, fromISO, formatFullDateTime } from '../utils/dateHelper.js';
import { extractPhoneFromEventText, extractPatientNameFromEvent } from '../utils/phoneHelper.js';
import { computeReminderAt } from '../utils/reminderTiming.js';

let isSyncRunning = false;

async function readSyncState() {
  try {
    const raw = await fs.readFile(config.whatsapp.syncStateFile, 'utf8');
    return JSON.parse(raw);
  } catch {
    return { syncToken: null, lastSyncAt: null, knownEvents: {} };
  }
}

async function writeSyncState(state) {
  await fs.mkdir(path.dirname(config.whatsapp.syncStateFile), { recursive: true });
  // Limpiar eventos pasados viejos del cache ligero
  const cutoff = nowBogota().minus({ days: 2 }).toMillis();
  for (const [id, info] of Object.entries(state.knownEvents || {})) {
    if (info.start && fromISO(info.start).toMillis() < cutoff) {
      delete state.knownEvents[id];
    }
  }
  await fs.writeFile(config.whatsapp.syncStateFile, JSON.stringify(state, null, 2), 'utf8');
}

export function initSyncBotTracker() {
  registerBotChangeListener(async (event) => {
    try {
      const state = await readSyncState();
      state.knownEvents = state.knownEvents || {};
      const priv = event.extendedProperties?.private || {};
      state.knownEvents[event.id] = {
        start: event.start?.dateTime || event.start?.date || null,
        end: event.end?.dateTime || event.end?.date || null,
        status: event.status || 'confirmed',
        appointmentStatus: priv.appointmentStatus || 'PENDING',
        whatsappJid: priv.whatsappJid || null,
        patientName: priv.patientName || null,
        updated: event.updated || nowBogota().toISO(),
      };
      await writeSyncState(state);
    } catch {
      // Ignorar fallo menor en tracking
    }
  });
}

async function performFullBaselineSync(calendar) {
  let pageToken = undefined;
  let nextSyncToken = null;
  const knownEvents = {};

  do {
    const res = await calendar.events.list({
      calendarId: config.google.calendarId,
      pageToken,
      showDeleted: false,
      singleEvents: false,
      maxResults: 250,
    });

    for (const ev of res.data.items || []) {
      const priv = ev.extendedProperties?.private || {};
      knownEvents[ev.id] = {
        start: ev.start?.dateTime || ev.start?.date || null,
        end: ev.end?.dateTime || ev.end?.date || null,
        status: ev.status || 'confirmed',
        appointmentStatus: priv.appointmentStatus || 'PENDING',
        whatsappJid: priv.whatsappJid || null,
        patientName: priv.patientName || null,
        updated: ev.updated || null,
      };
    }

    pageToken = res.data.nextPageToken;
    if (res.data.nextSyncToken) {
      nextSyncToken = res.data.nextSyncToken;
    }
  } while (pageToken);

  await writeSyncState({
    syncToken: nextSyncToken,
    lastSyncAt: nowBogota().toISO(),
    knownEvents,
  });

  return { baseline: true, trackedCount: Object.keys(knownEvents).length };
}

export async function runCalendarSync({ sendText, verifyWhatsAppNumber, logger }) {
  if (isSyncRunning) return { skipped: true };
  isSyncRunning = true;

  try {
    const calendar = getCalendarClient();
    const state = await readSyncState();

    if (!state.syncToken) {
      const res = await performFullBaselineSync(calendar);
      logger?.info?.({ trackedCount: res.trackedCount }, 'Sincronización inicial de Google Calendar completada');
      return res;
    }

    let pageToken = undefined;
    let nextSyncToken = state.syncToken;
    const changedItems = [];

    try {
      do {
        const res = await calendar.events.list({
          calendarId: config.google.calendarId,
          syncToken: state.syncToken,
          pageToken,
          showDeleted: true,
        });
        changedItems.push(...(res.data.items || []));
        pageToken = res.data.nextPageToken;
        if (res.data.nextSyncToken) {
          nextSyncToken = res.data.nextSyncToken;
        }
      } while (pageToken);
    } catch (err) {
      if (err?.code === 410 || err?.response?.status === 410) {
        logger?.warn?.('syncToken expirado (410 Gone); reiniciando baseline de Google Calendar');
        return await performFullBaselineSync(calendar);
      }
      throw err;
    }

    state.knownEvents = state.knownEvents || {};

    for (const ev of changedItems) {
      const prev = state.knownEvents[ev.id];
      const priv = ev.extendedProperties?.private || {};
      const currentStart = ev.start?.dateTime || ev.start?.date || null;
      const currentEnd = ev.end?.dateTime || ev.end?.date || null;

      // 1. Cancelación externa en Google Calendar (eliminado directamente)
      if (ev.status === 'cancelled') {
        const jid = prev?.whatsappJid || priv.whatsappJid;
        const alreadyCancelledByBot = prev?.appointmentStatus === 'CANCELLED';

        if (config.cron.notifyExternalChanges && jid && !alreadyCancelledByBot && prev?.start) {
          if (fromISO(prev.start) > nowBogota()) {
            await sendText(
              jid,
              `ℹ️ Tu cita programada para el *${formatFullDateTime(prev.start)}* en *${config.clinic.name}* ha sido cancelada en nuestro calendario.\n\nSi deseas agendar una nueva consulta, escríbenos en cualquier momento.`
            );
          }
        }
        delete state.knownEvents[ev.id];
        continue;
      }

      // Ignorar bloqueos administrativos del gerente
      if (priv.type === 'admin_block' || (ev.summary || '').startsWith('[BLOQUEO]')) {
        continue;
      }

      // Ignorar eventos pasados o de día completo (bloqueos personales)
      if (!ev.start?.dateTime || fromISO(ev.start.dateTime) <= nowBogota()) {
        state.knownEvents[ev.id] = {
          start: currentStart,
          end: currentEnd,
          status: ev.status,
          appointmentStatus: priv.appointmentStatus || 'PENDING',
          whatsappJid: priv.whatsappJid || prev?.whatsappJid || null,
          patientName: priv.patientName || prev?.patientName || null,
          updated: ev.updated,
        };
        continue;
      }

      // 2. Nuevo evento creado fuera del bot (ej. Página de Reservas de Google Calendar)
      if (!prev && !priv.createdByBot && !priv.whatsappJid && priv.phoneValidationError !== 'NOT_FOUND_OR_INVALID') {
        const extractedPhone = extractPhoneFromEventText(ev.description, ev.summary);
        const patientName = extractPatientNameFromEvent(ev);

        if (extractedPhone && typeof verifyWhatsAppNumber === 'function') {
          const waCheck = await verifyWhatsAppNumber(extractedPhone);
          if (waCheck?.exists && waCheck?.jid) {
            await updateEventPrivateProperties(ev.id, {
              patientName,
              whatsappNumber: extractedPhone,
              whatsappJid: waCheck.jid,
              appointmentStatus: 'PENDING',
              reminderStatus: 'PENDING',
              reminderSentAt: '',
              bookedAt: ev.created || nowBogota().toISO(),
              commsAuthorized: 'true',
              source: 'google_booking_page',
              createdByBot: 'false',
            });

            if (config.cron.notifyExternalBookings) {
              const reminderAt = computeReminderAt(ev.start.dateTime, ev.created);
              await sendText(
                waCheck.jid,
                `✅ ¡Hola *${patientName}*! Hemos detectado tu reserva en *${config.clinic.name}*.\n\n📅 *Fecha y hora:* ${formatFullDateTime(ev.start.dateTime)}\n\n${reminderAt ? `🔔 Te enviaremos un recordatorio por este medio el *${formatFullDateTime(reminderAt.toISO())}*.` : '¡Te esperamos!'}`
              );
            }

            state.knownEvents[ev.id] = {
              start: currentStart,
              end: currentEnd,
              status: ev.status,
              appointmentStatus: 'PENDING',
              whatsappJid: waCheck.jid,
              patientName,
              updated: nowBogota().toISO(),
            };
            continue;
          }
        }

        // No se encontró teléfono válido en WhatsApp
        logger?.warn?.({ eventId: ev.id, summary: ev.summary }, 'Reserva externa sin teléfono WhatsApp válido');
        await updateEventPrivateProperties(ev.id, {
          patientName,
          source: 'google_booking_page',
          reminderStatus: 'SKIPPED',
          phoneValidationError: 'NOT_FOUND_OR_INVALID',
        });
      }

      // 3. Modificación externa de fecha/hora en Google Calendar
      if (prev && prev.start && currentStart && prev.start !== currentStart) {
        const jid = priv.whatsappJid || prev.whatsappJid;
        if (jid) {
          await updateEventPrivateProperties(ev.id, {
            appointmentStatus: 'RESCHEDULED',
            reminderStatus: 'PENDING',
            reminderSentAt: '',
            bookedAt: nowBogota().toISO(),
          });

          if (config.cron.notifyExternalChanges && priv.commsAuthorized !== 'false') {
            await sendText(
              jid,
              `📅 *Actualización de tu cita en ${config.clinic.name}*\n\nTu cita fue reprogramada para:\n🗓️ *${formatFullDateTime(currentStart)}*\n\nSi necesitas hacer algún cambio, responde a este mensaje.`
            );
          }
        }
      }

      state.knownEvents[ev.id] = {
        start: currentStart,
        end: currentEnd,
        status: ev.status,
        appointmentStatus: priv.appointmentStatus || prev?.appointmentStatus || 'PENDING',
        whatsappJid: priv.whatsappJid || prev?.whatsappJid || null,
        patientName: priv.patientName || prev?.patientName || null,
        updated: ev.updated,
      };
    }

    state.syncToken = nextSyncToken;
    state.lastSyncAt = nowBogota().toISO();
    await writeSyncState(state);

    return { processed: changedItems.length };
  } finally {
    isSyncRunning = false;
  }
}
