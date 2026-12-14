import { describe, expect, it } from "bun:test";
import {
  needsRendering,
  sanitizeTypedText,
} from "../src/github/utils/typed-text";

describe("sanitizeTypedText", () => {
  it("keeps code exactly and removes what is hidden around it", () => {
    const typed = [
      "Replace `<!-- shown -->` <!-- hidden --> and `&#8203;` in:",
      "```html hidden words",
      '<img alt="Shown" title="Shown">',
      "```",
      "> ~~~",
      "> <!-- quoted -->",
      "> ~~~",
      "",
      "    <!-- indented -->",
      "",
      '![hidden](a.png) [docs](https://example.com "hidden")',
      '<b title="hidden">bold</b>',
    ].join("\n");
    const html = `<p>Replace <code>&lt;!-- shown --&gt;</code>  and <code>&amp;#8203;</code> in:</p>
<div class="highlight highlight-text-html-basic"><pre>&lt;<span>img</span> alt="Shown" title="Shown"&gt;</pre></div>
<blockquote><pre><code>&lt;!-- quoted --&gt;
</code></pre></blockquote>
<pre><code>&lt;!-- indented --&gt;
</code></pre>
<p><img src="a.png" alt="hidden"> <a href="https://example.com" title="hidden">docs</a>
<b title="hidden">bold</b></p>`;

    expect(sanitizeTypedText(typed, html)).toBe(
      [
        "Replace `<!-- shown -->`  and `&#8203;` in:",
        "```html",
        '<img alt="Shown" title="Shown">',
        "```",
        "> ~~~",
        "> <!-- quoted -->",
        "> ~~~",
        "",
        "    <!-- indented -->",
        "",
        "![](a.png) [docs](https://example.com)",
        "<b>bold</b>",
      ].join("\n"),
    );
  });

  it("doesn't pair a comment mark in code with a later comment", () => {
    expect(
      sanitizeTypedText(
        "The opener `<!--` is wrong, delete it.\n\n<!-- note -->",
        "<p>The opener <code>&lt;!--</code> is wrong, delete it.</p>",
      ),
    ).toBe("The opener `<!--` is wrong, delete it.\n\n");
  });

  it("goes by the rendering, not by backticks alone", () => {
    expect(
      sanitizeTypedText(
        "<div>\n`<!-- hidden -->`\n</div>\n\n`shown`",
        "<div>\n``\n</div>\n<p><code>shown</code></p>",
      ),
    ).toBe("<div>\n``\n</div>\n\n`shown`");
    expect(
      sanitizeTypedText("<!-- ` --> a `b` c", "<p> a <code>b</code> c</p>"),
    ).toBe(" a `b` c");
  });

  it("removes code's contents that would be hidden if there is no rendering", () => {
    expect(sanitizeTypedText("`<!-- a -->` b")).toBe("`` b");
  });

  it("keeps text that the page shows, whatever it looks like", () => {
    const cases: Array<[string, string]> = [
      [
        '/create-issue title="Fix _login_ &amp; more" labels=bug',
        '<p>/create-issue title="Fix <em>login</em> &amp; more" labels=bug</p>',
      ],
      [
        "for i <n set title=Done and stop",
        "<p>for i &lt;n set title=Done and stop</p>",
      ],
      [
        "Please set:\n[retries]: 5\n[timeout]: 30",
        "<p>Please set:<br>\n[retries]: 5<br>\n[timeout]: 30</p>",
      ],
      [
        "See [docs].\n\n[docs]: https://e.com\n\n(Keep the tests.)",
        '<p>See <a href="https://e.com">docs</a>.</p>\n<p>(Keep the tests.)</p>',
      ],
      ["a <!-- b", "<p>a &lt;!-- b</p>"],
      ["a[^1]\n\n[^1]: shown", "<p>a<sup>1</sup></p><ol><li>shown</li></ol>"],
    ];
    for (const [typed, html] of cases) {
      expect(sanitizeTypedText(typed, html)).toBe(typed);
    }
  });

  it("finds code in lists, quotes and other code", () => {
    const cases: Array<[string, string]> = [
      [
        "```md\n1. Step\n\n    ```html\n    <!-- a -->\n    ```\n```",
        "<pre>1. Step\n\n    ```html\n    &lt;!-- a --&gt;\n    ```\n</pre>",
      ],
      [
        "1. Replace this:\n\n       <!-- old -->\n\n    with nothing.",
        "<ol><li><p>Replace this:</p><pre><code>&lt;!-- old --&gt;\n</code></pre><p>with nothing.</p></li></ol>",
      ],
      [
        "> ```html\n> > <!-- a -->\n> ```",
        "<blockquote><pre>&gt; &lt;!-- a --&gt;\n</pre></blockquote>",
      ],
      [
        "> use `<!-- a\n> b -->` now",
        "<blockquote><p>use <code>&lt;!-- a b --&gt;</code> now</p></blockquote>",
      ],
    ];
    for (const [typed, html] of cases) {
      expect(sanitizeTypedText(typed, html)).toBe(typed);
    }
  });

  it("removes a comment that is never closed", () => {
    expect(
      sanitizeTypedText("Good\n\n<!--\nhidden\n\nhidden", "<p>Good</p>"),
    ).toBe("Good\n\n");
  });

  it("removes definitions that nothing uses, and the titles of others", () => {
    expect(
      sanitizeTypedText(
        "Good\n\n[//]: # (hidden)\n\n> [x]: # 'hidden'\n\n[^1]: hidden",
        "<p>Good</p>",
      ),
    ).toBe("Good\n\n\n\n> \n\n");
    expect(
      sanitizeTypedText(
        "See [the docs][D].\n\n[d]: https://e.com 'hidden'",
        '<p>See <a href="https://e.com" title="hidden">the docs</a>.</p>',
      ),
    ).toBe("See [the docs][D].\n\n[d]: https://e.com");
  });

  it("removes link titles, alt text and attributes in any valid form", () => {
    const cases: Array<[string, string]> = [
      ["[a](https://e.com (hidden))", "[a](https://e.com)"],
      ["[a](https://e.com 'hidden')", "[a](https://e.com)"],
      ['[a](https://e.com "b \\" hidden")', "[a](https://e.com)"],
      ['[a](\nhttps://e.com/\\(x "hidden")', "[a](\nhttps://e.com/\\(x)"],
      ["![b [c] hidden](c.png) ![hidden][d]", "![](c.png) ![][d]"],
      ['<div class="b"title="hidden">a</div>', '<div class="b">a</div>'],
      ['<div class=b\' title="hidden words">a</div>', "<div class=b'>a</div>"],
      ['<div ti&#116;le="hidden">a</div>', "<div>a</div>"],
    ];
    for (const [typed, expected] of cases) {
      expect(sanitizeTypedText(typed, "<p>a</p>")).toBe(expected);
    }
  });

  it("goes by each place in the text, not by the same words elsewhere", () => {
    expect(
      sanitizeTypedText(
        "Use `<!--` to open.\n\n<!--\nhidden",
        "<p>Use <code>&lt;!--</code> to open.</p>",
      ),
    ).toBe("Use `<!--` to open.\n\n");
    expect(
      sanitizeTypedText(
        "Show &#60;!-- here.\n\n<!--\nhidden",
        "<p>Show &lt;!-- here.</p>",
      ),
    ).toBe("Show &#60;!-- here.\n\n");
    expect(
      sanitizeTypedText(
        "Use `<!--` to open.\n\n<div>\n`<!--` hidden -->\n</div>",
        "<p>Use <code>&lt;!--</code> to open.</p><div>`</div>",
      ),
    ).not.toContain("hidden");
    expect(
      sanitizeTypedText(
        'Keep the tests. [a](https://e.com "the tests")',
        '<p>Keep the tests. <a href="https://e.com" title="the tests">a</a></p>',
      ),
    ).toBe("Keep the tests. [a](https://e.com)");
  });

  it("removes hidden text that resembles something on the page", () => {
    const cases: Array<[string, string]> = [
      ['Text\n\n</div title="hidden words">', "<p>Text</p>"],
      [
        'Text\n\n<pre\n\ntitle="hidden words">log</pre>',
        "<p>Text</p><pre>log</pre>",
      ],
      [
        'A final test <img src="a.png" alt="&#hidden_words;">',
        '<p>A final test <img src="a.png"></p>',
      ],
      [
        "No hidden words here.\n\n<!-- hidden words <!-- -->",
        "<p>No hidden words here.</p>",
      ],
      [
        "Fix it. Thanks\n\n<!--\n\nThanks\n\nhidden words",
        "<p>Fix it. Thanks</p>",
      ],
      [
        "<div>\n`<!--` hidden words -->\n</div>\n\nUse `<!--` to open.",
        "<div>\n`\n</div><p>Use <code>&lt;!--</code> to open.</p>",
      ],
      [
        "Text ![a [b [hidden words] c] d](a.png)",
        '<p>Text <img src="a.png"></p>',
      ],
    ];
    for (const [typed, html] of cases) {
      const visible = html.includes("No hidden words here.") ? 1 : 0;
      const result = sanitizeTypedText(typed, html);
      expect(result.match(/hidden.words/g)?.length ?? 0).toBe(visible);
    }
  });

  it("keeps the list after a footnote that nothing refers to", () => {
    expect(
      sanitizeTypedText(
        "Do these\n\n[^later]: hidden\n- rename it\n- add a test",
        "<p>Do these</p><ul><li>rename it</li><li>add a test</li></ul>",
      ),
    ).toBe("Do these\n\n\n- rename it\n- add a test");
  });

  it("doesn't take an entity for the place of held code", () => {
    expect(
      sanitizeTypedText(
        "`a<b` &#xFDD0;0&#xFDD1;",
        "<p><code>a&lt;b</code> </p>",
      ),
    ).toBe("`a<b` 0");
  });

  it("keeps what follows a quote with a comment that is never closed", () => {
    expect(
      sanitizeTypedText(
        "> <!-- hidden\n\nPlease fix [this](https://e.com/x) now",
        '<blockquote></blockquote><p>Please fix <a href="https://e.com/x">this</a> now</p>',
      ),
    ).toBe("> \n\nPlease fix [this](https://e.com/x) now");
  });

  it("keeps the URL of a label that has code or a line break in it", () => {
    for (const [use, label] of [
      ["[`foo`]", "[`foo`]"],
      ["[the\ndocs]", "[the docs]"],
    ]) {
      const typed = `See ${use}.\n\n${label}: https://e.com/foo`;
      expect(
        sanitizeTypedText(
          typed,
          '<p>See <a href="https://e.com/foo"><code>foo</code></a>.</p>',
        ),
      ).toBe(typed);
    }
  });

  it("keeps an attribute in ordinary text even if it is displayed differently", () => {
    const typed = '/create-issue title=":bug: Make Box<T> generic" labels=bug';
    expect(sanitizeTypedText(typed)).toBe(typed);
  });

  it("stays fast on long text", () => {
    for (const part of [
      "`<!--",
      "[a](b ",
      '<b title="',
      "[a]: b\n",
      "![[",
      " title=",
      "```\n",
      "    a\n",
      "``a",
      "\t\n",
      "~~~a\n",
      "    a\n\n",
      "<b title=x\n",
      "[a]:" + " ".repeat(65000),
      "```a\n~~~\n",
      "<b" + " ".repeat(99),
    ]) {
      const start = performance.now();
      const text = part.repeat(Math.floor(65536 / part.length));
      sanitizeTypedText(text, "<p>x</p>");
      expect(performance.now() - start).toBeLessThan(2000);
    }
  });
});

describe("needsRendering", () => {
  it("is true only when something may be hidden", () => {
    expect(needsRendering("`a` <!-- b -->")).toBe(true);
    expect(needsRendering("`&#8203;`")).toBe(true);
    expect(needsRendering("plain `code` only")).toBe(false);
    expect(needsRendering("```js\ncode()\n```")).toBe(false);
    expect(needsRendering("```js more words\ncode()\n```")).toBe(true);
    expect(needsRendering("a &#8203; title=b")).toBe(true);
  });
});
