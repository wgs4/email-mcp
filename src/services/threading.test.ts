import MailComposer from 'nodemailer/lib/mail-composer/index.js';

import { buildThreadHeaders, normalizeMessageId, threadHeadersFromOriginal } from './threading.js';

describe('normalizeMessageId', () => {
  it('wraps a bare id in angle brackets', () => {
    expect(normalizeMessageId('abc@host')).toBe('<abc@host>');
  });

  it('accepts an already-bracketed id and trims surrounding whitespace', () => {
    expect(normalizeMessageId('<abc@host>')).toBe('<abc@host>');
    expect(normalizeMessageId('  abc@host  ')).toBe('<abc@host>');
    expect(normalizeMessageId('  <abc@host>  ')).toBe('<abc@host>');
  });

  it('accepts a normalized id of exactly 997 bytes', () => {
    const bare = `${'a'.repeat(993)}@b`;
    expect(Buffer.byteLength(bare)).toBe(995);
    const normalized = normalizeMessageId(bare);
    expect(normalized).toBe(`<${bare}>`);
    expect(Buffer.byteLength(normalized)).toBe(997);
    expect(Buffer.byteLength(normalizeMessageId(`<${bare}>`))).toBe(997);
  });

  it.each([
    ['', 'empty'],
    ['   ', 'empty'],
    ['<>', 'empty'],
    ['abc@host extra', 'single token'],
    ['abc@host\r\nBcc: evil@x', 'CR/LF'],
    ['abc@host\nBcc: evil@x', 'CR/LF'],
    ['<abc@host>\r\nBcc: evil@x', 'CR/LF'],
    ['<has space@host>', 'single token'],
    ['a@b@c', 'exactly one @'],
    ['@host', 'exactly one @'],
    ['local@', 'exactly one @'],
    ['no-at-sign', 'exactly one @'],
    ['<abc@host', 'angle brackets'],
    ['abc@host>', 'angle brackets'],
    ['<<abc@host>>', 'angle brackets'],
    ['<abc@host> <other@host>', 'single token'],
    ['a\u0000@host', 'NUL'],
    ['a\u001b@host', 'ESC'],
    ['a\u007f@host', 'DEL'],
    ['ü@host', 'Unicode letter'],
  ])('rejects %j', (input) => {
    expect(() => normalizeMessageId(input)).toThrow(/Invalid Message-ID/);
  });

  it('rejects controls and non-ASCII that are not whitespace', () => {
    expect(() => normalizeMessageId('ab\u0000c@host')).toThrow(/printable ASCII/);
    expect(() => normalizeMessageId('<a\u001b@host>')).toThrow(/printable ASCII/);
    expect(() => normalizeMessageId('a\u007f@host')).toThrow(/printable ASCII/);
    expect(() => normalizeMessageId('café@host')).toThrow(/printable ASCII/);
  });

  it('rejects a normalized id of 998 bytes (the fold would be 999)', () => {
    const bare = `${'a'.repeat(994)}@b`;
    expect(Buffer.byteLength(`<${bare}>`)).toBe(998);
    expect(() => normalizeMessageId(bare)).toThrow(/997/);
    expect(() => normalizeMessageId(`<${bare}>`)).toThrow(/997/);
  });

  it('keeps MailComposer header lines within 998 bytes at the 997-byte cap', async () => {
    const inReplyTo = normalizeMessageId(`${'a'.repeat(993)}@b`);
    const other = normalizeMessageId(`${'c'.repeat(993)}@d`);
    expect(Buffer.byteLength(inReplyTo)).toBe(997);
    expect(Buffer.byteLength(other)).toBe(997);

    const raw = await new Promise<Buffer>((resolve, reject) => {
      new MailComposer({
        from: 'Test User <test@example.com>',
        to: 'recipient@example.com',
        subject: 'Boundary',
        text: 'Body',
        inReplyTo,
        references: `${inReplyTo} ${other}`,
      })
        .compile()
        .build((err: Error | null, message: Buffer) => {
          if (err) reject(err);
          else resolve(message);
        });
    });

    const headerEnd = raw.indexOf('\r\n\r\n');
    const header = raw.subarray(0, headerEnd).toString('latin1');
    const lineBytes = header.split('\r\n').map((line) => Buffer.byteLength(line, 'latin1'));

    expect(lineBytes.length).toBeGreaterThan(0);
    expect(Math.max(...lineBytes)).toBeLessThanOrEqual(998);
    // The folded value line is a leading space plus the 997-byte id.
    expect(lineBytes).toContain(998);
    expect(header).toContain(inReplyTo);
    expect(header).toContain(other);
  });
});

describe('buildThreadHeaders', () => {
  it('returns an empty object when neither input is given', () => {
    expect(buildThreadHeaders({})).toEqual({});
  });

  it('uses inReplyTo as the sole References entry when references is omitted', () => {
    expect(buildThreadHeaders({ inReplyTo: 'abc@host' })).toEqual({
      inReplyTo: '<abc@host>',
      references: ['<abc@host>'],
    });
    expect(buildThreadHeaders({ inReplyTo: '<abc@host>' })).toEqual({
      inReplyTo: '<abc@host>',
      references: ['<abc@host>'],
    });
  });

  it('sets In-Reply-To to the last supplied reference when inReplyTo is omitted', () => {
    expect(buildThreadHeaders({ references: ['older@host', '<newer@host>'] })).toEqual({
      inReplyTo: '<newer@host>',
      references: ['<older@host>', '<newer@host>'],
    });
  });

  it('uses the last supplied id even when that id was already kept earlier', () => {
    expect(
      buildThreadHeaders({
        references: ['first@host', 'second@host', 'first@host'],
      }),
    ).toEqual({
      inReplyTo: '<first@host>',
      references: ['<first@host>', '<second@host>'],
    });
  });

  it('keeps both fields as given when both are supplied', () => {
    expect(
      buildThreadHeaders({
        inReplyTo: 'mine@host',
        references: ['older@host'],
      }),
    ).toEqual({
      inReplyTo: '<mine@host>',
      references: ['<older@host>'],
    });
  });

  it('does not back-fill References when the caller passed an empty list', () => {
    expect(buildThreadHeaders({ inReplyTo: 'abc@host', references: [] })).toEqual({
      inReplyTo: '<abc@host>',
    });
    expect(buildThreadHeaders({ references: [] })).toEqual({});
  });

  it('drops case-sensitive duplicates and keeps the first occurrence', () => {
    const refs = ['Abc@Host', '<Abc@Host>', 'abc@host'];
    expect(buildThreadHeaders({ references: refs })).toEqual({
      inReplyTo: '<abc@host>',
      references: ['<Abc@Host>', '<abc@host>'],
    });
    expect(refs).toEqual(['Abc@Host', '<Abc@Host>', 'abc@host']);
  });

  it('accepts 100 references and rejects 101', () => {
    const ids = Array.from({ length: 100 }, (_, i) => `id${i}@host`);
    const headers = buildThreadHeaders({ references: ids });
    expect(headers.references).toHaveLength(100);
    expect(headers.inReplyTo).toBe('<id99@host>');

    expect(() => buildThreadHeaders({ references: [...ids, 'extra@host'] })).toThrow(/100/);
  });

  it('rejects an invalid id before returning partial headers', () => {
    expect(() => buildThreadHeaders({ references: ['ok@host', 'not a valid id'] })).toThrow(
      /Invalid Message-ID/,
    );
    expect(() => buildThreadHeaders({ inReplyTo: 'has space@host' })).toThrow(/Invalid Message-ID/);
  });
});

describe('threadHeadersFromOriginal', () => {
  it('appends the original Message-ID to its references', () => {
    expect(
      threadHeadersFromOriginal({
        messageId: 'new@host',
        references: ['<old@host>'],
      }),
    ).toEqual({
      inReplyTo: '<new@host>',
      references: ['<old@host>', '<new@host>'],
    });
  });

  it('threads a message that has a Message-ID and no references list', () => {
    expect(threadHeadersFromOriginal({ messageId: '<only@host>' })).toEqual({
      inReplyTo: '<only@host>',
      references: ['<only@host>'],
    });
  });

  it('drops empty references and de-dupes, keeping the first occurrence', () => {
    expect(
      threadHeadersFromOriginal({
        messageId: 'mid@host',
        references: ['old@host', '', '  ', 'mid@host', 'old@host', 'newer@host'],
      }),
    ).toEqual({
      inReplyTo: '<mid@host>',
      references: ['<old@host>', '<mid@host>', '<newer@host>'],
    });
  });

  it('fails when the original has no Message-ID', () => {
    expect(() => threadHeadersFromOriginal({})).toThrow(/no Message-ID/);
    expect(() => threadHeadersFromOriginal({ messageId: '' })).toThrow(/no Message-ID/);
    expect(() => threadHeadersFromOriginal({ messageId: '   ' })).toThrow(/no Message-ID/);
    expect(() => threadHeadersFromOriginal({ references: ['old@host'] })).toThrow(/no Message-ID/);
  });

  it('rejects a non-empty but illegal stored id', () => {
    expect(() => threadHeadersFromOriginal({ messageId: 'not-an-id' })).toThrow(
      /Invalid Message-ID/,
    );
    expect(() =>
      threadHeadersFromOriginal({
        messageId: 'ok@host',
        references: ['bad id'],
      }),
    ).toThrow(/Invalid Message-ID/);
  });

  it('rejects a derived References list longer than 100', () => {
    const references = Array.from({ length: 100 }, (_, i) => `m${i}@host`);
    expect(() => threadHeadersFromOriginal({ messageId: 'extra@host', references })).toThrow(/100/);

    const withinCap = [...references.slice(0, 99), 'extra@host'];
    expect(
      threadHeadersFromOriginal({ messageId: 'extra@host', references: withinCap }).references,
    ).toHaveLength(100);
  });
});
