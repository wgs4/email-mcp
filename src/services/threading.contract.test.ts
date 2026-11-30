import { buildThreadHeaders, normalizeMessageId, threadHeadersFromOriginal } from './threading.js';

describe('normalizeMessageId', () => {
  it('adds angle brackets to a bare Message-ID', () => {
    expect(normalizeMessageId('abc@example.com')).toBe('<abc@example.com>');
  });

  it('keeps a single pair of angle brackets', () => {
    expect(normalizeMessageId('<abc@example.com>')).toBe('<abc@example.com>');
  });

  it('trims surrounding whitespace before normalizing', () => {
    expect(normalizeMessageId('  <abc@example.com> \t')).toBe('<abc@example.com>');
    expect(normalizeMessageId('\nabc@example.com\r\n')).toBe('<abc@example.com>');
  });

  it('preserves case and allowed id characters', () => {
    expect(normalizeMessageId('<A.b-c_d+tag@Example.COM>')).toBe('<A.b-c_d+tag@Example.COM>');
  });

  it.each([
    ['whitespace inside', 'a b@example.com'],
    ['a tab inside', 'a\tb@example.com'],
    ['a carriage return', 'a\rb@example.com'],
    ['a line feed', 'a\nb@example.com'],
    ['a CRLF header injection', '<abc@example.com>\r\nBcc: evil@example.com'],
    ['a < inside', 'ab<cd@example.com'],
    ['a > inside', 'abc@exa>mple.com'],
    ['nested angle brackets', '<<abc@example.com>>'],
    ['no @', 'abc.example.com'],
    ['two @', 'a@b@example.com'],
    ['an empty local side', '@example.com'],
    ['an empty domain side', 'abc@'],
    ['empty input', ''],
    ['only angle brackets', '<>'],
  ])('rejects %s', (_label, value) => {
    expect(() => normalizeMessageId(value)).toThrow();
  });

  it('rejects a Message-ID longer than 998 characters', () => {
    expect(() => normalizeMessageId(`${'a'.repeat(999)}@example.com`)).toThrow();
  });
});

describe('buildThreadHeaders', () => {
  it('returns {} when no threading input is given', () => {
    expect(buildThreadHeaders({})).toEqual({});
    expect(buildThreadHeaders({ inReplyTo: undefined, references: undefined })).toEqual({});
    expect(buildThreadHeaders({ references: [] })).toEqual({});
  });

  it('derives References from a lone inReplyTo', () => {
    expect(buildThreadHeaders({ inReplyTo: 'abc@example.com' })).toEqual({
      inReplyTo: '<abc@example.com>',
      references: ['<abc@example.com>'],
    });
  });

  it('derives inReplyTo from the last reference when only references are given', () => {
    expect(buildThreadHeaders({ references: ['a@example.com', '<b@example.com>'] })).toEqual({
      inReplyTo: '<b@example.com>',
      references: ['<a@example.com>', '<b@example.com>'],
    });
  });

  it('de-duplicates references after normalization, keeping first-occurrence order', () => {
    expect(
      buildThreadHeaders({
        references: ['b@example.com', '<a@example.com>', '<b@example.com>', 'c@example.com'],
      }),
    ).toEqual({
      inReplyTo: '<c@example.com>',
      references: ['<b@example.com>', '<a@example.com>', '<c@example.com>'],
    });
  });

  it('compares references case-sensitively after normalization', () => {
    expect(buildThreadHeaders({ references: ['<A@example.com>', '<a@example.com>'] })).toEqual({
      inReplyTo: '<a@example.com>',
      references: ['<A@example.com>', '<a@example.com>'],
    });
  });

  it('rejects more than 100 references', () => {
    const references = Array.from({ length: 101 }, (_, i) => `<id${i}@example.com>`);
    expect(() => buildThreadHeaders({ references })).toThrow();
  });

  it('accepts exactly 100 references', () => {
    const references = Array.from({ length: 100 }, (_, i) => `<id${i}@example.com>`);
    expect(buildThreadHeaders({ references }).references).toHaveLength(100);
  });

  it('rejects an invalid inReplyTo', () => {
    expect(() => buildThreadHeaders({ inReplyTo: 'not-a-message-id' })).toThrow();
  });

  it('rejects an invalid entry in references', () => {
    expect(() => buildThreadHeaders({ references: ['a@example.com', 'bad'] })).toThrow();
  });
});

describe('threadHeadersFromOriginal', () => {
  it('uses the original messageId as inReplyTo and the last reference', () => {
    expect(threadHeadersFromOriginal({ messageId: 'm@example.com' })).toEqual({
      inReplyTo: '<m@example.com>',
      references: ['<m@example.com>'],
    });
  });

  it('appends the original messageId to its existing references', () => {
    expect(
      threadHeadersFromOriginal({
        messageId: '<b@example.com>',
        references: ['<a@example.com>'],
      }),
    ).toEqual({
      inReplyTo: '<b@example.com>',
      references: ['<a@example.com>', '<b@example.com>'],
    });
  });

  it('normalizes and de-duplicates existing references, keeping first occurrence', () => {
    expect(
      threadHeadersFromOriginal({
        messageId: '<b@example.com>',
        references: ['a@example.com', '<a@example.com>', 'b@example.com'],
      }),
    ).toEqual({
      inReplyTo: '<b@example.com>',
      references: ['<a@example.com>', '<b@example.com>'],
    });
  });

  it('drops empty reference entries', () => {
    expect(
      threadHeadersFromOriginal({
        messageId: '<b@example.com>',
        references: ['', '<a@example.com>'],
      }),
    ).toEqual({
      inReplyTo: '<b@example.com>',
      references: ['<a@example.com>', '<b@example.com>'],
    });
  });

  it('rejects an original without a messageId', () => {
    expect(() => threadHeadersFromOriginal({})).toThrow(/message-?id/i);
    expect(() => threadHeadersFromOriginal({ references: ['<a@example.com>'] })).toThrow(
      /message-?id/i,
    );
  });
});
