import { describe, expect, test } from "bun:test";
import { readTypedText } from "../src/github/utils/typed-request";

/**
 * Reads `text` with `html` as what GitHub shows for it. In `html`, the marks that the
 * code adds to the text go where the same trigger phrases are, in order. {end} is where
 * the one goes that it adds at the end of a request with hidden text after it.
 */
async function read(text: string, html: string, phrase = "@claude") {
  return readTypedText(text, phrase, async (markdown) => {
    const marks = markdown.match(/x[0-9a-f]{16}x\d+x/g) ?? [];
    const end = markdown.match(/x[0-9a-f]{16}xe/)?.[0] ?? "";
    return html
      .replaceAll("{}", () => marks.shift() ?? "")
      .replace("{end}", end);
  });
}
const request = async (text: string, html: string) =>
  (await read(text, html)).request;

describe("readTypedText", () => {
  test("takes the request exactly as typed", async () => {
    const text = "Hi\n\n@claude /fix `a b`\n  **now**, _please_\r\n- x\n1. y\n";
    const html =
      "<p>Hi</p>\n<p>@claude{} /fix <code>a b</code><br>\n<strong>now</strong>, <em>please</em></p>\n<ul>\n<li>x</li>\n</ul>\n<ol>\n<li>y</li>\n</ol>";
    const result = await read(text, html);
    expect(result.request).toBe("/fix `a b`\n  **now**, _please_\n- x\n1. y");
    expect(result.isShown).toBe(true);
  });

  test.each([
    ["@claude help", "<p>@claude{} help</p>", "help"],
    ["@Claude, help", "<p>@Claude{}, help</p>", ", help"],
    ["@claude", "<p>@claude{}</p>", undefined],
    ["mail x@claude /fix", "<p>mail x@claude /fix</p>", undefined],
    ["@claude-bot /fix", "<p>@claude-bot /fix</p>", undefined],
    ["x\ufeff@claude /fix", "<p>x\ufeff@claude /fix</p>", undefined],
    [
      "`a` @claude\u00a0/fix",
      "<p><code>a</code> @claude{}\u00a0/fix</p>",
      "/fix",
    ],
  ])("looks for the phrase by itself (%j)", async (text, html, expected) => {
    expect(await request(text, html)).toBe(expected);
  });

  test.each([
    [
      "in a quote",
      "> @claude /one\n\n@claude /two",
      "<blockquote><p>@claude{0} /one</p></blockquote><p>@claude{1} /two</p>",
    ],
    [
      "in code",
      "` @claude /one`\n\n@claude /two",
      "<p><code> @claude{0} /one</code></p><p>@claude{1} /two</p>",
    ],
    [
      "in a folded section",
      "<details>\n\n@claude /one\n</details>\n\n@claude /two",
      "<details><p>@claude{0} /one</p></details><p>@claude{1} /two</p>",
    ],
  ])("skips a phrase %s", async (_, text, html) => {
    const result = await readTypedText(text, "@claude", async (markdown) => {
      const marks = markdown.match(/x[0-9a-f]{16}x\d+x/g) ?? [];
      return html.replace(/\{(\d)\}/g, (_, i) => marks[Number(i)] ?? "");
    });
    expect(result.request).toBe("/two");
  });

  test.each([
    // Each would be a command or a mention if something was taken out or decoded.
    ["@\u200bclaude /fix", "<p>@\u200bclaude /fix</p>"],
    ["&#64;claude /fix", "<p>@claude /fix</p>"],
    ["@<!-- -->claude /fix", "<p>@claude /fix</p>"],
    ["@claude \u200b/fix", "<p>@claude{} \u200b/fix</p>"],
    ["@claude &#47;fix", "<p>@claude{} /fix</p>"],
    ["@claude <!-- x -->/fix", "<p>@claude{} /fix</p>"],
    ["@claude see @\u2060/a", "<p>@claude{} see @\u2060/a</p>"],
    ["@claude see &#64;/a", "<p>@claude{} see @/a</p>"],
    ["@claude /f<b></b>ix", "<p>@claude{} /f<b></b>ix</p>"],
  ])("never makes a command or a mention (%j)", async (text, html) => {
    expect(await request(text, html)).toBeUndefined();
  });

  test.each([
    ["@claude a <!-- b -->", "<p>@claude{} a </p>"],
    ["@claude a ![b](https://e.test/c)", '<p>@claude{} a <img alt="b"></p>'],
    [
      '@claude a [b](https://e.test/c "d")',
      '<p>@claude{} a <a href="https://e.test/c" title="d">b</a></p>',
    ],
    ["@claude a\n\n[//]: # (b)", "<p>@claude{} a</p>"],
    [
      "@claude a\n```mermaid\nb\n```",
      '<p>@claude{} a</p><section data-type="mermaid"><pre lang="mermaid">b</pre></section>',
    ],
    ["@claude a <b title=b>c</b>", "<p>@claude{} a <b>c</b></p>"],
    ["@claude a\n```js b\nc\n```", "<p>@claude{} a</p><pre>c\n</pre>"],
  ])("has no request if some of it is hidden (%j)", async (text, html) => {
    const result = await read(text, html);
    expect(result.request).toBeUndefined();
    expect(result.isShown).toBe(false);
  });

  test("doesn't go on to a later phrase if the first one can't be used", async () => {
    for (const [text, html] of [
      ["<!-- @claude a -->\nb: @claude /c", "<p>b: @claude{1} /c</p>"],
      [
        "**@claude** a\n\nb: @claude /c",
        "<p><strong>@claude{0}</strong> a</p><p>b: @claude{1} /c</p>",
      ],
    ]) {
      const result = await readTypedText(text!, "@claude", async (markdown) => {
        const marks = markdown.match(/x[0-9a-f]{16}x\d+x/g) ?? [];
        return html!.replace(/\{(\d)\}/g, (_, i) => marks[Number(i)] ?? "");
      });
      expect(result.request).toBeUndefined();
    }
    expect(await request("(@claude) a. b: @claude /c", "")).toBeUndefined();
  });

  test("has no request if a line ends in a way that Claude Code doesn't know", async () => {
    const html =
      "<p>@claude{} a</p><blockquote><p>b</p></blockquote><p>see @/c</p>";
    for (const [end, isUsed] of [
      ["\r", false],
      ["\r\n", true],
    ] as const) {
      const text = `@claude a\n\n> b${end}${end}see @/c`;
      expect(!!(await request(text, html))).toBe(isUsed);
    }
    expect(await request("@claude a\rb", "")).toBeUndefined();
  });

  test("has what a quote hides outside itself", async () => {
    const text = "> a\n> <!--\n\n@claude don't do this";
    const render = async (markdown: string) =>
      markdown.includes("<!--")
        ? "<blockquote><p>a</p></blockquote>"
        : "<p>@claude don't do this</p>";
    const result = await readTypedText(text, "@claude", render);
    expect(result.request).toBeUndefined();
    expect(result.unquoted?.html).toBe("<p>@claude don't do this</p>");

    const closed = await readTypedText(
      "> a <!-- b -->\n\n@claude c",
      "@claude",
      async (markdown) =>
        `${markdown.includes("> a") ? "<blockquote><p>a</p></blockquote>" : ""}<p>@claude c</p>`,
    );
    expect(closed.isShown).toBe(false);
    expect(closed.unquoted).toBeUndefined();
  });

  test("lists a mention that another one or a quotation mark hides", async () => {
    const link = "[b](https://e.test/#é@x。@/c)";
    const result = await read(
      `@claude /d ${link} \`"@/e"\``,
      '<p>@claude{} /d <a href="https://e.test/#é@x。@/c">b</a> <code>"@/e"</code></p>',
    );
    expect(result.request).toBeDefined();
    expect(result.quotedMentions).toEqual(["x。@/c)", '/e"`']);
  });

  test("checks a mention that starts in a link up to the next space", async () => {
    const result = await read(
      "@claude /d [b](https://e.test/。@a)/../../c",
      '<p>@claude{} /d <a href="https://e.test/。@a">b</a>/../../c</p>',
    );
    expect(result.request).toBeDefined();
    expect(result.quotedMentions).toEqual(["a)/../../c"]);
  });

  test("skips a phrase that a quoted line hides", async () => {
    const html = "<blockquote><p>a </p></blockquote><p>@claude{1} /c</p>";
    const result = await readTypedText(
      "> a <!-- @claude /b -->\n\n@claude /c",
      "@claude",
      async (markdown) => {
        const marks = markdown.match(/x[0-9a-f]{16}x\d+x/g) ?? [];
        return html.replace("{1}", marks[1] ?? "");
      },
    );
    expect(result.request).toBe("/c");
  });

  test("doesn't skip a first phrase that a quote could have set apart", async () => {
    const text =
      "> a </blockquote><details>\n\n@claude wait\n\n> </details>\n\nb: @claude /c";
    const html =
      "<blockquote><p>a</p></blockquote><details><p>@claude{} wait</p><blockquote></blockquote></details><p>b: @claude{} /c</p>";
    expect(await request(text, html)).toBeUndefined();
    expect(
      await request(
        "`@claude a`\n\n@claude /c",
        "<p><code>@claude{} a</code></p><p>@claude{} /c</p>",
      ),
    ).toBe("/c");
  });

  test("lists tag-like text that the page leaves out", async () => {
    const { droppedTags } = await read(
      "@claude use Promise<void>, <Foo /> and `Set<a>` <b>x</b> <i title='c'>\n> <Bar>\n<!-- <Baz> -->",
      "<p>@claude{} use Promise,  and <code>Set&lt;a&gt;</code> <b>x</b> <i></i></p><blockquote></blockquote>",
    );
    expect(droppedTags).toEqual(["Promise<void>", "<Foo />"]);
  });

  test("knows tags that fold text", async () => {
    const text =
      "@claude /fix\n\n<details><summary>a</summary>\n\nb @/c\n\n</details>";
    const result = await read(
      text,
      "<p>@claude{} /fix</p><details><summary>a</summary><p>b @/c</p></details>",
    );
    expect(result.request).toBe(text.slice("@claude ".length));
    expect(result.quotedMentions).toEqual(["/c"]);
  });

  test.each([
    [
      "a footnote of a quote",
      "a\n\n> b[^1]\n>\n> [^1]: c @claude /fix d",
      '<p>a</p><blockquote><p>b<sup><a href="#fn-1">1</a></sup></p></blockquote><section class="footnotes"><ol><li><p>c @claude{} /fix d</p></li></ol></section>',
    ],
    [
      "a quote that its own HTML ends",
      "> a </blockquote>\n>\n> @claude /fix b\n\nc",
      "<blockquote><p>a </p></blockquote><p>@claude{} /fix b</p><p>c</p>",
    ],
    [
      "tiny text",
      "a <sub><sub>b @claude /fix c",
      "<p>a <sub><sub>b @claude{} /fix c</sub></sub></p>",
    ],
    [
      "struck out text",
      "~~a @claude /fix b~~",
      "<p><del>a @claude{} /fix b</del></p>",
    ],
    [
      "code in a list",
      "a\n\n-      @claude /fix b",
      "<p>a</p><ul><li><pre><code> @claude{} /fix b</code></pre></li></ul>",
    ],
    [
      "text that runs backwards",
      "*a* \u202e @claude /fix b",
      "<p><em>a</em> \u202e @claude{} /fix b</p>",
    ],
  ])("doesn't take a request from %s", async (_, text, html) => {
    expect(await request(text, html)).toBeUndefined();
  });

  test("isn't misled by shown text that is like a hidden part", async () => {
    const table = "| a |\n|---|\n| b | c @d/e |";
    const html = (last: string) =>
      `<p>@claude{} /fix</p><table><tr><th>a</th></tr><tr><td>b</td></tr></table><p>${last}</p>`;
    for (const typed of ["c @ d/e", "c &#64;d/e"]) {
      const last = typed.replace("&#64;", "@");
      expect(
        await request(`@claude /fix\n\n${table}\n\n${typed}`, html(last)),
      ).toBeUndefined();
    }
  });

  test("is quick with long runs of the same character", async () => {
    const spaces = " ".repeat(60_000);
    const marks = "_".repeat(60_000);
    const start = performance.now();
    await request(
      `@claude a\n\`\`\`${spaces}é\nb\n\`\`\``,
      "<p>@claude{} a</p><pre>b\n</pre>",
    );
    await request(
      `@claude ${marks}\n\n[b](https://e.test/a)`,
      '<p>@claude{} </p><p><a href="https://e.test/a">b</a></p>',
    );
    expect(performance.now() - start).toBeLessThan(1000);
  });

  test("runs a command that only hidden text follows", async () => {
    expect(
      await request(
        "@claude /fix #1 now\n\n<!-- Checklist -->",
        "<p>@claude{} /fix #1 now{end}</p>",
      ),
    ).toBe("/fix #1 now");
  });

  test("takes names in the case that GitHub shows them in", async () => {
    const link = (name: string) =>
      `<a class="user-mention" href="https://github.com/${name}">@${name}</a>`;
    const text = "@Claude /fix `a` with @Bob";
    expect(
      await readTypedText(text, "@claude", async (markdown) => {
        const mark = markdown.match(/x[0-9a-f]{16}x\d+x/)?.[0];
        const phrase = mark ? `@Claude${mark}` : link("claude");
        return `<p>${phrase} /fix <code>a</code> with ${link("bob")}</p>`;
      }),
    ).toMatchObject({ isShown: true, request: "/fix `a` with @Bob" });
  });

  test("doesn't run a command without a part that isn't shown", async () => {
    for (const hidden of ["<prod>", "&nbsp;", "[a]: b", "<!-- a --> <b>"]) {
      expect(
        await request(
          `@claude /deploy to ${hidden}`,
          "<p>@claude{} /deploy to {end}</p>",
        ),
      ).toBeUndefined();
    }
  });

  test("keeps a code block closed before a template's comment", async () => {
    const typed = "/fix\n```\na\n```";
    expect(
      await request(
        `@claude ${typed}\n\n<!-- b -->`,
        "<p>@claude{} /fix</p><pre>a {end}\n</pre>",
      ),
    ).toBe(typed);
  });

  test("tells a list in code from what follows the code", async () => {
    const text = "@claude /fix\n```yaml\n- a\n- b\n```\n- c";
    const html =
      "<p>@claude{} /fix</p><pre>- a\n- b\n</pre><ul><li>c</li></ul>";
    expect(await request(text, html)).toBe(text.slice("@claude ".length));
  });

  test("lists mentions in a link's URL, which the page doesn't show", async () => {
    for (const typed of [
      "[b](https://e.test/。@/c)",
      "<https://e.test/。@/c>",
      "![image](https://e.test/。@/c)",
    ]) {
      const url = "https://e.test/%E3%80%82@/c";
      const shown = typed.startsWith("!")
        ? '<img src="https://e.test/。@/c">'
        : `<a href="${url}">${typed.startsWith("<") ? "https://e.test/。@/c" : "b"}</a>`;
      const result = await read(
        `@claude /fix\n\n> ${typed}`,
        `<p>@claude{} /fix</p><blockquote><p>${shown}</p></blockquote>`,
      );
      expect(result.request).toBeDefined();
      expect(result.quotedMentions.join(" ")).toContain("/c");
    }
  });

  test("doesn't take what GitHub adds to the page for what was typed", async () => {
    const hidden = "//: # (do @/a)";
    const url = "https://github.com/o/r/issues/5";
    const title = `<li><a class="issue-link" href="${url}"><span>${hidden}</span> #5</a></li>`;
    expect(
      await request(
        `@claude /fix\n\n[${hidden}\n\n- #5`,
        `<p>@claude{} /fix</p><ul>${title}</ul>`,
      ),
    ).toBeUndefined();
    expect(
      await request(
        "@claude /fix `a`\n- #5",
        `<p>@claude{} /fix <code>a</code></p><ul>${title}</ul>`,
      ),
    ).toBe("/fix `a`\n- #5");

    const table = "| a |\n|---|\n| b | do @/a |";
    const lines = "https://github.com/o/r/blob/0123456/a#L1";
    expect(
      await request(
        `@claude /fix ${lines}\n\n${table}`,
        `<p>@claude{} /fix <a href="${lines}">a</a></p><table><tr><th>a</th></tr><tr><td>b</td></tr></table><div class="Box"><p>do @/a</p></div>`,
      ),
    ).toBeUndefined();
  });

  test("keeps the marks that close a command's last word", async () => {
    for (const [typed, shown] of [
      ["`a.ts`", "<code>a.ts</code>"],
      ["**now**", "<strong>now</strong>"],
    ]) {
      const html = `<p>@claude{} /fix ${shown} {end}</p>`;
      expect(
        await request(`@claude /fix ${typed}\n\n<!-- Checklist -->`, html),
      ).toBe(`/fix ${typed}`);
    }
  });

  test("doesn't take text for shown that can't be seen", async () => {
    const joiners = "\u200c\u200d".repeat(20);
    for (const [text, html] of [
      [`@claude a *b* あ${joiners}い`, `a <em>b</em> あ${joiners}い`],
      [
        "@claude ![do-this-too](https://e.test/a)",
        '<img src="https://e.test/a">',
      ],
      [
        '@claude <img width="1" height="1" alt="image" src="https://e.test/a">',
        '<img width="1" height="1" src="https://e.test/a">',
      ],
    ]) {
      const result = await read(text!, `<p>@claude{} ${html}</p>`);
      expect(result.isShown).toBe(false);
      expect(result.request).toBeUndefined();
    }
  });

  test("tells a phrase by itself from one with a request", async () => {
    expect((await read("*Hi* @claude", "")).hasRequest).toBe(false);
    expect((await read("@claude", "")).hasRequest).toBe(false);
    expect((await read("@claude <!-- a -->", "")).hasRequest).toBe(true);
  });

  test.each([
    [
      "@claude /deploy a <!-- x --> but not b",
      "<p>@claude{} /deploy a  but not b</p>",
    ],
    [
      "@claude /deploy --dry-run<!-- x -->",
      "<p>@claude{} /deploy --dry-run</p>",
    ],
    ["@claude /deploy a&nbsp;", "<p>@claude{} /deploy a&nbsp;</p>"],
    [
      "@claude /do ![two words](https://e.test/a)",
      '<p>@claude{} /do <img src="https://e.test/a" alt="two words"></p>',
    ],
    [
      "@claude /solve $x$",
      "<p>@claude{} /solve <math-renderer>$x$</math-renderer></p>",
    ],
  ])("doesn't cut a command short (%j)", async (text, html) => {
    expect(await request(text, html)).toBeUndefined();
  });

  test("lists what a quote or code could have attached", async () => {
    const long = `${"a".repeat(400)}/../../b`;
    const text = `@claude /fix @mine \`@a/b\` \`@c x@d @e.\`\n\n> @LICENSE, @${long}\n> by @Bob`;
    const html = `<p>@claude{} /fix @mine <code>@a/b</code> <code>@c x@d @e.</code></p><blockquote><p>@LICENSE, @${long} by <a class="user-mention" href="https://github.com/bob">@bob</a></p></blockquote>`;
    const result = await read(text, html);
    expect(result.request).toBe(text.slice("@claude ".length));
    expect(result.quotedMentions).toEqual(["e.`", "LICENSE,", long, "Bob"]);
  });

  test.each([
    [
      "@claude /fix https://github.com/o/r/issues/5 now",
      '<a class="issue-link" href="https://github.com/o/r/issues/5">#5</a>',
    ],
    [
      "@claude /fix o/r#5 now",
      '<a class="issue-link" href="https://github.com/o/r/pull/5">#5</a>',
    ],
    [
      "@claude /fix 0123456789abcdef now",
      '<a href="https://github.com/o/r/commit/0123456789abcdef0123456789abcdef01234567"><tt>0123456</tt></a>',
    ],
    [
      "@claude /fix [it](https://e.test/a) now",
      '<a href="https://e.test/a">it</a>',
    ],
    [
      "@claude /fix https://e.test/a now",
      '<a href="https://e.test/a">https://e.test/a</a>',
    ],
    [
      "@claude /fix [it](https://e.test/a_(b)/é) now",
      '<a href="https://e.test/a_(b)/%C3%A9">it</a>',
    ],
    [
      "@claude /fix <https://e.test/a> now",
      '<a href="https://e.test/a">https://e.test/a</a>',
    ],
    [
      "@claude /fix ![image](https://e.test/a) now",
      '<img src="https://camo.test/x" data-canonical-src="https://e.test/a" alt="image">',
    ],
    [
      "@claude /fix ![Screenshot 2026-12-01 at 10 11 12\u202fAM](https://github.com/user-attachments/assets/11111111-2222-3333-4444-555555555555) now",
      '<img src="https://private-user-images.githubusercontent.com/x">',
    ],
    [
      "@claude /fix #5 now",
      '<a class="issue-link" href="https://github.com/o/r/issues/5">Title #5</a>',
    ],
    [
      "@claude /fix o/r@0123456789abcdef now",
      '<a href="https://github.com/o/r/commit/0123456789abcdef0123456789abcdef01234567">o/r@<tt>0123456</tt></a>',
    ],
    [
      '@claude /fix <img width="1" height="2" alt="Image" src="https://github.com/user-attachments/assets/11111111-2222-3333-4444-555555555555" /> now',
      '<img width="100" src="https://private-user-images.githubusercontent.com/x" alt="Image">',
    ],
    ["@claude /fix `a` :rocket: now", "<code>a</code> 🚀"],
  ])(
    "knows how GitHub shows links, images and emoji names (%j)",
    async (text, link) => {
      expect(await request(text, `<p>@claude{} /fix ${link} now</p>`)).toBe(
        text.slice("@claude ".length),
      );
    },
  );

  test("doesn't take one link for another", async () => {
    expect(
      await request(
        "@claude /fix `a` https://github.com/o/r/issues/6 now",
        '<p>@claude{} /fix <code>a</code> <a href="https://github.com/o/r/issues/5">#5</a> now</p>',
      ),
    ).toBeUndefined();
  });

  test("knows tables, rules, code blocks and emoji", async () => {
    const text =
      "@claude /fix\n\n| a | b |\n|---|:-:|\n| c | d |\n\n---\n```sh\ne\n```\n- [x] f 👨‍👩‍👧 ⚠️ 1️⃣ می‌خواهم";
    const html =
      '<p>@claude{} /fix</p><table><tr><th>a</th><th>b</th></tr><tr><td>c</td><td>d</td></tr></table><hr><div class="highlight highlight-source-shell"><pre>e\n</pre></div><ul><li><input type="checkbox" checked> f 👨‍👩‍👧 ⚠️ 1️⃣ می‌خواهم</li></ul>';
    expect(await request(text, html)).toBe(text.slice("@claude ".length));
  });

  test("compares code character by character", async () => {
    const code = "/**\n *\n * a\n */\n- my_var: [b]\n# *.ts";
    expect(
      await request(
        `@claude /fix\n\`\`\`\n${code}\n\`\`\``,
        `<p>@claude{} /fix</p><pre><code>${code}\n</code></pre>`,
      ),
    ).toBe(`/fix\n\`\`\`\n${code}\n\`\`\``);
  });

  test("doesn't need GitHub for text without markup", async () => {
    const render = async () => {
      throw new Error("not needed");
    };
    const text = "@claude /review 12, please!\r\n- a_b";
    const result = await readTypedText(text, "@claude", render);
    expect(result.request).toBe("/review 12, please!\n- a_b");
    expect(result.isShown).toBe(true);
  });

  test("has no request if the marks change the page, or it can't be rendered", async () => {
    let count = 0;
    const changed = await readTypedText(
      "@claude /fix `a`",
      "@claude",
      async (text) => (count++ ? `<p>${text} more</p>` : `<p>${text}</p>`),
    );
    expect(changed.request).toBeUndefined();
    const failed = await readTypedText(
      "@claude /fix `a`",
      "@claude",
      async () => undefined,
    );
    expect(failed.request).toBeUndefined();
    expect(failed.hasRequest).toBe(true);
  });

  test.each([
    "`",
    "- ",
    "[",
    "](",
    "<!--",
    "@claude ",
    "*",
    "> ",
    "| ",
    "&#64;",
    "\u200b",
    "1. ",
    "```a\n",
    "/",
  ])("stays fast on a long run of %j", async (piece) => {
    const text = `@claude ${piece.repeat(65_000 / piece.length)}x`;
    const start = performance.now();
    await readTypedText(
      text,
      "@claude",
      async (markdown) => `<p>${Bun.escapeHTML(markdown)}</p>`,
    );
    await readTypedText(text, "@claude", async () => "<p>x</p>");
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});
