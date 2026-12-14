// Takes out of Markdown, as its author typed it, the text that GitHub doesn't
// display. A request can be about an HTML comment or an attribute, and whether
// GitHub displays one depends on everything around it. So a mark is put inside
// each piece that may be hidden, GitHub renders the text, and the pieces whose
// marks the page doesn't show are taken out.
//
// This must never leave in what sanitizeContent takes out, unless the page
// shows it. So everything that sanitizeContent looks for is marked, and if
// the marks change anything else on the page, sanitizeContent is used instead.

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
// Its value is only looked at, because another attribute can start in there.
const ATTRIBUTE = new RegExp(
  `(?:\\s|(?<=["'])|/(?<=(?:<[a-zA-Z][\\w-]{0,30}|["'])/))(?:alt|title|aria-label|data-[a-zA-Z0-9-]+|placeholder|[\\w-]*&#\\w+;[\\w&#;-]*)\\s*=(?=(\\s*)("[^"]*"|'[^']*'|[^\\s>]+))`,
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
// A plain word. GitHub shortens or links URLs, commit hashes and the like, so a
// mark in one of those could change the page.
const PLAIN_WORD =
  /(?<![^\s*_~"'(`>])\p{L}+(?=$|\s|[:.](?:\s|$)|[^\p{L}\p{N}\s/@#:.&=<([\]-])/u;
const LINE_START = new RegExp(`^${MARKERS}(?:\\[[ xX]\\] +)?`);

// Where a mark in the line can tell if the page shows the line.
function lineProbe(line: string): number | undefined {
  // A fence's language and a definition aren't displayed.
  if (/^[^`]*```/.test(line) || /^[^\p{L}]*\[[^\]]+\]:/u.test(line)) {
    return undefined;
  }
  const start = LINE_START.exec(line)![0].length;
  // Nor is what is in a tag or a link's URL. Keep the positions as they are.
  const visible = line
    .replace(/<[^>]*(?:>|$)|\]\([^)]*\)?/g, (part) => " ".repeat(part.length))
    .slice(start);
  const word = PLAIN_WORD.exec(visible);
  return word ? start + word.index + word[0].length : undefined;
}

// Taking a piece out can bring the parts of another one together.
const MAX_PASSES = 4;

/**
 * @param text - Markdown as its author typed it
 * @param render - Has GitHub render Markdown. It is only called if something
 * in the text may be hidden. If it fails, sanitizeContent is used.
 */
export async function sanitizeTypedText(
  text: string,
  render: Render,
): Promise<string> {
  const typed = text.replace(/\r\n?/g, "\n");
  text = typed;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const { pieces, lineProbes } = findPieces(text);
    if (!samePieces(text, pieces)) break;
    const entities = pieces.filter((piece) => piece.isEntity);
    const others = pieces.filter((piece) => !piece.isEntity);

    // Entities are only displayed as typed in code.
    const mayHaveCode = /`|~~~|^(?: {4}|\t)/m.test(text);
    let marks: IsShown | "failed" | "changed" = () => false;
    if (others.length > 0 || (entities.length > 0 && mayHaveCode)) {
      marks = await renderMarks(text, pieces, lineProbes, render);
      if (marks === "changed" && lineProbes.length > 0) {
        marks = await renderMarks(text, pieces, [], render);
      }
    }
    if (marks === "failed") return sanitizeContent(typed);
    if (marks === "changed") break;

    const result = takeOut(text, others, marks);
    if (result !== text) {
      text = result;
      continue;
    }
    // What decoding completes wasn't there for GitHub to show.
    const decoded = stripInvisibleCharacters(takeOut(text, entities, marks));
    const left = findPieces(decoded).pieces.filter((piece) => !piece.isEntity);
    if (left.length !== others.length) break;
    return redactGitHubTokens(decoded);
  }
  // The page can't tell what is hidden, so take out all that may be.
  // Entities have to stay for sanitizeContent, which decodes them at its end.
  const takeOutAll = (from: string) => {
    const { pieces } = findPieces(from);
    const others = pieces.filter((piece) => !piece.isEntity);
    return takeOut(from, others, () => false);
  };
  return takeOutAll(sanitizeContent(takeOutAll(typed)));
}

// GitHub reads invisible characters as part of the text. Whether taking them
// out afterwards leaves the pieces as they were, and makes no others.
function samePieces(text: string, pieces: Piece[]): boolean {
  const stripped = stripInvisibleCharacters(text);
  if (stripped === text) return true;
  const contents = (from: string, some: Piece[]) =>
    some.map(({ start, end }) =>
      stripInvisibleCharacters(
        from.slice(start, typeof end === "number" ? end : undefined),
      ),
    );
  const before = contents(text, pieces);
  const after = contents(stripped, findPieces(stripped).pieces);
  return (
    before.length === after.length &&
    before.every((content, i) => content === after[i])
  );
}

// Finds out which marks the page shows, unless GitHub can't render the text or
// the marks change anything else on the page.
async function renderMarks(
  text: string,
  pieces: Piece[],
  lineProbes: number[],
  render: Render,
): Promise<IsShown | "failed" | "changed"> {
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
  marked += text.slice(position);

  const [html, markedHtml] = await Promise.all([render(text), render(marked)]);
  if (html === undefined || markedHtml === undefined) return "failed";
  const page = pageText(markedHtml);
  const mark = new RegExp(`${name}(\\d+)x`, "g");
  const withoutSpaces = (source: string) => source.replace(/\s+/g, "");
  if (withoutSpaces(page.replace(mark, "")) !== withoutSpaces(pageText(html))) {
    return "changed";
  }

  const shown = new Map<number, number>();
  for (const match of page.matchAll(mark)) {
    shown.set(Number(match[1]), match.index + match[0].length);
  }
  return (probe) => {
    const after = shown.get(probe);
    if (after === undefined) return false;
    // GitHub displays an entity as its character, except in code.
    return !text.startsWith("&#", probe) || page.startsWith("&#", after);
  };
}

function takeOut(text: string, pieces: Piece[], isShown: IsShown): string {
  let result = "";
  let position = 0;
  for (const piece of pieces) {
    if (isShown(piece.probe)) continue;
    const end = typeof piece.end === "number" ? piece.end : piece.end(isShown);
    if (piece.start >= position) {
      result += text.slice(position, piece.start) + piece.replacement;
    }
    // Pieces can overlap.
    position = Math.max(position, end);
  }
  return result + text.slice(position);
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
      const probe = lineProbe(line);
      const entry = {
        start,
        probe: probe === undefined ? undefined : start + probe,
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
    if (open <= lastClose) {
      add(open, start, text.indexOf("-->", open) + "-->".length);
    } else {
      getLines();
      add(open, start, (isShown) => nextShownLine(start, isShown));
    }
  }

  for (const match of text.matchAll(ATTRIBUTE)) {
    const value = match.index + match[0].length + match[1]!.length;
    const end = value + match[2]!.length;
    const probe = value + (/^["']/.test(match[2]!) ? 1 : 0);
    if (!/^(?:""|'')$/.test(match[2]!)) add(probe, match.index, end);
  }

  const brackets = matchingBrackets(text);
  for (const match of text.matchAll(/!\[(?!\]|\^[^\]\s]+\](?![([]))/g)) {
    const start = match.index + match[0].length;
    // A bracket in code can leave the others without a match.
    const end = brackets.get(start - 1) ?? text.indexOf("](", start);
    if (end >= 0) add(start, start, end);
  }
  // What sanitizeContent takes for alt text or a title, wherever GitHub does.
  let close = -1;
  for (const { index } of text.matchAll(/!\[(?!\])/g)) {
    const start = index + 2;
    if (close < start) close = text.indexOf("]", start);
    if (close < 0) break;
    if (/[([]/.test(text[close + 1] ?? "")) add(start, start, close);
  }
  let checked = 0;
  for (const { index } of text.matchAll(/\]\(/g)) {
    const url = Math.max(index + 2, checked);
    const paren = text.indexOf(")", index + 2);
    checked = Math.max(checked, paren < 0 ? text.length : paren);
    for (const match of text.slice(url, checked).matchAll(/\s+(["'])/g)) {
      const start = url + match.index;
      const open = start + match[0].length;
      const end = text.indexOf(match[1]!, open);
      if (end > open) add(open, start, end + 1);
    }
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
      // An image's own text is taken out, so it can't be what names its URL.
      const isAlt = text[match.index - 1] === "!";
      if (!isAlt && (!inside || match.index < inside.start)) {
        used.add(labelKey(match[1]!));
      }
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
      const block = /\n[ \t]*\n(?! {4}|\t|[ \t]*\n)|\n(?= {0,3}<!--)/g;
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
