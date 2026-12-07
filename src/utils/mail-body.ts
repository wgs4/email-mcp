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
 * Conversion goes through html-to-text, which parses tags instead of matching
 * them with regular expressions.
 */

import type { FormatCallback } from 'html-to-text';
import { compile } from 'html-to-text';

/** Used when the HTML has no extractable words, alt text, or link URLs. */
const HTML_ONLY_NOTICE =
  'This message is in HTML format. Please view it in an HTML-capable email client.';

/**
 * html-to-text walks the DOM recursively. A few thousand nested tags overflow
 * the stack (`"<a>".repeat(64_000)` does, at about depth 4096). 1024 stays
 * under that limit and is deeper than a real message.
 */
const MAX_HTML_DEPTH = 1024;

/**
 * `<img alt="Invoice">` becomes the alt text. A missing alt contributes nothing.
 * `noWordTransform` would hide this text from a parent anchor, which then
 * glues the href on again (`Pay invoicehttps://example.com/pay`).
 */
const formatImageAlt: FormatCallback = (elem, _walk, builder) => {
  const alt = elem.attribs?.alt;
  if (typeof alt !== 'string' || alt.trim() === '') return;
  builder.addInline(alt);
};

const convertHtml = compile({
  wordwrap: 78,
  limits: { maxDepth: MAX_HTML_DEPTH },
  selectors: [
    { selector: 'a', options: { hideLinkHrefIfSameAsText: true } },
    { selector: 'img', format: 'imageAlt' },
    { selector: 'script', format: 'skip' },
    { selector: 'style', format: 'skip' },
    { selector: 'head', format: 'skip' },
    // Default heading and table-header uppercasing rewrites case-sensitive URLs.
    { selector: 'h1', options: { uppercase: false } },
    { selector: 'h2', options: { uppercase: false } },
    { selector: 'h3', options: { uppercase: false } },
    { selector: 'h4', options: { uppercase: false } },
    { selector: 'h5', options: { uppercase: false } },
    { selector: 'h6', options: { uppercase: false } },
    { selector: 'table', options: { uppercaseHeaderCells: false } },
  ],
  formatters: {
    imageAlt: formatImageAlt,
  },
});

/**
 * Plain text for an HTML body. Link URLs are `text [url]` (the URL is omitted
 * when it is already the visible text), images contribute their alt text, and
 * script, style, and head are dropped. Never returns empty or whitespace.
 */
function htmlToPlainText(html: string): string {
  const text = convertHtml(html).trim();
  return text || HTML_ONLY_NOTICE;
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
