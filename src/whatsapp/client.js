import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import { Boom } from '@hapi/boom';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  downloadMediaMessage,
} from '@whiskeysockets/baileys';
import { config } from '../config/env.js';
import { recordOutgoingText } from './outgoingCapture.js';

let sock = null;
let reconnectTimer = null;
let reconnectAttempts = 0;

const connectionState = {
  status: 'connecting', // connecting | qr | connected | disconnected
  qrDataUrl: null,
  pairingCode: null,
  connectedUser: null,
  updatedAt: new Date().toISOString(),
};

export function getConnectionState() {
  return { ...connectionState };
}

export function getSocket() {
  return sock;
}

// ------------------------------------------------------------------------------
// Libreta de direcciones: número (@s.whatsapp.net) -> dirección real del chat (@lid)
// Los chats nuevos de WhatsApp usan identificadores @lid. Internamente usamos el número
// como clave (sesiones, perfil, Calendar), pero hay que RESPONDER a la dirección @lid:
// si se envía al número, el teléfono del paciente no puede descifrar ("Esperando mensaje").
// ------------------------------------------------------------------------------
const addressFile = path.join(path.dirname(config.whatsapp.authStateDir), 'chat-addresses.json');
let addressBook = null;
let addressWriteChain = Promise.resolve();

function loadAddressBook() {
  if (addressBook) return addressBook;
  try {
    addressBook = new Map(Object.entries(JSON.parse(fsSync.readFileSync(addressFile, 'utf8'))));
  } catch {
    addressBook = new Map();
  }
  return addressBook;
}

export function rememberChatAddress(canonicalJid, chatJid) {
  if (!canonicalJid || !chatJid || canonicalJid === chatJid) return;
  const book = loadAddressBook();
  if (book.get(canonicalJid) === chatJid) return;
  book.set(canonicalJid, chatJid);
  const snapshot = JSON.stringify(Object.fromEntries(book), null, 2);
  addressWriteChain = addressWriteChain
    .catch(() => {})
    .then(() => fs.writeFile(addressFile, snapshot, 'utf8'))
    .catch(() => {});
}

/** Dirección a la que realmente hay que enviar (la @lid del chat si la conocemos). */
export function resolveSendJid(jid) {
  return loadAddressBook().get(jid) || jid;
}

// Números ya consultados que no tienen @lid (para no preguntar a WhatsApp en cada envío)
const noLidCache = new Map();
const NO_LID_TTL_MS = 60 * 60 * 1000;

/**
 * Como resolveSendJid, pero si no conocemos la @lid de un número se la pregunta a WhatsApp.
 * Necesario para escribirle primero a un paciente (ej. recordatorios) cuando la libreta
 * de direcciones se perdió (reinicio sin Volume) o el paciente aún no le ha escrito al bot.
 */
export async function ensureSendJid(jid) {
  const known = resolveSendJid(jid);
  if (known !== jid) return known;
  if (!sock || !String(jid).endsWith('@s.whatsapp.net')) return jid;

  const checkedAt = noLidCache.get(jid);
  if (checkedAt && Date.now() - checkedAt < NO_LID_TTL_MS) return jid;

  try {
    const results = await sock.onWhatsApp(String(jid).split('@')[0]);
    const lid = results?.[0]?.lid ? String(results[0].lid) : null;
    if (lid) {
      const lidJid = lid.includes('@') ? lid : `${lid}@lid`;
      rememberChatAddress(jid, lidJid);
      return lidJid;
    }
  } catch {
    // si falla la consulta, se intenta con el número
  }
  noLidCache.set(jid, Date.now());
  return jid;
}

export async function sendText(jid, text) {
  if (!sock || connectionState.status !== 'connected') {
    throw new Error('WhatsApp no está conectado');
  }
  const sent = await sock.sendMessage(await ensureSendJid(jid), { text });
  recordOutgoingText(jid, text);
  return sent;
}

/** Envía una imagen (Buffer) con texto opcional debajo. */
export async function sendImage(jid, imageBuffer, caption = '') {
  if (!sock || connectionState.status !== 'connected') {
    throw new Error('WhatsApp no está conectado');
  }
  const sent = await sock.sendMessage(await ensureSendJid(jid), { image: imageBuffer, caption });
  recordOutgoingText(jid, caption);
  return sent;
}

/** Envía una nota de voz (Buffer OGG/Opus). */
export async function sendVoiceNote(jid, audioBuffer, seconds) {
  if (!sock || connectionState.status !== 'connected') {
    throw new Error('WhatsApp no está conectado');
  }
  return sock.sendMessage(await ensureSendJid(jid), {
    audio: audioBuffer,
    mimetype: 'audio/ogg; codecs=opus',
    ptt: true,
    seconds,
  });
}

/** Descarga el contenido (Buffer) de un mensaje multimedia, ej. una nota de voz. */
export async function downloadMessageMedia(msg, logger) {
  if (!sock) throw new Error('WhatsApp no está conectado');
  return downloadMediaMessage(
    msg,
    'buffer',
    {},
    { logger: logger?.child?.({ module: 'media' }), reuploadRequest: sock.updateMediaMessage }
  );
}

/** Muestra "grabando audio..." / "escribiendo..." mientras se procesa (no crítico). */
export async function sendPresence(jid, presence = 'composing') {
  try {
    await sock?.sendPresenceUpdate(presence, await ensureSendJid(jid));
  } catch {
    // ignorar
  }
}

export async function verifyWhatsAppNumber(phoneDigits) {
  if (!sock || connectionState.status !== 'connected') {
    return { exists: false, jid: null };
  }
  try {
    const results = await sock.onWhatsApp(phoneDigits);
    const first = Array.isArray(results) ? results[0] : null;
    if (first?.exists) {
      // WhatsApp también devuelve la dirección @lid del número: la guardamos para que
      // los mensajes que enviemos a este número se puedan descifrar en su teléfono
      const lid = first.lid ? String(first.lid) : null;
      if (lid) {
        rememberChatAddress(first.jid, lid.includes('@') ? lid : `${lid}@lid`);
      }
      return { exists: true, jid: first.jid, lid };
    }
    return { exists: false, jid: null };
  } catch {
    return { exists: false, jid: null };
  }
}

/** Borra para todos un mensaje enviado desde el número del bot (ej. el comando #pausa). */
export async function deleteOwnMessage(chatJid, key) {
  try {
    await sock?.sendMessage(chatJid, { delete: key });
  } catch {
    // no crítico
  }
}

/** Número canónico (@s.whatsapp.net) de un chat @lid, si lo conocemos. */
export function canonicalJid(chatJid) {
  if (!chatJid || !String(chatJid).endsWith('@lid')) return chatJid;
  for (const [pn, lid] of loadAddressBook()) {
    if (lid === chatJid) return pn;
  }
  return chatJid;
}

export async function startWhatsAppClient({ onIncomingMessage, onOwnMessage, logger }) {
  await fs.mkdir(config.whatsapp.authStateDir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(config.whatsapp.authStateDir);
  const { version } = await fetchLatestBaileysVersion();

  const baileysLogger = logger.child({ module: 'baileys' });
  baileysLogger.level = 'silent';

  sock = makeWASocket({
    version,
    auth: state,
    logger: baileysLogger,
    browser: Browsers.ubuntu('Chrome'),
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  sock.ev.on('creds.update', saveCreds);

  // Soporte opcional de Pairing Code si se configuró WHATSAPP_PAIRING_PHONE
  if (config.qr.pairingPhone && !state.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(config.qr.pairingPhone);
        connectionState.status = 'qr';
        connectionState.pairingCode = code;
        connectionState.updatedAt = new Date().toISOString();
        logger.info({ pairingCode: code }, 'Código de vinculación generado');
      } catch (err) {
        logger.error({ err: err?.message }, 'Error generando Pairing Code');
      }
    }, 3000);
  }

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      try {
        connectionState.status = 'qr';
        connectionState.qrDataUrl = await QRCode.toDataURL(qr, { margin: 2, width: 300 });
        connectionState.pairingCode = null;
        connectionState.updatedAt = new Date().toISOString();
        logger.info('Nuevo código QR generado y disponible en /qr');
      } catch (err) {
        logger.error({ err: err?.message }, 'Error convirtiendo QR a DataURL');
      }
    }

    if (connection === 'open') {
      reconnectAttempts = 0;
      connectionState.status = 'connected';
      connectionState.qrDataUrl = null;
      connectionState.pairingCode = null;
      connectionState.connectedUser = sock?.user?.id?.split(':')[0] || 'Conectado';
      connectionState.updatedAt = new Date().toISOString();
      logger.info({ user: connectionState.connectedUser }, '✅ WhatsApp conectado exitosamente');

      // Averiguar desde ya la dirección @lid del asesor para que sus avisos lleguen bien
      if (config.admin.advisorNotifyPhone) {
        verifyWhatsAppNumber(config.admin.advisorNotifyPhone)
          .then((r) => logger.info(
            { exists: r.exists, hasLid: Boolean(r.lid) },
            'Dirección de WhatsApp del asesor verificada'
          ))
          .catch(() => {});
      }
    }

    if (connection === 'close') {
      const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;

      connectionState.status = 'disconnected';
      connectionState.qrDataUrl = null;
      connectionState.updatedAt = new Date().toISOString();

      logger.warn({ statusCode, loggedOut }, 'Conexión de WhatsApp cerrada');

      if (loggedOut) {
        logger.warn('Sesión cerrada desde el teléfono. Limpiando credenciales para generar nuevo QR...');
        await fs.rm(config.whatsapp.authStateDir, { recursive: true, force: true });
        await fs.mkdir(config.whatsapp.authStateDir, { recursive: true });
      }

      const delayMs = Math.min(3000 * Math.pow(2, reconnectAttempts), 30000);
      reconnectAttempts += 1;

      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        startWhatsAppClient({ onIncomingMessage, onOwnMessage, logger }).catch((err) => {
          logger.error({ err: err?.message }, 'Error reconectando WhatsApp');
        });
      }, delayMs);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const msg of messages) {
      if (!msg?.message) continue;

      const remoteJid = msg.key.remoteJid;
      if (!remoteJid) continue;
      if (remoteJid === 'status@broadcast' || remoteJid.endsWith('@g.us') || remoteJid.endsWith('@newsletter')) {
        continue;
      }

      // Mensajes escritos desde el número del bot (teléfono o WhatsApp Web): solo se revisan
      // para los comandos de "tomar el control" (#pausa / #bot); nunca se responden.
      if (msg.key.fromMe) {
        if (typeof onOwnMessage === 'function') {
          try {
            await onOwnMessage(msg);
          } catch (err) {
            logger.error({ err: err?.message, remoteJid }, 'Error procesando mensaje propio');
          }
        }
        continue;
      }

      if (type !== 'notify') continue;

      try {
        await onIncomingMessage(msg);
      } catch (err) {
        logger.error({ err: err?.message, remoteJid }, 'Error procesando mensaje entrante');
      }
    }
  });

  return sock;
}
