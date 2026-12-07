import { config } from '../config/env.js';
import { fromISO, nowBogota } from './dateHelper.js';

/**
 * Regla del recordatorio:
 *   anticipación = min(24 h, (inicio de la cita − momento de la reserva) / 2)
 *   - Cita pedida con 3 días  -> recordatorio 24 h antes.
 *   - Cita pedida con 2 horas -> recordatorio 1 h antes (a la mitad del tiempo).
 *   - Si la anticipación resulta menor a 1 h (cita pedida con menos de 2 h) -> sin recordatorio.
 * Además se evita enviar en horas de silencio (por defecto 9 p. m. – 7 a. m.).
 */

function quietHoursEnabled() {
  const { quietStartHour: qs, quietEndHour: qe } = config.reminders;
  return Number.isInteger(qs) && Number.isInteger(qe) && qs !== qe;
}

export function isQuietTime(dt) {
  if (!quietHoursEnabled()) return false;
  const { quietStartHour: qs, quietEndHour: qe } = config.reminders;
  const h = dt.hour;
  return qs > qe ? h >= qs || h < qe : h >= qs && h < qe;
}

function atHour(dt, hour) {
  return dt.set({ hour, minute: 0, second: 0, millisecond: 0 });
}

/**
 * Devuelve el DateTime en que debe enviarse el recordatorio, o null si no aplica.
 * @param {string} startISO   Inicio de la cita
 * @param {string} bookedAtISO Momento en que se agendó / reprogramó (por defecto: ahora)
 */
export function computeReminderAt(startISO, bookedAtISO = null) {
  const start = fromISO(startISO);
  const booked = bookedAtISO ? fromISO(bookedAtISO) : nowBogota();
  if (!start.isValid || !booked.isValid) return null;

  const { maxMinutesBefore, minMinutesBefore, quietStartHour, quietEndHour } = config.reminders;
  const leadMinutes = start.diff(booked, 'minutes').minutes;
  const offset = Math.min(maxMinutesBefore, leadMinutes / 2);
  if (offset < minMinutesBefore) return null;

  const at = start.minus({ minutes: offset });
  if (!isQuietTime(at)) return at;

  // Cae de madrugada: intentar al terminar las horas de silencio, si aún queda el mínimo antes de la cita
  let later = atHour(at, quietEndHour);
  if (later <= at) later = later.plus({ days: 1 });
  if (later <= start.minus({ minutes: minMinutesBefore })) return later;

  // Si no, intentar justo antes de que empiecen las horas de silencio (si fue después de la reserva)
  let quietStart = atHour(at, quietStartHour);
  if (quietStart > at) quietStart = quietStart.minus({ days: 1 });
  const earlier = quietStart.minus({ minutes: 15 });
  if (earlier > booked) return earlier;

  return null;
}

/** Texto para el paciente: "hoy", "mañana" o la fecha. */
export function relativeDayLabel(startISO) {
  const start = fromISO(startISO).startOf('day');
  const today = nowBogota().startOf('day');
  const days = Math.round(start.diff(today, 'days').days);
  if (days === 0) return 'hoy';
  if (days === 1) return 'mañana';
  return null;
}
