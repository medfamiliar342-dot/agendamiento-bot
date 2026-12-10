import pino from 'pino';
import { config, validateConfig } from './config/env.js';
import { startQrServer } from './server/qrServer.js';
import { startWhatsAppClient, getConnectionState } from './whatsapp/client.js';
import { createMessageRouter, createOwnMessageHandler } from './whatsapp/messageRouter.js';
import { initSyncBotTracker } from './calendar/calendarSync.js';
import { startScheduledJobs } from './jobs/scheduler.js';
import { isAdminSecretUsable } from './flows/adminFlow.js';

const logger = pino({ level: config.whatsapp.logLevel || 'info' });

async function bootstrap() {
  const missing = validateConfig();
  if (missing.length > 0) {
    logger.warn({ missing }, 'Advertencia: faltan algunas variables en .env');
  }

  if (isAdminSecretUsable() && config.admin.adminPhones.length === 0) {
    logger.warn('ADMIN_PHONES está vacío: cualquier número con la clave puede entrar al Modo Administrador');
  }

  initSyncBotTracker();

  // 1. Servidor HTTP para Railway (/health y /qr protegido por token)
  startQrServer({ getConnectionState, logger });

  // 2. Cliente WhatsApp (Baileys)
  const onIncomingMessage = createMessageRouter({ logger });
  const onOwnMessage = createOwnMessageHandler({ logger });
  await startWhatsAppClient({ onIncomingMessage, onOwnMessage, logger });

  // 3. Tareas programadas (node-cron en America/Bogota)
  startScheduledJobs({ logger });

  logger.info(
    {
      clinic: config.clinic.name,
      timezone: config.timezone,
      deepseekEnabled: config.deepseek.enabled,
      deepseekModel: config.deepseek.model,
      audioTranscription: config.groq.enabled ? config.groq.whisperModel : 'desactivada',
      menuMode: config.whatsapp.menuMode,
    },
    'Bot de agendamiento inicializado'
  );
}

// Baileys a veces lanza errores internos sin capturar (p. ej. "bad-request" al reintentar
// descifrar un mensaje). No deben tumbar el bot: se registran y el proceso sigue.
process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason?.message || String(reason), stack: reason?.stack }, 'Promesa rechazada sin manejar (el bot sigue activo)');
});

bootstrap().catch((err) => {
  logger.fatal({ err: err?.message, stack: err?.stack }, 'Error fatal al iniciar el bot');
  process.exit(1);
});
