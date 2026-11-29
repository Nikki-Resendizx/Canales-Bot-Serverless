import { api, db } from 'sdk';
import { eq } from 'sdk/db';
import {
  admins, captchaSessions, channels, channelSettings, channelRoutes,
  templates, globalBans, publications, purchases, reactionReports, botTexts, joinRequests, filterConfigs, filterRejections, routeForwardSettings,
  knownUsers, postAlertKeys, filterSeenContent, filterDeliveryEvents, recipientLists, recipientListItems, recipientListSettings, scheduledPublications, scheduledPublicationTargets, repeatJobs,
} from '../schema.js';

import { defaultFilterConfig, mergeFilterConfigs } from '../lib/message_filters.js';
import { sendTopicNotification } from '../lib/notifications.js';

const OWNER_ID = 8424447837;
const NAV_DEFAULTS = {
  panel_title: '⚙️ PANEL DE ADMINISTRACIÓN',
  panel_description: 'Selecciona una sección:',
  channels: '📢 CANALES', welcome: '👋 BIENVENIDA', captcha: '🛡️ CAPTCHA', hashtags: '#️⃣ HASHTAGS',
  blacklist: '🚫 BANEO GLOBAL', routes: '🔀 DISTRIBUCIÓN', templates: '📝 PLANTILLAS',
  rules: '⚙️ REGLAS AUTOMÁTICAS', testmode: '🧪 MODO DE PRUEBA',
  publications: '💰 PUBLICACIONES', buttons: '🔘 BOTONES', formats: '🎨 FORMATOS',
  reactions: '🔔 REACCIONES', stars: '⭐ PREMIUM / ESTRELLAS', admins: '👥 ADMINISTRADORES',
  stats: '📊 ESTADÍSTICAS', settings: '⚙️ CONFIGURACIÓN', close: '❌ CERRAR', navigation: '🧭 NAVEGACIÓN',
  requests: '📥 SOLICITUDES DE INGRESO', filters: '🔏 FILTROS', scheduled: '🗓️ PROGRAMACIONES', recipientlists: '📋 LISTAS DE DESTINOS', userbot: '🔐 USERBOT MTProto', back: '🔙 VOLVER',
};
async function navText(key) {
  // El menú principal debe poder abrirse incluso si la migración de bot_texts aún no terminó.
  try {
    const row = await db.select().from(botTexts).where(eq(botTexts.textKey, key)).get();
    return String(row?.body ?? NAV_DEFAULTS[key] ?? key);
  } catch (error) {
    console.log('No se pudieron leer los textos de navegación; se usarán valores predeterminados', String(error));
    return NAV_DEFAULTS[key] || key;
  }
}
async function buildMainMenu() {
  const keys = [
    ['channels', 'templates', 'hashtags'],
    ['buttons', 'formats', 'rules'],
    ['filters', 'welcome', 'captcha'],
    ['blacklist', 'requests', 'routes'],
    ['scheduled', 'recipientlists', 'reactions'],
    ['publications', 'stars', 'stats'],
    ['admins', 'testmode', 'settings'],
    ['userbot'],
    ['navigation', 'close'],
  ];
  const menu = [];
  for (const row of keys) menu.push(await Promise.all(row.map(async key => ({
    text: await navText(key),
    callback_data: key === 'close' ? 'admin:close' : 'admin:' + key,
  }))));
  return menu;
}

async function isAdmin(userId) {
  if (Number(userId) === OWNER_ID) return true;
  return Boolean(await db.select().from(admins).where(eq(admins.userId, Number(userId))).get());
}

const USERBOT_ACCESS_KEY = 'userbot_authorized_users';
function runtimeEnv(name) {
  return typeof process !== 'undefined' ? String(process.env?.[name] ?? '').trim() : '';
}
async function getUserbotAuthorizedUsers() {
  try {
    const row = await db.select().from(botTexts).where(eq(botTexts.textKey, USERBOT_ACCESS_KEY)).get();
    const parsed = JSON.parse(String(row?.body || '[]'));
    return [...new Set((Array.isArray(parsed) ? parsed : [])
      .map(Number).filter(id => Number.isSafeInteger(id) && id > 0 && id !== OWNER_ID))];
  } catch { return []; }
}
async function saveUserbotAuthorizedUsers(ids, actorId) {
  const body = JSON.stringify([...new Set(ids.map(Number).filter(id => Number.isSafeInteger(id) && id > 0 && id !== OWNER_ID))]);
  const existing = await db.select().from(botTexts).where(eq(botTexts.textKey, USERBOT_ACCESS_KEY)).get();
  if (existing) {
    await db.update(botTexts).set({ body, updatedBy: Number(actorId), updatedAt: Date.now() })
      .where(eq(botTexts.textKey, USERBOT_ACCESS_KEY)).run();
  } else {
    await db.insert(botTexts).values({ textKey: USERBOT_ACCESS_KEY, body, updatedBy: Number(actorId), updatedAt: Date.now() }).run();
  }
}
async function isUserbotAuthorized(userId) {
  return Number(userId) === OWNER_ID || (await getUserbotAuthorizedUsers()).includes(Number(userId));
}
async function userbotRequest(path, method = 'GET', payload = undefined) {
  const base = runtimeEnv('USERBOT_API_URL').replace(/\\/+$/, '');
  const token = runtimeEnv('INTERNAL_API_TOKEN');
  if (!base || !token) return { ok: false, error: 'Faltan USERBOT_API_URL o INTERNAL_API_TOKEN en los secretos del bot.' };
  try {
    const response = await fetch(base + path, {
      method,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    const raw = await response.text();
    let data = {};
    try { data = raw ? JSON.parse(raw) : {}; } catch { data = { message: raw.slice(0, 240) }; }
    return response.ok ? { ok: true, data } : { ok: false, error: String(data.error || data.message || ('HTTP ' + response.status)) };
  } catch (error) {
    return { ok: false, error: String(error?.message || error).slice(0, 240) };
  }
}
function userbotWebAppUrl() {
  const direct = runtimeEnv('USERBOT_WEBAPP_URL');
  if (direct) return direct;
  const base = runtimeEnv('USERBOT_API_URL').replace(/\\/+$/, '');
  return base ? base + '/miniapp' : '';
}
async function canManageChannel(userId, channelId) {
  if (!(await isAdmin(userId))) return false;
  const channel = await db.select().from(channels).where(eq(channels.chatId, Number(channelId))).get();
  if (!channel) return false;
  try {
    const member = await api.getChatMember({ chat_id: Number(channelId), user_id: Number(userId) });
    return member?.status === 'creator' || member?.status === 'administrator';
  } catch (error) {
    console.log('No se pudo verificar si el administrador gestiona el canal', Number(userId), Number(channelId), String(error));
    return false;
  }
}
async function managedChannels(userId) {
  if (!(await isAdmin(userId))) return [];
  const rows = await db.select().from(channels).all();
  const visible = [];
  for (const channel of rows) {
    if (await canManageChannel(userId, channel.chatId)) visible.push(channel);
  }
  return visible;
}
async function ensureChannelSettings(channelId) {
  let row = await db.select().from(channelSettings).where(eq(channelSettings.channelId, Number(channelId))).get();
  if (!row) {
    await db.insert(channelSettings).values({ channelId: Number(channelId), updatedAt: Date.now() }).onConflictDoNothing().run();
    row = await db.select().from(channelSettings).where(eq(channelSettings.channelId, Number(channelId))).get();
  }
  return row;
}
async function answer(query, text = '', alert = false) {
  await api.answerCallbackQuery({
    callback_query_id: query.id,
    ...(text ? { text, show_alert: alert } : {}),
  });
}
function sanitizeInlineKeyboard(keyboard) {
  if (!Array.isArray(keyboard)) return [];
  return keyboard
    .filter(Array.isArray)
    .map(row => row
      .filter(button => button && typeof button === 'object' && !Array.isArray(button))
      .map(button => {
        // Normalizar nombres de canales y eliminar caracteres de control o
        // sustitutos Unicode aislados que pueden invalidar el teclado de Telegram.
        const rawText = button.text == null ? '' : String(button.text);
        const text = Array.from(rawText.normalize('NFC'))
          .filter(char => {
            const cp = char.codePointAt(0);
            return !(cp >= 0xD800 && cp <= 0xDFFF) &&
              !(cp < 0x20 && cp !== 0x09);
          })
          .join('')
          .slice(0, 256);
        const clean = { text };
        if (button.callback_data != null) {
          const callbackData = String(button.callback_data);
          if (new TextEncoder().encode(callbackData).length > 64) {
            console.log('Botón omitido: callback_data supera 64 bytes', callbackData);
            return null;
          }
          clean.callback_data = callbackData;
        } else if (button.url != null) clean.url = String(button.url);
        else if (button.web_app && typeof button.web_app.url === 'string') clean.web_app = { url: button.web_app.url };
        else if (button.switch_inline_query != null) clean.switch_inline_query = String(button.switch_inline_query);
        else if (button.switch_inline_query_current_chat != null) clean.switch_inline_query_current_chat = String(button.switch_inline_query_current_chat);
        else if (button.copy_text && typeof button.copy_text.text === 'string') clean.copy_text = { text: button.copy_text.text };
        else if (button.callback_game) clean.callback_game = {};
        else if (button.pay === true) clean.pay = true;
        else if (button.login_url && typeof button.login_url.url === 'string') clean.login_url = { url: button.login_url.url };
        return clean;
      })
      .filter(button => button && typeof button.text === 'string' && button.text.trim() && (
        typeof button.callback_data === 'string' ||
        typeof button.url === 'string' ||
        button.web_app || button.login_url || button.switch_inline_query != null ||
        button.switch_inline_query_current_chat != null || button.copy_text ||
        button.callback_game || button.pay === true
      )))
    .filter(row => row.length > 0);
}


async function loadFilterScope(scopeKey) {
  const row = await db.select().from(filterConfigs).where(eq(filterConfigs.scopeKey, scopeKey)).get();
  let stored = null;
  try { stored = row ? JSON.parse(row.configJson || '{}') : null; } catch {}
  return stored || {};
}
async function saveFilterScope(scopeKey, scopeType, channelId, config, userId) {
  const values = {
    scopeKey, scopeType, channelId: channelId == null ? null : Number(channelId), routeKey: scopeType === 'route' ? scopeKey.slice('route:'.length) : null,
    configJson: JSON.stringify(config), updatedBy: Number(userId), updatedAt: Date.now(),
  };
  await db.insert(filterConfigs).values(values).onConflictDoUpdate({
    target: filterConfigs.scopeKey,
    set: { configJson: values.configJson, updatedBy: values.updatedBy, updatedAt: values.updatedAt },
  }).run();
}
function filterScopeFromParts(parts) {
  if (parts[2] === 'global') return { key: 'global', type: 'global', channelId: null, label: 'GLOBAL' };
  if (parts[2] === 'channel') {
    const channelId = Number(parts[3]);
    if (Number.isSafeInteger(channelId)) return { key: 'channel:' + channelId, type: 'channel', channelId, label: 'CANAL ' + channelId };
  }
  if (parts[2] === 'route') {
    const sourceId = Number(parts[3]); const destinationId = Number(parts[4]);
    if (Number.isSafeInteger(sourceId) && Number.isSafeInteger(destinationId)) return { key: 'route:' + sourceId + ':' + destinationId, type: 'route', sourceId, destinationId, routeKey: sourceId + ':' + destinationId, label: sourceId + ' → ' + destinationId };
  }
  return null;
}
function filterSummary(config) {
  const labels = [
    ['whitelist','Lista blanca'], ['blockedWords','Palabras bloqueadas'], ['regex','Regex'],
    ['limits','Límites de texto'], ['time','Franja horaria'], ['days','Días excluidos'],
    ['links','Enlaces'], ['media','Tipos de medios'], ['specific','Bloqueos específicos'],
    ['signatures','Firmas autorizadas'], ['quota','Límite de publicaciones'],
  ];
  return labels.map(([key,label]) => '• ' + label + ': ' + (config[key]?.enabled ? '🟢 ACTIVO' : '⚪ Inactivo')).join('\n');
}
function filterSettingsKeyboard(scope, config) {
  const labels = [
    ['whitelist','📗 Lista blanca'], ['blockedWords','🗯 Palabras bloqueadas'],
    ['regex','🔎 Filtro Regex'], ['limits','📏 Caracteres y líneas'],
    ['time','🕟 Franjas horarias'], ['days','📅 Días excluidos'],
    ['links','🔗 Bloqueo de enlaces'], ['media','🖼 Tipos de medios'],
    ['specific','🚫 Bloqueo específico'], ['signatures','✍️ Firmas autorizadas'],
    ['quota','⏱ Límite de publicaciones'],
  ];
  const scopePath = scope.type === 'route' ? 'route:' + scope.sourceId + ':' + scope.destinationId : scope.type + (scope.channelId == null ? '' : ':' + scope.channelId);
  const keyboard = labels.map(([key,label]) => [{
    text: (config[key]?.enabled ? '🟢 ' : '⚪ ') + label,
    callback_data: 'admin:filtertoggle:' + scopePath + ':' + key,
  }]);
  for (const [key,label] of labels) {
    keyboard.push([{ text: '✏️ Configurar ' + label.replace(/^\S+\s+/, ''), callback_data: 'admin:filterinput:' + scopePath + ':' + key }]);
  }
  keyboard.push([{ text: '⚖️ Comportamiento por filtro', callback_data: 'admin:filterbehaviors:' + scopePath }]);
  keyboard.push([{ text: '⚙️ Comportamiento predeterminado: ' + (config.rejection?.default === 'review' ? '⏳ Revisión' : '🚫 Descartar'), callback_data: 'admin:filterbehavior:' + scopePath }]);
  if (scope.type === 'channel') keyboard.push([{ text: '♻️ Heredar configuración global', callback_data: 'admin:filterreset:' + scope.channelId }]);
  if (scope.type === 'route') keyboard.push([{ text: '♻️ Heredar configuración del canal', callback_data: 'admin:filterresetroute:' + scope.sourceId + ':' + scope.destinationId }]);
  keyboard.push([{ text: '🔙 Volver', callback_data: scope.type === 'global' ? 'admin:filters' : scope.type === 'route' ? 'admin:filterroutes' : 'admin:filterchannels' }]);
  return keyboard;
}

async function sendPanel(chatId, text, keyboard = null, messageId = null) {
  const safeKeyboard = sanitizeInlineKeyboard(keyboard);
  // El SDK recibe reply_markup como objeto estructurado; serializarlo aquí puede
  // convertir el teclado en una cadena y provocar el rechazo de Telegram.
  const replyMarkup = { inline_keyboard: safeKeyboard };
  if (messageId) {
    try {
      await api.editMessageText({ chat_id: chatId, message_id: messageId, text: String(text ?? ''), reply_markup: replyMarkup });
      return;
    } catch (error) {
      const reason = String(error ?? '');
      if (/message is not modified/i.test(reason)) return;
      console.log('No se pudo editar el panel; se enviará un mensaje nuevo', reason);
    }
  }
  try {
    await api.sendMessage({ chat_id: chatId, text: String(text ?? ''), reply_markup: replyMarkup });
  } catch (error) {
    console.log('Falló sendMessage con teclado inline:', String(error), JSON.stringify(safeKeyboard));
    if (!safeKeyboard.length) throw error;
    await api.sendMessage({
      chat_id: chatId,
      text: String(text ?? '') + '\n\n⚠️ Telegram rechazó los botones de esta pantalla. El error quedó registrado.',
    });
  }
}
function channelButtons(rows, kind) {
  return rows.map((row) => [{
    text: `${String(row.title || row.chatId).slice(0, 42)} · ${kind === 'welcome' ? 'Bienvenida' : kind === 'captcha' ? 'CAPTCHA' : 'Corrección'}: ${Number(kind === 'welcome' ? row.welcomeEnabled : kind === 'captcha' ? row.captchaEnabled : row.textCorrectionEnabled) ? 'ON' : 'OFF'}`,
    callback_data: `admin:toggle:${kind}:${row.chatId}`,
  }]);
}
function channelManagementButtons(rows) {
  const keyboard = [];
  for (const row of rows) {
    const label = String(row.title || row.chatId).slice(0, 24);
    keyboard.push([
      { text: `${row.active ? '🟢' : '🔴'} ${label}`, callback_data: `admin:channelsettings:${row.chatId}` },
      { text: row.active ? '⏸ Desactivar' : '▶️ Activar', callback_data: `admin:channelactive:${row.chatId}` },
      { text: '🗑️', callback_data: `admin:channeldelete:${row.chatId}` },
    ]);
  }
  keyboard.push([{ text: '➕ Agregar Canal', callback_data: 'admin:channeladd' }]);
  keyboard.push([{ text: '➕ Añadir por ID', callback_data: 'admin:channeladdmanual' }, { text: '🔎 Detectar canal', callback_data: 'admin:detectchannel' }]);
  keyboard.push([{ text: '🔙 VOLVER', callback_data: 'admin:back' }]);
  return keyboard;
}
async function backRow() { return [{ text: await navText('back'), callback_data: 'admin:back' }]; }
function moduleText(section) {
  const modules = {
    publications: '📤 PUBLICACIONES\n\nLa función principal trabaja con las publicaciones que tú envías manualmente a cada canal conectado. El bot intenta completar ese mismo mensaje con la plantilla, los hashtags y los botones configurados para ese canal, sin crear una copia adicional.\n\nPublica directamente en Telegram dentro del canal conectado.',
    formats: '🎨 FORMATOS Y VARIABLES\n\nEl editor de plantillas permite elegir AUTO, HTML, Markdown, MarkdownV2, OFF o RICH_MESSAGE.\n\nVariables: {contenido}, {texto}, {titulo}, {descripcion}, {enlace}, {enlace_cerrado}, {hashtags}, {fecha}, {canal}, {vacio}. {enlace} usa el enlace público del canal o genera una invitación abierta para canales privados; {enlace_cerrado} genera una invitación con aprobación de un administrador. Para crear invitaciones privadas, el bot debe ser administrador con permiso para invitar miembros. Si usas {vacio}, no se modifica la publicación ni se añaden botones o hashtags. Para cambiar el formato, abre Plantillas, selecciona el canal y el tipo de publicación.',
    settings: '⚙️ CONFIGURACIÓN GENERAL\n\nAñade el bot como administrador en cada canal y concede permisos para editar mensajes y publicar. Conecta el canal desde 📢 CANALES. Cada canal mantiene su propia configuración.\n\nLos botones del panel permiten cambiar las opciones disponibles; algunas operaciones externas dependen de los permisos concedidos por Telegram.',
    stars: '⭐ PUBLICACIONES DE PAGO\n\nEl flujo básico de Telegram Stars está implementado, pero su editor todavía no está integrado completamente en este panel visual. No publiques ofertas de pago hasta probar el recorrido de compra y entrega de contenido.',
  };
  return modules[section] || '';
}

export default async function (query) {
  try {
  if (!query?.id) return;
  const data = String(query.data ?? '');
  const userId = Number(query.from?.id);
  const message = query.message;
  const chatId = Number(message?.chat?.id);
  const renderPanel = async (text, keyboard = null) => sendPanel(chatId, text, keyboard || await buildMainMenu(), message?.message_id);

  if (data.startsWith('lookup:')) {
    if (!userId || !Number.isSafeInteger(chatId) || !(await isAdmin(userId))) {
      await answer(query, '⛔ Solo administradores pueden consultar estas listas.', true);
      return;
    }
    const parts = data.split(':');
    const kind = parts[1];
    const targetChatId = Number(parts[2]);
    if (!Number.isSafeInteger(targetChatId) || targetChatId === 0) {
      await answer(query, 'ID de chat no válido.', true);
      return;
    }
    await answer(query);
    const target = await api.getChat({ chat_id: targetChatId });
    if (kind === 'admins') {
      const adminsList = await api.getChatAdministrators({ chat_id: targetChatId });
      const lines = adminsList.map((item, index) => {
        const person = item.user || {};
        const label = [person.first_name, person.last_name].filter(Boolean).join(' ') || person.username || person.id;
        const role = item.status === 'creator' ? 'Propietario' : 'Administrador';
        return (index + 1) + '. ' + escapeHtml(label) + (person.username ? ' (@' + escapeHtml(person.username) + ')' : '') + ' — ' + role + ' · ID ' + person.id;
      });
      await api.sendMessage({ chat_id: chatId, text: '🛡️ <b>ADMINISTRADORES · ' + escapeHtml(target.title || targetChatId) + '</b>\n\n' + (lines.join('\n') || 'No se encontraron administradores.'), parse_mode: 'HTML' });
      return;
    }
    if (kind === 'members') {
      const page = Math.max(0, Math.min(500, Number(parts[3]) || 0));
      const known = await db.select().from(knownUsers).all();
      const start = page * 20;
      const batch = known.slice(start, start + 20);
      const active = [];
      for (const person of batch) {
        try {
          const member = await api.getChatMember({ chat_id: targetChatId, user_id: Number(person.userId) });
          if (['creator','administrator','member','restricted'].includes(String(member?.status))) {
            active.push('• ' + escapeHtml(person.displayName || person.username || person.userId) +
              (person.username ? ' (@' + escapeHtml(person.username) + ')' : '') + ' · ID <code>' + person.userId + '</code>');
          }
        } catch {}
      }
      const totalPages = Math.ceil(known.length / 20);
      const keyboard = [];
      const nav = [];
      if (page > 0) nav.push({ text: '⬅️ Anterior', callback_data: 'lookup:members:' + targetChatId + ':' + (page - 1) });
      if (page + 1 < totalPages) nav.push({ text: 'Siguiente ➡️', callback_data: 'lookup:members:' + targetChatId + ':' + (page + 1) });
      if (nav.length) keyboard.push(nav);
      const title = '👥 <b>USUARIOS REGISTRADOS Y CONFIRMADOS</b>\n<b>' + escapeHtml(target.title || targetChatId) + '</b>\nPágina ' + (page + 1) + '/' + Math.max(1,totalPages);
      const note = '\n\n<i>Solo muestra usuarios conocidos por el bot cuya pertenencia se pudo confirmar. Telegram no permite a los bots descargar la lista completa de miembros.</i>';
      await api.sendMessage({ chat_id: chatId, text: title + '\n\n' + (active.join('\n') || 'No hay usuarios confirmados en esta página.') + note, parse_mode: 'HTML', reply_markup: keyboard.length ? { inline_keyboard: keyboard } : undefined });
      return;
    }
    await api.sendMessage({ chat_id: chatId, text: 'Consulta no reconocida.' });
    return;
  }

  if (data.startsWith('captcha:')) {
    const [, rawChatId, rawUserId, chosenAnswer] = data.split(':');
    const targetChatId = Number(rawChatId);
    const targetUserId = Number(rawUserId);
    if (!Number.isSafeInteger(targetChatId) || !Number.isSafeInteger(targetUserId) ||
        chatId !== targetChatId || userId !== targetUserId) {
      await answer(query, 'Este CAPTCHA no te pertenece.', true);
      return;
    }
    const sessionKey = `${targetChatId}:${targetUserId}`;
    const session = await db.select().from(captchaSessions).where(eq(captchaSessions.sessionKey, sessionKey)).get();
    if (!session) { await answer(query, 'El CAPTCHA ya no está activo.', true); return; }
    await answer(query);
    await db.delete(captchaSessions).where(eq(captchaSessions.sessionKey, sessionKey)).run();
    if (session.expiresAt < Date.now() || String(chosenAnswer) !== String(session.expectedAnswer)) {
      await api.banChatMember({ chat_id: targetChatId, user_id: targetUserId, revoke_messages: true });
      await api.sendMessage({ chat_id: targetChatId, text: `🚫 Usuario ${targetUserId} bloqueado permanentemente por fallar o dejar vencer el CAPTCHA.` });
      return;
    }
    await api.sendMessage({ chat_id: targetChatId, text: `✅ Usuario ${targetUserId} verificó el CAPTCHA correctamente.` });
    return;
  }

  if (data.startsWith('btn:popup:')) {
    await answer(query, (data.slice('btn:popup:'.length) || 'Acción del botón').slice(0, 200), true);
    return;
  }
  if (data.startsWith('btn:callback:')) {
    await answer(query, (data.slice('btn:callback:'.length) || 'Acción ejecutada').slice(0, 200), true);
    return;
  }

  if (data.startsWith('admin:joinapprovecount:') || data.startsWith('admin:joinapproveall:')) {
    const isAll = data.startsWith('admin:joinapproveall:');
    const [, , rawChatId, rawCount] = data.split(':');
    const channelId = Number(rawChatId);
    const requestedCount = isAll ? Number.MAX_SAFE_INTEGER : Number(rawCount);
    if (!userId || chatId !== userId || !Number.isSafeInteger(channelId) ||
        !(isAll || (Number.isSafeInteger(requestedCount) && requestedCount > 0 && requestedCount <= 100000)) ||
        !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso o la cantidad no es válida.', true);
      return;
    }
    const pending = (await db.select().from(joinRequests).all())
      .filter(row => row.status === 'pending' && Number(row.chatId) === channelId)
      .sort((a, b) => Number(a.requestedAt) - Number(b.requestedAt))
      .slice(0, requestedCount);
    if (!pending.length) {
      await answer(query, 'No tienes solicitudes pendientes acumuladas.', true);
      return;
    }
    await answer(query, 'Procesando ' + pending.length + ' solicitudes…');
    let approved = 0;
    let failed = 0;
    for (const request of pending) {
      try {
        await api.approveChatJoinRequest({ chat_id: Number(request.chatId), user_id: Number(request.userId) });
        await db.update(joinRequests).set({
          status: 'approved', decidedBy: userId, decidedAt: Date.now(),
        }).where(eq(joinRequests.requestKey, request.requestKey)).run();
        approved++;
      } catch (error) {
        failed++;
        console.log('No se pudo aprobar solicitud acumulada', request.requestKey, String(error));
      }
    }
    const remaining = (await db.select().from(joinRequests).all())
      .filter(row => row.status === 'pending' && Number(row.chatId) === channelId).length;
    await renderPanel(
      '📥 SOLICITUDES DE INGRESO\n\n' +
      '✅ Aprobadas: ' + approved + '\n' +
      '⚠️ No procesadas: ' + failed + '\n' +
      '⏳ Pendientes restantes: ' + remaining,
      [[{ text: '🔄 Actualizar solicitudes', callback_data: 'admin:requestschat:' + channelId }], await backRow()]
    );
    return;
  }

  if (data.startsWith('admin:joinapprovecustom:')) {
    const channelId = Number(data.split(':')[2]);
    if (!userId || chatId !== userId || !Number.isSafeInteger(channelId) ||
        !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso para gestionar este chat.', true);
      return;
    }
    await answer(query);
    await api.sendMessage({
      chat_id: chatId,
      text: '🔢 ¿Cuántas solicitudes deseas aceptar?\n\nResponde con un número entero mayor que 0.\n[CBJOINCOUNT:' + channelId + ']',
      reply_markup: { force_reply: true, selective: true },
    });
    return;
  }

  if (data.startsWith('admin:joinapprove:') || data.startsWith('admin:joindecline:')) {
    const action = data.startsWith('admin:joinapprove:') ? 'approve' : 'decline';
    const [, , rawChatId, rawUserId, rawRequestedAt] = data.split(':');
    const channelId = Number(rawChatId);
    const requesterId = Number(rawUserId);
    const requestedAt = Number(rawRequestedAt);
    if (!userId || chatId !== userId || !Number.isSafeInteger(channelId) || !Number.isSafeInteger(requesterId) || !Number.isSafeInteger(requestedAt) ||
        !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso para gestionar solicitudes de este grupo o canal.', true);
      return;
    }
    const requestKey = channelId + ':' + requesterId + ':' + requestedAt;
    const request = await db.select().from(joinRequests).where(eq(joinRequests.requestKey, requestKey)).get();
    if (!request || request.status !== 'pending') {
      await answer(query, 'Esta solicitud ya fue atendida o no está disponible.', true);
      return;
    }
    if (action === 'approve') {
      await api.approveChatJoinRequest({ chat_id: channelId, user_id: requesterId });
    } else {
      await api.declineChatJoinRequest({ chat_id: channelId, user_id: requesterId });
    }
    await db.update(joinRequests).set({
      status: action === 'approve' ? 'approved' : 'declined',
      decidedBy: userId,
      decidedAt: Date.now(),
    }).where(eq(joinRequests.requestKey, requestKey)).run();
    await answer(query, action === 'approve' ? 'Solicitud aceptada.' : 'Solicitud rechazada.');
    try {
      await api.editMessageText({
        chat_id: chatId,
        message_id: message.message_id,
        text: (message.text || 'Solicitud de ingreso') + '\n\n' +
          (action === 'approve' ? '✅ ACEPTADA' : '❌ RECHAZADA') + ' por el administrador ' + userId,
      });
    } catch (editError) {
      console.log('No se pudo actualizar el aviso de solicitud:', String(editError));
    }
    return;
  }

  if (data.startsWith('admin:filterreview:')) {
    const [, , action, rejectionKey] = data.split(':');
    if (!['approve','discard'].includes(action) || !rejectionKey) { await answer(query, 'Acción de revisión no válida.', true); return; }
    const pending = await db.select().from(filterRejections).where(eq(filterRejections.rejectionKey, rejectionKey)).get();
    if (!pending || pending.status !== 'pending' || !(await canManageChannel(userId, Number(pending.sourceChatId)))) {
      await answer(query, 'La revisión ya no está disponible o no tienes permiso.', true); return;
    }
    if (action === 'approve') {
      try {
        await api.copyMessage({
          chat_id: Number(pending.destinationChatId),
          from_chat_id: Number(pending.sourceChatId),
          message_id: Number(pending.sourceMessageId),
        });
      } catch (error) {
        await answer(query, 'No se pudo reenviar: ' + String(error?.message || error).slice(0, 120), true);
        return;
      }
    }
    await db.update(filterRejections).set({
      status: action === 'approve' ? 'approved' : 'rejected',
      reviewedBy: userId, reviewedAt: Date.now(),
    }).where(eq(filterRejections.rejectionKey, rejectionKey)).run();
    await answer(query, action === 'approve' ? 'Publicación reenviada.' : 'Publicación descartada.');
    try { await api.editMessageText({ chat_id: chatId, message_id: message.message_id, text: (message.text || 'Revisión') + '\n\n' + (action === 'approve' ? '✅ APROBADA Y REENVIADA' : '🗑️ DESCARTADA') }); } catch {}
    return;
  }

  if (!data.startsWith('admin:')) { await answer(query, 'Acción desconocida.'); return; }
  if (!userId || chatId !== userId || !(await isAdmin(userId))) {
    await answer(query, 'No tienes permiso para usar este panel.', true);
    return;
  }

  const parts = data.split(':');
  const section = parts[1];


  if (section === 'userbot') {
    if (!(await isUserbotAuthorized(userId))) {
      await answer(query, '⛔ USERBOT: acceso exclusivo del OWNER y administradores autorizados por él.', true);
      return;
    }
    const owner = userId === OWNER_ID;
    const authorized = await getUserbotAuthorizedUsers();
    const status = await userbotRequest('/internal/status');
    const webUrl = userbotWebAppUrl();
    const statusText = status.ok
      ? (status.data.connected ? '🟢 Conectada' : '⚪ Sin conectar') +
        (status.data.accountName ? '\\nCuenta: ' + String(status.data.accountName).slice(0, 80) : '')
      : '⚠️ Servicio MTProto no disponible/configurado: ' + status.error;
    const keyboard = [];
    if (webUrl) keyboard.push([{ text: '🌐 ABRIR WEBAPP USERBOT', web_app: { url: webUrl } }]);
    if (owner) {
      keyboard.push([{ text: '➕ Autorizar administrador', callback_data: 'admin:userbotadd' }]);
      for (const id of authorized.slice(0, 30)) {
        keyboard.push([{ text: '➖ Revocar acceso · ' + id, callback_data: 'admin:userbotrevoke:' + id }]);
      }
      keyboard.push([{ text: '🔄 Actualizar estado', callback_data: 'admin:userbot' }]);
    } else {
      keyboard.push([{ text: '🔄 Actualizar estado', callback_data: 'admin:userbot' }]);
    }
    keyboard.push([{ text: '🔙 VOLVER AL PANEL', callback_data: 'admin:back' }]);
    await answer(query);
    await renderPanel('🔐 USERBOT MTProto\\n\\n' + statusText +
      '\\n\\nAcceso: ' + (owner ? 'OWNER · control total' : 'ADMINISTRADOR AUTORIZADO') +
      (owner ? '\\n\\nAdministradores autorizados: ' + authorized.length +
        (authorized.length ? '\\n' + authorized.join(', ') : '') +
        '\\n\\nSolo tú puedes conceder o revocar estos permisos.' :
        '\\n\\nTu acceso fue concedido individualmente por el OWNER.'), keyboard);
    return;
  }
  if (section === 'userbotadd') {
    if (userId !== OWNER_ID) {
      await answer(query, 'Solo el OWNER puede autorizar administradores.', true);
      return;
    }
    await answer(query);
    await api.sendMessage({
      chat_id: chatId,
      text: '[CBUSERBOT:ADD]\\n✍️ Envía el ID numérico de Telegram del administrador que quieres autorizar para USERBOT.',
      reply_markup: { force_reply: true, selective: true },
    });
    await renderPanel('➕ AUTORIZAR USERBOT\\n\\nResponde al mensaje del bot con el ID numérico. Esto no modifica su rango de administrador general.', [
      [{ text: '🔙 USERBOT', callback_data: 'admin:userbot' }],
    ]);
    return;
  }
  if (section === 'userbotrevoke') {
    if (userId !== OWNER_ID) {
      await answer(query, 'Solo el OWNER puede revocar autorizaciones.', true);
      return;
    }
    const target = Number(parts[2]);
    if (!Number.isSafeInteger(target) || target <= 0 || target === OWNER_ID) {
      await answer(query, 'ID no válido.', true);
      return;
    }
    const result = await userbotRequest('/internal/access/revoke', 'POST', { userId: target });
    if (!result.ok) {
      await answer(query, 'No se pudo revocar en el servicio: ' + result.error.slice(0, 150), true);
      return;
    }
    const current = await getUserbotAuthorizedUsers();
    await saveUserbotAuthorizedUsers(current.filter(id => id !== target), userId);
    await answer(query, 'Acceso USERBOT revocado.');
    await renderPanel('✅ Acceso USERBOT revocado para ' + target + '.', [
      [{ text: '🔄 Volver a USERBOT', callback_data: 'admin:userbot' }],
      [{ text: '🔙 Panel', callback_data: 'admin:back' }],
    ]);
    return;
  }

  if (section === 'settings') {
    const keyboard = [
      [{ text: '🧩 PLANTILLAS /INFO Y /CHATINFO', callback_data: 'admin:infotemplates' }],
      [{ text: '🚷 AUTOBAN', callback_data: 'admin:autoban' }],
      [{ text: '🗑️ LIMPIEZA DE CACHÉ', callback_data: 'admin:cacheclear' }],
    ];
    if (userId === OWNER_ID) keyboard.push([{ text: '🛡️ SEGURIDAD', callback_data: 'admin:security' }]);
    keyboard.push(await backRow());
    await renderPanel('⚙️ CONFIGURACIONES\n\nAdministra los canales conectados, limpia registros temporales y consulta la actividad de los administradores.', keyboard);
    return;
  }

  if (section === 'autoban') {
    const rows = (await db.select().from(channels).all())
      .filter(row => userId === OWNER_ID || Number(row.addedBy) === userId)
      .sort((a, b) => Number(b.createdAt) - Number(a.createdAt));
    const pageSize = 12;
    const requestedPage = Number(parts[2] || 0);
    const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
    const page = Number.isSafeInteger(requestedPage) && requestedPage >= 0 ? Math.min(requestedPage, pageCount - 1) : 0;
    const visible = rows.slice(page * pageSize, (page + 1) * pageSize);
    const keyboard = visible.map(row => [{
      text: '🚷 ' + String(row.title || row.chatId).slice(0, 42),
      callback_data: 'admin:autobanconfirm:' + row.chatId,
    }]);
    const nav = [];
    if (page > 0) nav.push({ text: '⬅️ Anterior', callback_data: 'admin:autoban:' + (page - 1) });
    if (page + 1 < pageCount) nav.push({ text: 'Siguiente ➡️', callback_data: 'admin:autoban:' + (page + 1) });
    if (nav.length) keyboard.push(nav);
    keyboard.push([{ text: '🔄 Actualizar', callback_data: 'admin:autoban:' + page }]);
    keyboard.push([{ text: '🔙 Configuraciones', callback_data: 'admin:settings' }]);
    await renderPanel('🚷 AUTOBAN · RETIRAR BOT\n\n' +
      (rows.length ? 'Selecciona un canal para sacar el bot y retirar su configuración local.\n\n' +
        visible.map(row => '• ' + String(row.title || 'Sin título') + ' · ' + row.chatId + (Number(row.active) ? ' · activo' : ' · pausado')).join('\n') +
        '\n\nPágina ' + (page + 1) + '/' + pageCount
        : 'No hay canales registrados por tu cuenta para retirar.'), keyboard);
    return;
  }

  if (section === 'autobanconfirm') {
    const channelId = Number(parts[2]);
    const channel = await db.select().from(channels).where(eq(channels.chatId, channelId)).get();
    if (!channel || !(userId === OWNER_ID || Number(channel.addedBy) === userId || await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso para retirar este canal.', true);
      return;
    }
    await renderPanel('⚠️ CONFIRMAR AUTOBAN\n\nSe intentará sacar el bot de «' +
      String(channel.title || channelId) + '» (' + channelId + '). Después se eliminarán sus ajustes y rutas del registro del bot. Las publicaciones ya enviadas en Telegram no se borrarán.', [
      [{ text: '🚷 Sí, sacar el bot', callback_data: 'admin:autobando:' + channelId }],
      [{ text: '🔙 Cancelar', callback_data: 'admin:autoban' }],
    ]);
    return;
  }

  if (section === 'autobando') {
    const channelId = Number(parts[2]);
    const channel = await db.select().from(channels).where(eq(channels.chatId, channelId)).get();
    if (!channel || !(userId === OWNER_ID || Number(channel.addedBy) === userId || await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso para retirar este canal.', true);
      return;
    }
    await answer(query, 'Retirando el bot del canal…');
    try {
      await api.leaveChat({ chat_id: channelId });
    } catch (error) {
      const reason = String(error || '');
      if (!/(not a member|chat not found|bot was kicked|kicked from|user not found|have no access)/i.test(reason)) {
        await renderPanel('⚠️ Telegram no permitió sacar el bot de «' + String(channel.title || channelId) +
          '». No se borró su configuración.\n\nError: ' + reason.slice(0, 500), [
          [{ text: '🔄 Reintentar', callback_data: 'admin:autobando:' + channelId }],
          [{ text: '🔙 Volver', callback_data: 'admin:autoban' }],
        ]);
        return;
      }
    }
    const routes = (await db.select().from(channelRoutes).all())
      .filter(route => Number(route.sourceChatId) === channelId || Number(route.destinationChatId) === channelId);
    for (const route of routes) {
      await db.delete(routeForwardSettings).where(eq(routeForwardSettings.routeKey, route.routeKey)).run();
      await db.delete(filterConfigs).where(eq(filterConfigs.scopeKey, 'route:' + route.routeKey)).run();
      await db.delete(channelRoutes).where(eq(channelRoutes.routeKey, route.routeKey)).run();
    }
    await db.delete(templates).where(eq(templates.channelId, channelId)).run();
    await db.delete(channelSettings).where(eq(channelSettings.channelId, channelId)).run();
    await db.delete(filterConfigs).where(eq(filterConfigs.scopeKey, 'channel:' + channelId)).run();
    await db.delete(channels).where(eq(channels.chatId, channelId)).run();
    await renderPanel('✅ AUTOBAN COMPLETADO\n\nEl bot ya no está conectado a «' +
      String(channel.title || channelId) + '». Se retiraron sus configuraciones y ' + routes.length +
      ' rutas relacionadas. El historial de publicaciones se conservó.', [
      [{ text: '🚷 Revisar otros canales', callback_data: 'admin:autoban' }],
      [{ text: '🔙 Configuraciones', callback_data: 'admin:settings' }],
    ]);
    return;
  }

  if (section === 'cacheclear') {
    await renderPanel('🗑️ LIMPIEZA DE CACHÉ\n\nEsta acción elimina únicamente registros temporales vencidos: sesiones CAPTCHA expiradas, huellas de mensajes antiguas y claves de deduplicación antiguas. No borra canales, rutas, plantillas, publicaciones ni configuraciones. En el entorno Serverless no puede vaciar la memoria de otros procesos activos.', [
      [{ text: '🧹 Limpiar registros temporales', callback_data: 'admin:cacheclearconfirm' }],
      [{ text: '🔙 Configuraciones', callback_data: 'admin:settings' }],
    ]);
    return;
  }

  if (section === 'cacheclearconfirm') {
    await answer(query, 'Limpiando registros temporales…');
    const now = Date.now();
    const sevenDays = now - 7 * 24 * 60 * 60 * 1000;
    const thirtyDays = now - 30 * 24 * 60 * 60 * 1000;
    const [captchaRows, seenRows, deliveryRows, alertRows] = await Promise.all([
      db.select().from(captchaSessions).all(),
      db.select().from(filterSeenContent).all(),
      db.select().from(filterDeliveryEvents).all(),
      db.select().from(postAlertKeys).all(),
    ]);
    const expiredCaptcha = captchaRows.filter(row => Number(row.expiresAt) <= now);
    const oldSeen = seenRows.filter(row => Number(row.createdAt) < sevenDays);
    const oldDeliveries = deliveryRows.filter(row => Number(row.createdAt) < thirtyDays);
    const oldAlerts = alertRows.filter(row => Number(row.createdAt) < thirtyDays);
    for (const row of expiredCaptcha) await db.delete(captchaSessions).where(eq(captchaSessions.sessionKey, row.sessionKey)).run();
    for (const row of oldSeen) await db.delete(filterSeenContent).where(eq(filterSeenContent.fingerprint, row.fingerprint)).run();
    for (const row of oldDeliveries) await db.delete(filterDeliveryEvents).where(eq(filterDeliveryEvents.eventKey, row.eventKey)).run();
    for (const row of oldAlerts) await db.delete(postAlertKeys).where(eq(postAlertKeys.alertKey, row.alertKey)).run();
    const total = expiredCaptcha.length + oldSeen.length + oldDeliveries.length + oldAlerts.length;
    await renderPanel('✅ LIMPIEZA COMPLETADA\n\nRegistros temporales eliminados: ' + total +
      '\n• CAPTCHA vencidos: ' + expiredCaptcha.length +
      '\n• Huellas antiguas: ' + oldSeen.length +
      '\n• Eventos de entrega antiguos: ' + oldDeliveries.length +
      '\n• Claves de avisos antiguas: ' + oldAlerts.length +
      '\n\nSe conservaron todos los canales, rutas, plantillas e historiales de publicaciones.', [
      [{ text: '🗑️ Limpiar nuevamente', callback_data: 'admin:cacheclear' }],
      [{ text: '🔙 Configuraciones', callback_data: 'admin:settings' }],
    ]);
    return;
  }

  if (section === 'security') {
    if (userId !== OWNER_ID) {
      await answer(query, 'Esta sección es exclusiva del propietario.', true);
      return;
    }
    const [adminRows, channelRows, userRows] = await Promise.all([
      db.select().from(admins).all(), db.select().from(channels).all(), db.select().from(knownUsers).all(),
    ]);
    const usersById = new Map(userRows.map(row => [Number(row.userId), row]));
    const principals = [{ userId: OWNER_ID, role: 'OWNER' }, ...adminRows.filter(row => Number(row.userId) !== OWNER_ID)];
    const keyboard = principals.map(person => {
      const count = channelRows.filter(channel => Number(channel.addedBy) === Number(person.userId)).length;
      const profile = usersById.get(Number(person.userId));
      const label = profile?.username ? '@' + profile.username : profile?.displayName || String(person.userId);
      return [{ text: '👤 ' + String(label).slice(0, 28) + ' · ' + count + ' canales', callback_data: 'admin:securityadmin:' + person.userId }];
    });
    keyboard.push([{ text: '🔙 Configuraciones', callback_data: 'admin:settings' }]);
    await renderPanel('🛡️ SEGURIDAD · SOLO OWNER\n\nConsulta qué canales registró cada administrador y cuántos tiene asociados. La información se obtiene del campo de registro «addedBy».', keyboard);
    return;
  }

  if (section === 'securityadmin') {
    if (userId !== OWNER_ID) {
      await answer(query, 'Esta sección es exclusiva del propietario.', true);
      return;
    }
    const targetId = Number(parts[2]);
    const isOwner = targetId === OWNER_ID;
    const principal = isOwner ? { userId: OWNER_ID, role: 'OWNER' } :
      await db.select().from(admins).where(eq(admins.userId, targetId)).get();
    if (!principal || !Number.isSafeInteger(targetId)) {
      await renderPanel('⚠️ Administrador no encontrado.', [[{ text: '🔙 Seguridad', callback_data: 'admin:security' }]]);
      return;
    }
    const [rows, profile] = await Promise.all([
      db.select().from(channels).all(),
      db.select().from(knownUsers).where(eq(knownUsers.userId, targetId)).get(),
    ]);
    const owned = rows.filter(row => Number(row.addedBy) === targetId).sort((a, b) => Number(b.createdAt) - Number(a.createdAt));
    await renderPanel('🛡️ CANALES REGISTRADOS POR ' + (profile?.username ? '@' + profile.username : profile?.displayName || targetId) +
      '\nID: ' + targetId + ' · ' + (isOwner ? 'OWNER' : String(principal.role || 'ADMIN')) +
      '\nTotal: ' + owned.length + '\n\n' +
      (owned.length ? owned.map((row, index) => (index + 1) + '. ' + String(row.title || 'Sin título') +
        '\n   ID: ' + row.chatId + ' · ' + (Number(row.active) ? 'Activo' : 'Pausado') +
        '\n   Añadido: ' + new Date(Number(row.createdAt)).toLocaleString('es-MX')).join('\n\n')
        : 'Este administrador no tiene canales registrados actualmente.'), [
      [{ text: '🔙 Lista de administradores', callback_data: 'admin:security' }],
      [{ text: '⚙️ Configuraciones', callback_data: 'admin:settings' }],
    ]);
    return;
  }

  if (section === 'filters') {
    const keyboard = [];
    if (userId === OWNER_ID) keyboard.push([{ text: '🌐 Configuración global', callback_data: 'admin:filterglobal' }]);
    keyboard.push([{ text: '📢 Personalizar por canal', callback_data: 'admin:filterchannels' }]);
    keyboard.push([{ text: '🔀 Personalizar por ruta', callback_data: 'admin:filterroutes' }]);
    keyboard.push([{ text: '🧾 Registro de rechazos', callback_data: 'admin:filterlogs' }]);
    keyboard.push(await backRow());
    await renderPanel('🔏 FILTROS DE MENSAJES\n\nElige dónde quieres administrar los filtros. La configuración global sirve como base; cada canal puede sobrescribirla sin afectar a los demás.', keyboard);
    return;
  }
  if (section === 'filterlogs') {
    const allRows = (await db.select().from(filterRejections).all()).sort((a, b) => Number(b.createdAt) - Number(a.createdAt)).slice(0, 100);
    const visibleRows = [];
    for (const row of allRows) if (await canManageChannel(userId, Number(row.sourceChatId))) visibleRows.push(row);
    const rows = visibleRows.slice(0, 20);
    const report = rows.length ? rows.map(row =>
      (row.status === 'pending' ? '⏳ PENDIENTE' : row.status === 'approved' ? '✅ APROBADA' : '🚫 DESCARTADA') +
      '\nOrigen: ' + row.sourceChatId + ' → Destino: ' + row.destinationChatId +
      '\nFiltro: ' + row.filterKey + '\nMotivo: ' + row.reason +
      '\nFecha: ' + new Date(Number(row.createdAt)).toLocaleString('es-MX')
    ).join('\n\n') : 'Todavía no hay publicaciones rechazadas por los filtros.';
    const safeReport = report.slice(0, 3500);
    const keyboard = [];
    for (const row of rows.filter(item => item.status === 'pending')) {
      if (!(await canManageChannel(userId, Number(row.sourceChatId)))) continue;
      keyboard.push([
        { text: '✅ Aprobar ' + row.rejectionKey, callback_data: 'admin:filterreview:approve:' + row.rejectionKey },
        { text: '🗑️ Descartar', callback_data: 'admin:filterreview:discard:' + row.rejectionKey },
      ]);
    }
    keyboard.push([{ text: '🔄 Actualizar', callback_data: 'admin:filterlogs' }]);
    keyboard.push([{ text: '🔙 Volver a filtros', callback_data: 'admin:filters' }]);
    await renderPanel('🧾 REGISTRO DE FILTROS\n\n' + safeReport, keyboard);
    return;
  }
  if (section === 'filterroutes') {
    const routes = await db.select().from(channelRoutes).all();
    const visible = [];
    for (const route of routes) {
      if (await canManageChannel(userId, Number(route.sourceChatId)) && await canManageChannel(userId, Number(route.destinationChatId))) visible.push(route);
    }
    const keyboard = visible.map(route => [{
      text: Number(route.sourceChatId) + ' → ' + Number(route.destinationChatId),
      callback_data: 'admin:filterroute:' + route.sourceChatId + ':' + route.destinationChatId,
    }]);
    keyboard.push(await backRow());
    await renderPanel('🔀 FILTROS POR RUTA\n\nSelecciona una ruta para aplicar reglas adicionales solo a ese destino. La prioridad será ruta → canal origen → global.', keyboard);
    return;
  }
  if (section === 'filterroute') {
    const sourceId = Number(parts[2]); const destinationId = Number(parts[3]);
    const routeKey = sourceId + ':' + destinationId;
    const route = await db.select().from(channelRoutes).where(eq(channelRoutes.routeKey, routeKey)).get();
    if (!route || !(await canManageChannel(userId, sourceId)) || !(await canManageChannel(userId, destinationId))) { await answer(query, 'La ruta no existe o no tienes permisos.', true); return; }
    const [globalConfig, channelConfig, ownConfig] = await Promise.all([
      loadFilterScope('global'), loadFilterScope('channel:' + sourceId), loadFilterScope('route:' + routeKey),
    ]);
    const config = mergeFilterConfigs(defaultFilterConfig(), globalConfig, channelConfig, ownConfig);
    const scope = { key: 'route:' + routeKey, type: 'route', sourceId, destinationId, routeKey, label: sourceId + ' → ' + destinationId };
    await renderPanel('🔀 FILTROS DE RUTA\n' + scope.label + '\n\n' + filterSummary(config) + '\n\nEsta configuración tiene prioridad sobre el canal y la configuración global.', filterSettingsKeyboard(scope, config));
    return;
  }
  if (section === 'filterglobal') {
    if (userId !== OWNER_ID) { await answer(query, 'Solo el propietario puede modificar los filtros globales.', true); return; }
    const scope = { key: 'global', type: 'global', channelId: null, label: 'GLOBAL' };
    const config = mergeFilterConfigs(defaultFilterConfig(), await loadFilterScope(scope.key));
    await renderPanel('🌐 FILTROS GLOBALES\n\n' + filterSummary(config) + '\n\nLos canales heredan estos valores mientras no tengan una personalización individual.', filterSettingsKeyboard(scope, config));
    return;
  }
  if (section === 'filterchannels') {
    const rows = await managedChannels(userId);
    const keyboard = rows.map(row => [{ text: String(row.title || row.chatId).slice(0, 42), callback_data: 'admin:filterchannel:' + row.chatId }]);
    keyboard.push(await backRow());
    await renderPanel('📢 FILTROS POR CANAL\n\nSelecciona un canal para crear excepciones. Los valores no configurados seguirán heredándose de la configuración global.', keyboard);
    return;
  }
  if (section === 'filterchannel') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) { await answer(query, 'No tienes permiso para configurar este canal.', true); return; }
    const channel = await db.select().from(channels).where(eq(channels.chatId, channelId)).get();
    const scope = { key: 'channel:' + channelId, type: 'channel', channelId, label: String(channel?.title || channelId) };
    const [globalConfig, ownConfig] = await Promise.all([loadFilterScope('global'), loadFilterScope(scope.key)]);
    const config = mergeFilterConfigs(defaultFilterConfig(), globalConfig, ownConfig);
    await renderPanel('📢 FILTROS DEL CANAL\n' + scope.label + '\n\n' + filterSummary(config) + '\n\nLos cambios aquí solo afectan a este canal.', filterSettingsKeyboard(scope, config));
    return;
  }
  if (section === 'filtertoggle') {
    const scope = filterScopeFromParts(parts);
    const field = String(parts[scope?.type === 'channel' ? 4 : scope?.type === 'route' ? 5 : 3] || '');
    const allowed = ['whitelist','blockedWords','regex','limits','time','days','links','media','specific','signatures','quota'];
    const permitted = scope && (scope.type === 'global' && userId === OWNER_ID || (scope.type === 'channel' && await canManageChannel(userId, scope.channelId)) || (scope.type === 'route' && await canManageChannel(userId, scope.sourceId) && await canManageChannel(userId, scope.destinationId)));
    if (!permitted || !allowed.includes(field)) { await answer(query, 'Configuración no válida o sin permisos.', true); return; }
    const stored = await loadFilterScope(scope.key);
    const globalConfig = scope.type === 'global' ? {} : await loadFilterScope('global');
    const channelConfig = scope.type === 'route' ? await loadFilterScope('channel:' + scope.sourceId) : {};
    const effective = mergeFilterConfigs(defaultFilterConfig(), globalConfig, channelConfig, stored);
    const enabled = !effective[field].enabled;
    stored[field] = { ...(stored[field] || {}), enabled };
    await saveFilterScope(scope.key, scope.type, scope.channelId, stored, userId);
    await answer(query, field + (enabled ? ' activado.' : ' desactivado.'));
    const nextEffective = mergeFilterConfigs(defaultFilterConfig(), globalConfig, channelConfig, stored);
    await renderPanel('🔏 FILTROS · ' + scope.label + '\n\n' + filterSummary(nextEffective), filterSettingsKeyboard(scope, nextEffective));
    return;
  }
  if (section === 'filterinput') {
    const scope = filterScopeFromParts(parts);
    const field = String(parts[scope?.type === 'channel' ? 4 : scope?.type === 'route' ? 5 : 3] || '');
    const allowed = ['whitelist','blockedWords','regex','limits','time','days','links','media','specific','signatures','quota'];
    const permitted = scope && (scope.type === 'global' && userId === OWNER_ID || (scope.type === 'channel' && await canManageChannel(userId, scope.channelId)) || (scope.type === 'route' && await canManageChannel(userId, scope.sourceId) && await canManageChannel(userId, scope.destinationId)));
    if (!permitted || !allowed.includes(field)) { await answer(query, 'Configuración no válida o sin permisos.', true); return; }
    const prompts = {
      whitelist: 'Envía palabras o frases permitidas, una por línea. Opciones: ANY o ALL; MATCH:EXACT o MATCH:PARTIAL; CASE:SENSITIVE o CASE:INSENSITIVE; SEARCH:TEXT, SEARCH:CAPTION o SEARCH:BOTH. Después escribe las frases.',
      blockedWords: 'Envía palabras o frases bloqueadas, una por línea. Opciones: MATCH:EXACT o MATCH:PARTIAL; CASE:SENSITIVE o CASE:INSENSITIVE; SEARCH:TEXT, SEARCH:CAPTION o SEARCH:BOTH. Después escribe las frases.',
      regex: 'Envía la expresión regular. Ejemplo: \\b(promo|gratis)\\b. Puedes usar /expresión/flags.',
      limits: 'Envía MAX_CARACTERES | MAX_LINEAS. Usa 0 para desactivar uno de los límites. Ejemplo: 1000 | 12.',
      time: 'Envía una franja por línea en formato HH:MM-HH:MM. Ejemplo: 09:00-13:00\n16:00-21:00. Puedes añadir TZ:America/Mexico_City. Usa CLEAR para quitar franjas.',
      days: 'Envía los días que se omitirán separados por coma: 1=lunes, 2=martes, … 7=domingo. Ejemplo: 6,7. CLEAR para ninguno.',
      links: 'Escribe TEXT, BUTTONS o BOTH para bloquear enlaces en texto/descripción, botones inline o ambos.',
      media: 'Envía los tipos de medios que quieres bloquear separados por coma: text, photo, video, gif, audio, voice, document, video_note, sticker, album.',
      specific: 'Envía FORWARDED para bloquear reenvíos, BOTS para bloquear mensajes identificados como enviados por bots, REPEAT:MINUTOS para bloquear duplicados, o PATTERN: texto para añadir patrones repetitivos excluidos.',
      signatures: 'Envía las firmas de administradores autorizadas, una por línea. Opciones: MATCH:EXACT o MATCH:PARTIAL; CASE:SENSITIVE o CASE:INSENSITIVE. Escribe REQUIRE para exigir una firma no vacía.',
      quota: 'Envía MAX_MENSAJES | MINUTOS | MAX_DIARIO (opcional). Ejemplo: 5 | 25 | 50. Usa 0 | 25 | 0 para desactivar ambos límites.',
    };
    await answer(query);
    await api.sendMessage({ chat_id: chatId, text: '[CBFILTERINPUT:' + scope.key + ':' + field + ']\n' + prompts[field], reply_markup: { force_reply: true, selective: true } });
    await renderPanel('Esperando la configuración de ' + field + ' para ' + scope.label + '.', [[{ text: '🔙 Volver', callback_data: scope.type === 'global' ? 'admin:filterglobal' : scope.type === 'route' ? 'admin:filterroute:' + scope.sourceId + ':' + scope.destinationId : 'admin:filterchannel:' + scope.channelId }]]);
    return;
  }
  if (section === 'filterbehaviors') {
    const scope = filterScopeFromParts(parts);
    const permitted = scope && (scope.type === 'global' && userId === OWNER_ID || (scope.type === 'channel' && await canManageChannel(userId, scope.channelId)) || (scope.type === 'route' && await canManageChannel(userId, scope.sourceId) && await canManageChannel(userId, scope.destinationId)));
    if (!permitted) { await answer(query, 'Sin permisos.', true); return; }
    const stored = await loadFilterScope(scope.key);
    const globalConfig = scope.type === 'global' ? {} : await loadFilterScope('global');
    const channelConfig = scope.type === 'route' ? await loadFilterScope('channel:' + scope.sourceId) : {};
    const config = mergeFilterConfigs(defaultFilterConfig(), globalConfig, channelConfig, stored);
    const names = [
      ['whitelist','Lista blanca'], ['blockedWords','Palabras bloqueadas'], ['regex','Regex'],
      ['limits','Caracteres y líneas'], ['time','Franjas horarias'], ['days','Días excluidos'],
      ['links','Enlaces'], ['media','Medios'], ['specific','Bloqueos específicos'],
      ['signatures','Firmas'], ['quota','Límite de publicaciones'],
    ];
    const scopePath = scope.type === 'route' ? 'route:' + scope.sourceId + ':' + scope.destinationId : scope.type + (scope.channelId == null ? '' : ':' + scope.channelId);
    const keyboard = names.map(([key,label]) => [{
      text: label + ': ' + ((config.rejection?.perFilter?.[key] || config.rejection?.default) === 'review' ? '⏳ Revisión' : '🚫 Descartar'),
      callback_data: 'admin:filterbehavioritem:' + scopePath + ':' + key,
    }]);
    keyboard.push([{ text: '🔙 Volver', callback_data: scope.type === 'global' ? 'admin:filterglobal' : scope.type === 'route' ? 'admin:filterroute:' + scope.sourceId + ':' + scope.destinationId : 'admin:filterchannel:' + scope.channelId }]);
    await renderPanel('⚖️ RECHAZO INDIVIDUAL POR FILTRO\n\nElige qué debe ocurrir cuando cada filtro rechace una publicación.', keyboard);
    return;
  }
  if (section === 'filterbehavioritem') {
    const scope = filterScopeFromParts(parts);
    const field = String(parts[scope?.type === 'channel' ? 4 : scope?.type === 'route' ? 5 : 3] || '');
    const allowed = ['whitelist','blockedWords','regex','limits','time','days','links','media','specific','signatures','quota'];
    const permitted = scope && (scope.type === 'global' && userId === OWNER_ID || (scope.type === 'channel' && await canManageChannel(userId, scope.channelId)) || (scope.type === 'route' && await canManageChannel(userId, scope.sourceId) && await canManageChannel(userId, scope.destinationId)));
    if (!permitted || !allowed.includes(field)) { await answer(query, 'Sin permisos.', true); return; }
    const stored = await loadFilterScope(scope.key);
    const globalConfig = scope.type === 'global' ? {} : await loadFilterScope('global');
    const channelConfig = scope.type === 'route' ? await loadFilterScope('channel:' + scope.sourceId) : {};
    const effective = mergeFilterConfigs(defaultFilterConfig(), globalConfig, channelConfig, stored);
    const current = effective.rejection?.perFilter?.[field] || effective.rejection?.default || 'discard';
    const next = current === 'review' ? 'discard' : 'review';
    stored.rejection = { ...(stored.rejection || {}), perFilter: { ...(stored.rejection?.perFilter || {}), [field]: next } };
    await saveFilterScope(scope.key, scope.type, scope.channelId, stored, userId);
    await answer(query, next === 'review' ? 'Este filtro enviará los rechazos a revisión.' : 'Este filtro descartará automáticamente.');
    const scopePath = scope.type === 'route' ? 'route:' + scope.sourceId + ':' + scope.destinationId : scope.type + (scope.channelId == null ? '' : ':' + scope.channelId);
    const keyboard = [[{ text: '🔙 Volver a comportamientos', callback_data: 'admin:filterbehaviors:' + scopePath }]];
    await renderPanel('⚖️ ' + field + ': ' + (next === 'review' ? '⏳ REVISIÓN' : '🚫 DESCARTAR'), keyboard);
    return;
  }
  if (section === 'filterbehavior') {
    const scope = filterScopeFromParts(parts);
    const permitted = scope && (scope.type === 'global' && userId === OWNER_ID || (scope.type === 'channel' && await canManageChannel(userId, scope.channelId)) || (scope.type === 'route' && await canManageChannel(userId, scope.sourceId) && await canManageChannel(userId, scope.destinationId)));
    if (!permitted) { await answer(query, 'Sin permisos.', true); return; }
    const stored = await loadFilterScope(scope.key);
    const globalConfig = scope.type === 'global' ? {} : await loadFilterScope('global');
    const channelConfig = scope.type === 'route' ? await loadFilterScope('channel:' + scope.sourceId) : {};
    const effective = mergeFilterConfigs(defaultFilterConfig(), globalConfig, channelConfig, stored);
    const nextBehavior = effective.rejection.default === 'review' ? 'discard' : 'review';
    stored.rejection = { ...(stored.rejection || {}), default: nextBehavior };
    await saveFilterScope(scope.key, scope.type, scope.channelId, stored, userId);
    await answer(query, nextBehavior === 'review' ? 'Los rechazos irán a revisión.' : 'Los rechazos se descartarán.');
    const nextEffective = mergeFilterConfigs(defaultFilterConfig(), globalConfig, channelConfig, stored);
    await renderPanel('🔏 FILTROS · ' + scope.label + '\n\n' + filterSummary(nextEffective), filterSettingsKeyboard(scope, nextEffective));
    return;
  }
  if (section === 'filterresetroute') {
    const sourceId = Number(parts[2]); const destinationId = Number(parts[3]);
    const routeKey = sourceId + ':' + destinationId;
    const route = await db.select().from(channelRoutes).where(eq(channelRoutes.routeKey, routeKey)).get();
    if (!route || !(await canManageChannel(userId, sourceId)) || !(await canManageChannel(userId, destinationId))) { await answer(query, 'Sin permisos.', true); return; }
    await db.delete(filterConfigs).where(eq(filterConfigs.scopeKey, 'route:' + routeKey)).run();
    await answer(query, 'La ruta vuelve a heredar del canal y de la configuración global.');
    await renderPanel('♻️ Se eliminó la personalización de filtros de esta ruta.', [[{ text: '🔙 Volver a filtros de ruta', callback_data: 'admin:filterroute:' + sourceId + ':' + destinationId }]]);
    return;
  }
  if (section === 'filterreset') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) { await answer(query, 'Sin permisos.', true); return; }
    await db.delete(filterConfigs).where(eq(filterConfigs.scopeKey, 'channel:' + channelId)).run();
    await answer(query, 'El canal vuelve a heredar la configuración global.');
    await renderPanel('♻️ Se eliminó la personalización de filtros del canal. Ahora hereda la configuración global.', [[{ text: '🔙 Volver a filtros del canal', callback_data: 'admin:filterchannel:' + channelId }]]);
    return;
  }

  if (section === 'open') {
    await answer(query);
    await renderPanel((await navText('panel_title')) + '\nCANALES-BOT\n' + (await navText('panel_description')));
    return;
  }
  if (section === 'close') {
    await answer(query);
    if (message?.message_id) await api.deleteMessage({ chat_id: chatId, message_id: message.message_id });
    return;
  }
  if (section === 'back') {
    await answer(query);
    await renderPanel((await navText('panel_title')) + '\nCANALES-BOT\n' + (await navText('panel_description')));
    return;
  }
  if (section === 'toggle') {
    const kind = parts[2];
    const channelId = Number(parts[3]);
    if (!Number.isSafeInteger(channelId) || !['welcome', 'captcha', 'correction'].includes(kind)) {
      await answer(query, 'Configuración no válida.', true);
      return;
    }
    const row = await ensureChannelSettings(channelId);
    if (!row) { await answer(query, 'No se pudo inicializar la configuración del canal. Intenta de nuevo.', true); return; }
    if (!(await canManageChannel(userId, channelId))) { await answer(query, 'No tienes permiso para administrar ese canal.', true); return; }
    const column = kind === 'welcome' ? 'welcomeEnabled' : kind === 'captcha' ? 'captchaEnabled' : 'textCorrectionEnabled';
    const enabled = Number(row[column]) ? 0 : 1;
    await db.update(channelSettings).set({ [column]: enabled, updatedAt: Date.now() }).where(eq(channelSettings.channelId, channelId)).run();
    await answer(query, `${kind === 'welcome' ? 'Bienvenida' : kind === 'captcha' ? 'CAPTCHA' : 'Corrección de texto'} ${enabled ? 'activado' : 'desactivado'}`);
    const rows = await managedChannels(userId);
    const settingsRows = [];
    for (const channel of rows) {
      const setting = await db.select().from(channelSettings).where(eq(channelSettings.channelId, channel.chatId)).get();
      settingsRows.push({ ...channel, welcomeEnabled: setting?.welcomeEnabled ?? 0, captchaEnabled: setting?.captchaEnabled ?? 0 });
    }
    const keyboard = channelButtons(settingsRows, kind);
    keyboard.push(await backRow());
    await renderPanel((kind === 'welcome' ? '👋 BIENVENIDA POR CANAL' : kind === 'captcha' ? '🧩 CAPTCHA POR CANAL' : '✍️ CORRECCIÓN POR CANAL') + '\nPulsa un canal para alternar la función.', keyboard);
    return;
  }

  if (section === 'channelactive') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso para administrar ese canal.', true); return;
    }
    const channel = await db.select().from(channels).where(eq(channels.chatId, channelId)).get();
    if (!channel) { await answer(query, 'El canal ya no está registrado.', true); return; }
    const active = Number(channel.active) ? 0 : 1;
    await db.update(channels).set({ active }).where(eq(channels.chatId, channelId)).run();
    await answer(query, active ? 'Procesamiento del canal activado.' : 'Procesamiento del canal desactivado.');
    await renderPanel('📣 ADMINISTRACIÓN DE CANALES\n\nActiva o pausa el procesamiento automático por canal. Pulsa el nombre para configurar opciones individuales.', channelManagementButtons(await managedChannels(userId)));
    return;
  }
  if (section === 'channeldelete') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso para administrar ese canal.', true); return;
    }
    const channel = await db.select().from(channels).where(eq(channels.chatId, channelId)).get();
    if (!channel) { await answer(query, 'El canal ya no está registrado.', true); return; }
    await answer(query);
    await renderPanel('⚠️ CONFIRMAR ELIMINACIÓN\n\nSe quitará ' + String(channel.title || channelId) + ' (' + channelId + ') y su configuración individual. Las publicaciones ya enviadas a Telegram no se borrarán.', [
      [{ text: '🗑️ Sí, eliminar configuración', callback_data: 'admin:channeldeleteconfirm:' + channelId }],
      [{ text: '🔙 Cancelar', callback_data: 'admin:channels' }],
    ]);
    return;
  }
  if (section === 'channeldeleteconfirm') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso para administrar ese canal.', true); return;
    }
    await db.delete(templates).where(eq(templates.channelId, channelId)).run();
    await db.delete(channels).where(eq(channels.chatId, channelId)).run();
    await db.delete(channelSettings).where(eq(channelSettings.channelId, channelId)).run();
    await db.delete(channelRoutes).where(eq(channelRoutes.sourceChatId, channelId)).run();
    await db.delete(channelRoutes).where(eq(channelRoutes.destinationChatId, channelId)).run();
    await answer(query, 'Canal y configuración eliminados.');
    await renderPanel('📣 ADMINISTRACIÓN DE CANALES\n\nCanal eliminado de la configuración. Las publicaciones ya enviadas no se borran.', channelManagementButtons(await managedChannels(userId)));
    return;
  }
  if (section === 'channeltest') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso para administrar ese canal.', true); return;
    }
    await answer(query, 'Comprobando acceso y permisos…');
    try {
      const bot = await api.getMe();
      const [channel, membership] = await Promise.all([
        api.getChat({ chat_id: channelId }),
        api.getChatMember({ chat_id: channelId, user_id: bot.id }),
      ]);
      const isAdmin = membership?.status === 'administrator' || membership?.status === 'creator';
      const canPost = membership?.status === 'creator' || Boolean(membership?.can_post_messages);
      const canEdit = membership?.status === 'creator' || Boolean(membership?.can_edit_messages);
      const canDelete = membership?.status === 'creator' || Boolean(membership?.can_delete_messages);
      const report = [
        '🧪 RESULTADO DE PRUEBA',
        'Canal: ' + String(channel?.title || channel?.username || channelId),
        'ID: ' + channelId,
        'Bot administrador: ' + (isAdmin ? 'Sí' : 'No'),
        'Publicar mensajes: ' + (canPost ? 'Sí' : 'No'),
        'Editar mensajes: ' + (canEdit ? 'Sí' : 'No'),
        'Eliminar mensajes: ' + (canDelete ? 'Sí' : 'No'),
        '',
        isAdmin && canPost ? '✅ El canal está listo para las funciones de publicación que tienen permiso.' : '⚠️ Añade el bot como administrador y concede los permisos necesarios.',
        'Esta prueba no publica ni elimina mensajes.',
      ].join('\n');
      await renderPanel(report, [[{ text: '🔙 Volver a configuración', callback_data: 'admin:channelsettings:' + channelId }]]);
    } catch (error) {
      console.log('Falló la prueba de permisos del canal', channelId, String(error));
      await renderPanel('⚠️ No pude consultar el canal. Comprueba que el ID sea correcto y que el bot siga dentro del canal como administrador. Esta prueba no publicó ningún mensaje.', [
        [{ text: '🔙 Volver a configuración', callback_data: 'admin:channelsettings:' + channelId }],
      ]);
    }
    return;
  }
  if (section === 'cleanup') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso para administrar ese canal.', true); return;
    }
    const scopeKey = 'cleanup:' + channelId;
    const existing = await db.select().from(filterConfigs).where(eq(filterConfigs.scopeKey, scopeKey)).get();
    let config = {};
    try { config = existing ? JSON.parse(existing.configJson || '{}') : {}; } catch {}
    const enabled = config.enabled === false;
    const values = {
      scopeKey, scopeType: 'channel', channelId, routeKey: null,
      configJson: JSON.stringify({ enabled }),
      updatedBy: userId, updatedAt: Date.now(),
    };
    await db.insert(filterConfigs).values(values).onConflictDoUpdate({
      target: filterConfigs.scopeKey,
      set: { configJson: values.configJson, updatedBy: values.updatedBy, updatedAt: values.updatedAt },
    }).run();
    await answer(query, enabled ? 'Autolimpieza activada.' : 'Autolimpieza desactivada.');
    const channel = await db.select().from(channels).where(eq(channels.chatId, channelId)).get();
    await renderPanel('🧹 AUTOLIMPIEZA\n\nCanal: ' + String(channel?.title || channelId) +
      '\nEstado: ' + (enabled ? '🟢 ACTIVADA' : '⚪ DESACTIVADA') +
      '\n\nSe eliminan solo mensajes de servicio de Telegram. Las publicaciones normales, mensajes de usuarios y contenido multimedia se conservan. El bot necesita permiso para eliminar mensajes.', [
        [{ text: '🔄 ' + (enabled ? 'Desactivar autolimpieza' : 'Activar autolimpieza'), callback_data: 'admin:cleanup:' + channelId }],
        [{ text: '🔙 Volver a configuración', callback_data: 'admin:channelsettings:' + channelId }],
      ]);
    return;
  }
  if (section === 'channelsettings') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso para administrar ese canal.', true); return;
    }
    const channel = await db.select().from(channels).where(eq(channels.chatId, channelId)).get();
    if (!channel) { await answer(query, 'El canal ya no está registrado.', true); return; }
    const setting = await ensureChannelSettings(channelId);
    const cleanupRow = await db.select().from(filterConfigs).where(eq(filterConfigs.scopeKey, 'cleanup:' + channelId)).get();
    let cleanupConfig = {};
    try { cleanupConfig = cleanupRow ? JSON.parse(cleanupRow.configJson || '{}') : {}; } catch {}
    const cleanupEnabled = cleanupConfig.enabled !== false;
    await answer(query);
    await renderPanel('⚙️ CONFIGURACIÓN INDIVIDUAL\n\n' + String(channel.title || channelId) + ' (' + channelId + ')\nProcesamiento: ' + (channel.active ? 'ACTIVO' : 'PAUSADO') + '\nBienvenida: ' + (setting?.welcomeEnabled ? 'ON' : 'OFF') + '\nCAPTCHA: ' + (setting?.captchaEnabled ? 'ON' : 'OFF') + '\nCorrección de texto: ' + (setting?.textCorrectionEnabled ? 'ON' : 'OFF') + '\nAutolimpieza: ' + (cleanupEnabled ? 'ACTIVA' : 'DESACTIVADA') + '\nHashtags: ' + (setting?.hashtags || '(sin configurar)') + '\n\nLa autolimpieza elimina únicamente mensajes de servicio de Telegram (entradas/salidas, cambios de título/foto, mensajes fijados y eventos automáticos). No elimina publicaciones normales.', [
      [{ text: '🧹 Autolimpieza: ' + (cleanupEnabled ? '🟢 ACTIVADA' : '⚪ DESACTIVADA'), callback_data: 'admin:cleanup:' + channelId }],
      [{ text: '📝 Plantillas de publicaciones', callback_data: 'admin:templatechannel:' + channelId }],
      [{ text: '#️⃣ Hashtags ' + (setting?.hashtags ? '🟢' : '⚪'), callback_data: 'admin:hashtagchannel:' + channelId }],
      [{ text: '🔘 Botones interactivos', callback_data: 'admin:buttonchannel:' + channelId }],
      [{ text: '✍️ Firma personalizada ' + (setting?.signatureEnabled ? '🟢' : '⚪'), callback_data: 'admin:signaturetoggle:' + channelId }],
      [{ text: '🖊️ Editar firma', callback_data: 'admin:signatureedit:' + channelId }, { text: '👁️ Vista previa firma', callback_data: 'admin:signaturepreview:' + channelId }],
      [{ text: '✍️ Corrección ' + (setting?.textCorrectionEnabled ? '🟢' : '⚪'), callback_data: 'admin:toggle:correction:' + channelId }],
      [{ text: '👋 Bienvenida ' + (setting?.welcomeEnabled ? '🟢' : '⚪'), callback_data: 'admin:toggle:welcome:' + channelId }, { text: '🧩 CAPTCHA ' + (setting?.captchaEnabled ? '🟢' : '⚪'), callback_data: 'admin:toggle:captcha:' + channelId }],
      [{ text: '✏️ Editar bienvenida', callback_data: 'admin:welcomeedit:' + channelId }],
      [{ text: '🧪 Probar permisos del canal', callback_data: 'admin:channeltest:' + channelId }],
      [{ text: '🔙 Volver a canales', callback_data: 'admin:channels' }],
    ]);
    return;
  }
  if (section === 'signaturetoggle') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) { await answer(query, 'No tienes permiso para administrar ese canal.', true); return; }
    const current = await ensureChannelSettings(channelId);
    if (!current) { await answer(query, 'No se pudo inicializar la configuración del canal.', true); return; }
    const enabled = Number(current.signatureEnabled) ? 0 : 1;
    await db.update(channelSettings).set({ signatureEnabled: enabled, updatedAt: Date.now() }).where(eq(channelSettings.channelId, channelId)).run();
    await answer(query, enabled ? 'Firma activada.' : 'Firma desactivada.');
    const channel = await db.select().from(channels).where(eq(channels.chatId, channelId)).get();
    await renderPanel('✍️ FIRMA PERSONALIZADA\nCanal: ' + String(channel?.title || channelId) + '\nEstado: ' + (enabled ? 'ACTIVA' : 'DESACTIVADA') + '\nTexto: ' + (current?.signatureText || '(sin configurar)'), [
      [{ text: '🖊️ Editar firma', callback_data: 'admin:signatureedit:' + channelId }, { text: '👁️ Vista previa', callback_data: 'admin:signaturepreview:' + channelId }],
      [{ text: '🔙 Volver a configuración', callback_data: 'admin:channelsettings:' + channelId }],
    ]);
    return;
  }
  if (section === 'signatureedit') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) { await answer(query, 'No tienes permiso para administrar ese canal.', true); return; }
    await answer(query);
    await api.sendMessage({ chat_id: chatId, text: '[CBINPUT:signature:' + channelId + ']\n✍️ Responde con el texto de la firma de este canal. Puedes usar varias líneas y variables como {canal} y {fecha}.', reply_markup: { force_reply: true, selective: true } });
    await renderPanel('La firma se guarda por canal. Puedes activarla o desactivarla cuando quieras; usa Vista previa para revisar un ejemplo.', [[{ text: '🔙 Volver a configuración', callback_data: 'admin:channelsettings:' + channelId }]]);
    return;
  }
  if (section === 'signaturepreview') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) { await answer(query, 'No tienes permiso para administrar ese canal.', true); return; }
    const setting = await db.select().from(channelSettings).where(eq(channelSettings.channelId, channelId)).get();
    const channel = await db.select().from(channels).where(eq(channels.chatId, channelId)).get();
    const sampleDate = new Intl.DateTimeFormat('es-MX', { timeZone: 'America/Mexico_City', dateStyle: 'medium', timeStyle: 'short' }).format(new Date());
    const preview = String(setting?.signatureText || '').replace(/\{canal\}/gi, String(channel?.title || channelId)).replace(/\{fecha\}/gi, sampleDate);
    await answer(query);
    await api.sendMessage({ chat_id: chatId, text: '👁️ VISTA PREVIA DE FIRMA\nCanal: ' + String(channel?.title || channelId) + '\nEstado: ' + (Number(setting?.signatureEnabled) ? 'ACTIVA' : 'DESACTIVADA') + '\n\n' + (preview || '(No hay firma configurada)') });
    await renderPanel('La vista previa es un ejemplo; la firma se añade solo cuando está activada y Telegram permite editar el mensaje.', [[{ text: '🖊️ Editar firma', callback_data: 'admin:signatureedit:' + channelId }], [{ text: '🔙 Volver a configuración', callback_data: 'admin:channelsettings:' + channelId }]]);
    return;
  }

  if (section === 'welcomeedit') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso para administrar ese canal.', true); return;
    }
    await answer(query);
    await api.sendMessage({ chat_id: chatId, text: '[CBINPUT:welcome:' + channelId + ']\n✍️ Responde a este mensaje con el texto completo de bienvenida. Variables: {mencion}, {nombre}, {username}, {userid}, {canal}.', reply_markup: { force_reply: true, selective: true } });
    await renderPanel('El texto se guardará solo para este canal.', [
      [{ text: '🔙 Volver a configuración', callback_data: 'admin:channelsettings:' + channelId }],
    ]);
    return;
  }

  if (section === 'buttons') {
    const rows = await managedChannels(userId);
    const keyboard = rows.map(row => [{ text: String(row.title || row.chatId).slice(0, 36), callback_data: 'admin:buttonchannel:' + row.chatId }]);
    keyboard.push(await backRow());
    await renderPanel('🔘 BOTONES POR CANAL\n\nSelecciona el canal al que pertenecen los botones. Se guardan dentro de cada plantilla y no afectan a otros canales.', keyboard);
    return;
  }
  if (section === 'buttonchannel') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso para administrar ese canal.', true); return;
    }
    const channel = await db.select().from(channels).where(eq(channels.chatId, channelId)).get();
    const rows = await db.select().from(templates).where(eq(templates.channelId, channelId)).all();
    const kinds = [['default','⭐ Predeterminada'],['text','💬 Texto'],['photo','🖼️ Fotos'],['video','🎬 Vídeos'],['gif','🎞️ GIF'],['audio','🎧 Audio/voz'],['document','📎 Archivos'],['video_note','🫧 Video burbuja'],['album','🗂️ Álbumes'],['link','🔗 Enlaces'],['forward','↪️ Reenviadas']];
    const keyboard = kinds.map(([kind,label]) => {
      const template = rows.find(row => row.kind === kind);
      let count = 0;
      try { count = JSON.parse(template?.buttonsJson || '[]').reduce((n,row) => n + (Array.isArray(row) ? row.length : 0), 0); } catch {}
      return [{ text: label + ' · ' + (count ? count + ' botón(es)' : 'sin botones'), callback_data: 'admin:buttonkind:' + channelId + ':' + kind }];
    });
    keyboard.push([{ text: '🔙 Volver a canales', callback_data: 'admin:buttons' }]);
    await answer(query);
    await renderPanel('🔘 BOTONES DEL CANAL\n\n' + String(channel?.title || channelId) + ' (' + channelId + ')\nSelecciona el tipo de publicación para consultar, crear o editar su teclado.', keyboard);
    return;
  }
  if (section === 'buttonkind') {
    const channelId = Number(parts[2]); const kind = String(parts[3] || '');
    if (!Number.isSafeInteger(channelId) || !['default','text','photo','video','gif','audio','document','video_note','album','link','forward'].includes(kind) || !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso o el tipo no es válido.', true); return;
    }
    const template = await db.select().from(templates).where(eq(templates.templateKey, channelId + ':' + kind)).get();
    let keyboardData = [];
    try { keyboardData = JSON.parse(template?.buttonsJson || '[]'); } catch {}
    const flat = keyboardData.flat().filter(Boolean);
    const detail = flat.length ? flat.map((button,i) => (i + 1) + '. ' + button.text + ' [' + (button.style || 'normal') + '] — ' + (button.url ? button.url : button.callback_data ? 'acción interna' : button.copy_text?.text ? 'copiar texto' : 'acción especial')).join('\n') : '(sin botones configurados)';
    const individualRows = flat.map((button, index) => [
      { text: '✏️ ' + (index + 1), callback_data: 'admin:buttonedit:' + channelId + ':' + kind + ':' + (index + 1) },
      { text: '🗑️ ' + (index + 1), callback_data: 'admin:buttondelete:' + channelId + ':' + kind + ':' + (index + 1) },
    ]);
    await answer(query);
    await renderPanel('🔘 BOTONES DE LA PLANTILLA\nCanal: ' + channelId + '\nTipo: ' + kind + '\n\n' + detail + '\n\nPulsa editar y responde al mensaje del bot con una línea por fila. Separa botones de la misma fila con |. Ejemplo: Visitar canal - https://t.me/ejemplo\n#g Acceder - https://t.me/ejemplo\n\nEstilos: #p azul, #g verde, #r rojo. Acciones: URL, callback:TEXTO, popup:TEXTO, alert:TEXTO, copy:TEXTO, share:TEXTO. Usa los botones numerados para editar o eliminar individualmente.', [
      ...individualRows,
      [{ text: '➕ Crear/reemplazar teclado completo', callback_data: 'admin:buttoninput:' + channelId + ':' + kind }],
      [{ text: '🗑️ Quitar todos', callback_data: 'admin:buttonclear:' + channelId + ':' + kind }],
      [{ text: '🔙 Volver', callback_data: 'admin:buttonchannel:' + channelId }],
    ]);
    return;
  }
  if (section === 'buttoninput') {
    const channelId = Number(parts[2]); const kind = String(parts[3] || '');
    if (!Number.isSafeInteger(channelId) || !['default','text','photo','video','gif','audio','document','video_note','album','link','forward'].includes(kind) || !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso o el tipo no es válido.', true); return;
    }
    await answer(query);
    await api.sendMessage({ chat_id: chatId, text: '[CBINPUT:buttons:' + channelId + ':' + kind + ']\n✍️ Responde a este mensaje con los botones. Una fila por línea; usa | para varias columnas. Ejemplo:\nVisitar canal - https://t.me/ejemplo | #g Acceder - https://t.me/ejemplo', reply_markup: { force_reply: true, selective: true } });
    await renderPanel('Los botones se guardarán solo en esta plantilla.', [[{ text: '🔙 Volver', callback_data: 'admin:buttonkind:' + channelId + ':' + kind }]]);
    return;
  }
  if (section === 'buttondelete' || section === 'buttonedit') {
    const channelId = Number(parts[2]); const kind = String(parts[3] || ''); const index = Number(parts[4]);
    if (!Number.isSafeInteger(channelId) || !Number.isSafeInteger(index) || index < 1 ||
        !['default','text','photo','video','gif','audio','document','video_note','album','link','forward'].includes(kind) ||
        !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso o el botón no es válido.', true); return;
    }
    const templateKey = channelId + ':' + kind;
    const template = await db.select().from(templates).where(eq(templates.templateKey, templateKey)).get();
    let rows = [];
    try { rows = JSON.parse(template?.buttonsJson || '[]'); } catch {}
    if (!Array.isArray(rows)) rows = [];
    const flat = rows.flatMap((row, rowIndex) => Array.isArray(row) ? row.map((button, columnIndex) => ({ button, rowIndex, columnIndex })) : []);
    const target = flat[index - 1];
    if (!target || !template) { await answer(query, 'Ese botón ya no existe.', true); return; }
    if (section === 'buttondelete') {
      rows[target.rowIndex].splice(target.columnIndex, 1);
      rows = rows.filter(row => Array.isArray(row) && row.length);
      await db.update(templates).set({ buttonsJson: JSON.stringify(rows), updatedBy: userId, updatedAt: Date.now() }).where(eq(templates.templateKey, templateKey)).run();
      await answer(query, 'Botón eliminado.');
      const flatAfter = rows.flat();
      const keyboard = flatAfter.map((button, i) => [
        { text: '✏️ ' + (i + 1), callback_data: 'admin:buttonedit:' + channelId + ':' + kind + ':' + (i + 1) },
        { text: '🗑️ ' + (i + 1), callback_data: 'admin:buttondelete:' + channelId + ':' + kind + ':' + (i + 1) },
      ]);
      keyboard.push([{ text: '➕ Editar teclado completo', callback_data: 'admin:buttoninput:' + channelId + ':' + kind }]);
      keyboard.push([{ text: '🔙 Volver', callback_data: 'admin:buttonchannel:' + channelId }]);
      await renderPanel('🔘 Botón eliminado. Botones restantes: ' + flatAfter.length, keyboard);
      return;
    }
    await answer(query);
    await api.sendMessage({
      chat_id: chatId,
      text: '[CBINPUT:buttonedit:' + channelId + ':' + kind + ':' + index + ']\n✍️ Responde con la nueva definición de un solo botón. Formato: Texto - URL o Texto - popup:Mensaje.',
      reply_markup: { force_reply: true, selective: true },
    });
    await renderPanel('Editando el botón ' + index + ' de la plantilla ' + kind + '.', [[{ text: '🔙 Volver', callback_data: 'admin:buttonkind:' + channelId + ':' + kind }]]);
    return;
  }
  if (section === 'buttonclear') {
    const channelId = Number(parts[2]); const kind = String(parts[3] || '');
    if (!Number.isSafeInteger(channelId) || !['default','text','photo','video','gif','audio','document','video_note','album','link','forward'].includes(kind) || !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso o el tipo no es válido.', true); return;
    }
    const template = await db.select().from(templates).where(eq(templates.templateKey, channelId + ':' + kind)).get();
    if (template) await db.update(templates).set({ buttonsJson: '[]', updatedAt: Date.now(), updatedBy: userId }).where(eq(templates.templateKey, channelId + ':' + kind)).run();
    await answer(query, 'Botones eliminados.');
    await renderPanel('🔘 No hay botones configurados para ' + kind + '.', [[{ text: '🔙 Volver', callback_data: 'admin:buttonkind:' + channelId + ':' + kind }]]);
    return;
  }
  if (section === 'reactions') {
    const destination = await db.select().from(notificationTopics)
      .where(eq(notificationTopics.topicKey, 'reactions')).get();
    await answer(query);
    await renderPanel(
      '❤️ REPORTES DE REACCIONES\n\nLos cambios de reacciones y sus conteos se envían automáticamente al tema central configurado con /setnotifications.\n\nDestino: ' + (destination ? String(destination.chatTitle || destination.chatId) + ' · tema ID ' + destination.messageThreadId : 'No configurado'),
      [[{ text: await navText('back'), callback_data: 'admin:back' }]],
    );
    return;
  }
  // DISTRIBUCIÓN: cada pantalla usa un teclado nuevo, validado y serializable.
  if (section === 'scheduled') {
    const rows = (await db.select().from(scheduledPublications).all())
      .filter(row => Number(row.createdBy) === userId || userId === OWNER_ID)
      .sort((a, b) => Number(a.dueAt) - Number(b.dueAt));
    const active = rows.filter(row => row.status === 'pending');
    const keyboard = [
      [
        { text: '➕ Crear programación', callback_data: 'admin:schedulewizard' },
        { text: '🔄 Recurrentes', callback_data: 'admin:repeatlist' },
        { text: '🔃 Actualizar', callback_data: 'admin:scheduled' },
      ],
    ];
    for (const row of rows.slice(0, 12)) {
      const key = String(row.scheduleKey);
      keyboard.push([
        { text: '⚙️ ' + key.slice(0, 14), callback_data: 'admin:scheduleview:' + key },
        { text: row.status === 'paused' ? '▶️ Reanudar' : '⏸ Pausar', callback_data: 'admin:scheduleaction:' + key + ':' + (row.status === 'paused' ? 'resume' : 'pause') },
        { text: '🗑️', callback_data: 'admin:scheduleaction:' + key + ':cancel' },
      ]);
    }
    keyboard.push([{ text: '🔙 Volver al panel', callback_data: 'admin:back' }]);
    await answer(query);
    await renderPanel('🗓️ PROGRAMACIONES\n\nPendientes: ' + active.length + ' · Total: ' + rows.length +
      (rows.length ? '\n\n' + rows.slice(0, 15).map(row =>
        '• ' + row.scheduleKey + '\n  ' + row.status + ' · ' + new Date(Number(row.dueAt)).toISOString() +
        '\n  Origen ' + row.sourceChatId + ' / mensaje ' + row.sourceMessageId).join('\n') :
        '\n\nTodavía no hay publicaciones programadas.') +
      '\n\nPara crear una programación, pulsa «Crear programación» y sigue el asistente de botones.',
      keyboard);
    return;
  }
  if (section === 'schedulehelp' || section === 'schedulewizard') {
    const rows = await managedChannels(userId);
    const keyboard = [];
    for (let i = 0; i < rows.length; i += 3) keyboard.push(rows.slice(i, i + 3).map(channel => ({
      text: '📤 ' + String(channel.title || channel.chatId).slice(0, 24),
      callback_data: 'admin:schedulefrom:' + Number(channel.chatId),
    })));
    keyboard.push([{ text: '📋 Usar lista guardada', callback_data: 'admin:schedulefromlist' }]);
    keyboard.push([{ text: '🔙 Volver', callback_data: 'admin:scheduled' }]);
    await answer(query);
    await renderPanel('➕ ASISTENTE DE PROGRAMACIÓN\n\n1. Selecciona el canal origen.\n2. Marca uno o varios destinos.\n3. Elige copiar o reenviar y la recurrencia.\n4. Indica el ID del mensaje y la fecha/hora.\n\nNo necesitas comandos. La cola se procesa en ventanas de cinco minutos (UTC).', keyboard);
    return;
  }
  if (section === 'schedulefrom') {
    const sourceId = Number(parts[2]);
    if (!Number.isSafeInteger(sourceId) || !(await canManageChannel(userId, sourceId))) { await answer(query, 'No puedes administrar ese origen.', true); return; }
    const draft = { sourceChatId: sourceId, destinationIds: [], mode: 'copy', intervalMinutes: 0, remainingRuns: 0 };
    await db.insert(botTexts).values({ textKey: 'ui_schedule_' + userId, body: JSON.stringify(draft), updatedBy: userId, updatedAt: Date.now() })
      .onConflictDoUpdate({ target: botTexts.textKey, set: { body: JSON.stringify(draft), updatedBy: userId, updatedAt: Date.now() } }).run();
    const rows = (await managedChannels(userId)).filter(row => Number(row.chatId) !== sourceId);
    const keyboard = [];
    for (let i = 0; i < rows.length; i += 3) keyboard.push(rows.slice(i, i + 3).map(channel => ({
      text: '⬜ ' + String(channel.title || channel.chatId).slice(0, 24),
      callback_data: 'admin:scheduledesttoggle:' + Number(channel.chatId),
    })));
    keyboard.push([{ text: '📄 Copiar', callback_data: 'admin:schedulemode:copy' }, { text: '↪️ Reenviar', callback_data: 'admin:schedulemode:forward' }]);
    keyboard.push([{ text: '⏱ Sin repetir', callback_data: 'admin:scheduleinterval:0' }, { text: '15 min', callback_data: 'admin:scheduleinterval:15' }, { text: '1 h', callback_data: 'admin:scheduleinterval:60' }]);
    keyboard.push([{ text: '🔁 Indefinida', callback_data: 'admin:scheduleruns:0' }, { text: '1 vez', callback_data: 'admin:scheduleruns:1' }, { text: '5 veces', callback_data: 'admin:scheduleruns:5' }]);
    keyboard.push([{ text: '➡️ Continuar', callback_data: 'admin:scheduleconfirm' }]);
    keyboard.push([{ text: '🔙 Cancelar', callback_data: 'admin:scheduled' }]);
    await answer(query);
    await renderPanel('🗓️ CONFIGURAR DESTINOS\nOrigen: ' + sourceId + '\n\nMarca todos los destinos. Después elige el modo y la recurrencia.\n\nModo: COPIAR\nRepetición: DESACTIVADA', keyboard);
    return;
  }
  if (section === 'schedulefromlist') {
    const lists = (await db.select().from(recipientLists).all()).filter(row => Number(row.createdBy) === userId || userId === OWNER_ID);
    const keyboard = [];
    for (let i = 0; i < lists.length; i += 3) keyboard.push(lists.slice(i, i + 3).map(list => ({ text: '📋 ' + String(list.name).slice(0, 24), callback_data: 'admin:schedulelist:' + list.listKey })));
    keyboard.push([{ text: '🔙 Volver', callback_data: 'admin:schedulewizard' }]);
    await answer(query);
    await renderPanel('Selecciona una lista de destinos para utilizarla en una programación.', keyboard);
    return;
  }
  if (section === 'schedulelist') {
    const listKey = String(parts[2] || '');
    const list = await db.select().from(recipientLists).where(eq(recipientLists.listKey, listKey)).get();
    if (!list || (Number(list.createdBy) !== userId && userId !== OWNER_ID)) { await answer(query, 'Lista no disponible.', true); return; }
    const items = await db.select().from(recipientListItems).where(eq(recipientListItems.listKey, listKey)).all();
    if (!items.length) { await answer(query, 'La lista está vacía.', true); return; }
    const rows = await managedChannels(userId);
    const sourceChoices = rows.filter(row => !items.some(item => Number(item.chatId) === Number(row.chatId)));
    const keyboard = [];
    for (let i = 0; i < sourceChoices.length; i += 3) keyboard.push(sourceChoices.slice(i, i + 3).map(channel => ({ text: '📤 ' + String(channel.title || channel.chatId).slice(0, 24), callback_data: 'admin:schedulefromlist_source:' + channel.chatId + ':' + listKey })));
    keyboard.push([{ text: '🔙 Volver', callback_data: 'admin:schedulefromlist' }]);
    await answer(query);
    await renderPanel('Selecciona el canal origen para la lista «' + list.name + '».', keyboard);
    return;
  }
  if (section === 'schedulefromlist_source') {
    const sourceId = Number(parts[2]); const listKey = String(parts[3] || '');
    const list = await db.select().from(recipientLists).where(eq(recipientLists.listKey, listKey)).get();
    if (!Number.isSafeInteger(sourceId) || !(await canManageChannel(userId, sourceId)) || !list || (Number(list.createdBy) !== userId && userId !== OWNER_ID)) { await answer(query, 'Origen o lista no válidos.', true); return; }
    const items = await db.select().from(recipientListItems).where(eq(recipientListItems.listKey, listKey)).all();
    const destinations = [...new Set(items.map(item => Number(item.chatId)))].filter(id => id !== sourceId);
    if (!destinations.length) { await answer(query, 'La lista no tiene destinos válidos distintos del origen.', true); return; }
    const draft = { sourceChatId: sourceId, destinationIds: destinations, mode: 'copy', intervalMinutes: 0, remainingRuns: 0 };
    await db.insert(botTexts).values({ textKey: 'ui_schedule_' + userId, body: JSON.stringify(draft), updatedBy: userId, updatedAt: Date.now() })
      .onConflictDoUpdate({ target: botTexts.textKey, set: { body: JSON.stringify(draft), updatedBy: userId, updatedAt: Date.now() } }).run();
    await answer(query);
    await renderPanel('Lista cargada con ' + destinations.length + ' destinos. Selecciona modo y recurrencia.', [
      [{ text: '📄 Copiar', callback_data: 'admin:schedulemode:copy' }, { text: '↪️ Reenviar', callback_data: 'admin:schedulemode:forward' }],
      [{ text: '⏱ Sin repetir', callback_data: 'admin:scheduleinterval:0' }, { text: '15 min', callback_data: 'admin:scheduleinterval:15' }, { text: '1 h', callback_data: 'admin:scheduleinterval:60' }],
      [{ text: '🔁 Indefinida', callback_data: 'admin:scheduleruns:0' }, { text: '1 vez', callback_data: 'admin:scheduleruns:1' }, { text: '5 veces', callback_data: 'admin:scheduleruns:5' }],
      [{ text: '➡️ Continuar', callback_data: 'admin:scheduleconfirm' }],
      [{ text: '🔙 Cancelar', callback_data: 'admin:scheduled' }],
    ]);
    return;
  }
  if (section === 'scheduledesttoggle' || section === 'schedulemode' || section === 'scheduleinterval' || section === 'scheduleruns') {
    const row = await db.select().from(botTexts).where(eq(botTexts.textKey, 'ui_schedule_' + userId)).get();
    let draft = {};
    try { draft = JSON.parse(row?.body || '{}'); } catch {}
    if (!Number.isSafeInteger(Number(draft.sourceChatId)) || !(await canManageChannel(userId, Number(draft.sourceChatId)))) { await answer(query, 'La sesión del asistente expiró. Inicia otra vez.', true); return; }
    if (section === 'scheduledesttoggle') {
      const id = Number(parts[2]);
      if (!Number.isSafeInteger(id) || id === Number(draft.sourceChatId) || !(await canManageChannel(userId, id))) { await answer(query, 'Destino no válido.', true); return; }
      const selected = new Set((draft.destinationIds || []).map(Number));
      selected.has(id) ? selected.delete(id) : selected.add(id);
      draft.destinationIds = [...selected];
    } else if (section === 'schedulemode') {
      const mode = String(parts[2] || '');
      if (!['copy','forward'].includes(mode)) { await answer(query, 'Modo no válido.', true); return; }
      draft.mode = mode;
    } else if (section === 'scheduleinterval') {
      const interval = Number(parts[2]);
      if (![0,5,10,15,30,60,120,360,1440].includes(interval)) { await answer(query, 'Intervalo no válido.', true); return; }
      draft.intervalMinutes = interval;
    } else {
      const runs = Number(parts[2]);
      if (![0,1,2,3,5,10,20].includes(runs)) { await answer(query, 'Número de repeticiones no válido.', true); return; }
      draft.remainingRuns = runs;
    }
    await db.update(botTexts).set({ body: JSON.stringify(draft), updatedBy: userId, updatedAt: Date.now() }).where(eq(botTexts.textKey, 'ui_schedule_' + userId)).run();
    const rows = (await managedChannels(userId)).filter(channel => Number(channel.chatId) !== Number(draft.sourceChatId));
    const keyboard = [];
    for (let i = 0; i < rows.length; i += 3) keyboard.push(rows.slice(i, i + 3).map(channel => ({
      text: (draft.destinationIds.includes(Number(channel.chatId)) ? '✅ ' : '⬜ ') + String(channel.title || channel.chatId).slice(0, 22),
      callback_data: 'admin:scheduledesttoggle:' + Number(channel.chatId),
    })));
    keyboard.push([{ text: (draft.mode === 'copy' ? '✅ ' : '') + '📄 Copiar', callback_data: 'admin:schedulemode:copy' }, { text: (draft.mode === 'forward' ? '✅ ' : '') + '↪️ Reenviar', callback_data: 'admin:schedulemode:forward' }]);
    keyboard.push([{ text: (draft.intervalMinutes === 0 ? '✅ ' : '') + 'Sin repetir', callback_data: 'admin:scheduleinterval:0' }, { text: (draft.intervalMinutes === 15 ? '✅ ' : '') + '15 min', callback_data: 'admin:scheduleinterval:15' }, { text: (draft.intervalMinutes === 60 ? '✅ ' : '') + '1 h', callback_data: 'admin:scheduleinterval:60' }]);
    keyboard.push([{ text: (draft.remainingRuns === 0 ? '✅ ' : '') + 'Indefinida', callback_data: 'admin:scheduleruns:0' }, { text: (draft.remainingRuns === 1 ? '✅ ' : '') + '1 vez', callback_data: 'admin:scheduleruns:1' }, { text: (draft.remainingRuns === 5 ? '✅ ' : '') + '5 veces', callback_data: 'admin:scheduleruns:5' }]);
    keyboard.push([{ text: '➡️ Continuar', callback_data: 'admin:scheduleconfirm' }]);
    keyboard.push([{ text: '🔙 Cancelar', callback_data: 'admin:scheduled' }]);
    await answer(query, 'Configuración guardada.');
    await renderPanel('🗓️ CONFIGURAR PROGRAMACIÓN\nOrigen: ' + draft.sourceChatId + '\nDestinos seleccionados: ' + draft.destinationIds.length + '\nModo: ' + draft.mode.toUpperCase() + '\nIntervalo: ' + (draft.intervalMinutes ? draft.intervalMinutes + ' min' : 'Sin repetir') + '\nRepeticiones: ' + (draft.intervalMinutes ? (draft.remainingRuns ? draft.remainingRuns : 'Indefinidas') : 'No aplica'), keyboard);
    return;
  }
  if (section === 'scheduleedit') {
    const row = await db.select().from(botTexts).where(eq(botTexts.textKey, 'ui_schedule_' + userId)).get();
    let draft = {}; try { draft = JSON.parse(row?.body || '{}'); } catch {}
    if (!Number.isSafeInteger(Number(draft.sourceChatId))) { await answer(query, 'La sesión del asistente expiró.', true); return; }
    await answer(query);
    const channels = (await managedChannels(userId)).filter(channel => Number(channel.chatId) !== Number(draft.sourceChatId));
    const keyboard = [];
    for (let i = 0; i < channels.length; i += 3) keyboard.push(channels.slice(i, i + 3).map(channel => ({ text: (draft.destinationIds?.includes(Number(channel.chatId)) ? '✅ ' : '⬜ ') + String(channel.title || channel.chatId).slice(0, 22), callback_data: 'admin:scheduledesttoggle:' + Number(channel.chatId) })));
    keyboard.push([{ text: (draft.mode === 'copy' ? '✅ ' : '') + '📄 Copiar', callback_data: 'admin:schedulemode:copy' }, { text: (draft.mode === 'forward' ? '✅ ' : '') + '↪️ Reenviar', callback_data: 'admin:schedulemode:forward' }]);
    keyboard.push([{ text: '⏱ Sin repetir', callback_data: 'admin:scheduleinterval:0' }, { text: '15 min', callback_data: 'admin:scheduleinterval:15' }, { text: '1 h', callback_data: 'admin:scheduleinterval:60' }]);
    keyboard.push([{ text: '🔁 Indefinida', callback_data: 'admin:scheduleruns:0' }, { text: '1 vez', callback_data: 'admin:scheduleruns:1' }, { text: '5 veces', callback_data: 'admin:scheduleruns:5' }]);
    keyboard.push([{ text: '➡️ Continuar', callback_data: 'admin:scheduleconfirm' }]);
    keyboard.push([{ text: '🔙 Cancelar', callback_data: 'admin:scheduled' }]);
    await renderPanel(['🗓️ CONFIGURAR PROGRAMACIÓN', 'Origen: ' + draft.sourceChatId, 'Destinos: ' + (draft.destinationIds || []).length, 'Modo: ' + String(draft.mode || 'copy').toUpperCase()].join('\n'), keyboard);
    return;
  }
  if (section === 'scheduleconfirm') {
    const row = await db.select().from(botTexts).where(eq(botTexts.textKey, 'ui_schedule_' + userId)).get();
    let draft = {};
    try { draft = JSON.parse(row?.body || '{}'); } catch {}
    if (!Number.isSafeInteger(Number(draft.sourceChatId)) || !(await canManageChannel(userId, Number(draft.sourceChatId))) || !Array.isArray(draft.destinationIds) || !draft.destinationIds.length) { await answer(query, 'Selecciona al menos un destino válido.', true); return; }
    for (const id of draft.destinationIds) if (!(await canManageChannel(userId, Number(id)))) { await answer(query, 'Uno de los destinos ya no está disponible.', true); return; }
    await answer(query);
    await api.sendMessage({ chat_id: chatId, text: '[CBSCHEDULE:' + userId + ']\nEnvía el ID del mensaje y la fecha/hora local de México en una línea, separados por |.\nEjemplo: 1234 | 2026-12-01 18:30\nLa fecha debe ser futura. La programación se procesa en ventanas de cinco minutos.', reply_markup: { force_reply: true, selective: true } });
    await renderPanel('Último paso: responde al mensaje anterior con ID_MENSAJE | AAAA-MM-DD HH:mm.', [[{ text: '🔙 Volver a ajustar', callback_data: 'admin:scheduleedit' }]]);
    return;
  }
  if (section === 'scheduleview') {
    const key = String(parts[2] || '');
    const row = await db.select().from(scheduledPublications).where(eq(scheduledPublications.scheduleKey, key)).get();
    if (!row || (Number(row.createdBy) !== userId && userId !== OWNER_ID)) { await answer(query, 'Programación no encontrada o sin permisos.', true); return; }
    const targets = await db.select().from(scheduledPublicationTargets).where(eq(scheduledPublicationTargets.scheduleKey, key)).all();
    let payload = {}; try { payload = JSON.parse(row.payloadJson || '{}'); } catch {}
    const repeat = await db.select().from(repeatJobs).where(eq(repeatJobs.scheduleKey, key)).get();
    await answer(query);
    await renderPanel('🗓️ DETALLE DE PROGRAMACIÓN\nClave: ' + key + '\nEstado: ' + row.status + '\nOrigen: ' + row.sourceChatId + ' · mensaje ' + row.sourceMessageId + '\nDestinos: ' + targets.map(item => item.destinationChatId).join(', ') + '\nModo: ' + String(payload.mode || 'copy').toUpperCase() + '\nFecha: ' + new Date(Number(row.dueAt)).toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }) + '\nRecurrencia: ' + (repeat ? 'cada ' + repeat.intervalMinutes + ' min · ' + (Number(repeat.remainingRuns) === -1 ? 'indefinida' : repeat.remainingRuns + ' restantes') : 'No'), [
      [{ text: row.status === 'paused' ? '▶️ Reanudar' : '⏸ Pausar', callback_data: 'admin:scheduleaction:' + key + ':' + (row.status === 'paused' ? 'resume' : 'pause') }, { text: '🗑️ Cancelar', callback_data: 'admin:scheduleaction:' + key + ':cancel' }],
      [{ text: '🔙 Volver a programaciones', callback_data: 'admin:scheduled' }],
    ]);
    return;
  }
  if (section === 'scheduleaction') {
    const key = String(parts[2] || ''); const action = String(parts[3] || '');
    const row = await db.select().from(scheduledPublications).where(eq(scheduledPublications.scheduleKey, key)).get();
    if (!row || (Number(row.createdBy) !== userId && userId !== OWNER_ID) || !['pause','resume','cancel'].includes(action)) { await answer(query, 'Programación no disponible o sin permisos.', true); return; }
    const repeat = await db.select().from(repeatJobs).where(eq(repeatJobs.scheduleKey, key)).get();
    if (action === 'pause') {
      await db.update(scheduledPublications).set({ status: 'paused' }).where(eq(scheduledPublications.scheduleKey, key)).run();
      if (repeat) await db.update(repeatJobs).set({ active: 0 }).where(eq(repeatJobs.repeatKey, repeat.repeatKey)).run();
    } else if (action === 'resume') {
      const nextAt = repeat ? Math.max(Number(repeat.nextRunAt) || 0, Date.now() + 60000) : Math.max(Number(row.dueAt), Date.now() + 60000);
      await db.update(scheduledPublications).set({ status: 'pending', dueAt: nextAt, processedAt: null }).where(eq(scheduledPublications.scheduleKey, key)).run();
      if (repeat) await db.update(repeatJobs).set({ active: 1, nextRunAt: nextAt }).where(eq(repeatJobs.repeatKey, repeat.repeatKey)).run();
    } else {
      await db.update(scheduledPublications).set({ status: 'cancelled', processedAt: Date.now() }).where(eq(scheduledPublications.scheduleKey, key)).run();
      if (repeat) await db.update(repeatJobs).set({ active: 0 }).where(eq(repeatJobs.repeatKey, repeat.repeatKey)).run();
    }
    await answer(query, action === 'pause' ? 'Programación pausada.' : action === 'resume' ? 'Programación reanudada.' : 'Programación cancelada.');
    await renderPanel('🗓️ Programación ' + (action === 'pause' ? 'pausada.' : action === 'resume' ? 'reanudada.' : 'cancelada.'), [[{ text: '🗓️ Volver a programaciones', callback_data: 'admin:scheduled' }]]);
    return;
  }
  if (section === 'repeatlist') {
    const rows = await db.select().from(repeatJobs).all();
    const visible = [];
    for (const repeat of rows) {
      const schedule = await db.select().from(scheduledPublications)
        .where(eq(scheduledPublications.scheduleKey, repeat.scheduleKey)).get();
      if (schedule && (Number(schedule.createdBy) === userId || userId === OWNER_ID)) visible.push({ repeat, schedule });
    }
    await answer(query);
    await renderPanel('🔄 PROGRAMACIONES RECURRENTES\n\n' +
      (visible.length ? visible.map(({ repeat, schedule }) =>
        '• ' + schedule.scheduleKey + ' · ' + (repeat.active ? 'activa' : 'pausada') +
        '\n  Cada ' + repeat.intervalMinutes + ' min · ' +
        (Number(repeat.remainingRuns) === -1 ? 'indefinidas' : repeat.remainingRuns + ' restantes')).join('\n') : 'No hay recurrencias configuradas.'),
      [[
        { text: '🗓️ Agenda', callback_data: 'admin:scheduled' },
        { text: '📋 Listas', callback_data: 'admin:recipientlists' },
        { text: '🔙 Panel', callback_data: 'admin:back' },
      ]]);
    return;
  }
  if (section === 'recipientlists') {
    const rows = (await db.select().from(recipientLists).all())
      .filter(row => Number(row.createdBy) === userId || userId === OWNER_ID);
    const keyboard = [];
    for (let i = 0; i < rows.length; i += 3) keyboard.push(rows.slice(i, i + 3).map(list => ({
      text: '📋 ' + String(list.name).slice(0, 28),
      callback_data: 'admin:recipientlist:' + list.listKey,
    })));
    keyboard.push([
      { text: '➕ Crear lista', callback_data: 'admin:listhelp' },
      { text: '🗓️ Programaciones', callback_data: 'admin:scheduled' },
      { text: '🔙 Panel', callback_data: 'admin:back' },
    ]);
    await answer(query);
    await renderPanel('📋 LISTAS DE DESTINOS\n\n' +
      (rows.length ? 'Selecciona una lista para consultar sus destinos.' : 'No has creado listas todavía.') +
      '\n\nCrea listas y administra sus destinos directamente con los botones.',
      keyboard);
    return;
  }
  if (section === 'recipientlist') {
    const key = String(parts[2] || '');
    const list = await db.select().from(recipientLists).where(eq(recipientLists.listKey, key)).get();
    if (!list || (Number(list.createdBy) !== userId && userId !== OWNER_ID)) { await answer(query, 'Lista no encontrada o sin permisos.', true); return; }
    const items = await db.select().from(recipientListItems).where(eq(recipientListItems.listKey, key)).all();
    const channelRows = await managedChannels(userId);
    const names = new Map(channelRows.map(row => [Number(row.chatId), String(row.title || row.chatId)]));
    const destinations = items.map(item => '• ' + (names.get(Number(item.chatId)) || item.chatId)).join('\n');
    const keyboard = [];
    for (let i = 0; i < channelRows.length; i += 3) keyboard.push(channelRows.slice(i, i + 3).map(channel => ({
      text: (items.some(item => Number(item.chatId) === Number(channel.chatId)) ? '🗑️ ' : '➕ ') + String(channel.title || channel.chatId).slice(0, 22),
      callback_data: 'admin:listdesttoggle:' + key + ':' + Number(channel.chatId),
    })));
    keyboard.push([{ text: '✏️ Renombrar lista', callback_data: 'admin:listrename:' + key }, { text: '🗑️ Eliminar lista', callback_data: 'admin:listdelete:' + key }]);
    keyboard.push([{ text: '📋 Otras listas', callback_data: 'admin:recipientlists' }, { text: '🔙 Panel', callback_data: 'admin:back' }]);
    await answer(query);
    await renderPanel('📋 ' + list.name + '\nClave: ' + key + '\nDestinos: ' + items.length + '\n\n' + (destinations || 'La lista está vacía.') + '\n\nPulsa un canal para agregarlo o quitarlo de esta lista.', keyboard);
    return;
  }
  if (section === 'listhelp') {
    await answer(query);
    await api.sendMessage({ chat_id: chatId, text: '[CBLISTCREATE]\nEscribe el nombre de la nueva lista (máximo 60 caracteres).', reply_markup: { force_reply: true, selective: true } });
    await renderPanel('➕ CREAR LISTA DE DESTINOS\n\nDespués de escribir el nombre, podrás seleccionar los canales con botones para agregarlos o quitarlos. Cada lista se puede reutilizar en las programaciones.', [[{ text: '📋 Ver listas', callback_data: 'admin:recipientlists' }, { text: '🗓️ Programaciones', callback_data: 'admin:scheduled' }], [{ text: '🔙 Panel', callback_data: 'admin:back' }]]);
    return;
  }
  if (section === 'listdesttoggle') {
    const key = String(parts[2] || ''); const id = Number(parts[3]);
    const list = await db.select().from(recipientLists).where(eq(recipientLists.listKey, key)).get();
    if (!list || (Number(list.createdBy) !== userId && userId !== OWNER_ID) || !Number.isSafeInteger(id) || !(await canManageChannel(userId, id))) { await answer(query, 'Lista o destino no válido.', true); return; }
    const itemKey = key + ':' + id;
    const existing = await db.select().from(recipientListItems).where(eq(recipientListItems.itemKey, itemKey)).get();
    if (existing) await db.delete(recipientListItems).where(eq(recipientListItems.itemKey, itemKey)).run();
    else await db.insert(recipientListItems).values({ itemKey, listKey: key, chatId: id, addedAt: Date.now() }).onConflictDoNothing().run();
    await answer(query, existing ? 'Destino retirado.' : 'Destino agregado.');
    await renderPanel('📋 Lista actualizada.', [[{ text: '🔄 Abrir lista', callback_data: 'admin:recipientlist:' + key }, { text: '📋 Todas las listas', callback_data: 'admin:recipientlists' }]]);
    return;
  }
  if (section === 'listrename') {
    const key = String(parts[2] || ''); const list = await db.select().from(recipientLists).where(eq(recipientLists.listKey, key)).get();
    if (!list || (Number(list.createdBy) !== userId && userId !== OWNER_ID)) { await answer(query, 'Lista no disponible.', true); return; }
    await answer(query);
    await api.sendMessage({ chat_id: chatId, text: '[CBLISTRENAME:' + key + ']\nEscribe el nuevo nombre (máximo 60 caracteres).', reply_markup: { force_reply: true, selective: true } });
    await renderPanel('Renombrando «' + list.name + '».', [[{ text: '🔙 Volver', callback_data: 'admin:recipientlist:' + key }]]);
    return;
  }
  if (section === 'listdelete') {
    const key = String(parts[2] || ''); const list = await db.select().from(recipientLists).where(eq(recipientLists.listKey, key)).get();
    if (!list || (Number(list.createdBy) !== userId && userId !== OWNER_ID)) { await answer(query, 'Lista no disponible.', true); return; }
    await answer(query);
    await renderPanel('⚠️ ¿Eliminar la lista «' + list.name + '»? Se quitarán sus destinos guardados; no se borrarán los canales.', [[{ text: '🗑️ Confirmar eliminación', callback_data: 'admin:listdeleteconfirm:' + key }], [{ text: '🔙 Cancelar', callback_data: 'admin:recipientlist:' + key }]]);
    return;
  }
  if (section === 'listdeleteconfirm') {
    const key = String(parts[2] || ''); const list = await db.select().from(recipientLists).where(eq(recipientLists.listKey, key)).get();
    if (!list || (Number(list.createdBy) !== userId && userId !== OWNER_ID)) { await answer(query, 'Lista no disponible.', true); return; }
    await db.delete(recipientListItems).where(eq(recipientListItems.listKey, key)).run();
    await db.delete(recipientLists).where(eq(recipientLists.listKey, key)).run();
    await db.delete(recipientListSettings).where(eq(recipientListSettings.listKey, key)).run();
    await answer(query, 'Lista eliminada.');
    await renderPanel('🗑️ Lista eliminada.', [[{ text: '📋 Volver a listas', callback_data: 'admin:recipientlists' }]]);
    return;
  }

  if (section === 'routes') {
    await answer(query);
    try {
      const [routeRows, channelRows] = await Promise.all([
        db.select().from(channelRoutes).all(),
        managedChannels(userId),
      ]);
      const channelNames = new Map(
        channelRows.map(channel => [
          Number(channel.chatId),
          String(channel.title || channel.chatId),
        ]),
      );
      const keyboard = [[
        { text: '➕ Crear ruta', callback_data: 'admin:routeadd' },
        { text: '🔀 Distribución múltiple', callback_data: 'admin:routegrouphelp' },
        { text: '📋 Listas', callback_data: 'admin:recipientlists' },
      ]];
      let routeButtonRow = [];

      for (const route of routeRows) {
        const sourceId = Number(route.sourceChatId);
        const destinationId = Number(route.destinationChatId);
        if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(destinationId)) continue;
        if (!channelNames.has(sourceId) || !channelNames.has(destinationId)) continue;

        const modeLabel = route.mode === 'manual' ? 'Manual' : route.mode === 'copy' ? 'Copiar' : route.mode === 'forward' ? 'Reenviar' : 'Auto';
        const label = '⚙️ ' + channelNames.get(sourceId).slice(0, 16)
          + ' → ' + channelNames.get(destinationId).slice(0, 16)
          + ' · ' + modeLabel;

        routeButtonRow.push({
          text: String(label),
          callback_data: 'admin:routedetail:' + sourceId + ':' + destinationId,
        });
        if (routeButtonRow.length === 3) {
          keyboard.push(routeButtonRow);
          routeButtonRow = [];
        }
      }

      if (routeButtonRow.length) keyboard.push(routeButtonRow);
      keyboard.push([{ text: '🔙 VOLVER', callback_data: 'admin:back' }]);

      // Validar el teclado con el mismo sanitizador estricto usado al enviarlo.
      const inlineKeyboard = sanitizeInlineKeyboard(keyboard);
      if (!inlineKeyboard.length || !inlineKeyboard.every(row => Array.isArray(row) &&
          row.every(button => typeof button.text === 'string' &&
            typeof button.callback_data === 'string'))) {
        throw new Error('El teclado de DISTRIBUCIÓN no superó la validación de botones.');
      }

      await renderPanel(
        '🔀 DISTRIBUCIÓN ENTRE CANALES\n\n'
          + (routeRows.length ? 'Pulsa una ruta para configurar el modo o eliminarla.' : 'Aún no hay rutas configuradas.')
          + '\n\nCada ruta permite copiar, reenviar o usar el modo automático.',
        inlineKeyboard,
      );
    } catch (error) {
      console.log('Error al abrir DISTRIBUCIÓN:', String(error), error?.stack || '');
      const diagnostic = String(error?.message || error || 'Error desconocido')
        .replace(/[\r\n]+/g, ' ')
        .slice(0, 240);
      // Enviar el diagnóstico sin teclado para no repetir el fallo original.
      try {
        if (message?.message_id) {
          await api.editMessageText({
            chat_id: chatId,
            message_id: message.message_id,
            text: '⚠️ No se pudo cargar DISTRIBUCIÓN.\n\nDiagnóstico: ' + diagnostic,
          });
        } else {
          await api.sendMessage({
            chat_id: chatId,
            text: '⚠️ No se pudo cargar DISTRIBUCIÓN.\n\nDiagnóstico: ' + diagnostic,
          });
        }
      } catch (diagnosticError) {
        console.log('No se pudo mostrar el diagnóstico de DISTRIBUCIÓN:', String(diagnosticError));
        await api.sendMessage({
          chat_id: chatId,
          text: '⚠️ No se pudo cargar DISTRIBUCIÓN. Diagnóstico: ' + diagnostic,
        });
      }
    }
    return;
  }

  if (section === 'routegrouphelp') {
    const rows = await managedChannels(userId);
    const keyboard = [];
    for (let i = 0; i < rows.length; i += 3) keyboard.push(rows.slice(i, i + 3).map(channel => ({ text: '⬜ ' + String(channel.title || channel.chatId).slice(0, 24), callback_data: 'admin:routegroupsourcetoggle:' + Number(channel.chatId) })));
    keyboard.push([{ text: '➡️ Elegir destinos', callback_data: 'admin:routegroupsourcenext' }]);
    keyboard.push([{ text: '🔙 Distribuciones', callback_data: 'admin:routes' }]);
    const draft = { sources: [], destinations: [] };
    await db.insert(botTexts).values({ textKey: 'ui_routegroup_' + userId, body: JSON.stringify(draft), updatedBy: userId, updatedAt: Date.now() })
      .onConflictDoUpdate({ target: botTexts.textKey, set: { body: JSON.stringify(draft), updatedBy: userId, updatedAt: Date.now() } }).run();
    await answer(query);
    await renderPanel('🔀 DISTRIBUCIÓN MÚLTIPLE · ORÍGENES\n\nMarca uno o varios canales de origen. Después podrás seleccionar los destinos y crear todas las combinaciones automáticamente.', keyboard);
    return;
  }
  if (section === 'routegroupsourcetoggle' || section === 'routegroupsourcenext' || section === 'routegroupsourceback' || section === 'routegroupdesttoggle' || section === 'routegroupcreate') {
    const draftRow = await db.select().from(botTexts).where(eq(botTexts.textKey, 'ui_routegroup_' + userId)).get();
    let draft = { sources: [], destinations: [] }; try { draft = JSON.parse(draftRow?.body || '{}'); } catch {}
    if (!Array.isArray(draft.sources)) draft.sources = [];
    if (!Array.isArray(draft.destinations)) draft.destinations = [];
    if (section === 'routegroupsourcetoggle') {
      const id = Number(parts[2]);
      if (!Number.isSafeInteger(id) || !(await canManageChannel(userId, id))) { await answer(query, 'Origen no válido.', true); return; }
      const set = new Set(draft.sources.map(Number)); set.has(id) ? set.delete(id) : set.add(id); draft.sources = [...set];
    } else if (section === 'routegroupdesttoggle') {
      const id = Number(parts[2]);
      if (!Number.isSafeInteger(id) || draft.sources.includes(id) || !(await canManageChannel(userId, id))) { await answer(query, 'Destino no válido o coincide con un origen.', true); return; }
      const set = new Set(draft.destinations.map(Number)); set.has(id) ? set.delete(id) : set.add(id); draft.destinations = [...set];
    } else if (section === 'routegroupsourcenext') {
      if (!draft.sources.length) { await answer(query, 'Selecciona al menos un origen.', true); return; }
      const rows = (await managedChannels(userId)).filter(channel => !draft.sources.includes(Number(channel.chatId)));
      const keyboard = [];
      for (let i = 0; i < rows.length; i += 3) keyboard.push(rows.slice(i, i + 3).map(channel => ({ text: '⬜ ' + String(channel.title || channel.chatId).slice(0, 24), callback_data: 'admin:routegroupdesttoggle:' + Number(channel.chatId) })));
      keyboard.push([{ text: '✅ Crear matriz (' + draft.sources.length + ' orígenes · ' + draft.destinations.length + ' destinos)', callback_data: 'admin:routegroupcreate' }]);
      keyboard.push([{ text: '🔙 Volver a orígenes', callback_data: 'admin:routegroupsourceback' }]);
      await db.update(botTexts).set({ body: JSON.stringify(draft), updatedBy: userId, updatedAt: Date.now() }).where(eq(botTexts.textKey, 'ui_routegroup_' + userId)).run();
      await answer(query);
      await renderPanel('🔀 DISTRIBUCIÓN MÚLTIPLE · DESTINOS\n\nOrígenes seleccionados: ' + draft.sources.join(', ') + '\nMarca uno o varios destinos. Se crearán todas las combinaciones origen → destino.', keyboard);
      return;
    } else if (section === 'routegroupcreate') {
      if (!draft.sources.length || !draft.destinations.length) { await answer(query, 'Selecciona al menos un origen y un destino.', true); return; }
      let created = 0; let skipped = 0;
      for (const sourceId of draft.sources) for (const destinationId of draft.destinations) {
        if (sourceId === destinationId || !(await canManageChannel(userId, sourceId)) || !(await canManageChannel(userId, destinationId))) { skipped++; continue; }
        const routeKey = sourceId + ':' + destinationId;
        const exists = await db.select().from(channelRoutes).where(eq(channelRoutes.routeKey, routeKey)).get();
        if (exists) skipped++;
        else {
          await db.insert(channelRoutes).values({ routeKey, sourceChatId: sourceId, destinationChatId: destinationId, mode: 'auto', createdBy: userId, createdAt: Date.now() }).onConflictDoNothing().run();
          created++;
        }
      }
      await db.delete(botTexts).where(eq(botTexts.textKey, 'ui_routegroup_' + userId)).run();
      await answer(query, 'Matriz de distribución guardada.');
      await renderPanel('✅ MATRIZ CREADA\nNuevas rutas: ' + created + '\nOmitidas o duplicadas: ' + skipped, [[{ text: '🔀 Ver distribuciones', callback_data: 'admin:routes' }], [{ text: '🔙 Panel', callback_data: 'admin:back' }]]);
      return;
    }
    await db.update(botTexts).set({ body: JSON.stringify(draft), updatedBy: userId, updatedAt: Date.now() }).where(eq(botTexts.textKey, 'ui_routegroup_' + userId)).run();
    const available = await managedChannels(userId);
    const keyboard = [];
    if (section === 'routegroupdesttoggle') {
      const destinationRows = available.filter(channel => !draft.sources.includes(Number(channel.chatId)));
      for (let i = 0; i < destinationRows.length; i += 3) keyboard.push(destinationRows.slice(i, i + 3).map(channel => ({ text: (draft.destinations.includes(Number(channel.chatId)) ? '✅ ' : '⬜ ') + String(channel.title || channel.chatId).slice(0, 22), callback_data: 'admin:routegroupdesttoggle:' + Number(channel.chatId) })));
      keyboard.push([{ text: '✅ Crear matriz (' + draft.sources.length + ' × ' + draft.destinations.length + ')', callback_data: 'admin:routegroupcreate' }]);
      keyboard.push([{ text: '🔙 Volver a orígenes', callback_data: 'admin:routegroupsourceback' }]);
      await answer(query);
      await renderPanel('🔀 DESTINOS SELECCIONADOS: ' + draft.destinations.length + '\nOrígenes: ' + draft.sources.join(', ') + '\nDestinos: ' + draft.destinations.join(', '), keyboard);
    } else {
      for (let i = 0; i < available.length; i += 3) keyboard.push(available.slice(i, i + 3).map(channel => ({ text: (draft.sources.includes(Number(channel.chatId)) ? '✅ ' : '⬜ ') + String(channel.title || channel.chatId).slice(0, 22), callback_data: 'admin:routegroupsourcetoggle:' + Number(channel.chatId) })));
      keyboard.push([{ text: '➡️ Elegir destinos', callback_data: 'admin:routegroupsourcenext' }]);
      keyboard.push([{ text: '🔙 Distribuciones', callback_data: 'admin:routes' }]);
      await answer(query);
      await renderPanel('🔀 ORÍGENES SELECCIONADOS: ' + draft.sources.length + '\n' + draft.sources.join(', '), keyboard);
    }
    return;
  }

  if (section === 'routeadd') {
    const rows = await managedChannels(userId);
    const keyboard = rows.map(channel => [{
      text: '📤 ' + String(channel.title || channel.chatId).slice(0, 38),
      callback_data: 'admin:routesource:' + Number(channel.chatId),
    }]);
    keyboard.push([{ text: '🔙 Volver', callback_data: 'admin:routes' }]);
    await answer(query);
    await renderPanel(
      rows.length
        ? '➕ CREAR RUTA\n\nSelecciona el canal de origen.'
        : '⚠️ Primero debes registrar un canal para poder crear una ruta.',
      keyboard,
    );
    return;
  }

  if (section === 'routesource') {
    const sourceId = Number(parts[2]);
    if (!Number.isSafeInteger(sourceId) || !(await canManageChannel(userId, sourceId))) {
      await answer(query, 'No tienes permiso para administrar ese canal.', true);
      return;
    }
    const rows = (await managedChannels(userId))
      .filter(channel => Number(channel.chatId) !== sourceId);
    const keyboard = rows.map(channel => [{
      text: '📥 ' + String(channel.title || channel.chatId).slice(0, 38),
      callback_data: 'admin:routedest:' + sourceId + ':' + Number(channel.chatId),
    }]);
    keyboard.push([{ text: '🔙 Volver', callback_data: 'admin:routes' }]);
    await answer(query);
    await renderPanel(
      rows.length
        ? 'Selecciona el canal de destino para el origen ' + sourceId + '.'
        : 'No hay otro canal registrado para usar como destino.',
      keyboard,
    );
    return;
  }

  if (section === 'routedest') {
    const sourceId = Number(parts[2]);
    const destinationId = Number(parts[3]);
    if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(destinationId)
        || sourceId === destinationId
        || !(await canManageChannel(userId, sourceId))
        || !(await canManageChannel(userId, destinationId))) {
      await answer(query, 'La ruta no es válida o no tienes permiso.', true);
      return;
    }

    const routeKey = sourceId + ':' + destinationId;
    await db.insert(channelRoutes).values({
      routeKey,
      sourceChatId: sourceId,
      destinationChatId: destinationId,
      mode: 'auto',
      createdBy: userId,
      createdAt: Date.now(),
    }).onConflictDoNothing().run();

    await answer(query, 'Ruta guardada. Elige el modo de envío.');
    // Presentar la elección inmediatamente evita que una ruta recién creada
    // quede sin configurar el comportamiento de envío/reenvío.
    await renderPanel(
      '✅ RUTA CREADA\n\nOrigen: ' + sourceId
        + '\nDestino: ' + destinationId
        + '\n\nSelecciona cómo se enviarán las publicaciones nuevas.',
      [
        [{ text: '🔄 Automático', callback_data: 'admin:routemode:' + sourceId + ':' + destinationId + ':auto' }],
        [{ text: '📄 Copiar publicación', callback_data: 'admin:routemode:' + sourceId + ':' + destinationId + ':copy' }],
        [{ text: '↪️ Reenviar publicación', callback_data: 'admin:routemode:' + sourceId + ':' + destinationId + ':forward' }],
        [{ text: '⚙️ Más opciones / eliminar', callback_data: 'admin:routedetail:' + sourceId + ':' + destinationId }],
        [{ text: '🔀 Ver distribuciones', callback_data: 'admin:routes' }],
      ],
    );
    return;
  }

  if (section === 'routedetail') {
    const sourceId = Number(parts[2]);
    const destinationId = Number(parts[3]);
    if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(destinationId)
        || !(await canManageChannel(userId, sourceId))
        || !(await canManageChannel(userId, destinationId))) {
      await answer(query, 'No tienes permiso para administrar esa ruta.', true);
      return;
    }

    const route = await db.select().from(channelRoutes)
      .where(eq(channelRoutes.routeKey, sourceId + ':' + destinationId))
      .get();
    if (!route) {
      await answer(query, 'La ruta ya no existe.', true);
      await renderPanel('La ruta ya no existe.', [
        [{ text: '🔀 Ver distribuciones', callback_data: 'admin:routes' }],
      ]);
      return;
    }

    const forwardSettings = await db.select().from(routeForwardSettings).where(eq(routeForwardSettings.routeKey, route.routeKey)).get();
    let forwardConfig = {};
    try { forwardConfig = JSON.parse(forwardSettings?.configJson || '{}'); } catch { forwardConfig = {}; }
    const mode = ['copy', 'forward'].includes(route.mode) ? route.mode : 'auto';
    const modeLabel = route.mode === 'manual' ? '✋ Solo manual (sin distribución automática)' : mode === 'copy' ? '📄 Copiar (sin encabezado de reenvío)' : mode === 'forward' ? '↪️ Reenviar (con encabezado de canal)' : '🔄 Automático (comportamiento predeterminado)';

    await answer(query);
    await renderPanel(
      '🔀 CONFIGURAR DISTRIBUCIÓN\n\nOrigen: ' + sourceId
        + '\nDestino: ' + destinationId
        + '\nModo actual: ' + modeLabel
        + '\nAvisos al propietario: ' + (forwardConfig.notifyOwner ? 'Sí' : 'No')
        + '\nFijar publicación: ' + (forwardConfig.pinPost ? 'Sí' : 'No')
        + '\nEspera inicial: ' + Number(forwardConfig.initialDelaySeconds || 0) + ' s'
        + '\nIntervalo entre rutas: ' + Number(forwardConfig.intervalSeconds || 0) + ' s'
        + '\n\nElige cómo se distribuirán las publicaciones nuevas.',
      [
        [{ text: (mode === 'auto' ? '✅ ' : '') + '🔄 Automático', callback_data: 'admin:routemode:' + sourceId + ':' + destinationId + ':auto' }],
        [{ text: (mode === 'copy' ? '✅ ' : '') + '📄 Copiar publicación', callback_data: 'admin:routemode:' + sourceId + ':' + destinationId + ':copy' }],
        [{ text: (mode === 'forward' ? '✅ ' : '') + '↪️ Reenviar publicación', callback_data: 'admin:routemode:' + sourceId + ':' + destinationId + ':forward' }],
        [{ text: (route.mode === 'manual' ? '✅ ' : '') + '✋ Solo manual', callback_data: 'admin:routemode:' + sourceId + ':' + destinationId + ':manual' }],
        [{ text: '📨 Opciones de reenvío', callback_data: 'admin:routeforward:' + sourceId + ':' + destinationId }],
        [{ text: '🗑️ Eliminar distribución', callback_data: 'admin:routedelete:' + sourceId + ':' + destinationId }],
        [{ text: '🔙 Volver a distribuciones', callback_data: 'admin:routes' }],
      ],
    );
    return;
  }

  if (section === 'routemode') {
    const sourceId = Number(parts[2]);
    const destinationId = Number(parts[3]);
    const mode = String(parts[4] || '');
    if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(destinationId)
        || !['auto', 'copy', 'forward', 'manual'].includes(mode)
        || !(await canManageChannel(userId, sourceId))
        || !(await canManageChannel(userId, destinationId))) {
      await answer(query, 'La ruta, el modo o los permisos no son válidos.', true);
      return;
    }

    const routeKey = sourceId + ':' + destinationId;
    const route = await db.select().from(channelRoutes)
      .where(eq(channelRoutes.routeKey, routeKey))
      .get();
    if (!route) {
      await answer(query, 'La ruta ya no existe.', true);
      return;
    }

    await db.update(channelRoutes).set({ mode })
      .where(eq(channelRoutes.routeKey, routeKey)).run();
    await answer(query, 'Modo de distribución actualizado.');
    await renderPanel(
      '✅ Modo actualizado.\n\n' + sourceId + ' → ' + destinationId
        + '\nModo: ' + (mode === 'copy'
          ? 'Copiar sin encabezado de reenvío'
          : mode === 'forward'
            ? 'Reenviar con encabezado de canal'
            : mode === 'manual' ? 'Solo manual (sin distribución automática)' : 'Automático'),
      [
        [{ text: '⚙️ Configurar distribución', callback_data: 'admin:routedetail:' + sourceId + ':' + destinationId }],
        [{ text: '🔀 Ver distribuciones', callback_data: 'admin:routes' }],
      ],
    );
    return;
  }


  if (section === 'routeforward') {
    const sourceId = Number(parts[2]);
    const destinationId = Number(parts[3]);
    const routeKey = sourceId + ':' + destinationId;
    if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(destinationId)
        || !(await canManageChannel(userId, sourceId)) || !(await canManageChannel(userId, destinationId))) {
      await answer(query, 'No tienes permiso para modificar esta ruta.', true);
      return;
    }
    const route = await db.select().from(channelRoutes).where(eq(channelRoutes.routeKey, routeKey)).get();
    if (!route) { await answer(query, 'La ruta ya no existe.', true); return; }
    const row = await db.select().from(routeForwardSettings).where(eq(routeForwardSettings.routeKey, routeKey)).get();
    let config = {};
    try { config = JSON.parse(row?.configJson || '{}'); } catch { config = {}; }
    await answer(query);
    await renderPanel('📨 OPCIONES DE REENVÍO\n\nRuta: ' + sourceId + ' → ' + destinationId
      + '\nAvisar al propietario: ' + (config.notifyOwner ? 'Activado' : 'Desactivado')
      + '\nFijar publicación: ' + (config.pinPost ? 'Activado' : 'Desactivado')
      + '\nEspera inicial: ' + Number(config.initialDelaySeconds || 0) + ' segundos'
      + '\nIntervalo: ' + Number(config.intervalSeconds || 0) + ' segundos'
      + '\n\nPuedes activar/desactivar opciones o editar los tiempos.',
      [
        [{ text: (config.notifyOwner ? '✅ ' : '') + '🔔 Avisos al propietario', callback_data: 'admin:routeforwardtoggle:' + sourceId + ':' + destinationId + ':notifyOwner' }],
        [{ text: (config.pinPost ? '✅ ' : '') + '📌 Fijar publicación', callback_data: 'admin:routeforwardtoggle:' + sourceId + ':' + destinationId + ':pinPost' }],
        [{ text: '⏱️ Configurar tiempos', callback_data: 'admin:routeforwardinput:' + sourceId + ':' + destinationId }],
        [{ text: '🔙 Volver a ruta', callback_data: 'admin:routedetail:' + sourceId + ':' + destinationId }],
      ]);
    return;
  }

  if (section === 'routeforwardtoggle') {
    const sourceId = Number(parts[2]);
    const destinationId = Number(parts[3]);
    const field = String(parts[4] || '');
    const routeKey = sourceId + ':' + destinationId;
    if (!['notifyOwner', 'pinPost'].includes(field)
        || !(await canManageChannel(userId, sourceId)) || !(await canManageChannel(userId, destinationId))) {
      await answer(query, 'Opción o permisos no válidos.', true);
      return;
    }
    const route = await db.select().from(channelRoutes).where(eq(channelRoutes.routeKey, routeKey)).get();
    if (!route) { await answer(query, 'La ruta ya no existe.', true); return; }
    const row = await db.select().from(routeForwardSettings).where(eq(routeForwardSettings.routeKey, routeKey)).get();
    let config = {};
    try { config = JSON.parse(row?.configJson || '{}'); } catch { config = {}; }
    config[field] = !Boolean(config[field]);
    await db.insert(routeForwardSettings).values({ routeKey, configJson: JSON.stringify(config), updatedBy: userId, updatedAt: Date.now() })
      .onConflictDoUpdate({ target: routeForwardSettings.routeKey, set: { configJson: JSON.stringify(config), updatedBy: userId, updatedAt: Date.now() } }).run();
    await answer(query, 'Opción actualizada.');
    await renderPanel('✅ Preferencias de reenvío guardadas.', [
      [{ text: '📨 Volver a opciones de reenvío', callback_data: 'admin:routeforward:' + sourceId + ':' + destinationId }],
    ]);
    return;
  }

  if (section === 'routeforwardinput') {
    const sourceId = Number(parts[2]);
    const destinationId = Number(parts[3]);
    if (!(await canManageChannel(userId, sourceId)) || !(await canManageChannel(userId, destinationId))) {
      await answer(query, 'No tienes permiso para modificar esta ruta.', true);
      return;
    }
    await answer(query);
    await api.sendMessage({ chat_id: chatId,
      text: '[CBFORWARD:' + sourceId + ':' + destinationId + ']\nEnvía dos valores en segundos, uno por línea:\nESPERA_INICIAL\nINTERVALO_ENTRE_DESTINOS\nEjemplo:\n5\n2\nMáximo permitido: 30 segundos por valor. Usa 0 para desactivar.',
      reply_markup: { force_reply: true, selective: true } });
    await renderPanel('Responde al mensaje anterior con los tiempos de esta ruta.', [
      [{ text: '🔙 Volver', callback_data: 'admin:routeforward:' + sourceId + ':' + destinationId }],
    ]);
    return;
  }

  if (section === 'routedelete') {
    const sourceId = Number(parts[2]);
    const destinationId = Number(parts[3]);
    if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(destinationId)
        || !(await canManageChannel(userId, sourceId))
        || !(await canManageChannel(userId, destinationId))) {
      await answer(query, 'No tienes permiso para eliminar esa ruta.', true);
      return;
    }

    await db.delete(channelRoutes)
      .where(eq(channelRoutes.routeKey, sourceId + ':' + destinationId)).run();
    await answer(query, 'Ruta eliminada.');
    await renderPanel('🗑️ Distribución eliminada.', [
      [{ text: '🔀 Ver distribuciones', callback_data: 'admin:routes' }],
      [{ text: '🔙 Volver al panel', callback_data: 'admin:back' }],
    ]);
    return;
  }

  if (section === 'blacklist') {
    const rows = await db.select().from(globalBans).all();
    const keyboard = [
      [{ text: '➕ Bloquear usuario', callback_data: 'admin:blackinput:add' }],
      [{ text: '➖ Quitar bloqueo', callback_data: 'admin:blackinput:remove' }],
      [{ text: '🔄 Actualizar lista', callback_data: 'admin:blacklist' }],
      await backRow(),
    ];
    const list = rows.length ? rows.slice(0,30).map(row => '• ' + row.userId + (row.username ? ' (@' + row.username + ')' : '') + (row.reason ? ' — ' + row.reason : '')).join('\n') : '(lista vacía)';
    await answer(query);
    await renderPanel('🚫 BLACKLIST GLOBAL\n\n' + list + (rows.length > 30 ? '\n… y ' + (rows.length - 30) + ' más.' : '') + '\n\nLos bloqueos se aplican a los canales que administras donde el bot tenga permisos.', keyboard);
    return;
  }
  if (section === 'blackinput') {
    const action = String(parts[2] || '');
    if (!['add','remove'].includes(action)) { await answer(query, 'Acción no válida.', true); return; }
    await answer(query);
    await api.sendMessage({ chat_id: chatId, text: '[CBGLOBAL:black' + action + ']\n' + (action === 'add' ? '✍️ Envía el ID de Telegram o @username y, opcionalmente, el motivo. Ejemplo: 123456789 spam' : '✍️ Envía el ID de Telegram o @username que quieres desbloquear.'), reply_markup: { force_reply: true, selective: true } });
    await renderPanel('La acción se ejecutará al responder al mensaje del bot.', [[{ text: '🔙 Volver', callback_data: 'admin:blacklist' }]]);
    return;
  }
  if (section === 'rules') {
    const rows = await managedChannels(userId);
    const keyboard = rows.map(row => [{ text: '⚙️ ' + String(row.title || row.chatId).slice(0, 38), callback_data: 'admin:rulechannel:' + row.chatId }]);
    keyboard.push(await backRow());
    await answer(query);
    await renderPanel('⚙️ REGLAS AUTOMÁTICAS\n\nSelecciona un canal para configurar sus reglas. Cada canal conserva sus propios ajustes.', keyboard);
    return;
  }
  if (section === 'rulechannel') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso para administrar ese canal.', true); return;
    }
    const channel = await db.select().from(channels).where(eq(channels.chatId, channelId)).get();
    const setting = await db.select().from(channelSettings).where(eq(channelSettings.channelId, channelId)).get();
    await answer(query);
    await renderPanel('⚙️ REGLAS DEL CANAL\n' + String(channel?.title || channelId) + '\n\nCorrección básica: ' + (setting?.textCorrectionEnabled ? 'ACTIVA' : 'DESACTIVADA') + '\nHashtags: ' + (setting?.hashtags || '(ninguno)') + '\nDescripción: ' + (setting?.descriptionTemplate || '(sin plantilla)') + '\nTexto de respaldo: ' + (setting?.missingDataText || '(sin configurar)'), [
      [{ text: '✍️ Corrección ' + (setting?.textCorrectionEnabled ? '🟢' : '⚪'), callback_data: 'admin:toggle:correction:' + channelId }],
      [{ text: '#️⃣ Editar hashtags', callback_data: 'admin:hashtagchannel:' + channelId }],
      [{ text: '📝 Editar descripción', callback_data: 'admin:ruleinput:description:' + channelId }],
      [{ text: '🧩 Editar texto de respaldo', callback_data: 'admin:ruleinput:missingdata:' + channelId }],
      [{ text: '🔙 Volver', callback_data: 'admin:rules' }],
    ]);
    return;
  }
  if (section === 'ruleinput') {
    const field = String(parts[2] || '');
    const channelId = Number(parts[3]);
    if (!['description','missingdata'].includes(field) || !Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso o la opción no es válida.', true); return;
    }
    await answer(query);
    await api.sendMessage({ chat_id: chatId, text: '[CBINPUT:' + field + ':' + channelId + ']\n✍️ Responde a este mensaje con el texto que quieres guardar. Variables disponibles: {contenido}, {texto}, {canal}, {fecha}, {enlace}, {hashtags}.', reply_markup: { force_reply: true, selective: true } });
    await renderPanel('La regla se guardará únicamente para este canal.', [[{ text: '🔙 Volver', callback_data: 'admin:rulechannel:' + channelId }]]);
    return;
  }
  if (section === 'templates' || section === 'hashtags') {
    const rows = await managedChannels(userId);
    const title = section === 'templates' ? '📝 PLANTILLAS POR CANAL' : '#️⃣ HASHTAGS POR CANAL';
    const keyboard = rows.map(row => [{
      text: String(row.title || row.chatId).slice(0, 36),
      callback_data: 'admin:' + (section === 'templates' ? 'templatechannel:' : 'hashtagchannel:') + row.chatId,
    }]);
    keyboard.push(await backRow());
    await answer(query);
    await renderPanel(title + '\n\n' + (rows.length ? 'Selecciona un canal para consultar y configurar sus opciones.' : 'No tienes canales registrados.'), keyboard);
    return;
  }
  if (section === 'templatechannel' || section === 'hashtagchannel') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso para administrar ese canal.', true); return;
    }
    const channel = await db.select().from(channels).where(eq(channels.chatId, channelId)).get();
    if (!channel) { await answer(query, 'Canal no encontrado.', true); return; }
    await answer(query);
    if (section === 'hashtagchannel') {
      const settings = await db.select().from(channelSettings).where(eq(channelSettings.channelId, channelId)).get();
      await renderPanel('#️⃣ HASHTAGS DEL CANAL\n\nCanal: ' + String(channel.title || channelId) + '\nID: ' + channelId + '\n\nActuales: ' + (settings?.hashtags || '(sin hashtags)'), [
        [{ text: '✏️ Editar hashtags', callback_data: 'admin:hashtagedit:' + channelId }],
        [{ text: '🗑️ Borrar hashtags', callback_data: 'admin:hashtagclear:' + channelId }],
        [{ text: '🔙 Volver a canales', callback_data: 'admin:hashtags' }],
      ]);
    } else {
      const rows = await db.select().from(templates).where(eq(templates.channelId, channelId)).all();
      const kinds = [
        ['default', '⭐ Predeterminada'], ['text', '💬 Texto'], ['photo', '🖼️ Fotografía'], ['video', '🎬 Vídeo'],
        ['gif', '🎞️ GIF'], ['audio', '🎧 Audio/voz'], ['document', '📎 Archivos'], ['video_note', '🫧 Video burbuja'],
        ['album', '🖼️ Álbum'], ['link', '🔗 Enlace'], ['forward', '↪️ Reenviada'],
      ];
      const defaultRow = rows.find(item => item.kind === 'default');
      const list = kinds.map(([kind,label]) => {
        const row = rows.find(item => item.kind === kind);
        if (kind === 'default') return label + ': ' + (row ? 'GLOBAL ACTIVA (' + row.format + ')' : 'sin configurar');
        return label + ': ' + (row ? 'personalizada (' + row.format + ')' : (defaultRow ? 'usa predeterminada global' : 'sin configurar'));
      }).join('\n');
      const keyboard = kinds.map(([kind,label]) => [{ text: label, callback_data: 'admin:templatekind:' + channelId + ':' + kind }]);
      keyboard.push([{ text: '📋 Ver todas las plantillas', callback_data: 'admin:templatelist:' + channelId }]);
      keyboard.push([{ text: '🔙 Volver a canales', callback_data: 'admin:templates' }]);
      await renderPanel('📝 PLANTILLAS DEL CANAL\n\n' + String(channel.title || channelId) + ' (' + channelId + ')\n\n⭐ PREDETERMINADA = plantilla GLOBAL para todas las publicaciones del canal. Se aplica automáticamente a texto, fotos, vídeos, GIF, audio, archivos, álbumes, enlaces y reenvíos cuando no exista una plantilla específica.\n\nLas plantillas específicas tienen prioridad únicamente para su tipo de publicación.\n\n' + list + '\n\nVariables: {canal}, {descripcion}, {titulo}, {enlace}, {hashtags}, {fecha}, {contenido}, {vacio} (también {texto}). {vacio} impide cualquier modificación.', keyboard);
    }
    return;
  }
  if (section === 'hashtagclear') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso para administrar ese canal.', true); return;
    }
    await db.update(channelSettings).set({ hashtags: '', updatedAt: Date.now() }).where(eq(channelSettings.channelId, channelId)).run();
    await answer(query, 'Hashtags borrados.');
    const setting = await db.select().from(channelSettings).where(eq(channelSettings.channelId, channelId)).get();
    const channel = await db.select().from(channels).where(eq(channels.chatId, channelId)).get();
    await renderPanel('#️⃣ HASHTAGS DEL CANAL\n\nCanal: ' + String(channel?.title || channelId) + '\nActuales: ' + (setting?.hashtags || '(sin hashtags)'), [
      [{ text: '✏️ Editar hashtags', callback_data: 'admin:hashtagedit:' + channelId }],
      [{ text: '🔙 Volver', callback_data: 'admin:hashtags' }],
    ]);
    return;
  }
  if (section === 'hashtagedit') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso para administrar ese canal.', true); return;
    }
    await answer(query);
    await api.sendMessage({ chat_id: chatId, text: '[CBINPUT:hashtags:' + channelId + ']\n✍️ Responde a este mensaje con los hashtags que quieres añadir automáticamente, por ejemplo: #Noticias #Actualidad.', reply_markup: { force_reply: true, selective: true } });
    await renderPanel('Envía los hashtags como respuesta al mensaje del bot.', [
      [{ text: '🔙 Volver', callback_data: 'admin:hashtagchannel:' + channelId }],
    ]);
    return;
  }

  if (section === 'templatekind') {
    const channelId = Number(parts[2]); const kind = String(parts[3] || '');
    const labels = { default:'⭐ Plantilla predeterminada', text:'💬 Mensajes de texto', photo:'🖼️ Fotografías', video:'🎬 Vídeos', gif:'🎞️ GIF', audio:'🎧 Audio/voz', document:'📎 Archivos', video_note:'🫧 Video burbuja', album:'🖼️ Álbumes', link:'🔗 Enlaces', forward:'↪️ Publicaciones reenviadas' };
    if (!Number.isSafeInteger(channelId) || !Object.hasOwn(labels, kind) || !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso o el tipo de plantilla no es válido.', true);
      return;
    }
    await answer(query);
    const scopeHelp = kind === 'default' ? '\n\n⭐ Esta es la plantilla GLOBAL del canal: se aplicará automáticamente a todos los tipos de publicaciones que no tengan una plantilla específica.' : '\n\nEsta plantilla solo sustituye a la predeterminada para este tipo de publicación. Si no está configurada, se usará la plantilla predeterminada global del canal.';
    await renderPanel('✏️ PLANTILLA: ' + labels[kind] + scopeHelp + '\n\n1. Elige el formato.\n2. El bot te pedirá el texto y lo guardarás respondiendo al mensaje.\n\nVariables: {contenido}, {texto}, {titulo}, {descripcion}, {enlace}, {hashtags}, {fecha}, {canal}, {firma}, {vacio}. Si usas {vacio}, el bot conserva el mensaje original sin cambios, hashtags, firma ni botones.', [
      [{ text: 'AUTO', callback_data: 'admin:templateinput:' + channelId + ':' + kind + ':AUTO' }, { text: 'HTML', callback_data: 'admin:templateinput:' + channelId + ':' + kind + ':HTML' }],
      [{ text: 'Markdown', callback_data: 'admin:templateinput:' + channelId + ':' + kind + ':MARKDOWN' }, { text: 'MarkdownV2', callback_data: 'admin:templateinput:' + channelId + ':' + kind + ':MARKDOWNV2' }],
      [{ text: 'OFF', callback_data: 'admin:templateinput:' + channelId + ':' + kind + ':OFF' }],
      [{ text: 'RICH_MESSAGE', callback_data: 'admin:templateinput:' + channelId + ':' + kind + ':RICH_MESSAGE' }],
      [{ text: '👁️ Vista previa', callback_data: 'admin:templatepreview:' + channelId + ':' + kind }],
      [{ text: '📋 Ver guardadas', callback_data: 'admin:templatelist:' + channelId }],
      [{ text: '🔙 Volver', callback_data: 'admin:templatechannel:' + channelId }],
    ]);
    return;
  }
  if (section === 'templatepreview') {
    const channelId = Number(parts[2]); const kind = String(parts[3] || '');
    if (!Number.isSafeInteger(channelId) || !['default','text','photo','video','gif','audio','document','video_note','album','link','forward'].includes(kind) || !(await canManageChannel(userId, channelId))) { await answer(query, 'No tienes permiso o el tipo no es válido.', true); return; }
    const template = await db.select().from(templates).where(eq(templates.templateKey, channelId + ':' + kind)).get();
    const setting = await db.select().from(channelSettings).where(eq(channelSettings.channelId, channelId)).get();
    const channel = await db.select().from(channels).where(eq(channels.chatId, channelId)).get();
    if (!template) { await answer(query, 'Primero guarda una plantilla para poder previsualizarla.', true); return; }
    const date = new Intl.DateTimeFormat('es-MX', { timeZone: 'America/Mexico_City', dateStyle: 'medium', timeStyle: 'short' }).format(new Date());
    const samples = { canal: String(channel?.title || channelId), descripcion: 'Descripción de ejemplo', titulo: 'Título de ejemplo', enlace: 'https://t.me/ejemplo', hashtags: String(setting?.hashtags || '#Ejemplo'), fecha: date, contenido: 'Este es un contenido de ejemplo.', texto: 'Este es un contenido de ejemplo.', firma: Number(setting?.signatureEnabled) ? String(setting?.signatureText || '') : '' };
    let preview = String(template.body || '');
    if (/\{vacio\}/i.test(preview)) preview = '⏭️ MODO {vacio}: la publicación original se conserva sin aplicar plantilla, hashtags, firma ni botones.';
    else {
      for (const [key, value] of Object.entries(samples)) preview = preview.replace(new RegExp('\\{' + key + '\\}', 'gi'), String(value));
      if (Number(setting?.signatureEnabled) && setting?.signatureText && !/\{firma\}/i.test(String(template.body || ''))) preview += '\n\n' + setting.signatureText;
      if (setting?.hashtags && !/\{hashtags\}/i.test(String(template.body || ''))) preview += '\n\n' + setting.hashtags;
    }
    await answer(query);
    await api.sendMessage({ chat_id: chatId, text: '👁️ VISTA PREVIA · ' + kind + ' · ' + template.format + '\nCanal: ' + String(channel?.title || channelId) + '\n\n' + preview.slice(0, 3800) });
    await renderPanel('Vista previa de la plantilla ' + kind + '. Es un ejemplo con valores ficticios; el resultado real depende del contenido recibido y de las limitaciones de Telegram.', [[{ text: '✏️ Editar plantilla', callback_data: 'admin:templatekind:' + channelId + ':' + kind }], [{ text: '🔙 Volver', callback_data: 'admin:templatechannel:' + channelId }]]);
    return;
  }
  if (section === 'templateinput') {
    const channelId = Number(parts[2]); const kind = String(parts[3] || ''); const format = String(parts[4] || '').toUpperCase();
    if (!Number.isSafeInteger(channelId) || !['default','text','photo','video','gif','audio','document','video_note','album','link','forward'].includes(kind) || !['AUTO','HTML','MARKDOWN','MARKDOWNV2','OFF','RICH_MESSAGE'].includes(format) || !(await canManageChannel(userId, channelId))) {
      await answer(query, 'La selección no es válida o no tienes permiso.', true); return;
    }
    await answer(query);
    await api.sendMessage({ chat_id: chatId, text: '[CBINPUT:template:' + channelId + ':' + kind + ':' + format + ']\n✍️ Envía el texto completo de la plantilla como respuesta a este mensaje. Puedes incluir varias líneas.\n\nVariables: {contenido}, {texto}, {titulo}, {descripcion}, {enlace}, {hashtags}, {fecha}, {canal}, {firma}, {vacio}.', reply_markup: { force_reply: true, selective: true } });
    await renderPanel(kind === 'default'
      ? 'Cuando envíes la plantilla, quedará guardada como plantilla GLOBAL del canal y se aplicará a todas sus publicaciones que no tengan una plantilla específica.'
      : 'Cuando envíes la plantilla, quedará guardada para este canal y tipo de publicación. Si no existe una plantilla específica, se aplicará la predeterminada global.', [[{ text: '🔙 Volver a plantillas', callback_data: 'admin:templatechannel:' + channelId }]]);
    return;
  }
  if (section === 'templatedelete') {
    const channelId = Number(parts[2]); const kind = String(parts[3] || '');
    if (!Number.isSafeInteger(channelId) || !['default','text','photo','video','gif','audio','document','video_note','album','link','forward'].includes(kind) ||
        !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso o la plantilla no es válida.', true); return;
    }
    await db.delete(templates).where(eq(templates.templateKey, channelId + ':' + kind)).run();
    await answer(query, 'Plantilla eliminada.');
    const rows = await db.select().from(templates).where(eq(templates.channelId, channelId)).all();
    const keyboard = rows.map(t => [
      { text: '✏️ ' + t.kind, callback_data: 'admin:templatekind:' + channelId + ':' + t.kind },
      { text: '🗑️ ' + t.kind, callback_data: 'admin:templatedelete:' + channelId + ':' + t.kind },
    ]);
    keyboard.push([{ text: '🔙 Volver', callback_data: 'admin:templatechannel:' + channelId }]);
    await renderPanel('📋 PLANTILLAS GUARDADAS\n\n' + (rows.length ? rows.map(t => '• ' + t.kind + ' (' + t.format + '): ' + t.body.slice(0, 100)).join('\n') : 'No hay plantillas configuradas.'), keyboard);
    return;
  }
  if (section === 'templatelist') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) {
      await answer(query, 'No tienes permiso para administrar ese canal.', true); return;
    }
    const rows = await db.select().from(templates).where(eq(templates.channelId, channelId)).all();
    const keyboard = rows.map(t => [
      { text: '✏️ ' + t.kind, callback_data: 'admin:templatekind:' + channelId + ':' + t.kind },
      { text: '🗑️ ' + t.kind, callback_data: 'admin:templatedelete:' + channelId + ':' + t.kind },
    ]);
    keyboard.push([{ text: '🔙 Volver', callback_data: 'admin:templatechannel:' + channelId }]);
    await answer(query);
    await renderPanel('📋 PLANTILLAS GUARDADAS\n\n' + (rows.length ? rows.map(t => '• ' + t.kind + ' (' + t.format + '): ' + t.body.slice(0, 100)).join('\n') : 'No hay plantillas configuradas.'), keyboard);
    return;
  }

  await answer(query);
  if (section === 'infotemplates') {
    const rows = [
      [{ text: '👤 Plantilla de /info', callback_data: 'admin:infotemplateedit:info' }],
      [{ text: '💬 Plantilla de /chatinfo', callback_data: 'admin:infotemplateedit:chatinfo' }],
      await backRow(),
    ];
    const infoTpl = await db.select().from(botTexts).where(eq(botTexts.textKey, 'info_template_info')).get();
    const chatTpl = await db.select().from(botTexts).where(eq(botTexts.textKey, 'info_template_chatinfo')).get();
    await renderPanel('🧩 PLANTILLAS DE FICHAS\n\n/info: ' + (infoTpl ? 'Personalizada' : 'Predeterminada') +
      '\n/chatinfo: ' + (chatTpl ? 'Personalizada' : 'Predeterminada') +
      '\n\nEdita el texto que acompaña la información. Las variables se sustituyen automáticamente con los datos consultados. Escribe DEFAULT para restaurar la plantilla original.', rows);
    return;
  }
  if (section === 'infotemplateedit') {
    const key = String(parts[2] || '').toLowerCase();
    if (!['info', 'chatinfo'].includes(key)) {
      await renderPanel('⚠️ Plantilla no válida.', [[{ text: '🔙 Volver', callback_data: 'admin:infotemplates' }]]);
      return;
    }
    const textKey = 'info_template_' + key;
    const saved = await db.select().from(botTexts).where(eq(botTexts.textKey, textKey)).get();
    const defaults = {
      info: '👤 <b>INFORMACIÓN DEL USUARIO</b>\n\n<b>Nombre:</b> {mencion}\n<b>Usuario:</b> {usuario}\n<b>ID:</b> <code>{id}</code>\n<b>Biografía:</b> {biografia}\n<b>Idioma:</b> {idioma}\n<b>Premium:</b> {premium}\n\n<b>Chats ({total_chats}):</b>\n{chats}\n\n<b>Solicitudes ({total_solicitudes}):</b>\n{solicitudes}\n\n<b>BLACKLIST:</b> {blacklist}\n<b>Motivo:</b> {motivo}',
      chatinfo: '💬 <b>INFORMACIÓN DEL CHAT</b>\n\n<b>Nombre:</b> {nombre}\n<b>Tipo:</b> {tipo}\n<b>ID:</b> <code>{id}</code>\n<b>Biografía:</b> {biografia}\n<b>Miembros:</b> {miembros}\n<b>Enlace:</b> {enlace_html}',
    };
    await api.sendMessage({ chat_id: chatId, text: '[CBINFOTEMPLATE:' + key + ']\n✍️ Envía la plantilla completa. Usa las variables disponibles que aparecen en la ayuda de esta sección. Escribe DEFAULT para restaurar.', reply_markup: { force_reply: true, selective: true } });
    await renderPanel('✏️ EDITAR PLANTILLA /' + key + '\n\nActual: ' + (saved ? 'Personalizada' : 'Predeterminada') +
      '\n\nVariables: ' + (key === 'info'
        ? '{nombre}, {mencion}, {usuario}, {id}, {biografia}, {idioma}, {premium}, {chats}, {total_chats}, {grupos}, {canales}, {solicitudes}, {total_solicitudes}, {blacklist}, {motivo}'
        : '{nombre}, {tipo}, {id}, {biografia}, {miembros}, {enlace}, {enlace_html}, {username}') +
      '\n\nFormato HTML permitido. Puedes usar saltos de línea. Máximo 3500 caracteres.', [
      [{ text: '🔙 Volver a plantillas', callback_data: 'admin:infotemplates' }],
    ]);
    return;
  }

  if (section === 'navigation') {
    const keys = Object.keys(NAV_DEFAULTS).filter(key => !['close'].includes(key));
    const keyboard = [];
    for (let i = 0; i < keys.length; i += 3) {
      keyboard.push(await Promise.all(keys.slice(i, i + 3).map(async key => ({
        text: await navText(key),
        callback_data: 'admin:navigationedit:' + key,
      }))));
    }
    keyboard.push([{ text: '🔙 Volver', callback_data: 'admin:back' }]);
    await renderPanel('🧭 TEXTOS DEL PANEL\n\nPulsa la etiqueta que quieres cambiar. Responde al mensaje de edición con el nuevo texto. Escribe DEFAULT para restaurar el texto original.', keyboard);
    return;
  }
  if (section === 'navigationedit') {
    const key = String(parts[2] || '');
    if (!Object.hasOwn(NAV_DEFAULTS, key) || key === 'close') {
      await renderPanel('⚠️ Etiqueta de navegación no válida.', [[{ text: await navText('back'), callback_data: 'admin:back' }]]);
      return;
    }
    await api.sendMessage({
      chat_id: chatId,
      text: '[CBNAV:' + key + ']\n✍️ Responde con el nuevo texto para esta etiqueta. Escribe DEFAULT para restaurarla.',
      reply_markup: { force_reply: true, selective: true },
    });
    await renderPanel('Editando la etiqueta: ' + key, [[{ text: '🔙 Volver', callback_data: 'admin:navigation' }]]);
    return;
  }
  if (section === 'testmode') {
    const rows = await managedChannels(userId);
    const keyboard = rows.map(row => [{ text: '🧪 ' + String(row.title || row.chatId).slice(0, 45), callback_data: 'admin:channeltest:' + row.chatId }]);
    keyboard.push(await backRow());
    await renderPanel('🧪 MODO DE PRUEBA\n\nSelecciona un canal para comprobar permisos y acceso. Esta prueba no publica ni elimina mensajes y no modifica las publicaciones existentes.', keyboard);
    return;
  }
  if (section === 'requests') {
    const managed = await managedChannels(userId);
    const allPending = (await db.select().from(joinRequests).all()).filter(row => row.status === 'pending');
    const counts = new Map();
    for (const row of allPending) counts.set(Number(row.chatId), (counts.get(Number(row.chatId)) || 0) + 1);
    const visible = managed.filter(channel => counts.has(Number(channel.chatId)));
    const keyboard = visible.map(channel => [{
      text: String(channel.title || channel.chatId).slice(0, 28) + ' · ' + counts.get(Number(channel.chatId)) + ' pendientes',
      callback_data: 'admin:requestschat:' + channel.chatId,
    }]);
    keyboard.push([{ text: '🔄 Actualizar', callback_data: 'admin:requests' }]);
    keyboard.push(await backRow());
    await renderPanel('📥 SOLICITUDES DE INGRESO\n\n' +
      (visible.length
        ? 'Selecciona el grupo o canal para consultar y gestionar sus solicitudes por separado.'
        : 'No hay solicitudes pendientes en los grupos y canales que administras.'), keyboard);
    return;
  }
  if (section === 'requestschat') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) {
      await renderPanel('No tienes permiso para consultar las solicitudes de este chat.', [[{ text: '🔙 Volver', callback_data: 'admin:requests' }]]);
      return;
    }
    const channel = await db.select().from(channels).where(eq(channels.chatId, channelId)).get();
    const pending = (await db.select().from(joinRequests).all())
      .filter(row => row.status === 'pending' && Number(row.chatId) === channelId)
      .sort((a, b) => Number(b.requestedAt) - Number(a.requestedAt))
      .slice(0, 20);
    const keyboard = [];
    if (pending.length) {
      const choices = [10, 30, 50, 100, 300, 500, 1000];
      for (let i = 0; i < choices.length; i += 3) {
        keyboard.push(choices.slice(i, i + 3).map(count => ({
          text: count === 1000 ? '1k' : String(count),
          callback_data: 'admin:joinapprovecount:' + channelId + ':' + count,
        })));
      }
      keyboard.push([{ text: '✅ Todas (' + pending.length + ')', callback_data: 'admin:joinapproveall:' + channelId }]);
      keyboard.push([{ text: '🔢 Número específico', callback_data: 'admin:joinapprovecustom:' + channelId }]);
    }
    for (const request of pending) {
      keyboard.push([
        { text: '✅ ' + String(request.requesterName || request.username || request.userId).slice(0, 22), callback_data: 'admin:joinapprove:' + request.chatId + ':' + request.userId + ':' + request.requestedAt },
        { text: '❌ Rechazar', callback_data: 'admin:joindecline:' + request.chatId + ':' + request.userId + ':' + request.requestedAt },
      ]);
    }
    keyboard.push([{ text: '🔄 Actualizar', callback_data: 'admin:requestschat:' + channelId }]);
    keyboard.push([{ text: '🔙 Volver a grupos y canales', callback_data: 'admin:requests' }]);
    await renderPanel('📥 SOLICITUDES DE INGRESO\n' + String(channel?.title || channelId) + '\n\n' +
      (pending.length ? pending.map(row => '• ' + (row.requesterName || row.username || row.userId) +
        (row.username ? ' (@' + row.username + ')' : '') + '\n  ID: ' + row.userId +
        '\n  Fecha: ' + new Date(Number(row.requestedAt)).toLocaleString('es-MX')).join('\n\n')
        : 'No hay solicitudes pendientes para este chat.') +
      (pending.length === 20 ? '\n\nMostrando las 20 más recientes.' : ''), keyboard);
    return;
  }
  if (section === 'channels') {
    const rows = await managedChannels(userId);
    const pageSize = 9;
    const requestedPage = Number(parts[2] || 0);
    const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
    const page = Number.isSafeInteger(requestedPage) && requestedPage >= 0
      ? Math.min(requestedPage, pageCount - 1) : 0;
    const visible = rows.slice(page * pageSize, (page + 1) * pageSize);
    const keyboard = [];
    for (let i = 0; i < visible.length; i += 3) {
      keyboard.push(visible.slice(i, i + 3).map(channel => ({
        text: String(channel.title || 'Canal').slice(0, 32),
        callback_data: 'admin:channelsettings:' + channel.chatId,
      })));
    }
    const navigation = [{ text: '➕ Agg Canal', callback_data: 'admin:channeladd' }];
    if (page > 0) navigation.push({ text: '⬅️ Anterior', callback_data: 'admin:channels:' + (page - 1) });
    if (page + 1 < pageCount) navigation.push({ text: 'Siguiente ➡️', callback_data: 'admin:channels:' + (page + 1) });
    keyboard.push(navigation);
    keyboard.push([{ text: '🔙 Volver al panel', callback_data: 'admin:back' }]);
    const text = rows.length
      ? '📣 CANALES REGISTRADOS · ' + (page + 1) + '/' + pageCount + '\nSelecciona un canal para abrir su configuración.\n\n' +
        visible.map(channel => `• ${channel.title || 'Sin título'} — ${channel.active ? 'activo' : 'inactivo'}`).join('\n')
      : '📣 CANALES REGISTRADOS\n\nTodavía no hay canales conectados. Pulsa «➕ Agg Canal» para agregar el primero.';
    await renderPanel(text, keyboard);
    return;
  }
  if (section === 'welcome' || section === 'captcha') {
    const rows = await managedChannels(userId);
    const settingsRows = [];
    for (const channel of rows) {
      const setting = await db.select().from(channelSettings).where(eq(channelSettings.channelId, channel.chatId)).get();
      settingsRows.push({ ...channel, welcomeEnabled: setting?.welcomeEnabled ?? 0, captchaEnabled: setting?.captchaEnabled ?? 0 });
    }
    const keyboard = channelButtons(settingsRows, section);
    if (section === 'welcome') {
      for (const channel of settingsRows) keyboard.push([{ text: '✏️ Editar bienvenida · ' + String(channel.title || channel.chatId).slice(0, 24), callback_data: 'admin:welcomeedit:' + channel.chatId }]);
    }
    keyboard.push(await backRow());
    await renderPanel((section === 'welcome' ? '👋 BIENVENIDA POR CANAL' : '🧩 CAPTCHA POR CANAL') + '\nPulsa un canal para activar/desactivar.' + (section === 'welcome' ? '\nUsa los botones de edición para cambiar el texto.' : '\nEl fallo o vencimiento aplica bloqueo permanente.'), keyboard);
    return;
  }
  if (section === 'admins') {
    if (userId !== OWNER_ID) { await renderPanel('👮 Solo el propietario puede gestionar administradores.', [[{ text: await navText('back'), callback_data: 'admin:back' }]]); return; }
    const rows = await db.select().from(admins).all();
    const keyboard = [
      [{ text: '➕ Añadir administrador', callback_data: 'admin:admininput:add' }],
      [{ text: '➖ Quitar administrador', callback_data: 'admin:admininput:remove' }],
      await backRow(),
    ];
    await renderPanel('👮 ADMINISTRADORES\n\n' + (rows.length ? rows.map(a => '• ' + a.userId + ' (' + a.role + ')').join('\n') : 'Sin administradores adicionales.'), keyboard);
    return;
  }
  if (section === 'admininput') {
    if (userId !== OWNER_ID) {
      await renderPanel('⛔ Solo el propietario puede gestionar administradores.', [[{ text: await navText('back'), callback_data: 'admin:back' }]]);
      return;
    }
    const action = String(parts[2] || '');
    if (!['add','remove'].includes(action)) {
      await renderPanel('⚠️ Acción no válida.', [[{ text: await navText('back'), callback_data: 'admin:admins' }]]);
      return;
    }
    await api.sendMessage({ chat_id: chatId, text: '[CBGLOBAL:admin' + action + ']\n✍️ Responde con el ID numérico de Telegram del usuario.', reply_markup: { force_reply: true, selective: true } });
    await renderPanel('El cambio se aplicará al responder al mensaje del bot.', [[{ text: '🔙 Volver', callback_data: 'admin:admins' }]]);
    return;
  }
  if (section === 'stats') {
    const [c, r, t, b, p, purchaseRows, reactionRows] = await Promise.all([
      db.select().from(channels).all(), db.select().from(channelRoutes).all(),
      db.select().from(templates).all(), db.select().from(globalBans).all(),
      db.select().from(publications).all(), db.select().from(purchases).all(),
      db.select().from(reactionReports).all(),
    ]);
    await renderPanel(`📊 ESTADÍSTICAS\nCanales: ${c.length}\nRutas: ${r.length}\nPlantillas: ${t.length}\nBlacklist: ${b.length}\nPublicaciones: ${p.length}\nCompras registradas: ${purchaseRows.length}\nReacciones identificadas registradas: ${reactionRows.length}`, [[{ text: await navText('back'), callback_data: 'admin:back' }]]);
    await sendTopicNotification('stats', [
      '📊 CONSULTA DE ESTADÍSTICAS',
      'Solicitante: ' + userId,
      'Canales: ' + c.length,
      'Rutas: ' + r.length,
      'Plantillas: ' + t.length,
      'Blacklist: ' + b.length,
      'Publicaciones: ' + p.length,
      'Compras: ' + purchaseRows.length,
      'Reacciones identificadas: ' + reactionRows.length,
    ].join('\n'));
    return;
  }
  if (section === 'stars') {
    const rows = (await managedChannels(userId)).filter(row => Number(row.active));
    const keyboard = rows.map(row => [{
      text: '⭐ Crear publicación de pago · ' + String(row.title || row.chatId).slice(0, 24),
      callback_data: 'admin:starspublish:' + row.chatId,
    }]);
    keyboard.push([{ text: await navText('back'), callback_data: 'admin:back' }]);
    await renderPanel('⭐ PUBLICACIONES CON TELEGRAM STARS\n\nSelecciona un canal activo. Después responde con PRECIO | contenido de texto. El bot publicará una vista previa y entregará el texto solo tras confirmar el pago. Prueba el flujo antes de ofrecerlo al público.', keyboard);
    return;
  }
  if (section === 'starspublish') {
    const channelId = Number(parts[2]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) {
      await renderPanel('⛔ No tienes permiso para publicar en ese canal.', [[{ text: await navText('back'), callback_data: 'admin:stars' }]]);
      return;
    }
    const channel = await db.select().from(channels).where(eq(channels.chatId, channelId)).get();
    if (!channel || !Number(channel.active)) {
      await renderPanel('⚠️ El canal no está activo.', [[{ text: await navText('back'), callback_data: 'admin:stars' }]]);
      return;
    }
    await api.sendMessage({
      chat_id: chatId,
      text: '[CBSTAR:' + channelId + ']\n✍️ Responde con PRECIO | texto exclusivo. Ejemplo: 25 | Este es el contenido premium.',
      reply_markup: { force_reply: true, selective: true },
    });
    await renderPanel('La publicación de pago se creará para: ' + String(channel.title || channelId), [[{ text: '🔙 Volver a Stars', callback_data: 'admin:stars' }]]);
    return;
  }
  if (section === 'channeladd') {
    await renderPanel('➕ AGREGAR CANAL\n\nPulsa el botón del mensaje siguiente y elige el canal. Telegram te pedirá agregar el bot como administrador y seleccionar los permisos solicitados. Cuando Telegram confirme que el bot es administrador, el canal se registrará automáticamente.\n\nSi el selector no está disponible en tu cliente, usa “Añadir por ID”.', [[{ text: await navText('back'), callback_data: 'admin:channels' }]]);
    await api.sendMessage({
      chat_id: chatId,
      text: 'Selecciona el canal que quieres conectar:',
      reply_markup: {
        keyboard: [[{
          text: '➕ Elegir canal y agregar bot',
          request_chat: {
            request_id: 71001,
            chat_is_channel: true,
            user_administrator_rights: {
              can_manage_chat: true,
              can_post_messages: true,
              can_edit_messages: true,
              can_delete_messages: true,
              can_invite_users: true
            },
            bot_administrator_rights: {
              can_manage_chat: true,
              can_post_messages: true,
              can_edit_messages: true,
              can_delete_messages: true,
              can_invite_users: true
            }
          }
        }]],
        resize_keyboard: true,
        one_time_keyboard: true,
        input_field_placeholder: 'Elige un canal para conectar'
      }
    });
    return;
  }
  if (section === 'channeladdmanual') {
    await answer(query);
    await api.sendMessage({ chat_id: chatId, text: '[CBADDCHANNEL]\nEnvía el ID del canal y, opcionalmente, su nombre separados por |. Ejemplo: -1001234567890 | Mi canal. El bot debe ser administrador.', reply_markup: { force_reply: true, selective: true } });
    await renderPanel('➕ AÑADIR CANAL POR ID\n\nResponde al mensaje anterior con ID | NOMBRE. El bot verificará sus permisos antes de registrarlo.', [[{ text: await navText('back'), callback_data: 'admin:channels' }]]);
    return;
  }
  if (section === 'detectchannel') {
    await answer(query);
    await api.sendMessage({ chat_id: chatId, text: '[CBDETECTCHANNEL]\nReenvía aquí una publicación del canal que quieres conectar. No necesitas escribir comandos.', reply_markup: { force_reply: true, selective: true } });
    await renderPanel('🔎 DETECTAR CANAL\n\nResponde al mensaje anterior reenviando una publicación del canal. El bot leerá su ID y comprobará que tiene permisos de administrador.', [[{ text: await navText('back'), callback_data: 'admin:channels' }]]);
    return;
  }
  const text = moduleText(section);
  if (text) {
    await renderPanel(text, [[{ text: await navText('back'), callback_data: 'admin:back' }]]);
    return;
  }
  if (section === 'help') {
    await renderPanel('📚 AYUDA\n\nCANALES-BOT se administra desde los botones. Abre una sección, elige el canal y sigue las instrucciones que aparecen. Cuando una opción necesite texto, el bot abrirá un mensaje para responder; no hace falta escribir comandos.', [[{ text: await navText('back'), callback_data: 'admin:back' }]]);
    return;
  }
  await renderPanel('Sección no reconocida.', [[{ text: await navText('back'), callback_data: 'admin:back' }]]);
  } catch (error) {
    console.log('Error al procesar callback de administración:', String(error), error?.stack || '');
    // Evita que Telegram deje el botón girando indefinidamente cuando falla una consulta o una edición.
    try {
      await api.answerCallbackQuery({
        callback_query_id: query?.id,
        text: 'No se pudo ejecutar esta opción. Intenta de nuevo; el error quedó registrado.',
        show_alert: true,
      });
    } catch (answerError) {
      console.log('No se pudo responder al callback:', String(answerError));
    }
  }
}
