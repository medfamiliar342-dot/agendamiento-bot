import cron from 'node-cron';
import { config } from '../config/env.js';
import { runReminderJob } from './reminderJob.js';
import { runSyncJob } from './syncJob.js';

export function startScheduledJobs({ logger }) {
  const tz = config.timezone || 'America/Bogota';

  if (cron.validate(config.cron.reminderSchedule)) {
    cron.schedule(
      config.cron.reminderSchedule,
      () => runReminderJob({ logger }),
      { timezone: tz }
    );
    logger.info({ schedule: config.cron.reminderSchedule, tz }, 'Cron de recordatorios programado');
  } else {
    logger.error({ schedule: config.cron.reminderSchedule }, 'Expresión REMINDER_CRON_SCHEDULE inválida');
  }

  if (cron.validate(config.cron.calendarSyncSchedule)) {
    cron.schedule(
      config.cron.calendarSyncSchedule,
      () => runSyncJob({ logger }),
      { timezone: tz }
    );
    logger.info({ schedule: config.cron.calendarSyncSchedule, tz }, 'Cron de sincronización Google Calendar programado');
  } else {
    logger.error({ schedule: config.cron.calendarSyncSchedule }, 'Expresión CALENDAR_SYNC_CRON_SCHEDULE inválida');
  }
}
