import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  stripHiddenMarkdown,
  UNCHECKED_CONTENT,
  UNCHECKED_REST,
} from "../src/github/utils/hidden-markdown";
import { sanitizeContent } from "../src/github/utils/sanitizer";

const REST = `\n\n${UNCHECKED_REST}`;

// Inputs were rendered with `gh api markdown -f mode=gfm`: what is removed
// here is text GitHub's HTML does not show (#2147).
describe("stripHiddenMarkdown removes text GitHub does not render", () => {
  it.each([
    // Comments and other HTML a browser hides.
    ["an unclosed comment", "Thanks.\n\n<!--\nHIDDEN\n", "Thanks.\n\n"],
    [
      "a comment opened in a blockquote and closed by text",
      "Thanks.\n\n> <!-- note\n\n-->\n\nHIDDEN",
      "Thanks.\n\n> ",
    ],
    [
      "a comment that a `-->` in an inline tag's text does not close",
      "> <!-- a\n\nHIDDEN\n\n<b>--></b>\n\nHIDDEN",
      "> ",
    ],
    [
      "text before a comment is closed in a later blockquote",
      "> <!-- a\n\nHIDDEN\n\n> <p>--></p>\n\nVISIBLE",
      "> </p>\n\nVISIBLE",
    ],
    ["a processing instruction", "Thanks <?HIDDEN ?> again.", "Thanks  again."],
    ["a declaration", "Thanks.\n\n<!HIDDEN >", "Thanks.\n\n"],
    ["CDATA", "Thanks.\n\n<![CDATA[HIDDEN]]>", "Thanks.\n\n"],
    [
      "a malformed end tag in raw HTML",
      "<div>\n</ HIDDEN>\n</div>",
      "<div>\n\n</div>",
    ],
    [
      "a lower-case `<!x` in raw HTML",
      "<div>\n<!x HIDDEN>\n</div>",
      "<div>\n\n</div>",
    ],
    [
      "a fence line inside an HTML block, which opens no fence",
      "Thanks.\n\n<div>\n```\n</div>\n\n<!--\nHIDDEN\n",
      "Thanks.\n\n<div>\n```\n</div>\n\n",
    ],
    ["CRLF line endings", "Line\r\n<!--\r\nHIDDEN\r\n", "Line\r\n"],
    ["CR line endings", "Line\r<!--\rHIDDEN\r", "Line\r"],
    [
      "a comment in a blockquote with tab prefixes",
      ">\t<!-- HIDDEN\n>\tHIDDEN -->\n\nShown",
      ">\t\n\nShown",
    ],
    ["a byte order mark", "\uFEFF<!-- HIDDEN -->shown", "shown"],
    ["a comment after a byte order mark", "\uFEFF<div><!--\n\nHIDDEN", "<div>"],

    // Tags and attributes.
    [
      "an attribute GitHub drops",
      'Thanks <span x="HIDDEN">ok</span>.',
      "Thanks <span>ok</span>.",
    ],
    [
      "an unquoted upper-case attribute",
      "Thanks <SPAN X=HIDDEN>ok</SPAN>.",
      "Thanks <SPAN>ok</SPAN>.",
    ],
    [
      "an attribute only shown on hover",
      'See <a href="https://example.com" title="HIDDEN">docs</a>.',
      'See <a href="https://example.com">docs</a>.',
    ],
    ["an attribute on an end tag", '<div>\n</a href="HIDDEN">', "<div>\n</a>"],
    [
      "an attribute on a continuation line in a blockquote",
      '> <div\n> x="HIDDEN">ok</div>',
      "> <div>ok</div>",
    ],
    [
      "an open quoted attribute value",
      'Text\n\n<div x="HIDDEN\nHIDDEN\n\nHIDDEN',
      "Text\n\n<div " + REST,
    ],
    [
      "tag names GitHub drops",
      "<x-HIDDEN>ok</x-HIDDEN> <HIDDEN>ok</HIDDEN>",
      "ok ok",
    ],
    [
      "a script written to pass GitHub's tag filter",
      "<div>\n<script/x>\n</div>\n\nHIDDEN para\n\n</script>\n\nHIDDEN",
      "<div>\n",
    ],
    [
      "a script that `</scriptx>` does not close",
      "<div>\n<script/x>\n</div>\n\n</scriptx>\n\nHIDDEN",
      "<div>\n",
    ],
    [
      "an attribute before an open quoted value",
      '<div title="HIDDEN" x="open\n\nHIDDEN\n\nHIDDEN"',
      "<div " + REST,
    ],
    [
      "a tag left open at the end of an HTML block",
      "<div x\n\n<title HIDDEN HIDDEN2>\n\nafter",
      "<div>\n\nafter",
    ],
    [
      "a dropped tag left open at the end of an HTML block",
      "<div>\n<x-y foo=HIDDEN\n\nshown",
      "<div>\n\n\nshown",
    ],
    [
      "a tag left open before a paragraph in a tight list",
      "- <!-- a --> <div x\n  HIDDEN",
      "-  <div" + REST,
    ],
    // Where these end depends on the tags around them, so everything after
    // them is removed.
    [
      "a video, whose fallback content is not shown",
      'shown <video src="https://e.x/v.mp4">HIDDEN</video> HIDDEN',
      "shown " + REST,
    ],
    [
      "video nesting GitHub keeps",
      "<div><video><div></video>HIDDEN</div></div>",
      "<div>" + REST,
    ],
    [
      "ruby parentheses",
      "a <ruby>b<rp>(HIDDEN</rp><rt>c</rt><rp>)</rp></ruby> HIDDEN",
      "a <ruby>b" + REST,
    ],
    [
      "a script with a comment in it",
      "<div>\n<script/x><!--<script/x></script/x>HIDDEN</script/x>HIDDEN\n</div>",
      "<div>\n" + REST,
    ],
    ["lower-case CDATA", "a <![cdata[HIDDEN]]> b", "a  b"],
    [
      "a second href",
      '<a href="https://e.x/ok" href="https://e.x/HIDDEN">x</a>',
      '<a href="https://e.x/ok">x</a>',
    ],

    // Definitions, labels and titles.
    ["a link definition", "Thanks.\n\n[//]: # (HIDDEN)", "Thanks.\n\n"],
    [
      "a definition in a blockquote",
      "Thanks.\n\n> [x]: # (HIDDEN)",
      "Thanks.\n\n> ",
    ],
    [
      "a reference label",
      "[click][HIDDEN]\n\n[HIDDEN]: https://e.x/a 'HIDDEN'",
      "[click][link-1]\n\n\n\n[link-1]: https://e.x/a",
    ],
    [
      "a comment in a label",
      "[a<!-- HIDDEN -->b] [c][a<!-- HIDDEN -->b]\n\n[a<!-- HIDDEN -->b]: https://e.x/",
      "[ab][link-1] [c][link-1]\n\n\n\n[link-1]: https://e.x/",
    ],
    [
      "a second definition of a label",
      "[x]\n\n[x]: https://e.x/a\n[x]: https://e.x/HIDDEN",
      "[x][link-1]\n\n\n\n\n[link-1]: https://e.x/a",
    ],
    [
      "a definition used only inside a comment",
      "> <!--\n\n[x]\n\n<p>--></p>\n\n[x]: https://e.x/HIDDEN",
      "> </p>\n\n",
    ],
    [
      "a definition used only by an unused footnote",
      "[^a]: see [x]\n\n[x]: https://e.x/HIDDEN",
      "\n\n",
    ],
    [
      "a definition whose label GitHub does not match",
      "[i]: https://e.x/HIDDEN\n\n[ı]",
      "\n\n[ı]",
    ],
    [
      "a definition whose label GitHub's older case folding does not match",
      "[\uA7C0]: https://e.x/HIDDEN\n\n[\uA7C1]",
      "\n\n[\uA7C1]",
    ],
    [
      "the label of a reference GitHub pairs by Unicode case",
      "[\u1E9E]: /u 'HIDDEN'\n\n[t][ss]",
      "\n\n[t]",
    ],
    [
      "a definition with a declaration-like destination",
      "[foo]: <!a b> 'HIDDEN'\n\n[foo] [y](<!a b> (HIDDEN))",
      "\n\n[foo][link-1] [y](<!a b>)\n\n[link-1]: <!a b>",
    ],
    [
      "a second definition of a label with other whitespace",
      "[a b]: /ok\n[a  b]: /HIDDEN\n\n[a  b]",
      "\n\n\n[a  b][link-1]\n\n[link-1]: /ok",
    ],
    [
      "a definition used only from a table cell GitHub drops",
      "| a |\n|---|\n| b | [x] |\n\n[x]: https://e.x/HIDDEN",
      "| a |\n|---|\n| b \n\n",
    ],
    [
      "a definition used only by an image inside a comment",
      "<div><!--\n\n![x][r]\n\n[r]: https://e.x/HIDDEN",
      "<div>",
    ],
    [
      "a definition shadowed by a task list item",
      "- [x] done\n\n[x]: https://e.x/HIDDEN",
      "- [x] done\n\n",
    ],
    [
      "image descriptions",
      "![HIDDEN [b] HIDDEN](https://e.x/a.png) ![HIDDEN][d] ![<!-- HIDDEN -->]\n\n[d]: https://e.x/b.png\n[<!-- HIDDEN -->]: https://e.x/c.png",
      "![](https://e.x/a.png) ![][link-1] ![][link-2]\n\n\n\n\n[link-1]: https://e.x/b.png\n[link-2]: https://e.x/c.png",
    ],
    [
      "link titles",
      '[a](https://e.x/ (HIDDEN)) [b [c] d](https://e.x/ "HIDDEN") [e](https://e.x/ "x\\"HIDDEN") [f](x (<!-- HIDDEN -->))',
      "[a](https://e.x/) [b [c] d](https://e.x/) [e](https://e.x/) [f](x)",
    ],

    // Footnotes.
    ["an unused footnote", "Thanks.\n\n[^1]: HIDDEN", "Thanks.\n\n"],
    [
      "a footnote hidden by a comment left open in the body",
      "See [^1].\n\n[^1]: HIDDEN note\n\n<!--\n",
      "See [^1].\n\n\n\n",
    ],
    [
      "a footnote hidden by a comment left open in an earlier footnote",
      "See [^a] and [^b].\n\n[^b]: HIDDEN\n\n[^a]: x\n\n    <!--",
      "See [^1] and [^2].\n\n\n\n[^1]: x\n\n    ",
    ],
    [
      "a footnote after a comment closed in the body",
      "See [^1] and [^2].\n\n[^1]: a\n\n    <!--\n\n<p>--></p>\n\n[^2]: HIDDEN",
      "See [^1] and [^2].\n\n[^1]: a\n\n    \n<p>--></p>\n\n",
    ],
    [
      "a second definition of a footnote",
      "See [^1].\n\n[^1]: shown\n\n[^1]: HIDDEN",
      "See [^1].\n\n[^1]: shown\n\n",
    ],
    [
      "a footnote referred to only from a table cell GitHub drops",
      "| a |\n|---|\n| b | [^1] |\n\n[^1]: HIDDEN",
      "| a |\n|---|\n| b \n\n",
    ],
    [
      "footnote labels, which GitHub shows as numbers",
      "a [^HIDDEN1]\n\n[^HIDDEN1]: alpha\n\n[^C]: HIDDEN [^HIDDEN2]\n\n[^HIDDEN2]: delta",
      "a [^1]\n\n[^1]: alpha\n\n\n\n[^2]: delta",
    ],
    [
      "a footnote whose label GitHub may pair by Unicode case",
      "See [^\u0131] [^\u10D0].\n\n[^i]: HIDDEN\n[^\u1C90]: HIDDEN",
      "See [^] [^].\n\n\n",
    ],
    [
      "a footnote label that differs from an earlier one in ASCII case",
      "x[^a]\n\n[^A]: shown\n[^a]: HIDDEN",
      "x[^1]\n\n[^1]: shown\n",
    ],
    [
      "a footnote whose label has a `[`",
      "x[^a[b]\n\n[^a[b]: HIDDEN\n\n    HIDDEN2\n\n> [^c[d]: HIDDEN\n\nshown",
      "x[^a[b]\n\n\n\n> \n\nshown",
    ],
    [
      "a footnote call that is a link's text on GitHub",
      "x[^1](u 'HIDDEN') y[^2][a]\n\n[a]: /u\n[^1]: HIDDEN\n[^2]: HIDDEN",
      "x[^1](u) y[^2][link-1]\n\n\n\n\n\n[link-1]: /u",
    ],
    [
      "footnote labels with characters that are not markup",
      "x[^R&D] [^a<b] [^a\\b] [^a`b]\n\n[^R&D]: one\n[^a<b]: two\n[^a\\b]: three\n[^a`b]: four",
      "x[^1] [^2] [^3] [^4]\n\n[^1]: one\n[^2]: two\n[^3]: three\n[^4]: four",
    ],
    [
      "a footnote label that is not plain text",
      "See [^a<!--HIDDEN-->b] [^c`HIDDEN`].\n\n[^a<!--HIDDEN-->b]: HIDDEN\n[^c`HIDDEN`]: HIDDEN",
      "See [^a] [^c].\n\n\n",
    ],
    [
      "a footnote defined inside another and not used",
      "See [^1].\n\n[^1]: one\n\n    [^2]: HIDDEN",
      "See [^1].\n\n[^1]: one\n\n    ",
    ],

    // Tables.
    [
      "table cells past the header's count",
      "| a |\n|---|\n| x | HIDDEN |\n| y |",
      "| a |\n|---|\n| x \n| y |",
    ],
    [
      "a cell past the count in a row that looks like a definition",
      "|a|\n|-|\n[b]: /u|HIDDEN\n\n[b]",
      "|a|\n|-|\n[b]: /u\n\n[b]",
    ],

    [
      "a footnote definition that ends a table",
      "|a|b|\n|-|-|\n[^q]: HIDDEN|c",
      "|a|b|\n|-|-|\n",
    ],

    // A bare URL is a link on GitHub, which takes a backtick, `\` or `[`.
    [
      "a footnote call in a bare URL",
      "see http://e.x/[^a] shown\n\n[^a]: HIDDEN",
      "see " + REST,
    ],
    [
      "a link title after a backtick in a bare URL",
      'shown https://e.x/`a [b](https://e.y "HIDDEN") `',
      "shown " + REST,
    ],
    // Where micromark's bare URLs differ from GitHub's.
    ["an ftp URL", "a ftp://x.y/`<?HIDDEN?>` HIDDEN", "a " + REST],
    [
      "a link after a bare URL that is cut",
      "a https://e.x/\\x\n\n[b][r]\n\n[r]: /HIDDEN",
      "a " + REST,
    ],
    [
      "a URL with a no-break space",
      "a https://x.y/\u00a0`<?HIDDEN?>` HIDDEN",
      "a " + REST,
    ],
    ["a URL with `](`", "a https://x.y/](`<?HIDDEN?>` HIDDEN", "a " + REST],
    [
      "an upper-case www",
      "a WWW.x.y/` HIDDEN ` <?HIDDEN?> ` HIDDEN",
      "a " + REST,
    ],
    [
      "a comment in an ftp URL",
      'a ftp://x.y/`<!-- HIDDEN` <b title="-->">HIDDEN</b>',
      "a " + REST,
    ],

    [
      "a video with only sources in it",
      '<video src="v.mp4">\n  <source src="a.webm">\n</video>\n\nshown <!-- HIDDEN -->',
      "<video>\n  <source>\n</video>\n\nshown ",
    ],
    // Raw HTML that GitHub may read past where micromark ends it: the rest
    // is removed.
    [
      "a comment closed by `--->`",
      'a <!-- a ---> HIDDEN <b title="-->HIDDEN">HIDDEN</b>\n\nHIDDEN',
      "a " + REST,
    ],
    [
      "a processing instruction closed by `??>`",
      'a <?x ??> HIDDEN <b title="?>HIDDEN">HIDDEN</b> HIDDEN',
      "a " + REST,
    ],
    [
      "CDATA closed by `]]]>`",
      'a <![CDATA[ x ]]]> HIDDEN <b title="]]>HIDDEN">HIDDEN</b>',
      "a " + REST,
    ],
    [
      "a tag left open before a paragraph in a loose list",
      "- <div\n\n  zq0x <!-- a > HIDDEN -->",
      "- <div" + REST,
    ],

    // A link GitHub writes inside a comment that its text closes.
    [
      "the URL of a link that starts in a comment",
      '<div>\n<!--\n</div>\n\n[a <b title="-->"> b](https://e.x/HIDDEN "HIDDEN") shown',
      '<div>\n"> b] shown',
    ],
    [
      "the label of a reference link that starts in a comment",
      '<div>\n<!--\n</div>\n\n[a <b title="-->"> b][HIDDEN] shown\n\n[hidden]: https://e.x/HIDDEN',
      '<div>\n"> b] shown\n\n',
    ],

    // States carried from one HTML block to the next.
    [
      "a tag left open in one HTML block, closed in the next",
      "<div>\n<span a\n\n<div\nHIDDEN\n\nshown",
      "<div>\n<span\n\nshown",
    ],
    [
      "a processing instruction left open in one HTML block",
      "<div>\n<?x\n\n<div\nHIDDEN\n\nshown",
      "<div>\n\n\nshown",
    ],
    [
      "a script end tag left open",
      "- <div><script/x></script/x\n  HIDDEN",
      "- <div>",
    ],

    // Labels.
    [
      "footnotes whose labels are equal only up to Unicode case",
      "x[^ss]\n\n[^\u00df]: HIDDEN\n\n[^SS]: HIDDEN",
      "x[^]\n\n\n\n",
    ],
    [
      "a footnote label ending in a backslash",
      "x[^a\\]\n\n[^a\\]: HIDDEN",
      "x[^a\\]\n\n",
    ],

    // Where micromark (CommonMark 0.31) and GitHub (0.29) disagree.
    [
      "a lower-case `<!x`, which does not start an HTML block on GitHub",
      "Thanks.\n\n<!x\n\n[//]: # (HIDDEN1)\n\n[^9]: HIDDEN2\n\nvisible >",
      "Thanks.\n\n<!x\n\n\n\n\n\nvisible >",
    ],
    [
      "a `source` tag, which starts an HTML block on GitHub",
      "Thanks.\n\n<source x\n```\n<!-- HIDDEN -->\n```\nend",
      "Thanks.\n\n<source>\n```\nend",
    ],
    [
      "an open attribute in a `source` block",
      'Thanks.\n\n<source x="\nHIDDEN1 text\n\nHIDDEN2',
      "Thanks.\n\n<source " + REST,
    ],
    [
      "a comment after a `source` tag",
      "<source> <!-- HIDDEN\n\n-->",
      "<source> ",
    ],
    [
      "a `search` tag, which does not start an HTML block on GitHub",
      "Thanks.\n\n<search x> foo\n- [d]: # (HIDDEN1)\n- [^9]: HIDDEN2\n\nend",
      "Thanks.\n\n foo\n- \n- \n\nend",
    ],
  ])("%s", (_name, input, expected) => {
    expect(stripHiddenMarkdown(input)).toBe(expected);
  });
});

describe("stripHiddenMarkdown keeps text GitHub renders", () => {
  it.each([
    ["a referenced footnote", "See [^1].\n\n[^1]: Shown note."],
    [
      "comment syntax in a code span",
      "Use `<!-- note -->` to write a comment.",
    ],
    ["a fenced code block", "```\n<!-- open\n```\nShown"],
    ["a diff in a fence", "```\n-<!-- old header\n+<!-- new header -->\n```"],
    ["an indented code block", "Example:\n\n    <!-- shown -->\n"],
    [
      "tags and processing instructions in code",
      'Run `<span x="a">` and:\n\n```\n<?php echo 1; ?>\n```\n',
    ],
    ["an unclosed comment in the middle of a line", "a <!-- b\n\nShown"],
    ["a lower-case `<!x`, which GitHub shows as text", "<!x >"],
    ["a malformed end tag in text", "a </ b> c"],
    ["a filtered tag, which GitHub shows as text", "<script>shown</script>"],
    [
      "a `textarea` block, which GitHub shows as text",
      "<textarea>\n\n[x]: # (shown)\n\n</textarea>",
    ],
    [
      "an HTML block indented with tabs",
      "-\t<details>\n\t<summary>s</summary>\n\tvisible\n\t</details>",
    ],
    [
      "an HTML block in a blockquote with tabs",
      ">\t<div>\n>\tvisible\n>\t</div>",
    ],
    ["autolinks", "<https://e.x/a> www.e.x"],
    ["an image URL", '<img src="https://e.x/a.png"> ![](https://e.x/b.png)'],
    ["a link with upper-case names", '<A HREF="https://e.x/a">a</A>'],
    ["a suggested change", "```suggestion\nfixed();\n```"],
    ["a long blank line", " ".repeat(600) + "\n\n<b>x</b>"],
    ["a NUL with no markup", "a\0b"],
    [
      "a long indented line in code",
      "```\n" + " ".repeat(600) + "^ <b>x</b>\n```",
    ],
    [
      "relative and upper-case URLs GitHub keeps",
      '![](/a.png) ![](a.png?x=1) ![](./a/b.png) <a href="HTTPS://e.x/a">l</a> [m](HTTPS://e.x/b)',
    ],
    ["lower-case and short declarations inline", "a <!x shown> b <!DOCTYPE> c"],
    ["a tag name at the end of an HTML block", "<div>\n<script"],
    [
      "text after a tag that a paragraph's tag closes",
      "<div>\n<span\n\nshown\n\n<p>\nmore",
    ],
    ["two footnote calls in a row", "x[^1][^2]\n\n[^1]: one\n[^2]: two"],
    ["a footnote with a pipe", "[^1]: a | b\n\ny[^1]"],
    ["a thematic break of many markers", "<b>x</b>\n\n" + "- ".repeat(300)],
  ])("%s", (_name, input) => {
    expect(stripHiddenMarkdown(input)).toBe(input);
  });

  it.each([
    ["`--!>`", "<!-- a --!> Shown", " Shown"],
    ["`<!-->`", "<!--> Shown", " Shown"],
    ["`<!--->`", "<!---> Shown", " Shown"],
    ["a raw `-->`", "> <!-- a\n\n<p>--></p>\n\nShown", "> </p>\n\nShown"],
  ])("text after a comment closed by %s", (_name, input, expected) => {
    expect(stripHiddenMarkdown(input)).toBe(expected);
  });

  it("keeps the content of a tag GitHub drops", () => {
    expect(stripHiddenMarkdown("<div>\n<style/x>shown</style>\n</div>")).toBe(
      "<div>\nshown</style>\n</div>",
    );
  });
});

describe("stripHiddenMarkdown on input it cannot check", () => {
  let warn: ReturnType<typeof spyOn>;
  beforeEach(() => {
    warn = spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it("replaces deeply nested content, and warns", () => {
    expect(stripHiddenMarkdown("<b>x</b>\n" + "- ".repeat(300) + "a")).toBe(
      UNCHECKED_CONTENT,
    );
    expect(stripHiddenMarkdown("<!-- HIDDEN -->\n\n" + ">".repeat(25000))).toBe(
      UNCHECKED_CONTENT,
    );
    // Each line continues the lists above it and opens 32 more.
    let lines = "<b>\n\n";
    for (let k = 0; lines.length < 60000; k++) {
      lines += "\t".repeat(16 * k) + "- ".repeat(32) + "a\n";
    }
    const start = performance.now();
    expect(stripHiddenMarkdown(lines)).toBe(UNCHECKED_CONTENT);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it("replaces content that takes too long to parse", () => {
    const start = performance.now();
    expect(
      stripHiddenMarkdown("<b>x</b>\n\n" + "a\n-\n".repeat(16384), {
        timeLimitMs: 50,
      }),
    ).toBe(UNCHECKED_CONTENT);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it.each([
    ["a link label", "[" + "b".repeat(1000) + "]: HIDDEN\n\n[x]"],
    ["a footnote label", "[^" + "b".repeat(1000) + "]: HIDDEN\n\n[x]"],
    ["a form feed", '\f~~~\n<b title="HIDDEN">x</b>\n~~~'],
    ["a vertical tab", 'a <span\vfoo="HIDDEN">b</span>'],
    ["a NUL", "a\0 <!-- HIDDEN -->"],
  ])("replaces %s that micromark reads differently", (_name, input) => {
    expect(stripHiddenMarkdown(input)).toBe(UNCHECKED_CONTENT);
  });

  it("returns normal content quickly", () => {
    const paragraph =
      "Some text with a [link](https://example.com), `code` and <b>bold</b>.\n\n- item\n- item\n\n> quote\n\n";
    const content = paragraph.repeat(Math.floor(65536 / paragraph.length));
    const start = performance.now();
    expect(stripHiddenMarkdown(content)).toBe(content);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("checks arbitrary input without failing", () => {
    const pieces = [
      "<!--",
      "-->",
      "--!>",
      "<",
      ">",
      "[",
      "]",
      "(",
      ")",
      "^",
      "!",
      "`",
      "```",
      "|",
      "\n",
      "\n\n",
      "> ",
      "- ",
      "1. ",
      "    ",
      "\t",
      '"',
      "'",
      "=",
      "<div",
      "<a href=",
      "<script/x>",
      "</script>",
      "<!x",
      "<?",
      "x",
      ":",
      "&#58;",
      "\\",
      "\r\n",
      "*",
    ];
    let seed = 1;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let n = 0; n < 2000; n++) {
      let input = "";
      const length = 1 + Math.floor(random() * 40);
      for (let k = 0; k < length; k++) {
        input += pieces[Math.floor(random() * pieces.length)];
      }
      expect(stripHiddenMarkdown(input)).not.toBe(UNCHECKED_CONTENT);
    }
    // Only content cut at the end, never all of it.
    for (const [message] of warn.mock.calls) {
      expect(String(message)).toMatch(/^Removed the end/);
    }
  });
});

describe("sanitizeContent", () => {
  it("runs the Markdown pass by default", () => {
    expect(sanitizeContent("Thanks.\n\n[^1]: HIDDEN")).toBe("Thanks.\n\n");
  });

  it("does not treat a title as Markdown", () => {
    expect(sanitizeContent("Fix <!-- the parser", { markdown: false })).toBe(
      "Fix <!-- the parser",
    );
  });

  it("does not treat a diff hunk as Markdown", () => {
    const hunk = '@@ -1,2 +1,2 @@\n <div class="a\n-old\n+new';
    expect(sanitizeContent(hunk, { markdown: false })).toBe(hunk);
  });

  it("still runs the older passes after the Markdown pass", () => {
    // Even in code, as before.
    expect(sanitizeContent("```\n<!-- x -->\n![alt](u)\n```")).toBe(
      "```\n\n![](u)\n```",
    );
  });

  it("keeps the HTML of Claude's own comments with markdown: false", () => {
    const comment =
      '<img src="https://e.x/spinner.gif" width="14px" height="14px" /> Working\n\n<details open><summary>Plan</summary>Step</details>';
    expect(sanitizeContent(comment, { markdown: false })).toBe(comment);
  });
});
