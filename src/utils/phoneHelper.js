import { config } from '../config/env.js';

export function normalizePhone(rawPhone) {
  if (!rawPhone) return null;
  let digits = String(rawPhone).replace(/\D/g, '');
  if (!digits) return null;

  // Quitar prefijo internacional 00 si existe
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }

  const cc = config.clinic.defaultCountryCode || '57';

  // Número colombiano móvil de 10 dígitos (ej. 3001234567) -> 573001234567
  if (digits.length === 10 && digits.startsWith('3')) {
    digits = `${cc}${digits}`;
  }

  if (digits.length < 10 || digits.length > 15) {
    return null;
  }

  return digits;
}

export function extractPhoneFromJid(jid) {
  if (!jid) return null;
  const str = String(jid);
  // Los identificadores @lid de WhatsApp no son números de teléfono reales
  if (str.endsWith('@lid')) return null;
  const userPart = str.split('@')[0].split(':')[0];
  return normalizePhone(userPart);
}

export function extractPhoneFromEventText(description = '', summary = '') {
  const text = `${description || ''}\n${summary || ''}`;
  if (!text.trim()) return null;

  // 1. Buscar junto a etiquetas comunes de Google Booking Page
  const labeledRegex = /(?:tel[eé]fono|whatsapp|celular|phone|m[oó]vil|contacto)[^0-9+]{0,15}(\+?\d[\d\s().-]{8,18}\d)/i;
  const labeledMatch = text.match(labeledRegex);
  if (labeledMatch?.[1]) {
    const normalized = normalizePhone(labeledMatch[1]);
    if (normalized) return normalized;
  }

  // 2. Fallback: buscar patrón telefónico general evitando enlaces o códigos largos
  const cleaned = text.replace(/https?:\/\/\S+/gi, ' ');
  const genericRegex = /(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)?\d{3}[\s.-]?\d{4}/g;
  const matches = cleaned.match(genericRegex) || [];
  for (const candidate of matches) {
    const normalized = normalizePhone(candidate);
    if (normalized) return normalized;
  }

  return null;
}

export function extractPatientNameFromEvent(event) {
  const priv = event?.extendedProperties?.private || {};
  if (priv.patientName) return priv.patientName;

  const desc = event?.description || '';
  // Formato típico de Google Booking Page: "Reservado por\nNombre Apellido\ncorreo@..."
  const bookedByMatch = desc.match(/(?:Reservado por|Booked by)\s*\r?\n([^\r\n]+)/i);
  if (bookedByMatch?.[1]) {
    return bookedByMatch[1].trim();
  }

  if (Array.isArray(event?.attendees)) {
    const attendee = event.attendees.find((a) => !a.self && (a.displayName || a.email));
    if (attendee?.displayName) return attendee.displayName.trim();
  }

  const summary = (event?.summary || '').replace(/^\[[^\]]+\]\s*/g, '').trim();
  const parenMatch = summary.match(/\(([^)]+)\)/);
  if (parenMatch?.[1]) return parenMatch[1].trim();

  return summary || 'Paciente';
}
