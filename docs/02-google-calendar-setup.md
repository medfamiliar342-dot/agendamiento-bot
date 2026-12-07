# 02. Configuración de Google Calendar API y Página de Reservas

Esta guía explica cómo conectar el bot con **Google Calendar API** usando permisos mínimos (restringidos exclusivamente al calendario de citas) y cómo validar la recuperación del número de teléfono desde la **Página de Reservas de Google Calendar**.

---

## 1. Crear un Calendario Exclusivo de Citas

Para cumplir con el principio de mínimo privilegio, **no uses el calendario personal principal**.

1. Abre [Google Calendar](https://calendar.google.com).
2. En el menú lateral izquierdo, haz clic en `+` junto a **Otros calendarios** → **Crear un calendario**.
3. Asigna un nombre (ej. `Citas Consultorio`) y selecciona zona horaria **(GMT-05:00) Hora estándar de Colombia - Bogotá** (`America/Bogota`).
4. Entra a **Configuración y uso compartido** de ese nuevo calendario.
5. En la sección **Integrar calendario**, copia el **ID del calendario** (formato `xxxx@group.calendar.google.com`).
6. Guárdalo en `.env` como `GOOGLE_CALENDAR_ID`.

---

## 2. Configurar Google Cloud y Cuenta de Servicio (Permisos Restringidos)

Usar una **Service Account** evita tokens OAuth de usuario que expiran o piden re-autenticación manual en un servidor Railway, y permite restringir el acceso **únicamente** al calendario compartido explícitamente con ella.

### Paso a paso
1. Ingresa a [Google Cloud Console](https://console.cloud.google.com) y crea un proyecto (ej. `bot-agendamiento-wsp`).
2. Ve a **APIs y servicios → Biblioteca**, busca **Google Calendar API** y haz clic en **Habilitar**.
3. Ve a **IAM y administración → Cuentas de servicio → Crear cuenta de servicio**:
   - Nombre: `bot-agendamiento-calendar`
   - No asignes roles globales de proyecto (deja el paso de permisos vacío).
4. Entra a la cuenta de servicio creada → pestaña **Claves** → **Agregar clave → Crear clave nueva → JSON**.
5. Se descargará un archivo `.json`. **Nunca lo subas a Git.**

### Restringir permisos al calendario de citas
1. Regresa a **Google Calendar → Configuración del calendario de citas → Compartir con personas o grupos específicos**.
2. Agrega el campo `client_email` del archivo JSON (ej. `bot-agendamiento@tu-proyecto.iam.gserviceaccount.com`).
3. Permiso: **Hacer cambios en eventos** (*Make changes to events*).
4. De este modo, el bot **solo puede leer y modificar ese calendario**, y no tiene acceso a ningún otro calendario ni servicio de tu cuenta de Google.

### Cargar credenciales en `.env` y Railway
Tienes dos formas soportadas:

**Opción A (Recomendada para Railway — Base64, evita errores con `\n`):**
Convierte el JSON descargado a Base64 en PowerShell:
```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("ruta\a\tu-service-account.json"))
```
Pega el resultado en la variable `GOOGLE_SERVICE_ACCOUNT_JSON_BASE64`.

**Opción B (Variables separadas):**
- `GOOGLE_SERVICE_ACCOUNT_EMAIL`: valor de `client_email`
- `GOOGLE_PRIVATE_KEY`: valor de `private_key` manteniendo los `\n` literales dentro de comillas dobles.

---

## 3. Configurar la Página de Reservas Pública (Google Appointment Schedules)

La opción **«Ver calendario completo»** del bot enviará el enlace público de reservas de Google Calendar (`GOOGLE_BOOKING_PAGE_URL`).

1. En Google Calendar, haz clic en **Crear → Horario de citas** (*Appointment schedule*).
2. Configura:
   - Duración de la cita (debe coincidir con `APPOINTMENT_DURATION_MINUTES`).
   - Disponibilidad por jornadas (debe coincidir con `MORNING_START/END` y `AFTERNOON_START/END`).
   - **Calendarios verificados para disponibilidad**: selecciona tu calendario de citas (`GOOGLE_CALENDAR_ID`).
   - **Calendario donde se guardan las reservas**: asegúrate de que las reservas se guarden en el mismo calendario (`GOOGLE_CALENDAR_ID`) o en el calendario compartido con la Service Account. *(Nota: En cuentas Google Workspace/personales, Google Appointment Schedules a veces guarda el evento en el calendario principal por defecto; verifica en la configuración del Appointment Schedule en qué calendario se crea el evento para compartir ese calendario exacto con la Service Account).*
3. En **Formulario de reserva** (*Booking form*):
   - Activa **Nombre**, **Apellido**, **Correo electrónico**.
   - **Agrega un campo personalizado OBLIGATORIO**: `Teléfono WhatsApp` (o activa el campo nativo `Número de teléfono` como **Obligatorio**).
   - Agrega opcionalmente una nota o casilla de autorización de comunicaciones por WhatsApp.
4. Copia el enlace público (`https://calendar.app.google/...`) y guárdalo en `GOOGLE_BOOKING_PAGE_URL`.

---

## 4. Validación y Recuperación del Teléfono desde la Página de Reservas

Cuando un paciente reserva mediante la **Página de Reservas de Google Calendar**, Google **no** rellena `extendedProperties.private`. En su lugar, Google coloca los datos del formulario en texto plano dentro del campo `event.description` (en español o inglés según el idioma de la cuenta).

### Ejemplo típico de `event.description` generado por Google Booking Page:
```text
Reservado por
María Fernanda Gómez
maria@ejemplo.com
+57 300 123 4567

Para cambiar esta cita...
```
o con campo personalizado:
```text
Teléfono WhatsApp: 300 123 4567
```

### Estrategia de extracción y validación (en `src/utils/phoneHelper.js`)

1. **Búsqueda en `event.description` (y `event.summary` como respaldo)**:
   - Primero buscar etiquetas explícitas (ej. `Teléfono|WhatsApp|Phone|Celular` seguidas de dígitos).
   - Si no hay etiqueta, buscar patrones telefónicos con Regex tolerante a espacios, guiones y paréntesis:
     ```js
     /(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)?\d{3}[\s.-]?\d{4}/g
     ```
   - Excluir números que correspondan a IDs de reunión de Google Meet o códigos postales.
2. **Normalización a formato Colombia / E.164**:
   - Eliminar todo carácter no numérico (`\D`).
   - Si tiene 10 dígitos y empieza por `3` (celular en Colombia), anteponer `DEFAULT_COUNTRY_CODE` (`57`) → `573001234567`.
   - Si ya empieza por `57` y tiene 12 dígitos, conservarlo.
3. **Verificación real en WhatsApp (obligatorio)**:
   - Consultar `const [result] = await sock.onWhatsApp(normalizedNumber)`.
   - Si `result?.exists === true`:
     - Guardar `whatsappJid = result.jid` y `whatsappNumber = normalizedNumber` en `extendedProperties.private`.
     - Marcar `source = "google_booking_page"`, `appointmentStatus = "PENDING"`, `reminderStatus = "PENDING"`.
     - Enviar mensaje de bienvenida/confirmación por WhatsApp (si `NOTIFY_EXTERNAL_BOOKINGS=true`) sin crear ningún evento duplicado.
   - Si no se encuentra teléfono o `exists === false`:
     - Registrar una advertencia en los logs y marcar en `extendedProperties.private`: `reminderStatus = "SKIPPED"` y `phoneValidationError = "NOT_FOUND_OR_INVALID"`, evitando reintentos infinitos en cada ciclo de sincronización.

---

## 5. Consideración Importante sobre `extendedProperties.private`

- `extendedProperties.private` es **privado por cliente/cuenta autenticada** en Google Calendar. Como la **Service Account** es siempre la misma identidad que crea, lee y actualiza los eventos desde el bot, el bot siempre podrá leer y escribir sus propias `extendedProperties.private` sobre cualquier evento del calendario (incluso eventos creados originalmente por Google Booking Page o manualmente por el médico).
- Los pacientes nunca verán estos metadatos en su invitación de calendario.
- Límites de Google Calendar API: hasta 300 propiedades privadas por evento y 1024 caracteres combinados por par clave-valor (nuestro esquema usa ~10 claves cortas, muy por debajo del límite).
