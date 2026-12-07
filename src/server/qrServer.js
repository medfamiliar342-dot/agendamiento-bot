import express from 'express';
import { config } from '../config/env.js';

function isAuthorized(req) {
  const token = req.query.token || req.headers['x-qr-token'];
  return Boolean(config.qr.authToken) && token === config.qr.authToken;
}

export function startQrServer({ getConnectionState, logger }) {
  const app = express();

  app.get('/health', (_req, res) => {
    const state = getConnectionState();
    res.status(200).json({
      ok: true,
      service: 'agendamiento-bot-whatsapp',
      clinic: config.clinic.name,
      whatsappStatus: state.status,
      timezone: config.timezone,
    });
  });

  app.get('/qr/status', (req, res) => {
    if (!config.qr.webEnabled) {
      return res.status(403).json({ error: 'Página QR deshabilitada (QR_WEB_ENABLED=false)' });
    }
    if (!isAuthorized(req)) {
      return res.status(401).json({ error: 'Token inválido o ausente' });
    }
    const state = getConnectionState();
    return res.json({
      status: state.status,
      qrDataUrl: state.qrDataUrl,
      pairingCode: state.pairingCode,
      connectedUser: state.connectedUser,
      updatedAt: state.updatedAt,
    });
  });

  app.get('/qr', (req, res) => {
    if (!config.qr.webEnabled) {
      return res.status(403).send('<h1>Página de QR deshabilitada</h1>');
    }
    if (!isAuthorized(req)) {
      return res.status(401).send('<h1>401 No autorizado</h1><p>Agrega ?token=TU_QR_AUTH_TOKEN en la URL.</p>');
    }

    const token = encodeURIComponent(String(req.query.token || ''));

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Vincular WhatsApp — ${config.clinic.name}</title>
  <style>
    * { box-sizing: border-box; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #0f172a; color: #f8fafc; padding: 20px; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 28px; max-width: 420px; width: 100%; text-align: center; box-shadow: 0 20px 50px rgba(0,0,0,.35); }
    h1 { margin: 0 0 6px; font-size: 1.35rem; }
    .sub { color: #94a3b8; font-size: .92rem; margin-bottom: 18px; }
    .badge { display: inline-block; padding: 6px 14px; border-radius: 999px; font-size: .85rem; font-weight: 600; margin-bottom: 18px; }
    .badge.qr { background: #f59e0b22; color: #fbbf24; border: 1px solid #f59e0b55; }
    .badge.connected { background: #10b98122; color: #34d399; border: 1px solid #10b98155; }
    .badge.connecting { background: #38bdf822; color: #38bdf8; border: 1px solid #38bdf855; }
    .qr-box { background: #ffffff; padding: 16px; border-radius: 12px; display: inline-flex; align-items: center; justify-content: center; min-width: 260px; min-height: 260px; }
    .qr-box img { width: 256px; height: 256px; display: block; }
    .placeholder { color: #475569; font-size: .95rem; padding: 12px; }
    .code { font-size: 2rem; letter-spacing: 4px; font-weight: 700; color: #0f172a; }
    .hint { margin-top: 16px; font-size: .84rem; color: #94a3b8; line-height: 1.45; }
  </style>
</head>
<body>
  <div class="card">
    <h1>WhatsApp Bot · ${config.clinic.name}</h1>
    <div class="sub">Vinculación de dispositivo (Baileys)</div>
    <div id="badge" class="badge connecting">Conectando...</div>
    <div class="qr-box" id="qrBox">
      <div class="placeholder">Generando código QR...</div>
    </div>
    <div class="hint" id="hint">Abre WhatsApp en tu teléfono → <b>Dispositivos vinculados</b> → <b>Vincular un dispositivo</b> y escanea el código. Esta página se actualiza sola cada 2.5 segundos.</div>
  </div>
  <script>
    const statusUrl = '/qr/status?token=${token}';
    async function refresh() {
      try {
        const res = await fetch(statusUrl, { cache: 'no-store' });
        const data = await res.json();
        const badge = document.getElementById('badge');
        const box = document.getElementById('qrBox');
        const hint = document.getElementById('hint');

        if (data.status === 'connected') {
          badge.className = 'badge connected';
          badge.textContent = '✅ WhatsApp Conectado';
          box.innerHTML = '<div class="placeholder" style="color:#059669;font-weight:600;">Sesión activa<br/>' + (data.connectedUser || '') + '</div>';
          hint.textContent = '¡Listo! Ya puedes escribirle al número de WhatsApp del bot para probar el agendamiento.';
        } else if (data.pairingCode) {
          badge.className = 'badge qr';
          badge.textContent = '🔢 Código de vinculación';
          box.innerHTML = '<div class="code">' + data.pairingCode + '</div>';
        } else if (data.qrDataUrl) {
          badge.className = 'badge qr';
          badge.textContent = '📷 Escanea este QR con WhatsApp';
          box.innerHTML = '<img src="' + data.qrDataUrl + '" alt="Código QR WhatsApp" />';
        } else {
          badge.className = 'badge connecting';
          badge.textContent = '⏳ Generando QR...';
          box.innerHTML = '<div class="placeholder">Esperando código QR de WhatsApp...</div>';
        }
      } catch (e) {
        console.error(e);
      }
    }
    refresh();
    setInterval(refresh, 2500);
  </script>
</body>
</html>`);
  });

  const server = app.listen(config.port, '0.0.0.0', () => {
    logger.info(
      { port: config.port },
      `Servidor HTTP activo en el puerto ${config.port}. Página del QR: /qr?token=<QR_AUTH_TOKEN>`
    );
  });

  return server;
}
