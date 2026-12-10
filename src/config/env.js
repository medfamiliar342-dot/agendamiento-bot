import 'dotenv/config';
import path from 'node:path';
import fs from 'node:fs';

/** Lee un archivo de texto opcional (vacío si no existe). */
function readOptionalText(filePath) {
  try {
    return fs.readFileSync(path.resolve(filePath), 'utf8')
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n')
      .trim()
      .slice(0, 4000);
  } catch {
    return '';
  }
}

function parseBool(value, defaultValue = false) {
  if (value === undefined || value === '') return defaultValue;
  return String(value).trim().toLowerCase() === 'true';
}

function parseIntSafe(value, defaultValue) {
  const n = Number.parseInt(value, 10);
  return Number.isNaN(n) ? defaultValue : n;
}

function parseWorkingDays(value) {
  if (!value) return [1, 2, 3, 4, 5, 6];
  return value
    .split(',')
    .map((d) => Number.parseInt(d.trim(), 10))
    .filter((d) => !Number.isNaN(d) && d >= 0 && d <= 6);
}

function parseTimeRange(startStr, endStr, fallbackStart, fallbackEnd) {
  const s = (startStr || fallbackStart).split(':').map(Number);
  const e = (endStr || fallbackEnd).split(':').map(Number);
  return {
    startStr: startStr || fallbackStart,
    endStr: endStr || fallbackEnd,
    startHour: s[0] ?? 8,
    startMinute: s[1] ?? 0,
    endHour: e[0] ?? 12,
    endMinute: e[1] ?? 0,
  };
}

export const config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: parseIntSafe(process.env.PORT, 3000),
  timezone: process.env.TZ || 'America/Bogota',

  qr: {
    authToken: process.env.QR_AUTH_TOKEN || '',
    webEnabled: parseBool(process.env.QR_WEB_ENABLED, true),
    pairingPhone: (process.env.WHATSAPP_PAIRING_PHONE || '').replace(/\D/g, ''),
  },

  whatsapp: {
    authStateDir: path.resolve(process.env.AUTH_STATE_DIR || './data/auth_info'),
    syncStateFile: path.resolve(process.env.SYNC_STATE_FILE || './data/calendar-sync-state.json'),
    logLevel: process.env.LOG_LEVEL || 'info',
    menuMode: (process.env.WHATSAPP_MENU_MODE || 'numbered').toLowerCase(),
    sessionTimeoutMinutes: parseIntSafe(process.env.SESSION_TIMEOUT_MINUTES, 15),
  },

  // "Tomar el control": desde el número del bot, escribir la clave de pausa en el chat de un
  // paciente hace que el bot deje de responder ahí hasta escribir la clave de reactivar.
  takeover: {
    pauseKey: (process.env.TAKEOVER_PAUSE_KEY || '#pausa').trim().toLowerCase(),
    resumeKey: (process.env.TAKEOVER_RESUME_KEY || '#bot').trim().toLowerCase(),
    // Seguridad: si se olvida reactivar, el bot vuelve solo tras estas horas (0 = nunca)
    maxHours: parseIntSafe(process.env.TAKEOVER_MAX_HOURS, 24),
    pausedChatsFile: path.resolve(process.env.TAKEOVER_STATE_FILE || './data/paused-chats.json'),
  },

  patients: {
    profilesFile: path.resolve(process.env.PATIENT_PROFILES_FILE || './data/patient-profiles.json'),
  },

  google: {
    calendarId: process.env.GOOGLE_CALENDAR_ID || '',
    serviceAccountEmail: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '',
    privateKey: (process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
    serviceAccountJsonBase64: process.env.GOOGLE_SERVICE_ACCOUNT_JSON_BASE64 || '',
    bookingPageUrl: process.env.GOOGLE_BOOKING_PAGE_URL || '',
  },

  clinic: {
    name: process.env.CLINIC_NAME || 'Mi Consultorio',
    address: process.env.CLINIC_ADDRESS || '',
    // Icono de la especialidad en los mensajes (ej. 🩺 general, 🦷 odontología, 🩻 radiología)
    emoji: (process.env.CLINIC_EMOJI || '🩺').trim(),
    tagline: process.env.CLINIC_TAGLINE || '',
    // Indicaciones que se envían al confirmar la cita (vacío = no enviar)
    appointmentInstructions: process.env.APPOINTMENT_INSTRUCTIONS ?? '',
    // Imagen de bienvenida que se envía al iniciar la conversación (vacío o inexistente = no enviar)
    welcomeImagePath: path.resolve(process.env.WELCOME_IMAGE_PATH || './assets/bienvenida.jpg'),
    welcomeImageEveryHours: parseIntSafe(process.env.WELCOME_IMAGE_EVERY_HOURS, 24),
    // Información libre del consultorio (servicios, EPS, parqueadero...) con la que el bot responde preguntas
    faq: readOptionalText(process.env.CLINIC_INFO_PATH || './assets/info-consultorio.txt'),
    // Mensaje de bienvenida con la imagen (vacío o inexistente = saludo corto + CLINIC_TAGLINE)
    welcomeText: readOptionalText(process.env.WELCOME_TEXT_PATH || './assets/bienvenida.txt'),
    // Nombre de la asistente virtual (saludo y respuestas de la IA)
    assistantName: (process.env.ASSISTANT_NAME || 'Sofía').trim(),
    defaultCountryCode: (process.env.DEFAULT_COUNTRY_CODE || '57').replace(/\D/g, ''),
    appointmentDurationMinutes: parseIntSafe(process.env.APPOINTMENT_DURATION_MINUTES, 30),
    minBookingLeadMinutes: parseIntSafe(process.env.MIN_BOOKING_LEAD_MINUTES, 60),
    maxBookingDaysAhead: parseIntSafe(process.env.MAX_BOOKING_DAYS_AHEAD, 30),
    workingDays: parseWorkingDays(process.env.WORKING_DAYS),
    morning: parseTimeRange(process.env.MORNING_START, process.env.MORNING_END, '08:00', '12:00'),
    afternoon: parseTimeRange(process.env.AFTERNOON_START, process.env.AFTERNOON_END, '14:00', '18:00'),
    maxSlotsPerList: parseIntSafe(process.env.MAX_SLOTS_PER_LIST, 8),
  },

  cron: {
    // Frecuencia con la que se revisa si hay recordatorios por enviar (no la hora del recordatorio)
    reminderSchedule: process.env.REMINDER_CRON_SCHEDULE || '*/5 * * * *',
    calendarSyncSchedule: process.env.CALENDAR_SYNC_CRON_SCHEDULE || '*/5 * * * *',
    notifyExternalBookings: parseBool(process.env.NOTIFY_EXTERNAL_BOOKINGS, true),
    notifyExternalChanges: parseBool(process.env.NOTIFY_EXTERNAL_CHANGES, true),
  },

  reminders: {
    // Recordatorio = min(REMINDER_MAX_HOURS_BEFORE, mitad del tiempo entre la reserva y la cita)
    maxMinutesBefore: parseIntSafe(process.env.REMINDER_MAX_HOURS_BEFORE, 24) * 60,
    // Si la mitad del tiempo es menor a esto, no se envía recordatorio
    minMinutesBefore: parseIntSafe(process.env.REMINDER_MIN_MINUTES_BEFORE, 60),
    // Horas de silencio (no se envían recordatorios de madrugada). Mismo valor = desactivado
    quietStartHour: parseIntSafe(process.env.REMINDER_QUIET_START_HOUR, 21),
    quietEndHour: parseIntSafe(process.env.REMINDER_QUIET_END_HOUR, 7),
  },

  groq: {
    apiKey: process.env.GROQ_API_KEY || '',
    enabled: parseBool(process.env.AUDIO_TRANSCRIPTION_ENABLED, true) && Boolean(process.env.GROQ_API_KEY),
    baseUrl: (process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, ''),
    whisperModel: process.env.GROQ_WHISPER_MODEL || 'whisper-large-v3-turbo',
    maxAudioSeconds: parseIntSafe(process.env.MAX_AUDIO_SECONDS, 120),
  },

  // Respuestas por nota de voz (Gemini TTS): si el paciente envía un audio, el bot
  // responde con el texto y además con una nota de voz.
  tts: {
    apiKey: process.env.GEMINI_API_KEY || '',
    enabled: parseBool(process.env.VOICE_REPLIES_ENABLED, true) && Boolean(process.env.GEMINI_API_KEY),
    model: process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts',
    voice: process.env.GEMINI_TTS_VOICE || 'Kore',
    style: process.env.GEMINI_TTS_STYLE || 'tono cálido y amable, acento colombiano, ritmo natural',
    maxChars: Number.parseInt(process.env.VOICE_REPLY_MAX_CHARS || '700', 10),
    timeoutMs: 25000,
  },

  deepseek: {
    enabled: parseBool(process.env.DEEPSEEK_ENABLED, false) && Boolean(process.env.DEEPSEEK_API_KEY),
    apiKey: process.env.DEEPSEEK_API_KEY || '',
    baseUrl: (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/$/, ''),
    model: process.env.DEEPSEEK_MODEL || 'deepseek-chat',
  },

  admin: {
    secretKey: (process.env.ADMIN_SECRET_KEY || '').trim(),
    scheduleConfigFile: path.resolve(process.env.SCHEDULE_CONFIG_FILE || './data/schedule-config.json'),
    advisorNotifyPhone: (process.env.ADVISOR_NOTIFY_PHONE || '').replace(/\D/g, ''),
    // Lista de números (separados por coma, sin '+') autorizados para usar el Modo Administrador
    adminPhones: (process.env.ADMIN_PHONES || '')
      .split(',')
      .map((p) => p.replace(/\D/g, ''))
      .filter(Boolean),
  },
};

export function validateConfig() {
  const missing = [];
  if (!config.google.calendarId) missing.push('GOOGLE_CALENDAR_ID');
  if (!config.google.serviceAccountJsonBase64 && (!config.google.serviceAccountEmail || !config.google.privateKey)) {
    missing.push('GOOGLE_SERVICE_ACCOUNT_JSON_BASE64 (o GOOGLE_SERVICE_ACCOUNT_EMAIL + GOOGLE_PRIVATE_KEY)');
  }
  if (!config.qr.authToken) missing.push('QR_AUTH_TOKEN');
  return missing;
}
