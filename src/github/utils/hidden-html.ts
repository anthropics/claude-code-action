// Reads raw HTML from Markdown the way a browser reads GitHub's rendered
// page, to find the text in it that the page does not show. Used by
// hidden-markdown.ts, which finds the raw HTML and walks the rest.

export type Edit = { start: number; end: number; text: string };

// The tags GitHub keeps. Any other tag is removed (its content stays), as
// its name and attributes are not shown.
const KEPT_TAGS = new Set(
  (
    "a abbr b bdo blockquote br caption cite code dd del details dfn div dl " +
    "dt em figcaption figure h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p " +
    "picture pre q rp rt ruby s samp small source span strike strong sub " +
    "summary sup table tbody td tfoot th thead time tr tt ul var video wbr"
  ).split(" "),
);

// The only attributes kept: the targets of links and images, so that
// Claude can still follow them.
const KEPT_ATTRIBUTES: Record<string, string> = {
  a: "href",
  img: "src",
};

// GitHub's tag filter escapes these tags when the name is followed by
// whitespace, `>` or `/>`, so they are shown as text. Written any other way
// (`<script/x>`), they are tags; GitHub removes a script with its content.
const FILTERED_TAGS = new Set([
  "title",
  "textarea",
  "style",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "script",
  "plaintext",
]);

// Elements whose content the browser does not show: a video's fallback
// content, and ruby parentheses. Where they end depends on the tags GitHub
// writes around them, so everything after one is hidden, unless it is a
// video with nothing in it but whitespace and sources.
const HIDDEN_CONTENT = new Set(["video", "rp"]);
const EMPTY_VIDEO =
  /[ \t\n\r]*(?:<source\b[^>]*>[ \t\n\r]*)*<\/video[ \t\n\r]*>/iy;

// A script ends at `</script` followed by whitespace, `/` or `>`, but GitHub
// escapes it in all of those forms but `</script/x`.
const SCRIPT_END = /<\/script\/(?!>)/gi;

export type ScanState =
  | { kind: "data" }
  // In a comment opened in raw HTML, until a raw `-->`.
  | { kind: "comment"; start: number }
  // In a script, until its end tag.
  | { kind: "script"; start: number }
  // In a quoted attribute value left open at the end of an HTML block, until
  // the quote in later raw HTML; then as for "tag".
  | { kind: "quoted"; start: number; quote: string; keepEnd: boolean }
  // Everything after this is hidden, because where the hidden part ends
  // depends on how GitHub and the browser read it: a quoted attribute value
  // left open where GitHub wrote a tag, an element in HIDDEN_CONTENT, a
  // script with `<!--` in it, and (set in hidden-markdown.ts) a tag left open
  // before a paragraph in a list or a comment that ends in `--->`.
  | { kind: "rest"; start: number }
  // In a tag left open (outside quotes) at the end of an HTML block, until
  // the next `>`, from raw HTML or from a tag GitHub writes for the next
  // block. `keepEnd` keeps the `>` of a tag GitHub keeps.
  | { kind: "tag"; start: number; keepEnd: boolean }
  // In a processing instruction, declaration or malformed end tag left open
  // at the end of an HTML block, until the next `>`, as for "tag".
  | { kind: "bogus"; start: number };

/**
 * Scans the raw HTML of one node, continuing from the state left by earlier
 * nodes. `value` is the node's HTML and `toSource` maps an offset in it to
 * an offset in the content. Records cuts (in content offsets) in `edits` and
 * returns the state at the end of the node.
 */
export function scanRaw(
  value: string,
  toSource: (offset: number) => number,
  state: ScanState,
  edits: Edit[],
): ScanState {
  const cut = (from: number, to: number) => {
    edits.push({ start: toSource(from), end: toSource(to), text: "" });
  };
  const cutFrom = (start: number, to: number) => {
    edits.push({ start, end: toSource(to), text: "" });
  };

  let i = 0;
  switch (state.kind) {
    case "data":
      break;
    case "rest":
      return state;
    case "quoted":
    case "tag": {
      let from = 0;
      if (state.kind === "quoted") {
        const close = value.indexOf(state.quote);
        if (close === -1) {
          return state;
        }
        from = close + 1;
      }
      const tag = scanAttributes(value, from, 0, undefined);
      if (tag.end === -1) {
        return tag.quote
          ? { ...state, kind: "quoted", quote: tag.quote }
          : { ...state, kind: "tag" };
      }
      cutFrom(state.start, state.keepEnd ? tag.end - 1 : tag.end);
      i = tag.end;
      break;
    }
    case "comment": {
      const close = findCommentEnd(value, 0);
      if (close === -1) {
        return state;
      }
      cutFrom(state.start, close);
      i = close;
      break;
    }
    case "script": {
      const close = findScriptEnd(value, 0);
      if (value.slice(0, close === -1 ? undefined : close).includes("<!--")) {
        return { kind: "rest", start: state.start };
      }
      if (close === -1) {
        return state;
      }
      if (close === value.length) {
        // The end tag is open at the end of the node.
        return { kind: "bogus", start: state.start };
      }
      cutFrom(state.start, close);
      i = close;
      break;
    }
    case "bogus": {
      const gt = value.indexOf(">");
      if (gt === -1) {
        return state;
      }
      cutFrom(state.start, gt + 1);
      i = gt + 1;
      break;
    }
  }

  while (i < value.length) {
    const lt = value.indexOf("<", i);
    if (lt === -1) {
      break;
    }

    if (value.startsWith("<!--", lt)) {
      // `<!-->` and `<!--->` are complete (empty) comments in HTML.
      const close = value.startsWith("<!-->", lt)
        ? lt + 5
        : value.startsWith("<!--->", lt)
          ? lt + 6
          : findCommentEnd(value, lt + 4);
      if (close === -1) {
        return { kind: "comment", start: toSource(lt) };
      }
      cut(lt, close);
      i = close;
      continue;
    }

    const next = value.charAt(lt + 1);
    const afterSlash = value.charAt(lt + 2);

    if (
      next === "?" ||
      next === "!" ||
      (next === "/" && !isAsciiLetter(afterSlash) && afterSlash !== ">")
    ) {
      // Processing instruction, declaration, CDATA or a malformed end tag:
      // the browser treats each as a comment that ends at the next `>`.
      const gt = value.indexOf(">", lt + 2);
      if (gt === -1) {
        return { kind: "bogus", start: toSource(lt) };
      }
      cut(lt, gt + 1);
      i = gt + 1;
      continue;
    }

    if (!isAsciiLetter(next) && !(next === "/" && isAsciiLetter(afterSlash))) {
      i = lt + 1;
      continue;
    }

    const tag = scanTag(value, lt);
    if (FILTERED_TAGS.has(tag.name) && isFilteredTag(value, lt, tag.name)) {
      // Escaped by GitHub, so shown as text.
      i = lt + 1;
      continue;
    }
    if (tag.name === "script" && !tag.isEnd) {
      const start = toSource(lt);
      const close = tag.end === -1 ? -1 : findScriptEnd(value, tag.end);
      if (
        tag.end !== -1 &&
        value.slice(tag.end, close === -1 ? undefined : close).includes("<!--")
      ) {
        // In a script, `<!--` changes where the script ends.
        return { kind: "rest", start };
      }
      if (close === -1) {
        return { kind: "script", start };
      }
      if (close === value.length) {
        return { kind: "bogus", start };
      }
      cut(lt, close);
      i = close;
      continue;
    }

    if (HIDDEN_CONTENT.has(tag.name) && !tag.isEnd) {
      EMPTY_VIDEO.lastIndex = tag.end;
      if (tag.name !== "video" || tag.end === -1 || !EMPTY_VIDEO.test(value)) {
        return { kind: "rest", start: toSource(lt) };
      }
    }

    const kept = KEPT_TAGS.has(tag.name);
    if (tag.end === -1) {
      // The tag is left open at the end of the node.
      if (!kept) {
        return tag.quote
          ? {
              kind: "quoted",
              start: toSource(lt),
              quote: tag.quote,
              keepEnd: false,
            }
          : { kind: "tag", start: toSource(lt), keepEnd: false };
      }
      for (const [from, to] of tag.attributeCuts) {
        cut(from, to);
      }
      return tag.quote
        ? {
            kind: "quoted",
            start: toSource(tag.openFrom),
            quote: tag.quote,
            keepEnd: true,
          }
        : { kind: "tag", start: toSource(value.length), keepEnd: true };
    }
    if (kept) {
      for (const [from, to] of tag.attributeCuts) {
        cut(from, to);
      }
    } else {
      cut(lt, tag.end);
    }
    i = tag.end;
  }

  return { kind: "data" };
}

/** Where `pattern` next matches in `value` from `from`, or -1. */
function search(pattern: RegExp, value: string, from: number): number {
  pattern.lastIndex = from;
  const match = pattern.exec(value);
  return match ? match.index : -1;
}

/** Returns the offset just past `-->` or `--!>`, or -1. */
function findCommentEnd(value: string, from: number): number {
  const a = value.indexOf("-->", from);
  const b = value.indexOf("--!>", from);
  if (a === -1 && b === -1) {
    return -1;
  }
  if (b === -1 || (a !== -1 && a < b)) {
    return a + 3;
  }
  return b + 4;
}

/**
 * Returns the offset just past a script's end tag, the end of `value` if the
 * end tag is left open, or -1 if there is no end tag.
 */
function findScriptEnd(value: string, from: number): number {
  const close = search(SCRIPT_END, value, from);
  if (close === -1) {
    return -1;
  }
  const gt = value.indexOf(">", close);
  return gt === -1 ? value.length : gt + 1;
}

/**
 * As in cmark-gfm's tag filter: the name, then whitespace, `>` or `/>`. At
 * the end of an HTML block, GitHub writes a line break after the name.
 */
function isFilteredTag(value: string, lt: number, name: string): boolean {
  let i = lt + 1;
  if (value.charAt(i) === "/") {
    i++;
  }
  i += name.length;
  if (i >= value.length) {
    return true;
  }
  const c = value.charAt(i);
  return /[ \t\n\v\f\r>]/.test(c) || (c === "/" && value.charAt(i + 1) === ">");
}

type TagScan = {
  /** Offset just past the closing `>`, or -1 if the value ends first. */
  end: number;
  attributeCuts: Array<[number, number]>;
  /** The quote of a value left open at the end, if any. */
  quote: string;
  /** Where that value's attribute starts. */
  openFrom: number;
};

const SPACE = /[ \t\n\f\r]/;

/** Tokenizes one start or end tag the way an HTML parser does. */
function scanTag(
  value: string,
  lt: number,
): TagScan & { name: string; isEnd: boolean } {
  let i = lt + 1;
  const isEnd = value.charAt(i) === "/";
  if (isEnd) {
    i++;
  }
  const nameStart = i;
  while (i < value.length && !/[ \t\n\f\r/>]/.test(value.charAt(i))) {
    i++;
  }
  const name = value.slice(nameStart, i).toLowerCase();
  // End tags keep no attributes.
  const kept = isEnd ? undefined : KEPT_ATTRIBUTES[name];
  return { name, isEnd, ...scanAttributes(value, i, lt, kept) };
}

/**
 * Tokenizes the attributes of a tag, from `i` to its `>`. Every attribute
 * is cut but the first `kept` one. `lt` is where the
 * tag starts.
 */
function scanAttributes(
  value: string,
  i: number,
  lt: number,
  kept: string | undefined,
): TagScan {
  const cuts: Array<[number, number]> = [];
  const seen = new Set<string>();
  const result = (end: number, quote: string, openFrom: number) => ({
    end,
    attributeCuts: cuts,
    quote,
    openFrom,
  });

  while (i < value.length) {
    const c = value.charAt(i);
    if (c === ">") {
      return result(i + 1, "", i);
    }
    if (SPACE.test(c) || c === "/") {
      i++;
      continue;
    }

    // Attribute name (the first character may be `=`, as in HTML).
    const attrStart = i;
    i++;
    while (i < value.length && !/[ \t\n\f\r/>=]/.test(value.charAt(i))) {
      i++;
    }
    const attribute = value.slice(attrStart, i).toLowerCase();
    let j = i;
    while (j < value.length && SPACE.test(value.charAt(j))) {
      j++;
    }
    let attrEnd = i;
    if (value.charAt(j) === "=") {
      j++;
      while (j < value.length && SPACE.test(value.charAt(j))) {
        j++;
      }
      const quote = value.charAt(j);
      if (quote === '"' || quote === "'") {
        const close = value.indexOf(quote, j + 1);
        if (close === -1) {
          // The value runs past this node.
          return result(-1, quote, attrStart);
        }
        attrEnd = close + 1;
      } else {
        while (j < value.length && !/[ \t\n\f\r>]/.test(value.charAt(j))) {
          j++;
        }
        attrEnd = j;
      }
    }

    // The browser keeps only the first of repeated attributes.
    const keep =
      kept !== undefined && attribute === kept && !seen.has(attribute);
    seen.add(attribute);
    if (!keep) {
      // Also take the whitespace before the attribute.
      let from = attrStart;
      while (from > lt && SPACE.test(value.charAt(from - 1))) {
        from--;
      }
      cuts.push([from, attrEnd]);
    }
    i = attrEnd;
  }

  return result(-1, "", i);
}

function isAsciiLetter(c: string): boolean {
  return /^[A-Za-z]$/.test(c);
}
