import { DateTime } from 'luxon';
import { config } from '../config/env.js';
import {
  formatLiveScheduleSummary,
  updateLiveScheduleConfig,
} from '../config/scheduleStore.js';
import { sendText } from '../whatsapp/client.js';
import { sendMenu, resolveMenuSelection } from '../whatsapp/menuAdapter.js';
import { getSession, setSession, clearSession } from './sessionStore.js';
import { parseAdminScheduleCommand } from '../ai/deepseekClient.js';
import {
  createAdminBlock,
  listUpcomingAdminBlocks,
  deleteAdminBlocks,
} from '../calendar/appointments.js';
import { TZ, formatDateLong, formatTime12h, fromISO } from '../utils/dateHelper.js';

export function isAdminSecretUsable() {
  return Boolean(config.admin.secretKey);
}

export function isAdminSecretTrigger(text) {
  if (!isAdminSecretUsable()) return false;
  return String(text || '').trim() === config.admin.secretKey;
}

/**
 * Si ADMIN_PHONES está configurado, solo esos números pueden entrar al Modo Administrador.
 * Si está vacío, basta con la clave (se avisa en los logs al iniciar).
 */
export function isAdminPhoneAllowed(phoneNumber) {
  const allowed = config.admin.adminPhones;
  if (!allowed.length) return true;
  return Boolean(phoneNumber) && allowed.includes(phoneNumber);
}

function formatBlockLine(ev) {
  const reason = (ev.summary || '[BLOQUEO]').replace(/^\[BLOQUEO\]\s*/i, '');
  if (ev.start?.date) {
    const d = DateTime.fromISO(ev.start.date, { zone: TZ });
    return `• ${formatDateLong(d)} (Todo el día) — _${reason}_`;
  }
  const s = fromISO(ev.start.dateTime);
  const e = fromISO(ev.end.dateTime);
  return `• ${formatDateLong(s)} · ${formatTime12h(s)} – ${formatTime12h(e)} — _${reason}_`;
}

async function sendAdminStatus(jid) {
  const blocks = await listUpcomingAdminBlocks();
  const blocksText = blocks.length
    ? blocks.slice(0, 10).map(formatBlockLine).join('\n')
    : '_(Sin bloqueos próximos)_';

  await sendText(
    jid,
    `⚙️ *Configuración actual — ${config.clinic.name}*\n\n${formatLiveScheduleSummary()}\n\n🚫 *Bloqueos activos en Google Calendar:*\n${blocksText}`
  );
}

export async function enterAdminMode(jid) {
  setSession(jid, { step: 'ADMIN_PROMPT' });

  await sendText(
    jid,
    [
      `🔐 *Modo Administrador activado — ${config.clinic.name}*`,
      '',
      formatLiveScheduleSummary(),
      '',
      '✍️ *Escríbeme cómo deseas ajustar el horario.* Ejemplos:',
      '• _"El martes bloquea la jornada de la mañana"_',
      '• _"No atiendo el viernes todo el día"_',
      '• _"Bloquea mañana de 2pm a 4pm"_',
      '• _"Desbloquea el martes en la mañana"_',
      '• _"Cambia la duración de citas a 60 minutos"_',
      '• _"Cambia la jornada de la tarde de 2:00 a 5:00"_',
      '• _"Ver bloqueos"_',
      '',
      'Cuando termines, escribe *salir*.',
    ].join('\n')
  );
}

export async function handleAdminStep({ jid, text }) {
  const session = getSession(jid);
  if (!session || !String(session.step || '').startsWith('ADMIN_')) {
    return false;
  }

  const trimmed = String(text || '').trim();
  const lower = trimmed.toLowerCase();

  if (['salir', 'exit', 'cerrar', 'terminar'].includes(lower)) {
    clearSession(jid);
    await sendText(jid, '👋 Saliste del *Modo Administrador*. El bot vuelve a atender como flujo normal de pacientes.');
    return true;
  }

  // Confirmación de acción ya interpretada
  if (session.step === 'ADMIN_CONFIRM') {
    const selected = resolveMenuSelection(trimmed, session.options || []);
    const isApply = selected?.id === 'admin_apply' || /^(s[ií]|aplicar|confirmar|ok|dale)$/i.test(lower);
    const isRetry = selected?.id === 'admin_retry' || /^(no|corregir|cambiar)$/i.test(lower);
    const isExit = selected?.id === 'admin_exit';

    if (isExit) {
      clearSession(jid);
      await sendText(jid, '👋 Saliste del *Modo Administrador*.');
      return true;
    }

    if (isRetry) {
      setSession(jid, { step: 'ADMIN_PROMPT' });
      await sendText(jid, '👌 Dime nuevamente qué ajuste deseas hacer (o escribe *salir*).');
      return true;
    }

    if (!isApply) {
      await sendText(jid, 'Responde *1* para aplicar el ajuste, *2* para corregir o *3* para salir.');
      return true;
    }

    const cmd = session.pendingCommand;
    try {
      if (cmd.action === 'BLOCK' && cmd.block?.dateISO) {
        const { event, affectedAppointments } = await createAdminBlock(cmd.block);
        let msg = `✅ *Bloqueo aplicado en Google Calendar:*\n${formatBlockLine(event)}`;
        if (affectedAppointments.length > 0) {
          msg += `\n\n⚠️ *Atención:* Ya existen *${affectedAppointments.length}* cita(s) agendada(s) en esa franja (no se cancelaron automáticamente para que puedas gestionarlas):\n`;
          msg += affectedAppointments
            .slice(0, 5)
            .map((a) => `• ${a.summary || 'Cita'} (${a.start?.dateTime ? formatTime12h(fromISO(a.start.dateTime)) : 'todo el día'})`)
            .join('\n');
        }
        msg += '\n\n¿Deseas hacer otro ajuste? Escríbelo ahora o responde *salir*.';
        setSession(jid, { step: 'ADMIN_PROMPT' });
        await sendText(jid, msg);
        return true;
      }

      if (cmd.action === 'UNBLOCK') {
        const deleted = await deleteAdminBlocks(cmd.unblock || {});
        setSession(jid, { step: 'ADMIN_PROMPT' });
        if (deleted.length === 0) {
          await sendText(
            jid,
            'ℹ️ No encontré bloqueos administrativos en Google Calendar que coincidan con esa fecha/jornada.\n\nEscribe otro ajuste, *ver bloqueos* o *salir*.'
          );
        } else {
          await sendText(
            jid,
            `✅ *Se eliminaron ${deleted.length} bloqueo(s) en Google Calendar:*\n${deleted.map(formatBlockLine).join('\n')}\n\nEse horario ya quedó disponible nuevamente. ¿Algo más o *salir*?`
          );
        }
        return true;
      }

      if (cmd.action === 'UPDATE_SCHEDULE' && cmd.scheduleUpdate) {
        await updateLiveScheduleConfig(cmd.scheduleUpdate);
        setSession(jid, { step: 'ADMIN_PROMPT' });
        await sendText(
          jid,
          `✅ *Horario general actualizado de inmediato:*\n\n${formatLiveScheduleSummary()}\n\n¿Deseas hacer otro ajuste o escribir *salir*?`
        );
        return true;
      }
    } catch (err) {
      setSession(jid, { step: 'ADMIN_PROMPT' });
      await sendText(
        jid,
        `❌ No pude aplicar el ajuste: ${err?.message || 'Error inesperado'}.\n\nIntenta escribirlo de otra forma o responde *salir*.`
      );
      return true;
    }
  }

  // Modo ADMIN_PROMPT: interpretar instrucción natural
  if (/^(ver|estado|bloqueos|ver bloqueos|horario|horarios)$/i.test(lower)) {
    await sendAdminStatus(jid);
    await sendText(jid, '✍️ Escribe otro ajuste si lo necesitas, o *salir* para volver al modo normal.');
    return true;
  }

  const parsed = await parseAdminScheduleCommand(trimmed);
  if (!parsed || parsed.action === 'UNKNOWN') {
    await sendText(
      jid,
      `🤔 No logré entender bien el ajuste${parsed?.summary ? ` (${parsed.summary})` : ''}.\n\nPrueba con algo como:\n• _"El martes bloquea la jornada de la mañana"_\n• _"Bloquea el viernes todo el día"_\n• _"Desbloquea el martes"_\n• _"Cambia la duración a 60 minutos"_\n• O escribe *salir*.`
    );
    return true;
  }

  if (parsed.action === 'SHOW_STATUS') {
    await sendAdminStatus(jid);
    await sendText(jid, '✍️ Escribe el ajuste que deseas aplicar o *salir*.');
    return true;
  }

  // Construir vista previa clara antes de modificar Google Calendar / configuración
  let detailLine = parsed.summary || 'Aplicar ajuste solicitado';
  if (parsed.action === 'BLOCK' && parsed.block?.dateISO) {
    const dt = DateTime.fromISO(parsed.block.dateISO, { zone: TZ });
    const dateLabel = dt.isValid ? formatDateLong(dt) : parsed.block.dateISO;
    const rangeLabel = parsed.block.allDay
      ? 'Todo el día'
      : `${parsed.block.startTime} a ${parsed.block.endTime}`;
    detailLine = `🚫 *Bloquear en Google Calendar:*\n📅 ${dateLabel}\n🕒 ${rangeLabel}\n🏷️ Motivo: ${parsed.block.reason || 'Bloqueo de horario'}`;
  } else if (parsed.action === 'UNBLOCK') {
    const d = parsed.unblock?.dateISO
      ? formatDateLong(DateTime.fromISO(parsed.unblock.dateISO, { zone: TZ }))
      : 'próximos bloqueos';
    const p = parsed.unblock?.period === 'morning'
      ? ' (jornada mañana)'
      : parsed.unblock?.period === 'afternoon'
        ? ' (jornada tarde)'
        : '';
    detailLine = `🔓 *Desbloquear en Google Calendar:*\n📅 ${d}${p}`;
  } else if (parsed.action === 'UPDATE_SCHEDULE') {
    detailLine = `⚙️ *Actualizar horario general:*\n${parsed.summary}`;
  }

  const options = [
    { id: 'admin_apply', title: 'Sí, aplicar ajuste' },
    { id: 'admin_retry', title: 'No, escribir otro ajuste' },
    { id: 'admin_exit', title: 'Salir del modo administrador' },
  ];

  setSession(jid, {
    step: 'ADMIN_CONFIRM',
    pendingCommand: parsed,
    options,
  });

  await sendMenu(jid, {
    header: '📋 *Confirmar ajuste de administrador*',
    body: detailLine,
    buttonText: 'Confirmar ajuste',
    options,
    footer: 'Responde 1 para aplicar, 2 para corregir o 3 para salir.',
  });

  return true;
}
