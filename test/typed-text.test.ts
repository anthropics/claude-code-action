import { describe, expect, it } from "bun:test";
import { sanitizeTypedText } from "../src/github/utils/typed-text";

// Stands in for GitHub, with a page that shows the Markdown without the parts
// that match `hidden`. `literal` is for text in code, where the page shows an
// entity as it was typed.
function page(hidden: RegExp[], { literal = false } = {}) {
  return async (markdown: string) => {
    for (const pattern of hidden) markdown = markdown.replace(pattern, "");
    if (literal) markdown = markdown.replaceAll("&", "&amp;");
    return `<p>${markdown.replaceAll("<", "&lt;")}</p>`;
  };
}
const showsAll = page([], { literal: true });

describe("sanitizeTypedText", () => {
  it("keeps everything that the page shows", async () => {
    for (const text of [
      "Replace `<!-- a -->` and `&#8203;` here",
      '```html\n<img alt="Logo" title="Home">\n```',
      '/create-issue title="Fix _login_ &amp; more" labels=bug',
      "rows![i][j] and \\![Logo](https://e.com)",
      "Set:\n[retries]: 5\n[timeout]: 30",
      "a <!-- b\n\n[^1]: c",
      "````md\n```js title here\ncode()\n```\n````",
    ]) {
      expect(await sanitizeTypedText(text, showsAll)).toBe(text);
    }
  });

  it("removes each kind of text that the page doesn't show", async () => {
    const cases: Array<[string, RegExp, string]> = [
      ["a <!-- hidden --> b", /<!--.*?-->/, "a  b"],
      ['<b title="hidden">a</b>', /<b.*?>/, "<b>a</b>"],
      ["</div title='hidden'>", /<.*>/, "</div>"],
      ['<pre\n\ntitle="hidden">a', /<[^]*?>/, "<pre\n>a"],
      ['<i class="b"alt=hidden>a</i>', /<i.*?>/, '<i class="b">a</i>'],
      ['<b ti&#116;le="hidden">a</b>', /<b.*?>/, "<b>a</b>"],
      ["![hidden [b [c]]](a.png)", /!\[.*\)/, "![](a.png)"],
      ['<b title= alt="b hidden">a</b>', /<b.*?>/, "<b>a</b>"],
      ["<b/alt='hidden'>a</b>", /<b.*?>/, "<b>a</b>"],
      ["<b&#32;alt='hidden'>a</b>", /<b.*?>/, "<b>a</b>"],
      ["a ![hidden]\n\n[hidden]: https://e.com", /!\[[^]*/, "a ![]\n\n"],
      ["![^hidden words](a.png)", /!\[.*\)/, "![](a.png)"],
      ['[a](<u\\>v> "hidden")', /\(.*\)/, "[a](<u\\>v>)"],
      ["![`[` hidden](a.png)", /!\[.*\)/, "![](a.png)"],
      ['[a](https://e.com "hidden")', /\(.*\)/, "[a](https://e.com)"],
      [
        "[a](\nhttps://e.com/(b) (hidden))",
        /\([^]*\)/,
        "[a](\nhttps://e.com/(b))",
      ],
      ['[a](https://e.com "b \\" hidden")', /\(.*\)/, "[a](https://e.com)"],
      ["a\n\n[//]: # (hidden)", /\[.*\)/, "a\n\n"],
      [
        "[a]\n\n[A]: https://e.com 'hidden'",
        /\[A.*'/,
        "[a]\n\n[A]: https://e.com",
      ],
      ["```js hidden words\na()\n```", /js.*/, "```js\na()\n```"],
      ["~~~js `hidden`\na()\n~~~", /js.*/, "~~~js\na()\n~~~"],
    ];
    for (const [text, hidden, expected] of cases) {
      expect(await sanitizeTypedText(text, page([hidden]))).toBe(expected);
    }
  });

  it("goes by each place in the text, not by the same words elsewhere", async () => {
    expect(
      await sanitizeTypedText(
        "Use `<!--` or <code>&lt;!--</code>.\n\n<div>\n`<!--` hidden -->\n</div>",
        page([/<div>[^]*/]),
      ),
    ).toBe("Use `<!--` or <code>&lt;!--</code>.\n\n<div>\n`\n</div>");
    expect(
      await sanitizeTypedText(
        'Keep the tests. [a](https://e.com "the tests")',
        page([/\(.*\)/]),
      ),
    ).toBe("Keep the tests. [a](https://e.com)");
  });

  it("removes a comment that is never closed up to the next line shown", async () => {
    const text = "> <!-- hidden\n> hidden\n\nPlease fix it";
    expect(await sanitizeTypedText(text, page([/<!--[^]*\n\n/]))).toBe(
      "> Please fix it",
    );
    expect(await sanitizeTypedText(text, page([/<!--[^]*/]))).toBe("> ");
  });

  it("finds the next line shown, however it starts", async () => {
    for (const line of [
      "Note: fix it",
      "README.md needs an update",
      "foo() fails",
      "[this](https://e.com/x) is wrong",
      "https://e.com/x is wrong",
      "\u8BF7\u4FEE\u590D\u3002",
    ]) {
      expect(
        await sanitizeTypedText(
          `> <!-- hidden\n\n${line}`,
          page([/<!--[^]*\n\n/]),
        ),
      ).toBe(`> ${line}`);
    }
  });

  it("removes a footnote that nothing refers to, and not what follows it", async () => {
    expect(
      await sanitizeTypedText(
        "a\n\n[^b]: hidden\n**hidden**\n- shown\n- shown",
        page([/\[\^[^]*\*\*\n/]),
      ),
    ).toBe("a\n\n- shown\n- shown");
    expect(
      await sanitizeTypedText("a\n\n[^b]: hidden\n\nshown", page([/\[.*/])),
    ).toBe("a\n\n\n\nshown");
  });

  it("decodes entities, but not in code or into markup", async () => {
    const text = "`a` caf&#233;&#8203; &#60;!-- b --&#62;";
    expect(await sanitizeTypedText(text, page([]))).toBe(
      "`a` café &#60;!-- b --&#62;",
    );
    expect(await sanitizeTypedText(text, showsAll)).toBe(text);
  });

  it("asks for a rendering only if something may be hidden", async () => {
    let calls = 0;
    const render = async () => {
      calls++;
      return undefined;
    };
    for (const text of [
      "Fix `a` in\n```js\nb()\n```",
      "a &#39;b&#39;",
      "![](a.png) [b](https://e.com)",
    ]) {
      await sanitizeTypedText(text, render);
    }
    expect(calls).toBe(0);
    // Without a rendering, all of what may be hidden goes.
    expect(await sanitizeTypedText("`<!-- a -->` b", render)).toBe("`` b");
    expect(calls).toBe(2);
  });

  it("doesn't rely on the page if the marks change it", async () => {
    // A mark in a label breaks the reference, so the alt text would show.
    const text = "![hidden][r&#101;f]\n\n[r&#101;f]: https://e.com/a.png";
    const render = async (markdown: string) =>
      markdown === text ? "<p></p>" : `<p>${markdown}</p>`;
    expect(await sanitizeTypedText(text, render)).not.toContain("hidden");
  });

  it("keeps what the page shows next to an emoji with a joiner", async () => {
    const text =
      '/create-issue title="Fix it \u{1F937}\u200D\u2642\uFE0F" labels=bug';
    expect(await sanitizeTypedText(text, showsAll)).toBe(
      text.replace("\u200D", ""),
    );
  });

  it("leaves nothing that may be hidden if the marks change the page", async () => {
    let page = 0;
    const render = async () => `<p>${page++}</p>`;
    expect(
      await sanitizeTypedText("a\n```js hidden\nb()\n```\n<!-- hidden", render),
    ).not.toContain("hidden");
  });

  it("keeps a request with a URL that GitHub shortens", async () => {
    const text =
      "It opens with `<!--`, see\nhttps://github.com/o/r/pull/7\nAdd a test.";
    const render = async (markdown: string) =>
      showsAll(markdown.replace("https://github.com/o/r/pull/7", "#7"));
    expect(await sanitizeTypedText(text, render)).toBe(text);
  });

  it("doesn't go by a page of decoded text", async () => {
    const text =
      "&#126;&#126;&#126;\n<img&#32;alt='hidden'>\n&#126;&#126;&#126;";
    expect(await sanitizeTypedText(text, showsAll)).not.toContain("hidden");
  });

  it("handles invisible characters inside a comment's marks", async () => {
    for (const text of [
      "a <!-- b --\u200B> hidden -->",
      "a <!--\u200B> hidden -->",
      'a <b\ftitle="hidden">',
      'a <b tit\u200Ble="b&#34; hidden words">',
      "a <b&#32;al\u200Bt='hidden'>",
      'a <!-- b --><p al\u200Bt="hidden words">',
    ]) {
      expect(await sanitizeTypedText(text, page([/<!--.*-->/]))).not.toContain(
        "hidden",
      );
    }
  });

  it("removes hidden pieces that overlap", async () => {
    expect(
      await sanitizeTypedText(
        'a\n\n[x]: https://e.com\n"see <!-- " hidden -->',
        page([/\[x\].*\n/, /<!--.*-->/]),
      ),
    ).not.toContain("hidden");
  });

  it("stays fast on long text", async () => {
    for (const part of [
      "<!--",
      "<!-- a\n",
      "[a](b (",
      "](",
      "<b title=' ",
      '[a]: b "\n',
      "![[",
      "```a b\n",
      "[^1]: a\n\n",
      "&#97;`",
      "a-",
      `[a]:${" ".repeat(60000)}`,
      `title${" ".repeat(60000)}`,
    ]) {
      const text = part.repeat(Math.ceil(60000 / part.length));
      const start = performance.now();
      await sanitizeTypedText(text, async () => "<p></p>");
      expect(performance.now() - start).toBeLessThan(2000);
    }
  });
});
