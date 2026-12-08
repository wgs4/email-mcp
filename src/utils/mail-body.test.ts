/**
 * buildBodyParts — body-part selection for outbound mail.
 *
 * Plain sends keep a single text part. HTML sends always carry a text/plain
 * alternative so MailComposer can emit multipart/alternative. An explicit
 * textBody wins over the generated fallback; an empty string means "not
 * provided" because an empty fallback is useless. Supplying textBody for a
 * plain-text send is a caller bug and must fail with the documented message.
 */

import { stripHtml } from './body-format.js';
import { buildBodyParts } from './mail-body.js';

describe('buildBodyParts', () => {
  describe('plain text (html=false)', () => {
    it('returns only the text part', () => {
      expect(buildBodyParts('Hello world', false)).toEqual({ text: 'Hello world' });
    });

    it('does not invent an html part from angle brackets in plain text', () => {
      const body = '<p>literal angle brackets, not markup</p>';

      const parts = buildBodyParts(body, false);

      expect(parts).not.toHaveProperty('html');
      expect(parts.text).toBe(body);
    });

    it('accepts an omitted textBody but throws for an explicit one', () => {
      expect(buildBodyParts('Hello', false, undefined)).toEqual({ text: 'Hello' });

      expect(() => buildBodyParts('Hello', false, 'fallback')).toThrowError(
        /^text_body is only valid with html=true$/,
      );
      // '' is supplied, not omitted — the same html=false guard applies.
      expect(() => buildBodyParts('Hello', false, '')).toThrowError(
        /^text_body is only valid with html=true$/,
      );
    });
  });

  describe('html (html=true)', () => {
    it('auto-generates a plain-text alternative via stripHtml', () => {
      const body = '<p>Hello <strong>visible</strong> words &amp; more</p>';

      const parts = buildBodyParts(body, true);

      expect(parts.html).toBe(body);
      expect(parts.text).toBe(stripHtml(body));
      expect(parts.text).toContain('Hello visible words & more');
      expect(parts.text).not.toMatch(/<[^>]+>/);
    });

    it('uses an explicit textBody instead of the generated fallback', () => {
      expect(buildBodyParts('<p>HTML body</p>', true, 'Plain fallback')).toEqual({
        html: '<p>HTML body</p>',
        text: 'Plain fallback',
      });
    });

    it('treats an empty textBody as not provided and auto-generates', () => {
      const body = '<p>Hello</p>';

      const parts = buildBodyParts(body, true, '');

      expect(parts.html).toBe(body);
      expect(parts.text).toBe(stripHtml(body));
      expect(parts.text).not.toBe('');
    });

    it('throws the exact error when textBody is supplied with html=false', () => {
      expect(() => buildBodyParts('<p>Hello</p>', false, 'Plain fallback')).toThrowError(
        /^text_body is only valid with html=true$/,
      );
    });

    it('keeps an image alt and a link URL in the generated text part', () => {
      const imageOnly = '<img src="cid:invoice" alt="Invoice">';
      const imageParts = buildBodyParts(imageOnly, true);

      expect(imageParts.text).toBe('Invoice');
      expect(imageParts.text?.trim()).not.toBe('');

      const linked = '<p>See <a href="https://example.com/invoice">the invoice</a>.</p>';
      const linkedParts = buildBodyParts(linked, true);

      expect(linkedParts.text).toContain('the invoice [https://example.com/invoice]');
      expect(linkedParts.text).not.toMatch(/<[^>]+>/);
    });

    it('does not repeat a link whose visible text is already the URL', () => {
      const body = '<a href="https://example.com/invoice">https://example.com/invoice</a>';

      expect(buildBodyParts(body, true).text).toBe('https://example.com/invoice');
    });

    it('keeps the original case of a heading and of a URL inside one', () => {
      const url = 'https://example.com/pay/AbC?token=xYz';
      const linked = `<h2><a href="${url}">${url}</a></h2>`;

      expect(buildBodyParts(linked, true).text).toBe(url);
      expect(buildBodyParts('<h1>Title</h1>', true).text).toBe('Title');
    });

    it('tracks alt text inside a link so the href is not glued on twice', () => {
      const sameAsHref =
        '<a href="https://example.com/pay"><img alt="https://example.com/pay"></a>';
      expect(buildBodyParts(sameAsHref, true).text).toBe('https://example.com/pay');

      const labeled = '<a href="https://example.com/pay"><img alt="Pay invoice"></a>';
      expect(buildBodyParts(labeled, true).text).toBe('Pay invoice [https://example.com/pay]');
    });

    it('uses a readable notice when the HTML has no extractable text', () => {
      expect(buildBodyParts('<img src="cid:invoice">', true).text).toBe(
        'This message is in HTML format. Please view it in an HTML-capable email client.',
      );
      expect(buildBodyParts('<p>   </p>', true).text).toBe(
        'This message is in HTML format. Please view it in an HTML-capable email client.',
      );
    });

    it('converts a long run of unclosed anchors in well under a second', () => {
      const html = '<a>'.repeat(64_000);
      const started = performance.now();
      const parts = buildBodyParts(html, true);
      const elapsed = performance.now() - started;

      expect(elapsed).toBeLessThan(1000);
      expect(parts.html).toBe(html);
      const text = parts.text ?? '';
      expect(text.length).toBeGreaterThan(0);
      expect(text.length).toBeLessThan(200);
    });

    it('uses the real href when data-href or a quoted lookalike comes first', () => {
      const cases = [
        '<a data-href="https://preview.example/" href="https://example.com/pay">Pay invoice</a>',
        '<a title="href=&quot;https://evil.example/&quot;" href="https://example.com/pay">Pay invoice</a>',
      ];

      for (const body of cases) {
        const text = buildBodyParts(body, true).text ?? '';
        expect(text).toContain('Pay invoice [https://example.com/pay]');
        expect(text).not.toContain('preview.example');
        expect(text).not.toContain('evil.example');
      }
    });

    it('decodes numeric and named entities in an href before emitting the URL', () => {
      const numeric = '<a href="https://example.com/pay?invoice=42&#38;token=abc">Pay invoice</a>';
      const named = '<a href="https://example.com/pay?invoice=42&amp;token=abc">Pay invoice</a>';
      const decoded = 'https://example.com/pay?invoice=42&token=abc';

      for (const body of [numeric, named]) {
        const text = buildBodyParts(body, true).text ?? '';
        expect(text).toContain(`Pay invoice [${decoded}]`);
        expect(text).not.toContain('&#38;');
        expect(text).not.toContain('#38;');
        expect(text).not.toContain('&amp;');
      }
    });
  });
});
