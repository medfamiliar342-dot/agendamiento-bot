# 01. Arquitectura y Flujo Conversacional

Este documento define la arquitectura técnica, la estructura modular del código y el flujo completo de agendamiento, recordatorios y sincronización usando **Baileys** y **Google Calendar** como única fuente de verdad (sin base de datos externa ni paneles web propios).

---

## 1. Principios de Arquitectura

1. **Google Calendar es la única fuente de verdad**: Almacena citas, bloqueos, disponibilidad, estado de confirmación, estado del recordatorio y metadatos del paciente (`extendedProperties.private`).
2. **Sin bases de datos adicionales**: El estado conversacional activo (en qué paso del menú está un paciente) vive únicamente en memoria RAM con expiración automática (`SESSION_TIMEOUT_MINUTES`).
3. **Sin interfaces web administrativas**: El único endpoint HTTP expuesto en Railway es:
   - `GET /health` (healthcheck de Railway).
   - `GET /qr?token=...` (página mínima protegida para escanear el QR de WhatsApp Web).
4. **Almacenamiento persistente mínimo (Railway Volume)**: Solo guarda la sesión de Baileys (`/data/auth_info`) y el puntero `syncToken` de Google Calendar (`/data/calendar-sync-state.json`).

---

## 2. Diagrama de Arquitectura

```mermaid
flowchart LR
    P["Paciente (WhatsApp)"] <-->|Mensajes| B["Bot Node.js + Baileys (Railway)"]
    A["Administrador"] -->|Escanea QR en navegador| Q["Pagina Web /qr (Express + Token)"]
    Q <--> B
    B <-->|Lectura / Escritura / Sync| G["Google Calendar API (Calendario de Citas)"]
    P -->|Reserva opcional| BP["Pagina Publica de Reservas Google"]
    BP --> G
    C["node-cron (America/Bogota)"] -->|Recordatorios y Sync| B
    B <-->|Sesion Auth + syncToken| V[("Railway Volume /data")]
```

---

## 3. Estructura Modular Sugerida del Proyecto

```text
agendamiento-bot/
├── .env                          # Variables locales (ignorado por Git)
├── .env.example                  # Plantilla de variables para local y Railway
├── .gitignore
├── package.json
├── README.md
├── docs/
│   ├── 01-arquitectura-y-flujo.md
│   ├── 02-google-calendar-setup.md
│   ├── 03-baileys-qr-y-railway.md
│   └── 04-configuracion-y-cron.md
└── src/
    ├── index.js                  # Punto de entrada: inicia Express, Baileys y Cron
    ├── config/
    │   └── env.js                # Carga y validación estricta de variables .env
    ├── server/
    │   └── qrServer.js           # Servidor HTTP mínimo (/health y /qr protegido)
    ├── whatsapp/
    │   ├── client.js             # Conexión Baileys, reconexión y persistencia auth
    │   ├── menuAdapter.js        # Envío de listas interactivas con fallback numerado
    │   └── messageRouter.js      # Recibe mensajes y los enruta al flujo correcto
    ├── calendar/
    │   ├── googleAuth.js         # Autenticación Service Account (permisos restringidos)
    │   ├── availability.js       # Cálculo de slots libres según jornadas y duración
    │   ├── appointments.js       # CRUD de citas, locks y extendedProperties.private
    │   └── calendarSync.js       # Detección incremental (syncToken) de cambios externos
    ├── flows/
    │   ├── sessionStore.js       # Estado temporal en memoria (Map con TTL)
    │   ├── bookingFlow.js        # Flujo de saludo y agendamiento de citas
    │   └── reminderFlow.js       # Manejo de respuestas a recordatorios
    ├── ai/
    │   └── deepseekClient.js     # Clasificación rápida de intención y saludo natural (deepseek-chat)
    ├── jobs/
    │   ├── scheduler.js          # Registro de tareas node-cron (America/Bogota)
    │   ├── reminderJob.js        # Envío automático de recordatorios del día anterior
    │   └── syncJob.js            # Ejecución periódica de sincronización con Google Calendar
    └── utils/
        ├── dateHelper.js         # Manejo de fechas/horas en America/Bogota (luxon/dayjs)
        ├── phoneHelper.js        # Normalización E.164 y extracción desde Google Booking
        └── slotLock.js           # Mutex en memoria para evitar reservas simultáneas
```

---

## 4. Flujo de Agendamiento de Citas

### 4.1 Saludo Inicial y Menú Principal
Cuando un paciente inicia conversación o solicita una cita:

1. El bot envía un **saludo breve** personalizado (`CLINIC_NAME`).
2. Pregunta explícitamente:
   > **«¿Cuándo te gustaría asistir a tu consulta?»**
3. Despliega las 4 opciones principales mediante lista interactiva de WhatsApp (o menú numerado):
   - **1. Citas más cercanas** *(muestra las 3 opciones más próximas disponibles en Google Calendar)*
   - **2. Ver disponibilidad** *(submenú: Elegir una fecha / Buscar por jornada mañana o tarde / Ver calendario completo)*
   - **3. Ver mi cita** *(consulta citas activas en Google Calendar con accesos rápidos a Reprogramar o Cancelar)*
   - **4. Hablar con un asesor** *(recibe una nota breve del paciente, envía notificación instantánea al WhatsApp configurado en `ADVISOR_NOTIFY_PHONE` y pausa el menú automático mientras el asesor atiende)*

### 4.2 Recorrido por Cada Opción

```mermaid
flowchart TD
    S["Saludo + ¿Cuándo te gustaría asistir a tu consulta?"] --> O1["1. Próximas citas disponibles"]
    S --> O2["2. Elegir una fecha"]
    S --> O3["3. Buscar por jornada"]
    S --> O4["4. Ver calendario completo"]

    O1 --> SL1["Consulta Google Calendar -> Lista de próximos N horarios libres"]
    O2 --> D1["Lista de próximos días hábiles con cupos reales"] --> SL2["Lista de horarios libres de ese día"]
    O3 --> J1["Elegir: 1) Mañana / 2) Tarde"] --> SL3["Lista de horarios libres en esa jornada"]
    O4 --> L1["Envía enlace público GOOGLE_BOOKING_PAGE_URL"]

    SL1 --> P1["Solicita nombre del paciente (si no está registrado) + autorización de comunicaciones"]
    SL2 --> P1
    SL3 --> P1

    P1 --> C1["Resumen de cita + Confirmación (Sí / Cambiar)"]
    C1 --> LOCK["Adquirir Lock del Slot + Re-verificar Google Calendar"]
    LOCK -->|Disponible| SAVE["Crear evento en Google Calendar con extendedProperties.private"]
    LOCK -->|Ocupado| RETRY["Informar que el horario acaba de ocuparse y ofrecer nuevos slots"]
    SAVE --> DONE["Confirmación enviada por WhatsApp"]
```

### 4.3 Reglas Clave de Interacción (Cero Escritura Libre de Fechas)
- **El paciente nunca debe escribir fechas ni horas manualmente**.
- En **Elegir una fecha**, el bot calcula los próximos días con al menos 1 horario libre dentro de `MAX_BOOKING_DAYS_AHEAD` y los muestra como lista seleccionable (ej. `Lunes 8 dic`, `Martes 9 dic`, `Miércoles 10 dic`, más una opción `Ver más fechas` si es necesario).
- En **Buscar por jornada**, el paciente selecciona `Mañana (08:00 - 12:00)` o `Tarde (14:00 - 18:00)` y el bot lista únicamente los espacios disponibles en esa franja.
- En **Ver calendario completo**, el bot envía `GOOGLE_BOOKING_PAGE_URL` e informa que, al completar la reserva en el enlace, recibirá confirmación y recordatorio por WhatsApp automáticamente.

---

## 5. Prevención de Reservas Duplicadas y Simultáneas

1. **Bloqueo en memoria (`slotLock.js`)**: Antes de crear una cita para el intervalo `[startISO, endISO]`, el bot adquiere un lock sobre la clave del horario. Si dos pacientes confirman el mismo horario al mismo segundo, el segundo espera unos milisegundos y luego falla limpiamente al detectar el espacio ocupado.
2. **Re-validación en vivo (Double-Check)**: Justo antes de llamar a `calendar.events.insert`, el bot consulta nuevamente `calendar.freebusy.query` o `calendar.events.list` para ese intervalo exacto.
3. **Prevención de duplicados del mismo paciente**:
   - Antes de crear un evento, se verifica si ya existe una cita activa (`appointmentStatus !== 'CANCELLED'`) para el mismo `whatsappNumber` en la misma fecha/hora (o una cita ya creada desde la página pública de Google).
   - Si el paciente reservó desde la página pública de Google Calendar, el job de sincronización detecta el evento existente y **actualiza (`patch`) sus `extendedProperties.private`** en lugar de crear un evento nuevo.

---

## 6. Esquema de `extendedProperties.private` en Google Calendar

Toda la información administrativa se guarda en `event.extendedProperties.private` (solo visible para la aplicación/API autenticada, nunca expuesta públicamente a otros usuarios).

> **Importante**: En la API de Google Calendar, todos los valores dentro de `extendedProperties.private` deben ser **strings** (`"true"`, `"false"`, etc.).

```json
{
  "extendedProperties": {
    "private": {
      "patientName": "María Fernanda Gómez",
      "whatsappNumber": "573001234567",
      "whatsappJid": "573001234567@s.whatsapp.net",
      "appointmentStatus": "PENDING",
      "reminderStatus": "PENDING",
      "reminderSentAt": "",
      "commsAuthorized": "true",
      "source": "whatsapp_bot",
      "createdByBot": "true",
      "lastUpdatedAt": "2026-12-06T16:30:00-05:00"
    }
  }
}
```

### Diccionario de Valores Permitidos

| Propiedad | Valores posibles | Descripción |
| :--- | :--- | :--- |
| `patientName` | String | Nombre completo del paciente |
| `whatsappNumber` | Dígitos E.164 sin `+` (ej. `573001234567`) | Número validado contra WhatsApp (`sock.onWhatsApp`) |
| `whatsappJid` | `<numero>@s.whatsapp.net` | JID exacto devuelto por Baileys para envío confiable |
| `appointmentStatus` | `PENDING`, `CONFIRMED`, `RESCHEDULED`, `CANCELLED` | Estado administrativo de la cita |
| `reminderStatus` | `PENDING`, `SENT`, `FAILED`, `SKIPPED` | Control de idempotencia para evitar recordatorios duplicados |
| `reminderSentAt` | ISO-8601 (`America/Bogota`) o vacío | Fecha/hora exacta de envío del recordatorio |
| `commsAuthorized` | `"true"` / `"false"` | Consentimiento del paciente para recibir recordatorios y avisos |
| `source` | `whatsapp_bot` / `google_booking_page` / `manual_calendar` | Origen de creación de la cita |

---

## 7. Flujo de Recordatorio del Día Anterior

El job `reminderJob.js` se ejecuta diariamente (por defecto a las `09:00 AM America/Bogota`) y busca todas las citas del **día siguiente** que cumplan:
- `appointmentStatus` sea `PENDING` o `CONFIRMED`
- `reminderStatus` sea distinto de `SENT`
- `commsAuthorized` sea `"true"`
- Tenga `whatsappJid` o `whatsappNumber` válido

### Mensaje y Opciones del Recordatorio
El bot envía el recordatorio con fecha, hora y lugar de la consulta, y despliega 3 opciones:

1. **Confirmar asistencia**
2. **Reprogramar cita**
3. **Cancelar cita**

### Actualización Directa en Google Calendar según Respuesta

| Respuesta del paciente | Acción directa en Google Calendar |
| :--- | :--- |
| **1. Confirmar asistencia** | `events.patch`: `appointmentStatus = "CONFIRMED"`, actualiza el título agregando prefijo `[CONFIRMADA]` (o cambia `colorId` a verde) y responde confirmando al paciente. |
| **2. Reprogramar cita** | Inicia el flujo de selección de nueva fecha/hora. Al confirmar el nuevo horario, mueve el evento existente con `events.patch` (`start`, `end`), establece `appointmentStatus = "RESCHEDULED"`, reinicia `reminderStatus = "PENDING"` (para recordar la nueva fecha) y libera el horario anterior automáticamente. |
| **3. Cancelar cita** | Pregunta confirmación rápida (`Sí, cancelar` / `No, mantener`). Al confirmar, actualiza `appointmentStatus = "CANCELLED"` y libera el espacio en Google Calendar (eliminando el evento con `events.delete` o marcando `transparency: "transparent"` y título `[CANCELADA]` según preferencia del consultorio; **recomendado: `events.delete` o `status: "cancelled"`** para liberar el horario inmediatamente en Google Booking Page). |

> **Nota sobre liberar cupo**: Para que la **Página de Reservas de Google Calendar** vuelva a mostrar ese horario como libre inmediatamente tras una cancelación, el evento debe cancelarse (`events.delete`) o marcarse con `transparency: "transparent"` (Disponible). Si prefieres conservar historial visual en el calendario, usar `transparency: "transparent"` + título `[CANCELADA] Nombre` + `colorId` gris mantiene el registro sin bloquear la disponibilidad.

---

## 8. Rol de DeepSeek (`deepseek-chat` — Rápido y Económico)

Usamos **`deepseek-chat`** (sin modo razonamiento, `temperature: 0.2`, `max_tokens` bajo y `fetch` nativo sin dependencias pesadas) únicamente para darle naturalidad y velocidad al bot sin perder determinismo:

- **Detección de intención**: Si un paciente escribe en texto libre (ej. *"hola buenas tardes quiero sacar una cita para mañana"*, *"uy no voy a poder ir"*, *"sí confirmo"*), `deepseek-chat` clasifica la intención (`BOOK`, `RESCHEDULE`, `CANCEL`, `CONFIRM`, `GREETING`, `OTHER`) y lo encamina al paso correcto del flujo.
- **Respuestas breves y cordiales**: Genera el saludo o responde dudas simples sin inventar horarios.
- **Regla de hierro**: La disponibilidad, creación, reprogramación y cancelación de citas **siempre** las ejecuta el código determinista contra **Google Calendar API**; DeepSeek nunca inventa fechas ni horarios.
- **Tolerancia a fallos**: Si DeepSeek tarda demasiado o no está disponible, el bot funciona normalmente con el menú numerado y palabras clave locales.

---

## 9. Modo Administrador por WhatsApp (`ADMIN_SECRET_KEY`)

Para que el administrador o doctor ajuste horarios y bloqueos directamente desde WhatsApp sin tocar código ni variables de Railway:

1. Al enviar la clave secreta configurada en `ADMIN_SECRET_KEY` (una palabra secreta que solo conozca el administrador), el bot abre el **Modo Administrador** (`src/flows/adminFlow.js`).
2. El administrador puede escribir en lenguaje natural (interpretado por `deepseek-chat` con referencia exacta del calendario en `America/Bogota`):
   - **Bloqueos puntuales**: *"El martes bloquea la jornada de la mañana"*, *"No atiendo el viernes todo el día"*, *"Bloquea mañana de 2pm a 4pm"* → crea un evento `[BLOQUEO]` en Google Calendar (`transparency: "opaque"`, `colorId: "11"`), ocultando ese espacio tanto en el bot como en la Página Pública de Reservas y avisando si ya existen citas agendadas en esa franja.
   - **Desbloqueos**: *"Desbloquea el martes en la mañana"* → elimina el bloqueo correspondiente en Google Calendar.
   - **Cambios permanentes de horario**: *"Cambia la duración de citas a 60 minutos"*, *"Jornada mañana de 9:00 a 12:00"*, *"No atiendas los sábados"* → se guardan inmediatamente en `SCHEDULE_CONFIG_FILE` (`/data/schedule-config.json` en Railway Volume) sin reiniciar el servidor.
3. Antes de aplicar cualquier cambio, el bot muestra un resumen claro para confirmar con **1**, y al escribir **`salir`** regresa al flujo normal de pacientes.


