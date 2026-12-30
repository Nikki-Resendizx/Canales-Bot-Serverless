// Formato AUTO mixto: HTML + Markdown/MarkdownV2 en el mismo texto.
// Convierte todo a entities de Telegram (sin parse_mode), así pueden
// coexistir negrita HTML con cursiva Markdown, enlaces, código, spoiler,
// blockquote normal/contraído (expandable) y emoji premium a la vez.

const HTML_TAGS = {
  b: 'bold', strong: 'bold',
  i: 'italic', em: 'italic',
  u: 'underline', ins: 'underline',
  s: 'strikethrough', strike: 'strikethrough', del: 'strikethrough',
  code: 'code', pre: 'pre',
  'tg-spoiler': 'spoiler',
  blockquote: 'blockquote',
};

const safeCodePoint = (code, raw) =>
  Number.isInteger(code) && code >= 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
    ? String.fromCodePoint(code) : raw;

function decodeHtmlEntities(value) {
  return String(value ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (raw, hex) => safeCodePoint(parseInt(hex, 16), raw))
    .replace(/&#(\d+);/g, (raw, dec) => safeCodePoint(Number(dec), raw))
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"').replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
}

function cleanEntities(entities, textLength) {
  const seen = new Set();
  return entities
    .filter(entity => entity && Number.isInteger(entity.offset) && Number.isInteger(entity.length)
      && entity.offset >= 0 && entity.length > 0 && entity.offset + entity.length <= textLength)
    .filter(entity => {
      const key = JSON.stringify(entity);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.offset - b.offset || b.length - a.length);
}

// replacements: { nombre: 'texto' | { text, entities } }
// Las variables se insertan como texto plano (no se reinterpretan sus
// símbolos) y sus entities originales se desplazan: así el emoji premium
// y demás formato real de la publicación se conserva dentro de la plantilla.
export function renderAutoFormat(source, replacements = {}) {
  const input = String(source ?? '').replace(/\r\n?/g, '\n');
  let text = '';
  const entities = [];
  const stack = []; // { key, type, offset, extra }

  const pushEntity = (type, offset, length, extra = {}) => {
    if (length > 0) entities.push({ type, offset, length, ...extra });
  };
  const open = (key, type, extra = {}) => stack.push({ key, type, offset: text.length, extra });
  const close = key => {
    const index = stack.map(item => item.key).lastIndexOf(key);
    if (index < 0) return false;
    const [item] = stack.splice(index, 1);
    pushEntity(item.type, item.offset, text.length - item.offset, item.extra);
    return true;
  };
  const isOpen = key => stack.some(item => item.key === key);
  const inCode = () => stack.some(item => item.type === 'code' || item.type === 'pre');

  const insertReplacement = value => {
    const replacement = typeof value === 'string' ? { text: value } : (value ?? {});
    const chunk = String(replacement.text ?? '');
    const base = text.length;
    text += chunk;
    for (const entity of replacement.entities ?? []) {
      if (!entity || !Number.isInteger(entity.offset) || !Number.isInteger(entity.length)) continue;
      if (entity.offset < 0 || entity.length <= 0 || entity.offset + entity.length > chunk.length) continue;
      const { offset, length, ...rest } = entity;
      entities.push({ ...rest, offset: base + offset, length });
    }
  };

  let i = 0;
  while (i < input.length) {
    const rest = input.slice(i);

    // Variable de plantilla {nombre}
    const variable = rest.match(/^\{([a-z_]+)\}/i);
    if (variable && Object.prototype.hasOwnProperty.call(replacements, variable[1].toLowerCase())) {
      insertReplacement(replacements[variable[1].toLowerCase()]);
      i += variable[0].length;
      continue;
    }

    // Dentro de código/pre todo es literal salvo el cierre.
    if (inCode()) {
      if (rest.startsWith('```') && isOpen('md:pre')) { close('md:pre'); i += 3; continue; }
      if (rest.startsWith('`') && isOpen('md:code')) { close('md:code'); i += 1; continue; }
      const htmlClose = rest.match(/^<\/(code|pre)\s*>/i);
      if (htmlClose && close('html:' + htmlClose[1].toLowerCase())) { i += htmlClose[0].length; continue; }
      text += input[i]; i += 1; continue;
    }

    // Bloque contraído / cita Markdown: líneas con > (o **>) y || al final
    // de la última línea para que sea expandable, como en Telegram.
    const atLineStart = i === 0 || input[i - 1] === '\n';
    if (atLineStart && /^(?:\*\*)?>[ \t]?/.test(rest)) {
      const lines = [];
      let expandable = false;
      let cursor = i;
      while (cursor < input.length) {
        const lineEnd = input.indexOf('\n', cursor);
        const line = input.slice(cursor, lineEnd < 0 ? input.length : lineEnd);
        const match = line.match(/^(\*\*)?>[ \t]?(.*)$/);
        if (!match) break;
        if (match[1]) expandable = true;
        let content = match[2];
        if (content.endsWith('||')) { expandable = true; content = content.slice(0, -2); }
        lines.push(content);
        cursor = lineEnd < 0 ? input.length : lineEnd + 1;
        if (lineEnd < 0) break;
      }
      const inner = renderAutoFormat(lines.join('\n'), replacements);
      const base = text.length;
      text += inner.text;
      for (const entity of inner.entities) entities.push({ ...entity, offset: base + entity.offset });
      pushEntity(expandable ? 'expandable_blockquote' : 'blockquote', base, inner.text.length);
      i = cursor > i && cursor <= input.length && input[cursor - 1] === '\n' ? cursor - 1 : cursor;
      continue;
    }

    // HTML
    const html = rest.match(/^<(\/?)([a-z][a-z0-9-]*)\b([^>]*)>/i);
    if (html) {
      const [, slash, rawTag, attrs] = html;
      const tag = rawTag.toLowerCase();
      if (tag === 'br' && !slash) { text += '\n'; i += html[0].length; continue; }
      if (tag === 'tg-emoji') {
        if (!slash) {
          const id = attrs.match(/emoji-id\s*=\s*["']?(\d+)["']?/i)?.[1];
          if (id) open('html:tg-emoji', 'custom_emoji', { custom_emoji_id: id });
        } else close('html:tg-emoji');
        i += html[0].length; continue;
      }
      if (tag === 'a') {
        if (!slash) {
          const href = decodeHtmlEntities(attrs.match(/href\s*=\s*["']([^"']+)["']/i)?.[1] ?? '');
          if (/^(?:https?:\/\/|tg:\/\/)/i.test(href)) open('html:a', 'text_link', { url: href });
        } else close('html:a');
        i += html[0].length; continue;
      }
      if (tag === 'span' && /tg-spoiler/i.test(attrs)) {
        if (!slash) open('html:span-spoiler', 'spoiler'); else close('html:span-spoiler');
        i += html[0].length; continue;
      }
      if (HTML_TAGS[tag]) {
        if (!slash) {
          let type = HTML_TAGS[tag];
          const extra = {};
          if (tag === 'blockquote' && /\bexpandable\b/i.test(attrs)) type = 'expandable_blockquote';
          if (tag === 'pre') {
            const language = attrs.match(/language\s*=\s*["']([\w+-]+)["']/i)?.[1];
            if (language) extra.language = language;
          }
          open('html:' + tag, type, extra);
        } else close('html:' + tag);
        i += html[0].length; continue;
      }
      // Etiqueta desconocida: se deja como texto literal.
      text += input[i]; i += 1; continue;
    }

    // Entidades HTML sueltas (&amp; &lt; ...)
    const htmlEntity = rest.match(/^&(?:#x[0-9a-f]+|#\d+|amp|lt|gt|quot);/i);
    if (htmlEntity) { text += decodeHtmlEntities(htmlEntity[0]); i += htmlEntity[0].length; continue; }

    // Escape MarkdownV2: \* \_ \| etc. quedan literales.
    if (input[i] === '\\' && i + 1 < input.length && /[_*[\]()~`>#+=|{}.!\\-]/.test(input[i + 1])) {
      text += input[i + 1]; i += 2; continue;
    }

    // Pre / código Markdown
    if (rest.startsWith('```')) {
      const language = rest.match(/^```([\w+-]*)\n?/)?.[1];
      open('md:pre', 'pre', language ? { language } : {});
      i += 3 + (language?.length ?? 0) + (input[i + 3 + (language?.length ?? 0)] === '\n' ? 1 : 0);
      continue;
    }
    if (input[i] === '`') { open('md:code', 'code'); i += 1; continue; }

    // Enlace Markdown [texto](url) — el texto puede llevar más formato.
    // Un [ sin ](url) después es texto normal ([1], [nota]) y se conserva.
    if (input[i] === '[' && /^\[[^\]\n]*\]\([^)\s]+\)/.test(rest)) {
      open('md:link', 'text_link', { url: '' }); i += 1; continue;
    }
    if (rest.startsWith('](') && isOpen('md:link')) {
      const end = input.indexOf(')', i + 2);
      if (end > i + 2) {
        const url = input.slice(i + 2, end).trim();
        const item = stack[stack.map(entry => entry.key).lastIndexOf('md:link')];
        if (/^(?:https?:\/\/|tg:\/\/)/i.test(url)) {
          item.extra = { url };
          close('md:link');
        } else {
          stack.splice(stack.indexOf(item), 1);
        }
        i = end + 1; continue;
      }
    }

    // Delimitadores Markdown / MarkdownV2 mezclados.
    const delimiters = [
      ['**', 'bold'], ['__', 'underline'], ['~~', 'strikethrough'], ['||', 'spoiler'],
      ['*', 'bold'], ['_', 'italic'], ['~', 'strikethrough'],
    ];
    let handled = false;
    for (const [marker, type] of delimiters) {
      if (!rest.startsWith(marker)) continue;
      const key = 'md:' + marker;
      const before = text.slice(-1);
      const after = input[i + marker.length] ?? '';
      if (isOpen(key)) {
        if (before && !/\s/.test(before)) { close(key); i += marker.length; handled = true; }
      } else if (after && !/\s/.test(after) && !(marker.includes('_') && /[\p{L}\p{N}]/u.test(before))) {
        // Evita abrir en snake_case o multiplicaciones sueltas sin cierre:
        // solo abre si existe un cierre más adelante en la misma línea/bloque.
        const closingAt = input.indexOf(marker, i + marker.length);
        if (closingAt > i + marker.length) { open(key, type); i += marker.length; handled = true; }
      }
      if (handled) break;
      // Marcador sin pareja: literal, pero consume solo este marcador.
      text += marker; i += marker.length; handled = true; break;
    }
    if (handled) continue;

    // URL desnuda: entity url explícita (con entities, Telegram no siempre la detecta).
    const bareUrl = rest.match(/^(?:https?:\/\/|t\.me\/)[^\s<>()[\]]+/i);
    if (bareUrl && (i === 0 || /[\s(]/.test(input[i - 1]))) {
      const url = bareUrl[0].replace(/[.,;:!?]+$/, '');
      pushEntity('url', text.length, url.length);
      text += url; i += url.length; continue;
    }

    text += input[i]; i += 1;
  }

  // Cierra lo que quedó abierto (formato sin cerrar no rompe el envío).
  while (stack.length) {
    const item = stack.pop();
    if (item.type === 'text_link' && !item.extra.url) continue;
    pushEntity(item.type, item.offset, text.length - item.offset, item.extra);
  }

  return { text, entities: cleanEntities(entities, text.length) };
}

export function isAutoFormat(format) {
  return String(format ?? '').toUpperCase() === 'AUTO';
}

// AUTO con JSON RichMessage sigue siendo RichMessage; el resto es mixto.
export function autoIsRichMessage(body = '') {
  try {
    const parsed = JSON.parse(String(body ?? ''));
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && (typeof parsed.html === 'string' || typeof parsed.markdown === 'string' || Array.isArray(parsed.blocks)));
  } catch { return false; }
}
