# Bot de Agendamiento de Citas — WhatsApp (Baileys) + Google Calendar (Railway)

Bot modular en **Node.js** con **Baileys** integrado directamente con **Google Calendar API** como única fuente de verdad (sin base de datos externa ni interfaces web administrativas), listo para desplegar en **Railway** con vinculación de WhatsApp mediante una **página web protegida para escaneo de QR**.

---

## Características Principales

- **Saludo y flujo guiado de agendamiento** sin escritura manual de fechas u horas:
  - Pregunta inicial: *«¿Cuándo te gustaría asistir a tu consulta?»*
  - Opciones: **Próximas citas disponibles**, **Elegir una fecha**, **Buscar por jornada (mañana o tarde)** y **Ver calendario completo**.
- **Disponibilidad real en Google Calendar** respetando jornadas, duración de consulta, días laborales y bloqueos manuales (`America/Bogota`).
- **Prevención de reservas simultáneas y duplicadas** (mutex por horario + re-validación en vivo + detección de reservas hechas desde la página pública de Google Calendar).
- **Metadatos privados en el evento (`extendedProperties.private`)**: nombre del paciente, WhatsApp verificado, estado de la cita, estado del recordatorio y autorización de comunicaciones.
- **Recordatorios automáticos el día anterior (`node-cron`)** con 3 acciones que actualizan directamente Google Calendar: **Confirmar asistencia**, **Reprogramar cita** y **Cancelar cita**.
- **Sincronización incremental (`syncToken`)** para detectar nuevas reservas, cambios y cancelaciones realizadas directamente en Google Calendar.
- **Despliegue en Railway** con **Railway Volume** para persistir la sesión de WhatsApp y ruta `/qr` protegida por token para escanear el QR desde el navegador.

---

## Documentación del Proyecto

| Documento | Contenido |
| :--- | :--- |
| [01-arquitectura-y-flujo.md](./docs/01-arquitectura-y-flujo.md) | Arquitectura sin BD externa, estructura de carpetas, flujo conversacional, `extendedProperties.private` y manejo de recordatorios. |
| [02-google-calendar-setup.md](./docs/02-google-calendar-setup.md) | Creación de Service Account con permisos restringidos al calendario de citas, configuración de Google Booking Page y validación/extracción del teléfono. |
| [03-baileys-qr-y-railway.md](./docs/03-baileys-qr-y-railway.md) | Página web externa de QR protegida por token, Pairing Code opcional, Railway Volume persistente y compatibilidad de listas interactivas vs menú numerado. |
| [04-configuracion-y-cron.md](./docs/04-configuracion-y-cron.md) | Zona horaria `America/Bogota`, configuración de jornadas/horarios, jobs de `node-cron`, sincronización con `syncToken`, idempotencia y locks de concurrencia. |
| [.env.example](./.env.example) | Plantilla completa de variables de entorno para desarrollo local y Railway. |

---

## Stack Tecnológico Base (para la fase de construcción)

- **Runtime**: Node.js `>= 20 LTS`
- **WhatsApp**: `@whiskeysockets/baileys` + `pino`
- **Google Calendar**: `googleapis`
- **Fechas / Zona Horaria**: `luxon` (`America/Bogota`)
- **Tareas programadas**: `node-cron`
- **Servidor QR + Healthcheck**: `express` + `qrcode`
- **IA rápida (intención y conversación natural)**: DeepSeek API (`deepseek-chat`, compatible con OpenAI/fetch nativo)
- **Configuración**: `dotenv`

---

## Hoja de Ruta de Construcción Sugerida

1. **Fase 1 — Base + QR Web en Railway**: Inicializar `package.json`, servidor Express (`/health`, `/qr`), conexión Baileys con persistencia en `AUTH_STATE_DIR` y prueba de despliegue en Railway.
2. **Fase 2 — Google Calendar + Disponibilidad**: Conectar Service Account, cálculo de slots libres por jornada/fecha y creación de eventos con `extendedProperties.private` + `slotLock`.
3. **Fase 3 — Flujo Conversacional**: Implementar `menuAdapter.js` (listas interactivas / fallback numerado), saludo, las 4 opciones de agendamiento y enlace a página de reservas.
4. **Fase 4 — Sincronización y Recordatorios (`node-cron`)**: Implementar `syncJob` (`syncToken` + extracción/validación de teléfono en WhatsApp) y `reminderJob` (Confirmar / Reprogramar / Cancelar actualizando Google Calendar).

---

## Configuración Inicial Rápida

1. Revisa y completa tus credenciales locales en `.env` (basado en `.env.example`).
2. Sigue [docs/02-google-calendar-setup.md](./docs/02-google-calendar-setup.md) para obtener `GOOGLE_CALENDAR_ID`, `GOOGLE_SERVICE_ACCOUNT_JSON_BASE64` y `GOOGLE_BOOKING_PAGE_URL`.
3. Sigue [docs/03-baileys-qr-y-railway.md](./docs/03-baileys-qr-y-railway.md) para montar el Volume `/data` en Railway y vincular WhatsApp vía `/qr`.
