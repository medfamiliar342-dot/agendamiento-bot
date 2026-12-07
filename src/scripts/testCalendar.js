import { validateConfig, config } from '../config/env.js';
import { getAvailableSlots } from '../calendar/availability.js';
import { formatSlotLabel } from '../utils/dateHelper.js';

async function main() {
  const missing = validateConfig();
  if (missing.length) {
    console.error('❌ Variables faltantes en .env:', missing.join(', '));
    process.exit(1);
  }

  console.log('🔎 Probando conexión con Google Calendar:', config.google.calendarId);
  const slots = await getAvailableSlots({ limit: 5 });
  console.log(`✅ Conexión exitosa. Próximos ${slots.length} espacios disponibles (${config.timezone}):`);
  for (const s of slots) {
    console.log(`   - ${formatSlotLabel(s.startISO)}`);
  }
}

main().catch((err) => {
  console.error('❌ Error conectando a Google Calendar:', err?.message || err);
  process.exit(1);
});
