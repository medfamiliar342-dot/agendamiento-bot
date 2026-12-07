import { config } from '../config/env.js';
import { getLiveScheduleConfig } from '../config/scheduleStore.js';
import { nowBogota, formatDateLong } from '../utils/dateHelper.js';

/**
 * Clasificador rápido y económico usando DeepSeek (deepseek-chat, sin razonamiento)
 * para entender mensajes naturales de pacientes sin inventar horarios ni citas.
 */
export async function classifyPatientIntent(messageText, currentStep = 'IDLE') {
  if (!config.deepseek.enabled || !messageText) {
    return null;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);

  try {
    const systemPrompt = [
      `Eres el clasificador de intenciones de WhatsApp de "${config.clinic.name}".`,
      'Responde SOLO con un JSON válido (sin markdown ni texto adicional) con esta estructura:',
      '{"intent":"GREETING|BOOK|NEXT_SLOTS|MY_APPOINTMENT|ADVISOR|VIEW_CALENDAR|CONFIRM|RESCHEDULE|CANCEL|OTHER","reply":"respuesta corta opcional si es OTHER o saludo"}',
      'Reglas:',
      '- Nunca inventes fechas, horarios ni precios.',
      '- Si el paciente quiere agendar, pedir cita o preguntar disponibilidad general -> intent="BOOK".',
      '- Si pide la próxima cita más cercana -> intent="NEXT_SLOTS".',
      '- Si pregunta cuándo es su cita, consultar/ver su cita -> intent="MY_APPOINTMENT".',
      '- Si pide hablar con un asesor, persona, humano o soporte -> intent="ADVISOR".',
      '- Si pide ver calendario completo o link -> intent="VIEW_CALENDAR".',
      '- Si confirma asistencia -> intent="CONFIRM".',
      '- Si quiere cambiar/mover/reprogramar su cita -> intent="RESCHEDULE".',
      '- Si quiere cancelar/desagendar su cita -> intent="CANCEL".',
      '- Si solo saluda (hola, buenos días, buenas tardes) -> intent="GREETING".',
      `- Estado actual del flujo del paciente: ${currentStep}.`,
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
        max_tokens: 140,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: String(messageText).slice(0, 400) },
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

    return JSON.parse(content);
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

