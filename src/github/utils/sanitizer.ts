export function stripInvisibleCharacters(content: string): string {
  content = content.replace(/[\u200B\u200C\u200D\uFEFF]/g, "");
  content = content.replace(
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g,
    "",
  );
  content = content.replace(/\u00AD/g, "");
  content = content.replace(/[\u202A-\u202E\u2066-\u2069]/g, "");
  // Other characters that display as nothing, except U+FE0F, which emoji use.
  content = content.replace(
    /(?!\uFE0F)\p{Default_Ignorable_Code_Point}|[\uFFF9-\uFFFB]/gu,
    "",
  );
  // Controls that join Egyptian hieroglyphs, which display as nothing too.
  content = content.replace(/[\u{13430}-\u{1343F}]/gu, "");
  return content;
}

export function stripMarkdownImageAltText(content: string): string {
  // Inline images: ![alt](url) -> ![](url)
  content = content.replace(/!\[[^\]]*\]\(/g, "![](");
  // Reference-style images: ![alt][ref] -> ![][ref] (keep the label, drop the
  // alt text, which is otherwise a hidden-instruction channel just like the
  // inline form above).
  content = content.replace(/!\[[^\]]*\](\[[^\]]*\])/g, "![]$1");
  return content;
}

export function stripMarkdownLinkTitles(content: string): string {
  content = content.replace(/(\[[^\]]*\]\([^)]+)\s+"[^"]*"/g, "$1");
  content = content.replace(/(\[[^\]]*\]\([^)]+)\s+'[^']*'/g, "$1");
  return content;
}

export function stripHiddenAttributes(content: string): string {
  // Quoted values are matched per quote type so that a value containing the
  // other quote character (e.g. an apostrophe inside a double-quoted value)
  // does not terminate the match early and mangle surrounding content (#1366).
  content = content.replace(/\salt\s*=\s*"[^"]*"/gi, "");
  content = content.replace(/\salt\s*=\s*'[^']*'/gi, "");
  content = content.replace(/\salt\s*=\s*[^\s>]+/gi, "");
  content = content.replace(/\stitle\s*=\s*"[^"]*"/gi, "");
  content = content.replace(/\stitle\s*=\s*'[^']*'/gi, "");
  content = content.replace(/\stitle\s*=\s*[^\s>]+/gi, "");
  content = content.replace(/\saria-label\s*=\s*"[^"]*"/gi, "");
  content = content.replace(/\saria-label\s*=\s*'[^']*'/gi, "");
  content = content.replace(/\saria-label\s*=\s*[^\s>]+/gi, "");
  content = content.replace(/\sdata-[a-zA-Z0-9-]+\s*=\s*"[^"]*"/gi, "");
  content = content.replace(/\sdata-[a-zA-Z0-9-]+\s*=\s*'[^']*'/gi, "");
  content = content.replace(/\sdata-[a-zA-Z0-9-]+\s*=\s*[^\s>]+/gi, "");
  content = content.replace(/\splaceholder\s*=\s*"[^"]*"/gi, "");
  content = content.replace(/\splaceholder\s*=\s*'[^']*'/gi, "");
  content = content.replace(/\splaceholder\s*=\s*[^\s>]+/gi, "");
  return content;
}

// Characters that HTML or Markdown gives a meaning to. GitHub displays one that
// is written as an entity as plain text, so it stays an entity here: decoding
// it would turn displayed text into a comment, a tag or other markup.
const MARKUP_CHARACTER = /[<>&!=`[\]()@#*_~|\\-]/;

export function normalizeHtmlEntities(content: string): string {
  return content.replace(
    /&#(?:(\d+)|[xX]([0-9a-fA-F]+));/g,
    (entity, decimal?: string, hex?: string) => {
      const code = decimal ? parseInt(decimal, 10) : parseInt(hex!, 16);
      const isSurrogate = code >= 0xd800 && code <= 0xdfff;
      // Code points that Unicode never gives to a character.
      const isNoncharacter =
        (code >= 0xfdd0 && code <= 0xfdef) || (code & 0xfffe) === 0xfffe;
      if (code < 32 || code > 0x10ffff || isSurrogate || isNoncharacter) {
        return "";
      }
      const char = String.fromCodePoint(code);
      return MARKUP_CHARACTER.test(char)
        ? entity
        : stripInvisibleCharacters(char);
    },
  );
}

export function sanitizeContent(content: string): string {
  content = stripHtmlComments(content);
  content = stripInvisibleCharacters(content);
  content = stripMarkdownImageAltText(content);
  content = stripMarkdownLinkTitles(content);
  content = stripHiddenAttributes(content);
  content = normalizeHtmlEntities(content);
  // Decoding can complete an attribute's name.
  content = stripHiddenAttributes(content);
  content = redactGitHubTokens(content);
  return content;
}

// Characters that tokens have, where they are written as entities
const NAMED_ENTITIES: Record<string, string> = {
  lowbar: "_",
  UnderBar: "_",
  period: ".",
  sol: "/",
  plus: "+",
  equals: "=",
};
const TOKEN_ENTITY = new RegExp(
  `&(?:#0*(\\d{1,7})|#[xX]0*([0-9a-fA-F]{1,6})|(${Object.keys(NAMED_ENTITIES).join("|")}));`,
  "g",
);

/**
 * Replaces what `pattern` matches, also once the entities in the text are decoded, because
 * GitHub shows a token that is written with them. The rest of the text stays as it is.
 */
function redact(
  content: string,
  pattern: RegExp,
  replacement: string | ((match: string, ...groups: string[]) => string),
): string {
  const replace = (match: RegExpMatchArray): string => {
    const [text, ...groups] = match;
    return typeof replacement === "string"
      ? replacement
      : replacement(text, ...groups);
  };
  // Each entity's place in the decoded text, and how much longer it is than its character
  const entities: { at: number; extra: number }[] = [];
  let removed = 0;
  const decoded = content.replace(
    TOKEN_ENTITY,
    (entity, decimal: string, hex: string, name: string, index: number) => {
      const code = decimal ? Number(decimal) : parseInt(hex, 16);
      if (!name && (code < 32 || code > 126)) return entity;
      const extra = entity.length - 1;
      entities.push({ at: index - removed, extra });
      removed += extra;
      return NAMED_ENTITIES[name] ?? String.fromCharCode(code);
    },
  );
  let next = 0;
  let shift = 0;
  // Where a place in the decoded text is in the content. Only goes forward.
  const inContent = (place: number) => {
    while (entities[next] && entities[next]!.at < place) {
      shift += entities[next++]!.extra;
    }
    return place + shift;
  };
  content = replaceMatches(
    content,
    decoded.matchAll(pattern),
    replace,
    inContent,
  );
  // An entity next to a token can be a letter, which hides the token's end above.
  return entities.length > 0
    ? replaceMatches(content, content.matchAll(pattern), replace)
    : content;
}

function replaceMatches(
  content: string,
  matches: Iterable<RegExpExecArray>,
  replace: (match: RegExpMatchArray) => string,
  inContent = (place: number) => place,
): string {
  let result = "";
  let last = 0;
  for (const match of matches) {
    const replaced = replace(match);
    if (replaced === match[0]) continue;
    result += content.slice(last, inContent(match.index)) + replaced;
    last = inContent(match.index + match[0].length);
  }
  return result + content.slice(last);
}

/**
 * Redact well-known credential formats (GitHub, Anthropic, AWS, Slack, JWTs, private
 * keys)
 * from arbitrary text. Callers don't need to know which vendor a value belongs to.
 *
 * Vendor-prefixed formats are matched without a leading word boundary: the
 * prefix already anchors them, and runtime output frequently puts a word
 * character directly against the value (e.g. an ANSI color code ending in `m`,
 * or a serialized JSON escape such as `\n`).
 */
export function redactSecrets(content: string): string {
  content = redactGitHubTokens(content);

  // Anthropic API keys: sk-ant-...
  content = redact(
    content,
    /sk-ant-[A-Za-z0-9_-]{20,}/g,
    "[REDACTED_ANTHROPIC_KEY]",
  );

  // AWS access key ids: AKIA/ASIA followed by 16 uppercase alphanumerics. All
  // uppercase alphanumeric, so keep a leading boundary to avoid matching inside
  // larger blobs; also treat a JSON escape or ANSI color code as a boundary.
  content = redact(
    content,
    /(?:\b|(?<=\\(?:[nrtbf"\\/]|u[0-9a-fA-F]{4}))|(?<=\[[0-9;]*m))(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
    "[REDACTED_AWS_KEY_ID]",
  );

  // Private keys in PEM or OpenSSH format. What is between the header and the footer has
  // to be mostly base64, because text that only mentions them is no secret.
  content = redact(
    content,
    /-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----((?:(?!-----BEGIN )[\s\S]){1,20000}?)-----END (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----/g,
    (text, body: string) => {
      const lines = body.match(/[A-Za-z0-9+/=]{32,}/g) ?? [];
      const isKey = lines.join("").length > body.length * 0.3;
      return isKey ? "[REDACTED_PRIVATE_KEY]" : text;
    },
  );
  // One that was cut short, as far as there are lines of base64
  content = redact(
    content,
    /-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----(?:[^A-Za-z0-9+/=]{0,40}(?:\d{1,6}[^A-Za-z0-9+/=]{1,10})?[A-Za-z0-9+/=]{16,})+/g,
    "[REDACTED_PRIVATE_KEY]",
  );

  // Slack tokens: xoxb-, xoxp-, xoxa-, xoxs-, xoxr-
  content = redact(
    content,
    /xox[abpsr]-[A-Za-z0-9-]{10,}/g,
    "[REDACTED_SLACK_TOKEN]",
  );

  // JWT-shaped strings: three base64url segments, the first two starting
  // with eyJ (base64 of `{"`).
  content = redact(
    content,
    /eyJ[A-Za-z0-9_-]{10,2000}\.eyJ[A-Za-z0-9_-]{10,4000}\.[A-Za-z0-9_-]{10,2000}\b/g,
    "[REDACTED_JWT]",
  );

  return content;
}

export function redactGitHubTokens(content: string): string {
  // GitHub Personal Access Tokens (classic): ghp_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX (40 chars)
  content = redact(
    content,
    /ghp_[A-Za-z0-9]{36}\b/g,
    "[REDACTED_GITHUB_TOKEN]",
  );

  // GitHub OAuth tokens: gho_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX (40 chars)
  content = redact(
    content,
    /gho_[A-Za-z0-9]{36}\b/g,
    "[REDACTED_GITHUB_TOKEN]",
  );

  // GitHub user-to-server tokens: ghu_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX (40 chars)
  content = redact(
    content,
    /ghu_[A-Za-z0-9]{36}\b/g,
    "[REDACTED_GITHUB_TOKEN]",
  );

  // GitHub installation tokens: ghs_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX (40 chars)
  content = redact(
    content,
    /ghs_[A-Za-z0-9]{36}\b/g,
    "[REDACTED_GITHUB_TOKEN]",
  );

  // Stateless GitHub installation tokens: ghs_, the app's ID, and a JWT
  content = redact(
    content,
    /ghs_[A-Za-z0-9]{1,40}_eyJ[A-Za-z0-9_-]{10,2000}(?:\.[A-Za-z0-9_-]{1,4000}){0,2}/g,
    "[REDACTED_GITHUB_TOKEN]",
  );

  // GitHub refresh tokens: ghr_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX (40 chars)
  content = redact(
    content,
    /ghr_[A-Za-z0-9]{36}\b/g,
    "[REDACTED_GITHUB_TOKEN]",
  );

  // GitHub fine-grained personal access tokens: github_pat_XXXXXXXXXX (up to 255 chars)
  content = redact(
    content,
    /github_pat_[A-Za-z0-9_]{11,221}\b/g,
    "[REDACTED_GITHUB_TOKEN]",
  );

  return content;
}

export const stripHtmlComments = (content: string) =>
  content.replace(/<!--[\s\S]*?-->/g, "");
