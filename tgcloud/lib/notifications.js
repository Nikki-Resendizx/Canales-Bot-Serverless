import { api, db } from 'sdk';
import { eq } from 'sdk/db';
import { notificationTopics, notificationState, notificationEvents } from '../schema.js';
import { sendWithFloodProtection } from './forwarding.js';

const WINDOW_MS = 5 * 60 * 1000;
const EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MAX_VISIBLE_EVENTS = 8;
const MAX_SUMMARY_LENGTH = 3800;

// Estos temas pueden recibir ráfagas normales de actividad. Se actualiza un mensaje
// resumen por ventana; los eventos completos se conservan en notification_events.
const AGGREGATED_TOPICS = new Set([
  'users', 'requests', 'reactions', 'publications', 'distribution', 'errors',
]);

const TOPIC_TITLES = {
  users: '👥 RESUMEN DE ACTIVIDAD DE USUARIOS',
  requests: '📥 RESUMEN DE SOLICITUDES DE INGRESO',
  reactions: '❤️ RESUMEN DE REACCIONES',
  publications: '📢 RESUMEN DE PUBLICACIONES',
  distribution: '🔀 RESUMEN DE DISTRIBUCIÓN',
  errors: '⚠️ RESUMEN DE ERRORES',
};

function makeWindowKey(topicKey, windowStart) {
  return String(topicKey) + ':' + String(windowStart);
}

function renderSummary(topicKey, count, events) {
  const title = TOPIC_TITLES[topicKey] || '📊 RESUMEN DE NOTIFICACIONES';
  const ordered = [...events].sort((a, b) => Number(a.createdAt) - Number(b.createdAt));
  const visible = ordered.slice(-MAX_VISIBLE_EVENTS);
  const lines = [title, 'Eventos acumulados: ' + count, ''];
  if (ordered.length > visible.length) {
    lines.push('Se muestran los ' + visible.length + ' eventos más recientes; el historial completo se conserva durante 30 días.', '');
  }
  for (const event of visible) {
    const body = String(event.body || '').trim().slice(0, 520);
    lines.push('• ' + body.replace(/\n/g, '\n  '), '');
  }
  let output = lines.join('\n').trim();
  if (output.length > MAX_SUMMARY_LENGTH) output = output.slice(0, MAX_SUMMARY_LENGTH - 35) + '\n… resumen recortado.';
  return output;
}

async function pruneOldEvents(now) {
  const states = await db.select().from(notificationState).all();
  if (!states.length || !states.some(row => now - Number(row.lastCleanupAt || 0) >= CLEANUP_INTERVAL_MS)) return;
  const cutoff = now - EVENT_RETENTION_MS;
  const rows = await db.select().from(notificationEvents).all();
  for (const row of rows) {
    if (Number(row.createdAt) < cutoff) {
      await db.delete(notificationEvents).where(eq(notificationEvents.eventKey, row.eventKey)).run();
    }
  }
  for (const row of states) {
    await db.update(notificationState).set({ lastCleanupAt: now })
      .where(eq(notificationState.topicKey, row.topicKey)).run();
  }
}

async function sendImmediate(destination, text, extra = {}) {
  const payload = {
    chat_id: Number(destination.chatId),
    message_thread_id: Number(destination.messageThreadId),
    text: String(text ?? ''),
    ...extra,
  };
  return sendWithFloodProtection(() => api.sendMessage(payload), {
    minIntervalMs: 1000,
    maxRetries: 2,
  });
}

async function sendAggregated(topicKey, destination, text, extra = {}) {
  const now = Date.now();
  const windowStart = Math.floor(now / WINDOW_MS) * WINDOW_MS;
  const windowKey = makeWindowKey(topicKey, windowStart);
  const existing = await db.select().from(notificationState)
    .where(eq(notificationState.topicKey, topicKey)).get();
  const previousUpdatedAt = Number(existing?.updatedAt || 0);
  const newWindow = !existing ||
    Number(existing.windowStart) !== windowStart ||
    Number(existing.chatId) !== Number(destination.chatId) ||
    Number(existing.messageThreadId) !== Number(destination.messageThreadId);

  if (newWindow) {
    await db.insert(notificationState).values({
      topicKey,
      windowStart,
      chatId: Number(destination.chatId),
      messageThreadId: Number(destination.messageThreadId),
      messageId: 0,
      eventCount: 1,
      updatedAt: now,
      lastCleanupAt: Number(existing?.lastCleanupAt || 0),
    }).onConflictDoUpdate({
      target: notificationState.topicKey,
      set: {
        windowStart,
        chatId: Number(destination.chatId),
        messageThreadId: Number(destination.messageThreadId),
        messageId: 0,
        eventCount: 1,
        updatedAt: now,
      },
    }).run();
  } else {
    await db.update(notificationState).set({
      eventCount: Number(existing.eventCount || 0) + 1,
      updatedAt: now,
    }).where(eq(notificationState.topicKey, topicKey)).run();
  }

  const eventKey = topicKey + ':' + now + ':' + Math.random().toString(36).slice(2, 10);
  await db.insert(notificationEvents).values({
    eventKey,
    windowKey,
    topicKey,
    body: String(text ?? '').slice(0, 3500),
    createdAt: now,
  }).run();

  await pruneOldEvents(now);

  let state = await db.select().from(notificationState)
    .where(eq(notificationState.topicKey, topicKey)).get();
  const events = await db.select().from(notificationEvents)
    .where(eq(notificationEvents.windowKey, windowKey)).all();
  const count = Math.max(Number(state?.eventCount || 0), events.length);
  const summary = renderSummary(topicKey, count, events);
  const telegramExtra = { ...extra };
  delete telegramExtra.aggregate;
  delete telegramExtra.forceImmediate;

  if (Number(state?.messageId) > 0) {
    try {
      await sendWithFloodProtection(() => api.editMessageText({
        chat_id: Number(destination.chatId),
        message_id: Number(state.messageId),
        text: summary,
        ...telegramExtra,
      }), { minIntervalMs: 1000, maxRetries: 2 });
      return true;
    } catch (error) {
      // Si el resumen no se puede editar, se publica uno nuevo abajo en
      // vez de dejar el tema mudo el resto de la ventana.
      console.log('No se pudo actualizar el resumen del tema; se publica uno nuevo', topicKey, String(error));
    }
  } else if (!newWindow && previousUpdatedAt > 0 && now - previousUpdatedAt < 15000) {
    // Otra actualización puede estar enviando el primer mensaje de esta ventana.
    return true;
  }

  try {
    const sent = await sendWithFloodProtection(() => api.sendMessage({
      chat_id: Number(destination.chatId),
      message_thread_id: Number(destination.messageThreadId),
      text: summary,
      ...telegramExtra,
    }), { minIntervalMs: 1000, maxRetries: 2 });

    await db.update(notificationState).set({
      messageId: Number(sent.result?.message_id || sent.message_id || 0),
      updatedAt: Date.now(),
    }).where(eq(notificationState.topicKey, topicKey)).run();

    // Vuelve a leer los eventos para incluir los que llegaron mientras se enviaba
    // el primer mensaje del resumen.
    state = await db.select().from(notificationState)
      .where(eq(notificationState.topicKey, topicKey)).get();
    const latestEvents = await db.select().from(notificationEvents)
      .where(eq(notificationEvents.windowKey, windowKey)).all();
    const latestSummary = renderSummary(topicKey,
      Math.max(Number(state?.eventCount || 0), latestEvents.length), latestEvents);
    if (latestSummary !== summary && Number(state?.messageId) > 0) {
      await api.editMessageText({
        chat_id: Number(destination.chatId),
        message_id: Number(state.messageId),
        text: latestSummary,
        ...telegramExtra,
      });
    }
    return true;
  } catch (error) {
    console.log('No se pudo publicar el resumen del tema', topicKey, String(error));
    // updatedAt en 0: el siguiente evento reintenta de inmediato en vez
    // de esperar a que venza la ventana de 5 minutos.
    try {
      await db.update(notificationState).set({ messageId: 0, updatedAt: 0 })
        .where(eq(notificationState.topicKey, topicKey)).run();
    } catch {}
    return false;
  }
}

export async function sendTopicNotification(topicKey, text, extra = {}) {
  const key = String(topicKey);
  try {
    const destination = await db.select().from(notificationTopics)
      .where(eq(notificationTopics.topicKey, key)).get();
    if (!destination || !Number.isSafeInteger(Number(destination.chatId)) ||
        !Number.isSafeInteger(Number(destination.messageThreadId)) ||
        Number(destination.messageThreadId) <= 0) {
      console.log('No existe destino configurado para el tema de notificaciones', key);
      return false;
    }

    if (AGGREGATED_TOPICS.has(key) && extra.aggregate !== false && extra.forceImmediate !== true && !extra.reply_markup) {
      return await sendAggregated(key, destination, text, extra);
    }
    const telegramExtra = { ...extra };
    delete telegramExtra.aggregate;
    delete telegramExtra.forceImmediate;
    await sendImmediate(destination, text, telegramExtra);
    return true;
  } catch (error) {
    console.log('No se pudo enviar notificación al tema', key, String(error));
    return false;
  }
}
