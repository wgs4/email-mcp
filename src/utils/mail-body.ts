/**
 * MIME body parts for a composed message.
 *
 * Plain mail is one text/plain part. HTML mail is always multipart/alternative:
 * the HTML part plus a text/plain fallback, so a client that will not render
 * HTML still has something to show. An explicit `textBody` replaces the
 * generated fallback. `""` counts as omitted — an empty fallback is useless.
 * Supplying `textBody` when `html` is false is an error.
 *
 * The generated fallback is mail-specific. `stripHtml` (used when *reading*
 * mail) drops `<img alt>` and `<a href>`, and an empty string makes
 * MailComposer omit the text part entirely, so the message goes out HTML-only.
 */

import { stripHtml } from './body-format.js';

/** Used when the HTML has no extractable words, alt text, or link URLs. */
const HTML_ONLY_NOTICE =
  'This message is in HTML format. Please view it in an HTML-capable email client.';

/** Same entity set as `stripHtml`, so a href/alt comparison matches the visible text. */
function decodeBasicEntities(value: string): string {
  return value
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function attributeValue(attrs: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, 'i').exec(
    attrs,
  );
  if (!match) return undefined;
  return match[1] ?? match[2] ?? match[3];
}

/** `<img alt="Invoice">` becomes the alt text. A missing alt contributes nothing. */
function rewriteImages(html: string): string {
  return html.replace(/<img\b([^>]*)>/gi, (_tag, attrs: string) => {
    const alt = attributeValue(attrs, 'alt');
    return alt?.trim() ? alt : '';
  });
}

/**
 * `<a href="url">text</a>` becomes `text (url)` when the destination is not
 * already the visible text. The inner markup is left for `stripHtml`.
 */
function rewriteAnchors(html: string): string {
  return html.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_tag, attrs: string, inner: string) => {
    const href = attributeValue(attrs, 'href');
    if (href === undefined) return inner;

    const visible = stripHtml(inner);
    const hrefDecoded = decodeBasicEntities(href).trim();
    if (!visible) return href;
    if (visible === href.trim() || visible === hrefDecoded) return inner;
    return `${inner} (${href})`;
  });
}

/**
 * Plain text for an HTML body. Link URLs and image alt text survive; the
 * remaining markup is stripped the same way `stripHtml` strips it. Never
 * returns empty or whitespace — MailComposer drops an empty text part.
 */
function htmlToPlainText(html: string): string {
  const withoutEmbedded = html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');
  const text = stripHtml(rewriteAnchors(rewriteImages(withoutEmbedded)));
  return text.trim() ? text : HTML_ONLY_NOTICE;
}

// eslint-disable-next-line import-x/prefer-default-export -- named export keeps call sites self-documenting (`buildBodyParts(body, html, textBody)`)
export function buildBodyParts(
  body: string,
  html: boolean,
  textBody?: string,
): { text?: string; html?: string } {
  if (!html) {
    // `""` is supplied, not omitted. Only undefined means "no text_body".
    if (textBody !== undefined) {
      throw new Error('text_body is only valid with html=true');
    }
    return { text: body };
  }

  // `??` would keep `""` and emit an empty text/plain part. Treat that as
  // "not provided" and generate the fallback instead.
  const text = textBody === undefined || textBody === '' ? htmlToPlainText(body) : textBody;
  return { html: body, text };
}
