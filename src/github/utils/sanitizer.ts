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
  return content;
}

function findMatchingBracket(content: string, start: number): number {
  let depth = 1;
  for (let i = start + 1; i < content.length; i++) {
    const ch = content[i];
    if (ch === "\\" && i + 1 < content.length) {
      i++;
      continue;
    }
    if (ch === "[") {
      depth++;
    } else if (ch === "]") {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

export function stripMarkdownImageAltText(content: string): string {
  let result = "";
  let i = 0;

  while (i < content.length) {
    if (content[i] === "!" && content[i + 1] === "[") {
      const closeBracket = findMatchingBracket(content, i + 1);
      if (closeBracket !== -1) {
        const next = content[closeBracket + 1];
        // Inline images: ![alt](url) -> ![](url)
        if (next === "(") {
          result += "![](";
          i = closeBracket + 2;
          continue;
        }
        // Reference-style images: ![alt][ref] -> ![][ref] (keep the label, drop
        // the alt text, which is otherwise a hidden-instruction channel just
        // like the inline form above).
        if (next === "[") {
          const refClose = findMatchingBracket(content, closeBracket + 1);
          if (refClose !== -1) {
            result += "![]" + content.slice(closeBracket + 1, refClose + 1);
            i = refClose + 1;
            continue;
          }
        }
      }
    }
    result += content[i];
    i++;
  }

  return result;
}

export function stripMarkdownLinkTitles(content: string): string {
  let result = "";
  let i = 0;

  while (i < content.length) {
    if (content[i] === "[") {
      const closeBracket = findMatchingBracket(content, i);
      if (closeBracket !== -1 && content[closeBracket + 1] === "(") {
        let j = closeBracket + 2;
        let parenDepth = 1;
        let stripped = false;

        while (j < content.length) {
          const ch = content[j];
          if (ch === "\\" && j + 1 < content.length) {
            j += 2;
            continue;
          }
          if (ch === "(") {
            parenDepth++;
            j++;
            continue;
          }
          if (ch === ")") {
            parenDepth--;
            if (parenDepth === 0) {
              break;
            }
            j++;
            continue;
          }
          if (/\s/.test(ch) && parenDepth === 1) {
            const urlEnd = j;
            while (j < content.length && /\s/.test(content[j])) {
              j++;
            }
            const quote = content[j];
            if (quote === '"' || quote === "'") {
              let k = j + 1;
              while (k < content.length) {
                if (content[k] === "\\" && k + 1 < content.length) {
                  k += 2;
                  continue;
                }
                if (content[k] === quote) {
                  break;
                }
                k++;
              }
              if (k < content.length && content[k] === quote) {
                let after = k + 1;
                while (after < content.length && /\s/.test(content[after])) {
                  after++;
                }
                if (content[after] === ")") {
                  result += content.slice(i, urlEnd) + ")";
                  i = after + 1;
                  stripped = true;
                }
              }
            }
            break;
          }
          j++;
        }

        if (stripped) {
          continue;
        }
      }
    }
    result += content[i];
    i++;
  }

  return result;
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

export function normalizeHtmlEntities(content: string): string {
  content = content.replace(/&#(\d+);/g, (_, dec) => {
    const num = parseInt(dec, 10);
    if (num >= 32 && num <= 126) {
      return String.fromCharCode(num);
    }
    return "";
  });
  content = content.replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
    const num = parseInt(hex, 16);
    if (num >= 32 && num <= 126) {
      return String.fromCharCode(num);
    }
    return "";
  });
  return content;
}

export function sanitizeContent(content: string): string {
  content = stripHtmlComments(content);
  content = stripInvisibleCharacters(content);
  content = stripMarkdownImageAltText(content);
  content = stripMarkdownLinkTitles(content);
  content = stripHiddenAttributes(content);
  content = normalizeHtmlEntities(content);
  content = redactGitHubTokens(content);
  return content;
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
  content = content.replace(
    /sk-ant-[A-Za-z0-9_-]{20,}/g,
    "[REDACTED_ANTHROPIC_KEY]",
  );

  // AWS access key ids: AKIA/ASIA followed by 16 uppercase alphanumerics. All
  // uppercase alphanumeric, so keep a leading boundary to avoid matching inside
  // larger blobs; also treat a JSON escape or ANSI color code as a boundary.
  content = content.replace(
    /(?:\b|(?<=\\(?:[nrtbf"\\/]|u[0-9a-fA-F]{4}))|(?<=\[[0-9;]*m))(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
    "[REDACTED_AWS_KEY_ID]",
  );

  // Private keys in PEM or OpenSSH format. What is between the header and the footer has
  // to be mostly base64, because text that only mentions them is no secret.
  content = content.replace(
    /-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----((?:(?!-----BEGIN )[\s\S]){1,20000}?)-----END (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----/g,
    (text, body: string) => {
      const lines = body.match(/[A-Za-z0-9+/=]{32,}/g) ?? [];
      const isKey = lines.join("").length > body.length * 0.3;
      return isKey ? "[REDACTED_PRIVATE_KEY]" : text;
    },
  );
  // One that was cut short, as far as there are lines of base64
  content = content.replace(
    /-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----(?:[^A-Za-z0-9+/=]{0,40}(?:\d{1,6}[^A-Za-z0-9+/=]{1,10})?[A-Za-z0-9+/=]{16,})+/g,
    "[REDACTED_PRIVATE_KEY]",
  );

  // Slack tokens: xoxb-, xoxp-, xoxa-, xoxs-, xoxr-
  content = content.replace(
    /xox[abpsr]-[A-Za-z0-9-]{10,}/g,
    "[REDACTED_SLACK_TOKEN]",
  );

  // JWT-shaped strings: three base64url segments, the first two starting
  // with eyJ (base64 of `{"`).
  content = content.replace(
    /eyJ[A-Za-z0-9_-]{10,2000}\.eyJ[A-Za-z0-9_-]{10,4000}\.[A-Za-z0-9_-]{10,2000}\b/g,
    "[REDACTED_JWT]",
  );

  return content;
}

export function redactGitHubTokens(content: string): string {
  // GitHub Personal Access Tokens (classic): ghp_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX (40 chars)
  content = content.replace(
    /ghp_[A-Za-z0-9]{36}\b/g,
    "[REDACTED_GITHUB_TOKEN]",
  );

  // GitHub OAuth tokens: gho_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX (40 chars)
  content = content.replace(
    /gho_[A-Za-z0-9]{36}\b/g,
    "[REDACTED_GITHUB_TOKEN]",
  );

  // GitHub user-to-server tokens: ghu_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX (40 chars)
  content = content.replace(
    /ghu_[A-Za-z0-9]{36}\b/g,
    "[REDACTED_GITHUB_TOKEN]",
  );

  // GitHub installation tokens: ghs_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX (40 chars)
  content = content.replace(
    /ghs_[A-Za-z0-9]{36}\b/g,
    "[REDACTED_GITHUB_TOKEN]",
  );

  // Stateless GitHub installation tokens: ghs_, the app's ID, and a JWT
  content = content.replace(
    /ghs_[A-Za-z0-9]{1,40}_eyJ[A-Za-z0-9_-]{10,2000}(?:\.[A-Za-z0-9_-]{1,4000}){0,2}/g,
    "[REDACTED_GITHUB_TOKEN]",
  );

  // GitHub refresh tokens: ghr_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX (40 chars)
  content = content.replace(
    /ghr_[A-Za-z0-9]{36}\b/g,
    "[REDACTED_GITHUB_TOKEN]",
  );

  // GitHub fine-grained personal access tokens: github_pat_XXXXXXXXXX (up to 255 chars)
  content = content.replace(
    /github_pat_[A-Za-z0-9_]{11,221}\b/g,
    "[REDACTED_GITHUB_TOKEN]",
  );

  return content;
}

export const stripHtmlComments = (content: string) =>
  content.replace(/<!--[\s\S]*?-->/g, "");
