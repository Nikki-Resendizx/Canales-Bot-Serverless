import { api, db, InputFile } from 'sdk';
import { eq } from 'sdk/db';
import {
  admins, channels, channelSettings, globalBans, channelRoutes, joinRequests,
  templates, publications, purchases, reactionReports, knownUsers, botTexts, notificationTopics, filterConfigs, filterRejections, filterSeenContent, filterDeliveryEvents, routeForwardSettings, recipientLists, recipientListItems, scheduledPublications, scheduledPublicationTargets, repeatJobs,
} from '../schema.js';

import { defaultFilterConfig, mergeFilterConfigs, evaluateFilters, filterFingerprint, isRepeatedContent, localDateKey } from '../lib/message_filters.js';
import { parseForwardDelays, normalizeTextLineBreaks, sendWithFloodProtection } from '../lib/forwarding.js';
import { sendTopicNotification } from '../lib/notifications.js';
import { linkCerebro, unlinkCerebro, mirrorToCerebro } from '../lib/cerebro.js';
import { renderAutoFormat } from '../lib/format_auto.js';

const OWNER_ID = 8424447837;
const now = () => Date.now();
const parseId = value => /^-?\d+$/.test(String(value ?? '')) ? Number(value) : NaN;
const escapeHtml = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
function resolveFormat(format, body = '') {
  const selected = String(format ?? 'OFF').toUpperCase();
  if (selected !== 'AUTO') return selected;
  const source = String(body ?? '');
  try {
    const parsed = JSON.parse(source);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
        (typeof parsed.html === 'string' || typeof parsed.markdown === 'string' || Array.isArray(parsed.blocks))) {
      return 'RICH_MESSAGE';
    }
  } catch {}
  // AUTO mezcla HTML + Markdown/MarkdownV2 y blockquote contraído en entities.
  return 'AUTO';
}

function appendAutoRendered(current, addition) {
  const extra = typeof addition === 'string' ? { text: addition, entities: [] } : addition;
  if (!extra.text) return current;
  const base = current.text ? current.text.length + 2 : 0;
  return { text: [current.text, extra.text].filter(Boolean).join('\n\n'),
    entities: [...current.entities, ...extra.entities.map(entity => ({ ...entity, offset: base + entity.offset }))] };
}
function shiftedEntities(entities, sourceText, chunk) {
  const start = String(sourceText ?? '').indexOf(chunk);
  if (start < 0 || !Array.isArray(entities)) return [];
  return entities.filter(entity => entity.offset >= start && entity.offset + entity.length <= start + chunk.length)
    .map(entity => ({ ...entity, offset: entity.offset - start }));
}

function validateRichTemplate(value) {
  const parsed = JSON.parse(String(value ?? ''));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      !(typeof parsed.html === 'string' || typeof parsed.markdown === 'string' || Array.isArray(parsed.blocks))) {
    throw new Error('RICH_MESSAGE debe contener html, markdown o blocks.');
  }
  return parsed;
}

function correctText(value) {
  return String(value ?? '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s+([,.;!?])/g, '$1')
    .replace(/([,;!?])([^\s])/g, '$1 $2')
    .trim()
    .replace(/^([a-záéíóúñ])/u, char => char.toLocaleUpperCase('es-MX'));
}

async function isAdmin(userId) {
  if (Number(userId) === OWNER_ID) return true;
  return Boolean(await db.select().from(admins).where(eq(admins.userId, Number(userId))).get());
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
async function mapBatches(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...await Promise.all(items.slice(i, i + size).map(fn)));
  }
  return out;
}
async function managedChannels(userId) {
  if (!(await isAdmin(userId))) return [];
  const rows = await db.select().from(channels).all();
  // Antes: isAdmin + lectura DB + getChatMember secuenciales por canal
  // (30 canales = ~90 viajes antes de responder; el handler vencía en
  // silencio en /globalban, /blacklist_add e /info). Ahora el permiso del
  // actor se verifica una vez por canal y en tandas paralelas acotadas.
  const checks = await mapBatches(rows, 6, async channel => {
    try {
      const member = await api.getChatMember({ chat_id: Number(channel.chatId), user_id: Number(userId) });
      return member?.status === 'creator' || member?.status === 'administrator' ? channel : null;
    } catch (error) {
      console.log('No se pudo verificar si el administrador gestiona el canal', Number(userId), Number(channel.chatId), String(error));
      return null;
    }
  });
  return checks.filter(Boolean);
}
async function applyGlobalBan(rows, targetId, ban) {
  // rows ya viene de managedChannels: el actor ya es admin ahí, no se
  // vuelve a consultar getChatMember por canal.
  const results = await mapBatches(rows, 6, async channel => {
    try {
      if (ban) await api.banChatMember({ chat_id: channel.chatId, user_id: targetId, revoke_messages: true });
      else await api.unbanChatMember({ chat_id: channel.chatId, user_id: targetId, only_if_banned: true });
      return 1;
    } catch (error) {
      console.log('No se pudo aplicar ' + (ban ? 'baneo' : 'desbaneo') + ' global en', channel.chatId, String(error));
      return 0;
    }
  });
  return results.reduce((a, b) => a + b, 0);
}
async function say(chatId, text, extra = {}) {
  return api.sendMessage({ chat_id: chatId, text: normalizeTextLineBreaks(text), ...extra });
}
async function ensureSettings(channelId) {
  let row = await db.select().from(channelSettings).where(eq(channelSettings.channelId, channelId)).get();
  if (!row) {
    await db.insert(channelSettings).values({
      channelId, welcomeEnabled: 0, welcomeText: '👋 ¡Bienvenido, {mencion}!',
      captchaEnabled: 0, captchaQuestion: '', captchaAnswer: '', updatedAt: now(),
    }).run();
    row = await db.select().from(channelSettings).where(eq(channelSettings.channelId, channelId)).get();
  }
  return row;
}
const INFO_TEXT_DEFAULTS = {
  info: '👤 <b>INFORMACIÓN DEL USUARIO</b>\n\n<b>Nombre:</b> {mencion}\n<b>Usuario:</b> {usuario}\n<b>ID:</b> <code>{id}</code>\n<b>Biografía:</b> {biografia}\n<b>Idioma:</b> {idioma}\n<b>Premium:</b> {premium}\n\n<b>Chats donde pertenece ({total_chats}):</b>\n{chats}\n\n<b>Solicitudes pendientes ({total_solicitudes}):</b>\n{solicitudes}\n\n<b>BLACKLIST:</b> {blacklist}\n<b>Motivo:</b> {motivo}',
  chatinfo: '💬 <b>INFORMACIÓN DEL CHAT</b>\n\n<b>Nombre:</b> {nombre}\n<b>Tipo:</b> {tipo}\n<b>ID:</b> <code>{id}</code>\n<b>Biografía:</b> {biografia}\n<b>Miembros:</b> {miembros}\n<b>Enlace:</b> {enlace_html}',
};
async function getInfoTextTemplate(key) {
  try {
    const row = await db.select().from(botTexts).where(eq(botTexts.textKey, 'info_template_' + key)).get();
    return row?.body || INFO_TEXT_DEFAULTS[key];
  } catch { return INFO_TEXT_DEFAULTS[key]; }
}
function applyInfoTextTemplate(template, values) {
  const normalizedTemplate = String(template || '').replace(/\\n/g, '\n');
  return normalizedTemplate.replace(/\{([a-z_]+)\}/gi, (match, key) =>
    Object.hasOwn(values, key.toLowerCase()) ? String(values[key.toLowerCase()] ?? '') : match);
}

const NAV_DEFAULTS = {
  panel_title: '⚙️ PANEL DE ADMINISTRACIÓN',
  panel_description: 'Selecciona una sección:',
  channels: '📢 CANALES', welcome: '👋 BIENVENIDA', captcha: '🛡️ CAPTCHA', hashtags: '#️⃣ HASHTAGS',
  blacklist: '🚫 BANEO GLOBAL', routes: '🔀 DISTRIBUCIÓN', templates: '📝 PLANTILLAS',
  rules: '⚙️ REGLAS AUTOMÁTICAS', testmode: '🧪 MODO DE PRUEBA',
  publications: '💰 PUBLICACIONES', buttons: '🔘 BOTONES', formats: '🎨 FORMATOS',
  reactions: '🔔 REACCIONES', stars: '⭐ PREMIUM / ESTRELLAS', admins: '👥 ADMINISTRADORES',
  stats: '📊 ESTADÍSTICAS', settings: '⚙️ CONFIGURACIÓN', close: '❌ CERRAR', navigation: '🧭 NAVEGACIÓN', filters: '🔏 FILTROS', scheduled: '🗓️ PROGRAMACIONES', recipientlists: '📋 LISTAS DE DESTINOS',
  back: '🔙 VOLVER',
};
async function navText(key) {
  // El menú principal debe poder abrirse incluso si la migración de bot_texts aún no terminó.
  try {
    const row = await db.select().from(botTexts).where(eq(botTexts.textKey, key)).get();
    return row?.body || NAV_DEFAULTS[key] || key;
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
    ['blacklist', 'routes', 'requests'],
    ['scheduled', 'recipientlists', 'reactions'],
    ['publications', 'stars', 'stats'],
    ['admins', 'testmode', 'settings'],
    ['navigation', 'close'],
  ];
  const menu = [];
  for (const row of keys) {
    const buttons = [];
    for (const key of row) buttons.push({ text: await navText(key), callback_data: key === 'close' ? 'admin:close' : 'admin:' + key });
    menu.push(buttons);
  }
  return menu;
}


function compactFilterKey(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) { hash ^= value.charCodeAt(i); hash = Math.imul(hash, 16777619); }
  return 'fr_' + (hash >>> 0).toString(36);
}

async function evaluateGroupRouteFilters(message, route, sourceId) {
  const [globalRow, channelRow, routeRow] = await Promise.all([
    db.select().from(filterConfigs).where(eq(filterConfigs.scopeKey, 'global')).get(),
    db.select().from(filterConfigs).where(eq(filterConfigs.scopeKey, 'channel:' + sourceId)).get(),
    db.select().from(filterConfigs).where(eq(filterConfigs.scopeKey, 'route:' + route.routeKey)).get(),
  ]);
  const parse = row => { try { return row ? JSON.parse(row.configJson || '{}') : null; } catch { return null; } };
  const config = mergeFilterConfigs(defaultFilterConfig(), parse(globalRow), parse(channelRow), parse(routeRow));
  const scopeKey = 'route:' + route.routeKey;
  const shouldTrack = Boolean(config.quota?.enabled || (config.specific?.enabled && config.specific?.blockRepeated));
  const eventKey = shouldTrack ? scopeKey + ':' + sourceId + ':' + String(message.message_id) : '';
  const publicationKey = shouldTrack ? scopeKey + ':' + sourceId + ':' + String(message.media_group_id || message.message_id) : '';
  if (eventKey && await db.select().from(filterDeliveryEvents).where(eq(filterDeliveryEvents.eventKey, eventKey)).get()) {
    return { accepted: false, alreadyDelivered: true };
  }

  let result = evaluateFilters(message, config);
  let fingerprint = '';
  if (result.accepted && !message.media_group_id && config.specific?.enabled && config.specific?.blockRepeated) {
    fingerprint = sourceId + ':' + route.routeKey + ':' + filterFingerprint(message);
    const seen = await db.select().from(filterSeenContent).where(eq(filterSeenContent.fingerprint, fingerprint)).get();
    if (isRepeatedContent(message, config, seen?.createdAt, Date.now())) {
      result = { accepted: false, key: 'specific', reason: 'Se detectó una publicación repetida dentro del periodo configurado.', behavior: config.rejection?.perFilter?.specific || config.rejection?.default || 'discard' };
    }
  }

  let reserved = false;
  if (result.accepted && eventKey) {
    await db.insert(filterDeliveryEvents).values({ eventKey, scopeKey, publicationKey, createdAt: Date.now() }).onConflictDoNothing().run();
    reserved = true;
  }
  if (result.accepted && config.quota?.enabled && Number(config.quota.maxMessages) > 0) {
    const minutes = Math.max(1, Math.min(10080, Number(config.quota.windowMinutes) || 25));
    const cutoff = Date.now() - minutes * 60 * 1000;
    const events = await db.select().from(filterDeliveryEvents).all();
    const publications = new Set(events.filter(row => row.scopeKey === scopeKey && Number(row.createdAt) >= cutoff).map(row => row.publicationKey || row.eventKey));
    if (publications.size > Number(config.quota.maxMessages)) {
      if (eventKey) await db.delete(filterDeliveryEvents).where(eq(filterDeliveryEvents.eventKey, eventKey)).run();
      reserved = false;
      result = { accepted: false, key: 'quota', reason: 'Se alcanzó el límite de ' + Number(config.quota.maxMessages) + ' publicaciones cada ' + minutes + ' minutos.', behavior: config.rejection?.perFilter?.quota || config.rejection?.default || 'discard' };
    }
  }

  if (result.accepted && config.quota?.enabled && Number(config.quota.dailyMaxMessages) > 0) {
    const timezone = config.time?.timezone || 'America/Mexico_City';
    const today = localDateKey(new Date(), timezone);
    const events = await db.select().from(filterDeliveryEvents).all();
    const dailyPublications = new Set(events
      .filter(row => row.scopeKey === scopeKey && localDateKey(new Date(Number(row.createdAt)), timezone) === today)
      .map(row => row.publicationKey || row.eventKey));
    if (dailyPublications.size > Number(config.quota.dailyMaxMessages)) {
      if (eventKey) await db.delete(filterDeliveryEvents).where(eq(filterDeliveryEvents.eventKey, eventKey)).run();
      reserved = false;
      result = { accepted: false, key: 'quota', reason: 'Se alcanzó el límite diario de ' + Number(config.quota.dailyMaxMessages) + ' publicaciones.', behavior: config.rejection?.perFilter?.quota || config.rejection?.default || 'discard' };
    }
  }

  if (!result.accepted) {
    const rejectionKey = compactFilterKey([scopeKey, sourceId, message.message_id, result.key].join(':'));
    try {
      await db.insert(filterRejections).values({
        rejectionKey, sourceChatId: sourceId, destinationChatId: Number(route.destinationChatId),
        sourceMessageId: Number(message.message_id), routeKey: String(route.routeKey),
        filterKey: String(result.key), reason: String(result.reason).slice(0, 500),
        behavior: result.behavior === 'review' ? 'review' : 'discard',
        status: result.behavior === 'review' ? 'pending' : 'rejected', createdAt: Date.now(),
      }).onConflictDoNothing().run();
    } catch (error) { console.log('No se pudo registrar el rechazo de ruta de grupo', rejectionKey, String(error)); }
    if (result.behavior === 'review') {
      try {
        const errorTopic = await db.select().from(notificationTopics)
          .where(eq(notificationTopics.topicKey, 'errors')).get();
        if (!errorTopic) throw new Error('No está configurado el tema ERRORES');
        await api.sendMessage({
          chat_id: Number(errorTopic.chatId),
          message_thread_id: Number(errorTopic.messageThreadId),
          text: ['⏳ PUBLICACIÓN EN REVISIÓN', 'Origen: ' + String(message.chat?.title || sourceId), 'Destino: ' + Number(route.destinationChatId), 'Motivo: ' + String(result.reason)].join('\n'),
          reply_markup: { inline_keyboard: [[
            { text: '✅ Aprobar y reenviar', callback_data: 'admin:filterreview:approve:' + rejectionKey },
            { text: '🗑️ Descartar', callback_data: 'admin:filterreview:discard:' + rejectionKey },
          ]] },
        });
      } catch (error) { console.log('No se pudo notificar revisión de mensaje de grupo', rejectionKey, String(error)); }
    }
    return { accepted: false, result };
  }
  return { accepted: true, scopeKey, eventKey, publicationKey, fingerprint, reserved };
}

async function recordGroupRouteDelivery(check) {
  if (!check.fingerprint) return;
  try {
    await db.insert(filterSeenContent).values({
      fingerprint: check.fingerprint,
      sourceChatId: Number(check.fingerprint.split(':')[0]),
      createdAt: Date.now(),
    }).onConflictDoUpdate({ target: filterSeenContent.fingerprint, set: { createdAt: Date.now() } }).run();
  } catch (error) { console.log('No se pudo guardar huella de grupo', String(error)); }
}

async function releaseGroupRouteDelivery(check) {
  if (!check?.reserved || !check.eventKey) return;
  try { await db.delete(filterDeliveryEvents).where(eq(filterDeliveryEvents.eventKey, check.eventKey)).run(); }
  catch (error) { console.log('No se pudo liberar reserva de cuota de grupo', check.eventKey, String(error)); }
}

function parseButtonSyntax(source, rulesUrl = '') {
  const keyboard = [];
  for (const rawLine of String(source ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//')) continue;
    const row = [];
    for (let rawButton of line.split(/\s+(?:\||&&)\s+/)) {
      rawButton = rawButton.trim();
      let style;
      const styleMatch = rawButton.match(/^#([pgrbsd])\s+/i);
      if (styleMatch) {
        const styles = { p: 'primary', b: 'primary', g: 'success', s: 'success', r: 'danger', d: 'danger' };
        style = styles[styleMatch[1].toLowerCase()];
        rawButton = rawButton.slice(styleMatch[0].length).trim();
      }
      const splitAt = rawButton.indexOf(' - ');
      if (splitAt < 1) throw new Error('Cada botón debe usar: Texto - acción');
      let label = rawButton.slice(0, splitAt).trim();
      const action = rawButton.slice(splitAt + 3).trim();
      const emoji = label.match(/\s+\{emoji:(\d+)\}$/i);
      const button = { text: label.replace(/\s+\{emoji:\d+\}$/i, '').trim() };
      if (emoji) button.icon_custom_emoji_id = emoji[1];
      if (style) button.style = style;
      if (/^https?:\/\//i.test(action)) button.url = action;
      else if (/^(?:t\.me|www\.t\.me)\//i.test(action)) button.url = 'https://' + action.replace(/^www\./i, '');
      else if (/^callback:/i.test(action)) button.callback_data = 'btn:callback:' + action.slice(9).trim();
      else if (/^(?:popup|alert):/i.test(action)) button.callback_data = 'btn:popup:' + action.slice(action.indexOf(':') + 1).trim();
      else if (/^copy:/i.test(action)) button.copy_text = { text: action.slice(5).trim() };
      else if (/^share:/i.test(action)) button.url = 'https://t.me/share/url?text=' + encodeURIComponent(action.slice(6).trim());
      else throw new Error('Acción no válida: usa una URL, callback:TEXTO, popup:TEXTO, alert:TEXTO, copy:TEXTO o share:TEXTO.');
      if (button.callback_data && button.callback_data.length > 64) throw new Error('El callback supera el límite de 64 caracteres; acorta el texto.');
      if (!button.text) throw new Error('El texto del botón no puede estar vacío.');
      row.push(button);
    }
    if (row.length) keyboard.push(row);
  }
  if (!keyboard.length) throw new Error('No se encontraron botones. Escribe una línea por fila y separa columnas con | o &&.');
  if (keyboard.length > 8 || keyboard.some(row => row.length > 8)) throw new Error('Telegram permite hasta 8 filas y 8 botones por fila.');
  return keyboard;
}

const HELP = [
  '📚 AYUDA · CANALES-BOT',
  '/start — iniciar el bot y mostrar el menú de bienvenida',
  '/help — mostrar esta guía completa de comandos',
  '/admin — abrir el panel privado de administración (solo administradores autorizados)',
  '/channels — listar los canales registrados y disponibles para ti',
  '/info ID|@usuario — consultar información de un usuario conocido por el bot',
  '/chatinfo ID_CHAT — consultar información de un grupo o canal',
  '/addchannel ID [título] — registrar un canal (el bot debe estar agregado como administrador)',
  '/delchannel ID — eliminar el registro de un canal',
  '/welcome ID on|off — activar o desactivar bienvenida por canal',
  '/welcometext ID texto — editar bienvenida',
  '/captcha ID on|off — activar o desactivar CAPTCHA por canal',
  '/correction ID on|off — corrección básica del texto',
  '/hashtags ID texto — hashtags por canal',
  '/description ID texto — plantilla de descripción con {texto}',
  '/missingdata ID texto — texto de respaldo si falta el contenido',
  '/setnotifications — configurar el grupo central de avisos (solo propietario; ejecutar dentro del supergrupo con temas)',
  '/blacklist_add ID|@username [motivo] — añadir usuario a la lista negra y bloquearlo en los canales gestionados',
  '/globalban ID|@username [motivo] — alias para aplicar baneo global',
  '/blacklist_remove ID|@username — retirar de la lista negra y quitar el baneo',
  '/globalunban ID|@username — alias para retirar el baneo global',
  '/globalban ID|@username [motivo] y /globalunban ID|@username — moderación global',
  '/blacklist — consultar blacklist',
  '/route_add ORIGEN DESTINO — crear ruta',
  '/route_group ORIGENES DESTINOS — crear distribución múltiple en lote; IDs separados por comas, crea todas las combinaciones posibles',
  '/route_remove ORIGEN DESTINO — borrar ruta',
  '/routes — listar rutas',
  '/list_create NOMBRE — crear una lista de destinos',
  '/list_add CLAVE ID_CANAL — agregar destino a una lista',
  '/list_remove CLAVE ID_CANAL — quitar destino de una lista',
  '/lists — consultar listas de destinos',
  '/schedule_add ORIGEN_ID MENSAJE_ID FECHA_ISO DESTINOS copy|forward [INTERVALO_MIN] [REPETICIONES] — programar publicación; DESTINOS admite IDs separados por coma o @CLAVE_LISTA; 0 repeticiones significa indefinidas',
  '/schedule_list — consultar programaciones',
  '/schedule_pause CLAVE — pausar una programación',
  '/schedule_resume CLAVE — reanudar una programación',
  '/schedule_cancel CLAVE — cancelar una programación',
  '/template_set ID_CANAL TIPO FORMATO texto — crear/editar plantilla',
  'Tipos de plantilla: default, text, photo, video, gif, audio, document, video_note, album, link y forward.',
  'Variables de plantilla: {canal}, {descripcion}, {titulo}, {enlace}, {enlace_cerrado}, {hashtags}, {fecha}, {contenido}, {vacio} (también {texto}). {enlace} usa el enlace público del canal o crea un enlace de invitación abierto para canales privados; {enlace_cerrado} crea un enlace que requiere aprobación de un administrador. El bot necesita permiso para invitar miembros cuando se generan enlaces privados. {vacio} evita cualquier modificación automática de la publicación.',
  '/template_list ID_CANAL — listar plantillas',
  '/template_buttons ID_CANAL TIPO — configurar botones por sintaxis de líneas o JSON',
  '/button_edit ID_CANAL TIPO N texto - acción — editar un botón (índice 1-based)',
  '/button_delete ID_CANAL TIPO N — eliminar un botón individual',
  'Sintaxis: Visitar canal - https://t.me/ejemplo | #g Acceder - https://t.me/ejemplo',
  'Acciones: callback:TEXTO, popup:TEXTO, copy:TEXTO, share:TEXTO, rules. Estilos: #p azul, #g verde, #r rojo (también #b/#d). Emoji premium: Texto {emoji:ID}. Separa columnas con | o &&.',
  '/template_delete ID_CANAL TIPO — borrar plantilla',
  '/publish ID_CANAL texto — publicar texto',
  '/publish_paid ID_CANAL PRECIO_STARS texto — crear publicación de pago en Stars, o responder a un mensaje multimedia',
  'Responde a un mensaje con /publish ID_CANAL para copiarlo al canal.',
  '/navtexts y /navtext CLAVE texto — editar textos de navegación',
  '/stats — consultar estadísticas generales',
  '/addadmin ID — autorizar un administrador (solo propietario)',
  '/deladmin ID — retirar un administrador (solo propietario)',
  '',
  'Formatos: AUTO (mezcla HTML + Markdown/MarkdownV2 a la vez, incluido <blockquote expandable>…</blockquote> o > cita con || al final), HTML, Markdown, MarkdownV2, OFF y RICH_MESSAGE (JSON válido).',
  'Variables de bienvenida: {mencion}, {nombre}, {username}, {userid}, {canal}.',
  'Autolimpieza: los mensajes de servicio de Telegram (entradas/salidas, cambios de título/foto, mensajes fijados, temas y eventos automáticos) se eliminan automáticamente cuando Telegram permite borrarlos. El bot necesita el permiso can_delete_messages; los mensajes normales y publicaciones se conservan.',
  'El bot debe tener permisos de administrador en cada canal/grupo. Los comandos que modifican canales requieren que tengas permisos de administración sobre ese canal.',
  'Consejo: puedes gestionar la mayoría de las funciones desde /admin sin escribir comandos. Usa los ID numéricos de los canales y usuarios cuando se soliciten.'
].join('\n');

// Mensajes de servicio de Telegram: no son publicaciones de usuarios y pueden limpiarse
// sin tocar contenido normal, medios ni mensajes reenviados.
const TELEGRAM_SERVICE_MESSAGE_FIELDS = [
  'new_chat_members', 'left_chat_member', 'new_chat_title', 'new_chat_photo',
  'delete_chat_photo', 'group_chat_created', 'supergroup_chat_created',
  'channel_chat_created', 'message_auto_delete_timer_changed',
  'migrate_to_chat_id', 'migrate_from_chat_id', 'pinned_message',
  'forum_topic_created', 'forum_topic_edited', 'forum_topic_closed',
  'forum_topic_reopened', 'general_forum_topic_hidden',
  'general_forum_topic_unhidden', 'video_chat_scheduled',
  'video_chat_started', 'video_chat_ended', 'video_chat_participants_invited',
  'giveaway_created', 'giveaway_completed', 'giveaway_winners',
  'boost_added', 'chat_background_set',
];

function isTelegramServiceMessage(message) {
  return TELEGRAM_SERVICE_MESSAGE_FIELDS.some(field =>
    Object.prototype.hasOwnProperty.call(message ?? {}, field) &&
    message[field] !== null && message[field] !== undefined
  );
}

async function autoDeleteServiceMessage(message) {
  if (!message?.chat?.id || !message?.message_id || !isTelegramServiceMessage(message)) return false;
  try {
    const cleanup = await db.select().from(filterConfigs)
      .where(eq(filterConfigs.scopeKey, 'cleanup:' + Number(message.chat.id))).get();
    if (cleanup) {
      let config = {};
      try { config = JSON.parse(cleanup.configJson || '{}'); } catch {}
      if (config.enabled === false) return false;
    }
    await api.deleteMessage({
      chat_id: Number(message.chat.id),
      message_id: Number(message.message_id),
    });
    console.log('Mensaje de servicio eliminado automáticamente:', message.chat.id, message.message_id);
    return true;
  } catch (error) {
    // Telegram solo permite borrar mensajes recientes y el bot necesita can_delete_messages.
    console.log('No se pudo eliminar mensaje de servicio; verifica can_delete_messages y el límite de 48 h:',
      message.chat.id, message.message_id, String(error));
    return false;
  }
}

export default async function (message) {
  if (!message?.chat?.id) return;
  // /vincularcerebro va primero: solo la Owner (8424447837), borra el mensaje
  // con la llave y no se registra ni se espeja. Sin llave vinculada, el
  // espejo no hace nada y el bot sigue igual que siempre.
  const earlyCmd = typeof message.text === 'string'
    ? message.text.trim().split(/\s+/)[0].toLowerCase().replace(/@.*$/, '') : '';
  if (earlyCmd === '/vincularcerebro') { await linkCerebro(message, OWNER_ID); return; }
  if (earlyCmd === '/desvincular_cerebro') { await unlinkCerebro(message, OWNER_ID); return; }
  if (await autoDeleteServiceMessage(message)) return;
  if (!message?.from) return;
  // Espejo a Control Bots no bloqueante: si falla, ni se nota; el registro,
  // las plantillas y las notificaciones siguen su camino normal.
  try { mirrorToCerebro(message); } catch { /* espejo caído: el bot sigue */ }
  const chatId = Number(message.chat.id);
  const userId = Number(message.from.id);
  const text = normalizeTextLineBreaks(message.text ?? '').trim();
  const isPrivate = chatId === userId;
  if (!message.from.is_bot && Number.isSafeInteger(userId) && userId > 0) {
    try {
      const knownBefore = await db.select().from(knownUsers).where(eq(knownUsers.userId, userId)).get();
      const displayName = [message.from.first_name, message.from.last_name].filter(Boolean).join(' ');
      await db.insert(knownUsers).values({
        userId,
        username: String(message.from.username ?? '').toLowerCase(),
        displayName,
        lastSeenAt: now(),
      }).onConflictDoUpdate({
        target: knownUsers.userId,
        set: {
          username: String(message.from.username ?? '').toLowerCase(),
          displayName,
          lastSeenAt: now(),
        },
      }).run();
      if (!knownBefore) await sendTopicNotification('users', [
        '👤 NUEVO USUARIO REGISTRADO', 'Nombre: ' + (displayName || 'Usuario'),
        'Usuario: ' + (message.from.username ? '@' + message.from.username : 'Sin username'),
        'ID: ' + userId, 'Origen: interacción con el bot',
        'Fecha: ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }),
      ].join('\n'));
    } catch (error) {
      console.log('No se pudo actualizar el registro de usuario conocido', String(error));
      await sendTopicNotification('errors', '⚠️ ERROR AL REGISTRAR USUARIO\nID: ' + userId + '\n' + String(error));
    }
  }

  if (message.chat_shared) {
    if (!isPrivate || !(await isAdmin(userId))) {
      await say(chatId, '⛔ Solo un administrador autorizado puede conectar canales desde el panel.', { reply_markup: { remove_keyboard: true } });
      return;
    }
    const sharedChatId = Number(message.chat_shared.chat_id);
    if (!Number.isSafeInteger(sharedChatId)) {
      await say(chatId, '⚠️ Telegram no devolvió un ID de canal válido.', { reply_markup: { remove_keyboard: true } });
      return;
    }
    try {
      const botInfo = await api.getMe();
      const membership = await api.getChatMember({ chat_id: sharedChatId, user_id: botInfo.id });
      if (membership?.status !== 'administrator') {
        await say(chatId, '⚠️ Seleccionaste el canal, pero Telegram aún no confirma que el bot sea administrador. Añádelo como administrador y vuelve a abrir 📢 CANALES.', { reply_markup: { remove_keyboard: true } });
        return;
      }
      let title = String(sharedChatId);
      try {
        const selectedChat = await api.getChat({ chat_id: sharedChatId });
        title = String(selectedChat?.title || selectedChat?.username || sharedChatId);
      } catch (error) {
        console.log('No se pudo consultar el título del canal seleccionado', String(error));
      }
      await db.insert(channels).values({ chatId: sharedChatId, title, addedBy: userId, active: 1, createdAt: now() })
        .onConflictDoUpdate({ target: channels.chatId, set: { title, active: 1 } }).run();
      await ensureSettings(sharedChatId);
      await say(chatId, '✅ Canal conectado y registrado automáticamente: ' + title + ' (' + sharedChatId + ').', { reply_markup: { remove_keyboard: true } });
    } catch (error) {
      console.log('No se pudo verificar el canal seleccionado', String(error));
      await say(chatId, '⚠️ No pude verificar que el bot sea administrador de ese canal. Comprueba sus permisos y vuelve a intentarlo.', { reply_markup: { remove_keyboard: true } });
    }
    return;
  }

  if (message.successful_payment) {
    const payment = message.successful_payment;
    const publicationKey = String(payment.invoice_payload ?? '');
    const publication = await db.select().from(publications).where(eq(publications.publicationKey, publicationKey)).get();
    if (!publication || publication.status !== 'paid' || payment.currency !== 'XTR' || Number(payment.total_amount) !== Number(publication.starsPrice)) {
      await say(chatId, '⚠️ El pago llegó, pero no pude validar la publicación. Contacta al administrador con el ID de pago: ' + String(payment.telegram_payment_charge_id ?? 'no disponible'));
      return;
    }
    const purchaseKey = `${publicationKey}:${userId}`;
    const previous = await db.select().from(purchases).where(eq(purchases.purchaseKey, purchaseKey)).get();
    if (previous?.status === 'paid') {
      await say(chatId, '✅ Este pago ya estaba registrado. Si no recibiste el contenido, contacta al administrador.');
      return;
    }
    await db.insert(purchases).values({
      purchaseKey, publicationKey, buyerId: userId,
      telegramChargeId: String(payment.telegram_payment_charge_id ?? ''),
      providerChargeId: String(payment.provider_payment_charge_id ?? ''),
      status: 'paid', createdAt: now(), updatedAt: now(),
    }).onConflictDoUpdate({
      target: purchases.purchaseKey,
      set: {
        telegramChargeId: String(payment.telegram_payment_charge_id ?? ''),
        providerChargeId: String(payment.provider_payment_charge_id ?? ''),
        status: 'paid', updatedAt: now(),
      },
    }).run();
    let paidContent = {};
    try { paidContent = JSON.parse(publication.payloadJson || '{}'); } catch { paidContent = {}; }
    if (paidContent.type === 'copy' && Number.isSafeInteger(Number(paidContent.sourceChatId)) && Number.isSafeInteger(Number(paidContent.sourceMessageId))) {
      await api.copyMessage({ chat_id: userId, from_chat_id: Number(paidContent.sourceChatId), message_id: Number(paidContent.sourceMessageId) });
    } else if (paidContent.type === 'text' && typeof paidContent.text === 'string') {
      await say(chatId, '💎 CONTENIDO DESBLOQUEADO\n\n' + paidContent.text);
    } else {
      await say(chatId, '✅ Pago confirmado. El contenido requiere revisión del administrador; conserva este mensaje como comprobante.');
    }
    return;
  }


  const globalInputPrompt = String(message.reply_to_message?.text ?? '');
  const globalInputMatch = globalInputPrompt.match(/\[CBGLOBAL:(blackadd|blackremove|adminadd|adminremove)\]/i);
  if (globalInputMatch && /^admin/i.test(globalInputMatch[1]) && isPrivate && userId === OWNER_ID && text && !text.startsWith('/')) {
    const action = globalInputMatch[1].toLowerCase();
    const target = parseId(text);
    if (!Number.isSafeInteger(target) || target <= 0 || target === OWNER_ID) {
      await say(chatId, '⚠️ Envía un ID numérico válido. El propietario no puede quitarse desde este menú.');
      return;
    }
    if (action === 'adminadd') {
      await db.insert(admins).values({ userId: target, role: 'admin', createdAt: now() }).onConflictDoNothing().run();
      await say(chatId, '✅ Administrador añadido: ' + target + '.');
      await sendTopicNotification('admins', '👥 NUEVO ADMINISTRADOR\nID: ' + target + '\nAñadido por: ' + userId);
    } else {
      await db.delete(admins).where(eq(admins.userId, target)).run();
      await say(chatId, '✅ Administrador eliminado: ' + target + '.');
      await sendTopicNotification('admins', '👥 ADMINISTRADOR ELIMINADO\nID: ' + target + '\nEliminado por: ' + userId);
    }
    return;
  }
  if (globalInputMatch && /^black/i.test(globalInputMatch[1]) && isPrivate && await isAdmin(userId) && text && !text.startsWith('/')) {
    const action = globalInputMatch[1].toLowerCase().replace(/^black/, '');
    const [first, ...rest] = text.split(/\s+/);
    let targetId = parseId(first);
    let username = first.startsWith('@') ? first.slice(1).toLowerCase() : '';
    if (!Number.isSafeInteger(targetId) && username) {
      const known = await db.select().from(knownUsers).where(eq(knownUsers.username, username)).get();
      targetId = Number(known?.userId);
    }
    if (!Number.isSafeInteger(targetId) || targetId <= 0) {
      await say(chatId, '⚠️ No pude resolver ese usuario. Usa su ID numérico o un @username que el bot ya conozca.');
      return;
    }
    if (action === 'add') {
      const reason = rest.join(' ') || 'Sin motivo especificado';
      await db.insert(globalBans).values({ userId: targetId, username, reason, bannedBy: userId, createdAt: now() })
        .onConflictDoUpdate({ target: globalBans.userId, set: { username, reason, bannedBy: userId, createdAt: now() } }).run();
      await say(chatId, '⏳ Usuario guardado en blacklist. Aplicando baneo en tus canales…');
      const rows = await managedChannels(userId);
      const count = await applyGlobalBan(rows, targetId, true);
      await say(chatId, '🚫 Usuario añadido a la blacklist. Baneos aplicados en ' + count + '/' + rows.length + ' canales administrados.');
      await sendTopicNotification('blacklist', ['🚫 USUARIO AÑADIDO A LA BLACKLIST', 'ID: ' + targetId, 'Usuario: ' + (username ? '@' + username : 'No disponible'), 'Motivo: ' + reason, 'Baneos aplicados: ' + count + '/' + rows.length, 'Administrador: ' + userId].join('\n'));
      await sendTopicNotification('id_matches', '🆔 ID REGISTRADO EN BLACKLIST\nID: ' + targetId + '\nMotivo: ' + reason);
    } else {
      await db.delete(globalBans).where(eq(globalBans.userId, targetId)).run();
      await say(chatId, '⏳ Usuario retirado de la blacklist. Solicitando desbaneo en tus canales…');
      const rows = await managedChannels(userId);
      const count = await applyGlobalBan(rows, targetId, false);
      await say(chatId, '✅ Usuario eliminado de la blacklist. Desbaneos solicitados en ' + count + '/' + rows.length + ' canales administrados.');
      await sendTopicNotification('blacklist', ['♻️ USUARIO RETIRADO DE LA BLACKLIST', 'ID: ' + targetId, 'Desbaneos solicitados: ' + count + '/' + rows.length, 'Administrador: ' + userId].join('\n'));
    }
    return;
  }

  const joinCountPrompt = String(message.reply_to_message?.text ?? '');
  const joinCountMatch = joinCountPrompt.match(/\[CBJOINCOUNT:(-?\d+)\]/i);
  if (joinCountMatch && isPrivate && await isAdmin(userId) && text && !text.startsWith('/')) {
    const channelId = Number(joinCountMatch[1]);
    const count = Number(text.trim());
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) {
      await say(chatId, '⛔ No tienes permiso para gestionar las solicitudes de ese chat.');
      return;
    }
    if (!Number.isSafeInteger(count) || count < 1 || count > 100000) {
      await say(chatId, '⚠️ Envía un número entero entre 1 y 100000.');
      return;
    }
    const pending = (await db.select().from(joinRequests).all())
      .filter(row => row.status === 'pending' && Number(row.chatId) === channelId)
      .sort((a, b) => Number(a.requestedAt) - Number(b.requestedAt))
      .slice(0, count);
    if (!pending.length) {
      await say(chatId, 'No hay solicitudes pendientes para aceptar en ese chat.');
      return;
    }
    let approved = 0;
    let failed = 0;
    for (const request of pending) {
      try {
        await api.approveChatJoinRequest({ chat_id: Number(request.chatId), user_id: Number(request.userId) });
        await db.update(joinRequests).set({
          status: 'approved', decidedBy: userId, decidedAt: now(),
        }).where(eq(joinRequests.requestKey, request.requestKey)).run();
        approved++;
      } catch (error) {
        failed++;
        console.log('No se pudo aprobar solicitud por cantidad personalizada', request.requestKey, String(error));
      }
    }
    const remaining = (await db.select().from(joinRequests).all())
      .filter(row => row.status === 'pending' && Number(row.chatId) === channelId).length;
    await say(chatId, '📥 RESULTADO DE ACEPTACIÓN\n\n✅ Aprobadas: ' + approved +
      '\n⚠️ No procesadas: ' + failed + '\n⏳ Pendientes restantes: ' + remaining +
      '\n\nAbre Solicitudes para continuar gestionándolas.');
    return;
  }

  const forwardInputPrompt = String(message.reply_to_message?.text ?? '');
  const forwardInputMatch = forwardInputPrompt.match(/\[CBFORWARD:(-?\d+):(-?\d+)\]/i);
  if (forwardInputMatch && isPrivate && await isAdmin(userId) && text && !text.startsWith('/')) {
    const sourceId = Number(forwardInputMatch[1]);
    const destinationId = Number(forwardInputMatch[2]);
    const routeKey = sourceId + ':' + destinationId;
    if (!(await canManageChannel(userId, sourceId)) || !(await canManageChannel(userId, destinationId))) {
      await say(chatId, '⛔ No tienes permiso para modificar esa ruta.');
      return;
    }
    const route = await db.select().from(channelRoutes).where(eq(channelRoutes.routeKey, routeKey)).get();
    if (!route) { await say(chatId, '⚠️ La ruta ya no existe.'); return; }
    const parsedDelays = parseForwardDelays(text);
    if (!parsedDelays.valid) {
      await say(chatId, '⚠️ ' + parsedDelays.reason + ' Uno por línea.');
      return;
    }
    const row = await db.select().from(routeForwardSettings).where(eq(routeForwardSettings.routeKey, routeKey)).get();
    let config = {};
    try { config = JSON.parse(row?.configJson || '{}'); } catch { config = {}; }
    config.initialDelaySeconds = parsedDelays.initialDelaySeconds;
    config.intervalSeconds = parsedDelays.intervalSeconds;
    await db.insert(routeForwardSettings).values({ routeKey, configJson: JSON.stringify(config), updatedBy: userId, updatedAt: now() })
      .onConflictDoUpdate({ target: routeForwardSettings.routeKey, set: { configJson: JSON.stringify(config), updatedBy: userId, updatedAt: now() } }).run();
    await say(chatId, '✅ Tiempos guardados para la ruta ' + sourceId + ' → ' + destinationId + '.');
    return;
  }

  const navInputPrompt = String(message.reply_to_message?.text ?? '');
  const navInputMatch = navInputPrompt.match(/\[CBNAV:([a-z_]+)\]/i);
  if (navInputMatch && isPrivate && await isAdmin(userId) && text && !text.startsWith('/')) {
    const key = navInputMatch[1];
    if (!Object.hasOwn(NAV_DEFAULTS, key) || key === 'close') {
      await say(chatId, '⚠️ La etiqueta de navegación no es válida.');
      return;
    }
    if (text.trim().toLowerCase() === 'default') {
      await db.delete(botTexts).where(eq(botTexts.textKey, key)).run();
      await say(chatId, '✅ Se restauró la etiqueta original: ' + key + '.');
    } else {
      if (text.length > 100) { await say(chatId, '⚠️ La etiqueta no puede superar 100 caracteres.'); return; }
      await db.insert(botTexts).values({ textKey: key, body: text, updatedBy: userId, updatedAt: now() })
        .onConflictDoUpdate({ target: botTexts.textKey, set: { body: text, updatedBy: userId, updatedAt: now() } }).run();
      await say(chatId, '✅ Etiqueta de navegación actualizada: ' + key + '.');
    }
    return;
  }

  const infoTemplatePrompt = String(message.reply_to_message?.text ?? '');
  const infoTemplateMatch = infoTemplatePrompt.match(/\[CBINFOTEMPLATE:(info|chatinfo)\]/i);
  if (infoTemplateMatch && isPrivate && await isAdmin(userId) && text && !text.startsWith('/')) {
    const key = infoTemplateMatch[1].toLowerCase();
    const textKey = 'info_template_' + key;
    if (text.trim().toLowerCase() === 'default') {
      await db.delete(botTexts).where(eq(botTexts.textKey, textKey)).run();
      await say(chatId, '✅ Plantilla de /' + key + ' restaurada a su formato original.');
    } else {
      if (text.length > 3500) { await say(chatId, '⚠️ La plantilla no puede superar 3500 caracteres.'); return; }
      const body = normalizeTextLineBreaks(text);
      await db.insert(botTexts).values({ textKey, body, updatedBy: userId, updatedAt: now() })
        .onConflictDoUpdate({ target: botTexts.textKey, set: { body, updatedBy: userId, updatedAt: now() } }).run();
      await say(chatId, '✅ Plantilla textual de /' + key + ' actualizada.');
    }
    return;
  }

  const addChannelPrompt = String(message.reply_to_message?.text ?? '');
  if (/\[CBADDCHANNEL\]/.test(addChannelPrompt) && isPrivate && await isAdmin(userId) && text && !text.startsWith('/')) {
    const separator = text.indexOf('|');
    const id = parseId(separator >= 0 ? text.slice(0, separator).trim() : text.trim());
    const title = separator >= 0 ? text.slice(separator + 1).trim() : '';
    if (!Number.isSafeInteger(id) || id === 0) { await say(chatId, '⚠️ El ID del canal no es válido. Vuelve a responder con ID | NOMBRE.'); return; }
    const existing = await db.select().from(channels).where(eq(channels.chatId, id)).get();
    if (existing && Number(existing.addedBy) !== userId && userId !== OWNER_ID) { await say(chatId, '⛔ Ese canal ya está registrado por otro administrador.'); return; }
    try {
      const botInfo = await api.getMe();
      const membership = await api.getChatMember({ chat_id: id, user_id: botInfo.id });
      if (!['administrator','creator'].includes(String(membership?.status))) { await say(chatId, '⚠️ Añade primero el bot como administrador del canal y vuelve a intentarlo.'); return; }
      const chat = await api.getChat({ chat_id: id });
      await db.insert(channels).values({ chatId: id, title: title || String(chat?.title || id), addedBy: userId, active: 1, createdAt: now() })
        .onConflictDoUpdate({ target: channels.chatId, set: { title: title || String(chat?.title || id), active: 1, addedBy: userId } }).run();
      await ensureSettings(id);
      await say(chatId, '✅ Canal verificado y registrado: ' + String(title || chat?.title || id) + ' (' + id + ').', { reply_markup: { inline_keyboard: [[{ text: '⚙️ Abrir canales', callback_data: 'admin:channels' }]] } });
    } catch (error) {
      console.log('No se pudo registrar canal desde el formulario del panel', id, String(error));
      await say(chatId, '⚠️ No pude verificar el canal. Comprueba el ID y que el bot sea administrador.');
    }
    return;
  }
  const detectChannelPrompt = String(message.reply_to_message?.text ?? '');
  if (/\[CBDETECTCHANNEL\]/.test(detectChannelPrompt) && isPrivate && await isAdmin(userId) && (message.forward_origin || message.forward_from_chat)) {
    const forwardedChat = message.forward_origin?.chat || message.forward_from_chat;
    const id = Number(forwardedChat?.id);
    if (!Number.isSafeInteger(id) || forwardedChat?.type !== 'channel') { await say(chatId, '⚠️ El mensaje reenviado no contiene metadatos de un canal. Usa «Añadir por ID».'); return; }
    try {
      const botInfo = await api.getMe();
      const membership = await api.getChatMember({ chat_id: id, user_id: botInfo.id });
      if (!['administrator','creator'].includes(String(membership?.status))) { await say(chatId, '⚠️ El bot todavía no es administrador de ese canal. Agrégalo y vuelve a reenviar una publicación.'); return; }
      const title = String(forwardedChat.title || id);
      await db.insert(channels).values({ chatId: id, title, addedBy: userId, active: 1, createdAt: now() })
        .onConflictDoUpdate({ target: channels.chatId, set: { title, active: 1, addedBy: userId } }).run();
      await ensureSettings(id);
      await say(chatId, '✅ Canal detectado, verificado y registrado: ' + title + ' (' + id + ').', { reply_markup: { inline_keyboard: [[{ text: '⚙️ Abrir canales', callback_data: 'admin:channels' }]] } });
    } catch (error) {
      console.log('No se pudo registrar canal detectado desde el panel', id, String(error));
      await say(chatId, '⚠️ No pude verificar el canal. Comprueba que el bot sea administrador.');
    }
    return;
  }

  const listCreatePrompt = String(message.reply_to_message?.text ?? '');
  if (/\[CBLISTCREATE\]/.test(listCreatePrompt) && isPrivate && await isAdmin(userId) && text && !text.startsWith('/')) {
    const name = text.trim();
    if (!name || name.length > 60) { await say(chatId, '⚠️ El nombre debe contener entre 1 y 60 caracteres.'); return; }
    const listKey = 'list_' + now().toString(36) + '_' + userId.toString(36);
    await db.insert(recipientLists).values({ listKey, name, createdBy: userId, createdAt: now() }).run();
    await say(chatId, '✅ Lista creada: ' + name + '. Ahora abre «Listas de destinos» y selecciona los canales con los botones.');
    return;
  }
  const listRenamePrompt = String(message.reply_to_message?.text ?? '');
  const listRenameMatch = listRenamePrompt.match(/\[CBLISTRENAME:([a-zA-Z0-9_-]+)\]/);
  if (listRenameMatch && isPrivate && await isAdmin(userId) && text && !text.startsWith('/')) {
    const key = listRenameMatch[1];
    const list = await db.select().from(recipientLists).where(eq(recipientLists.listKey, key)).get();
    if (!list || (Number(list.createdBy) !== userId && userId !== OWNER_ID)) { await say(chatId, '⛔ No tienes permiso para renombrar esta lista.'); return; }
    const name = text.trim();
    if (!name || name.length > 60) { await say(chatId, '⚠️ El nombre debe contener entre 1 y 60 caracteres.'); return; }
    await db.update(recipientLists).set({ name }).where(eq(recipientLists.listKey, key)).run();
    await say(chatId, '✅ Lista renombrada a «' + name + '».');
    return;
  }
  const schedulePrompt = String(message.reply_to_message?.text ?? '');
  const scheduleMatch = schedulePrompt.match(/\[CBSCHEDULE:(\d+)\]/);
  if (scheduleMatch && isPrivate && Number(scheduleMatch[1]) === userId && await isAdmin(userId) && text && !text.startsWith('/')) {
    const draftRow = await db.select().from(botTexts).where(eq(botTexts.textKey, 'ui_schedule_' + userId)).get();
    let draft = {};
    try { draft = JSON.parse(draftRow?.body || '{}'); } catch {}
    const separator = text.indexOf('|');
    const sourceMessageId = parseId(separator >= 0 ? text.slice(0, separator).trim() : '');
    const dateText = separator >= 0 ? text.slice(separator + 1).trim() : '';
    const dateMatch = dateText.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})$/);
    if (!Number.isSafeInteger(Number(draft.sourceChatId)) || !Array.isArray(draft.destinationIds) || !draft.destinationIds.length ||
        !Number.isSafeInteger(sourceMessageId) || !dateMatch) {
      await say(chatId, '⚠️ Formato incorrecto. Envía ID_MENSAJE | AAAA-MM-DD HH:mm. Ejemplo: 1234 | 2026-12-01 18:30.');
      return;
    }
    const dueAt = Date.parse(dateMatch[1] + 'T' + dateMatch[2] + ':00-06:00');
    if (!Number.isFinite(dueAt) || dueAt <= now() + 10000) {
      await say(chatId, '⚠️ La fecha debe ser válida y futura (hora de Ciudad de México). Vuelve a responder con otra fecha.');
      return;
    }
    if (!(await canManageChannel(userId, Number(draft.sourceChatId)))) { await say(chatId, '⛔ Ya no tienes permiso sobre el canal origen.'); return; }
    const destinations = [...new Set(draft.destinationIds.map(Number))];
    for (const id of destinations) if (!(await canManageChannel(userId, id))) { await say(chatId, '⛔ Uno de los destinos ya no está disponible.'); return; }
    const scheduleKey = 'sch_' + now().toString(36) + '_' + userId.toString(36);
    await db.insert(scheduledPublications).values({
      scheduleKey, sourceChatId: Number(draft.sourceChatId), sourceMessageId,
      destinationChatId: destinations[0], routeKey: '', dueAt, status: 'pending',
      payloadJson: JSON.stringify({ mode: draft.mode === 'forward' ? 'forward' : 'copy' }),
      createdBy: userId, createdAt: now(), processedAt: null,
    }).run();
    for (const id of destinations) {
      await db.insert(scheduledPublicationTargets).values({
        targetKey: scheduleKey + ':' + id, scheduleKey, destinationChatId: id, createdAt: now(),
      }).onConflictDoNothing().run();
    }
    const interval = Number(draft.intervalMinutes) || 0;
    if (interval > 0) {
      await db.insert(repeatJobs).values({
        repeatKey: 'rep_' + scheduleKey, scheduleKey, intervalMinutes: interval,
        nextRunAt: dueAt + interval * 60000,
        remainingRuns: Number(draft.remainingRuns) === 0 ? -1 : Number(draft.remainingRuns),
        active: 1, createdAt: now(),
      }).run();
    }
    await db.delete(botTexts).where(eq(botTexts.textKey, 'ui_schedule_' + userId)).run();
    await say(chatId, '✅ PROGRAMACIÓN CREADA\n\nOrigen: ' + draft.sourceChatId + ' · mensaje ' + sourceMessageId +
      '\nDestinos: ' + destinations.length + '\nModo: ' + String(draft.mode || 'copy').toUpperCase() +
      '\nFecha: ' + new Date(dueAt).toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }) +
      (interval ? '\nRepetición: cada ' + interval + ' min · ' + (Number(draft.remainingRuns) ? draft.remainingRuns + ' veces' : 'indefinida') : '') +
      '\nClave: ' + scheduleKey, { reply_markup: { inline_keyboard: [[{ text: '🗓️ Abrir programaciones', callback_data: 'admin:scheduled' }]] } });
    await sendTopicNotification('distribution', '🗓️ PROGRAMACIÓN CREADA\nClave: ' + scheduleKey + '\nOrigen: ' + draft.sourceChatId + '\nDestinos: ' + destinations.join(', '));
    return;
  }

  const starsPrompt = String(message.reply_to_message?.text ?? '');
  const starsMatch = starsPrompt.match(/\[CBSTAR:(-?\d+)\]/);
  if (starsMatch && isPrivate && await isAdmin(userId) && text && !text.startsWith('/')) {
    const channelId = Number(starsMatch[1]);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) {
      await say(chatId, '⛔ No tienes permiso para publicar en ese canal.');
      return;
    }
    const channel = await db.select().from(channels).where(eq(channels.chatId, channelId)).get();
    if (!channel || !Number(channel.active)) { await say(chatId, '⚠️ El canal no está activo.'); return; }
    const separator = text.indexOf('|');
    const price = Number(separator >= 0 ? text.slice(0, separator).trim() : '');
    const body = separator >= 0 ? text.slice(separator + 1).trim() : '';
    if (!Number.isInteger(price) || price < 1 || price > 100000 || !body) {
      await say(chatId, '⚠️ Formato incorrecto. Envía PRECIO | texto exclusivo. Precio: 1–100000 Stars.');
      return;
    }
    try {
      const publicationKey = 'p_' + now().toString(36) + '_' + Math.abs(channelId).toString(36);
      const botInfo = await api.getMe();
      const botUsername = String(botInfo?.username ?? '').replace(/^@/, '');
      if (!botUsername) { await say(chatId, '⚠️ No pude obtener el username del bot.'); return; }
      const teaser = await api.sendMessage({
        chat_id: channelId,
        text: '💎 PUBLICACIÓN EXCLUSIVA\n\nPrecio: ⭐ ' + price + '\nPulsa el botón para desbloquear el contenido con Telegram Stars.',
        reply_markup: { inline_keyboard: [[{ text: '⭐ Desbloquear · ' + price, url: 'https://t.me/' + botUsername + '?start=buy_' + publicationKey }]] },
      });
      await db.insert(publications).values({
        publicationKey, channelId, sourceMessageId: Number(teaser.message_id),
        status: 'paid', starsPrice: price, payloadJson: JSON.stringify({ type: 'text', text: body }),
        createdBy: userId, createdAt: now(), updatedAt: now(),
      }).run();
      await say(chatId, '✅ Publicación de pago creada en ' + String(channel.title || channelId) + '. Precio: ⭐ ' + price + '. Prueba la compra desde una cuenta distinta antes de anunciarla.');
    } catch (error) {
      console.log('No se pudo crear la publicación de pago desde el panel', String(error));
      await say(chatId, '⚠️ No se pudo crear la publicación. Comprueba permisos, base de datos y configuración de Telegram Stars.');
    }
    return;
  }

  // Los formularios del panel se completan respondiendo al mensaje solicitado; no requieren comandos.
  const filterPrompt = String(message.reply_to_message?.text ?? '');
  const filterInputMatch = filterPrompt.match(/\[CBFILTERINPUT:(global|channel:-?\d+|route:-?\d+:-?\d+):([a-zA-Z]+)\]/i);
  if (filterInputMatch && isPrivate && await isAdmin(userId) && text && !text.startsWith('/')) {
    const [, scopeKey, field] = filterInputMatch;
    const channelMatch = /^channel:(-?\d+)$/.exec(scopeKey);
    const routeMatch = /^route:(-?\d+):(-?\d+)$/.exec(scopeKey);
    const channelId = channelMatch ? Number(channelMatch[1]) : routeMatch ? Number(routeMatch[1]) : null;
    const routeDestinationId = routeMatch ? Number(routeMatch[2]) : null;
    const channelAllowed = channelId == null || (Number.isSafeInteger(channelId) && await canManageChannel(userId, channelId));
    const routeAllowed = routeDestinationId == null || (Number.isSafeInteger(routeDestinationId) && await canManageChannel(userId, routeDestinationId));
    if (!channelAllowed || !routeAllowed) {
      await say(chatId, '⛔ No tienes permiso para modificar los filtros de ese canal.');
      return;
    }
    const allowedFields = ['whitelist','blockedWords','regex','limits','time','days','links','media','specific','signatures','quota'];
    if (!allowedFields.includes(field)) { await say(chatId, '⚠️ Tipo de filtro no válido.'); return; }
    try {
      const existing = await db.select().from(filterConfigs).where(eq(filterConfigs.scopeKey, scopeKey)).get();
      let stored = {};
      try { stored = existing ? JSON.parse(existing.configJson || '{}') : {}; } catch {}
      const config = mergeFilterConfigs(defaultFilterConfig(), stored);
      const rule = { ...(stored[field] || {}), ...config[field] };
      const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      const clear = text.trim().toUpperCase() === 'CLEAR';

      if (field === 'whitelist' || field === 'blockedWords') {
        if (clear) {
          rule.words = [];
          rule.enabled = false;
        } else {
          let words = [...lines];
          if (field === 'whitelist' && /^(ANY|ALL)$/i.test(words[0] || '')) {
            rule.mode = words[0].toLowerCase();
            words.shift();
          }
          words = words.filter(line => {
            const match = /^MATCH:(EXACT|PARTIAL)$/i.exec(line);
            const casing = /^CASE:(SENSITIVE|INSENSITIVE)$/i.exec(line);
            const search = /^SEARCH:(TEXT|CAPTION|BOTH)$/i.exec(line);
            if (match) { rule.match = match[1].toLowerCase(); return false; }
            if (casing) { rule.caseSensitive = casing[1].toLowerCase() === 'sensitive'; return false; }
            if (search) {
              rule.searchText = search[1] !== 'CAPTION';
              rule.searchCaption = search[1] !== 'TEXT';
              return false;
            }
            return true;
          });
          if (!words.length) { await say(chatId, '⚠️ Añade al menos una palabra o frase, una por línea.'); return; }
          rule.words = words.slice(0, 200);
          rule.enabled = true;
        }
      } else if (field === 'regex') {
        let pattern = text.trim(); let flags = 'i';
        const slash = /^\/([\s\S]*)\/([dgimsuvy]*)$/.exec(pattern);
        if (slash) { pattern = slash[1]; flags = slash[2] || 'i'; }
        if (clear) { rule.pattern = ''; rule.enabled = false; }
        else {
          if (pattern.length > 300) { await say(chatId, '⚠️ La expresión Regex no puede superar 300 caracteres.'); return; }
          try { new RegExp(pattern, flags); } catch { await say(chatId, '⚠️ La expresión regular no es válida.'); return; }
          rule.pattern = pattern; rule.flags = flags; rule.enabled = true;
        }
      } else if (field === 'limits' || field === 'quota') {
        const values = text.split('|').map(value => Number(value.trim()));
        if ((field === 'limits' && values.length !== 2) || (field === 'quota' && (values.length < 2 || values.length > 3)) || values.some(value => !Number.isInteger(value) || value < 0)) {
          await say(chatId, field === 'limits' ? 'Formato: MAX_CARACTERES | MAX_LINEAS (0 desactiva cada límite).' : 'Formato: MAX_MENSAJES | MINUTOS (ejemplo: 5 | 25).');
          return;
        }
        if (field === 'limits') {
          rule.maxCharacters = values[0]; rule.maxLines = values[1];
          rule.enabled = values.some(value => value > 0);
        } else {
          rule.maxMessages = values[0]; rule.windowMinutes = Math.max(1, values[1] || 25);
          if (values.length === 3) rule.dailyMaxMessages = values[2];
          rule.enabled = values[0] > 0 || Number(rule.dailyMaxMessages) > 0;
        }
      } else if (field === 'time') {
        if (clear) { rule.ranges = []; rule.enabled = false; }
        else {
          const rangeLines = lines.filter(line => !/^TZ:/i.test(line));
          const timezoneLine = lines.find(line => /^TZ:/i.test(line));
          const timezone = timezoneLine ? timezoneLine.slice(3).trim() : rule.timezone || 'America/Mexico_City';
          try { new Intl.DateTimeFormat('es-MX', { timeZone: timezone }); } catch { await say(chatId, '⚠️ Zona horaria no válida. Usa un identificador IANA, por ejemplo America/Mexico_City.'); return; }
          const ranges = rangeLines.map(line => {
            const match = /^(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/.exec(line);
            if (!match) return null;
            const validTime = value => {
              const [hour, minute] = value.split(':').map(Number);
              return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
            };
            if (!validTime(match[1]) || !validTime(match[2])) return null;
            return { start: match[1], end: match[2] };
          });
          if (!ranges.length || ranges.some(range => !range)) { await say(chatId, '⚠️ Usa HH:MM-HH:MM, una franja por línea. También puedes añadir TZ:America/Mexico_City.'); return; }
          rule.ranges = ranges.slice(0, 20); rule.timezone = timezone; rule.enabled = true;
        }
      } else if (field === 'days') {
        const names = { lunes:1, martes:2, miercoles:3, miércoles:3, jueves:4, viernes:5, sabado:6, sábado:6, domingo:7 };
        const days = clear ? [] : text.split(/[,\s]+/).filter(Boolean).map(value => names[value.toLocaleLowerCase('es-MX')] || Number(value));
        if (days.some(day => !Number.isInteger(day) || day < 1 || day > 7)) { await say(chatId, '⚠️ Usa números del 1 al 7 o nombres de días.'); return; }
        rule.excluded = [...new Set(days)]; rule.enabled = rule.excluded.length > 0;
      } else if (field === 'links') {
        const value = text.trim().toUpperCase();
        if (!['TEXT','BUTTONS','BOTH','CLEAR'].includes(value)) { await say(chatId, 'Usa TEXT, BUTTONS, BOTH o CLEAR.'); return; }
        rule.text = value === 'TEXT' || value === 'BOTH';
        rule.buttons = value === 'BUTTONS' || value === 'BOTH';
        rule.enabled = value !== 'CLEAR';
      } else if (field === 'media') {
        const valid = new Set(['text','photo','video','gif','audio','voice','document','video_note','sticker','album']);
        const types = clear ? [] : text.toLowerCase().split(/[,\s]+/).filter(Boolean);
        if (types.some(type => !valid.has(type))) { await say(chatId, 'Tipos válidos: ' + [...valid].join(', ')); return; }
        rule.blockedTypes = [...new Set(types)]; rule.enabled = types.length > 0;
      } else if (field === 'specific') {
        const value = text.trim();
        if (/^FORWARDED$/i.test(value)) { rule.blockForwarded = true; rule.enabled = true; }
        else if (/^BOTS$/i.test(value)) { rule.blockBots = true; rule.enabled = true; }
        else if (/^REPEAT:\d+$/i.test(value)) { rule.blockRepeated = true; rule.repeatMinutes = Math.max(1, Math.min(10080, Number(value.split(':')[1]))); rule.enabled = true; }
        else if (/^PATTERN:/i.test(value)) {
          const pattern = value.replace(/^PATTERN:/i, '').trim();
          if (!pattern) { await say(chatId, 'Añade el texto del patrón después de PATTERN:.'); return; }
          rule.blockedPatterns = [...new Set([...(rule.blockedPatterns || []), pattern])].slice(0, 100); rule.enabled = true;
        } else if (clear) {
          rule.blockForwarded = false; rule.blockBots = false; rule.blockRepeated = false; rule.blockedPatterns = []; rule.enabled = false;
        } else { await say(chatId, 'Usa FORWARDED, REPEAT:MINUTOS, PATTERN: texto o CLEAR.'); return; }
      } else if (field === 'signatures') {
        if (/^REQUIRE$/i.test(text.trim())) { rule.requireSignature = true; rule.enabled = true; }
        else if (clear) { rule.allowed = []; rule.requireSignature = false; rule.enabled = false; }
        else {
          const allowed = lines.filter(line => {
            const match = /^MATCH:(EXACT|PARTIAL)$/i.exec(line);
            const casing = /^CASE:(SENSITIVE|INSENSITIVE)$/i.exec(line);
            if (match) { rule.match = match[1].toLowerCase(); return false; }
            if (casing) { rule.caseSensitive = casing[1].toLowerCase() === 'sensitive'; return false; }
            return true;
          });
          if (!allowed.length) { await say(chatId, '⚠️ Añade al menos una firma autorizada.'); return; }
          rule.allowed = allowed.slice(0, 100); rule.enabled = true;
        }
      }
      stored[field] = rule;
      const values = {
        scopeKey, scopeType: routeMatch ? 'route' : channelId == null ? 'global' : 'channel', channelId,
        routeKey: routeMatch ? routeMatch[1] + ':' + routeMatch[2] : null,
        configJson: JSON.stringify(stored), updatedBy: userId, updatedAt: now(),
      };
      await db.insert(filterConfigs).values(values).onConflictDoUpdate({
        target: filterConfigs.scopeKey,
        set: { configJson: values.configJson, updatedBy: userId, updatedAt: values.updatedAt },
      }).run();
      await say(chatId, '✅ Filtro ' + field + ' guardado en ' + (channelId == null ? 'la configuración global' : 'el canal ' + channelId) + '.');
    } catch (error) {
      console.log('No se pudo guardar la configuración del filtro', scopeKey, field, String(error));
      await say(chatId, '⚠️ No se pudo guardar el filtro. Revisa el formato y vuelve a intentarlo.');
    }
    return;
  }

  const inputPrompt = String(message.reply_to_message?.text ?? '');
  const inputMatch = inputPrompt.match(/\[CBINPUT:(template|hashtags|welcome|buttons|buttonedit|description|missingdata|report|signature):(-?\d+)(?::([a-z_]+)(?::([A-Z_0-9]+))?)?\]/i);
  if (inputMatch && isPrivate && await isAdmin(userId) && text && !text.startsWith('/')) {
    const [, inputType, rawChannelId, rawKind, rawFormat] = inputMatch;
    const channelId = Number(rawChannelId);
    if (!Number.isSafeInteger(channelId) || !(await canManageChannel(userId, channelId))) {
      await say(chatId, '⛔ No tienes permiso para editar ese canal.');
      return;
    }
    try {
      await ensureSettings(channelId);
      if (inputType === 'template') {
        const kind = String(rawKind || '').toLowerCase();
        const format = String(rawFormat || 'HTML').toUpperCase();
        if (!['default','text','photo','video','gif','audio','document','video_note','album','link','forward'].includes(kind) ||
            !['AUTO','HTML','MARKDOWN','MARKDOWNV2','OFF','RICH_MESSAGE'].includes(format)) {
          await say(chatId, '⚠️ El tipo o formato de plantilla no es válido.');
          return;
        }
        if (format === 'RICH_MESSAGE') {
          try { validateRichTemplate(text); }
          catch (error) { await say(chatId, '⚠️ RICH_MESSAGE inválido: ' + String(error?.message || error)); return; }
        }
        await db.insert(templates).values({
          templateKey: channelId + ':' + kind, channelId, kind, body: text,
          format, buttonsJson: '[]', updatedBy: userId, updatedAt: now(),
        }).onConflictDoUpdate({
          target: templates.templateKey,
          set: { body: text, format, updatedBy: userId, updatedAt: now() },
        }).run();
        await say(chatId, kind === 'default'
          ? '✅ Plantilla predeterminada global guardada para el canal ' + channelId + '. Se aplicará automáticamente a todas sus publicaciones sin plantilla específica (' + format + ').'
          : '✅ Plantilla específica guardada para el canal ' + channelId + ' (' + kind + ', ' + format + '). Cuando no exista, se utilizará la plantilla predeterminada global.');
      } else if (inputType === 'hashtags') {
        if (text.length > 1000) { await say(chatId, '⚠️ El texto supera 1000 caracteres.'); return; }
        await db.update(channelSettings).set({ hashtags: text, updatedAt: now() }).where(eq(channelSettings.channelId, channelId)).run();
        await say(chatId, '✅ Hashtags guardados para el canal ' + channelId + '.');
      } else if (inputType === 'welcome') {
        if (text.length > 3500) { await say(chatId, '⚠️ El texto supera 3500 caracteres.'); return; }
        await db.update(channelSettings).set({ welcomeText: text, updatedAt: now() }).where(eq(channelSettings.channelId, channelId)).run();
        await say(chatId, '✅ Bienvenida guardada para el canal ' + channelId + '.');
      } else if (inputType === 'buttonedit') {
        const kind = String(rawKind || '').toLowerCase();
        const index = Number(rawFormat);
        if (!['default','text','photo','video','gif','audio','document','video_note','album','link','forward'].includes(kind) || !Number.isSafeInteger(index) || index < 1) {
          await say(chatId, '⚠️ El botón o tipo de plantilla no es válido.'); return;
        }
        const parsed = parseButtonSyntax(text);
        if (parsed.length !== 1 || parsed[0].length !== 1) {
          await say(chatId, '⚠️ Envía solo un botón: Texto - URL.'); return;
        }
        const templateKey = channelId + ':' + kind;
        const existing = await db.select().from(templates).where(eq(templates.templateKey, templateKey)).get();
        let rows = [];
        try { rows = JSON.parse(existing?.buttonsJson || '[]'); } catch {}
        if (!Array.isArray(rows)) rows = [];
        const flat = rows.flatMap((row, rowIndex) => Array.isArray(row) ? row.map((button, columnIndex) => ({ button, rowIndex, columnIndex })) : []);
        const target = flat[index - 1];
        if (!existing || !target) { await say(chatId, '⚠️ Ese botón ya no existe.'); return; }
        rows[target.rowIndex][target.columnIndex] = parsed[0][0];
        await db.update(templates).set({ buttonsJson: JSON.stringify(rows), updatedBy: userId, updatedAt: now() }).where(eq(templates.templateKey, templateKey)).run();
        await say(chatId, '✅ Botón ' + index + ' actualizado en la plantilla ' + kind + '.');
      } else if (inputType === 'buttons') {
        const kind = String(rawKind || '').toLowerCase();
        if (!['default','text','photo','video','gif','audio','document','video_note','album','link','forward'].includes(kind)) {
          await say(chatId, '⚠️ El tipo de plantilla no es válido.'); return;
        }
        const keyboard = parseButtonSyntax(text);
        const templateKey = channelId + ':' + kind;
        const existing = await db.select().from(templates).where(eq(templates.templateKey, templateKey)).get();
        await db.insert(templates).values({
          templateKey, channelId, kind, body: existing?.body || '', format: existing?.format || 'OFF',
          buttonsJson: JSON.stringify(keyboard), updatedBy: userId, updatedAt: now(),
        }).onConflictDoUpdate({
          target: templates.templateKey,
          set: { buttonsJson: JSON.stringify(keyboard), updatedBy: userId, updatedAt: now() },
        }).run();
        await say(chatId, '✅ Botones guardados para el canal ' + channelId + ', plantilla ' + kind + '.');
      } else if (inputType === 'description' || inputType === 'missingdata') {
        if (text.length > 1000) { await say(chatId, '⚠️ El texto supera 1000 caracteres.'); return; }
        const column = inputType === 'description' ? 'descriptionTemplate' : 'missingDataText';
        await db.update(channelSettings).set({ [column]: text, updatedAt: now() }).where(eq(channelSettings.channelId, channelId)).run();
        await say(chatId, '✅ ' + (inputType === 'description' ? 'Plantilla de descripción' : 'Texto de respaldo') + ' guardado para el canal ' + channelId + '.');
      } else if (inputType === 'signature') {
        if (text.length > 1000) { await say(chatId, '⚠️ La firma supera 1000 caracteres.'); return; }
        await db.update(channelSettings).set({ signatureText: text, updatedAt: now() }).where(eq(channelSettings.channelId, channelId)).run();
        await say(chatId, '✅ Firma personalizada guardada para el canal ' + channelId + '.');
      }
    } catch (error) {
      console.log('No se pudo guardar la configuración desde el panel de botones', String(error));
      await say(chatId, '⚠️ No se pudo guardar. Revisa el esquema de datos y vuelve a intentarlo desde el panel.');
    }
    return;
  }

  if (text === '/start' || text.startsWith('/start ')) {
    const startPayload = text.split(/\s+/)[1] || '';
    if (startPayload.startsWith('buy_')) {
      if (!isPrivate) {
        await say(chatId, 'Abre el enlace en el chat privado del bot para comprar esta publicación.');
        return;
      }
      const publicationKey = startPayload.slice(4);
      const publication = await db.select().from(publications).where(eq(publications.publicationKey, publicationKey)).get();
      if (!publication || publication.status !== 'paid' || Number(publication.starsPrice) < 1) {
        await say(chatId, '⛔ Esta publicación de pago no está disponible.');
        return;
      }
      const priorPurchase = await db.select().from(purchases)
        .where(eq(purchases.purchaseKey, publicationKey + ':' + userId)).get();
      if (priorPurchase?.status === 'paid') {
        let content = {};
        try { content = JSON.parse(publication.payloadJson || '{}'); } catch { content = {}; }
        if (content.type === 'copy' && Number.isSafeInteger(Number(content.sourceChatId)) && Number.isSafeInteger(Number(content.sourceMessageId))) {
          await api.copyMessage({ chat_id: userId, from_chat_id: Number(content.sourceChatId), message_id: Number(content.sourceMessageId) });
        } else if (content.type === 'text' && typeof content.text === 'string') {
          await say(chatId, '💎 CONTENIDO DESBLOQUEADO\n\n' + content.text);
        } else {
          await say(chatId, '✅ Esta publicación ya fue comprada. Contacta al administrador si no recibiste el contenido.');
        }
        return;
      }
      await api.sendInvoice({
        chat_id: chatId,
        title: 'Acceso a publicación',
        description: 'Desbloquea el contenido exclusivo de CANALES-BOT.',
        payload: publicationKey,
        provider_token: '',
        currency: 'XTR',
        prices: [{ label: 'Acceso', amount: Number(publication.starsPrice) }],
        start_parameter: startPayload,
      });
      return;
    }
    await say(chatId, '👋 ¡Bienvenido a CANALES-BOT!\n\nAdministra el bot desde los botones de este menú. Selecciona una sección y sigue las opciones en pantalla; no necesitas memorizar comandos.', {
      reply_markup: { inline_keyboard: [[{ text: '⚙️ PANEL DE ADMINISTRACIÓN', callback_data: 'admin:open' }], [{ text: '📚 Ayuda', callback_data: 'admin:help' }]] },
    });
    return;
  }
  if (text === '/admin') {
    if (!isPrivate || !(await isAdmin(userId))) {
      await say(chatId, '⛔ El panel solo está disponible para administradores autorizados en chat privado.');
      return;
    }
    await say(chatId, (await navText('panel_title')) + '\nCANALES-BOT\n\n' + (await navText('panel_description')), {
      reply_markup: { inline_keyboard: await buildMainMenu() },
    });
    return;
  }

  // Los grupos y supergrupos reciben actualizaciones de tipo message, no channel_post.
  // Procesamos sus publicaciones normales aquí para que puedan ser origen de rutas,
  // sin tocar el flujo existente de comandos ni la distribución de canales.
  if (!isPrivate && ['group', 'supergroup'].includes(String(message.chat.type)) && !text.startsWith('/') && message.message_id) {
    try {
      const source = await db.select().from(channels).where(eq(channels.chatId, chatId)).get();
      if (source && Number(source.active)) {
        const routes = await db.select().from(channelRoutes).where(eq(channelRoutes.sourceChatId, chatId)).all();
        if (routes?.length) {
          const registeredChats = await db.select().from(channels).all();
          const chatById = new Map(registeredChats.map(row => [Number(row.chatId), row]));
          let lastGroupRouteSendAt = 0;
          for (const route of routes) {
            const destination = chatById.get(Number(route.destinationChatId));
            if (Number(route.destinationChatId) === chatId || !destination || !Number(destination.active)) continue;
            if (route.mode === 'manual') continue;
            let filterCheck = null;
            try {
              filterCheck = await evaluateGroupRouteFilters(message, route, chatId);
              if (!filterCheck.accepted) continue;
              const mode = ['copy', 'forward'].includes(route.mode) ? route.mode : 'auto';
              const isForwarded = Boolean(message.forward_origin || message.forward_from || message.forward_from_chat || message.forward_sender_name);
              const shouldForward = mode === 'forward' || (mode === 'auto' && isForwarded);
              const delivery = await sendWithFloodProtection(
                () => shouldForward
                  ? api.forwardMessage({ chat_id: Number(route.destinationChatId), from_chat_id: chatId, message_id: message.message_id })
                  : api.copyMessage({ chat_id: Number(route.destinationChatId), from_chat_id: chatId, message_id: message.message_id }),
                { lastSentAt: lastGroupRouteSendAt, minIntervalMs: 1000, maxRetries: 2 },
              );
              lastGroupRouteSendAt = delivery.lastSentAt;
              await sendTopicNotification('distribution', [
                '🔀 MENSAJE DISTRIBUIDO',
                'Origen: ' + String(message.chat.title || chatId) + ' (' + chatId + ')',
                'Destino: ' + String(destination.title || route.destinationChatId) + ' (' + route.destinationChatId + ')',
                'Mensaje de origen: ' + message.message_id,
                'Modo: ' + (shouldForward ? 'Reenviado' : 'Copiado'),
              ].join('\n'));
              await recordGroupRouteDelivery(filterCheck);
            } catch (error) {
              await releaseGroupRouteDelivery(filterCheck);
              console.log('No se pudo distribuir el mensaje de grupo a la ruta', route.routeKey, String(error));
              await sendTopicNotification('errors', '⚠️ ERROR DE DISTRIBUCIÓN\nRuta: ' + route.routeKey + '\n' + String(error));
            }
          }
        }
      }
    } catch (error) {
      console.log('No se pudieron procesar las rutas del grupo', chatId, String(error));
      await sendTopicNotification('errors', '⚠️ ERROR AL PROCESAR RUTAS DE GRUPO\nChat: ' + chatId + '\n' + String(error));
    }
  }

  if (!text.startsWith('/')) return;

  const [earlyCommandRaw] = text.split(/\s+/);
  const earlyCommand = earlyCommandRaw.split('@')[0].toLowerCase();
  if (earlyCommand === '/help') {
    const chunks = [];
    let chunk = '';
    for (const line of HELP.split('\n')) {
      if (chunk && chunk.length + 1 + line.length > 3500) { chunks.push(chunk); chunk = line; }
      else chunk = chunk ? chunk + '\n' + line : line;
    }
    if (chunk) chunks.push(chunk);
    for (let i = 0; i < chunks.length; i++) {
      await say(chatId, chunks[i], i === chunks.length - 1
        ? { reply_markup: { inline_keyboard: [[{ text: '⚙️ Abrir panel', callback_data: 'admin:open' }]] } }
        : {});
    }
    return;
  }
  if (earlyCommand === '/setnotifications') {
    if (userId !== OWNER_ID) {
      await say(chatId, '⛔ Solo el propietario puede configurar el grupo central de notificaciones.');
      return;
    }
    if (!['group', 'supergroup'].includes(String(message.chat.type))) {
      await say(chatId, '⚠️ Ejecuta /setnotifications dentro del supergrupo que quieres utilizar.');
      return;
    }
    try {
      const targetChat = await api.getChat({ chat_id: chatId });
      if (!targetChat?.is_forum) {
        await say(chatId, '⚠️ Este grupo no tiene los temas activados. Activa Temas en los ajustes del grupo y vuelve a ejecutar /setnotifications.');
        return;
      }
      const botInfo = await api.getMe();
      const botMember = await api.getChatMember({ chat_id: chatId, user_id: botInfo.id });
      if (botMember?.status !== 'administrator' || !botMember?.can_manage_topics) {
        await say(chatId, '⚠️ Necesito ser administrador del grupo y tener activado el permiso «Administrar temas».');
        return;
      }
      const currentGroup = await db.select().from(notificationTopics)
        .where(eq(notificationTopics.topicKey, '__group__')).get();
      const savedTopics = await db.select().from(notificationTopics).all();
      const sameGroup = Number(currentGroup?.chatId) === chatId;
      const topicDefinitions = [
        ['publications', '📢 PUBLICACIONES'], ['distribution', '🔀 DISTRIBUCIÓN'],
        ['requests', '📥 SOLICITUDES'], ['reactions', '❤️ REACCIONES'],
        ['errors', '⚠️ ERRORES'], ['admins', '👥 ADMINISTRADORES'],
        ['stats', '📊 ESTADÍSTICAS'], ['system', '🤖 SISTEMA'],
        ['blacklist', '🚫 BLACKLIST'], ['new_chat', '🆕 NUEVO CANAL O GRUPO INGRESADO'],
        ['users', '👤 REGISTRO DE USUARIOS'], ['id_matches', '🆔 COINCIDENCIAS DE IDS'],
      ];
      const existingKeys = new Set(sameGroup
        ? savedTopics.filter(row => row.topicKey !== '__group__' && Number(row.chatId) === chatId).map(row => row.topicKey)
        : []);
      const createdTopics = [];
      for (const [topicKey, topicName] of topicDefinitions) {
        if (existingKeys.has(topicKey)) continue;
        const topic = await api.createForumTopic({ chat_id: chatId, name: topicName });
        const threadId = Number(topic?.message_thread_id);
        if (!Number.isSafeInteger(threadId) || threadId <= 0) throw new Error('Telegram no devolvió el identificador del tema: ' + topicName);
        createdTopics.push({ topicKey, chatId, messageThreadId: threadId, chatTitle: String(targetChat.title || ''), updatedAt: now() });
      }
      if (!sameGroup) await db.delete(notificationTopics).run();
      const groupRow = { topicKey: '__group__', chatId, messageThreadId: 0, chatTitle: String(targetChat.title || ''), updatedAt: now() };
      await db.insert(notificationTopics).values(groupRow).onConflictDoUpdate({
        target: notificationTopics.topicKey,
        set: { chatId, messageThreadId: 0, chatTitle: groupRow.chatTitle, updatedAt: groupRow.updatedAt },
      }).run();
      for (const topic of createdTopics) {
        await db.insert(notificationTopics).values(topic).onConflictDoUpdate({
          target: notificationTopics.topicKey,
          set: { chatId: topic.chatId, messageThreadId: topic.messageThreadId, chatTitle: topic.chatTitle, updatedAt: topic.updatedAt },
        }).run();
      }
      await say(chatId, '✅ GRUPO DE NOTIFICACIONES CONFIGURADO\n\nGrupo: ' + String(targetChat.title || chatId)
        + '\nTemas nuevos: ' + createdTopics.length + '\nTemas disponibles: ' + topicDefinitions.length
        + '\n\nLos temas existentes se conservaron; no se duplicaron.');
      await sendTopicNotification('system', '⚙️ GRUPO CENTRAL DE NOTIFICACIONES CONFIGURADO\nGrupo: ' + String(targetChat.title || chatId) + '\nTemas: ' + topicDefinitions.length + '\nTemas nuevos: ' + createdTopics.length);
    } catch (error) {
      console.log('No se pudo configurar el grupo central de notificaciones', String(error));
      await say(chatId, '⚠️ No se pudo completar la configuración. Comprueba que el bot tenga permiso para administrar temas y vuelve a intentarlo. Si algunos temas alcanzaron a crearse, podrían quedar duplicados al repetir el comando.');
    }
    return;
  }

  if (!(await isAdmin(userId))) {
    if (isPrivate) await say(chatId, '⛔ No tienes autorización para usar comandos administrativos.');
    return;
  }
  if (!isPrivate) {
    await say(chatId, '🔒 Ejecuta los comandos administrativos en el chat privado del bot.');
    return;
  }

  const [commandRaw, ...args] = text.split(/\s+/);
  const command = commandRaw.split('@')[0].toLowerCase();
  const argText = text.slice(commandRaw.length).trim();
  try {
    if (command === '/info') {
      const rawTarget = String(args[0] || '').trim();
      if (!rawTarget) return void await say(chatId, 'Uso: /info ID o /info @usuario');
      let targetId = parseId(rawTarget);
      let known = null;
      if (!Number.isSafeInteger(targetId) || targetId <= 0) {
        const username = rawTarget.replace(/^@/, '').toLowerCase();
        if (!/^[a-z0-9_]{5,32}$/i.test(username)) return void await say(chatId, '⚠️ Identificador no válido. Usa un ID numérico o @username.');
        known = await db.select().from(knownUsers).where(eq(knownUsers.username, username)).get();
        if (!known) return void await say(chatId, '⚠️ No encuentro ese @usuario en los registros del bot. Telegram no permite buscar perfiles arbitrarios por username. Prueba con su ID o espera a que interactúe con el bot.');
        targetId = Number(known.userId);
      } else {
        known = await db.select().from(knownUsers).where(eq(knownUsers.userId, targetId)).get();
      }
      let profile = null;
      try { profile = await api.getChat({ chat_id: targetId }); } catch (error) {
        if (!known) return void await say(chatId, '⚠️ Telegram no permite consultar ese perfil. El usuario debe haber interactuado con el bot o estar registrado previamente.');
        console.log('No se pudo obtener el perfil de usuario', targetId, String(error));
      }
      await say(chatId, '⏳ Consultando información del usuario en tus canales…');
      const ban = await db.select().from(globalBans).where(eq(globalBans.userId, targetId)).get();
      const [requests, channelRows] = await Promise.all([db.select().from(joinRequests).all(), db.select().from(channels).all()]);
      const membershipChecks = await mapBatches(channelRows, 6, async channel => {
        try {
          const member = await api.getChatMember({ chat_id: Number(channel.chatId), user_id: targetId });
          return ['creator','administrator','member','restricted'].includes(String(member?.status))
            ? '• ' + escapeHtml(channel.title || channel.chatId) + ' (' + channel.chatId + ') — miembro' : null;
        } catch { return null; }
      });
      const memberships = membershipChecks.filter(Boolean);
      const pending = requests.filter(row => Number(row.userId) === targetId && row.status === 'pending');
      const name = [profile?.first_name, profile?.last_name].filter(Boolean).join(' ') || known?.displayName || 'No disponible';
      const username = profile?.username || known?.username || '';
      const bio = profile?.bio || 'No disponible';
      const requestLines = pending.map(row => {
        const chat = channelRows.find(item => Number(item.chatId) === Number(row.chatId));
        return '• ' + escapeHtml(chat?.title || row.chatId) + ' (' + row.chatId + ') — solicitud pendiente';
      });
      const renderedInfo = applyInfoTextTemplate(await getInfoTextTemplate('info'), {
        nombre: escapeHtml(name),
        mencion: '<a href="tg://user?id=' + targetId + '">' + escapeHtml(name) + '</a>',
        usuario: username ? '@' + escapeHtml(username) : 'Sin username',
        id: targetId, biografia: escapeHtml(bio),
        idioma: 'NO DISPONIBLE',
        premium: 'NO DISPONIBLE',
        chats: memberships.length ? memberships.join('\n') : 'Ninguno confirmado',
        total_chats: memberships.length, grupos: memberships.length, canales: memberships.length,
        solicitudes: requestLines.length ? requestLines.join('\n') : 'Ninguna',
        total_solicitudes: pending.length, blacklist: ban ? '🚫 SÍ' : '✅ NO',
        motivo: ban ? escapeHtml(ban.reason || 'Sin motivo especificado') : 'No aplica',
      });
      let photoId = '';
      try {
        const photos = await api.getUserProfilePhotos({ user_id: targetId, limit: 1 });
        photoId = photos?.photos?.[0]?.at(-1)?.file_id || '';
      } catch (error) { console.log('No se pudo obtener foto de perfil', targetId, String(error)); }
      try {
        if (photoId) {
          await api.sendPhoto({ chat_id: chatId, photo: photoId, caption: renderedInfo.slice(0, 1024), parse_mode: 'HTML' });
          if (renderedInfo.length > 1024) await api.sendMessage({ chat_id: chatId, text: renderedInfo, parse_mode: 'HTML' });
        } else {
          await api.sendMessage({ chat_id: chatId, text: renderedInfo.slice(0, 4096), parse_mode: 'HTML' });
        }
      } catch (sendError) {
        console.log('No se pudo enviar /info con foto/HTML; reintentando texto plano', targetId, String(sendError));
        await say(chatId, renderedInfo.replace(/<[^>]+>/g, '').slice(0, 4096));
      }
      return;
    }
    if (command === '/chatinfo') {
      const targetId = parseId(args[0]);
      if (!Number.isSafeInteger(targetId) || targetId === 0) return void await say(chatId, 'Uso: /chatinfo ID_GRUPO_O_CANAL');
      const target = await api.getChat({ chat_id: targetId });
      const typeNames = { channel: 'Canal', group: 'Grupo', supergroup: 'Supergrupo', private: 'Chat privado' };
      let count = null;
      try { count = await api.getChatMemberCount({ chat_id: targetId }); } catch {}
      let link = target.username ? 'https://t.me/' + target.username : String(target.invite_link || '');
      let botCanInvite = false;
      try {
        const me = await api.getMe();
        const botMember = await api.getChatMember({ chat_id: targetId, user_id: me.id });
        botCanInvite = botMember?.status === 'creator' || (botMember?.status === 'administrator' && botMember?.can_invite_users === true);
      } catch {}
      if (!link && botCanInvite) {
        try { link = await api.exportChatInviteLink({ chat_id: targetId }); } catch (error) { console.log('No se pudo exportar enlace privado', targetId, String(error)); }
      }
      const description = target.description || target.bio || 'No disponible';
      const chatName = target.title || target.username || 'Sin nombre';
      const chatType = typeNames[target.type] || target.type || 'No disponible';
      const memberCount = count == null ? 'No disponible' : Number(count).toLocaleString('es-MX');
      const linkText = link || 'No disponible; el bot necesita permiso para invitar usuarios si el chat es privado';
      const textInfo = applyInfoTextTemplate(await getInfoTextTemplate('chatinfo'), {
        nombre: escapeHtml(chatName), tipo: escapeHtml(chatType), id: targetId,
        biografia: escapeHtml(description), miembros: memberCount,
        enlace: escapeHtml(linkText),
        enlace_html: link ? '<a href="' + escapeHtml(link) + '">' + escapeHtml(link) + '</a>' : escapeHtml(linkText),
        username: target.username ? '@' + escapeHtml(target.username) : '',
      });
      const keyboard = [
        [{ text: '🛡️ VER ADMINISTRADORES', callback_data: 'lookup:admins:' + targetId }],
        [{ text: '👥 VER USUARIOS DETECTADOS', callback_data: 'lookup:members:' + targetId + ':0' }],
      ];
      // getChat devuelve ChatPhoto como objeto; sendPhoto solo acepta un file_id (string).
      const photoField = target.photo;
      const rawPhotoId = typeof photoField === 'string' ? photoField
        : Array.isArray(photoField) ? (photoField.at(-1)?.file_id ?? photoField.at(-1)?.fileId ?? null)
        : (photoField?.big_file_id ?? photoField?.bigFileId ?? photoField?.small_file_id ?? photoField?.smallFileId ?? photoField?.file_id ?? photoField?.fileId ?? null);
      const photoId = typeof rawPhotoId === 'string' && rawPhotoId.trim() ? rawPhotoId.trim() : null;
      let photoDiagnostic = photoId ? '' : 'sin foto en getChat (campos: ' + Object.keys(target || {}).join(',').slice(0, 200) + ')';
      let sentWithPhoto = false;
      if (photoId) {
        // Recortar sin partir etiquetas HTML: si la plantilla no cabe en el
        // caption (1024), la foto va con la parte que sí cabe y el resto se
        // envía en un mensaje aparte. Antes el recorte rompía el HTML,
        // Telegram rechazaba la foto entera y solo llegaba el texto.
        const caption = textInfo.length <= 1024 ? textInfo : textInfo.slice(0, 1000).replace(/<[^>]*$/, '').replace(/&[^;]*$/, '');
        // El file_id de ChatPhoto no se puede reenviar como foto: hay que
        // resolverlo con getFile y enviar el archivo resultante.
        let photoSource = photoId;
        try {
          const bytes = await api.getFileContent(photoId);
          photoSource = new InputFile(bytes, 'chat.jpg', 'image/jpeg');
          photoDiagnostic = '';
        } catch (fileError) {
          photoDiagnostic = 'descarga de foto falló: ' + String(fileError?.message || fileError).slice(0, 150);
        }
        try {
          await api.sendPhoto({ chat_id: chatId, photo: photoSource, caption, parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
          sentWithPhoto = true;
          if (textInfo.length > 1024) {
            try { await api.sendMessage({ chat_id: chatId, text: textInfo, parse_mode: 'HTML' }); }
            catch (restError) { console.log('No se pudo enviar la ficha completa de /chatinfo', targetId, String(restError)); }
          }
        } catch (photoError) {
          console.log('No se pudo enviar la foto de /chatinfo con caption HTML; reintentando sin formato', targetId, String(photoError));
          try {
            const plain = caption.replace(/<[^>]+>/g, '');
            await api.sendPhoto({ chat_id: chatId, photo: photoSource, caption: plain.slice(0, 1024), reply_markup: { inline_keyboard: keyboard } });
            sentWithPhoto = true;
          } catch (plainError) {
            photoDiagnostic = (photoDiagnostic ? photoDiagnostic + ' | ' : '') + 'sendPhoto falló: ' + String(plainError?.message || plainError).slice(0, 200);
            console.log('No se pudo enviar la foto de /chatinfo; se enviará texto', targetId, String(plainError));
          }
        }
      }
      if (!sentWithPhoto) {
        await api.sendMessage({ chat_id: chatId, text: textInfo, parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
        if (photoDiagnostic) await say(chatId, '🔎 Diagnóstico foto: ' + photoDiagnostic);
      }
      return;
    }
    if (command === '/channels') {
      const rows = await managedChannels(userId);
      await say(chatId, rows.length ? '📣 CANALES REGISTRADOS\n' + rows.map(c => `• ${c.title || 'Sin título'} — ${c.chatId} — ${c.active ? 'activo' : 'inactivo'}`).join('\n') : 'No hay canales registrados. Usa /addchannel ID título.');
      return;
    }
    if (command === '/addchannel') {
      const forwarded = message.reply_to_message ?? message;
      const forwardSource = forwarded.forward_from_chat ?? forwarded.forward_origin?.chat ?? null;
      let id = parseId(args[0]);
      let title = '';
      if (!Number.isSafeInteger(id) || id === 0) {
        if (!Number.isSafeInteger(Number(forwardSource?.id)) || forwardSource?.type !== 'channel') {
          return void await say(chatId, 'Uso: /addchannel ID [título]. También puedes reenviar una publicación del canal al bot y responder a ella con /addchannel [título] para detectar su ID.');
        }
        id = Number(forwardSource.id);
        title = args.join(' ') || String(forwardSource.title ?? id);
      } else {
        title = args.slice(1).join(' ') || String(id);
      }
      const existingChannel = await db.select().from(channels).where(eq(channels.chatId, id)).get();
      if (existingChannel && Number(existingChannel.addedBy) !== userId && userId !== OWNER_ID) {
        return void await say(chatId, '⛔ Ese canal ya está registrado por otro administrador.');
      }
      let botMembership;
      try {
        const botInfo = await api.getMe();
        botMembership = await api.getChatMember({ chat_id: id, user_id: botInfo.id });
      } catch (error) {
        console.log('No se pudo verificar el acceso al canal', id, String(error));
        return void await say(chatId, '⚠️ No pude acceder a ese canal. Comprueba el ID y añade primero el bot como administrador.');
      }
      if (!['administrator', 'creator'].includes(String(botMembership?.status))) {
        return void await say(chatId, '⚠️ El canal no se registró: primero añade el bot como administrador del canal y vuelve a intentarlo.');
      }
      await db.insert(channels).values({ chatId: id, title, addedBy: userId, active: 1, createdAt: now() })
        .onConflictDoUpdate({ target: channels.chatId, set: { title, active: 1, addedBy: userId } }).run();
      await ensureSettings(id);
      await say(chatId, '✅ Canal verificado y registrado: ' + title + ' (' + id + '). Usa 📢 CANALES para activar, pausar, probar permisos o configurar el canal.');
      return;
    }
    if (command === '/delchannel') {
      const id = parseId(args[0]);
      if (!Number.isSafeInteger(id)) return void await say(chatId, 'Uso: /delchannel ID');
      if (!(await canManageChannel(userId, id))) return void await say(chatId, '⛔ Ese canal no existe o no está asignado a tu administración.');
      await db.delete(channels).where(eq(channels.chatId, id)).run();
      await db.delete(channelSettings).where(eq(channelSettings.channelId, id)).run();
      await db.delete(channelRoutes).where(eq(channelRoutes.sourceChatId, id)).run();
      await db.delete(channelRoutes).where(eq(channelRoutes.destinationChatId, id)).run();
      await say(chatId, `✅ Canal ${id} eliminado junto con su configuración y rutas asociadas.`);
      return;
    }
    if (command === '/welcome') {
      const id = parseId(args[0]); const mode = String(args[1] || '').toLowerCase();
      if (!Number.isSafeInteger(id) || !['on', 'off'].includes(mode)) return void await say(chatId, 'Uso: /welcome ID on|off');
      if (!(await canManageChannel(userId, id))) return void await say(chatId, '⛔ Ese canal no existe o no está asignado a tu administración.');
      await ensureSettings(id);
      await db.update(channelSettings).set({ welcomeEnabled: mode === 'on' ? 1 : 0, updatedAt: now() }).where(eq(channelSettings.channelId, id)).run();
      await say(chatId, `✅ Bienvenida ${mode === 'on' ? 'activada' : 'desactivada'} para ${id}.`);
      return;
    }
    if (command === '/welcometext') {
      const id = parseId(args[0]); const body = argText.slice(String(args[0] ?? '').length).trim();
      if (!Number.isSafeInteger(id) || !body) return void await say(chatId, 'Uso: /welcometext ID texto. Variables: {mencion}, {nombre}, {username}, {userid}.');
      if (!(await canManageChannel(userId, id))) return void await say(chatId, '⛔ Ese canal no existe o no está asignado a tu administración.');
      await ensureSettings(id);
      await db.update(channelSettings).set({ welcomeText: body, updatedAt: now() }).where(eq(channelSettings.channelId, id)).run();
      await say(chatId, '✅ Texto de bienvenida guardado.');
      return;
    }
    if (command === '/captcha') {
      const id = parseId(args[0]); const mode = String(args[1] || '').toLowerCase();
      if (!Number.isSafeInteger(id) || !['on', 'off'].includes(mode)) return void await say(chatId, 'Uso: /captcha ID on|off');
      if (!(await canManageChannel(userId, id))) return void await say(chatId, '⛔ Ese canal no existe o no está asignado a tu administración.');
      await ensureSettings(id);
      await db.update(channelSettings).set({ captchaEnabled: mode === 'on' ? 1 : 0, updatedAt: now() }).where(eq(channelSettings.channelId, id)).run();
      await say(chatId, `✅ CAPTCHA ${mode === 'on' ? 'activado' : 'desactivado'} para ${id}. El fallo o vencimiento aplica baneo permanente.`);
      return;
    }
    if (command === '/correction') {
      const id = parseId(args[0]); const mode = String(args[1] || '').toLowerCase();
      if (!Number.isSafeInteger(id) || !['on', 'off'].includes(mode)) return void await say(chatId, 'Uso: /correction ID_CANAL on|off');
      if (!(await canManageChannel(userId, id))) return void await say(chatId, '⛔ Ese canal no existe o no está asignado a tu administración.');
      await ensureSettings(id);
      await db.update(channelSettings).set({ textCorrectionEnabled: mode === 'on' ? 1 : 0, updatedAt: now() }).where(eq(channelSettings.channelId, id)).run();
      await say(chatId, `✅ Corrección básica de texto ${mode === 'on' ? 'activada' : 'desactivada'} para ${id}.`);
      return;
    }
    if (command === '/hashtags' || command === '/description' || command === '/missingdata') {
      const id = parseId(args[0]); let value = normalizeTextLineBreaks(argText.slice(String(args[0] ?? '').length)).trim();
      if (!Number.isSafeInteger(id) || !value) return void await say(chatId, `Uso: ${command} ID_CANAL texto`);
      if (!(await canManageChannel(userId, id))) return void await say(chatId, '⛔ Ese canal no existe o no está asignado a tu administración.');
      if (value.length > 1000) return void await say(chatId, 'El texto supera el límite de 1000 caracteres.');
      await ensureSettings(id);
      if (command === '/hashtags' && value.toLowerCase() === 'off') value = '';
      const column = command === '/hashtags' ? 'hashtags' : command === '/description' ? 'descriptionTemplate' : 'missingDataText';
      await db.update(channelSettings).set({ [column]: value, updatedAt: now() }).where(eq(channelSettings.channelId, id)).run();
      const label = command === '/hashtags' ? 'Hashtags' : command === '/description' ? 'Plantilla de descripción' : 'Texto de respaldo para datos faltantes';
      await say(chatId, command === '/hashtags' && !value ? `✅ Hashtags eliminados para el canal ${id}.` : `✅ ${label} guardado para el canal ${id}. Puedes usar {contenido}, {texto}, {canal}, {fecha}, {enlace} y {hashtags} donde corresponda.`);
      return;
    }
    if (command === '/blacklist_add' || command === '/globalban') {
      let id = parseId(args[0]);
      let username = '';
      let reason = '';
      if (!Number.isSafeInteger(id) && String(args[0] ?? '').startsWith('@')) {
        username = String(args[0]).slice(1).toLowerCase();
        const known = await db.select().from(knownUsers).where(eq(knownUsers.username, username)).get();
        id = Number(known?.userId);
        reason = args.slice(1).join(' ') || 'Sin motivo especificado';
      } else {
        username = args[1]?.startsWith('@') ? args[1].slice(1).toLowerCase() : '';
        reason = args.slice(username ? 2 : 1).join(' ') || 'Sin motivo especificado';
        if (!username && Number.isSafeInteger(id)) {
          const known = await db.select().from(knownUsers).where(eq(knownUsers.userId, id)).get();
          username = String(known?.username ?? '');
        }
      }
      if (!Number.isSafeInteger(id) || id <= 0) return void await say(chatId, 'Uso: /blacklist_add ID|@username [motivo]. Para usar @username, el usuario debe haber interactuado con el bot o aparecer en un evento que el bot haya recibido.');
      if (id === OWNER_ID || await isAdmin(id)) return void await say(chatId, '⛔ No se puede añadir al propietario ni a un administrador a la blacklist global.');
      await db.insert(globalBans).values({ userId: id, username, reason, bannedBy: userId, createdAt: now() })
        .onConflictDoUpdate({ target: globalBans.userId, set: { username, reason, bannedBy: userId, createdAt: now() } }).run();
      await say(chatId, '⏳ Usuario guardado en blacklist. Aplicando baneo en tus canales…');
      const rows = await managedChannels(userId);
      const bannedCount = await applyGlobalBan(rows, id, true);
      await say(chatId, `🚫 Usuario ${id}${username ? ' (@' + username + ')' : ''} añadido a la blacklist. Baneo aplicado en ${bannedCount}/${rows.length} chats conectados; también se bloqueará si intenta entrar de nuevo donde el bot tenga permisos.`);
      await sendTopicNotification('blacklist', ['🚫 USUARIO AÑADIDO A LA BLACKLIST', 'ID: ' + id, 'Usuario: ' + (username ? '@' + username : 'Sin username'), 'Motivo: ' + reason, 'Baneos aplicados: ' + bannedCount + '/' + rows.length, 'Administrador: ' + userId].join('\n'));
      await sendTopicNotification('id_matches', '🆔 ID REGISTRADO EN BLACKLIST\nID: ' + id + '\nMotivo: ' + reason);
      return;
    }
    if (command === '/blacklist_remove' || command === '/globalunban') {
      let id = parseId(args[0]);
      if (!Number.isSafeInteger(id) && String(args[0] ?? '').startsWith('@')) {
        const username = String(args[0]).slice(1).toLowerCase();
        const known = await db.select().from(knownUsers).where(eq(knownUsers.username, username)).get();
        id = Number(known?.userId);
      }
      if (!Number.isSafeInteger(id) || id <= 0) return void await say(chatId, 'Uso: /blacklist_remove ID|@username');
      await db.delete(globalBans).where(eq(globalBans.userId, id)).run();
      await say(chatId, '⏳ Usuario retirado de la blacklist. Solicitando desbaneo en tus canales…');
      const rows = await managedChannels(userId);
      const unbannedCount = await applyGlobalBan(rows, id, false);
      await say(chatId, `✅ Usuario ${id} eliminado de la blacklist; desbaneo solicitado en ${unbannedCount}/${rows.length} chats conectados.`);
      await sendTopicNotification('blacklist', '♻️ USUARIO RETIRADO DE LA BLACKLIST\nID: ' + id + '\nAdministrador: ' + userId);
      return;
    }
    if (command === '/blacklist') {
      const rows = await db.select().from(globalBans).all();
      const listText = rows.length ? '🚫 BLACKLIST GLOBAL (' + rows.length + ')\n' + rows.map(b => `• ${b.userId} ${b.username ? '@' + b.username : ''} — ${b.reason}`).join('\n') : 'La blacklist está vacía.';
      await say(chatId, listText.length > 4096 ? listText.slice(0, 4050) + '\n… lista recortada.' : listText);
      return;
    }
    if (command === '/list_create') {
      const name = argText.trim();
      if (!name || name.length > 60) return void await say(chatId, 'Uso: /list_create Nombre de la lista (máximo 60 caracteres).');
      const listKey = 'list_' + now().toString(36) + '_' + userId.toString(36);
      await db.insert(recipientLists).values({ listKey, name, createdBy: userId, createdAt: now() }).run();
      await say(chatId, '✅ Lista creada: ' + name + '\nClave: ' + listKey + '\nAgrega destinos con /list_add ' + listKey + ' ID_CANAL.');
      return;
    }
    if (command === '/list_add' || command === '/list_remove') {
      const listKey = String(args[0] || '');
      const destinationId = parseId(args[1]);
      const list = await db.select().from(recipientLists).where(eq(recipientLists.listKey, listKey)).get();
      if (!list || !Number.isSafeInteger(destinationId)) return void await say(chatId, 'Uso: /' + command.slice(1) + ' CLAVE_LISTA ID_CANAL.');
      if (Number(list.createdBy) !== userId && userId !== OWNER_ID) return void await say(chatId, '⛔ Solo quien creó la lista o el propietario puede modificarla.');
      if (!(await canManageChannel(userId, destinationId))) return void await say(chatId, '⛔ El destino debe estar registrado y ser administrable por ti.');
      if (command === '/list_add') {
        const itemKey = listKey + ':' + destinationId;
        await db.insert(recipientListItems).values({ itemKey, listKey, chatId: destinationId, addedAt: now() }).onConflictDoNothing().run();
        await say(chatId, '✅ Destino agregado a «' + list.name + '».');
      } else {
        await db.delete(recipientListItems).where(eq(recipientListItems.itemKey, listKey + ':' + destinationId)).run();
        await say(chatId, '✅ Destino eliminado de «' + list.name + '».');
      }
      return;
    }
    if (command === '/lists') {
      const lists = await db.select().from(recipientLists).all();
      const lines = [];
      for (const list of lists) {
        if (Number(list.createdBy) !== userId && userId !== OWNER_ID) continue;
        const items = await db.select().from(recipientListItems).where(eq(recipientListItems.listKey, list.listKey)).all();
        lines.push('• ' + list.name + ' [' + list.listKey + '] — ' + items.length + ' destinos');
      }
      await say(chatId, lines.length ? '📋 LISTAS DE DESTINOS\n' + lines.join('\n') : 'No tienes listas. Crea una con /list_create Nombre.');
      return;
    }
    if (command === '/schedule_add') {
      const sourceId = parseId(args[0]);
      const sourceMessageId = parseId(args[1]);
      const dueAt = Date.parse(String(args[2] || ''));
      const targetSpec = String(args[3] || '');
      const mode = String(args[4] || 'copy').toLowerCase();
      const repeatMinutes = Number(args[5] || 0);
      const remainingRuns = Number(args[6] || 0);
      if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(sourceMessageId) || !Number.isFinite(dueAt) ||
          dueAt <= now() + 10000 || !targetSpec || !['copy', 'forward'].includes(mode) ||
          !Number.isInteger(repeatMinutes) || repeatMinutes < 0 || (repeatMinutes > 0 && repeatMinutes < 5) ||
          !Number.isInteger(remainingRuns) || remainingRuns < 0) {
        return void await say(chatId, 'Uso: /schedule_add ORIGEN_ID MENSAJE_ID FECHA_ISO DESTINOS_ID[,ID|@CLAVE_LISTA] copy|forward [INTERVALO_MIN] [REPETICIONES]. Fecha ISO con zona horaria. Repeticiones 0 = indefinidas.');
      }
      if (!(await canManageChannel(userId, sourceId))) return void await say(chatId, '⛔ No puedes administrar el origen.');
      let destinations = [];
      let recipientListKey = '';
      if (targetSpec.startsWith('@')) {
        recipientListKey = targetSpec.slice(1);
        const list = await db.select().from(recipientLists).where(eq(recipientLists.listKey, recipientListKey)).get();
        if (!list || (Number(list.createdBy) !== userId && userId !== OWNER_ID)) return void await say(chatId, '⛔ La lista no existe o no tienes acceso.');
        destinations = (await db.select().from(recipientListItems).where(eq(recipientListItems.listKey, recipientListKey)).all()).map(row => Number(row.chatId));
      } else {
        destinations = targetSpec.split(',').map(parseId);
      }
      destinations = [...new Set(destinations)];
      if (!destinations.length || destinations.some(id => !Number.isSafeInteger(id) || id === sourceId)) return void await say(chatId, '⚠️ Destinos no válidos. No puedes incluir el origen.');
      for (const id of destinations) if (!(await canManageChannel(userId, id))) return void await say(chatId, '⛔ Todos los destinos deben estar registrados y ser administrables por ti.');
      const scheduleKey = 'sch_' + now().toString(36) + '_' + userId.toString(36);
      await db.insert(scheduledPublications).values({
        scheduleKey, sourceChatId: sourceId, sourceMessageId,
        destinationChatId: destinations[0], routeKey: '', dueAt,
        status: 'pending', payloadJson: JSON.stringify({ mode, recipientListKey }),
        createdBy: userId, createdAt: now(), processedAt: null,
      }).run();
      for (const id of destinations) {
        await db.insert(scheduledPublicationTargets).values({
          targetKey: scheduleKey + ':' + id, scheduleKey, destinationChatId: id, createdAt: now(),
        }).onConflictDoNothing().run();
      }
      if (repeatMinutes > 0) {
        const interval = repeatMinutes * 60000;
        await db.insert(repeatJobs).values({
          repeatKey: 'rep_' + scheduleKey, scheduleKey, intervalMinutes: repeatMinutes,
          nextRunAt: dueAt + interval, remainingRuns: remainingRuns === 0 ? -1 : remainingRuns, active: 1, createdAt: now(),
        }).run();
      }
      await say(chatId, '✅ Programación creada.\nOrigen: ' + sourceId + ' / mensaje ' + sourceMessageId +
        '\nDestinos: ' + destinations.length + '\nFecha: ' + new Date(dueAt).toISOString() +
        (repeatMinutes ? '\nRepetición: cada ' + repeatMinutes + ' min' + (remainingRuns ? ' · ' + remainingRuns + ' repeticiones' : ' · indefinida') : '') +
        '\nClave: ' + scheduleKey);
      await sendTopicNotification('distribution', '🗓️ PROGRAMACIÓN CREADA\nClave: ' + scheduleKey + '\nOrigen: ' + sourceId + '\nDestinos: ' + destinations.join(', '));
      return;
    }
    if (command === '/schedule_list') {
      const rows = (await db.select().from(scheduledPublications).all())
        .filter(row => Number(row.createdBy) === userId || userId === OWNER_ID)
        .sort((a, b) => Number(a.dueAt) - Number(b.dueAt));
      await say(chatId, rows.length ? '🗓️ PROGRAMACIONES\n' + rows.map(row =>
        '• ' + row.scheduleKey + ' · ' + row.status + ' · ' + new Date(Number(row.dueAt)).toISOString() +
        ' · ' + row.sourceChatId + '/' + row.sourceMessageId).join('\n') :
        'No hay programaciones. Usa /schedule_add para crear una.');
      return;
    }
    if (command === '/schedule_pause' || command === '/schedule_resume') {
      const scheduleKey = String(args[0] || '');
      const row = await db.select().from(scheduledPublications).where(eq(scheduledPublications.scheduleKey, scheduleKey)).get();
      if (!row || (Number(row.createdBy) !== userId && userId !== OWNER_ID)) return void await say(chatId, '⛔ Programación no encontrada o sin permisos.');
      const repeat = await db.select().from(repeatJobs).where(eq(repeatJobs.scheduleKey, scheduleKey)).get();
      if (command === '/schedule_pause') {
        await db.update(scheduledPublications).set({ status: 'paused' }).where(eq(scheduledPublications.scheduleKey, scheduleKey)).run();
        if (repeat) await db.update(repeatJobs).set({ active: 0 }).where(eq(repeatJobs.repeatKey, repeat.repeatKey)).run();
        await say(chatId, '⏸️ Programación pausada: ' + scheduleKey);
      } else {
        const nextAt = repeat ? Math.max(Number(repeat.nextRunAt) || 0, now() + 60000) : Math.max(Number(row.dueAt), now() + 60000);
        await db.update(scheduledPublications).set({ status: 'pending', dueAt: nextAt, processedAt: null })
          .where(eq(scheduledPublications.scheduleKey, scheduleKey)).run();
        if (repeat) await db.update(repeatJobs).set({ active: 1, nextRunAt: nextAt })
          .where(eq(repeatJobs.repeatKey, repeat.repeatKey)).run();
        await say(chatId, '▶️ Programación reanudada: ' + scheduleKey + '\nPróxima ejecución: ' + new Date(nextAt).toISOString());
      }
      return;
    }
    if (command === '/schedule_cancel') {
      const scheduleKey = String(args[0] || '');
      const row = await db.select().from(scheduledPublications).where(eq(scheduledPublications.scheduleKey, scheduleKey)).get();
      if (!row || (Number(row.createdBy) !== userId && userId !== OWNER_ID)) return void await say(chatId, '⛔ Programación no encontrada o sin permisos.');
      await db.update(scheduledPublications).set({ status: 'cancelled', processedAt: now() })
        .where(eq(scheduledPublications.scheduleKey, scheduleKey)).run();
      const repeat = await db.select().from(repeatJobs).where(eq(repeatJobs.scheduleKey, scheduleKey)).get();
      if (repeat) await db.update(repeatJobs).set({ active: 0 }).where(eq(repeatJobs.repeatKey, repeat.repeatKey)).run();
      await say(chatId, '✅ Programación cancelada: ' + scheduleKey);
      return;
    }
    if (command === '/route_group') {
      const [sourceSpec, destinationSpec] = args;
      const sources = String(sourceSpec || '').split(',').map(parseId);
      const destinations = String(destinationSpec || '').split(',').map(parseId);
      if (!sources.length || !destinations.length || sources.some(id => !Number.isSafeInteger(id)) ||
          destinations.some(id => !Number.isSafeInteger(id)) || sources.length > 30 || destinations.length > 30) {
        return void await say(chatId, 'Uso: /route_group ORIGENES DESTINOS. Separa los IDs con comas. Ejemplo: /route_group -100111,-100222 -100333,-100444');
      }
      const uniqueSources = [...new Set(sources)];
      const uniqueDestinations = [...new Set(destinations)];
      for (const id of [...uniqueSources, ...uniqueDestinations]) {
        if (!(await canManageChannel(userId, id))) return void await say(chatId, '⛔ Todos los orígenes y destinos deben estar registrados y ser administrables por ti: ' + id);
      }
      let created = 0;
      let skipped = 0;
      for (const sourceId of uniqueSources) {
        for (const destinationId of uniqueDestinations) {
          if (sourceId === destinationId) { skipped++; continue; }
          const routeKey = sourceId + ':' + destinationId;
          const exists = await db.select().from(channelRoutes).where(eq(channelRoutes.routeKey, routeKey)).get();
          await db.insert(channelRoutes).values({
            routeKey, sourceChatId: sourceId, destinationChatId: destinationId,
            mode: 'auto', createdBy: userId, createdAt: now(),
          }).onConflictDoNothing().run();
          if (exists) skipped++; else created++;
        }
      }
      await say(chatId, '✅ DISTRIBUCIÓN MÚLTIPLE CONFIGURADA\nOrígenes: ' + uniqueSources.length +
        '\nDestinos: ' + uniqueDestinations.length + '\nRutas nuevas: ' + created +
        '\nOmitidas (duplicadas o mismo origen/destino): ' + skipped);
      await sendTopicNotification('distribution', '🔀 DISTRIBUCIÓN MÚLTIPLE CREADA\nAdministrador: ' + userId +
        '\nOrígenes: ' + uniqueSources.join(', ') + '\nDestinos: ' + uniqueDestinations.join(', ') +
        '\nRutas nuevas: ' + created);
      return;
    }
    if (command === '/route_add') {
      const source = parseId(args[0]); const destination = parseId(args[1]);
      if (!Number.isSafeInteger(source) || !Number.isSafeInteger(destination) || source === destination) return void await say(chatId, 'Uso: /route_add ORIGEN DESTINO (IDs distintos).');
      const sourceRow = await db.select().from(channels).where(eq(channels.chatId, source)).get();
      const destinationRow = await db.select().from(channels).where(eq(channels.chatId, destination)).get();
      if (!sourceRow || !destinationRow) return void await say(chatId, 'Registra primero ambos canales con /addchannel ID título.');
      if (!(await canManageChannel(userId, source)) || !(await canManageChannel(userId, destination))) return void await say(chatId, '⛔ Solo puedes crear rutas entre canales de tu administración.');
      const routeKey = `${source}:${destination}`;
      await db.insert(channelRoutes).values({ routeKey, sourceChatId: source, destinationChatId: destination, createdBy: userId, createdAt: now() })
        .onConflictDoUpdate({ target: channelRoutes.routeKey, set: { sourceChatId: source, destinationChatId: destination, createdBy: userId, createdAt: now() } }).run();
      await say(chatId, `✅ Ruta creada: ${source} → ${destination}. El bot debe ser administrador en ambos canales.`);
      return;
    }
    if (command === '/route_remove') {
      const source = parseId(args[0]); const destination = parseId(args[1]);
      if (!Number.isSafeInteger(source) || !Number.isSafeInteger(destination)) return void await say(chatId, 'Uso: /route_remove ORIGEN DESTINO');
      if (!(await canManageChannel(userId, source)) || !(await canManageChannel(userId, destination))) return void await say(chatId, '⛔ Solo puedes eliminar rutas entre canales de tu administración.');
      await db.delete(channelRoutes).where(eq(channelRoutes.routeKey, `${source}:${destination}`)).run();
      await say(chatId, '✅ Ruta eliminada.');
      return;
    }
    if (command === '/routes') {
      const allRoutes = await db.select().from(channelRoutes).all();
      const rows = [];
      for (const route of allRoutes) if (await canManageChannel(userId, route.sourceChatId) && await canManageChannel(userId, route.destinationChatId)) rows.push(route);
      await say(chatId, rows.length ? '🔀 RUTAS ACTIVAS\n' + rows.map(r => `• ${r.sourceChatId} → ${r.destinationChatId}`).join('\n') : 'No hay rutas configuradas.');
      return;
    }
    if (command === '/navtexts') {
      const rows = await db.select().from(botTexts).all();
      const lines = Object.entries(NAV_DEFAULTS).map(([key, fallback]) => {
        const saved = rows.find(row => row.textKey === key);
        return `• ${key}: ${saved?.body || fallback}`;
      });
      await say(chatId, '🧭 TEXTOS DE NAVEGACIÓN EDITABLES\n\n' + lines.join('\n') + '\n\nEditar: /navtext CLAVE nuevo texto\nRestaurar una clave: /navtext CLAVE default');
      return;
    }
    if (command === '/navtext') {
      const key = String(args[0] || '');
      const value = normalizeTextLineBreaks(argText.slice(key.length)).trim();
      if (!Object.hasOwn(NAV_DEFAULTS, key)) return void await say(chatId, 'Clave no válida. Usa /navtexts para ver las claves disponibles.');
      if (!value) return void await say(chatId, 'Uso: /navtext CLAVE nuevo texto. Usa /navtext CLAVE default para restaurar el texto original.');
      if (value.toLowerCase() === 'default') {
        await db.delete(botTexts).where(eq(botTexts.textKey, key)).run();
        await say(chatId, `✅ Se restauró el texto original de “${key}”.`);
      } else {
        await db.insert(botTexts).values({ textKey: key, body: value, updatedBy: userId, updatedAt: now() })
          .onConflictDoUpdate({ target: botTexts.textKey, set: { body: value, updatedBy: userId, updatedAt: now() } }).run();
        await say(chatId, `✅ Texto de navegación “${key}” actualizado.`);
      }
      return;
    }
    if (command === '/template_set') {
      const id = parseId(args[0]); const kind = String(args[1] || '').toLowerCase(); const format = String(args[2] || 'HTML').toUpperCase();
      const body = normalizeTextLineBreaks(argText.replace(/^\S+\s+\S+\s+\S+\s+\S+\s*/, '')).trim();
      if (!Number.isSafeInteger(id) || !['default', 'text', 'photo', 'video', 'gif', 'audio', 'document', 'video_note', 'album', 'link', 'forward'].includes(kind) || !body || !['AUTO', 'HTML', 'MARKDOWN', 'MARKDOWNV2', 'OFF', 'RICH_MESSAGE'].includes(format)) return void await say(chatId, 'Uso: /template_set ID_CANAL default|text|photo|video|gif|audio|document|video_note|album|link|forward AUTO|HTML|Markdown|MarkdownV2|OFF|RICH_MESSAGE texto. RICH_MESSAGE requiere JSON válido.');
      if (!(await canManageChannel(userId, id))) return void await say(chatId, '⛔ Ese canal no existe o no está asignado a tu administración.');
      if (format === 'RICH_MESSAGE') {
        try { validateRichTemplate(body); }
        catch (error) { return void await say(chatId, '⚠️ RICH_MESSAGE inválido: ' + String(error?.message || error)); }
      }
      const templateKey = `${id}:${kind}`;
      await db.insert(templates).values({ templateKey, channelId: id, kind, body, format, buttonsJson: '[]', updatedBy: userId, updatedAt: now() })
        .onConflictDoUpdate({ target: templates.templateKey, set: { body, format, updatedBy: userId, updatedAt: now() } }).run();
      await say(chatId, `✅ Plantilla “${kind}” guardada para ${id} (${format}). Usa {texto} para insertar el texto al publicar.`);
      return;
    }
    if (command === '/template_list') {
      const id = parseId(args[0]);
      if (!Number.isSafeInteger(id)) return void await say(chatId, 'Uso: /template_list ID_CANAL');
      if (!(await canManageChannel(userId, id))) return void await say(chatId, '⛔ Ese canal no existe o no está asignado a tu administración.');
      const rows = await db.select().from(templates).where(eq(templates.channelId, id)).all();
      await say(chatId, rows.length ? '📝 PLANTILLAS\n' + rows.map(t => `• ${t.kind} (${t.format}): ${t.body.slice(0, 120)}`).join('\n') : 'No hay plantillas para ese canal.');
      return;
    }
    if (command === '/template_buttons') {
      const id = parseId(args[0]); const kind = String(args[1] || '').toLowerCase();
      const rawButtons = argText.replace(/^\S+\s+\S+\s+\S+\s*/, '').trim();
      if (!Number.isSafeInteger(id) || !kind || !rawButtons) return void await say(chatId, 'Uso: envía /template_buttons ID_CANAL TIPO y en el mismo mensaje añade las líneas de botones. Cada fila va en una línea; usa | para columnas. También acepta JSON.');
      if (!(await canManageChannel(userId, id))) return void await say(chatId, '⛔ Ese canal no existe o no está asignado a tu administración.');
      const existing = await db.select().from(templates).where(eq(templates.templateKey, `${id}:${kind}`)).get();
      if (!existing) return void await say(chatId, 'Primero crea la plantilla con /template_set ID_CANAL TIPO FORMATO texto.');
      let keyboard;
      try {
        if (rawButtons.startsWith('[')) keyboard = JSON.parse(rawButtons);
        else {
          keyboard = parseButtonSyntax(rawButtons);
        }
      } catch (error) {
        return void await say(chatId, '⚠️ No pude leer los botones: ' + String(error?.message || error) + '\n\nEjemplo:\nVisitar canal - https://t.me/ejemplo\n#g Acceder - https://t.me/ejemplo');
      }
      if (!Array.isArray(keyboard) || !keyboard.length || keyboard.length > 8 || keyboard.some(row => !Array.isArray(row) || row.length > 8 || row.some(btn => !btn || typeof btn.text !== 'string' || !(typeof btn.url === 'string' || typeof btn.callback_data === 'string' || (btn.copy_text && typeof btn.copy_text.text === 'string'))))) {
        return void await say(chatId, 'Cada botón debe tener text y una acción válida (url, callback_data o copy_text); máximo 8 filas y 8 botones por fila.');
      }
      await db.update(templates).set({ buttonsJson: JSON.stringify(keyboard), updatedBy: userId, updatedAt: now() }).where(eq(templates.templateKey, `${id}:${kind}`)).run();
      await say(chatId, '✅ Botones guardados para ' + id + ' / ' + kind + '. Usa /button_edit ID TIPO N para editar o /button_delete ID TIPO N para eliminar un botón individual.');
      return;
    }
    if (command === '/button_edit' || command === '/button_delete') {
      const id = parseId(args[0]); const kind = String(args[1] || '').toLowerCase(); const index = Number(args[2]);
      if (!Number.isSafeInteger(id) || !kind || !Number.isInteger(index) || index < 1) return void await say(chatId, `Uso: ${command} ID_CANAL TIPO N${command === '/button_edit' ? ' Texto - acción' : ''}. N es el número del botón en el teclado, empezando por 1.`);
      if (!(await canManageChannel(userId, id))) return void await say(chatId, '⛔ Ese canal no existe o no está asignado a tu administración.');
      const key = `${id}:${kind}`;
      const existing = await db.select().from(templates).where(eq(templates.templateKey, key)).get();
      if (!existing) return void await say(chatId, 'No existe esa plantilla. Usa /template_list ID_CANAL.');
      let keyboard;
      try { keyboard = JSON.parse(existing.buttonsJson || '[]'); } catch { keyboard = []; }
      const flat = [];
      for (let r = 0; r < keyboard.length; r++) for (let c = 0; c < keyboard[r].length; c++) flat.push({ r, c, button: keyboard[r][c] });
      if (index > flat.length) return void await say(chatId, `Solo hay ${flat.length} botones. Índices válidos: 1-${flat.length}.`);
      if (command === '/button_delete') {
        const target = flat[index - 1];
        keyboard[target.r].splice(target.c, 1);
        keyboard = keyboard.filter(row => row.length);
      } else {
        const editText = argText.replace(/^\S+\s+\S+\s+\S+\s+\S+\s*/, '').trim();
        if (!editText) return void await say(chatId, 'Uso: /button_edit ID_CANAL TIPO N Texto - acción\nEjemplo: /button_edit -100123 default 1 Visitar - https://t.me/ejemplo');
        let newButton;
        try {
          const parsedKeyboard = parseButtonSyntax(editText);
          if (parsedKeyboard.length !== 1 || parsedKeyboard[0].length !== 1) throw new Error('Para editar, introduce exactamente un botón sin |.');
          newButton = parsedKeyboard[0][0];
        } catch (error) { return void await say(chatId, '⚠️ ' + String(error?.message || error)); }
        const target = flat[index - 1];
        keyboard[target.r][target.c] = newButton;
      }
      await db.update(templates).set({ buttonsJson: JSON.stringify(keyboard), updatedBy: userId, updatedAt: now() }).where(eq(templates.templateKey, key)).run();
      await say(chatId, command === '/button_delete' ? '🗑️ Botón eliminado.' : '✅ Botón actualizado.');
      return;
    }
    if (command === '/template_delete') {
      const id = parseId(args[0]); const kind = args[1];
      if (!Number.isSafeInteger(id) || !kind) return void await say(chatId, 'Uso: /template_delete ID_CANAL TIPO');
      if (!(await canManageChannel(userId, id))) return void await say(chatId, '⛔ Ese canal no existe o no está asignado a tu administración.');
      await db.delete(templates).where(eq(templates.templateKey, `${id}:${kind}`)).run();
      await say(chatId, '✅ Plantilla eliminada.');
      return;
    }
    if (command === '/publish_paid') {
      const id = parseId(args[0]); const price = Number(args[1]); const body = args.slice(2).join(' ').trim();
      const reply = message.reply_to_message;
      if (!Number.isSafeInteger(id) || !Number.isInteger(price) || price < 1 || price > 100000) {
        return void await say(chatId, 'Uso: /publish_paid ID_CANAL PRECIO_STARS texto, o responde a un mensaje con /publish_paid ID_CANAL PRECIO_STARS.');
      }
      if (!body && !reply?.message_id) return void await say(chatId, 'Incluye el texto de pago o responde a un mensaje que contenga el contenido.');
      const channel = await db.select().from(channels).where(eq(channels.chatId, id)).get();
      if (!channel || !channel.active || !(await canManageChannel(userId, id))) return void await say(chatId, '⛔ Ese canal no está activo o no está asignado a tu administración.');
      const publicationKey = `p_${now().toString(36)}_${Math.abs(id).toString(36)}`;
      const botInfo = await api.getMe();
      const botUsername = String(botInfo?.username ?? '').replace(/^@/, '');
      if (!botUsername) return void await say(chatId, '⚠️ Telegram no devolvió el username del bot; no se creó la publicación de pago.');
      const teaser = await api.sendMessage({
        chat_id: id,
        text: `💎 PUBLICACIÓN EXCLUSIVA\n\nPrecio: ⭐ ${price}\nPulsa el botón para desbloquear el contenido con Telegram Stars.`,
        reply_markup: { inline_keyboard: [[{ text: `⭐ Desbloquear · ${price}`, url: `https://t.me/${botUsername}?start=buy_${publicationKey}` }]] },
      });
      const payload = body
        ? { type: 'text', text: body }
        : { type: 'copy', sourceChatId: chatId, sourceMessageId: Number(reply.message_id) };
      await db.insert(publications).values({
        publicationKey, channelId: id, sourceMessageId: Number(teaser.message_id),
        status: 'paid', starsPrice: price, payloadJson: JSON.stringify(payload),
        createdBy: userId, createdAt: now(), updatedAt: now(),
      }).run();
      await say(chatId, `✅ Publicación de pago creada en ${channel.title || id}. Precio: ⭐ ${price}. Prueba el enlace antes de promocionarla.`);
      return;
    }
    if (command === '/publish') {
      const id = parseId(args[0]); let body = argText.slice(String(args[0] ?? '').length).trim();
      if (!Number.isSafeInteger(id)) return void await say(chatId, 'Uso: /publish ID_CANAL texto, o responde a un mensaje multimedia con /publish ID_CANAL.');
      const row = await db.select().from(channels).where(eq(channels.chatId, id)).get();
      if (!row || !row.active || !(await canManageChannel(userId, id))) return void await say(chatId, '⛔ Ese canal no está activo o no está asignado a tu administración.');
      const reply = message.reply_to_message;
      const kind = reply
        ? (reply.media_group_id ? 'album' : (reply.forward_origin || reply.forward_from || reply.forward_from_chat || reply.forward_sender_name) ? 'forward' : reply.photo ? 'photo' : reply.animation ? 'gif' : reply.video_note ? 'video_note' : reply.video ? 'video' : (reply.audio || reply.voice) ? 'audio' : reply.document ? 'document' : 'text')
        : (body.includes('http://') || body.includes('https://') ? 'link' : 'text');
      const specificTemplate = await db.select().from(templates).where(eq(templates.templateKey, `${id}:${kind}`)).get();
      const defaultTemplate = await db.select().from(templates).where(eq(templates.templateKey, `${id}:default`)).get();
      const template = specificTemplate || defaultTemplate;
      const settings = await ensureSettings(id);
      if (!body && !message.reply_to_message?.message_id && settings.missingDataText) body = settings.missingDataText;
      let replyMarkup = {};
      try {
        const keyboard = JSON.parse(template?.buttonsJson || '[]');
        if (Array.isArray(keyboard) && keyboard.length) replyMarkup = { reply_markup: { inline_keyboard: keyboard } };
      } catch { /* publicar sin botones si el JSON está dañado */ }
      let sent; let payload; const format = resolveFormat(template?.format || 'HTML', template?.body);
      if (!body && message.reply_to_message?.message_id) {
        const source = message.reply_to_message;
        const copyOptions = { chat_id: id, from_chat_id: chatId, message_id: source.message_id, ...replyMarkup };
        const isMedia = Boolean(source.photo || source.video || source.document || source.animation || source.audio || source.voice);
        if (isMedia) {
          const sourceCaption = String(source.caption || '');
          const linkMatch = sourceCaption.match(/https?:\/\/\S+/i);
          const title = sourceCaption.split(/\r?\n/)[0] || '';
          const captionText = Number(settings.textCorrectionEnabled) ? correctText(sourceCaption) : sourceCaption;
          const values = {
            '{contenido}': sourceCaption, '{texto}': captionText, '{titulo}': title,
            '{descripcion}': settings.descriptionTemplate ? settings.descriptionTemplate.replaceAll('{contenido}', sourceCaption).replaceAll('{texto}', captionText) : sourceCaption,
            '{enlace}': linkMatch ? linkMatch[0] : '',
            '{hashtags}': settings.hashtags || '', '{fecha}': new Date().toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City' }),
            '{canal}': String(row.title || id),
          };
          const applyVariables = value => Object.entries(values).reduce((result, [key, replacement]) => result.replaceAll(key, replacement), String(value ?? ''));
          let caption = template?.body ? applyVariables(template.body) : sourceCaption;
          let captionEntities = [];
          if (format === 'AUTO' && template?.body) {
            const autoValues = Object.fromEntries(Object.entries(values).map(([key, value]) => [key.replace(/[{}]/g, ''), value]));
            autoValues.contenido = { text: sourceCaption, entities: source.caption_entities ?? [] };
            autoValues.texto = { text: captionText, entities: captionText === sourceCaption ? (source.caption_entities ?? []) : [] };
            autoValues.descripcion = { text: values['{descripcion}'], entities: values['{descripcion}'] === sourceCaption ? (source.caption_entities ?? []) : [] };
            const renderedCaption = renderAutoFormat(template.body, autoValues);
            caption = renderedCaption.text; captionEntities = renderedCaption.entities;
          }
          if (settings.hashtags && !String(template?.body ?? '').includes('{hashtags}') && !caption.includes(settings.hashtags)) {
            const appended = appendAutoRendered({ text: caption, entities: captionEntities }, settings.hashtags);
            caption = appended.text; captionEntities = appended.entities;
          }
          if (caption) {
            copyOptions.caption = caption;
            if (format === 'AUTO' && captionEntities.length) copyOptions.caption_entities = captionEntities;
            else if (format !== 'OFF' && format !== 'AUTO') copyOptions.parse_mode = format === 'MARKDOWN' ? 'Markdown' : format === 'MARKDOWNV2' ? 'MarkdownV2' : 'HTML';
          }
        }
        sent = await api.copyMessage(copyOptions);
        payload = { copiedMessageId: source.message_id, type: 'copied_message', templateKind: kind };
      } else {
        if (!body) return void await say(chatId, 'Escribe texto o responde a una foto/vídeo/documento con /publish ID_CANAL.');
        const corrected = Number(settings.textCorrectionEnabled) ? correctText(body) : body;
        if (format === 'RICH_MESSAGE') {
          let richMessage;
          try {
            richMessage = template?.body ? JSON.parse(template.body) : { markdown: corrected };
          } catch {
            return void await say(chatId, 'La plantilla RICH_MESSAGE debe ser JSON válido. Usa, por ejemplo: {"markdown":"**{texto}**"}');
          }
          const richValues = {
            '{contenido}': body, '{texto}': corrected, '{titulo}': body.split(/\r?\n/)[0] || '',
            '{descripcion}': settings.descriptionTemplate ? settings.descriptionTemplate.replaceAll('{contenido}', body).replaceAll('{texto}', corrected) : body,
            '{enlace}': body.match(/https?:\/\/\S+|t\.me\/\S+/i)?.[0] || '',
            '{hashtags}': settings.hashtags || '',
            '{fecha}': new Date().toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City' }),
            '{canal}': String(row.title || id),
          };
          const replaceText = value => {
            if (typeof value === 'string') return Object.entries(richValues).reduce((result, [key, replacement]) => result.replaceAll(key, replacement), value);
            if (Array.isArray(value)) return value.map(replaceText);
            if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replaceText(item)]));
            return value;
          };
          richMessage = replaceText(richMessage);
          const field = ['markdown', 'html'].find(key => typeof richMessage[key] === 'string');
          if (field) {
            if (settings.hashtags && !String(template?.body ?? '').includes('{hashtags}') && !richMessage[field].includes(settings.hashtags)) richMessage[field] += '\n\n' + settings.hashtags;
          } else if (Array.isArray(richMessage.blocks)) {
            if (settings.hashtags && !String(template?.body ?? '').includes('{hashtags}')) richMessage.blocks.push({ type: 'paragraph', text: settings.hashtags });
          } else {
            return void await say(chatId, 'RICH_MESSAGE necesita una propiedad markdown, html o blocks.');
          }
          sent = await api.sendRichMessage({ chat_id: id, rich_message: richMessage, ...replyMarkup });
          payload = { rich_message: richMessage, format };
        } else {
          const title = corrected.split(/\r?\n/)[0] || '';
          const linkMatch = corrected.match(/https?:\/\/\S+/i);
          const values = {
            '{contenido}': body, '{texto}': corrected, '{titulo}': body.split(/\r?\n/)[0] || title,
            '{descripcion}': settings.descriptionTemplate ? settings.descriptionTemplate.replaceAll('{contenido}', body).replaceAll('{texto}', corrected) : body, '{enlace}': linkMatch ? linkMatch[0] : '',
            '{hashtags}': settings.hashtags || '', '{fecha}': new Date().toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City' }),
            '{canal}': String(row.title || id),
          };
          const applyVariables = value => Object.entries(values).reduce((result, [key, replacement]) => result.replaceAll(key, replacement), String(value ?? ''));
          let rendered = template?.body ? applyVariables(template.body) : corrected;
          let renderedEntities = [];
          if (format === 'AUTO') {
            const bodyEntities = shiftedEntities(message.entities, message.text, body);
            if (template?.body) {
              const autoValues = Object.fromEntries(Object.entries(values).map(([key, value]) => [key.replace(/[{}]/g, ''), value]));
              autoValues.contenido = { text: body, entities: bodyEntities };
              autoValues.texto = { text: corrected, entities: corrected === body ? bodyEntities : [] };
              autoValues.descripcion = { text: values['{descripcion}'], entities: values['{descripcion}'] === body ? bodyEntities : [] };
              const autoRendered = renderAutoFormat(template.body, autoValues);
              rendered = autoRendered.text; renderedEntities = autoRendered.entities;
            } else {
              const autoRendered = renderAutoFormat(corrected);
              rendered = autoRendered.text;
              renderedEntities = corrected === body && bodyEntities.length ? bodyEntities : autoRendered.entities;
            }
          }
          if (settings.hashtags && !String(template?.body ?? '').includes('{hashtags}') && !rendered.includes(settings.hashtags)) {
            const appended = appendAutoRendered({ text: rendered, entities: renderedEntities }, settings.hashtags);
            rendered = appended.text; renderedEntities = appended.entities;
          }
          const extra = format === 'AUTO'
            ? (renderedEntities.length ? { entities: renderedEntities } : {})
            : format === 'OFF' ? {} : { parse_mode: format === 'MARKDOWN' ? 'Markdown' : format === 'MARKDOWNV2' ? 'MarkdownV2' : 'HTML' };
          sent = await api.sendMessage({ chat_id: id, text: rendered, ...extra, ...replyMarkup });
          payload = { text: rendered, entities: renderedEntities, format };
        }
      }
      const messageId = sent.message_id ?? sent.message_ids?.[0] ?? now();
      const publicationKey = `${id}:${messageId}`;
      await db.insert(publications).values({ publicationKey, channelId: id, sourceMessageId: messageId, status: 'published', starsPrice: 0, payloadJson: JSON.stringify(payload), createdBy: userId, createdAt: now(), updatedAt: now() }).run();
      await say(chatId, `✅ Publicación enviada a ${row.title || id}.`);
      return;
    }
    if (command === '/stats') {
      const [channelRows, routeRows, templateRows, banRows, pubRows, purchaseRows, reactionRows] = await Promise.all([
        db.select().from(channels).all(), db.select().from(channelRoutes).all(),
        db.select().from(templates).all(), db.select().from(globalBans).all(),
        db.select().from(publications).all(), db.select().from(purchases).all(),
        db.select().from(reactionReports).all(),
      ]);
      await say(chatId, `📊 ESTADÍSTICAS\nCanales: ${channelRows.length}\nRutas: ${routeRows.length}\nPlantillas: ${templateRows.length}\nBlacklist: ${banRows.length}\nPublicaciones: ${pubRows.length}\nCompras registradas: ${purchaseRows.length}\nReacciones identificadas: ${reactionRows.length}`);
        return;
    }
    if (command === '/addadmin' || command === '/deladmin') {
      if (userId !== OWNER_ID) return void await say(chatId, '⛔ Solo el propietario puede gestionar administradores.');
      const target = parseId(args[0]);
      if (!Number.isSafeInteger(target) || target <= 0) return void await say(chatId, `Uso: ${command} ID_USUARIO`);
      if (target === OWNER_ID) return void await say(chatId, 'El propietario ya tiene acceso permanente.');
      if (command === '/addadmin') {
        await db.insert(admins).values({ userId: target, role: 'admin', createdAt: now() }).onConflictDoNothing().run();
        await say(chatId, `✅ Administrador añadido: ${target}`);
        await sendTopicNotification('admins', '👥 NUEVO ADMINISTRADOR\nID: ' + target + '\nAñadido por: ' + userId);
      } else {
        await db.delete(admins).where(eq(admins.userId, target)).run();
        await say(chatId, `✅ Administrador eliminado: ${target}`);
        await sendTopicNotification('admins', '👥 ADMINISTRADOR ELIMINADO\nID: ' + target + '\nEliminado por: ' + userId);
      }
      return;
    }
    await say(chatId, 'Comando no reconocido. Usa /help.');
  } catch (error) {
    console.log('Error en comando administrativo', command, String(error));
    try { await say(chatId, '⚠️ No se pudo completar ' + command + '. Error: ' + String(error?.message || error).slice(0, 300)); } catch {}
    await sendTopicNotification('errors', '⚠️ ERROR EN COMANDO ADMINISTRATIVO\nComando: ' + command + '\nUsuario: ' + userId + '\nError: ' + String(error));
  }
}
