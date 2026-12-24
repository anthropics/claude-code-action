// Finds the request in the text that the person who triggered the run typed.
//
// Claude Code runs a slash command at the start of the request and attaches the files
// that it mentions with @. The text can quote other people, who may have hidden or
// disarmed such things in it, so the request keeps to these rules:
//
// 1. It is everything after the first trigger phrase, exactly as typed apart from its line
//    endings and tokens, which are redacted. Nothing is decoded or taken out of it, because that could turn text that does
//    nothing into a command or a mention. It starts and ends nowhere else, because a later
//    phrase or the end of a part that is hidden can be somebody else's.
// 2. GitHub's page shows all of it, and shows the phrase as the person's own words: not in
//    a quote, in code, in a folded section or the like.
//
// What the page shows is compared with the text character by character. Whatever the
// comparison doesn't know counts as not shown, so it needs no list of ways to hide text.

import { randomBytes } from "crypto";
import { GITHUB_SERVER_URL } from "../api/config";
import {
  decodeEntities,
  isDrawn,
  isNotDisplayed,
  isTiny,
} from "./html-to-text";
import { sanitizeContent, stripInvisibleCharacters } from "./sanitizer";

/** Returns the HTML GitHub shows for some Markdown, or undefined if it can't. */
export type Render = (markdown: string) => Promise<string | undefined>;

export type TypedText = {
  /** Whether GitHub could render it, if that was needed. */
  isRendered: boolean;
  /** Whether the page shows everything that was typed. */
  isShown: boolean;
  /** Whether text follows the trigger phrase, shown or not. */
  hasRequest: boolean;
  /** The request, or undefined if there is none that keeps to the rules. */
  request: string | undefined;
  /**
   * What the request has after an @ where Claude Code could take it as a file, but a
   * quote, code or the like sets it apart, or it is in a link's URL, so that it can be
   * somebody else's.
   */
  quotedMentions: string[];
};

type Phrase = {
  start: number;
  end: number;
  /** As in checkContainsTrigger */
  isByItself: boolean;
  isQuoted: boolean;
};

/** Each place in a text that has the trigger phrase, also in a word or a quote. */
export function* findPhrases(text: string, phrase: string): Generator<Phrase> {
  if (!phrase) return;
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const { 0: match, index: start } of text.matchAll(
    new RegExp(escaped, "gi"),
  )) {
    const end = start + match.length;
    const line = text.slice(text.lastIndexOf("\n", start) + 1, start);
    // \s has U+FEFF, which can't be seen.
    const isByItself =
      /^(?:$|[^\S\uFEFF])/.test(text.charAt(start - 1)) &&
      /^(?:$|[^\S\uFEFF]|[.,!?;:])/.test(text.charAt(end));
    yield { start, end, isByItself, isQuoted: QUOTED_LINE.test(line) };
  }
}

/** Where the quote starts that a place in the text is in, or the place if it's in none. */
export function quoteStart(text: string, place: number): number {
  const lines = text.slice(0, place).split("\n");
  let first = lines.length;
  while (first > 0 && QUOTED_LINE.test(lines[first - 1]!)) first--;
  if (first === lines.length) return place;
  return lines.slice(0, first).reduce((sum, line) => sum + line.length + 1, 0);
}

/**
 * The text with known hidden forms taken out of each quote in it, by itself, and of each
 * part between them if `isAll`.
 */
export function cleanQuotes(text: string, isAll = false): string {
  const parts: { isQuoted: boolean; lines: string[] }[] = [];
  for (const line of text.split("\n")) {
    const isQuoted = QUOTED_LINE.test(line);
    const part = parts.at(-1);
    if (part?.isQuoted === isQuoted) part.lines.push(line);
    else parts.push({ isQuoted, lines: [line] });
  }
  return parts
    .map(({ isQuoted, lines }) => {
      const part = lines.join("\n");
      return isQuoted || isAll ? sanitizeContent(part) : part;
    })
    .join("\n");
}

export async function readTypedText(
  text: string,
  phrase: string,
  render: Render,
): Promise<TypedText> {
  // It ends a line for GitHub, but Claude Code sees the next line as the same one.
  const hasLoneReturn = /\r(?!\n)/.test(text);
  text = text.replace(/\r\n?/g, "\n");
  const [found] = findPhrases(text, phrase);
  const typed = found ? trimmed(text.slice(found.end)) : "";
  // These can have the page show the text backwards.
  const isOverridden = /[\u202D\u202E]/.test(text);
  const isOwn = found?.isByItself && !found.isQuoted;
  const canBeUsed = !!typed && !!isOwn && !hasLoneReturn && !isOverridden;
  if (isPlain(text)) {
    return {
      isRendered: true,
      isShown: true,
      hasRequest: !!typed,
      request: canBeUsed ? typed : undefined,
      quotedMentions: [],
    };
  }

  // A mark after the phrase finds the same one on the page.
  const mark = `x${randomBytes(8).toString("hex")}x`;
  const [html, markedHtml] = await Promise.all([
    render(text),
    found && canBeUsed
      ? render(`${text.slice(0, found.end)}${mark}${text.slice(found.end)}`)
      : undefined,
  ]);
  const page = html === undefined ? undefined : readPage(html);
  const isRendered = !!page && !(canBeUsed && markedHtml === undefined);
  const position =
    page && markedHtml !== undefined
      ? positionOf(mark, readPage(markedHtml), page)
      : undefined;
  const shown =
    page && position !== undefined
      ? compare(text, found!.end, page, position)
      : undefined;
  return {
    isRendered,
    isShown: !!page && compare(text, 0, page, 0).end === text.length,
    hasRequest: !!typed,
    request: shown?.end === text.length ? typed : undefined,
    quotedMentions: shown?.quotedMentions ?? [],
  };
}

/** Where the mark is on the page, unless it is set apart there or changed something else. */
function positionOf(
  mark: string,
  markedPage: Page,
  page: Page,
): number | undefined {
  const position = markedPage.text.indexOf(mark);
  if (position < 0 || markedPage.isApart[position]) return undefined;
  const unmarked = markedPage.text.replace(mark, "");
  // GitHub writes a person's name as they do, but not with a mark after it.
  return unmarked.length === page.text.length &&
    unmarked.toLowerCase() === page.text.toLowerCase()
    ? position
    : undefined;
}

/**
 * Whether the text has only characters with which Markdown can't hide, quote or fold
 * anything, so that there is no need to have GitHub render it.
 */
function isPlain(text: string): boolean {
  return (
    /^[\p{L}\p{M}\p{N} \n.,;:?!'"()/#@+=%*_-]*$/u.test(text) &&
    // Code, also in a list
    !text.includes("    ") &&
    !text.includes("\uFE0F") &&
    stripInvisibleCharacters(text) === text
  );
}

// Unlike trim, this keeps U+FEFF, which can't be seen.
function trimmed(text: string): string {
  const isSpace = (i: number) => /\s/.test(text[i]!) && text[i] !== "\uFEFF";
  let start = 0;
  let end = text.length;
  while (start < end && isSpace(start)) start++;
  while (end > start && isSpace(end - 1)) end--;
  return text.slice(start, end);
}

type Link = { href: string; start: number; end: number; isMention: boolean };

/** What a page shows, without white space, which Markdown changes. */
type Page = {
  text: string;
  /** For each character, whether something other than INLINE and BLOCK is around it. */
  isApart: boolean[];
  isQuote: boolean[];
  /** For each character, whether there is white space or a new block right before it. */
  isSpaced: boolean[];
  linksFrom: Map<number, Link>;
  linksTo: Map<number, Link>;
  /** By the place in the text that they are at */
  images: { position: number; src?: string }[];
};

// What the page has around the person's own words. Anything else can set text apart, such
// as a quote, code, a folded section, a footnote, or text that is struck out or tiny.
const INLINE = /^(?:a|b|em|i|img|input|span|strong|g-emoji)$/;
const BLOCK =
  /^(?:div|h[1-6]|li|markdown-accessiblity-table|ol|p|table|tbody|td|th|thead|tr|ul)$/;

// The classes of blocks that GitHub makes of what was typed. Others hold what it adds, such
// as the lines of a file that a link leads to, which other people can have written.
const TYPED_CLASS =
  /(?:^| )(?:snippet-clipboard-content|highlight-(?:source|text)-\S+|markdown-heading|email-\S+)(?: |$)/;
const ISSUE_REFERENCE = /^(?:(?:[\w.-]+\/[\w.-]+)?#|GH-)\d+(?:\(\w+\))?$/i;
// Stands for something that the text can't have
const NOT_TYPED = "\0";

function readPage(html: string): Page {
  const page: Page = {
    text: "",
    isApart: [],
    isQuote: [],
    isSpaced: [],
    linksFrom: new Map(),
    linksTo: new Map(),
    images: [],
  };
  let hidden = 0;
  let apart = 0;
  let quotes = 0;
  let pendingText = "";
  let isSpaced = true;
  const write = (text: string) => {
    page.text += text;
    for (let i = 0; i < text.length; i++) {
      page.isApart.push(apart > 0);
      page.isQuote.push(quotes > 0);
      page.isSpaced.push(i === 0 && isSpaced);
    }
    isSpaced = false;
  };

  const start = (el: HTMLRewriterTypes.Element) => {
    const from = page.text.length;
    const tag = el.tagName;
    const isInline = INLINE.test(tag) || /^(?:code|del|tt)$/.test(tag);
    if (!isInline) isSpaced = true;
    // One that is too small to see isn't on the list, so it counts as not shown.
    if (hidden === 0 && tag === "img" && !isTiny(el)) {
      // GitHub has its own copies of images.
      const src =
        el.getAttribute("data-canonical-src") ?? el.getAttribute("src");
      page.images.push({
        position: from,
        src: src ? decodeEntities(src) : undefined,
      });
    }
    if (!el.canHaveContent) return;
    const blockClass =
      /^(?:div|p|table)$/.test(tag) && el.getAttribute("class");
    const isAdded = !!blockClass && !TYPED_CLASS.test(blockClass);
    if (hidden === 0 && isAdded) write(NOT_TYPED);
    if (hidden > 0 || isAdded || isNotDisplayed(el) || isDrawn(el)) {
      hidden++;
      el.onEndTag(() => {
        hidden--;
      });
      return;
    }
    if (!INLINE.test(tag)) {
      const isOwn = BLOCK.test(tag);
      const isQuote = tag === "blockquote";
      if (!isOwn) apart++;
      if (isQuote) quotes++;
      el.onEndTag(() => {
        if (!isOwn) apart--;
        if (isQuote) quotes--;
        if (!isInline) isSpaced = true;
      });
    } else if (tag === "a") {
      const href = decodeEntities(el.getAttribute("href") ?? "");
      const kind = el.getAttribute("class") ?? "";
      const isMention = /\b(?:user|team)-mention\b/.test(kind);
      el.onEndTag(() => {
        // GitHub can show an issue's title, which is whatever its author wrote.
        if (
          /\bissue-link\b/.test(kind) &&
          !ISSUE_REFERENCE.test(page.text.slice(from))
        ) {
          page.text = page.text.slice(0, from);
          for (const list of [page.isApart, page.isQuote, page.isSpaced]) {
            list.length = from;
          }
          const number = /\/(\d+)(?:#|$)/.exec(href)?.[1];
          write(number ? `#${number}` : NOT_TYPED);
        }
        const link = { href, start: from, end: page.text.length, isMention };
        if (link.end === from) return;
        page.linksFrom.set(from, link);
        page.linksTo.set(link.end, link);
      });
    }
  };

  new HTMLRewriter()
    .on("*", { element: start })
    .onDocument({
      text(chunk) {
        if (hidden > 0) return;
        // A long text can come in pieces, which could cut an entity in two.
        pendingText += chunk.text;
        if (!chunk.lastInTextNode) return;
        const parts = decodeEntities(pendingText).split(/\s+/);
        pendingText = "";
        for (const [i, part] of parts.entries()) {
          if (i > 0) isSpaced = true;
          if (!part) continue;
          write(part);
        }
      },
    })
    .transform(html);
  return page;
}

const isInvisible = (char: string): boolean =>
  /[\p{Cc}\uFE0F]/u.test(char) || !stripInvisibleCharacters(char);
// These join or change characters that are shown: emoji, keycaps, and letters other than
// Latin ones. One at a time, because a run of them could hold a message.
export const JOINER =
  /(?<=\p{Extended_Pictographic})\uFE0F|(?<=[\p{Extended_Pictographic}\uFE0F\p{Emoji_Modifier}])\u200D(?=\p{Extended_Pictographic})|(?<=[\d#*])\uFE0F(?=\u20E3)|(?<=(?=[^\0-\u02FF])[\p{L}\p{M}])[\u200C\u200D](?=(?=[^\0-\u02FF])[\p{L}\p{M}])/uy;
// A line of only these shows nothing, or a line across the page, and sets off what is
// around it, such as a table's header.
const RULE = /[-=*_|: \t]+(?=\n|$)/y;
// Marks at the start of a line that the page shows as a quote, a heading or a list
const LINE_MARK =
  /(?:>|#{1,6}(?=[ \t])|(?:[-+*]|\d{1,9}[.)])(?=[ \t])(?:[ \t]+\[[ xX]\](?=[ \t]))?)/y;
const QUOTED_LINE = /^(?:[ \t]|(?:[-+*]|\d{1,9}[.)])[ \t])*>/;
// A code block's fence with its language, or one that ends it
const FENCE = /(?:`{3,}|~{3,})[ \t]*(?:[\w+#-]{1,20}[ \t]*)?(?=\n|$)/y;
// What is before an @ that Claude Code can take for a file: white space, or the punctuation
// of some languages. A command's arguments lose quotation marks and backslashes first.
const BEFORE_MENTION = /[^!#-&(-[\]-~]/;
// Tags that hide nothing for good: what is in a folded section counts as set apart.
const PLAIN_TAG = /<\/?(?:details|summary|br) ?\/?>/iy;
const FORMATTING = /[*_~`\\|[\]]/g;
const URL_TYPED = /https?:\/\/[^\s<>]+/y;
const COMMIT = /(?:([\w.-]{1,100}\/[\w.-]{1,100})@)?([0-9a-f]{7,40})(?!\w)/y;
const ISSUE = /([\w.-]{1,100}\/[\w.-]{1,100})?#(\d+)/y;
const LINK_END = /\]\(((?:[^\s()<>\\]|\([^\s()<>\\]*\))+)\)/y;
const AUTOLINK = /<([^\s<>]+)>/y;
// A name between colons, and the emoji that GitHub shows for it
const EMOJI_NAME = /:[\w+-]{1,40}:/y;
const EMOJI =
  /(?:\p{Regional_Indicator}{2}|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic})*)/uy;
// An image as GitHub writes one that is uploaded. Its description isn't shown, so it can
// only have what devices name a picture.
const NAME =
  "(?:[Ii]mage|IMG|[Ss]creen[ _-]?[Ss]hot|CleanShot|from|at|AM|PM|[\\d ._:()\u202F-]){0,40}";
const IMAGE = new RegExp(
  `!\\[${NAME}\\]\\((https?://[^\\s()<>"]+)\\)|<img (?:(?:width|height)="\\d+" )*alt="${NAME}" src="(https?://[^\\s()<>"]+)" ?/?>`,
  "y",
);
const UPLOAD = new RegExp(
  `^${GITHUB_SERVER_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/user-attachments/assets/[0-9a-f-]{36}$`,
);

type Comparison = {
  /** The first character of the text that the page doesn't show, or its length. */
  end: number;
  quotedMentions: string[];
};

/** Compares the text from `start` with the page from `position`. */
function compare(
  text: string,
  start: number,
  page: Page,
  position: number,
): Comparison {
  let i = start;
  // Right after the last character that was found on the page
  let shownEnd = start;
  const quotedMentions: string[] = [];
  let nextImage = page.images.findIndex((image) => image.position >= position);
  if (nextImage < 0) nextImage = page.images.length;
  // Right after the marks that a line starts with
  let isLineStart = start === 0;
  // Right after a line ending or a quote's mark
  let canBeRule = isLineStart;
  let isQuoted = false;
  const matchAt = (pattern: RegExp) => {
    pattern.lastIndex = i;
    return pattern.exec(text);
  };
  let mentionEnd = 0;
  const addMention = (at: number) => {
    const isMention =
      text[at] === "@" && (at === 0 || BEFORE_MENTION.test(text[at - 1]!));
    // Up to the next white space, with any others on the way
    if (!isMention || at < mentionEnd) return;
    const end = text.slice(at).search(/\s/);
    mentionEnd = end < 0 ? text.length : at + end;
    const mention = text.slice(at + 1, mentionEnd);
    if (mention && mention !== "@") quotedMentions.push(mention);
  };
  const show = (length: number, newPosition: number) => {
    // Such as in a link's URL, which the page doesn't show
    for (let at = i + 1; at < i + length; at++) addMention(at);
    i += length;
    position = newPosition;
    shownEnd = i;
    isLineStart = false;
    canBeRule = false;
  };
  // Whether the page has a mark as it was typed, with what follows it.
  const isLiteral = (mark: string) => {
    const [after] = text
      .slice(i + mark.length, i + mark.length + 20)
      .split("\n", 1) as [string];
    return [after, after.replace(FORMATTING, "")].some((after) =>
      page.text.startsWith(
        `${mark}${after}`.replace(/\s+/g, "").slice(0, mark.length + 3),
        position,
      ),
    );
  };

  while (i < text.length) {
    const char = text[i]!;
    if (/[ \t\n]/.test(char)) {
      if (char === "\n") {
        isLineStart = canBeRule = true;
        isQuoted = false;
      }
      i++;
      continue;
    }
    const isSame = page.text[position] === char;
    if (isInvisible(String.fromCodePoint(text.codePointAt(i)!))) {
      if (!isSame || !matchAt(JOINER)) break;
      show(1, position + 1);
      continue;
    }

    if (isLineStart) {
      const mark =
        (canBeRule && matchAt(RULE)?.[0]) ||
        (page.isApart[position] && matchAt(FENCE)?.[0]) ||
        matchAt(LINE_MARK)?.[0];
      if (mark === ">") isQuoted = true;
      if (mark && !isLiteral(mark)) {
        i += mark.length;
        canBeRule = mark === ">";
        continue;
      }
      isLineStart = canBeRule = false;
    }

    if (isQuoted || page.isApart[position]) {
      addMention(i);
    }
    const link = page.linksFrom.get(position);
    if (link?.isMention) {
      const length = link.end - link.start;
      const name = page.text.slice(link.start, link.end);
      if (text.slice(i, i + length).toLowerCase() === name.toLowerCase()) {
        show(length, link.end);
        continue;
      }
    }
    if (link) {
      const typed = typedLink(link.href, matchAt);
      if (typed) {
        show(typed.length, link.end);
        continue;
      }
    }
    // Two characters side by side that the page has apart are from different places.
    const isSplit = i > start && shownEnd === i && page.isSpaced[position];
    if (isSame && !isSplit) {
      show(1, position + 1);
      continue;
    }
    // The page has other white space only where the text has it too.
    if (/\s/.test(char)) {
      i++;
      continue;
    }
    const image = page.images[nextImage];
    const typedImage = image?.position === position && matchAt(IMAGE);
    if (typedImage) {
      const src = typedImage[1] ?? typedImage[2]!;
      if (src === image.src || UPLOAD.test(src)) {
        nextImage++;
        show(typedImage[0].length, position);
        continue;
      }
    }
    const emoji = matchAt(EMOJI_NAME);
    EMOJI.lastIndex = position;
    const shownEmoji = emoji && EMOJI.exec(page.text);
    if (shownEmoji) {
      show(emoji[0].length, position + shownEmoji[0].length);
      continue;
    }
    const linkEnd = matchAt(LINK_END);
    if (linkEnd && isSameUrl(page.linksTo.get(position)?.href, linkEnd[1]!)) {
      show(linkEnd[0].length, position);
      continue;
    }
    const tag = !isQuoted && !page.isQuote[position] && matchAt(PLAIN_TAG);
    if (tag) {
      i += tag[0].length;
      continue;
    }
    // Marks that format the text around them
    if (char.replace(FORMATTING, "") !== "") break;
    i++;
  }
  return { end: i, quotedMentions };
}

/** Whether two URLs differ at most in which characters are percent-encoded. */
function isSameUrl(a: string | undefined, b: string): boolean {
  if (!a) return false;
  try {
    return decodeURI(a) === decodeURI(b);
  } catch {
    return a === b;
  }
}

/**
 * What was typed for a link whose text GitHub shortens: the whole URL, a commit's hash
 * or the repository with an issue's number.
 */
function typedLink(
  href: string,
  matchAt: (pattern: RegExp) => RegExpExecArray | null,
): string | undefined {
  if (!href) return undefined;
  if (matchAt(URL_TYPED)?.[0].startsWith(href)) return href;
  const autolink = matchAt(AUTOLINK);
  if (autolink && isSameUrl(href.replace(/^mailto:/, ""), autolink[1]!)) {
    return autolink[0];
  }
  const path = href.startsWith(`${GITHUB_SERVER_URL}/`)
    ? href.slice(GITHUB_SERVER_URL.length + 1)
    : "";
  // Without a repository, it is in the one that the page is of.
  const isIn = (repository: string | undefined, linked: string) =>
    repository === undefined || repository === linked;
  const commit = matchAt(COMMIT);
  const linkedCommit = /^([^/]+\/[^/]+)\/commits?\/([0-9a-f]+)$/.exec(path);
  if (
    commit &&
    linkedCommit?.[2]!.startsWith(commit[2]!) &&
    isIn(commit[1], linkedCommit[1]!)
  ) {
    return commit[0];
  }
  const issue = matchAt(ISSUE);
  const linkedIssue = /^([^/]+\/[^/]+)\/(?:issues|pull)\/(\d+)$/.exec(path);
  return issue &&
    linkedIssue?.[2] === issue[2] &&
    isIn(issue[1], linkedIssue![1]!)
    ? issue[0]
    : undefined;
}
