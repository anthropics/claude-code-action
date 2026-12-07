import { parse, postprocess, preprocess } from "micromark";
import { htmlFlow, htmlText } from "micromark-core-commonmark";
import { gfmAutolinkLiteral } from "micromark-extension-gfm-autolink-literal";
import { gfmFootnote } from "micromark-extension-gfm-footnote";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTaskListItem } from "micromark-extension-gfm-task-list-item";
import { htmlBlockNames } from "micromark-util-html-tag-name";
import type {
  Code,
  Construct,
  Event,
  Extension,
  State,
  Token,
} from "micromark-util-types";
import { scanRaw, type Edit, type ScanState } from "./hidden-html";

/** Replaces content that could not be checked for hidden text. */
export const UNCHECKED_CONTENT =
  "[Content removed: it could not be checked for hidden text.]";

/** Ends content whose end could not be checked for hidden text. */
export const UNCHECKED_REST =
  "[The rest of the content was removed: it could not be checked for hidden text.]";

// Ordinary Markdown, even 64 KB of it, parses in well under a second. Some
// inputs (deeply nested lists, thousands of lazy lines) take the parser
// minutes, so parsing stops here and the content is not used.
const TIME_LIMIT_MS = 3000;

// Deep nesting slows the parser down quadratically, in places where it does
// not check the time limit. A line whose block quote and list markers, with
// the indentation among them, are wider than this is not parsed (thematic
// breaks aside); real comments do not come close.
const MAX_PREFIX_COLUMNS = 512;

// GitHub renders Markdown with cmark-gfm, which differs from micromark's
// CommonMark 0.31 in places. One is the list of tags that start an HTML
// block: micromark's has `search` in place of `source`. Align micromark with
// GitHub so that blocks start and end in the same places. The list is shared by every user of
// micromark in the process; nothing else in the action uses it.
if (!htmlBlockNames.includes("source")) {
  htmlBlockNames.push("source");
}
if (htmlBlockNames.includes("search")) {
  htmlBlockNames.splice(htmlBlockNames.indexOf("search"), 1);
}

// cmark-gfm takes a footnote label only if it is plain text. An escape, an
// entity, a code span or raw HTML in it leaves the call as text and the
// footnote unrendered; a definition's label can have a `[`, which no call
// can match.
const NOT_PLAIN_LABEL =
  /\\[!-/:-@[-`{-~]|&(?:#\d{1,7}|#[xX][\da-fA-F]{1,6}|[A-Za-z][A-Za-z\d]{1,31});|`[^]*`|<[A-Za-z!?/][^>]*>|\[/;

// The rendered elements GitHub writes a start and end tag for, which close
// a tag left open in raw HTML before them, and close elements left open
// inside them. A paragraph in a list is left out: in a tight list it has no
// tags.
const CONTAINERS = new Set([
  "atxHeading",
  "blockQuote",
  "listOrdered",
  "listUnordered",
  "paragraph",
  "setextHeading",
  "table",
  "tableData",
  "tableHeader",
  "tableRow",
]);
// Other tokens GitHub writes a tag for.
const BLOCKS = new Set([
  "codeFenced",
  "codeIndented",
  "listItemPrefix",
  "thematicBreak",
]);

export type StripOptions = {
  /** How long parsing may take, in milliseconds. For tests. */
  timeLimitMs?: number;
};

/**
 * Removes text that GitHub's rendered Markdown does not show, so that a
 * maintainer reading the thread sees what Claude is given (#2147).
 *
 * The content is tokenized with micromark (CommonMark and the GFM bare
 * URLs, tables, footnotes and task lists that GitHub supports), adjusted
 * where GitHub's renderer differs, so that code, raw HTML, definitions and containers are
 * found where GitHub finds them. The tokens are then read in the order
 * GitHub renders them, which is source order except that footnotes go to
 * the end:
 *
 * - Raw HTML is read the way a browser reads the rendered page (see
 *   hidden-html.ts). A comment opened there ends only at a later `-->` that
 *   is itself raw HTML, so Markdown between them is inside the comment.
 * - Link and footnote definitions are not shown, nor are their labels. Link
 *   definitions are removed, and the ones in use are listed at the end as
 *   `[link-n]: url`, with links that use them changed to `[text][link-n]`.
 *   Footnote labels become their numbers. Footnotes that nothing refers to,
 *   and second definitions of a label, are removed.
 * - Image descriptions and link titles are not shown, so they are removed.
 * - Table cells past the header row's count are not rendered.
 *
 * Code is otherwise left as written. Content without `<`, `[` or `|` has
 * nothing to remove and is returned as it is. Content that could not be
 * checked (too
 * slow to parse, nested too deeply, a label too long, a NUL, form feed or
 * vertical tab, or an unexpected error) is replaced with
 * {@link UNCHECKED_CONTENT}. Where raw HTML or a bare URL could end in more
 * than one place, everything from there on is removed and
 * {@link UNCHECKED_REST} is added at the end.
 */
export function stripHiddenMarkdown(
  content: string,
  { timeLimitMs = TIME_LIMIT_MS }: StripOptions = {},
): string {
  // micromark drops a leading BOM, which is invisible.
  content = content
    .replace(/^\uFEFF/, "")
    // Lone surrogates cannot be stored as UTF-8, so GitHub never has them.
    .replace(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
      "",
    );
  // Everything removed here starts with `<`, `[` or `|`.
  if (!/[<[|]/.test(content)) {
    return content;
  }
  try {
    return strip(content, timeLimitMs);
  } catch (error) {
    console.warn(
      `Replaced content that could not be checked for hidden text: ${error}`,
    );
    return UNCHECKED_CONTENT;
  }
}

function strip(content: string, timeLimitMs: number): string {
  const events = tokenize(content, timeLimitMs);
  const exits = matchExits(events);
  const token = (i: number): Token => events[i]![1];
  const text = (i: number) =>
    content.slice(token(i).start.offset, token(i).end.offset);
  const start = (i: number) => token(i).start.offset;
  const end = (i: number) => token(i).end.offset;

  /** The first child of the token at `i` with this type, or -1. */
  const child = (i: number, type: string): number => {
    for (let j = i + 1; j < exits[i]!; j = exits[j]! + 1) {
      if (token(j).type === type) {
        return j;
      }
    }
    return -1;
  };
  /** The first token under the one at `i` with this type, or -1. */
  const descendant = (i: number, type: string): number => {
    for (let j = i + 1; j < exits[i]!; j++) {
      if (events[j]![0] === "enter" && token(j).type === type) {
        return j;
      }
    }
    return -1;
  };

  const edits: Edit[] = [];
  const cut = (from: number, to: number) => {
    if (to > from) {
      edits.push({ start: from, end: to, text: "" });
    }
  };
  const bareUrl = firstUnclearBareUrl(content, events, exits);

  // First pass: definitions and extra table cells.
  const definitions = new Map<string, number>();
  const footnotes = new Map<string, number>();
  const footnoteDefinitions: number[] = [];
  const extraCells = new Map<number, number>();
  let columns = 0;
  for (let i = 0; i < events.length; i++) {
    if (events[i]![0] !== "enter") {
      continue;
    }
    switch (token(i).type) {
      case "definition": {
        const label = descendant(i, "definitionLabelString");
        const key = foldLabel(label === -1 ? "" : text(label));
        if (!definitions.has(key)) {
          definitions.set(key, i);
        }
        cut(start(i), end(i));
        i = exits[i]!;
        break;
      }
      case "gfmFootnoteDefinition": {
        const label = descendant(i, "gfmFootnoteDefinitionLabelString");
        const key = label === -1 ? "" : foldLabel(text(label));
        if (!footnotes.has(key)) {
          footnotes.set(key, i);
        }
        footnoteDefinitions.push(i);
        break;
      }
      case "tableRow": {
        const cells: number[] = [];
        let head = false;
        for (let j = i + 1; j < exits[i]!; j = exits[j]! + 1) {
          const type = token(j).type;
          if (type === "tableHeader" || type === "tableData") {
            cells.push(j);
            head ||= type === "tableHeader";
          }
        }
        if (head) {
          columns = cells.length;
        } else if (cells.length > columns) {
          const extra = cells[columns]!;
          extraCells.set(extra, exits[i]!);
          cut(start(extra), end(i));
        }
        break;
      }
    }
  }

  /**
   * The definition GitHub pairs with this label, or undefined if it might
   * pair none. GitHub folds case with its own (older) Unicode table; only
   * labels that are equal up to ASCII case are sure to pair. If another
   * definition comes first whose label is equal up to Unicode case, GitHub
   * may pair that one instead, so none is returned.
   */
  const byFold = (map: Map<string, number>) => {
    const firsts = new Map<string, number>();
    for (const [label, i] of map) {
      const fold = foldLabelUnicode(label);
      const first = firsts.get(fold);
      if (first === undefined || i < first) {
        firsts.set(fold, i);
      }
    }
    return firsts;
  };
  const folded = new Map([
    [definitions, byFold(definitions)],
    [footnotes, byFold(footnotes)],
  ]);
  const lookup = (map: Map<string, number>, label: string) => {
    const key = foldLabel(label);
    const definition = map.get(key);
    return definition !== undefined &&
      definition === folded.get(map)!.get(foldLabelUnicode(key))
      ? definition
      : undefined;
  };

  // GitHub numbers footnotes in the order they are first referred to, from
  // anywhere in the Markdown (an unused footnote included), and renders only
  // those, after the rest of the page.
  const numbers = new Map<number, number>();
  for (let i = 0; i < events.length; i++) {
    if (events[i]![0] !== "enter") {
      continue;
    }
    const cellsEnd = extraCells.get(i);
    if (cellsEnd !== undefined) {
      i = cellsEnd;
    } else if (token(i).type === "gfmFootnoteCall") {
      const definition = footnoteFor(i);
      if (definition !== undefined && !numbers.has(definition)) {
        numbers.set(definition, numbers.size + 1);
      }
    }
  }
  for (const i of footnoteDefinitions) {
    if (!numbers.has(i)) {
      cut(start(i), end(i));
    }
  }

  /** The footnote definition GitHub renders for this call, if any. */
  function footnoteFor(call: number): number | undefined {
    const label = child(call, "gfmFootnoteCallString");
    if (label === -1 || NOT_PLAIN_LABEL.test(text(label))) {
      return undefined;
    }
    const definition = lookup(footnotes, text(label));
    if (definition === undefined) {
      return undefined;
    }
    const defLabel = descendant(definition, "gfmFootnoteDefinitionLabelString");
    return defLabel === -1 || NOT_PLAIN_LABEL.test(text(defLabel))
      ? undefined
      : definition;
  }

  // Second pass, in the order GitHub renders the page.
  let state: ScanState = { kind: "data" };
  const visible = () => state.kind === "data";
  // A comment or element left open hides everything rendered after it, so
  // its cut is split around the footnotes, which are rendered elsewhere.
  const suspend = (offset: number) => {
    if (state.kind !== "data") {
      cut(state.start, offset);
    }
  };
  const resume = (offset: number) => {
    if (state.kind !== "data") {
      state = { ...state, start: offset };
    }
  };

  // The rendered elements around the current token (by exit index), and
  // what their tags close.
  const opened: number[] = [];
  // Where the last HTML node ends. A tag left open there is closed by the
  // next tag GitHub writes; if only whitespace comes between, it is kept.
  let htmlEnd = 0;
  const closeTag = (offset: number) => {
    if (state.kind === "tag" || state.kind === "bogus") {
      const from = Math.max(htmlEnd, state.start);
      const gap = from < offset && /^\s*$/.test(content.slice(from, offset));
      cut(state.start, gap ? from : offset);
      state = { kind: "data" };
    } else if (state.kind === "quoted") {
      state = { kind: "rest", start: state.start };
    }
  };

  // Definitions in use, numbered in the order they are first used, as
  // `[link-n]: url` lines.
  const linkNumbers = new Map<number, number>();
  const linkDefinitions: string[] = [];
  const definitionNumber = (definition: number) => {
    let number = linkNumbers.get(definition);
    if (number === undefined) {
      number = linkNumbers.size + 1;
      linkNumbers.set(definition, number);
      const destination = child(definition, "definitionDestination");
      linkDefinitions.push(
        `[link-${number}]: ${destination === -1 ? "<>" : text(destination)}`,
      );
    }
    return number;
  };

  // A link's or image's title is not shown.
  const resource = (i: number) => {
    const destination = child(i, "resourceDestination");
    const title = child(i, "resourceTitle");
    if (title !== -1) {
      cut(destination === -1 ? start(i) + 1 : end(destination), end(title));
    }
  };

  // Links and images that use a definition. The label is not shown, so the
  // reference becomes the definition's number: `[text][label]`, `[text][]`
  // and `[text]` all become `[text][link-n]`.
  const reference = (i: number) => {
    const label = child(i, "label");
    const labelText = label === -1 ? -1 : child(label, "labelText");
    const ref = child(i, "reference");
    const refString = ref === -1 ? -1 : child(ref, "referenceString");
    const name =
      refString !== -1
        ? text(refString)
        : labelText !== -1
          ? text(labelText)
          : "";
    const definition = lookup(definitions, name);
    if (definition !== undefined) {
      const from = ref === -1 ? end(i) : start(ref);
      edits.push({
        start: from,
        end: end(i),
        text: `[link-${definitionNumber(definition)}]`,
      });
    } else if (ref !== -1) {
      // GitHub may still pair it, and then the label is not shown.
      cut(start(ref), end(i));
    }
  };

  // The links being walked, and whether their start tag, which holds the
  // URL, is shown.
  const links: Array<{ link: number; shown: boolean }> = [];

  const isList = (exit: number | undefined) => {
    const type = exit === undefined ? "" : token(exit).type;
    return type === "listOrdered" || type === "listUnordered";
  };

  const walk = (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      const [kind] = events[i]!;
      if (kind === "exit") {
        const top = links[links.length - 1];
        if (top && exits[top.link] === i) {
          links.pop();
          if (child(top.link, "resource") === -1 && visible()) {
            if (top.shown) {
              reference(top.link);
            } else {
              // The URL is hidden; the label never shows.
              const ref = child(top.link, "reference");
              if (ref !== -1) {
                cut(start(ref), end(top.link));
              }
            }
          }
        }
        if (opened[opened.length - 1] === i) {
          opened.pop();
          closeTag(end(i));
        }
        continue;
      }
      if (bareUrl !== -1 && start(i) >= bareUrl && state.kind !== "rest") {
        // Nothing from here on is checked, so nothing is listed either.
        state = {
          kind: "rest",
          start: state.kind === "data" ? bareUrl : state.start,
        };
      }
      const cellsEnd = extraCells.get(i);
      if (cellsEnd !== undefined) {
        // To the row's exit, which is walked.
        i = cellsEnd - 1;
        continue;
      }
      const type = token(i).type;
      if (type === "paragraph" && isList(opened[opened.length - 1])) {
        // GitHub writes `<p>` here in a loose list, and in a tight list
        // the paragraph's first inline tag closes a tag left open. Neither
        // is modelled, so a tag left open hides the rest.
        if (
          state.kind === "tag" ||
          state.kind === "bogus" ||
          state.kind === "quoted"
        ) {
          state = { kind: "rest", start: state.start };
        }
      } else if (CONTAINERS.has(type)) {
        closeTag(start(i));
        opened.push(exits[i]!);
      } else if (BLOCKS.has(type)) {
        closeTag(start(i));
      }
      switch (type) {
        case "codeFenced":
        case "codeIndented":
        case "codeText":
        case "definition":
          i = exits[i]!;
          break;
        case "gfmFootnoteDefinition":
          suspend(start(i));
          resume(end(i));
          i = exits[i]!;
          break;
        case "htmlFlow":
        case "htmlText":
          state = scanHtml(i);
          i = exits[i]!;
          break;
        case "link":
          // The link's text is walked as usual: raw HTML in it is rendered.
          links.push({ link: i, shown: visible() });
          break;
        case "resource":
          if (visible()) {
            if (links[links.length - 1]?.shown) {
              resource(i);
            } else {
              // A comment hid the start tag, and with it the URL and title.
              cut(start(i), end(i));
            }
          }
          i = exits[i]!;
          break;
        case "image":
          // The description becomes the `alt` attribute, which is not shown;
          // raw HTML in it is escaped there, so it is not scanned.
          if (visible()) {
            const label = child(i, "label");
            const alt = label === -1 ? -1 : child(label, "labelText");
            const res = child(i, "resource");
            if (res !== -1) {
              resource(res);
            } else {
              reference(i);
            }
            if (alt !== -1) {
              cut(start(alt), end(alt));
            }
          }
          i = exits[i]!;
          break;
        case "gfmFootnoteCall": {
          const label = child(i, "gfmFootnoteCallString");
          if (visible() && label !== -1) {
            const definition = footnoteFor(i);
            const number =
              definition === undefined ? undefined : numbers.get(definition);
            if (number !== undefined) {
              edits.push({
                start: start(label),
                end: end(label),
                text: `${number}`,
              });
            } else if (NOT_PLAIN_LABEL.test(text(label))) {
              // Shown as text, which GitHub drops from a code span or raw
              // HTML on; escapes and entities go too, to be safe.
              cut(
                start(label) + text(label).search(NOT_PLAIN_LABEL),
                end(label),
              );
            } else {
              // GitHub may still pair it, and then the label is not shown.
              cut(start(label), end(label));
            }
          }
          i = exits[i]!;
          break;
        }
      }
    }
  };

  function scanHtml(i: number): ScanState {
    let value = "";
    const segments: Array<{ value: number; source: number }> = [];
    for (let j = i + 1; j < exits[i]!; j++) {
      if (events[j]![0] !== "enter") {
        continue;
      }
      const type = token(j).type;
      if (type === "htmlFlowData" || type === "htmlTextData") {
        segments.push({ value: value.length, source: start(j) });
        value += text(j);
      } else if (type === "lineEnding") {
        segments.push({ value: value.length, source: start(j) });
        value += "\n";
      }
    }
    const nodeEnd = end(i);
    const toSource = (offset: number) => {
      let low = 0;
      let high = segments.length - 1;
      while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (segments[mid]!.value <= offset) {
          low = mid;
        } else {
          high = mid - 1;
        }
      }
      const segment = segments[low];
      if (!segment) {
        return nodeEnd;
      }
      return Math.min(nodeEnd, segment.source + (offset - segment.value));
    };
    htmlEnd = nodeEnd;
    if (token(i).type === "htmlText" && endsLater(value)) {
      return {
        kind: "rest",
        start: state.kind === "data" ? start(i) : state.start,
      };
    }
    return scanRaw(value, toSource, state, edits);
  }

  walk(0, events.length);
  suspend(content.length);

  // The footnotes section, and each footnote in it, starts with tags.
  closeTag(content.length);
  for (const [i, number] of [...numbers].sort((a, b) => a[1] - b[1])) {
    resume(start(i));
    const label = descendant(i, "gfmFootnoteDefinitionLabelString");
    if (visible() && label !== -1) {
      edits.push({ start: start(label), end: end(label), text: `${number}` });
    }
    opened.push(exits[i]!);
    walk(i + 1, exits[i]!);
    opened.pop();
    suspend(end(i));
    closeTag(end(i));
  }

  // Text from an unclear bare URL on, or after HTML whose end could not be
  // found, is removed, and a notice says so.
  if (bareUrl !== -1 || (state as ScanState).kind === "rest") {
    if (bareUrl !== -1) {
      cut(bareUrl, content.length);
    }
    console.warn("Removed the end of content that could not be checked");
    edits.push({
      start: content.length,
      end: content.length,
      text: `\n\n${UNCHECKED_REST}`,
    });
  }
  if (linkDefinitions.length > 0) {
    edits.push({
      start: content.length,
      end: content.length,
      text: `\n\n${linkDefinitions.join("\n")}`,
    });
  }

  return applyEdits(content, edits);
}

// Tokens whose text is not read as Markdown, so a bare URL cannot start in
// them.
const NOT_MARKDOWN = new Set([
  "autolink",
  "codeFenced",
  "codeIndented",
  "codeText",
  "definition",
  "htmlFlow",
  "htmlText",
  "literalAutolink",
  "reference",
  "resource",
]);

/**
 * Where the first bare URL starts whose end micromark may not find where
 * cmark-gfm does, or -1. cmark-gfm takes a bare URL up to the next
 * whitespace or `<`, so a backtick, `\\` or `[` in that run is part of the
 * link, not a code span, an escape or a footnote. micromark's rules for
 * where a bare URL starts and ends differ (`ftp://`, Unicode spaces, `](`),
 * so a run with one of them is not checked.
 */
function firstUnclearBareUrl(
  content: string,
  events: Event[],
  exits: number[],
): number {
  const skipped: Array<[number, number]> = [];
  const starts: number[] = [];
  for (let i = 0; i < events.length; i++) {
    const token = events[i]![1];
    if (events[i]![0] !== "enter" || !NOT_MARKDOWN.has(token.type)) {
      continue;
    }
    if (
      token.type === "literalAutolink" &&
      events[i + 1]![1].type !== "literalAutolinkEmail"
    ) {
      starts.push(token.start.offset);
    }
    skipped.push([token.start.offset, token.end.offset]);
    i = exits[i]!;
  }
  // Any URL cmark-gfm may link, also where micromark does not.
  const scheme = /(?:https?|ftp):\/\/|www\./gi;
  let k = 0;
  for (let m = scheme.exec(content); m; m = scheme.exec(content)) {
    while (k < skipped.length && skipped[k]![1] <= m.index) {
      k++;
    }
    if (k === skipped.length || skipped[k]![0] > m.index) {
      starts.push(m.index);
    }
  }
  starts.sort((a, b) => a - b);

  // The next whitespace or `<`, and the next backtick, `\\` or `[`, found
  // once for each run.
  const runEnd = nextMatch(content, /[ \t\r\n<]/g);
  const special = nextMatch(content, /[`\\[]/g);
  for (const start of starts) {
    if (special(start) < runEnd(start)) {
      return start;
    }
  }
  return -1;
}

/** Finds the next match at or after an offset, for offsets in order. */
function nextMatch(content: string, pattern: RegExp) {
  let from = 0;
  let at = -1;
  return (offset: number) => {
    if (at === -1 || offset < from || offset > at) {
      pattern.lastIndex = offset;
      at = pattern.exec(content)?.index ?? content.length;
    }
    from = offset;
    return at;
  };
}

function tokenize(content: string, timeLimitMs: number): Event[] {
  const deadline = performance.now() + timeLimitMs;
  const extensions: Extension[] = [
    // A bare URL is a link on GitHub, and a backtick, `\\` or `[` in it is
    // part of the URL, not a code span, an escape or a footnote (see
    // firstUnclearBareUrl).
    gfmAutolinkLiteral(),
    gfmFootnote(),
    gfmTable(),
    gfmTaskListItem(),
    // Emphasis hides nothing, and is the slowest construct on some inputs.
    // Raw HTML is read with GitHub's rules for declarations (below).
    { disable: { null: ["attention", "htmlFlow", "htmlText"] } },
    {
      flow: { 60: withoutDeclarations(htmlFlow, false) },
      text: { 60: withoutDeclarations(htmlText, true) },
    },
    timeLimit(deadline),
  ];
  return postprocess(
    parse({ extensions })
      .document()
      .write(preprocess()(prepare(content), undefined, true)),
  );
}

/**
 * Returns a copy of the content, with the same length so that offsets still
 * point into the original, in which micromark finds what cmark-gfm finds.
 * Throws for content it cannot align.
 */
function prepare(content: string): string {
  // cmark-gfm reads form feed and vertical tab as whitespace in some places
  // and as text in others, and micromark reads them as text everywhere. NUL
  // is not checked either.
  if (/[\0\f\v]/.test(content)) {
    throw new Error("Markdown has a NUL, form feed or vertical tab");
  }
  const lines = content.split(/(\r\n|\r|\n)/);
  for (let n = 0; n < lines.length; n += 2) {
    const line = lines[n]!;
    const prefix = /^[ \t]*(?:(?:>|[-+*]|\d{1,9}[.)])[ \t]*)*/.exec(line)![0];
    if (
      columns(prefix) > MAX_PREFIX_COLUMNS &&
      /[^ \t]/.test(prefix) &&
      !isThematicBreak(line)
    ) {
      throw new Error("Markdown is nested too deeply");
    }
    let rest = line.slice(prefix.length);
    // The label of a footnote definition ends at the first `]` in cmark-gfm,
    // and can have a `[` and be of any length. In micromark, a `\\` before
    // the `]` would escape it.
    rest = rest.replace(/^\[\^([^\]\t\n\r ]+)\]:/, (_match, label: string) => {
      if (label.length > 999) {
        throw new Error("Footnote label is too long");
      }
      label = label.replace(/\[/g, "x");
      if (/(?:^|[^\\])(?:\\\\)*\\$/.test(label)) {
        label = label.slice(0, -1) + "x";
      }
      return `[^${label}]:`;
    });
    lines[n] = prefix + rest;
  }
  let copy = lines.join("");
  // cmark-gfm takes link labels of up to 1000 characters, micromark 999.
  if (/\[(?:[^\][\\]|\\[^]){1000,}\]:/.test(copy)) {
    throw new Error("Link label is too long");
  }
  // cmark-gfm takes CDATA in any case.
  copy = copy.replace(/<!\[cdata\[/gi, "<![CDATA[");
  // A footnote call followed by a link's destination or label is a link in
  // cmark-gfm.
  copy = copy.replace(/\[\^([^\]\s[]+\](?=\(|\[(?!\^)))/g, "[x$1");
  return copy;
}

/** The width of a line prefix, with tabs to the next multiple of 4. */
function columns(prefix: string): number {
  let width = 0;
  for (const c of prefix) {
    width = c === "\t" ? width + 4 - (width % 4) : width + 1;
  }
  return width;
}

function isThematicBreak(line: string): boolean {
  return /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line);
}

/**
 * Whether cmark-gfm would read past the end of this inline comment,
 * processing instruction or CDATA section: it skips a closer that comes
 * right after an extra `-`, `?` or `]` (`--->`, `??>`, `]]]>`).
 */
function endsLater(value: string): boolean {
  return (
    (value.startsWith("<!--") && value.length >= 8 && value.endsWith("--->")) ||
    (value.startsWith("<?") && value.length >= 5 && value.endsWith("??>")) ||
    (value.startsWith("<![CDATA[") &&
      value.length >= 13 &&
      value.endsWith("]]]>"))
  );
}

/**
 * The construct, except that it does not take what CommonMark 0.31 reads as
 * a declaration and GitHub does not: `<!` and a lowercase letter, and inline,
 * also `<!` and uppercase letters not followed by whitespace.
 */
function withoutDeclarations(construct: Construct, inline: boolean): Construct {
  const declaration: Construct = {
    partial: true,
    tokenize(effects, ok, nok) {
      const done =
        (next: State): State =>
        (code) => {
          effects.exit("data");
          return next(code);
        };
      const upper = (code: Code): State | undefined => {
        if (code !== null && code >= 65 && code <= 90) {
          effects.consume(code);
          return upper;
        }
        // GitHub wants whitespace after the name.
        return code !== null && (code < 0 || code === 32)
          ? done(nok)(code)
          : done(ok)(code);
      };
      const letter = (code: Code): State | undefined => {
        if (code !== null && code >= 97 && code <= 122) {
          return done(ok)(code);
        }
        if (inline && code !== null && code >= 65 && code <= 90) {
          effects.consume(code);
          return upper;
        }
        return done(nok)(code);
      };
      const bang = (code: Code): State | undefined => {
        if (code !== 33) {
          return done(nok)(code);
        }
        effects.consume(code);
        return letter;
      };
      return (code) => {
        effects.enter("data");
        effects.consume(code);
        return bang;
      };
    },
  };
  return {
    ...construct,
    name: `${construct.name}GitHub`,
    tokenize(effects, ok, nok) {
      return effects.check(
        declaration,
        nok,
        construct.tokenize.call(this, effects, ok, nok),
      );
    },
  };
}

/**
 * A construct that never matches; it is tried at every character, and stops
 * the parse by throwing once the deadline has passed.
 */
function timeLimit(deadline: number): Extension {
  const check: Construct = {
    tokenize(_effects, _ok, nok) {
      if (performance.now() > deadline) {
        throw new Error("Markdown took too long to parse");
      }
      return nok;
    },
  };
  const everywhere = { null: [check] };
  return {
    document: everywhere,
    flow: everywhere,
    text: everywhere,
    string: everywhere,
  };
}

function matchExits(events: Event[]): number[] {
  const exits: number[] = new Array(events.length);
  const open: number[] = [];
  for (let i = 0; i < events.length; i++) {
    if (events[i]![0] === "enter") {
      open.push(i);
    } else {
      const enter = open.pop();
      if (enter === undefined || events[enter]![1] !== events[i]![1]) {
        throw new Error("Unbalanced Markdown tokens");
      }
      exits[enter] = i;
    }
  }
  if (open.length > 0) {
    throw new Error("Unbalanced Markdown tokens");
  }
  return exits;
}

/** Labels that are equal up to whitespace and ASCII case; GitHub pairs them. */
function foldLabel(label: string): string {
  return label
    .replace(/[\t\n\r ]+/g, " ")
    .trim()
    .replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}

/** Labels that are equal up to Unicode case; GitHub may pair them. */
function foldLabelUnicode(label: string): string {
  return label.toLowerCase().toUpperCase().toLowerCase();
}

function applyEdits(content: string, edits: Edit[]): string {
  if (edits.length === 0) {
    return content;
  }
  // By start; at the same start, insertions and shorter edits first.
  edits.sort((a, b) => a.start - b.start || a.end - b.end);

  // Merge overlapping edits: the text of a covered edit is dropped.
  const merged: Edit[] = [];
  for (const edit of edits) {
    const last = merged[merged.length - 1];
    if (last && edit.start < last.end) {
      if (edit.end > last.end) {
        last.end = edit.end;
        last.text = "";
      }
      continue;
    }
    merged.push({ ...edit });
  }

  let out = "";
  let pos = 0;
  for (const edit of merged) {
    out += content.slice(pos, edit.start) + edit.text;
    pos = edit.end;
  }
  return out + content.slice(pos);
}
