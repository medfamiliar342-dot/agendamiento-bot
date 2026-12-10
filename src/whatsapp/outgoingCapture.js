import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Registra los textos que el bot le envía a un chat mientras atiende un mensaje,
 * para poder repetirlos después como nota de voz (cuando el paciente habló por audio).
 */
const storage = new AsyncLocalStorage();

export function runCapturingOutgoing(jid, fn) {
  const store = { jid, texts: [] };
  return storage.run(store, async () => {
    await fn();
    return store.texts;
  });
}

export function recordOutgoingText(jid, text) {
  const store = storage.getStore();
  if (store && store.jid === jid && text) store.texts.push(String(text));
}
