import { DateTime } from 'luxon';
import { config } from '../config/env.js';
import { getLiveScheduleConfig } from '../config/scheduleStore.js';
import { getCalendarClient } from './googleAuth.js';
import { TZ, nowBogota, fromISO, isWorkingDay } from '../utils/dateHelper.js';

export async function getBusyEvents(startDt, endDt) {
  const calendar = getCalendarClient();
  const res = await calendar.events.list({
    calendarId: config.google.calendarId,
    timeMin: startDt.toISO(),
    timeMax: endDt.toISO(),
    timeZone: TZ,
    singleEvents: true,
    orderBy: 'startTime',
    maxResults: 2500,
  });

  const items = res.data.items || [];
  return items.filter((ev) => {
    if (ev.status === 'cancelled') return false;
    if (ev.transparency === 'transparent') return false;
    const privStatus = ev.extendedProperties?.private?.appointmentStatus;
    if (privStatus === 'CANCELLED') return false;
    return Boolean(ev.start?.dateTime || ev.start?.date);
  });
}

function eventToInterval(ev) {
  if (ev.start?.dateTime && ev.end?.dateTime) {
    return {
      start: fromISO(ev.start.dateTime),
      end: fromISO(ev.end.dateTime),
      id: ev.id,
    };
  }
  // Evento de día completo (bloqueo / festivo)
  const start = DateTime.fromISO(ev.start.date, { zone: TZ }).startOf('day');
  const end = DateTime.fromISO(ev.end.date, { zone: TZ }).startOf('day');
  return { start, end, id: ev.id };
}

function buildDayCandidateSlots(dayDt, period = 'all') {
  const live = getLiveScheduleConfig();
  const slots = [];
  const duration = live.appointmentDurationMinutes;
  const ranges = [];

  if (period === 'all' || period === 'morning') {
    ranges.push({ ...live.morning, period: 'morning' });
  }
  if (period === 'all' || period === 'afternoon') {
    ranges.push({ ...live.afternoon, period: 'afternoon' });
  }

  for (const r of ranges) {
    let cursor = dayDt.set({ hour: r.startHour, minute: r.startMinute, second: 0, millisecond: 0 });
    const limit = dayDt.set({ hour: r.endHour, minute: r.endMinute, second: 0, millisecond: 0 });

    while (cursor.plus({ minutes: duration }) <= limit) {
      const end = cursor.plus({ minutes: duration });
      slots.push({
        start: cursor,
        end,
        startISO: cursor.toISO(),
        endISO: end.toISO(),
        dateISO: cursor.toISODate(),
        period: r.period,
      });
      cursor = end;
    }
  }

  return slots;
}

export async function getAvailableSlots({
  fromDt = nowBogota(),
  daysAhead = config.clinic.maxBookingDaysAhead,
  period = 'all',
  limit = config.clinic.maxSlotsPerList,
  excludeEventId = null,
} = {}) {
  const minStart = nowBogota().plus({ minutes: config.clinic.minBookingLeadMinutes });
  const rangeStart = fromDt.setZone(TZ).startOf('day');
  const rangeEnd = rangeStart.plus({ days: daysAhead }).endOf('day');

  const busyRaw = await getBusyEvents(rangeStart, rangeEnd);
  const busyIntervals = busyRaw
    .filter((ev) => !excludeEventId || ev.id !== excludeEventId)
    .map(eventToInterval);

  const available = [];

  for (let offset = 0; offset <= daysAhead; offset++) {
    const dayDt = rangeStart.plus({ days: offset });
    if (!isWorkingDay(dayDt)) continue;

    const candidates = buildDayCandidateSlots(dayDt, period);
    for (const slot of candidates) {
      if (slot.start < minStart) continue;

      const overlaps = busyIntervals.some(
        (busy) => slot.start < busy.end && slot.end > busy.start
      );
      if (!overlaps) {
        available.push(slot);
        if (limit && available.length >= limit) {
          return available;
        }
      }
    }
  }

  return available;
}

export async function getAvailableDates({ maxDates = 7, period = 'all', excludeEventId = null } = {}) {
  const allSlots = await getAvailableSlots({
    daysAhead: config.clinic.maxBookingDaysAhead,
    period,
    limit: 500,
    excludeEventId,
  });

  const dateMap = new Map();
  for (const slot of allSlots) {
    if (!dateMap.has(slot.dateISO)) {
      dateMap.set(slot.dateISO, {
        dateISO: slot.dateISO,
        dayDt: slot.start.startOf('day'),
        count: 0,
      });
    }
    dateMap.get(slot.dateISO).count += 1;
    if (dateMap.size >= maxDates) {
      // Seguimos contando los del último día si ya está en el mapa
    }
  }

  return Array.from(dateMap.values()).slice(0, maxDates);
}

export async function getAvailableSlotsForDate(dateISO, { period = 'all', excludeEventId = null } = {}) {
  const dayDt = DateTime.fromISO(dateISO, { zone: TZ }).startOf('day');
  return getAvailableSlots({
    fromDt: dayDt,
    daysAhead: 0,
    period,
    limit: 50,
    excludeEventId,
  });
}

export async function isSlotAvailable(startISO, endISO, excludeEventId = null) {
  const startDt = fromISO(startISO);
  const endDt = fromISO(endISO);
  const busy = await getBusyEvents(startDt.minus({ minutes: 1 }), endDt.plus({ minutes: 1 }));

  return !busy.some((ev) => {
    if (excludeEventId && ev.id === excludeEventId) return false;
    const interval = eventToInterval(ev);
    return startDt < interval.end && endDt > interval.start;
  });
}
