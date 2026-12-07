# 03. Baileys, Página Web de QR y Despliegue en Railway

Este documento detalla cómo vincular WhatsApp Web usando **Baileys** en un servidor **Railway** (donde no se puede escanear un QR ASCII en consola de forma fiable), cómo persistir la sesión de manera segura y cómo manejar la compatibilidad de listas interactivas.

---

## 1. ¿Por qué se necesita una Página Web Externa para el QR en Railway?

En Railway los logs se transmiten por flujo de texto web:
- Los saltos de línea, anchos variables y timestamps rompen los códigos QR en ASCII generados por `qrcode-terminal`.
- Además, el código QR de WhatsApp expira cada ~20-40 segundos y Baileys emite uno nuevo automáticamente.

### Solución recomendada: Endpoint HTTP protegido (`/qr`)
El mismo proceso Node.js levanta un servidor HTTP ultraligero (con **Express** o el módulo nativo `http`) en el `PORT` asignado por Railway:

| Ruta | Propósito | Seguridad |
| :--- | :--- | :--- |
| `GET /health` | Healthcheck de Railway (devuelve `200 OK` y estado de conexión sin datos sensibles) | Público (sin exponer QR ni teléfonos) |
| `GET /qr?token=<QR_AUTH_TOKEN>` | Página HTML minimalista que muestra el código QR como imagen real (`qrcode.toDataURL`) y se auto-refresca cada 3 segundos | Protegido por `QR_AUTH_TOKEN` y apagable con `QR_WEB_ENABLED=false` |
| `GET /qr/status?token=<QR_AUTH_TOKEN>` | JSON con `{ status: "qr" \| "connected" \| "connecting", qrDataUrl }` consumido por el script de la página `/qr` | Protegido por `QR_AUTH_TOKEN` |

### Flujo de Vinculación en Railway
1. Despliegas el bot en Railway y generas un dominio público (ej. `https://tu-bot.up.railway.app`).
2. Abres en tu navegador: `https://tu-bot.up.railway.app/qr?token=TU_QR_AUTH_TOKEN`.
3. En WhatsApp del teléfono del consultorio: **Dispositivos vinculados → Vincular un dispositivo** y escaneas el QR en pantalla.
4. La página cambia automáticamente a **"WhatsApp Conectado"** y limpia el QR de memoria.
5. *(Opcional recomendado)* Una vez vinculado, puedes poner `QR_WEB_ENABLED=false` en Railway (o dejar el token largo). Si alguna vez se cierra sesión, vuelves a activarlo.

> **Alternativa sin cámara (Pairing Code)**: Baileys también soporta vinculación por código de 8 dígitos (`sock.requestPairingCode(phone)`). Si configuras `WHATSAPP_PAIRING_PHONE=573001234567`, la misma página `/qr` puede mostrar el código numérico en lugar de la imagen QR.

---

## 2. Almacenamiento Persistente de Sesión en Railway (Volumes)

Por defecto, el sistema de archivos de un contenedor en Railway es **efímero**: cada redeploy o reinicio borra los archivos locales, lo que obligaría a escanear el QR nuevamente cada vez.

### Configuración obligatoria de Railway Volume
1. En tu proyecto de Railway, abre el servicio del bot.
2. Ve a la pestaña **Volumes** (o clic derecho en el canvas → **Add Volume**).
3. Asocia el volumen a tu servicio con el punto de montaje (Mount Path):
   ```text
   /data
   ```
4. En la pestaña **Variables** del servicio, configura:
   ```env
   AUTH_STATE_DIR=/data/auth_info
   SYNC_STATE_FILE=/data/calendar-sync-state.json
   TZ=America/Bogota
   ```
5. Al iniciar Baileys, `useMultiFileAuthState(process.env.AUTH_STATE_DIR)` guardará las llaves y credenciales de WhatsApp dentro de `/data/auth_info`, sobreviviendo a reinicios y nuevos despliegues.

### Buenas prácticas de seguridad y estabilidad en Baileys
- **Reconexión automática**:
  - Si `connection === 'close'` y el código de error es diferente a `DisconnectReason.loggedOut` (`401`), reconectar automáticamente con backoff exponencial (ej. 3s, 6s, 15s).
  - Si el error es `DisconnectReason.loggedOut` (`401`), limpiar el contenido de `AUTH_STATE_DIR` y volver a generar QR en `/qr`.
- **Single replica en Railway**: Asegúrate de que el servicio en Railway tenga **exactamente 1 réplica (instance)**; dos instancias conectadas simultáneamente con la misma sesión provocarán desconexiones en bucle (`Stream Errored (conflict)`).
- **Versión de Node.js**: Usar **Node.js 20 LTS** o superior (declarado en `package.json` → `"engines": { "node": ">=20.0.0" }`).

---

## 3. Compatibilidad de Listas Interactivas en Baileys y Alternativa Numerada

Este es uno de los puntos técnicos más importantes al trabajar con Baileys (WhatsApp Web no oficial):

### Realidad técnica actual
- Los mensajes legacy `listMessage` y `buttonsMessage` fueron deprecados/restringidos por WhatsApp en clientes Web/móviles estándar cuando provienen de sesiones no oficiales (Baileys).
- Aunque existen payloads avanzados (`interactiveMessage` / `nativeFlowMessage` o `poll`), su renderizado varía según la versión de WhatsApp en **Android, iOS y WhatsApp Web/Desktop** (en algunos dispositivos el mensaje llega vacío, muestra *"Actualiza tu versión de WhatsApp"* o no muestra el botón desplegable).

### Estrategia Recomendada: Patrón `menuAdapter.js` con Fallback Automático

Diseña un adaptador centralizado para todos los menús (menú inicial, lista de fechas, lista de horarios y recordatorio) controlado por `WHATSAPP_MENU_MODE`:

1. **Modo `numbered` (Recomendado para producción inicial)**:
   - Envía mensajes claros y formateados con opciones numeradas (`1`, `2`, `3`, `4`...):
     ```text
     👋 ¡Hola! Bienvenido a *Consultorio Ejemplo*.

     ¿Cuándo te gustaría asistir a tu consulta?
     Responde con el número de tu opción:

     1️⃣ Próximas citas disponibles
     2️⃣ Elegir una fecha
     3️⃣ Buscar por jornada (mañana o tarde)
     4️⃣ Ver calendario completo
     ```
   - Funciona al **100%** en Android, iOS, WhatsApp Web, WhatsApp Business y relojes inteligentes, sin riesgo de mensajes en blanco ni bloqueos de cuenta.
   - El router acepta tanto el número (`1`) como el texto aproximado (`próximas`, `mañana`, `confirmar`).

2. **Modo `interactive` / `auto` (Verificación controlada)**:
   - Intenta enviar el mensaje interactivo (o encuesta `poll` nativa, que sí tiene alta compatibilidad en Baileys para elegir 1 opción).
   - Si Baileys lanza error o no recibe ACK válido, hace fallback inmediato al formato numerado.

### Checklist de Verificación antes de activar listas interactivas en producción
Si decides probar `WHATSAPP_MENU_MODE=interactive` con tu versión específica de `@whiskeysockets/baileys`, valida manualmente en estos 3 clientes antes de habilitarlo:
- [ ] WhatsApp en **Android** (última versión)
- [ ] WhatsApp en **iOS / iPhone** (última versión — suele ser el cliente más estricto)
- [ ] **WhatsApp Web / Desktop**

Si alguno de los tres no renderiza la lista correctamente, mantén `WHATSAPP_MENU_MODE=numbered` (o usa `poll` nativo únicamente si verificas la recepción de `messages.update` para votos desencriptados en tu versión de Baileys).

---

## 4. Checklist Rápido de Despliegue en Railway

1. Subir repositorio a GitHub (verificando que `.env` y `data/` estén en `.gitignore`).
2. Crear nuevo proyecto en Railway → **Deploy from GitHub repo**.
3. Agregar **Volume** montado en `/data`.
4. Configurar todas las variables de `.env.example` en Railway **Variables** (especialmente `TZ=America/Bogota`, `AUTH_STATE_DIR=/data/auth_info`, `QR_AUTH_TOKEN` y `GOOGLE_SERVICE_ACCOUNT_JSON_BASE64`).
5. Configurar Healthcheck Path en Railway Settings: `/health`.
6. Generar dominio público en **Networking → Public Networking**.
7. Abrir `https://<tu-dominio>/qr?token=<tu-token>` y escanear el código QR.
