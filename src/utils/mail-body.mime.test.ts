/**
 * buildBodyParts → real MIME output.
 *
 * Unit tests prove the helper returns the right keys; these compile an actual
 * nodemailer message exactly as SmtpService.sendEmail does and check the wire
 * shape. MailComposer must choose multipart/alternative (text/plain first,
 * text/html second) for HTML mail, and multipart/mixed wrapping the
 * alternative when an attachment is present. Plain mail stays text/plain.
 */

import MailComposer from 'nodemailer/lib/mail-composer/index.js';

import { buildBodyParts } from './mail-body.js';

const BASE_MESSAGE = {
  from: 'sender@example.com',
  to: 'recipient@example.com',
  subject: 'HTML with a plain-text fallback',
};

const HTML_BODY = '<p>Hello <strong>world</strong></p>';

type MailOptions = ConstructorParameters<typeof MailComposer>[0];

async function compileMessage(options: MailOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    new MailComposer(options).compile().build((err: Error | null, buf: Buffer) => {
      if (err) reject(err);
      else resolve(buf.toString('utf-8'));
    });
  });
}

/** RFC 5322 headers end at the first blank line; skip the MIME body tree. */
function topLevelHeaders(raw: string): string {
  return raw.split(/\r?\n\r?\n/, 1)[0];
}

/** Asserts the alternative body has text/plain before text/html. */
function assertAlternativeOrdering(raw: string): void {
  const alternativeAt = raw.search(/Content-Type:\s*multipart\/alternative/i);
  const textAt = raw.search(/Content-Type:\s*text\/plain/i);
  const htmlAt = raw.search(/Content-Type:\s*text\/html/i);

  expect(alternativeAt).toBeGreaterThanOrEqual(0);
  expect(textAt).toBeGreaterThan(alternativeAt);
  expect(htmlAt).toBeGreaterThan(textAt);
}

/** Body of the first non-attachment text/plain part. */
function plainPartBody(raw: string): string {
  const chunks = raw.split(/\r?\n--/);
  const part = chunks.find((chunk) => {
    const headerEnd = chunk.search(/\r?\n\r?\n/);
    if (headerEnd < 0) return false;
    const headers = chunk.slice(0, headerEnd);
    return (
      /content-type:\s*text\/plain/i.test(headers) &&
      !/content-disposition:\s*attachment/i.test(headers)
    );
  });
  if (!part) return '';
  const headerEnd = part.search(/\r?\n\r?\n/);
  return part
    .slice(headerEnd)
    .replace(/^\r?\n\r?\n/, '')
    .replace(/\r?\n$/, '')
    .trim();
}

describe('buildBodyParts MIME shape', () => {
  it('emits multipart/alternative with text/plain before text/html', async () => {
    const raw = await compileMessage({
      ...BASE_MESSAGE,
      ...buildBodyParts(HTML_BODY, true),
    });

    expect(topLevelHeaders(raw)).toMatch(/Content-Type:\s*multipart\/alternative/i);
    expect(topLevelHeaders(raw)).not.toMatch(/multipart\/mixed/i);
    assertAlternativeOrdering(raw);
    expect(raw).toContain('Hello world');
  });

  it('puts an explicit textBody in the text/plain part', async () => {
    const raw = await compileMessage({
      ...BASE_MESSAGE,
      ...buildBodyParts(HTML_BODY, true, 'CUSTOM PLAIN FALLBACK'),
    });

    assertAlternativeOrdering(raw);
    expect(raw).toContain('CUSTOM PLAIN FALLBACK');
  });

  it('wraps multipart/alternative in multipart/mixed when an attachment is present', async () => {
    const raw = await compileMessage({
      ...BASE_MESSAGE,
      ...buildBodyParts(HTML_BODY, true),
      attachments: [{ filename: 'note.txt', content: Buffer.from('attached bytes') }],
    });

    const top = topLevelHeaders(raw);
    expect(top).toMatch(/Content-Type:\s*multipart\/mixed/i);
    expect(top).not.toMatch(/multipart\/alternative/i);
    expect(raw).toMatch(/Content-Type:\s*multipart\/alternative/i);
    expect(raw.search(/Content-Type:\s*multipart\/alternative/i)).toBeGreaterThan(
      raw.search(/Content-Type:\s*multipart\/mixed/i),
    );
    assertAlternativeOrdering(raw);
    expect(raw).toMatch(/Content-Disposition:\s*attachment/i);
    expect(raw).toContain('note.txt');
  });

  it('emits multipart/alternative for image-only HTML, with and without an attachment', async () => {
    const imageOnly = '<img src="cid:invoice" alt="Invoice">';

    const bare = await compileMessage({
      ...BASE_MESSAGE,
      ...buildBodyParts(imageOnly, true),
    });

    expect(topLevelHeaders(bare)).toMatch(/Content-Type:\s*multipart\/alternative/i);
    expect(topLevelHeaders(bare)).not.toMatch(/multipart\/mixed/i);
    assertAlternativeOrdering(bare);
    expect(plainPartBody(bare)).toContain('Invoice');
    expect(plainPartBody(bare)).not.toBe('');

    const withAttachment = await compileMessage({
      ...BASE_MESSAGE,
      ...buildBodyParts(imageOnly, true),
      attachments: [
        {
          filename: 'invoice.pdf',
          content: Buffer.from('%PDF-1.4'),
          contentType: 'application/pdf',
        },
      ],
    });

    const top = topLevelHeaders(withAttachment);
    expect(top).toMatch(/Content-Type:\s*multipart\/mixed/i);
    expect(top).not.toMatch(/multipart\/alternative/i);
    expect(withAttachment).toMatch(/Content-Type:\s*multipart\/alternative/i);
    assertAlternativeOrdering(withAttachment);
    expect(plainPartBody(withAttachment)).toContain('Invoice');
    expect(withAttachment).toContain('invoice.pdf');
  });

  it('keeps an anchor URL in the text/plain part', async () => {
    const raw = await compileMessage({
      ...BASE_MESSAGE,
      ...buildBodyParts('<p>See <a href="https://example.com/invoice">the invoice</a>.</p>', true),
    });

    assertAlternativeOrdering(raw);
    expect(plainPartBody(raw)).toContain('the invoice (https://example.com/invoice)');
  });

  it('keeps a plain message as text/plain, not multipart/alternative', async () => {
    const raw = await compileMessage({
      ...BASE_MESSAGE,
      ...buildBodyParts('Hello world', false),
    });

    const top = topLevelHeaders(raw);
    expect(top).toMatch(/Content-Type:\s*text\/plain/i);
    expect(top).not.toMatch(/multipart\//i);
    expect(raw).not.toMatch(/multipart\/alternative/i);
    expect(raw).not.toMatch(/Content-Type:\s*text\/html/i);
  });
});
