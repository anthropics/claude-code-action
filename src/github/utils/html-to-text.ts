// Turns the HTML GitHub renders for an issue, pull request, comment or review
// into Markdown-like text for the prompt. It keeps what the page displays,
// plus the structure that helps Claude read it.

import { GITHUB_SERVER_URL } from "../api/config";
import { stripInvisibleCharacters } from "./sanitizer";

// Elements that browsers don't show as page text, or show only when a feature
// is missing. <rp> holds fallback parentheses for ruby text.
const SKIPPED_TAGS = new Set(
  (
    "annotation annotation-xml audio canvas dialog iframe noscript object rp " +
    "script style svg template title video"
  ).split(" "),
);
const DRAWN_LANGUAGES = /^(?:mermaid|geojson|topojson|stl)$/i;
const GUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
// An upload's URL in Markdown, where a title can follow it, and the signed URL
// that replaces it in GitHub's HTML.
const UPLOAD_URL = new RegExp(
  `^${GITHUB_SERVER_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/user-attachments/assets/(${GUID})(?:[\\s?#]|$)`,
  "i",
);
const SIGNED_URL = new RegExp(
  `^https://private-user-images\\.githubusercontent\\.com/[^/]+/[^/]*-(${GUID})(?:\\.[a-z0-9]+)?(?:[?#]|$)`,
  "i",
);
const uploadGuid = (url: string) => UPLOAD_URL.exec(url)?.[1]?.toLowerCase();
const signedUrlGuid = (url: string) => SIGNED_URL.exec(url)?.[1]?.toLowerCase();

const SERVER_HOST_URL = new RegExp(
  `^https?://(?:[^/?#]+\\.)?${new URL(GITHUB_SERVER_URL).hostname.replace(/\./g, "\\.")}(?:[:/?#]|$)`,
  "i",
);
// The text of a link to an issue or pull request, such as #1, o/r#1 or
// #1 (comment).
const ISSUE_REFERENCE = /^(?:[\w.-]+\/[\w.-]+)?#\d+(?: \([\w ]+\))?$/;

// A character that isn't blank or a control character. U+2800 is the blank
// braille pattern, and U+FE0F only changes how the character before it looks.
const VISIBLE = /[^\s\p{Cc}\u2800\uFE0F]/u;
// Characters written percent-encoded in a link or image URL, so that a URL
// stays in one piece on one line: spaces, control and invisible characters,
// angle brackets and parentheses.
const URL_ESCAPED = /[\s\p{Cc}\p{Default_Ignorable_Code_Point}<>()]/gu;

const NAMED_ENTITIES = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);
// Deeper quotes and lists are written as if at this depth, so that deep
// nesting can't make the text much longer than the HTML.
const MAX_DEPTH = 4;

// A signed URL's token grants access to an uploaded file; leave it out. The
// URL doesn't work without it, so write the upload's permanent URL instead.
function withoutToken(url: string): string {
  const guid = signedUrlGuid(url);
  if (guid) return `${GITHUB_SERVER_URL}/user-attachments/assets/${guid}`;
  // GitHub Enterprise Server can sign upload URLs with other parameters.
  if (SERVER_HOST_URL.test(url)) {
    url = url.replace(/([?&])token=[^&#]*/g, "$1");
  }
  return url.replace(/\?jwt=[^#]*/, "");
}

const utf8 = new TextEncoder();
function percentEncoded(char: string): string {
  return Array.from(
    utf8.encode(char),
    (byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`,
  ).join("");
}

// A URL from an href or src attribute, as written in the prompt.
function promptUrl(attribute: string): string {
  return withoutToken(decodeEntities(attribute)).replace(
    URL_ESCAPED,
    percentEncoded,
  );
}

function decodeEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
    (entity, name: string) => {
      if (name[0] === "#") {
        const code =
          name[1] === "x" || name[1] === "X"
            ? parseInt(name.slice(2), 16)
            : parseInt(name.slice(1), 10);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
      }
      return NAMED_ENTITIES.get(name.toLowerCase()) ?? entity;
    },
  );
}

// Backticks to quote text that may hold backticks of its own: longer than any
// run inside it, and never shorter than the minimum its place needs. The runs
// are counted as the text reads once invisible characters are taken out, since
// that happens to the prompt after this and would join runs they kept apart.
function backticks(text: string, minimum: number): string {
  let longest = 0;
  for (const run of stripInvisibleCharacters(text).match(/`+/g) ?? []) {
    longest = Math.max(longest, run.length);
  }
  return "`".repeat(Math.max(minimum, longest + 1));
}

// A code block, with a fence longer than any run of backticks in the code.
function fenced(code: string, language: string): string {
  const fence = backticks(code, 3);
  return `\n${fence}${language}\n${code}${fence}\n`;
}

// A code span. Markdown shows a line ending inside one as a space, so the span
// is written on one line and can't be mistaken for a code block's fence. It
// also strips one space from each end of a span that has one at both ends, so
// padding keeps an edge backtick, or an edge space, as the page showed it.
function codeSpan(code: string): string {
  const text = code.replace(/\r?\n/g, " ");
  const delimiter = backticks(text, 1);
  // One space is stripped from each end only when both ends have one and the
  // span isn't all spaces; an edge backtick would otherwise meet the
  // delimiter. The edges are read without invisible characters, for the same
  // reason the delimiter is.
  const visible = stripInvisibleCharacters(text);
  const padded =
    /\S/.test(visible) &&
    (visible.startsWith("`") ||
      visible.endsWith("`") ||
      (visible.startsWith(" ") && visible.endsWith(" ")));
  const pad = padded ? " " : "";
  return `${delimiter}${pad}${text}${pad}${delimiter}`;
}

export function githubHtmlToText(
  html: string,
  imageUrlMap?: Map<string, string>,
): string {
  type Frame = {
    tag: string;
    text: string;
    href?: string;
    reference?: "mention" | "issue";
    ordered?: boolean;
    count?: number;
  };
  const frames: Frame[] = [{ tag: "", text: "" }];
  const top = () => frames[frames.length - 1]!;
  const write = (text: string) => {
    top().text += text;
  };
  let skipping = 0;
  let inPre = 0;
  let inCode = 0;
  let pendingText = "";
  // Text sent by email keeps its line breaks.
  let inEmail = 0;
  // How many text nodes and images have shown something so far.
  let shown = 0;
  let quotes = 0;
  let language = "";
  const lists: Array<{ ordered: boolean; count: number }> = [];
  // The lines of the suggested change being read. GitHub shows a suggestion as
  // a table of removed and added lines, told apart only by their class.
  let suggestion: string[] | undefined;
  // Where the text of the last list item began, right after its marker.
  let itemStart: { frame: Frame; length: number } | undefined;
  const opensItem = () => {
    if (itemStart?.frame !== top()) return false;
    const length = top().text.length - itemStart.length;
    return (
      length < 10 &&
      top()
        .text.slice(-length || Infinity)
        .trim() === ""
    );
  };
  // GitHub's HTML links an upload by a signed URL, not the URL in the
  // Markdown, but both name the upload's GUID.
  const localImage = (rawSrc: string) => {
    const src = decodeEntities(rawSrc);
    const signed = signedUrlGuid(src);
    for (const [url, localPath] of imageUrlMap ?? []) {
      if (url === src || (signed && uploadGuid(url) === signed)) {
        return localPath;
      }
    }
    return undefined;
  };

  const start = (el: HTMLRewriterTypes.Element) => {
    const tag = el.tagName;
    const className = el.getAttribute("class") ?? "";
    if (skipping > 0) {
      if (el.canHaveContent) {
        skipping++;
        el.onEndTag(() => {
          skipping--;
        });
      }
      return;
    }
    // GitHub puts a code block's language on the <div> around its <pre>.
    const highlight = /highlight-(?:source|text)-([\w+#-]+)/.exec(
      className,
    )?.[1];
    // Diagrams, maps, 3D models and math are drawn from source the page doesn't
    // display, so a placeholder stands in for them. GitHub marks the element
    // around a diagram, map or model with data-type.
    const drawn =
      el.hasAttribute("data-type") ||
      tag === "math-renderer" ||
      DRAWN_LANGUAGES.test(
        highlight ?? (tag === "pre" ? el.getAttribute("lang") : null) ?? "",
      );
    const skip =
      drawn ||
      SKIPPED_TAGS.has(tag) ||
      el.hasAttribute("hidden") ||
      // GitHub folds the quoted part of a comment sent by email.
      /\b(?:anchor|sr-only|email-hidden-reply)\b/.test(className);
    if (skip) {
      if (drawn) write(tag === "math-renderer" ? "[math]" : "\n[diagram]\n");
      if (el.canHaveContent) {
        skipping++;
        el.onEndTag(() => {
          skipping--;
        });
      }
      return;
    }
    if (highlight) language = highlight;
    const end = (fn: () => void) => {
      if (el.canHaveContent) el.onEndTag(fn);
    };
    if (/\bemail-fragment\b/.test(className)) {
      inEmail++;
      end(() => inEmail--);
    }
    if (/\bjs-suggested-changes-blob\b/.test(className)) {
      const changes: string[] = [];
      suggestion = changes;
      end(() => {
        suggestion = undefined;
        if (changes.length > 0)
          write(fenced(`${changes.join("\n")}\n`, "diff"));
      });
      return;
    }
    if (suggestion && /^(?:table|tbody|tr|td)$/.test(tag)) {
      const changes = suggestion;
      const sign = /\bblob-code-deletion\b/.test(className)
        ? "-"
        : /\bblob-code-addition\b/.test(className)
          ? "+"
          : undefined;
      if (!sign) return;
      inPre++;
      frames.push({ tag, text: "" });
      end(() => {
        inPre--;
        const code = frames.pop()!.text.replace(/\r?\n$/, "");
        changes.push(...code.split(/\r?\n/).map((line) => `${sign}${line}`));
      });
      return;
    }
    switch (tag) {
      case "pre": {
        // A <pre> inside another is written as part of the outer one.
        if (inPre) return;
        // Only a language name; the rest of the fence line isn't displayed.
        const lang =
          /^[\w+#.-]{1,30}$/.exec(
            decodeEntities(el.getAttribute("lang") ?? language),
          )?.[0] ?? "";
        language = "";
        inPre++;
        frames.push({ tag, text: "" });
        end(() => {
          inPre--;
          // A carriage return shows as nothing and is no longer trimmed off
          // inside a quote, so it is dropped with the line ending it came on.
          const code = frames
            .pop()!
            .text.replace(/\r\n/g, "\n")
            .replace(/\n?$/, "\n");
          write(fenced(code, lang));
        });
        return;
      }
      case "code":
        // A <code> inside another is written as part of the outer one.
        if (!inPre && !inCode && el.canHaveContent) {
          // The span's own text, so that its delimiter can be as long as the
          // backticks inside it need.
          inCode++;
          frames.push({ tag, text: "" });
          end(() => {
            inCode--;
            const code = frames.pop()!.text;
            // Nothing left to quote would leave bare backticks behind.
            if (stripInvisibleCharacters(code) !== "") write(codeSpan(code));
          });
        }
        return;
      case "a": {
        const rawHref = el.getAttribute("href");
        if (!rawHref) return;
        const href = promptUrl(rawHref);
        const shownBefore = shown;
        // GitHub links a mention to the user or team, and an issue or pull
        // request number to that issue or pull request.
        const reference = /\b(?:user|team)-mention\b/.test(className)
          ? "mention"
          : /\bissue-link\b/.test(className)
            ? "issue"
            : undefined;
        frames.push({ tag, text: "", href, reference });
        end(() => {
          const frame = frames.pop()!;
          // A link with nothing shown in it can't be seen, so its target is
          // left out too.
          if (shown === shownBefore) return;
          // In a list, GitHub puts the issue's current title in the link. It isn't
          // part of the comment and can change later, so write only the URL.
          if (
            frame.reference === "issue" &&
            !ISSUE_REFERENCE.test(frame.text.trim())
          ) {
            return write(href);
          }
          // A mention, or a bare issue number, is written as its text.
          const plain =
            frame.text === href ||
            frame.reference === "mention" ||
            (frame.reference === "issue" && /^#\d+$/.test(frame.text));
          write(plain ? frame.text : `[${frame.text}](${href})`);
        });
        return;
      }
      case "img": {
        // An image this small can't be seen.
        const tiny = ["width", "height"].some(
          (side) => parseFloat(el.getAttribute(side) ?? "") < 2,
        );
        if (tiny) return;
        const src = el.getAttribute("src") ?? "";
        shown++;
        write(`![](${localImage(src) ?? promptUrl(src)})`);
        return;
      }
      case "input":
        if (el.getAttribute("type") === "checkbox") {
          write(el.hasAttribute("checked") ? "[x] " : "[ ] ");
        }
        return;
      case "del":
      case "s":
      case "strike":
        write("~~");
        end(() => write("~~"));
        return;
      // Without a mark, 10<sup>6</sup> would read as 106.
      case "sup":
      case "sub":
        write(tag === "sup" ? "^(" : "_(");
        end(() => write(")"));
        return;
      // Without these marks, __init__.py would read as init.py.
      case "strong":
      case "b":
      case "em":
      case "i": {
        const mark = tag === "strong" || tag === "b" ? "**" : "*";
        write(mark);
        end(() => write(mark));
        return;
      }
      case "br":
        write("\n");
        return;
      case "hr":
        write("\n---\n");
        return;
      case "ul":
      case "ol":
        const first = Number(el.getAttribute("start") ?? 1);
        lists.push({
          ordered: tag === "ol",
          count: Number.isInteger(first) ? first : 1,
        });
        end(() => {
          lists.pop();
          write("\n");
        });
        return;
      case "li": {
        const list = lists[lists.length - 1];
        const indent = "  ".repeat(
          Math.min(Math.max(lists.length - 1, 0), MAX_DEPTH),
        );
        write(`\n${indent}${list?.ordered ? `${list.count++}. ` : "- "}`);
        itemStart = { frame: top(), length: top().text.length };
        return;
      }
      case "blockquote":
        quotes++;
        if (quotes > MAX_DEPTH) {
          end(() => quotes--);
          return;
        }
        frames.push({ tag, text: "" });
        end(() => {
          quotes--;
          const frame = frames.pop()!;
          // The quoted lines aren't trimmed here: the pass at the end trims
          // every line it isn't protecting, and trimming here would reach
          // inside a quoted code block too.
          const quoted = frame.text
            .trim()
            .split("\n")
            .map((line) => `> ${line}`)
            .join("\n");
          write(`\n${quoted}\n\n`);
        });
        return;
      case "tr":
        write("\n|");
        return;
      case "td":
      case "th":
        write(" ");
        end(() => write(" |"));
        return;
      case "p":
        // A paragraph that opens a list item goes on the marker's line.
        if (!opensItem()) write("\n");
        end(() => write("\n"));
        return;
      default: {
        const heading = /^h([1-6])$/.exec(tag);
        if (heading) {
          write(`\n\n${"#".repeat(Number(heading[1]))} `);
          end(() => write("\n\n"));
        } else if (
          /^(?:div|details|summary|table|section|dl|dt|dd)$/.test(tag)
        ) {
          write("\n");
          end(() => write("\n"));
        }
      }
    }
  };

  new HTMLRewriter()
    .on("*", { element: start })
    .onDocument({
      text(chunk) {
        if (skipping > 0) return;
        // A long text can come in pieces, which could cut an entity in two.
        pendingText += chunk.text;
        if (!chunk.lastInTextNode) return;
        const text = decodeEntities(pendingText);
        pendingText = "";
        if (VISIBLE.test(stripInvisibleCharacters(text))) shown++;
        if (inPre) return write(text);
        // Outside <pre>, a newline in the HTML source shows as a space, and
        // spaces at the start of a line don't show.
        const spaced = text.replace(/\r\n?|\n/g, inEmail ? "\n" : " ");
        write(top().text.endsWith("\n") ? spaced.trimStart() : spaced);
      },
    })
    .transform(html);

  // An element whose end tag never came still has its text.
  const text = frames.map((frame) => frame.text).join("");
  // Drop trailing spaces and runs of blank lines, except in code blocks.
  const lines: string[] = [];
  let openFence: string | undefined;
  let fenceQuote = "";
  for (const line of text.split("\n")) {
    // Every line of a code block inside a quote carries the same marker, so a
    // line without it ends the block, whatever the line looks like. Without
    // that bound, a quoted line that only looks like a fence would protect the
    // rest of the text from here on.
    if (
      openFence !== undefined &&
      (!fenceQuote || line.startsWith(fenceQuote))
    ) {
      lines.push(line);
      if (line === openFence) openFence = undefined;
      continue;
    }
    openFence = undefined;
    // A fence opens a code block only on a line of its own, apart from the
    // language; a long code span on its own line is not one. A quote marker
    // counts as part of the fence, so that a code block inside a quote is
    // protected and closes on a line quoted to the same depth.
    const fence = /^((?:> )*)(`{3,})[^`]*$/.exec(line);
    fenceQuote = fence?.[1] ?? "";
    openFence = fence ? fenceQuote + fence[2] : undefined;
    const trimmed = line.trimEnd();
    if (trimmed === "" && (lines.length === 0 || lines.at(-1) === "")) continue;
    lines.push(trimmed);
  }
  return lines.join("\n").trim();
}
