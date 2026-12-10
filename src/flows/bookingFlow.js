import { config } from '../config/env.js';
import { getLiveScheduleConfig } from '../config/scheduleStore.js';
import { sendText, verifyWhatsAppNumber } from '../whatsapp/client.js';
import { sendMenu, resolveMenuSelection } from '../whatsapp/menuAdapter.js';
import { getSession, setSession, clearSession } from './sessionStore.js';
import {
  getAvailableSlots,
  getAvailableDates,
  getAvailableSlotsForDate,
} from '../calendar/availability.js';
import {
  createAppointment,
  rescheduleAppointment,
  cancelAppointment,
  findActiveAppointmentsByPhone,
} from '../calendar/appointments.js';
import {
  formatDateLong,
  formatTime12h,
  formatSlotLabel,
  formatFullDateTime,
  nowBogota,
  fromISO,
} from '../utils/dateHelper.js';
import { classifyPatientIntent } from '../ai/deepseekClient.js';
import { extractPhoneFromJid, normalizePhone } from '../utils/phoneHelper.js';
import { getPatientProfile, firstName } from './patientStore.js';
import { computeReminderAt } from '../utils/reminderTiming.js';

/** Línea de lugar con la dirección del consultorio (si está configurada). */
function locationLine() {
  return config.clinic.address
    ? `📍 *Lugar:* ${config.clinic.name}\n${config.clinic.address}`
    : `📍 *Lugar:* ${config.clinic.name}`;
}

/** Indicaciones para la cita (APPOINTMENT_INSTRUCTIONS), si están configuradas. */
function instructionsBlock() {
  return config.clinic.appointmentInstructions ? `📝 ${config.clinic.appointmentInstructions}\n\n` : '';
}

/** Aviso de cuándo llegará el recordatorio (vacío si la cita es demasiado pronto). */
function reminderNotice(startISO) {
  const at = computeReminderAt(startISO);
  if (!at) return '';
  return `🔔 Te enviaremos un recordatorio por WhatsApp el *${formatFullDateTime(at.toISO())}*.\n\n`;
}

/** Teléfono para buscar citas: el del WhatsApp si se conoce, si no el celular registrado. */
function lookupPhone(jid, rawPhone) {
  return rawPhone || getPatientProfile(jid)?.phone || null;
}

export const MAIN_MENU_OPTIONS = [
  { id: 'nearest_slots', title: 'Citas más cercanas' },
  { id: 'view_availability', title: 'Ver disponibilidad' },
  { id: 'my_appointment', title: 'Ver mi cita' },
  { id: 'talk_advisor', title: 'Hablar con un asesor' },
];

const RESCHEDULE_MENU_OPTIONS = [
  { id: 'nearest_slots', title: 'Citas más cercanas (3 opciones)' },
  { id: 'choose_date', title: 'Elegir una fecha' },
  { id: 'choose_period', title: 'Buscar por jornada (mañana o tarde)' },
  { id: 'abort_reschedule', title: 'Volver al menú principal' },
];

const AVAILABILITY_SUBMENU_OPTIONS = [
  { id: 'choose_date', title: 'Elegir una fecha' },
  { id: 'choose_period', title: 'Buscar por jornada (mañana o tarde)' },
  { id: 'back_main', title: 'Volver al menú principal' },
];

const STATUS_LABELS = {
  PENDING: 'Pendiente por confirmar',
  CONFIRMED: 'Confirmada ✅',
  RESCHEDULED: 'Reprogramada 🔄',
  CANCELLED: 'Cancelada ❌',
};

export async function sendMainBookingMenu(jid, { greetingPrefix = '', rescheduleEventId = null, patientName = null } = {}) {
  const isReschedule = Boolean(rescheduleEventId);
  const header = isReschedule
    ? `🔄 *Reprogramar cita — ${config.clinic.name}*`
    : greetingPrefix || `👋 ¡Hola! Bienvenido(a) a *${config.clinic.name}*.`;

  const options = isReschedule ? RESCHEDULE_MENU_OPTIONS : MAIN_MENU_OPTIONS;
  const resolvedName = patientName || getPatientProfile(jid)?.name || null;
  const name = firstName(resolvedName);
  const body = isReschedule
    ? `${name ? `${name}, ¿cuándo` : '¿Cuándo'} te gustaría reprogramar tu cita?`
    : `${name ? `${name}, ¿cuándo` : '¿Cuándo'} te gustaría agendar tu cita?`;

  setSession(jid, {
    step: 'MAIN_MENU',
    rescheduleEventId,
    patientName: resolvedName,
    options,
  });

  await sendMenu(jid, {
    header,
    body,
    buttonText: 'Elegir opción',
    options,
    footer: 'Responde con el número de tu opción (1 a 4).',
  });
}

async function sendAvailabilitySubmenu(jid, session) {
  setSession(jid, {
    ...session,
    step: 'AVAILABILITY_MENU',
    options: AVAILABILITY_SUBMENU_OPTIONS,
  });

  await sendMenu(jid, {
    header: '📅 *Ver disponibilidad*',
    body: '¿Cómo prefieres consultar los horarios disponibles?',
    buttonText: 'Ver opciones',
    options: AVAILABILITY_SUBMENU_OPTIONS,
    footer: 'Responde con el número de tu opción.',
  });
}

async function sendSlotList(jid, slots, { title, session }) {
  if (!slots.length) {
    await sendText(
      jid,
      '😔 En este momento no encontramos espacios disponibles para esa búsqueda. Volvamos al menú principal para probar otra opción.'
    );
    await sendMainBookingMenu(jid, {
      rescheduleEventId: session.rescheduleEventId,
      patientName: session.patientName,
    });
    return;
  }

  const options = slots.map((slot, idx) => ({
    id: `slot_${idx}`,
    title: formatSlotLabel(slot.startISO),
    slot,
  }));
  options.push({ id: 'back_main', title: 'Volver al menú principal' });

  setSession(jid, {
    ...session,
    step: 'PICK_SLOT',
    options,
  });

  await sendMenu(jid, {
    header: title,
    body: 'Selecciona el horario que prefieras:',
    buttonText: 'Ver horarios',
    options,
    footer: 'Responde con el número del horario deseado.',
  });
}

async function sendDateList(jid, session) {
  const dates = await getAvailableDates({
    maxDates: config.clinic.maxSlotsPerList,
    excludeEventId: session.rescheduleEventId || null,
  });

  if (!dates.length) {
    await sendText(jid, '😔 No hay fechas disponibles en los próximos días.');
    await sendMainBookingMenu(jid, {
      rescheduleEventId: session.rescheduleEventId,
      patientName: session.patientName,
    });
    return;
  }

  const options = dates.map((d) => ({
    id: `date_${d.dateISO}`,
    title: formatDateLong(d.dayDt),
    description: `${d.count} ${d.count === 1 ? 'horario libre' : 'horarios libres'}`,
    dateISO: d.dateISO,
  }));
  options.push({ id: 'back_main', title: 'Volver al menú principal' });

  setSession(jid, {
    ...session,
    step: 'PICK_DATE',
    options,
  });

  await sendMenu(jid, {
    header: '📅 *Fechas con disponibilidad*',
    body: 'Elige el día que prefieras:',
    buttonText: 'Elegir fecha',
    options,
    footer: 'Responde con el número de la fecha.',
  });
}

async function sendPeriodList(jid, session) {
  const live = getLiveScheduleConfig();
  const options = [
    {
      id: 'period_morning',
      title: `Mañana (${live.morning.startStr} - ${live.morning.endStr})`,
      period: 'morning',
    },
    {
      id: 'period_afternoon',
      title: `Tarde (${live.afternoon.startStr} - ${live.afternoon.endStr})`,
      period: 'afternoon',
    },
    { id: 'back_main', title: 'Volver al menú principal' },
  ];

  setSession(jid, {
    ...session,
    step: 'PICK_PERIOD',
    options,
  });

  await sendMenu(jid, {
    header: '🌤️ *Buscar por jornada*',
    body: '¿En qué jornada prefieres asistir?',
    buttonText: 'Elegir jornada',
    options,
    footer: 'Responde 1 para Mañana o 2 para Tarde.',
  });
}

export async function showMyAppointments(jid, rawPhone) {
  const active = await findActiveAppointmentsByPhone(lookupPhone(jid, rawPhone), jid);
  if (!active.length) {
    await sendText(
      jid,
      'ℹ️ No encontré citas activas próximas registradas con tu WhatsApp.'
    );
    await sendMainBookingMenu(jid);
    return;
  }

  const lines = active.slice(0, 5).map((ev, idx) => {
    const priv = ev.extendedProperties?.private || {};
    const statusLabel = STATUS_LABELS[priv.appointmentStatus] || 'Agendada';
    const name = priv.patientName ? ` (${priv.patientName})` : '';
    return `${idx + 1}. 📅 *${formatFullDateTime(ev.start.dateTime)}*${name}\n   Estado: _${statusLabel}_`;
  });

  const options = [
    { id: 'my_reschedule', title: 'Reprogramar cita' },
    { id: 'my_cancel', title: 'Cancelar cita' },
    { id: 'back_main', title: 'Volver al menú principal' },
  ];

  setSession(jid, {
    step: 'MY_APPOINTMENTS_ACTION',
    options,
  });

  await sendMenu(jid, {
    header: `📋 *Tus próximas citas — ${config.clinic.name}*`,
    body: `${lines.join('\n\n')}\n\n¿Qué deseas hacer?`,
    buttonText: 'Opciones de cita',
    options,
    footer: 'Responde 1 (Reprogramar), 2 (Cancelar) o 3 (Menú).',
  });
}

export async function startAdvisorHandoff(jid) {
  setSession(jid, {
    step: 'ADVISOR_ASK_MESSAGE',
  });

  const advisorName = firstName(getPatientProfile(jid)?.name);
  await sendText(
    jid,
    `👩‍⚕️ *Hablar con un asesor — ${config.clinic.name}*\n\n${advisorName ? `${advisorName}, cuéntanos` : 'Cuéntanos'} brevemente en qué te podemos ayudar y le avisaremos de inmediato a un asesor.\n\n*(O responde *1* si prefieres que te contacten directamente)*`
  );
}

async function notifyAdvisorAndConfirm({ jid, replyJid, phoneNumber, pushName, patientNote }) {
  const advisorPhone = normalizePhone(config.admin.advisorNotifyPhone);
  const profile = getPatientProfile(jid);
  const displayName = profile?.name || pushName || 'Paciente';
  const contactText = phoneNumber
    ? `+${phoneNumber} (https://wa.me/${phoneNumber})`
    : `WhatsApp JID: ${replyJid || jid}`;
  const registeredPhoneText = profile?.phone && profile.phone !== phoneNumber
    ? `+${profile.phone}`
    : null;
  const noteText = patientNote && patientNote !== '1'
    ? patientNote
    : 'Solicitó hablar con un asesor.';

  if (advisorPhone) {
    try {
      const check = await verifyWhatsAppNumber(advisorPhone);
      const advisorJid = check?.exists && check?.jid
        ? check.jid
        : `${advisorPhone}@s.whatsapp.net`;

      await sendText(
        advisorJid,
        [
          `🚨 *Solicitud de asesor — ${config.clinic.name}*`,
          '',
          `👤 *Contacto:* ${displayName}`,
          `📱 *WhatsApp:* ${contactText}`,
          registeredPhoneText ? `☎️ *Celular registrado:* ${registeredPhoneText}` : null,
          `💬 *Mensaje:* ${noteText}`,
          `🕒 *Hora:* ${formatTime12h(nowBogota())}`,
          '',
          '_Un paciente está esperando atención humana._',
        ]
          .filter((line) => line !== null)
          .join('\n')
      );
    } catch {
      // No bloquear respuesta al paciente si falla envío al asesor
    }
  }

  // El asesor le escribe al paciente desde SU propio número, así que el bot no se silencia:
  // confirmamos el aviso y dejamos el menú disponible para que el paciente siga usándolo.
  await sendMainBookingMenu(jid, {
    greetingPrefix: `✅ *¡Listo!* Ya le enviamos tu mensaje a un asesor de *${config.clinic.name}* y se comunicará contigo muy pronto.\n\nMientras tanto, puedo seguir ayudándote por aquí 👇`,
  });
}

async function askPatientNameOrConfirm(jid, session, pushName) {
  if (session.rescheduleEventId) {
    await askFinalConfirmation(jid, session);
    return;
  }

  if (session.patientName) {
    await askCommsAuthorization(jid, session);
    return;
  }

  const suggested = pushName && pushName.trim().length >= 2 ? pushName.trim() : null;
  setSession(jid, {
    ...session,
    step: 'ASK_NAME',
    suggestedName: suggested,
  });

  if (suggested) {
    await sendText(
      jid,
      `📝 Por favor escribe tu *nombre completo* para registrar la cita.\n\n*(O responde *1* para usar "${suggested}")*`
    );
  } else {
    await sendText(jid, '📝 Por favor escribe tu *nombre completo* para registrar la cita:');
  }
}

async function askCommsAuthorization(jid, session) {
  const options = [
    { id: 'comms_yes', title: 'Sí, autorizo recordatorios por WhatsApp', authorized: true },
    { id: 'comms_no', title: 'No autorizo recordatorios', authorized: false },
  ];

  setSession(jid, {
    ...session,
    step: 'ASK_COMMS_AUTH',
    options,
  });

  await sendMenu(jid, {
    header: '🔔 *Autorización de comunicaciones*',
    body: '¿Nos autorizas a enviarte el recordatorio y avisos de tu cita por este WhatsApp?',
    buttonText: 'Responder',
    options,
    footer: 'Responde 1 (Sí) o 2 (No).',
  });
}

async function askFinalConfirmation(jid, session) {
  const slot = session.selectedSlot;
  const actionLabel = session.rescheduleEventId ? 'reprogramación' : 'cita';
  const options = [
    { id: 'confirm_yes', title: 'Confirmar y guardar cita' },
    { id: 'confirm_change', title: 'Elegir otro horario' },
    { id: 'confirm_abort', title: 'Cancelar proceso' },
  ];

  setSession(jid, {
    ...session,
    step: 'CONFIRM_BOOKING',
    options,
  });

  const live = getLiveScheduleConfig();
  const summaryLines = [
    `📋 *Resumen de tu ${actionLabel}:*`,
    session.patientName ? `👤 *Paciente:* ${session.patientName}` : null,
    locationLine(),
    `📅 *Fecha y hora:* ${formatFullDateTime(slot.startISO)}`,
    `⏱️ *Duración:* ${live.appointmentDurationMinutes} minutos`,
  ].filter(Boolean);

  await sendMenu(jid, {
    header: summaryLines.join('\n'),
    body: '¿Confirmas este horario?',
    buttonText: 'Confirmar',
    options,
    footer: 'Responde 1 para confirmar.',
  });
}

export async function startManageExistingAppointment(jid, rawPhone, actionType) {
  const active = await findActiveAppointmentsByPhone(lookupPhone(jid, rawPhone), jid);
  if (!active.length) {
    await sendText(
      jid,
      'ℹ️ No encontré citas activas próximas asociadas a este número de WhatsApp. Si deseas agendar una nueva cita, te muestro las opciones:'
    );
    await sendMainBookingMenu(jid);
    return;
  }

  if (active.length === 1) {
    const ev = active[0];
    const patientName = ev.extendedProperties?.private?.patientName || 'Paciente';

    if (actionType === 'RESCHEDULE') {
      await sendMainBookingMenu(jid, {
        rescheduleEventId: ev.id,
        patientName,
      });
      return;
    }

    if (actionType === 'CANCEL') {
      const options = [
        { id: 'cancel_yes', title: 'Sí, cancelar mi cita' },
        { id: 'cancel_no', title: 'No, mantener mi cita' },
      ];
      setSession(jid, {
        step: 'CONFIRM_CANCEL',
        cancelEventId: ev.id,
        cancelEventStart: ev.start.dateTime,
        options,
      });
      await sendMenu(jid, {
        header: '⚠️ *Cancelar cita*',
        body: `¿Seguro que deseas cancelar tu cita del *${formatFullDateTime(ev.start.dateTime)}*?`,
        buttonText: 'Confirmar cancelación',
        options,
        footer: 'Responde 1 para cancelar o 2 para mantenerla.',
      });
      return;
    }
  }

  // Si tiene múltiples citas futuras, dejarlo elegir cuál
  const options = active.slice(0, 6).map((ev) => ({
    id: `ev_${ev.id}`,
    title: formatSlotLabel(ev.start.dateTime),
    eventId: ev.id,
    startISO: ev.start.dateTime,
    patientName: ev.extendedProperties?.private?.patientName || 'Paciente',
  }));
  options.push({ id: 'back_main', title: 'Volver al menú principal' });

  setSession(jid, {
    step: 'PICK_EXISTING_APPOINTMENT',
    actionType,
    options,
  });

  await sendMenu(jid, {
    header: actionType === 'CANCEL' ? '❌ *¿Cuál cita deseas cancelar?*' : '🔄 *¿Cuál cita deseas reprogramar?*',
    body: 'Tienes las siguientes citas activas:',
    buttonText: 'Elegir cita',
    options,
  });
}

/**
 * Muestra horarios según lo que el paciente pidió con sus palabras:
 * "lo más pronto", "el martes", "el jueves en la tarde", "el viernes a las 9".
 */
export async function showSlotsForRequest(jid, { dateISO = null, period = null, time = null, nearest = false }, session = {}) {
  const base = {
    rescheduleEventId: session.rescheduleEventId || null,
    patientName: session.patientName || getPatientProfile(jid)?.name || null,
  };
  const excludeEventId = base.rescheduleEventId;

  if (nearest) {
    const slots = await getAvailableSlots({ limit: 3, excludeEventId });
    await sendSlotList(jid, slots, { title: '⚡ *Las 3 citas más cercanas*', session: base });
    return;
  }

  if (dateISO) {
    let slots = await getAvailableSlotsForDate(dateISO, { period: period || 'all', excludeEventId });
    const dayLabel = formatDateLong(fromISO(dateISO));

    if (!slots.length) {
      await sendText(
        jid,
        `😔 El *${dayLabel}*${period ? ` en la ${period === 'morning' ? 'mañana' : 'tarde'}` : ''} no tengo horarios libres. Te muestro los días que sí tienen disponibilidad:`
      );
      await sendDateList(jid, base);
      return;
    }

    if (time) {
      const exact = slots.filter((s) => s.start.toFormat('HH:mm') === time);
      if (exact.length) {
        slots = exact;
      } else {
        await sendText(jid, `😕 A esa hora no tengo espacio el *${dayLabel}*, pero estos horarios sí están libres:`);
      }
    }

    await sendSlotList(jid, slots.slice(0, config.clinic.maxSlotsPerList), {
      title: `🕒 *Horarios disponibles — ${dayLabel}*`,
      session: base,
    });
    return;
  }

  if (period) {
    const slots = await getAvailableSlots({ period, limit: config.clinic.maxSlotsPerList, excludeEventId });
    await sendSlotList(jid, slots, {
      title: `🌤️ *Horarios disponibles — Jornada ${period === 'morning' ? 'Mañana' : 'Tarde'}*`,
      session: base,
    });
    return;
  }

  await sendMainBookingMenu(jid, base);
}

/**
 * Lleva al paciente a la acción que pidió con sus palabras (interpretada por DeepSeek).
 * Devuelve true si la atendió.
 */
export async function routeFreeIntent({ jid, ai, phoneNumber, session = null }) {
  if (!ai) return false;
  const ctx = session || {};

  switch (ai.intent) {
    case 'ADVISOR':
      await startAdvisorHandoff(jid);
      return true;
    case 'MY_APPOINTMENT':
      await showMyAppointments(jid, phoneNumber);
      return true;
    case 'RESCHEDULE':
      await startManageExistingAppointment(jid, phoneNumber, 'RESCHEDULE');
      return true;
    case 'CANCEL':
      await startManageExistingAppointment(jid, phoneNumber, 'CANCEL');
      return true;
    case 'NEXT_SLOTS':
      await showSlotsForRequest(jid, { nearest: true }, ctx);
      return true;
    case 'BOOK':
      if (ai.dateISO || ai.period) {
        await showSlotsForRequest(jid, ai, ctx);
        return true;
      }
      return false;
    default:
      return false;
  }
}

// Pasos con menú en los que el paciente puede responder con sus palabras en vez del número
const FREE_TEXT_STEPS = new Set([
  'MAIN_MENU',
  'AVAILABILITY_MENU',
  'MY_APPOINTMENTS_ACTION',
  'PICK_DATE',
  'PICK_PERIOD',
  'PICK_SLOT',
  'PICK_EXISTING_APPOINTMENT',
  'ASK_COMMS_AUTH',
  'CONFIRM_BOOKING',
  'CONFIRM_CANCEL',
]);
// Respuestas cortas que cada paso ya entiende sin IA
const QUICK_ANSWER = /^(s[ií]|no|nop|ok|claro|dale|autorizo|no autorizo|confirmar|confirmo|cancelar|mantener)$/i;

export async function handleBookingStep({ jid, replyJid, text, pushName, phoneNumber }) {
  const session = getSession(jid);
  if (!session) return false;

  let trimmed = String(text || '').trim();
  let lower = trimmed.toLowerCase();

  if (['menu', 'menú', 'inicio', 'volver'].includes(lower)) {
    await sendMainBookingMenu(jid);
    return true;
  }

  if (session.step === 'ADVISOR_ASK_MESSAGE') {
    await notifyAdvisorAndConfirm({
      jid,
      replyJid,
      phoneNumber,
      pushName,
      patientNote: trimmed,
    });
    return true;
  }

  // Modo conversacional: si no respondió con un número, entender lo que escribió o dijo
  if (
    FREE_TEXT_STEPS.has(session.step)
    && session.options?.length
    && !resolveMenuSelection(trimmed, session.options)
    && !QUICK_ANSWER.test(lower)
  ) {
    const ai = await classifyPatientIntent(trimmed, { step: session.step, options: session.options });
    if (ai) {
      if (ai.intent === 'CHOOSE_OPTION' && ai.option) {
        // Se procesa como si hubiera escrito el número de la opción
        trimmed = String(ai.option);
        lower = trimmed;
      } else {
        if (await routeFreeIntent({ jid, ai, phoneNumber, session })) return true;
        await sendText(
          jid,
          ai.reply
            ? `${ai.reply}\n\n_Puedes responder con el número de una opción, escribir *menú* o pedirme hablar con un asesor._`
            : '🤔 No estoy segura de haberte entendido. Responde con el *número* de una opción, escribe *menú* o dime *asesor* para hablar con una persona.'
        );
        return true;
      }
    }
  }

  if (session.step === 'MAIN_MENU') {
    const selected = resolveMenuSelection(trimmed, session.options);
    if (!selected) return false;

    if (selected.id === 'nearest_slots') {
      const slots = await getAvailableSlots({
        limit: 3,
        excludeEventId: session.rescheduleEventId || null,
      });
      await sendSlotList(jid, slots, { title: `⚡ *Las 3 citas más cercanas*`, session });
      return true;
    }

    if (selected.id === 'view_availability') {
      await sendAvailabilitySubmenu(jid, session);
      return true;
    }

    if (selected.id === 'my_appointment') {
      await showMyAppointments(jid, phoneNumber);
      return true;
    }

    if (selected.id === 'talk_advisor') {
      await startAdvisorHandoff(jid);
      return true;
    }

    if (selected.id === 'choose_date') {
      await sendDateList(jid, session);
      return true;
    }

    if (selected.id === 'choose_period') {
      await sendPeriodList(jid, session);
      return true;
    }

    if (selected.id === 'abort_reschedule') {
      await sendMainBookingMenu(jid);
      return true;
    }
  }

  if (session.step === 'AVAILABILITY_MENU') {
    const selected = resolveMenuSelection(trimmed, session.options);
    if (!selected) {
      await sendText(jid, 'Por favor responde con un número del *1 al 3* (o escribe *menú*).');
      return true;
    }

    if (selected.id === 'choose_date') {
      await sendDateList(jid, session);
      return true;
    }

    if (selected.id === 'choose_period') {
      await sendPeriodList(jid, session);
      return true;
    }

    if (selected.id === 'back_main') {
      await sendMainBookingMenu(jid, {
        rescheduleEventId: session.rescheduleEventId,
        patientName: session.patientName,
      });
      return true;
    }
  }

  if (session.step === 'MY_APPOINTMENTS_ACTION') {
    const selected = resolveMenuSelection(trimmed, session.options);
    if (!selected) {
      await sendText(jid, 'Responde *1* para reprogramar, *2* para cancelar o *3* para volver al menú.');
      return true;
    }

    if (selected.id === 'my_reschedule') {
      await startManageExistingAppointment(jid, phoneNumber, 'RESCHEDULE');
      return true;
    }

    if (selected.id === 'my_cancel') {
      await startManageExistingAppointment(jid, phoneNumber, 'CANCEL');
      return true;
    }

    await sendMainBookingMenu(jid);
    return true;
  }

  if (session.step === 'PICK_DATE') {
    const selected = resolveMenuSelection(trimmed, session.options);
    if (!selected) {
      await sendText(jid, 'Por favor responde con el *número* de una de las fechas de la lista (o escribe *menú*).');
      return true;
    }
    if (selected.id === 'back_main') {
      await sendMainBookingMenu(jid, {
        rescheduleEventId: session.rescheduleEventId,
        patientName: session.patientName,
      });
      return true;
    }

    const slots = await getAvailableSlotsForDate(selected.dateISO, {
      excludeEventId: session.rescheduleEventId || null,
    });
    await sendSlotList(jid, slots.slice(0, config.clinic.maxSlotsPerList), {
      title: `🕒 *Horarios disponibles — ${selected.title}*`,
      session,
    });
    return true;
  }

  if (session.step === 'PICK_PERIOD') {
    const selected = resolveMenuSelection(trimmed, session.options);
    if (!selected) {
      await sendText(jid, 'Por favor responde *1* para Mañana o *2* para Tarde (o escribe *menú*).');
      return true;
    }
    if (selected.id === 'back_main') {
      await sendMainBookingMenu(jid, {
        rescheduleEventId: session.rescheduleEventId,
        patientName: session.patientName,
      });
      return true;
    }

    const slots = await getAvailableSlots({
      period: selected.period,
      limit: config.clinic.maxSlotsPerList,
      excludeEventId: session.rescheduleEventId || null,
    });
    const label = selected.period === 'morning' ? 'Mañana' : 'Tarde';
    await sendSlotList(jid, slots, {
      title: `🌤️ *Horarios disponibles — Jornada ${label}*`,
      session,
    });
    return true;
  }

  if (session.step === 'PICK_SLOT') {
    const selected = resolveMenuSelection(trimmed, session.options);
    if (!selected) {
      await sendText(jid, 'Por favor responde con el *número* del horario que prefieras (o escribe *menú*).');
      return true;
    }
    if (selected.id === 'back_main') {
      await sendMainBookingMenu(jid, {
        rescheduleEventId: session.rescheduleEventId,
        patientName: session.patientName,
      });
      return true;
    }

    const updatedSession = { ...session, selectedSlot: selected.slot };
    await askPatientNameOrConfirm(jid, updatedSession, pushName);
    return true;
  }

  if (session.step === 'ASK_NAME') {
    let chosenName = trimmed;
    if (trimmed === '1' && session.suggestedName) {
      chosenName = session.suggestedName;
    }
    if (chosenName.length < 3 || /^\d+$/.test(chosenName)) {
      await sendText(jid, 'Por favor escribe tu nombre y apellido (ej. *Carlos Pérez*).');
      return true;
    }
    const updatedSession = { ...session, patientName: chosenName };
    await askCommsAuthorization(jid, updatedSession);
    return true;
  }

  if (session.step === 'ASK_COMMS_AUTH') {
    const selected = resolveMenuSelection(trimmed, session.options);
    let authorized = null;
    if (selected) {
      authorized = selected.authorized;
    } else if (/^(s[ií]|ok|claro|dale|autorizo)$/i.test(lower)) {
      authorized = true;
    } else if (/^(no|nop|no autorizo)$/i.test(lower)) {
      authorized = false;
    }

    if (authorized === null) {
      await sendText(jid, 'Por favor responde *1* (Sí autorizo) o *2* (No autorizo).');
      return true;
    }

    const updatedSession = { ...session, commsAuthorized: authorized };
    await askFinalConfirmation(jid, updatedSession);
    return true;
  }

  if (session.step === 'CONFIRM_BOOKING') {
    const selected = resolveMenuSelection(trimmed, session.options);
    const isYes = selected?.id === 'confirm_yes' || /^(s[ií]|confirmar|confirmo)$/i.test(lower);
    const isChange = selected?.id === 'confirm_change';
    const isAbort = selected?.id === 'confirm_abort' || /^(no|cancelar)$/i.test(lower);

    if (isChange) {
      await sendMainBookingMenu(jid, {
        rescheduleEventId: session.rescheduleEventId,
        patientName: session.patientName,
      });
      return true;
    }

    if (isAbort) {
      clearSession(jid);
      await sendText(jid, 'Entendido, hemos cancelado el proceso. Escríbenos cuando desees agendar tu cita. 😊');
      return true;
    }

    if (!isYes) {
      await sendText(jid, 'Por favor responde *1* para confirmar, *2* para elegir otro horario o *3* para cancelar.');
      return true;
    }

    const slot = session.selectedSlot;
    const whatsappNumber = phoneNumber || extractPhoneFromJid(replyJid || jid);

    if (session.rescheduleEventId) {
      const result = await rescheduleAppointment(session.rescheduleEventId, slot.startISO, slot.endISO);
      if (result.conflict) {
        await sendText(jid, '⚠️ Ese horario acaba de ser reservado por otro paciente. Te muestro nuevas opciones:');
        await sendMainBookingMenu(jid, {
          rescheduleEventId: session.rescheduleEventId,
          patientName: session.patientName,
        });
        return true;
      }

      clearSession(jid);
      await sendText(
        jid,
        `✅ *¡Cita reprogramada con éxito!*\n\n📅 *Nueva fecha y hora:* ${formatFullDateTime(slot.startISO)}\n${locationLine()}\n\n${instructionsBlock()}${reminderNotice(slot.startISO)}¡Te esperamos! ${config.clinic.emoji}`
      );
      return true;
    }

    const result = await createAppointment({
      patientName: session.patientName,
      whatsappNumber,
      contactPhone: getPatientProfile(jid)?.phone || null,
      whatsappJid: replyJid || jid,
      startISO: slot.startISO,
      endISO: slot.endISO,
      commsAuthorized: session.commsAuthorized !== false,
    });

    if (result.conflict) {
      await sendText(jid, '⚠️ Ese horario acaba de ocuparse hace unos segundos. Elijamos otro espacio disponible:');
      await sendMainBookingMenu(jid, { patientName: session.patientName });
      return true;
    }

    clearSession(jid);
    if (result.deduplicated) {
      await sendText(
        jid,
        `✅ Ya tenías esta cita registrada en nuestro calendario y la hemos vinculado con tu WhatsApp sin duplicarla.\n\n📅 *Fecha y hora:* ${formatFullDateTime(slot.startISO)}\n👤 *Paciente:* ${session.patientName}`
      );
      return true;
    }

    await sendText(
      jid,
      `✅ *¡Listo, ${firstName(session.patientName)}! Tu cita ha sido agendada.*\n\n👤 *Paciente:* ${session.patientName}\n📅 *Fecha y hora:* ${formatFullDateTime(slot.startISO)}\n${locationLine()}\n\n${instructionsBlock()}${session.commsAuthorized !== false ? reminderNotice(slot.startISO) : ''}`
    );
    return true;
  }

  if (session.step === 'PICK_EXISTING_APPOINTMENT') {
    const selected = resolveMenuSelection(trimmed, session.options);
    if (!selected) {
      await sendText(jid, 'Responde con el número de la cita que deseas gestionar.');
      return true;
    }
    if (selected.id === 'back_main') {
      await sendMainBookingMenu(jid);
      return true;
    }

    if (session.actionType === 'RESCHEDULE') {
      await sendMainBookingMenu(jid, {
        rescheduleEventId: selected.eventId,
        patientName: selected.patientName,
      });
      return true;
    }

    const options = [
      { id: 'cancel_yes', title: 'Sí, cancelar mi cita' },
      { id: 'cancel_no', title: 'No, mantener mi cita' },
    ];
    setSession(jid, {
      step: 'CONFIRM_CANCEL',
      cancelEventId: selected.eventId,
      cancelEventStart: selected.startISO,
      options,
    });
    await sendMenu(jid, {
      header: '⚠️ *Cancelar cita*',
      body: `¿Seguro que deseas cancelar tu cita del *${formatFullDateTime(selected.startISO)}*?`,
      buttonText: 'Confirmar',
      options,
    });
    return true;
  }

  if (session.step === 'CONFIRM_CANCEL') {
    const selected = resolveMenuSelection(trimmed, session.options);
    const isYes = selected?.id === 'cancel_yes' || /^(s[ií]|cancelar)$/i.test(lower);
    const isNo = selected?.id === 'cancel_no' || /^(no|mantener)$/i.test(lower);

    if (isYes) {
      await cancelAppointment(session.cancelEventId);
      clearSession(jid);
      await sendText(
        jid,
        `❌ Tu cita del *${formatFullDateTime(session.cancelEventStart)}* ha sido cancelada y el horario quedó liberado.\n\nSi deseas agendar una nueva fecha, escríbenos cuando gustes.`
      );
      return true;
    }

    if (isNo) {
      clearSession(jid);
      await sendText(jid, '✅ Perfecto, tu cita sigue vigente. ¡Te esperamos!');
      return true;
    }

    await sendText(jid, 'Por favor responde *1* para confirmar la cancelación o *2* para mantener tu cita.');
    return true;
  }

  return false;
}
