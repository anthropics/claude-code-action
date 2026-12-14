// Takes out of Markdown, as its author typed it, the text that GitHub doesn't
// display. A request can be about an HTML comment or an attribute, so GitHub's
// rendering decides: code is kept exactly, and so is other text that the page
// shows.

import { decodeEntities, displayedCode, pageText } from "./html-to-text";
import {
  normalizeHtmlEntities,
  sanitizeContent,
  stripInvisibleCharacters,
  redactGitHubTokens,
} from "./sanitizer";

// Quote, list and indentation marks that a line can start with.
const MARKERS = "[ \\t>*+\\-\\d.)]*";

// What may be code: a fenced block, an indented block or a code span.
const CODE_START = new RegExp(
  `^${MARKERS}(?:\`{3}|~{3})|^(?: {4}|\\t)|\`+`,
  "gm",
);
// Only a fence of tildes can have a backtick on its line.
const FENCE_MARKS = "(?:`{3,}(?=[^`\\n]*$)|~{3,})";
const FENCE_START = new RegExp(
  `^(${MARKERS})(${FENCE_MARKS})([^\\n]*)(?:\\n|(?![\\s\\S]))`,
  "my",
);
const INDENTED = /^(?:(?: {4}|\t).*(?:\n|$)|[ \t]*\n(?=[ \t]*\n| {4}|\t))+/my;
const SPAN = /(`+)(?!`)([\s\S]*?[^`])\1(?!`)/y;
const LANGUAGE = /^[ \t]*[\w+#.-]{1,30}(?=\s|$)/;
// A fence line with more on it than a language.
const FENCE_WORDS = new RegExp(
  `^${MARKERS}${FENCE_MARKS}(?![\`~]|[ \\t]*[\\w+#.-]{0,30}[ \\t]*$).+$`,
  "m",
);
// Text can be made to look like many fenced blocks that aren't code. This limits
// how often the rest of it is searched for the end of one.
const MAX_FALSE_FENCES = 100;

const ATTRIBUTES = [`"[^"]*"`, `'[^']*'`, `[^\\s>]+`].map(
  (value) =>
    new RegExp(
      `(?:\\s|(?<=["']))(?:alt|title|aria-label|data-[a-zA-Z0-9-]+|placeholder)\\s*=\\s*${value}`,
      "gi",
    ),
);
// At the start of a block, where an HTML tag can come before it.
const UNCLOSED_COMMENT = new RegExp(
  `^${MARKERS}(?:</?[a-zA-Z].*)?<!--(?![\\s\\S]*-->)`,
  "m",
);
const TITLE = `(?:"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\\((?:\\\\.|[^()\\\\])*\\))`;
const LINK_TITLE = new RegExp(
  `(\\]\\(\\s*(?:<[^<>\\n]*>|(?:\\\\.|[^\\s()\\\\]|\\([^\\s()]*\\))+))\\s+${TITLE}\\s*\\)`,
  "g",
);
// Alt text with brackets in it, up to four deep.
const BRACKETED = Array.from({ length: 4 }).reduce<string>(
  (inner) => `\\[(?:\\\\.|${inner}|[^[\\]\\\\])*\\]`,
  "(?!)",
);
const IMAGE_ALT = new RegExp(`!${BRACKETED}(?=[([])`, "g");
// [label]: url "title"
const LINK_DEFINITION = new RegExp(
  `^(${MARKERS})(\\[(?!\\^)((?:\\\\.|[^\\[\\]\\\\])+)\\]:[ \\t]*(?:\\n[ \\t]*)?(?:<[^<>\\n]*>|[^\\s<]\\S*))((?:[ \\t]+(?:\\n[ \\t]*)?|\\n[ \\t]*)${TITLE})?[ \\t]*$`,
  "gm",
);
// [^label]: text, with the rest of its paragraph and its indented paragraphs
const FOOTNOTE = new RegExp(
  `^(${MARKERS})(\\[\\^[^\\]\\s]+\\]):.*(?:\\n(?![ \\t]*(?:[-*+>#|\`~\\uFDD0[]|\\d+[.)]))[ \\t]*\\S.*)*(?:\\n[ \\t]*\\n(?: {4}|\\t)[ \\t]*\\S.*)*`,
  "gm",
);

// Line breaks and indentation differ between the source and the page.
function compact(text: string): string {
  return stripInvisibleCharacters(text).replace(/\s+/g, "");
}

// Text in a form that is the same in the source and on the page, unless the
// page shows something else for it, such as an emoji.
function comparable(text: string): string {
  return compact(decodeEntities(text)).replace(/[*_~\\`]/g, "");
}

function occurrences(text: string, part: string): number {
  let count = 0;
  if (part === "") return count;
  for (
    let at = text.indexOf(part);
    at >= 0;
    at = text.indexOf(part, at + part.length)
  ) {
    count++;
  }
  return count;
}

/** Whether sanitizeTypedText needs GitHub's rendering of the text. */
export function needsRendering(text: string): boolean {
  return (
    FENCE_WORDS.test(text) ||
    takeOutHidden(text, "") !== redactGitHubTokens(normalizeText(text))
  );
}

/**
 * @param text - Markdown as its author typed it
 * @param html - GitHub's rendering of `text`. Without it, what is hidden can't
 * be told from what is shown, so comments, attributes and the like are taken
 * out of code too.
 */
export function sanitizeTypedText(text: string, html?: string): string {
  if (html !== undefined) return takeOutHidden(text, html);
  return needsRendering(text) ? sanitizeContent(text) : takeOutHidden(text, "");
}

function normalizeText(text: string): string {
  // Unicode reserves the last two for internal use, such as holdCode's.
  return stripInvisibleCharacters(text.replace(/\r\n?/g, "\n")).replace(
    /[\uFDD0\uFDD1]/g,
    "",
  );
}

function takeOutHidden(typed: string, html: string): string {
  const kept: string[] = [];
  let text = holdCode(normalizeText(typed), html, kept);
  const release = (held: string) =>
    held.replace(/\uFDD0(\d+)\uFDD1/g, (_, index) => kept[index]!);

  const source = comparable(normalizeText(typed));
  const page = comparable(pageText(html));
  // If the same text is in the source more often than on the page, one of them
  // is hidden and there is no telling which, so none of them count as shown.
  const isShown = (part: string) => {
    const text = comparable(release(part));
    const times = occurrences(page, text);
    return times > 0 && times >= occurrences(source, text);
  };
  const stripAttributes = () => {
    // Without a tag before it, an attribute is ordinary text.
    const firstTag = text.search(/<[a-zA-Z/!?]/);
    if (firstTag < 0) return;
    for (const attribute of ATTRIBUTES) {
      text = text.replace(attribute, (part, offset: number) =>
        offset < firstTag || isShown(part) ? part : "",
      );
    }
  };

  text = text.replace(/<!--[\s\S]*?-->/g, (comment) => {
    if (isShown(comment)) return comment;
    // An earlier mark can be shown on the page, and not start a comment.
    const before = comment.slice(0, comment.lastIndexOf("<!--"));
    return isShown(before) ? before : "";
  });
  // A comment that starts a block and is never closed hides what follows. In a
  // quote or list, it can end at a paragraph that the page shows.
  const open = UNCLOSED_COMMENT.exec(text);
  if (open) {
    const start = open.index + open[0].length - "<!--".length;
    const [first, ...paragraphs] = text.slice(start).split(/\n[ \t]*\n/);
    if (!isShown(first!.split("\n")[0]!)) {
      const shown = paragraphs.filter((paragraph) =>
        isShown(paragraph.replace(/\[([^[\]]*)\]\([^()\n]*\)/g, "$1")),
      );
      text = [text.slice(0, start), ...shown].join("\n\n");
    }
  }
  text = text.replace(IMAGE_ALT, (alt) => (isShown(alt) ? alt : "![]"));
  text = text.replace(LINK_TITLE, "$1)");

  // A definition's URL matters only if something outside definitions uses it.
  const labelKey = (label: string) =>
    release(label).replace(/\s+/g, " ").toLowerCase();
  const used = new Set(
    Array.from(
      text
        .replace(LINK_DEFINITION, (line, _markers, _definition, label) =>
          isShown(`[${label}]:`) ? line : "",
        )
        .replace(FOOTNOTE, "")
        .matchAll(/\[(?:\\.|[^[\]\\])+\]/g),
      ([label]) => labelKey(label),
    ),
  );
  text = text.replace(
    LINK_DEFINITION,
    (line, markers: string, definition: string, label: string) => {
      if (isShown(`[${label}]:`)) return line;
      return markers + (used.has(labelKey(`[${label}]`)) ? definition : "");
    },
  );
  // GitHub leaves out a footnote that nothing refers to.
  text = text.replace(FOOTNOTE, (footnote, markers: string, label: string) =>
    used.has(labelKey(label)) ? footnote : markers,
  );
  stripAttributes();
  text = normalizeHtmlEntities(text);
  // Decoding can complete an attribute's name.
  stripAttributes();

  return redactGitHubTokens(release(text));
}

// Moves the code in `text` to `kept`, and leaves a mark in its place.
function holdCode(text: string, html: string, kept: string[]): string {
  const codes = displayedCode(html).map(compact);
  if (codes.length === 0) return text;
  const displayed = new Set(codes);
  const page = compact(pageText(html));
  const source = compact(text.replace(/^[ \t]*(?:>[ \t]*)+/gm, ""));
  // Marks that look like code can be in an HTML block, which has no code. If
  // the same code is in the source more often than on the page, there is no
  // telling which is which. That only matters for code that could be markup.
  const isSpan = (code: string) =>
    displayed.has(code) &&
    (!/[<>&=[\]]/.test(code) ||
      occurrences(source, `\`${code}\``) <=
        codes.filter((other) => other === code).length);
  const isBlock = (code: string) =>
    displayed.has(code) &&
    (!/[<>&=[\]]/.test(code) ||
      occurrences(source, code) <= occurrences(page, code));
  const hold = (code: string) => `\uFDD0${kept.push(code) - 1}\uFDD1`;
  let result = "";
  let position = 0;
  let fencesLeft = MAX_FALSE_FENCES;
  let noIndentedBefore = 0;

  // Each of these returns the length of the code at `start`, and what stands
  // for it, if GitHub displays it as code.
  type Held = { length: number; replacement: string } | undefined;
  const holdFence = (fence: RegExpExecArray): Held => {
    const [head, prefix, marks, info] = fence as unknown as [
      string,
      string,
      string,
      string,
    ];
    const bodyStart = fence.index + head.length;
    const depth = prefix.split(">").length - 1;
    const quoteMarks = new RegExp(`^(?:[ \\t]*>){0,${depth}}`, "gm");
    const closing = new RegExp(
      `^[ \\t>]*${marks[0]}{${marks.length},}[ \\t]*$|(?![\\s\\S])`,
      "gm",
    );
    closing.lastIndex = bodyStart;
    // A line like the closing one can also be part of the code.
    for (
      let close = closing.exec(text);
      close && fencesLeft > 0;
      close = closing.exec(text)
    ) {
      const body = text.slice(bodyStart, close.index);
      if (isBlock(compact(body.replace(quoteMarks, "")))) {
        const end = close.index + close[0].length;
        // Only a language is displayed, as the code's colors.
        const language = LANGUAGE.exec(info)?.[0] ?? "";
        const rest = text.slice(
          fence.index + prefix.length + marks.length + info.length,
          end,
        );
        return {
          length: end - fence.index,
          replacement: prefix + hold(marks + language + rest),
        };
      }
      fencesLeft--;
      if (close[0] === "") break;
    }
    return undefined;
  };
  const holdIndented = (start: number): Held => {
    INDENTED.lastIndex = start;
    const block = INDENTED.exec(text)?.[0];
    if (!block) return undefined;
    noIndentedBefore = start + block.length;
    const firstLine = compact(/\S.*/.exec(block)?.[0] ?? "");
    const longest = Math.max(
      0,
      ...Array.from(displayed, (code) =>
        code.startsWith(firstLine) ? code.length : 0,
      ),
    );
    if (longest === 0) return undefined;
    // In a list item, the code can be followed by text indented like it.
    let end = 0;
    let code = "";
    let found = 0;
    for (const part of block.split(/(?<=\n)(?=[ \t]*\n)/)) {
      end += part.length;
      code += compact(part);
      if (code.length > longest) break;
      if (displayed.has(code)) found = end;
    }
    const held = block.slice(0, found).replace(/\n$/, "");
    if (!isBlock(compact(held))) return undefined;
    return { length: held.length, replacement: hold(held) };
  };
  const holdSpan = (start: number): Held => {
    SPAN.lastIndex = start;
    const span = SPAN.exec(text);
    if (!span) return undefined;
    const code = span[2]!;
    const isCode =
      isSpan(compact(code)) ||
      isSpan(compact(code.replace(/\n[ \t>]*/g, "\n")));
    return isCode
      ? { length: span[0].length, replacement: hold(span[0]) }
      : undefined;
  };

  CODE_START.lastIndex = 0;
  for (
    let start = CODE_START.exec(text);
    start;
    start = CODE_START.exec(text)
  ) {
    const { index } = start;
    FENCE_START.lastIndex = index;
    const fence = fencesLeft > 0 ? FENCE_START.exec(text) : null;
    const held =
      (fence && holdFence(fence)) ||
      (!fence && start[0].search(/[^\s]/) < 0 && index >= noIndentedBefore
        ? holdIndented(index)
        : undefined) ||
      (start[0].startsWith("`") ? holdSpan(index) : undefined);
    if (held) {
      result += text.slice(position, index) + held.replacement;
      position = index + held.length;
      CODE_START.lastIndex = position;
    } else {
      // Not a block, but a code span can still start on this line.
      const marks = start[0].search(/[`~]/);
      if (marks > 0) CODE_START.lastIndex = index + marks;
    }
  }
  return result + text.slice(position);
}
