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
  content = stripHiddenMarkup(content);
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

// ---------------------------------------------------------------------------
// Hidden markup (#2147)
//
// GitHub renders issue and PR bodies and comments as GitHub Flavored Markdown
// and then sanitizes the HTML. Several constructs survive in the raw text but
// are never shown to a reader. stripHiddenMarkup removes them so that text a
// reader cannot see does not reach the prompt, while leaving visible text
// alone: fenced code blocks and inline code spans are never touched, and an
// HTML comment opener in the middle of a line (which renders as literal text)
// is kept.
// ---------------------------------------------------------------------------

type Segment = { code: boolean; text: string };

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const BLOCKQUOTE_LINE = /^ {0,3}>/;

// HTML blocks of CommonMark types 2–5. Each one starts at the beginning of a
// line (optionally inside a blockquote) and hides everything up to its
// terminator. If the terminator never comes, the block runs to the end of
// its container: the blockquote, or the whole document.
const HTML_BLOCK_START =
  /^((?: {0,3}>)* {0,3})(<!--|<\?|<!\[CDATA\[|<![A-Za-z])/;
const HTML_BLOCK_END: Record<string, string> = {
  "<!--": "-->",
  "<?": "?>",
  "<![CDATA[": "]]>",
  "<!": ">",
};

function htmlBlockKind(token: string): string {
  if (token === "<!--" || token === "<?" || token === "<![CDATA[") {
    return token;
  }
  return "<!";
}

function closesFence(line: string, fence: string): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return (
    match !== null &&
    match[1]![0] === fence[0] &&
    match[1]!.length >= fence.length
  );
}

/**
 * Split content into fenced code blocks (kept verbatim) and prose, removing
 * HTML blocks (comments, processing instructions, declarations, CDATA) from
 * the prose as GitHub's renderer would hide them.
 */
function splitAndStripHtmlBlocks(content: string): Segment[] {
  const lines = content.split("\n");
  const segments: Segment[] = [];
  const push = (code: boolean, line: string) => {
    const last = segments[segments.length - 1];
    if (last && last.code === code) {
      last.text += "\n" + line;
    } else {
      segments.push({ code, text: line });
    }
  };

  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (fence !== null) {
      push(true, line);
      if (closesFence(line, fence)) fence = null;
      continue;
    }

    const fenceOpen = FENCE_OPEN.exec(line);
    if (fenceOpen) {
      fence = fenceOpen[1]!;
      push(true, line);
      continue;
    }

    const block = HTML_BLOCK_START.exec(line);
    if (!block) {
      push(false, line);
      continue;
    }

    const prefix = block[1]!;
    const terminator = HTML_BLOCK_END[htmlBlockKind(block[2]!)]!;
    const quoted = prefix.includes(">");

    // A block opened inside a blockquote cannot outlive the blockquote.
    let limit = lines.length;
    if (quoted) {
      limit = i + 1;
      while (limit < lines.length && BLOCKQUOTE_LINE.test(lines[limit]!)) {
        limit++;
      }
    }

    let endLine = -1;
    let endIndex = -1;
    for (let j = i; j < limit; j++) {
      const from = j === i ? prefix.length + block[2]!.length : 0;
      const index = lines[j]!.indexOf(terminator, from);
      if (index !== -1) {
        endLine = j;
        endIndex = index + terminator.length;
        break;
      }
    }

    if (endLine === -1) {
      // Unterminated: hidden to the end of the container.
      if (!quoted) break;
      i = limit - 1;
      continue;
    }

    // Text after the terminator on the closing line is rendered.
    const rest = lines[endLine]!.slice(endIndex);
    push(false, (endLine === i ? prefix : "") + rest);
    i = endLine;
  }
  return segments;
}

// Inline code spans: a run of backticks closed by a run of the same length,
// within one paragraph.
const CODE_SPAN = /(`+)(?!`)((?:(?!\n[ \t]*\n)[\s\S])*?[^`])\1(?!`)/g;
const PLACEHOLDER = /(\d+)/g;

function maskCodeSpans(text: string, spans: string[]): string {
  return text.replace(CODE_SPAN, (span) => {
    spans.push(span);
    return `${spans.length - 1}`;
  });
}

function unmaskCodeSpans(text: string, spans: string[]): string {
  return text.replace(PLACEHOLDER, (_, index) => spans[Number(index)] ?? "");
}

// Inline raw HTML that GitHub drops. Only complete constructs count: an
// unterminated `<!--` in a paragraph is shown as text. A comment may not
// cross a blank line, since that would end the paragraph.
function stripInlineHiddenHtml(text: string): string {
  text = text.replace(/<!--(?:(?!\n[ \t]*\n)[\s\S])*?-->/g, "");
  text = text.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "");
  text = text.replace(/<![A-Za-z][^>]*>/g, "");
  text = text.replace(/<\?[\s\S]*?\?>/g, "");
  return text;
}

function normalizeLabel(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

// Labels used by links ([text][label], [label][], [label]) and footnote
// references ([^label]) anywhere in the prose.
function collectReferencedLabels(prose: string): {
  links: Set<string>;
  footnotes: Set<string>;
} {
  const links = new Set<string>();
  const footnotes = new Set<string>();
  for (const match of prose.matchAll(/\[\^([^\]\s]+)\](?!:)/g)) {
    footnotes.add(normalizeLabel(match[1]!));
  }
  for (const match of prose.matchAll(/\]\[([^\]]+)\]/g)) {
    links.add(normalizeLabel(match[1]!));
  }
  for (const match of prose.matchAll(/\[([^\]^][^\]]*)\](?![:(])/g)) {
    links.add(normalizeLabel(match[1]!));
  }
  return { links, footnotes };
}

const FOOTNOTE_DEFINITION = /^ {0,3}\[\^([^\]]+)\]:/;
const LINK_DEFINITION = /^( {0,3}\[((?:[^\]\\]|\\.)+)\]:[ \t]*)(\S*)(.*)$/;
const LINK_TITLE = /^[ \t]*("[^"]*"|'[^']*'|\([^)]*\))[ \t]*$/;
const CAN_PRECEDE_DEFINITION =
  /^(?:[ \t]*|#{1,6}(?:[ \t].*)?| {0,3}(?:[-*_][ \t]*){3,})$/;

/**
 * Remove definitions a reader never sees. Footnote definitions that nothing
 * references are not rendered at all. Link reference definitions are never
 * rendered either; when a link uses one, keep the label and destination so
 * the link still resolves, and drop only the title (a tooltip).
 */
function stripHiddenDefinitions(
  text: string,
  referenced: { links: Set<string>; footnotes: Set<string> },
): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let canStartDefinition = true;
  let previousWasDefinition = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const allowed = canStartDefinition || previousWasDefinition;

    const footnote = allowed ? FOOTNOTE_DEFINITION.exec(line) : null;
    if (footnote) {
      if (referenced.footnotes.has(normalizeLabel(footnote[1]!))) {
        out.push(line);
      } else {
        // Drop the definition, its lazy continuation lines, and any indented
        // blocks that follow it.
        while (i + 1 < lines.length && lines[i + 1]!.trim() !== "") i++;
        while (
          i + 2 < lines.length &&
          lines[i + 1]!.trim() === "" &&
          /^(?: {4}|\t)/.test(lines[i + 2]!)
        ) {
          i += 2;
          while (i + 1 < lines.length && lines[i + 1]!.trim() !== "") i++;
        }
      }
      previousWasDefinition = true;
      canStartDefinition = false;
      continue;
    }

    const link = allowed ? LINK_DEFINITION.exec(line) : null;
    if (link && !link[2]!.startsWith("^")) {
      let destination = link[3]!;
      let titleLine = -1;
      let consumed = i;
      if (destination === "" && i + 1 < lines.length) {
        consumed = i + 1;
        destination = lines[consumed]!.trim().split(/\s+/)[0] ?? "";
      }
      if (destination !== "") {
        // A title may sit on the line after the destination.
        if (
          consumed + 1 < lines.length &&
          LINK_TITLE.test(lines[consumed + 1]!)
        ) {
          titleLine = consumed + 1;
        }
        if (referenced.links.has(normalizeLabel(link[2]!))) {
          out.push(`${link[1]}${destination}`);
        }
        i = titleLine === -1 ? consumed : titleLine;
        previousWasDefinition = true;
        canStartDefinition = false;
        continue;
      }
    }

    out.push(line);
    previousWasDefinition = false;
    canStartDefinition = CAN_PRECEDE_DEFINITION.test(line);
  }
  return out.join("\n");
}

// Elements GitHub keeps, and the attributes on them whose values are not
// hidden text. Any other attribute on these elements is dropped by GitHub (or
// never displayed), so its value is removed here; inner text is kept.
const GITHUB_ELEMENTS = new Set(
  (
    "a abbr b bdo blockquote br caption center cite code dd del details dfn " +
    "div dl dt em figcaption figure h1 h2 h3 h4 h5 h6 hr i img ins kbd li " +
    "mark ol p picture pre q rp rt ruby s samp small source span strike " +
    "strong sub summary sup table tbody td tfoot th thead tr tt u ul var wbr"
  ).split(" "),
);
const VISIBLE_ATTRIBUTES = new Set(
  (
    "align border cellpadding cellspacing class colspan datetime dir height " +
    "href hspace id lang media name nowrap open rel reversed rowspan scope " +
    "sizes span src srcset start target type valign vspace width"
  ).split(" "),
);
const HTML_TAG =
  /<([A-Za-z][A-Za-z0-9-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)(\s*\/?)>/g;
const HTML_ATTRIBUTE =
  /(\s+)([^\s"'>/=]+)(\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?/g;

function stripDisallowedAttributes(text: string): string {
  return text.replace(
    HTML_TAG,
    (tag, name: string, attributes: string, end: string) => {
      if (!GITHUB_ELEMENTS.has(name.toLowerCase())) return tag;
      const kept = attributes.replace(
        HTML_ATTRIBUTE,
        (attribute, _space, attributeName: string) =>
          VISIBLE_ATTRIBUTES.has(attributeName.toLowerCase()) ? attribute : "",
      );
      return `<${name}${kept}${end}>`;
    },
  );
}

/**
 * Remove markup that GitHub's renderer hides from readers (#2147): HTML
 * comments (including unterminated ones that start a line), processing
 * instructions, declarations, CDATA sections, unused footnote and link
 * reference definitions, link definition titles, and attributes GitHub does
 * not display. Fenced code blocks and inline code spans are left untouched.
 */
export function stripHiddenMarkup(content: string): string {
  const segments = splitAndStripHtmlBlocks(content);

  const spans: string[] = [];
  const masked = segments.map((segment) =>
    segment.code
      ? segment
      : { code: false, text: maskCodeSpans(segment.text, spans) },
  );
  const referenced = collectReferencedLabels(
    masked
      .filter((segment) => !segment.code)
      .map((segment) => segment.text)
      .join("\n"),
  );

  return masked
    .map((segment) => {
      if (segment.code) return segment.text;
      let text = stripInlineHiddenHtml(segment.text);
      text = stripHiddenDefinitions(text, referenced);
      text = stripDisallowedAttributes(text);
      return unmaskCodeSpans(text, spans);
    })
    .join("\n");
}
