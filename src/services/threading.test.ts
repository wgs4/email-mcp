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

  it('accepts a normalized id of exactly 998 characters', () => {
    const bare = `${'a'.repeat(994)}@b`;
    expect(bare.length).toBe(996);
    expect(normalizeMessageId(bare)).toBe(`<${bare}>`);
    expect(normalizeMessageId(`<${bare}>`).length).toBe(998);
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
  ])('rejects %j', (input) => {
    expect(() => normalizeMessageId(input)).toThrow(/Invalid Message-ID/);
  });

  it('rejects an id whose normalized form exceeds 998 characters', () => {
    const bare = `${'a'.repeat(995)}@b`;
    expect(bare.length).toBe(997);
    expect(() => normalizeMessageId(bare)).toThrow(/998/);
    expect(() => normalizeMessageId(`<${bare}>`)).toThrow(/998/);
    expect(() => normalizeMessageId(`${'a'.repeat(997)}@b`)).toThrow(/998/);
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
