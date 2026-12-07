/**
 * MIME body parts for a composed message.
 *
 * Plain mail is one text/plain part. HTML mail is always multipart/alternative:
 * the HTML part plus a text/plain fallback, so a client that will not render
 * HTML still has something to show. An explicit `textBody` replaces the
 * fallback `stripHtml` would generate. `""` counts as omitted — an empty
 * fallback is useless. Supplying `textBody` when `html` is false is an error.
 */

import { stripHtml } from './body-format.js';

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
  const text = textBody === undefined || textBody === '' ? stripHtml(body) : textBody;
  return { html: body, text };
}
