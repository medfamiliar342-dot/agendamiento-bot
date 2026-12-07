import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { config } from './env.js';

function parseHHMM(str, fallbackHour, fallbackMinute) {
  const match = String(str || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return { hour: fallbackHour, minute: fallbackMinute, str: `${String(fallbackHour).padStart(2, '0')}:${String(fallbackMinute).padStart(2, '0')}` };
  const hour = Math.min(23, Math.max(0, Number.parseInt(match[1], 10)));
  const minute = Math.min(59, Math.max(0, Number.parseInt(match[2], 10)));
  return {
    hour,
    minute,
    str: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

function buildRange(startStr, endStr, fallbackRange) {
  const s = parseHHMM(startStr, fallbackRange.startHour, fallbackRange.startMinute);
  const e = parseHHMM(endStr, fallbackRange.endHour, fallbackRange.endMinute);
  return {
    startStr: s.str,
    endStr: e.str,
    startHour: s.hour,
    startMinute: s.minute,
    endHour: e.hour,
    endMinute: e.minute,
  };
}

let overridesCache = null;

function loadOverridesSync() {
  if (overridesCache !== null) return overridesCache;
  try {
    const raw = fs.readFileSync(config.admin.scheduleConfigFile, 'utf8');
    overridesCache = JSON.parse(raw);
  } catch {
    overridesCache = {};
  }
  return overridesCache;
}

export function getLiveScheduleConfig() {
  const base = config.clinic;
  const ov = loadOverridesSync();

  const workingDays = Array.isArray(ov.workingDays) && ov.workingDays.length > 0
    ? ov.workingDays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    : base.workingDays;

  const appointmentDurationMinutes =
    Number.isInteger(ov.appointmentDurationMinutes) && ov.appointmentDurationMinutes >= 10 && ov.appointmentDurationMinutes <= 240
      ? ov.appointmentDurationMinutes
      : base.appointmentDurationMinutes;

  const morning = ov.morning
    ? buildRange(ov.morning.startStr, ov.morning.endStr, base.morning)
    : base.morning;

  const afternoon = ov.afternoon
    ? buildRange(ov.afternoon.startStr, ov.afternoon.endStr, base.afternoon)
    : base.afternoon;

  return {
    ...base,
    workingDays,
    appointmentDurationMinutes,
    morning,
    afternoon,
  };
}

export async function updateLiveScheduleConfig(partial) {
  const current = loadOverridesSync();
  const next = { ...current };

  if (Array.isArray(partial.workingDays)) {
    const valid = [...new Set(partial.workingDays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
    if (valid.length > 0) next.workingDays = valid;
  }

  if (partial.appointmentDurationMinutes !== undefined && partial.appointmentDurationMinutes !== null) {
    const dur = Number.parseInt(partial.appointmentDurationMinutes, 10);
    if (!Number.isNaN(dur) && dur >= 10 && dur <= 240) {
      next.appointmentDurationMinutes = dur;
    }
  }

  if (partial.morningStart && partial.morningEnd) {
    next.morning = {
      startStr: partial.morningStart,
      endStr: partial.morningEnd,
    };
  }

  if (partial.afternoonStart && partial.afternoonEnd) {
    next.afternoon = {
      startStr: partial.afternoonStart,
      endStr: partial.afternoonEnd,
    };
  }

  await fsPromises.mkdir(path.dirname(config.admin.scheduleConfigFile), { recursive: true });
  await fsPromises.writeFile(config.admin.scheduleConfigFile, JSON.stringify(next, null, 2), 'utf8');
  overridesCache = next;
  return getLiveScheduleConfig();
}

export async function resetLiveScheduleConfig() {
  overridesCache = {};
  await fsPromises.rm(config.admin.scheduleConfigFile, { force: true }).catch(() => {});
  return getLiveScheduleConfig();
}

const DAY_NAMES = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];

export function formatLiveScheduleSummary() {
  const s = getLiveScheduleConfig();
  const days = s.workingDays.map((d) => DAY_NAMES[d]).join(', ');
  return [
    `📅 *Días laborales:* ${days}`,
    `🌅 *Mañana:* ${s.morning.startStr} – ${s.morning.endStr}`,
    `🌇 *Tarde:* ${s.afternoon.startStr} – ${s.afternoon.endStr}`,
    `⏱️ *Duración cita:* ${s.appointmentDurationMinutes} min`,
  ].join('\n');
}
