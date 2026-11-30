/**
 * Threading headers for send_email.
 *
 * Pure helpers: normalize Message-IDs and decide In-Reply-To / References.
 * No I/O. The tool handler resolves `replyToEmailId` and calls these before
 * any attachment work or SMTP send.
 */

/** RFC 5322 line-length cap. Applied to the normalized `<id>` form. */
const MAX_MESSAGE_ID_LENGTH = 998;

/** Cap on References entries. Reject rather than truncate. */
const MAX_REFERENCES = 100;

/**
 * In-Reply-To / References after normalization.
 * A field is omitted when this send should not emit that header.
 */
export interface ThreadHeaders {
  inReplyTo?: string;
  references?: string[];
}

/**
 * Normalize one Message-ID to `<local@domain>`.
 *
 * Angle brackets are optional: `abc@host` and `<abc@host>` are the same id.
 * After trimming, the id must be a single token (no whitespace, no CR/LF),
 * must not contain `<` or `>` inside the id, and must have exactly one `@`
 * with text on both sides. The normalized form (brackets included) must be
 * at most 998 characters. Anything else throws — this is the header-injection
 * gate, and it runs before a message is sent.
 */
export function normalizeMessageId(id: string): string {
  const trimmed = id.trim();
  if (trimmed.length === 0) {
    throw new Error('Invalid Message-ID: empty');
  }
  if (trimmed.length > MAX_MESSAGE_ID_LENGTH) {
    throw new Error(`Invalid Message-ID: exceeds ${MAX_MESSAGE_ID_LENGTH} characters`);
  }

  const bare = trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1) : trimmed;

  if (bare.length === 0) {
    throw new Error('Invalid Message-ID: empty');
  }
  if (/\s/.test(bare) || bare.includes('<') || bare.includes('>')) {
    throw new Error(
      'Invalid Message-ID: must be a single token with no whitespace, CR/LF, or angle brackets',
    );
  }

  const at = bare.indexOf('@');
  if (at <= 0 || at !== bare.lastIndexOf('@') || at === bare.length - 1) {
    throw new Error('Invalid Message-ID: must contain exactly one @ with text on both sides');
  }

  const normalized = `<${bare}>`;
  if (normalized.length > MAX_MESSAGE_ID_LENGTH) {
    throw new Error(`Invalid Message-ID: exceeds ${MAX_MESSAGE_ID_LENGTH} characters`);
  }
  return normalized;
}

/**
 * De-dupe already-normalized Message-IDs. Case-sensitive; first occurrence wins.
 * Does not mutate `ids`.
 */
function dedupeMessageIds(ids: string[]): string[] {
  return ids.reduce<{ seen: Set<string>; list: string[] }>(
    (acc, messageId) => {
      if (acc.seen.has(messageId)) return acc;
      acc.seen.add(messageId);
      acc.list.push(messageId);
      return acc;
    },
    { seen: new Set<string>(), list: [] },
  ).list;
}

/**
 * Build In-Reply-To and References from the caller's explicit inputs.
 *
 * - Neither input → `{}` (the message stays unthreaded).
 * - `inReplyTo` only → References is that one id.
 * - `references` only → In-Reply-To is the last id the caller supplied
 *   (the message being answered), even when an earlier duplicate was the
 *   one kept in the list.
 * - Both → each is used as given. No extra reference entry is invented.
 *
 * References are normalized, then de-duplicated. Compare is case-sensitive
 * and the first occurrence wins. More than 100 entries throws.
 */
export function buildThreadHeaders(input: {
  inReplyTo?: string;
  references?: string[];
}): ThreadHeaders {
  if (input.inReplyTo === undefined && input.references === undefined) {
    return {};
  }

  const rawReferences = input.references;
  if (rawReferences !== undefined && rawReferences.length > MAX_REFERENCES) {
    throw new Error(`Invalid References: at most ${MAX_REFERENCES} entries`);
  }

  const normalizedInReplyTo =
    input.inReplyTo !== undefined ? normalizeMessageId(input.inReplyTo) : undefined;

  const normalizedReferences =
    rawReferences !== undefined
      ? dedupeMessageIds(rawReferences.map((ref) => normalizeMessageId(ref)))
      : undefined;

  // inReplyTo given, references omitted → References is just that one id.
  if (normalizedInReplyTo !== undefined && rawReferences === undefined) {
    return { inReplyTo: normalizedInReplyTo, references: [normalizedInReplyTo] };
  }

  // references given, inReplyTo omitted → In-Reply-To is the last id supplied.
  if (normalizedInReplyTo === undefined && rawReferences !== undefined) {
    if (rawReferences.length === 0 || normalizedReferences === undefined) {
      return {};
    }
    const lastRaw = rawReferences[rawReferences.length - 1];
    if (lastRaw === undefined) return {};
    return {
      inReplyTo: normalizeMessageId(lastRaw),
      references: normalizedReferences,
    };
  }

  if (normalizedInReplyTo === undefined) return {};

  // Both supplied. An empty references list does not get back-filled.
  if (normalizedReferences === undefined || normalizedReferences.length === 0) {
    return { inReplyTo: normalizedInReplyTo };
  }
  return { inReplyTo: normalizedInReplyTo, references: normalizedReferences };
}

/**
 * Derive threading headers from a message already on the server.
 *
 * `inReplyTo` is the original Message-ID. `references` is the original
 * References list (oldest first) followed by that Message-ID, with blanks
 * dropped, then normalized and de-duplicated (first occurrence wins).
 * Throws when the original has no Message-ID, or when a non-empty id is
 * not a valid Message-ID.
 */
export function threadHeadersFromOriginal(original: {
  messageId?: string;
  references?: string[];
}): { inReplyTo: string; references: string[] } {
  const rawMessageId = original.messageId;
  if (rawMessageId === undefined || rawMessageId.trim().length === 0) {
    throw new Error('Cannot thread reply: original message has no Message-ID');
  }

  // Drop blanks before validation so an empty stored reference is skipped,
  // while a non-empty but illegal one still fails closed. De-dupe before the
  // 100-entry cap so a Message-ID that is already in References does not
  // push a full list over the limit.
  const rawReferences = dedupeMessageIds(
    [...(original.references ?? []), rawMessageId]
      .filter((ref) => ref.trim().length > 0)
      .map((ref) => normalizeMessageId(ref)),
  );

  const headers = buildThreadHeaders({
    inReplyTo: rawMessageId,
    references: rawReferences,
  });

  if (headers.inReplyTo === undefined || headers.references === undefined) {
    throw new Error('Cannot thread reply: original message has no Message-ID');
  }
  return { inReplyTo: headers.inReplyTo, references: headers.references };
}
