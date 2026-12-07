const activeLocks = new Map();

/**
 * Ejecuta una función crítica con exclusión mutua por clave (ej. horario de cita)
 * para prevenir reservas simultáneas del mismo espacio.
 */
export async function withSlotLock(slotKey, fn) {
  const previous = activeLocks.get(slotKey) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });

  const chain = previous.then(() => current);
  activeLocks.set(slotKey, chain);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (activeLocks.get(slotKey) === chain) {
      activeLocks.delete(slotKey);
    }
  }
}
