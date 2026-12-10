import { config } from '../config/env.js';
import { getLiveScheduleConfig } from '../config/scheduleStore.js';
import { nowBogota, formatDateLong } from '../utils/dateHelper.js';

const INTENTS = 'GREETING|BOOK|NEXT_SLOTS|MY_APPOINTMENT|ADVISOR|VIEW_CALENDAR|RESCHEDULE|CANCEL|CHOOSE_OPTION|QUESTION|OTHER';

const DAY_NAMES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

/** Tabla de las próximas 2 semanas para que el modelo no calcule mal "el martes" o "pasado mañana". */
function dateReference(days = 14) {
  const now = nowBogota();
  const lines = [];
  for (let i = 0; i < days; i++) {
    const d = now.plus({ days: i });
    const tag = i === 0 ? ' (HOY)' : i === 1 ? ' (MAÑANA)' : '';
    lines.push(`${d.toISODate()} = ${formatDateLong(d)}${tag}`);
  }
  return lines;
}

/** Datos del consultorio con los que el bot puede responder preguntas (sin inventar nada más). */
function clinicFacts() {
  const live = getLiveScheduleConfig();
  const days = live.workingDays.map((d) => DAY_NAMES[d]).join(', ');
  return [
    `- Nombre: ${config.clinic.name}`,
    config.clinic.address ? `- Dirección: ${config.clinic.address}` : null,
    `- Días de atención: ${days}`,
    `- Horario: mañana ${live.morning.startStr} a ${live.morning.endStr}; tarde ${live.afternoon.startStr} a ${live.afternoon.endStr}`,
    `- Duración de cada cita: ${live.appointmentDurationMinutes} minutos`,
    config.clinic.appointmentInstructions ? `- Indicaciones: ${config.clinic.appointmentInstructions}` : null,
    config.clinic.faq ? `- Información adicional:\n${config.clinic.faq}` : null,
  ].filter(Boolean);
}

/**
 * Interpreta un mensaje libre del paciente con DeepSeek (deepseek-chat, rápido y económico).
 * Recibe el paso actual y, si el paciente está viendo un menú, sus opciones, para entender
 * respuestas como "la primera", "la del martes", "en la tarde" o "quiero hablar con alguien".
 *
 * Devuelve { intent, option, dateISO, period, time, reply } o null si no está disponible.
 */
export async function classifyPatientIntent(messageText, context = {}) {
  if (!config.deepseek.enabled || !messageText) {
    return null;
  }
  const { step = 'IDLE', options = [] } = typeof context === 'string' ? { step: context } : context;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 9000);

  const menuLines = options.length
    ? [
      '',
      'EL PACIENTE ESTÁ VIENDO ESTE MENÚ:',
      ...options.map((o, i) => `${i + 1}. ${o.title}${o.description ? ` (${o.description})` : ''}`),
      'Si su mensaje responde a este menú (aunque no escriba el número: "la primera", "la del martes", "en la tarde", "sí, confirmo", "no, mejor otro"), usa intent="CHOOSE_OPTION" y "option" con el número.',
    ]
    : [];

  try {
    const systemPrompt = [
      `Eres ${config.clinic.assistantName}, la asistente virtual de WhatsApp de "${config.clinic.name}" en Colombia (hablas en femenino). Ayudas a los pacientes a agendar, consultar, reprogramar y cancelar citas.`,
      'Responde SOLO con un JSON válido (sin markdown ni texto adicional) con esta estructura:',
      `{"intent":"${INTENTS}","option":null,"dateISO":null,"period":null,"time":null,"reply":""}`,
      '',
      'INTENCIONES:',
      '- BOOK: quiere agendar o pide disponibilidad. Si menciona un día, pon "dateISO" (YYYY-MM-DD, usa la tabla). Si menciona mañana/tarde como jornada, pon "period" ("morning"|"afternoon"). Si menciona una hora, pon "time" en 24h ("HH:mm").',
      '- NEXT_SLOTS: quiere la cita más pronto posible / lo más cercano.',
      '- MY_APPOINTMENT: quiere saber cuándo es su cita o ver sus citas.',
      '- ADVISOR: quiere hablar con una persona, asesor, alguien, recepción, secretaria, que lo llamen, o tiene un caso que el bot no puede resolver (quejas, resultados, autorizaciones, urgencias).',
      '- VIEW_CALENDAR: pide el enlace o calendario completo.',
      '- RESCHEDULE: quiere cambiar, mover o reprogramar su cita.',
      '- CANCEL: quiere cancelar o anular su cita.',
      '- CHOOSE_OPTION: elige una opción del menú que está viendo (ver abajo).',
      '- QUESTION: pregunta algo sobre el consultorio (dirección, horario, qué llevar, duración...). Responde en "reply".',
      '- GREETING: solo saluda.',
      '- OTHER: cualquier otra cosa. Responde en "reply" de forma breve y amable.',
      '',
      'REGLAS PARA "reply":',
      '- Español colombiano, cálido, máximo 2 frases cortas, sin markdown.',
      '- Usa SOLO los datos del consultorio de abajo. Nunca inventes precios, convenios, EPS, médicos, servicios ni horarios libres.',
      '- Si no sabes la respuesta, dilo con amabilidad y ofrece hablar con un asesor.',
      '- "dateISO" no puede ser anterior a HOY. Si dice "mañana" como día (no como jornada), es la fecha MAÑANA.',
      '',
      'DATOS DEL CONSULTORIO:',
      ...clinicFacts(),
      '',
      'FECHAS DE REFERENCIA:',
      ...dateReference(),
      '',
      `Paso actual de la conversación: ${step}.`,
      ...menuLines,
    ].join('\n');

    const res = await fetch(`${config.deepseek.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.deepseek.apiKey}`,
      },
      body: JSON.stringify({
        model: config.deepseek.model,
        temperature: 0.1,
        max_tokens: 220,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: String(messageText).slice(0, 500) },
        ],
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      return null;
    }

    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) return null;

    const parsed = JSON.parse(content);
    const option = Number.parseInt(parsed.option, 10);
    return {
      intent: String(parsed.intent || 'OTHER').toUpperCase(),
      option: Number.isInteger(option) && option >= 1 && option <= options.length ? option : null,
      dateISO: /^\d{4}-\d{2}-\d{2}$/.test(parsed.dateISO || '') ? parsed.dateISO : null,
      period: ['morning', 'afternoon'].includes(parsed.period) ? parsed.period : null,
      time: /^\d{1,2}:\d{2}$/.test(parsed.time || '') ? parsed.time.padStart(5, '0') : null,
      reply: typeof parsed.reply === 'string' ? parsed.reply.trim() : '',
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Interpreta una instrucción en lenguaje natural del gerente para bloquear/desbloquear
 * horarios en Google Calendar o actualizar reglas generales de atención.
 */
export async function parseAdminScheduleCommand(instructionText) {
  if (!config.deepseek.enabled || !instructionText) {
    return null;
  }

  const now = nowBogota();
  const live = getLiveScheduleConfig();

  // Tabla exacta de los próximos 14 días para que el modelo nunca calcule mal "el martes", "este viernes", etc.
  const calendarRef = [];
  for (let i = 0; i < 14; i++) {
    const d = now.plus({ days: i });
    const tag = i === 0 ? ' (HOY)' : i === 1 ? ' (MAÑANA)' : '';
    calendarRef.push(`${d.toISODate()} = ${formatDateLong(d)}${tag}`);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    const systemPrompt = [
      'Eres el asistente administrativo de agenda de un consultorio en Colombia (America/Bogota).',
      'Convierte la instrucción del administrador en un JSON válido (SOLO JSON, sin markdown).',
      '',
      'REFERENCIA EXACTA DE FECHAS:',
      ...calendarRef,
      '',
      'HORARIO ACTUAL DEL CONSULTORIO:',
      `- Mañana: ${live.morning.startStr} a ${live.morning.endStr}`,
      `- Tarde: ${live.afternoon.startStr} a ${live.afternoon.endStr}`,
      `- Duración cita: ${live.appointmentDurationMinutes} minutos`,
      `- Días laborales (0=Dom,1=Lun,2=Mar,3=Mié,4=Jue,5=Vie,6=Sáb): [${live.workingDays.join(',')}]`,
      '',
      'ESQUEMA DE RESPUESTA JSON:',
      '{',
      '  "action": "BLOCK" | "UNBLOCK" | "UPDATE_SCHEDULE" | "SHOW_STATUS" | "UNKNOWN",',
      '  "block": {',
      '    "dateISO": "YYYY-MM-DD",',
      '    "allDay": false,',
      '    "startTime": "HH:mm",',
      '    "endTime": "HH:mm",',
      '    "reason": "descripción corta, ej: Jornada mañana"',
      '  },',
      '  "unblock": {',
      '    "dateISO": "YYYY-MM-DD o null",',
      '    "period": "morning" | "afternoon" | "all"',
      '  },',
      '  "scheduleUpdate": {',
      '    "appointmentDurationMinutes": null,',
      '    "morningStart": null,',
      '    "morningEnd": null,',
      '    "afternoonStart": null,',
      '    "afternoonEnd": null,',
      '    "workingDays": null',
      '  },',
      '  "summary": "Resumen claro en español de la acción a confirmar"',
      '}',
      '',
      'REGLAS:',
      '- Si dice "el martes bloquea la jornada de la mañana", usa la fecha exacta del próximo martes de la tabla, allDay=false, startTime=horario inicio mañana actual, endTime=horario fin mañana actual.',
      '- Si dice "bloquea el viernes en la tarde", usa startTime/endTime de la jornada tarde actual.',
      '- Si dice "no atiendo el jueves" o "bloquea todo el viernes", usa allDay=true.',
      '- Si dice una hora puntual ("bloquea mañana de 2pm a 4pm"), usa formato 24h ("14:00" y "16:00"), allDay=false.',
      '- Si pide desbloquear/habilitar un bloqueo existente ("desbloquea el martes", "quita el bloqueo del viernes"), usa action="UNBLOCK".',
      '- Si pide cambiar reglas permanentes ("cambia duración a 60 min", "atiendo de 9 a 12 en la mañana", "no atiendas los sábados"), usa action="UPDATE_SCHEDULE" rellenando SOLO los campos que cambian (para workingDays, devuelve el array completo actualizado).',
      '- Si pregunta por el horario actual o bloqueos ("ver horario", "qué bloqueos hay"), usa action="SHOW_STATUS".',
      '- Si no se entiende, usa action="UNKNOWN" con una explicación breve en summary.',
    ].join('\n');

    const res = await fetch(`${config.deepseek.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.deepseek.apiKey}`,
      },
      body: JSON.stringify({
        model: config.deepseek.model,
        temperature: 0.1,
        max_tokens: 280,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: String(instructionText).slice(0, 500) },
        ],
      }),
      signal: controller.signal,
    });

    if (!res.ok) return null;
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) return null;

    return JSON.parse(content);
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

