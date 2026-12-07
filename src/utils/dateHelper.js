import { DateTime } from 'luxon';
import { config } from '../config/env.js';
import { getLiveScheduleConfig } from '../config/scheduleStore.js';

export const TZ = config.timezone || 'America/Bogota';

export function nowBogota() {
  return DateTime.now().setZone(TZ);
}

export function fromISO(iso) {
  return DateTime.fromISO(iso, { zone: TZ });
}

export function toLuxonWeekday(jsWeekday) {
  // JS: 0=Dom..6=Sab -> Luxon: 1=Lun..7=Dom
  return jsWeekday === 0 ? 7 : jsWeekday;
}

export function isWorkingDay(dt) {
  const jsDay = dt.weekday === 7 ? 0 : dt.weekday;
  return getLiveScheduleConfig().workingDays.includes(jsDay);
}

export function formatDateLong(dt) {
  const formatted = dt.setZone(TZ).setLocale('es').toFormat("cccc d 'de' LLLL");
  return formatted.charAt(0).toUpperCase() + formatted.slice(1);
}

export function formatDateShort(dt) {
  const formatted = dt.setZone(TZ).setLocale('es').toFormat('ccc d LLL');
  return formatted.charAt(0).toUpperCase() + formatted.slice(1);
}

export function formatTime12h(dt) {
  return dt.setZone(TZ).setLocale('es').toFormat('hh:mm a');
}

export function formatSlotLabel(startISO) {
  const dt = fromISO(startISO);
  return `${formatDateShort(dt)} · ${formatTime12h(dt)}`;
}

export function formatFullDateTime(startISO) {
  const dt = fromISO(startISO);
  return `${formatDateLong(dt)} a las ${formatTime12h(dt)}`;
}
