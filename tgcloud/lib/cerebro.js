// Espejo a Bot Cerebro (Control Bots) para bots tgcloud: sin webhook que
// interceptar, el bot copia cada mensaje entrante al Cerebro autenticado
// con la llave espejo que la Owner genera en Control Bots y pega aquí con
// /vincularcerebro <llave> (solo Owner, el mensaje se borra). La llave vive
// en KV; nunca en código. El espejo es no bloqueante: si falla, el bot
// responde igual y las plantillas/notificaciones de canales no se tocan.
// OJO tgcloud: fetch NO es global en el isolate; la única salida de red es
// sdk.fetch y hay que importarlo. Usar el fetch global (y setTimeout, que
// tampoco existe en el sandbox) rompió el handler de Stickers en 8fea748:
// el bot dejó de responder aunque el espejo iba en try/catch. Corregido en
// Stickers f978895; esta es la misma pieza adaptada a Canales (message y
// channel_post, que el Cerebro ya acepta en /api/espejo).
import { api, kv, fetch } from 'sdk';

const CEREBRO_ESPEJO = 'https://bot-cerebro.nikrezx5.workers.dev/api/espejo';
const KV_KEY = 'cerebro:mirror_key';
let memoryKey = null;
let mirrorOff = false; // /desvincular_cerebro: no recargar llave de KV
let keyLoadStarted = false;

export async function getMirrorKey() {
  if (mirrorOff) return null;
  if (memoryKey) return memoryKey;
  try {
    const v = await kv.get(KV_KEY);
    if (typeof v === 'string' && v) memoryKey = v;
  } catch { /* KV caído: sin espejo, el bot sigue */ }
  return memoryKey;
}

export async function linkCerebro(message, ownerId) {
  const chatId = message.chat.id;
  if (String(message.from?.id) !== String(ownerId)) {
    if (message.chat.type === 'private') {
      await api.sendMessage({ chat_id: chatId, text: '⛔ Vincular al Cerebro lo hace solo la Owner.' });
    }
    return;
  }
  const llave = String(message.text || '').trim().split(/\s+/)[1] || '';
  // Borrar el mensaje con la llave antes de responder.
  try { await api.deleteMessage({ chat_id: chatId, message_id: message.message_id }); } catch { /* sin permiso */ }
  if (!/^cbk_[A-Za-z0-9_-]{16,}$/.test(llave)) {
    await api.sendMessage({ chat_id: chatId,
      text: '⚠️ Llave no válida. Genera una en Bot Cerebro → Control Bots → tu bot → 🪞 Llave espejo tgcloud y mándame: /vincularcerebro <llave>' });
    return;
  }
  memoryKey = llave; mirrorOff = false;
  let guardada = true;
  try { await kv.set(KV_KEY, llave); } catch { guardada = false; }
  await api.sendMessage({ chat_id: chatId, text: guardada
    ? '🧠✅ Vinculado al Cerebro. Tus chats ya se espejan a Control Bots.'
    : '🧠⚠️ Llave aceptada en memoria, pero KV escritura está caído: repite /vincularcerebro cuando vuelva para que quede guardada.' });
}

// Copia no bloqueante del mensaje entrante. Nunca lanza.
// kind: 'message' (chat privado/grupo) o 'channel_post' (publicación de
// canal conectado); el Cerebro guarda ambos en el inbox de Control Bots.
function mirrorNow(message, kind = 'message') {
  (async () => {
    try {
      const llave = await getMirrorKey();
      if (!llave || !message?.chat) return;
      const { text, caption, photo, video, voice, audio, document, sticker,
        animation, video_note, location, contact, poll,
        sender_chat, author_signature, media_group_id } = message;
      const update = { [kind === 'channel_post' ? 'channel_post' : 'message']: {
        message_id: message.message_id, date: message.date,
        chat: message.chat, from: message.from,
        sender_chat, author_signature, media_group_id,
        text, caption, photo, video, voice, audio, document, sticker,
        animation, video_note, location, contact, poll
      } };
      // Sin timeout con setTimeout (no existe en tgcloud): es fire-and-forget,
      // el handler ya respondió o sigue sin esperarlo.
      const payload = { mirror_key: llave, update };
      await fetch(CEREBRO_ESPEJO, { method: 'POST',
        body: fetch.body?.json ? fetch.body.json(payload) : JSON.stringify(payload) });
    } catch { /* espejo caído: el bot responde igual */ }
  })();
}


// /desvincular_cerebro (solo Owner): borra la llave de KV y deja de espejar.
export async function unlinkCerebro(message, ownerId) {
  const chatId = message.chat.id;
  if (String(message.from?.id) !== String(ownerId)) {
    if (message.chat.type === 'private') {
      await api.sendMessage({ chat_id: chatId, text: '⛔ Desvincular del Cerebro lo hace solo la Owner.' });
    }
    return;
  }
  memoryKey = null; mirrorOff = true;
  let borrada = true;
  try { if (typeof kv.delete === 'function') await kv.delete(KV_KEY); else await kv.set(KV_KEY, null); }
  catch { try { await kv.set(KV_KEY, null); } catch { borrada = false; } }
  await api.sendMessage({ chat_id: chatId, text: borrada
    ? '🧠🔌 Desvinculado del Cerebro. Ya no se espejan tus chats.'
    : '🧠⚠️ Espejo apagado en memoria, pero KV escritura está caído: repite /desvincular_cerebro cuando vuelva.' });
}

// Espejo seguro: nunca toca KV ni red antes de que el bot responda.
// Solo espeja si la llave ya está en memoria; la carga de KV va en segundo
// plano una vez por isolate (el primer mensaje tras arranque puede no
// espejarse, pero el bot jamás se queda mudo por el Cerebro).
export function mirrorToCerebro(message, kind = 'message') {
  try {
    if (mirrorOff) return;
    if (!memoryKey) {
      if (!keyLoadStarted) { keyLoadStarted = true; getMirrorKey().catch(() => {}); }
      return;
    }
    mirrorNow(message, kind);
  } catch { /* espejo caído: el bot responde igual */ }
}
