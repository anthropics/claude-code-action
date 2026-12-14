// Takes out of Markdown, as its author typed it, the text that GitHub doesn't
// display. A request can be about an HTML comment or an attribute, and whether
// GitHub displays one depends on everything around it. So a mark is put inside
// each piece that may be hidden, GitHub renders the text, and the pieces whose
// marks the page doesn't show are taken out.

import { randomBytes } from "crypto";
import { pageText } from "./html-to-text";
import {
  normalizeHtmlEntities,
  redactGitHubTokens,
  sanitizeContent,
  stripInvisibleCharacters,
} from "./sanitizer";

/** Returns the HTML GitHub shows for some Markdown, or undefined if it can't. */
export type Render = (markdown: string) => Promise<string | undefined>;

type IsShown = (probe: number) => boolean;
// A piece of the text that may be hidden. The mark goes at `probe`, where it
// can't change what the text around it means.
type Piece = {
  probe: number;
  start: number;
  end: number | ((isShown: IsShown) => number);
  replacement: string;
  isEntity?: boolean;
};

// Quote, list and indentation marks that a line can start with.
const MARKERS = "[ \\t>*+\\-\\d.)]*";
const ATTRIBUTE = new RegExp(
  `(?:\\s|(?<=["']))(?:alt|title|aria-label|data-[a-zA-Z0-9-]+|placeholder|[\\w-]*&#\\w+;[\\w&#;-]*)\\s*=\\s*(?=("[^"]*"|'[^']*'|[^\\s>]+))["']?`,
  "gi",
);
const FENCE_WORDS = new RegExp(
  `^${MARKERS}(?:\`{3,}(?=[^\`\\n]*$)|~{3,})(?![\`~])(?:[ \\t]*[\\w+#.-]{1,30}(?=[ \\t]))?[ \\t]*(?=\\S)(?![\\w+#.-]{1,30}[ \\t]*$)`,
  "gm",
);
// [label]: url "title"
const LINK_DEFINITION = new RegExp(
  `^(${MARKERS})\\[(?!\\^)((?:\\\\.|[^\\[\\]\\\\])+)\\]:[ \\t]*(?:\\n[ \\t]*)?(?:<[^<>\\n]*(?=>)|[^\\s<]\\S*)`,
  "gm",
);
const FOOTNOTE = new RegExp(`^${MARKERS}(?=\\[\\^[^\\]\\s]+\\]:)`, "gm");
// The first word of a line, after any marks that open a block or emphasis.
const FIRST_WORD = new RegExp(`^${MARKERS}[*_["'(#@\`]*\\p{L}+`, "u");

/**
 * @param text - Markdown as its author typed it
 * @param render - Has GitHub render Markdown. It is only called if something
 * in the text may be hidden. If it fails, all of that is taken out.
 */
export async function sanitizeTypedText(
  text: string,
  render: Render,
): Promise<string> {
  text = stripInvisibleCharacters(text.replace(/\r\n?/g, "\n"));
  const { pieces, lineProbes } = findPieces(text);
  if (pieces.length === 0) return redactGitHubTokens(text);
  // Entities are only displayed as typed in code.
  const mayHaveCode = /`|~~~|^(?: {4}|\t)/m.test(text);
  if (!mayHaveCode && pieces.every((piece) => piece.isEntity)) {
    return redactGitHubTokens(normalizeHtmlEntities(text));
  }

  // The author can't know the mark, so no text can pass for one.
  const name = `x${randomBytes(8).toString("hex")}x`;
  const probes = new Set([
    ...pieces.map((piece) => piece.probe),
    ...lineProbes,
  ]);
  let marked = "";
  let position = 0;
  for (const probe of Array.from(probes).sort((a, b) => a - b)) {
    marked += `${text.slice(position, probe)}${name}${probe}x`;
    position = probe;
  }
  const html = await render(marked + text.slice(position));
  if (html === undefined) return sanitizeContent(text);

  const page = pageText(html);
  const shown = new Map<number, number>();
  for (const mark of page.matchAll(new RegExp(`${name}(\\d+)x`, "g"))) {
    shown.set(Number(mark[1]), mark.index + mark[0].length);
  }
  const isShown = (probe: number) => {
    const after = shown.get(probe);
    if (after === undefined) return false;
    // GitHub displays an entity as its character, except in code.
    return !text.startsWith("&#", probe) || page.startsWith("&#", after);
  };

  let result = "";
  position = 0;
  for (const piece of pieces) {
    if (piece.start < position || isShown(piece.probe)) continue;
    result += text.slice(position, piece.start) + piece.replacement;
    position = typeof piece.end === "number" ? piece.end : piece.end(isShown);
  }
  return redactGitHubTokens(result + text.slice(position));
}

function findPieces(text: string): { pieces: Piece[]; lineProbes: number[] } {
  const pieces: Piece[] = [];
  const add = (probe: number, start: number, end: Piece["end"]) =>
    pieces.push({ probe, start, end, replacement: "" });

  // Where each line starts, and where a mark can tell if the line is shown.
  let lines: Array<{ start: number; probe?: number }> | undefined;
  const getLines = () => {
    if (lines) return lines;
    let start = 0;
    lines = text.split("\n").map((line) => {
      const word = FIRST_WORD.exec(line);
      const isDefinition = /^[^\p{L}]*\[[^\]]+\]:/u.test(line);
      const entry = {
        start,
        probe: word && !isDefinition ? start + word[0].length : undefined,
      };
      start += line.length + 1;
      return entry;
    });
    return lines;
  };
  // The first line after `from` that the page shows.
  const nextShownLine = (from: number, isShown: IsShown) =>
    getLines().find(
      (line) =>
        line.start > from && line.probe !== undefined && isShown(line.probe),
    )?.start ?? text.length;

  const lastClose = text.lastIndexOf("-->");
  for (
    let start = text.indexOf("<!--");
    start >= 0;
    start = text.indexOf("<!--", start + 4)
  ) {
    const open = start + "<!--".length;
    const empty = /^-?>/.exec(text.slice(open, open + 2));
    if (empty) continue;
    if (open <= lastClose) {
      add(open, start, text.indexOf("-->", open) + "-->".length);
    } else {
      getLines();
      add(open, start, (isShown) => nextShownLine(start, isShown));
    }
  }

  for (const match of text.matchAll(ATTRIBUTE)) {
    const value = match.index + match[0].length;
    const quoted = /["']$/.test(match[0]);
    const end = value - (quoted ? 1 : 0) + match[1]!.length;
    if (end - value > (quoted ? 1 : 0)) add(value, match.index, end);
  }

  const brackets = matchingBrackets(text);
  for (const match of text.matchAll(/!\[(?![\]^])/g)) {
    const start = match.index + match[0].length;
    // A bracket in code can leave the others without a match.
    const end = brackets.get(start - 1) ?? text.indexOf("](", start);
    if (end >= 0) add(start, start, end);
  }

  for (const match of text.matchAll(/\]\(\s*/g)) {
    const url = match.index + match[0].length;
    const urlEnd = destinationEnd(text, url);
    const title = /\s+(?=["'(])/y;
    title.lastIndex = urlEnd;
    const space = title.exec(text);
    if (!space) continue;
    const open = urlEnd + space[0].length;
    const end = titleEnd(text, open);
    if (end !== undefined) add(open + 1, urlEnd, end);
  }

  const definitions: Array<{
    label: string;
    start: number;
    urlEnd: number;
    afterUrl: number;
    end: number;
  }> = [];
  for (const match of text.matchAll(LINK_DEFINITION)) {
    const urlEnd = match.index + match[0].length;
    const afterUrl = urlEnd + (text[urlEnd] === ">" ? 1 : 0);
    const title = /[ \t]*\n?[ \t]*(?=["'(])/y;
    title.lastIndex = afterUrl;
    const space = title.exec(text);
    let end = afterUrl;
    if (space && space[0] !== "") {
      end = titleEnd(text, afterUrl + space[0].length) ?? afterUrl;
    }
    const start = match.index + match[1]!.length;
    definitions.push({
      label: labelKey(match[2]!),
      start,
      urlEnd,
      afterUrl,
      end,
    });
  }
  if (definitions.length > 0) {
    const used = new Set<string>();
    let next = 0;
    for (const match of text.matchAll(/\[((?:\\.|[^[\]\\])+)\]/g)) {
      while (next < definitions.length && definitions[next]!.end <= match.index)
        next++;
      const inside = definitions[next];
      if (!inside || match.index < inside.start) used.add(labelKey(match[1]!));
    }
    for (const { label, start, urlEnd, afterUrl, end } of definitions) {
      // The URL matters only if something uses the label.
      if (!used.has(label)) add(urlEnd, start, end);
      else if (end > afterUrl) add(urlEnd, afterUrl, end);
    }
  }

  for (const match of text.matchAll(FOOTNOTE)) {
    const start = match.index + match[0].length;
    const probe = text.indexOf("]:", start) + "]:".length;
    getLines();
    add(probe, start, (isShown) => {
      // A paragraph that isn't indented ends it. A comment is looked at by
      // itself, since it can go on after the footnote.
      const block = /\n[ \t]*\n(?! {4}|\t|[ \t]*\n)|\n(?=.*<!--)/g;
      block.lastIndex = probe;
      const blockEnd = block.exec(text)?.index ?? text.length;
      return Math.min(blockEnd, nextShownLine(start, isShown));
    });
  }

  for (const match of text.matchAll(FENCE_WORDS)) {
    const probe = match.index + match[0].length;
    const start = match.index + match[0].trimEnd().length;
    const lineEnd = text.indexOf("\n", probe);
    add(probe, start, lineEnd < 0 ? text.length : lineEnd);
  }

  for (const match of text.matchAll(/&#(?:\d+|[xX][0-9a-fA-F]+);/g)) {
    const decoded = normalizeHtmlEntities(match[0]);
    if (decoded !== match[0]) {
      const start = match.index;
      pieces.push({
        probe: start,
        start,
        end: start + match[0].length,
        replacement: decoded,
        isEntity: true,
      });
    }
  }

  pieces.sort((a, b) => a.start - b.start);
  const lineProbes = (lines ?? []).flatMap(({ probe }) => probe ?? []);
  return { pieces, lineProbes };
}

function labelKey(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

// Where the bracket that closes each opening one is, in the same paragraph.
function matchingBrackets(text: string): Map<number, number> {
  const matches = new Map<number, number>();
  let open: number[] = [];
  for (const { 0: mark, index } of text.matchAll(/\\[^\n]|[[\]]|\n[ \t]*\n/g)) {
    if (mark === "[") open.push(index);
    else if (mark === "]") {
      const start = open.pop();
      if (start !== undefined) matches.set(start, index);
    } else if (mark[0] === "\n") open = [];
  }
  return matches;
}

// Where a link's URL ends.
function destinationEnd(text: string, start: number): number {
  if (text[start] === "<") {
    const bracketed = /<[^<>\n]*>/y;
    bracketed.lastIndex = start;
    return start + (bracketed.exec(text)?.[0].length ?? 0);
  }
  let depth = 0;
  let i = start;
  for (; i < text.length; i++) {
    const char = text[i]!;
    if (/\s/.test(char)) break;
    if (char === "\\") i++;
    // Markdown allows 32 levels of parentheses.
    else if (char === "(" && ++depth > 32) break;
    else if (char === ")" && depth-- === 0) break;
  }
  return i;
}

// Where the title that opens at `open` ends, after its closing mark.
function titleEnd(text: string, open: number): number | undefined {
  const title =
    /(?:"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*'|\((?:\\[^]|[^()\\])*\))/y;
  title.lastIndex = open;
  const match = title.exec(text);
  return match ? open + match[0].length : undefined;
}
