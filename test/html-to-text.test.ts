import { describe, expect, it } from "bun:test";
import { githubHtmlToText } from "../src/github/utils/html-to-text";
import { stripInvisibleCharacters } from "../src/github/utils/sanitizer";

// Hand-written HTML modelled on what GitHub renders for issues and comments.
describe("githubHtmlToText", () => {
  it("keeps text, links and inline code, and drops emphasis marks", () => {
    expect(
      githubHtmlToText(
        '<p>See <a href="https://example.com">the docs</a> and <code>Array&lt;string&gt;</code>, <strong>now</strong>.</p>',
      ),
    ).toBe("See [the docs](https://example.com) and `Array<string>`, **now**.");
  });

  it("quotes inline code that contains backticks", () => {
    expect(githubHtmlToText("<p><code>`</code> is the delimiter.</p>")).toBe(
      "`` ` `` is the delimiter.",
    );
    expect(githubHtmlToText("<p><code>``</code> opens.</p>")).toBe(
      "``` `` ``` opens.",
    );
    expect(githubHtmlToText("<p><code>a`b</code> here.</p>")).toBe(
      "``a`b`` here.",
    );
    expect(githubHtmlToText("<p><code>`a</code>, <code>b`</code>.</p>")).toBe(
      "`` `a ``, `` b` ``.",
    );
  });

  it("does not let a lone backtick open a code block", () => {
    expect(githubHtmlToText("<p>one</p><p><code>`</code></p><p>two</p>")).toBe(
      "one\n\n`` ` ``\n\ntwo",
    );
  });

  it("keeps a code span on one line, so it can't open a code block", () => {
    expect(
      githubHtmlToText(
        "<p><code>a<br>b``</code></p><p>trailing   </p><p></p><p></p><p>end</p>",
      ),
    ).toBe("``` a b`` ```\n\ntrailing\n\nend");
  });

  it("keeps the spaces at the edges of a code span", () => {
    expect(githubHtmlToText("<p>x <code> y </code> z</p>")).toBe("x `  y  ` z");
  });

  it("keeps a code span that shows only a space", () => {
    expect(githubHtmlToText("<p>split on <code> </code> here</p>")).toBe(
      "split on ` ` here",
    );
  });

  it("writes code inside code as one span", () => {
    const nested = `<p>${"<code>".repeat(50)}x${"</code>".repeat(50)}</p>`;
    expect(githubHtmlToText(nested)).toBe("`x`");
  });

  it("counts backticks as they read once invisible characters are gone", () => {
    // The prompt has those characters taken out after this, which would
    // otherwise join the runs they keep apart and leave a bare fence behind.
    const text = githubHtmlToText("<p><code>​`​</code></p>");
    expect(stripInvisibleCharacters(text)).toBe("`` ` ``");
  });

  it("turns a highlighted code block back into a fence", () => {
    const html =
      '<div class="highlight highlight-source-ts notranslate position-relative overflow-auto" dir="auto"><pre><span class="pl-k">const</span> <span class="pl-s1">o</span> <span class="pl-c1">=</span> <span class="pl-kos">{</span> <span class="pl-kos">[</span><span class="pl-s1">key</span><span class="pl-kos">]</span>: <span class="pl-s1">value</span> <span class="pl-kos">}</span><span class="pl-kos">;</span></pre></div>';
    expect(githubHtmlToText(html)).toBe(
      "```ts\nconst o = { [key]: value };\n```",
    );
  });

  it("keeps code blocks as written, even with a fence inside", () => {
    expect(
      githubHtmlToText(
        "<pre><code>```\na\n\n\nb  \n```\nc\n\n\nd\n</code></pre>",
      ),
    ).toBe("````\n```\na\n\n\nb  \n```\nc\n\n\nd\n````");
  });

  it("leaves out elements that aren't shown as page text", () => {
    expect(
      githubHtmlToText(
        '<p>a<span hidden>b</span><span class="sr-only">c</span><noscript>d</noscript><ruby>e<rp>(</rp><rt>f</rt><rp>)</rp></ruby></p>',
      ),
    ).toBe("aef");
  });

  it("keeps blank lines inside a code block", () => {
    expect(githubHtmlToText("<pre><code>a\n\n\nb\n</code></pre>")).toBe(
      "```\na\n\n\nb\n```",
    );
  });

  it("keeps strikethrough and reads newlines in the HTML as spaces", () => {
    expect(githubHtmlToText("<p>do <del>not</del>\nmerge</p>")).toBe(
      "do ~~not~~ merge",
    );
    expect(githubHtmlToText("<p>a&#13;b&#13;&#10;c</p>")).toBe("a b c");
  });

  it("leaves out the token in a signed image URL", () => {
    expect(
      githubHtmlToText(
        '<p><img src="https://private-user-images.githubusercontent.com/1/2-a.png?jwt=secret"></p>',
      ),
    ).toBe("![](https://private-user-images.githubusercontent.com/1/2-a.png)");
  });

  it("drops heading anchors and keeps the heading", () => {
    expect(
      githubHtmlToText(
        '<div class="markdown-heading" dir="auto"><h2 tabindex="-1" class="heading-element" dir="auto">Steps</h2><a id="user-content-steps" class="anchor" aria-label="Permalink: Steps" href="#steps"><svg class="octicon octicon-link"><path d="M0"></path></svg></a></div>',
      ),
    ).toBe("## Steps");
  });

  it("keeps mentions and issue numbers as their text", () => {
    expect(
      githubHtmlToText(
        '<p><a class="user-mention notranslate" href="https://github.com/octocat">@octocat</a> and <a class="team-mention notranslate" href="https://github.com/orgs/o/teams/t">@o/t</a> see <a class="issue-link js-issue-link" href="https://github.com/o/r/issues/1">#1</a></p>',
      ),
    ).toBe("@octocat and @o/t see #1");
  });

  it("keeps the target of other links whose text starts with @ or #", () => {
    expect(
      githubHtmlToText(
        '<p><a class="issue-link js-issue-link" href="https://github.com/o/r/issues/2#issuecomment-99">#2 (comment)</a> <a href="https://www.npmjs.com/package/@types/node">@types/node</a> <a href="https://example.com/b">#readme</a></p>',
      ),
    ).toBe(
      "[#2 (comment)](https://github.com/o/r/issues/2#issuecomment-99) [@types/node](https://www.npmjs.com/package/@types/node) [#readme](https://example.com/b)",
    );
  });

  it("writes a link or image URL in one piece on one line", () => {
    expect(
      githubHtmlToText(
        '<p><a href="https://example.com/a&lt;b&gt;&#10;c d(e)">x</a> <img src="https://example.com/i&#13;j.png"></p>',
      ),
    ).toBe(
      "[x](https://example.com/a%3Cb%3E%0Ac%20d%28e%29) ![](https://example.com/i%0Dj.png)",
    );
  });

  it("leaves out the token in a signed URL that a link points to", () => {
    expect(
      githubHtmlToText(
        '<p><a href="https://private-user-images.githubusercontent.com/1/2-a.png?jwt=secret">file</a></p>',
      ),
    ).toBe(
      "[file](https://private-user-images.githubusercontent.com/1/2-a.png)",
    );
  });

  it("marks checked and unchecked task list items", () => {
    expect(
      githubHtmlToText(
        '<ul><li><input type="checkbox" checked> done</li><li><input type="checkbox"> todo</li></ul>',
      ),
    ).toBe("- [x]  done\n- [ ]  todo");
  });

  it("writes lists, task lists, quotes and tables", () => {
    const html =
      '<ul class="contains-task-list"><li class="task-list-item"><input type="checkbox" class="task-list-item-checkbox" checked="" disabled=""> done</li><li>next</li></ul><blockquote><p>quoted</p></blockquote><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>';
    expect(githubHtmlToText(html)).toBe(
      "- [x]  done\n- next\n\n> quoted\n\n| a | b |\n| 1 | 2 |",
    );
  });

  it("keeps the trailing whitespace of a code block inside a quote", () => {
    // A reviewer quoting a diff that only changes trailing spaces: without
    // the spaces the removed and added lines read as the same line.
    expect(
      githubHtmlToText(
        '<blockquote><pre lang="diff"><code>-line  \n+line\n </code></pre></blockquote><p>after   </p>',
      ),
    ).toBe("> ```diff\n> -line  \n> +line\n>  \n> ```\n\nafter");
    expect(
      githubHtmlToText(
        "<blockquote><blockquote><pre><code>a  \nb\n</code></pre></blockquote></blockquote><p>t   </p>",
      ),
    ).toBe("> > ```\n> > a  \n> > b\n> > ```\n\nt");
  });

  it("still trims quoted prose and the blank lines around a quote", () => {
    expect(
      githubHtmlToText(
        "<blockquote><p>hello   </p><p>b</p></blockquote><p></p><p></p><p>z</p>",
      ),
    ).toBe("> hello\n>\n> b\n\nz");
    // Prose after a code block in the same quote is still trimmed.
    expect(
      githubHtmlToText(
        "<blockquote><pre><code>a\n\nb\n</code></pre><p>after   </p></blockquote>",
      ),
    ).toBe("> ```\n> a\n> \n> b\n> ```\n>\n> after");
  });

  it("keeps a carriage return in a code block, quoted or not", () => {
    // A diff that only changes the line endings reads as no change without it.
    expect(
      githubHtmlToText('<pre lang="diff"><code>-line\r\n+line\n</code></pre>'),
    ).toBe("```diff\n-line\r\n+line\n```");
    expect(
      githubHtmlToText(
        "<blockquote><pre><code>a\r\n</code></pre></blockquote><p>t   </p>",
      ),
    ).toBe("> ```\n> a\r\n> ```\n\nt");
  });

  it("a quoted line that only looks like a fence protects nothing", () => {
    expect(
      githubHtmlToText(
        "<blockquote><p>```</p></blockquote><p>t   </p><p></p><p></p><p>u   </p>",
      ),
    ).toBe("> ```\n\nt\n\nu");
  });

  it("maps an uploaded image to the downloaded file", () => {
    const guid = "0123abcd-0000-4000-8000-0123456789ab";
    const html = `<p><a href="https://github.com/user-attachments/assets/${guid}"><img src="https://private-user-images.githubusercontent.com/1/2-${guid}.png?jwt=x" alt="screenshot" style="max-width: 100%;"></a></p>`;
    const map = new Map([
      [`https://github.com/user-attachments/assets/${guid}`, "/tmp/img.png"],
    ]);
    expect(githubHtmlToText(html, map)).toContain("![](/tmp/img.png)");
  });

  it("writes a placeholder for a diagram section", () => {
    const html =
      '<section class="js-render-needs-enrichment render-needs-enrichment" data-type="mermaid"><div class="js-render-enrichment-target" data-json="{}"><div class="render-plaintext-hidden">graph TD; a--&gt;b</div></div></section><p>after</p>';
    expect(githubHtmlToText(html)).toBe("[diagram]\n\nafter");
  });

  it("writes placeholders for inline math and a highlighted Mermaid block", () => {
    expect(
      githubHtmlToText(
        '<p>x <math-renderer class="js-inline-math">$x^2$</math-renderer> y</p><div class="highlight highlight-source-mermaid"><pre>graph TD; a--&gt;b</pre></div>',
      ),
    ).toBe("x [math] y\n\n[diagram]");
  });

  it("fences code that contains backticks", () => {
    expect(githubHtmlToText("<pre><code>```\nx\n```</code></pre>")).toBe(
      "````\n```\nx\n```\n````",
    );
  });

  it("doesn't grow much with deep nesting", () => {
    const html =
      "<blockquote>".repeat(100) +
      "<p>" +
      "y<br>".repeat(1000) +
      "</p>" +
      "</blockquote>".repeat(100);
    expect(githubHtmlToText(html).length).toBeLessThan(html.length * 2);
  });

  it("leaves out a link with nothing shown in it", () => {
    for (const inside of [
      "",
      "\u200B",
      "\u2800",
      "\uFFF9",
      "&#127;",
      "\uFE0F",
      "<code></code>",
      "<del></del>",
    ]) {
      expect(
        githubHtmlToText(
          `<p>a <a href="https://example.com/x">${inside}</a> b</p>`,
        ),
      ).not.toContain("example.com");
    }
    expect(
      githubHtmlToText(
        '<p><a href="https://example.com/x"><img src="/i.png"></a></p>',
      ),
    ).toContain("example.com");
  });

  it("reads a language only from a code block", () => {
    expect(githubHtmlToText('<p lang="stl">shown</p>')).toBe("shown");
    expect(githubHtmlToText('<pre lang="a b"><code>x</code></pre>')).toBe(
      "```\nx\n```",
    );
  });

  it("decodes entities once", () => {
    expect(githubHtmlToText("<p>&amp;#105;</p>")).toBe("&#105;");
  });

  it("writes a code block inside another as part of it", () => {
    const html = "<pre>".repeat(50) + "x" + "</pre>".repeat(50);
    expect(githubHtmlToText(html)).toBe("```\nx\n```");
  });

  it("caps the indent of deeply nested lists", () => {
    const html = "<ul><li>".repeat(20) + "x" + "</li></ul>".repeat(20);
    expect(githubHtmlToText(html)).toContain("\n        - x");
    expect(githubHtmlToText(html)).not.toContain("\n          - x");
  });

  it("marks struck text and keeps a list's first number", () => {
    expect(githubHtmlToText("<p><strike>old</strike></p>")).toBe("~~old~~");
    expect(githubHtmlToText('<ol start="0"><li>a</li></ol>')).toBe("0. a");
  });

  it("matches an image to a download only by its signed URL", () => {
    const guid = "0123abcd-0000-4000-8000-0123456789ab";
    const map = new Map([
      [`https://github.com/user-attachments/assets/${guid}`, "/tmp/img.png"],
    ]);
    expect(
      githubHtmlToText(`<p><img src="/o/r/raw/main/${guid}.png"></p>`, map),
    ).toBe(`![](/o/r/raw/main/${guid}.png)`);
  });

  it("keeps the text of an element whose end tag is missing", () => {
    expect(githubHtmlToText("<p>one <a href='/u'>two")).toBe("one two");
  });

  it("writes a suggested change as a diff", () => {
    const cell = (kind: string, code: string) =>
      `<tr class="border-0"><td class="blob-num blob-num-${kind} text-right" data-line-number="7"></td><td class="border-0 blob-code-inner blob-code-${kind} js-blob-code-${kind}">${code}</td></tr>`;
    const html = `<p>Use this:</p>
  <div class="my-2 border rounded-2 js-suggested-changes-blob diff-view js-check-hidden-unicode" id="">
    <div class="f6 p-2"><div class="flex-auto">
        Suggested change
      </div></div>
    <div itemprop="text" class="blob-wrapper data file"><table class="d-table"><tbody>
      ${cell("deletion", '\t<span class="pl-k">if</span> (a) {}')}
      ${cell("addition", '\t<span class="pl-k">if</span> (a &amp;&amp; b) {}')}
      ${cell("addition", "")}
    </tbody></table></div>
    <div class="js-apply-changes"></div>
  </div><p>after</p>`;
    expect(githubHtmlToText(html)).toBe(
      "Use this:\n\nSuggested change\n\n```diff\n-\tif (a) {}\n+\tif (a && b) {}\n+\n```\n\nafter",
    );
  });

  it("leaves out the folded part of a comment sent by email", () => {
    expect(
      githubHtmlToText(
        '<div class="email-fragment">shown</div><span class="email-hidden-toggle"><a href="#">…</a></span><div class="email-hidden-reply"><div class="email-quoted-reply">folded</div></div>',
      ),
    ).not.toContain("folded");
  });

  it("marks superscripts and subscripts", () => {
    expect(
      githubHtmlToText("<p>10<sup>6</sup> rows of H<sub>2</sub>O</p>"),
    ).toBe("10^(6) rows of H_(2)O");
  });

  it("starts a list item's first paragraph on the marker's line", () => {
    expect(
      githubHtmlToText(
        "<ol>\n<li>\n<p>one</p>\n<p>more</p>\n</li>\n<li>\n<p>two</p>\n<ul>\n<li>\n<p>sub</p>\n</li>\n</ul>\n</li>\n</ol>",
      ),
    ).toMatch(/^1\.  one\n\s*more\n\s*2\.  two\n\s*-  sub$/);
  });

  it("keeps the line breaks of text sent by email", () => {
    expect(
      githubHtmlToText('<div class="email-fragment">one\ntwo\n\nthree</div>'),
    ).toBe("one\ntwo\n\nthree");
  });

  it("leaves out an image too small to see and the link around it", () => {
    expect(
      githubHtmlToText(
        '<p>a<a href="https://example.com/x"><img src="https://example.com/y" width="0" height="20"></a>b</p>',
      ),
    ).toBe("ab");
  });

  it("writes an upload that wasn't downloaded by its permanent URL", () => {
    const guid = "0123abcd-0000-4000-8000-0123456789ab";
    const html = `<p><img src="https://private-user-images.githubusercontent.com/1/2-${guid}.png?jwt=x"></p>`;
    const url = `https://github.com/user-attachments/assets/${guid}`;
    expect(githubHtmlToText(html)).toBe(`![](${url})`);
    // The downloader's key keeps the title that Markdown allows after the URL.
    const map = new Map([[`${url} "a title"`, "/tmp/img.png"]]);
    expect(githubHtmlToText(html, map)).toBe("![](/tmp/img.png)");
  });

  it("keeps the marks of bold and italic text", () => {
    expect(
      githubHtmlToText("<p><strong>init</strong>.py 2<em>3</em>4</p>"),
    ).toBe("**init**.py 2*3*4");
  });

  it("leaves out an issue's title that GitHub adds to a link", () => {
    expect(
      githubHtmlToText(
        '<ul><li><a class="issue-link js-issue-link" href="https://github.com/o/r/issues/5">Current title <span class="issue-shorthand">#5</span></a></li><li><a class="issue-link js-issue-link" href="https://github.com/o/r/issues/6">o/r#6</a></li></ul>',
      ),
    ).toBe(
      "- https://github.com/o/r/issues/5\n- [o/r#6](https://github.com/o/r/issues/6)",
    );
  });

  it("matches a download only by the upload it was fetched from", () => {
    const a = "0123abcd-0000-4000-8000-0123456789ab";
    const b = "0123abcd-0000-4000-8000-0123456789cd";
    const base = "https://github.com/user-attachments/assets";
    const map = new Map([[`${base}/${a}/user-attachments/assets/${b}`, "/a"]]);
    expect(
      githubHtmlToText(
        `<img src="https://private-user-images.githubusercontent.com/1/2-${b}.png?jwt=x">`,
        map,
      ),
    ).toBe(`![](${base}/${b})`);
  });

  it("leaves out a token in an upload URL on the GitHub server", () => {
    expect(
      githubHtmlToText(
        '<img src="https://media.github.com/user/1/a.png?token=secret"><a href="https://example.com/?token=x">y</a>',
      ),
    ).toBe(
      "![](https://media.github.com/user/1/a.png?)[y](https://example.com/?token=x)",
    );
  });

  it("decodes entities in a long text", () => {
    const html = `<pre><code>${"a &lt; b &amp;&amp; c\n".repeat(5000)}</code></pre>`;
    const text = githubHtmlToText(html);
    expect(text).not.toContain("&lt;");
    expect(text).not.toContain("&amp;");
  });
});
