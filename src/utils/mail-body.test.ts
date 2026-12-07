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
  });
});
