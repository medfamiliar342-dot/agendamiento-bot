# 04. Configuración de Horarios, Zona Horaria, Cron y Sincronización

Este documento explica cómo configurar jornadas, duración de citas, zona horaria `America/Bogota`, recordatorios automáticos con `node-cron` y detección automática de cambios en Google Calendar sin base de datos adicional.

---

## 1. Zona Horaria (`America/Bogota`)

Toda operación de fechas debe ejecutarse explícitamente en `America/Bogota` (`UTC-5`, sin cambio de horario de verano):

1. **Nivel de entorno (Railway y local)**: `TZ=America/Bogota`.
2. **Librería recomendada**: Usar `luxon` (`DateTime.now().setZone('America/Bogota')`) o `dayjs` con plugins `utc` y `timezone`. Evitar depender de `new Date().getHours()` sin zona horaria explícita.
3. **Google Calendar API**: Enviar siempre `timeZone: 'America/Bogota'` tanto en las consultas (`timeMin`, `timeMax` con offset `-05:00`) como en la creación/actualización de eventos (`start.timeZone`, `end.timeZone`).
4. **node-cron**: Pasar explícitamente `{ timezone: 'America/Bogota' }` en cada `cron.schedule(...)`.

---

## 2. Configuración Dinámica de Jornadas, Duración y Horarios

Todas las reglas de atención son configurables desde `.env` sin modificar código:

| Variable | Ejemplo | Función |
| :--- | :--- | :--- |
| `APPOINTMENT_DURATION_MINUTES` | `30` | Duración exacta de cada slot reservable |
| `WORKING_DAYS` | `1,2,3,4,5,6` | Días laborales (`0=Dom` a `6=Sáb`) |
| `MORNING_START` / `MORNING_END` | `08:00` / `12:00` | Franja horaria de jornada mañana |
| `AFTERNOON_START` / `AFTERNOON_END` | `14:00` / `18:00` | Franja horaria de jornada tarde |
| `MIN_BOOKING_LEAD_MINUTES` | `60` | Evita que agenden una cita 5 minutos antes |
| `MAX_BOOKING_DAYS_AHEAD` | `30` | Horizonte máximo de búsqueda |
| `MAX_SLOTS_PER_LIST` | `8` | Límite de opciones por mensaje para no saturar el chat |

### Algoritmo de Disponibilidad Real (`src/calendar/availability.js`)
Para un rango de fechas solicitado:
1. Genera todos los bloques candidatos de `APPOINTMENT_DURATION_MINUTES` dentro de `MORNING_START..MORNING_END` y `AFTERNOON_START..AFTERNOON_END` para los días permitidos en `WORKING_DAYS`.
2. Descarta cualquier bloque cuyo inicio sea menor a `ahora + MIN_BOOKING_LEAD_MINUTES`.
3. Consulta Google Calendar (`calendar.events.list` con `singleEvents: true`, `timeMin`, `timeMax`).
4. Considera como **ocupado** todo evento cuya propiedad `status !== 'cancelled'` y `transparency !== 'transparent'` (esto respeta tanto citas de pacientes como bloqueos personales o festivos que el doctor cree en el calendario).
5. Elimina los slots candidatos que se solapen con cualquier evento ocupado (`slotStart < eventEnd && slotEnd > eventStart`).
6. Filtra por jornada (`morning` o `afternoon`) si el paciente eligió **Buscar por jornada**.

---

## 3. Recordatorios Automáticos (`node-cron`) e Idempotencia

### Programación
Por defecto `REMINDER_CRON_SCHEDULE=0 9 * * *` (todos los días a las **9:00 AM hora Bogotá**):

```js
cron.schedule(config.reminderCronSchedule, runReminderJob, {
  timezone: 'America/Bogota'
});
```

### Cómo Prevenir Recordatorios Duplicados
Incluso si el contenedor de Railway se reinicia o el cron se dispara dos veces por algún motivo:
1. El job calcula el rango exacto de **mañana** en `America/Bogota` (`00:00:00-05:00` a `23:59:59-05:00`).
2. Obtiene los eventos de ese día desde Google Calendar.
3. Filtra estrictamente:
   - `event.status !== 'cancelled'`
   - `privateProps.appointmentStatus` en `['PENDING', 'CONFIRMED', 'RESCHEDULED']`
   - `privateProps.reminderStatus !== 'SENT'`
   - `privateProps.commsAuthorized === 'true'`
   - `privateProps.whatsappJid` presente
4. **Orden seguro de escritura**:
   - Antes de enviar (o inmediatamente tras enviar con éxito), actualizar el evento en Google Calendar con `events.patch`:
     - `reminderStatus: 'SENT'`
     - `reminderSentAt: DateTime.now().setZone('America/Bogota').toISO()`
   - Usar un flag en memoria (`isReminderJobRunning`) para evitar ejecuciones superpuestas.
   - Si el envío falla (ej. WhatsApp desconectado temporalmente), marcar `reminderStatus: 'FAILED'` para poder reintentar o alertar en logs sin perder trazabilidad.

---

## 4. Detección Automática de Cambios en Google Calendar (`syncToken`)

Para detectar automáticamente **nuevas reservas** (desde Google Booking Page o creadas manualmente en Google Calendar), **modificaciones de hora/fecha** y **cancelaciones**, sin necesidad de webhooks complejos ni base de datos externa, la API de Google Calendar ofrece **Sincronización Incremental con `syncToken`**.

### ¿Cómo funciona `calendarSync.js` (cada 5 minutos)?

```mermaid
flowchart TD
    T["Cron cada 5 min (CALENDAR_SYNC_CRON_SCHEDULE)"] --> L["Leer syncToken de /data/calendar-sync-state.json"]
    L -->|Existe syncToken| INC["calendar.events.list({ calendarId, syncToken })"]
    L -->|Primera vez o HTTP 410| FULL["Sincronización inicial: guardar nextSyncToken sin notificar histórico"]
    INC --> LOOP["Procesar cada evento cambiado"]
    LOOP --> C1{"¿status === 'cancelled'?"}
    C1 -->|Sí| CAN["Notificar cancelación al paciente si tenía whatsappJid y no la canceló el propio bot"]
    C1 -->|No| C2{"¿Tiene source === 'whatsapp_bot'?"}
    C2 -->|No| NEW["Evento nuevo externo (Google Booking Page): extraer teléfono, validar en WhatsApp, hacer patch de extendedProperties.private y confirmar al paciente"]
    C2 -->|Sí| MOD["Verificar si cambió start/end respecto a último registro; si cambió externamente, notificar nueva fecha/hora y reiniciar reminderStatus='PENDING'"]
    LOOP --> SAVE["Guardar nuevo nextSyncToken en /data/calendar-sync-state.json"]
```

### Ventajas de `syncToken` frente a Webhooks en Railway
- No requiere renovar canales cada 7 días (`events.watch` caduca periódicamente).
- Si Railway se reinicia o hay un corte de red momentáneo, al volver el servicio procesa exactamente los cambios ocurridos durante la caída sin perder ningún evento.
- Consume una cuota mínima de la API de Google Calendar (1 llamada cada 5 minutos = ~288 llamadas/día frente al límite gratuito de 1.000.000/día).
- Solo necesita guardar un JSON pequeño en el mismo Volume de Railway (`/data/calendar-sync-state.json`):
  ```json
  {
    "syncToken": "CPDAl...",
    "lastSyncAt": "2026-12-06T16:35:00-05:00",
    "knownEvents": {
      "eventId123": {
        "start": "2026-12-08T09:00:00-05:00",
        "end": "2026-12-08T09:30:00-05:00",
        "status": "confirmed"
      }
    }
  }
  ```
  *(Guardar un mapa ligero `knownEvents` solo de citas futuras en ese archivo JSON permite detectar con 100% precisión cuándo una cita fue movida de hora o cancelada desde Google Calendar, evitando notificar cambios hechos por el propio bot).*

### Regla anti-bucle (Evitar notificaciones repetidas)
- Cuando el propio bot modifica un evento (confirmar, reprogramar, cancelar, enviar recordatorio), actualiza `lastUpdatedAt` y el caché de `knownEvents`.
- Cuando `syncJob` ve ese cambio, compara `start`/`end`/`status` y comprueba que ya está sincronizado, evitando enviar mensajes duplicados al paciente.
- Si Google devuelve error HTTP `410 Gone` (token expirado por inactividad prolongada), el bot reinicia el `syncToken` automáticamente haciendo un sync limpio.

---

## 5. Control de Concurrencia (`slotLock.js`)

Para prevenir que dos pacientes reserven exactamente el mismo espacio simultáneamente:
- Se mantiene un `Map` de promesas/locks en memoria indexado por la clave del slot (`YYYY-MM-DDTHH:mm`).
- Toda creación o reprogramación pasa por `withSlotLock(slotKey, async () => { ... })`:
  1. Verifica disponibilidad en tiempo real contra Google Calendar.
  2. Verifica que el paciente no tenga ya una cita duplicada en ese horario.
  3. Ejecuta `calendar.events.insert` o `calendar.events.patch`.
  4. Libera el lock en un bloque `finally`.
