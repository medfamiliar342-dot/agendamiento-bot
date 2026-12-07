import { getConnectionState, sendText, verifyWhatsAppNumber } from '../whatsapp/client.js';
import { runCalendarSync } from '../calendar/calendarSync.js';

export async function runSyncJob({ logger }) {
  if (getConnectionState().status !== 'connected') {
    return;
  }

  try {
    const result = await runCalendarSync({
      sendText,
      verifyWhatsAppNumber,
      logger,
    });
    if (result?.processed > 0) {
      logger.info({ processed: result.processed }, 'Cambios de Google Calendar sincronizados');
    }
  } catch (err) {
    logger.error({ err: err?.message }, 'Error en sincronización de Google Calendar');
  }
}
