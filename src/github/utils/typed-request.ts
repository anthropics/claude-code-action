// Finds the request in the text that the person who triggered the run typed.
//
// Claude Code runs a slash command at the start of the request and attaches the files
// that it mentions with @. The text can quote other people, who may have hidden or
// disarmed such things in it, so the request keeps to these rules:
//
// 1. It is one piece of the text exactly as typed, apart from its line endings. Nothing
//    is decoded or taken out of it, because that could turn text that does nothing into
//    a command or a mention.
// 2. GitHub's page shows all of it, and shows the trigger phrase before it as the
//    person's own words: not in a quote, in code, in a folded section or the like.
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
import { stripInvisibleCharacters } from "./sanitizer";

/** Returns the HTML GitHub shows for some Markdown, or undefined if it can't. */
export type Render = (markdown: string) => Promise<string | undefined>;

export type TypedText = {
  /** What GitHub shows. It isn't there if that can't be rendered, or isn't needed. */
  html: string | undefined;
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

// More phrases than this are not looked at.
const MAX_PHRASES = 50;

export async function readTypedText(
  text: string,
  phrase: string,
  render: Render,
): Promise<TypedText> {
  text = text.replace(/\r\n?/g, "\n");
  const ends = phraseEnds(text, phrase);
  const typed = ends.length > 0 && trimmed(text, ends[0]!, text.length);
  const hasRequest = !!typed;
  if (isPlain(text)) {
    return {
      html: undefined,
      isShown: true,
      hasRequest,
      request: typed || undefined,
      quotedMentions: [],
    };
  }

  const name = `x${randomBytes(8).toString("hex")}x`;
  // A mark after each phrase finds the same one on the page.
  const marked = ends.reduceRight(
    (marked, end, i) =>
      `${marked.slice(0, end)}${name}${i}x${marked.slice(end)}`,
    text,
  );
  const [html, markedHtml] = await Promise.all([
    render(text),
    hasRequest ? render(marked) : undefined,
  ]);
  if (html === undefined) {
    return {
      html,
      isShown: false,
      hasRequest,
      request: undefined,
      quotedMentions: [],
    };
  }
  const page = readPage(html);
  const found =
    markedHtml === undefined
      ? undefined
      : findRequest(text, ends, page, readPage(markedHtml), name);
  const isWhole =
    found?.shownEnd === undefined || (await endsPage(found.shownEnd));
  return {
    html,
    isShown: compare(text, 0, page, 0).end === text.length,
    hasRequest,
    request: isWhole ? found?.request : undefined,
    quotedMentions: found?.quotedMentions ?? [],
  };

  /**
   * Whether what comes before `end` in the text is the last that the page shows, rather
   * than the same words further on.
   */
  async function endsPage(end: number): Promise<boolean> {
    const mark = `${name}e`;
    // After a space, so that GitHub still shortens a link before it.
    const html = await render(
      `${text.slice(0, end)} ${mark}${text.slice(end)}`,
    );
    return html !== undefined && readPage(html).text === page.text + mark;
  }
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

/**
 * Where each trigger phrase ends that stands by itself, as checkContainsTrigger has it.
 */
function phraseEnds(text: string, phrase: string): number[] {
  if (!phrase) return [];
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const standalone = new RegExp(
    // \s has U+FEFF, which can't be seen.
    `(?<=^|[^\\S\\uFEFF])${escaped}(?=[^\\S\\uFEFF]|[.,!?;:]|$)`,
    "gi",
  );
  const ends: number[] = [];
  for (const { 0: match, index } of text.matchAll(standalone)) {
    ends.push(index + match.length);
    if (ends.length === MAX_PHRASES) break;
  }
  return ends;
}

type Found = {
  request: string;
  quotedMentions: string[];
  /** If hidden text follows the request, right after its last character that is shown. */
  shownEnd?: number;
};

function findRequest(
  text: string,
  ends: number[],
  page: Page,
  markedPage: Page,
  name: string,
): Found | undefined {
  const mark = new RegExp(`${name}(\\d+)x`, "g");
  // If the marks changed anything else, they tell nothing about the page.
  // GitHub writes a person's name as they do, but not with a mark after it.
  const unmarked = markedPage.text.replace(mark, "");
  if (
    unmarked.length !== page.text.length ||
    unmarked.toLowerCase() !== page.text.toLowerCase()
  ) {
    return undefined;
  }

  let marksBefore = 0;
  const positions = new Map<number, number>();
  for (const { 0: match, 1: i, index } of markedPage.text.matchAll(mark)) {
    if (!markedPage.isApart[index]) {
      positions.set(Number(i), index - marksBefore);
    }
    marksBefore += match.length;
  }
  for (const [i, end] of ends.entries()) {
    const position = positions.get(i);
    if (position === undefined) continue;
    const line = text.slice(text.lastIndexOf("\n", end - 1) + 1, end);
    if (QUOTED_LINE.test(line)) continue;
    return requestAt(text, end, page, position);
  }
  return undefined;
}

/** The request that starts at `start` in the text and at `position` on the page. */
function requestAt(
  text: string,
  start: number,
  page: Page,
  position: number,
): Found | undefined {
  // They can have the page show the text backwards.
  if (/[\u202D\u202E]/.test(text)) return undefined;
  const shown = compare(text, start, page, position);
  const { quotedMentions, shownEnd } = shown;
  if (shown.end === text.length) {
    const request = trimmed(text, start, text.length);
    return request ? { request, quotedMentions } : undefined;
  }
  // A command can be followed by HTML comments, such as an issue template's. Anything else
  // that isn't shown can be a part of the command, such as `<name>`.
  CLOSING.lastIndex = shownEnd;
  const end = shownEnd + CLOSING.exec(text)![0].length;
  const isLast =
    shown.position === page.text.length &&
    shown.nextImage === page.images.length &&
    /^\s/.test(text.slice(end, end + 1)) &&
    isOnlyComments(text.slice(end));
  const request = trimmed(text, start, end);
  return isLast && /^\/\S/.test(request)
    ? { request, quotedMentions, shownEnd }
    : undefined;
}

function isOnlyComments(text: string): boolean {
  let rest = text.trim();
  while (rest.startsWith("<!--")) {
    const end = rest.indexOf("-->");
    if (end < 0) return false;
    rest = rest.slice(end + "-->".length).trimStart();
  }
  return rest === "";
}

function trimmed(text: string, start: number, end: number): string {
  const isSpace = (i: number) => /\s/.test(text[i]!) && text[i] !== "\uFEFF";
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
  /** For each character, whether there is white space or a new block right before it. */
  isSpaced: boolean[];
  linksFrom: Map<number, Link>;
  linksTo: Map<number, Link>;
  /** Images, and what the page draws, by the place in the text that they are at. */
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
const ISSUE_REFERENCE = /^(?:[\w.-]+\/[\w.-]+)?#\d+(?:\(\w+\))?$/;
// Stands for something that the text can't have
const NOT_TYPED = "\0";

function readPage(html: string): Page {
  const page: Page = {
    text: "",
    isApart: [],
    isSpaced: [],
    linksFrom: new Map(),
    linksTo: new Map(),
    images: [],
  };
  let hidden = 0;
  let apart = 0;
  let pendingText = "";
  let isSpaced = true;
  const write = (text: string) => {
    page.text += text;
    for (let i = 0; i < text.length; i++) {
      page.isApart.push(apart > 0);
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
    if (hidden === 0 && ((tag === "img" && !isTiny(el)) || isDrawn(el))) {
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
    if (!isInline || !INLINE.test(tag)) {
      const isOwn = BLOCK.test(tag);
      if (!isOwn) apart++;
      el.onEndTag(() => {
        if (!isOwn) apart--;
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
          page.isApart.length = page.isSpaced.length = from;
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
const JOINER =
  /(?<=\p{Extended_Pictographic})\uFE0F|(?<=[\p{Extended_Pictographic}\uFE0F\p{Emoji_Modifier}])\u200D(?=\p{Extended_Pictographic})|(?<=[\d#*])\uFE0F(?=\u20E3)|(?<=(?=[^\0-\u02FF])[\p{L}\p{M}])[\u200C\u200D](?=(?=[^\0-\u02FF])[\p{L}\p{M}])/uy;
// A line of only these shows nothing, or a line across the page, and sets off what is
// around it, such as a table's header.
const RULE = /[-=*_|: \t]+(?=\r?\n|$)/y;
// Marks at the start of a line that the page shows as a quote, a heading or a list
const LINE_MARK =
  /(?:>|#{1,6}(?=[ \t])|(?:[-+*]|\d{1,9}[.)])(?=[ \t])(?:[ \t]+\[[ xX]\](?=[ \t]))?)/y;
const QUOTED_LINE = /^(?:[ \t]|[-+*]|\d{1,9}[.)])*>/;
// A code block's fence with its language, or one that ends it
const FENCE = /(?:`{3,}|~{3,})[ \t]*(?:[\w+#-]{1,20}[ \t]*)?(?=\r?\n|$)/y;
// Claude Code wants white space before it, or the punctuation of some languages.
const FILE_MENTION = /(?<![!-~])@(?!@\s)(\S+)/y;
const MENTION_WITHIN = /(?<=[^!-~])@(\S+)/g;
// What closes a code block, a table's row or formatting after its last character
const CLOSING = /[*_~`]*(?:[ \t]*\|)?(?:\n[ \t]*(?:`{3,}|~{3,})(?=\s|$))?/y;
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
  /** Right after the last character that was found on the page. */
  shownEnd: number;
  /** Where on the page the comparison ended. */
  position: number;
  /** The first image on the page that the comparison didn't get to. */
  nextImage: number;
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
  let shownEnd = start;
  const quotedMentions: string[] = [];
  let nextImage = page.images.findIndex((image) => image.position >= position);
  if (nextImage < 0) nextImage = page.images.length;
  // Right after the marks that a line starts with
  let isLineStart = start === 0;
  // Right after a line ending or a quote's mark
  let canBeRule = isLineStart;
  let isQuoted = QUOTED_LINE.test(
    text.slice(text.lastIndexOf("\n", start - 1) + 1, start),
  );
  const matchAt = (pattern: RegExp) => {
    pattern.lastIndex = i;
    return pattern.exec(text);
  };
  const show = (length: number, newPosition: number) => {
    // Such as in a link's URL, which the page doesn't show
    if (length > 1) {
      const typed = text.slice(i, i + length);
      for (const [, mention] of typed.matchAll(MENTION_WITHIN)) {
        quotedMentions.push(mention!);
      }
    }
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
    if (/[ \t\r\n]/.test(char)) {
      if (char === "\n" || char === "\r") {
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
      const mention = matchAt(FILE_MENTION)?.[1];
      if (mention) quotedMentions.push(mention);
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
    // Marks that format the text around them
    if (char.replace(FORMATTING, "") !== "") break;
    i++;
  }
  return { end: i, shownEnd, position, nextImage, quotedMentions };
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
