import { describe, expect, it } from "bun:test";
import {
  stripInvisibleCharacters,
  stripMarkdownImageAltText,
  stripMarkdownLinkTitles,
  stripHiddenAttributes,
  normalizeHtmlEntities,
  sanitizeContent,
  stripHtmlComments,
  redactGitHubTokens,
  redactSecrets,
} from "../src/github/utils/sanitizer";

describe("stripInvisibleCharacters", () => {
  it("should remove zero-width characters", () => {
    expect(stripInvisibleCharacters("Hello\u200BWorld")).toBe("HelloWorld");
    expect(stripInvisibleCharacters("Text\u200C\u200D")).toBe("Text");
    expect(stripInvisibleCharacters("\uFEFFStart")).toBe("Start");
  });

  it("should remove control characters", () => {
    expect(stripInvisibleCharacters("Hello\u0000World")).toBe("HelloWorld");
    expect(stripInvisibleCharacters("Text\u001F\u007F")).toBe("Text");
  });

  it("should preserve common whitespace", () => {
    expect(stripInvisibleCharacters("Hello\nWorld")).toBe("Hello\nWorld");
    expect(stripInvisibleCharacters("Tab\there")).toBe("Tab\there");
    expect(stripInvisibleCharacters("Carriage\rReturn")).toBe(
      "Carriage\rReturn",
    );
  });

  it("should remove soft hyphens", () => {
    expect(stripInvisibleCharacters("Soft\u00ADHyphen")).toBe("SoftHyphen");
  });

  it("should remove other characters that display as nothing", () => {
    expect(
      stripInvisibleCharacters("a\u2060b\u200Ec\u{E0041}d\uFE0Ee\u{E0100}f"),
    ).toBe("abcdef");
    // Emoji use U+FE0F.
    expect(stripInvisibleCharacters("\u2764\uFE0F")).toBe("\u2764\uFE0F");
  });

  it("should remove Unicode direction overrides", () => {
    expect(stripInvisibleCharacters("Text\u202A\u202BMore")).toBe("TextMore");
    expect(stripInvisibleCharacters("\u2066Isolated\u2069")).toBe("Isolated");
  });
});

describe("stripMarkdownImageAltText", () => {
  it("should remove alt text from markdown images", () => {
    expect(stripMarkdownImageAltText("![example alt text](image.png)")).toBe(
      "![](image.png)",
    );
    expect(
      stripMarkdownImageAltText("Text ![description](pic.jpg) more text"),
    ).toBe("Text ![](pic.jpg) more text");
  });

  it("should handle multiple images", () => {
    expect(stripMarkdownImageAltText("![one](1.png) ![two](2.png)")).toBe(
      "![](1.png) ![](2.png)",
    );
  });

  it("should handle empty alt text", () => {
    expect(stripMarkdownImageAltText("![](image.png)")).toBe("![](image.png)");
  });

  it("should remove alt text from reference-style images", () => {
    expect(stripMarkdownImageAltText("![example alt text][img1]")).toBe(
      "![][img1]",
    );
    expect(
      stripMarkdownImageAltText("Text ![description][ref] more text"),
    ).toBe("Text ![][ref] more text");
  });

  it("should preserve the reference label of a reference-style image", () => {
    // the [ref] label must survive so the image definition still resolves;
    // only the alt text (the injection channel) is removed
    expect(stripMarkdownImageAltText("![alt][my-ref]")).toBe("![][my-ref]");
    expect(stripMarkdownImageAltText("![][keep]")).toBe("![][keep]");
  });
});

describe("stripMarkdownLinkTitles", () => {
  it("should remove titles from markdown links", () => {
    expect(stripMarkdownLinkTitles('[Link](url.com "example title")')).toBe(
      "[Link](url.com)",
    );
    expect(stripMarkdownLinkTitles("[Link](url.com 'example title')")).toBe(
      "[Link](url.com)",
    );
  });

  it("should handle multiple links", () => {
    expect(
      stripMarkdownLinkTitles('[One](1.com "first") [Two](2.com "second")'),
    ).toBe("[One](1.com) [Two](2.com)");
  });

  it("should preserve links without titles", () => {
    expect(stripMarkdownLinkTitles("[Link](url.com)")).toBe("[Link](url.com)");
  });
});

describe("stripHiddenAttributes", () => {
  it("should remove alt attributes", () => {
    expect(
      stripHiddenAttributes('<img alt="example text" src="pic.jpg">'),
    ).toBe('<img src="pic.jpg">');
    expect(stripHiddenAttributes("<img alt='example' src=\"pic.jpg\">")).toBe(
      '<img src="pic.jpg">',
    );
    expect(stripHiddenAttributes('<img alt=example src="pic.jpg">')).toBe(
      '<img src="pic.jpg">',
    );
  });

  it("should remove title attributes", () => {
    expect(
      stripHiddenAttributes('<a title="example text" href="#">Link</a>'),
    ).toBe('<a href="#">Link</a>');
    expect(stripHiddenAttributes("<div title='example'>Content</div>")).toBe(
      "<div>Content</div>",
    );
  });

  it("should remove aria-label attributes", () => {
    expect(
      stripHiddenAttributes('<button aria-label="example">Click</button>'),
    ).toBe("<button>Click</button>");
  });

  it("should remove data-* attributes", () => {
    expect(
      stripHiddenAttributes(
        '<div data-test="example" data-info="more example">Text</div>',
      ),
    ).toBe("<div>Text</div>");
  });

  it("should remove placeholder attributes", () => {
    expect(
      stripHiddenAttributes('<input placeholder="example text" type="text">'),
    ).toBe('<input type="text">');
  });

  it("should handle multiple attributes", () => {
    expect(
      stripHiddenAttributes(
        '<img alt="example" title="test" src="pic.jpg" class="image">',
      ),
    ).toBe('<img src="pic.jpg" class="image">');
  });

  it("should not corrupt content when an attribute value contains the other quote type", () => {
    // Regression for #1366: an apostrophe inside a double-quoted attribute
    // (or a double quote inside a single-quoted attribute) must not cause the
    // closing quote to be mismatched, which previously mangled later text.
    expect(
      stripHiddenAttributes(`<Tooltip title="We'll do it" placement="top">`),
    ).toBe('<Tooltip placement="top">');
    expect(
      stripHiddenAttributes(`<img alt="Bob's avatar" src="pic.jpg">`),
    ).toBe('<img src="pic.jpg">');
    expect(stripHiddenAttributes(`<div title='say "hi"'>Content</div>`)).toBe(
      "<div>Content</div>",
    );
  });
});

describe("normalizeHtmlEntities", () => {
  it("should decode numeric entities", () => {
    expect(normalizeHtmlEntities("&#72;&#101;&#108;&#108;&#111;")).toBe(
      "Hello",
    );
    expect(normalizeHtmlEntities("&#65;&#66;&#67;")).toBe("ABC");
  });

  it("should decode hex entities", () => {
    expect(normalizeHtmlEntities("&#x48;&#x65;&#x6C;&#x6C;&#x6F;")).toBe(
      "Hello",
    );
    expect(normalizeHtmlEntities("&#x41;&#x42;&#x43;")).toBe("ABC");
  });

  it("should remove non-printable entities", () => {
    expect(normalizeHtmlEntities("&#0;&#31;")).toBe("");
    expect(normalizeHtmlEntities("&#x00;&#x1F;")).toBe("");
  });

  it("should preserve normal text", () => {
    expect(normalizeHtmlEntities("Normal text")).toBe("Normal text");
  });
});

describe("sanitizeContent", () => {
  it("should apply all sanitization measures", () => {
    const testContent = `
      <!-- This is a comment -->
      <img alt="example alt text" src="image.jpg">
      ![example image description](screenshot.png)
      [click here](https://example.com "example title")
      <div data-prompt="example data" aria-label="example label">
        Normal text with hidden\u200Bcharacters
      </div>
      &#72;&#105;&#100;&#100;&#101;&#110; message
    `;

    const sanitized = sanitizeContent(testContent);

    expect(sanitized).not.toContain("<!-- This is a comment -->");
    expect(sanitized).not.toContain("example alt text");
    expect(sanitized).not.toContain("example image description");
    expect(sanitized).not.toContain("example title");
    expect(sanitized).not.toContain("example data");
    expect(sanitized).not.toContain("example label");
    expect(sanitized).not.toContain("\u200B");
    expect(sanitized).not.toContain("alt=");
    expect(sanitized).not.toContain("data-prompt=");
    expect(sanitized).not.toContain("aria-label=");

    expect(sanitized).toContain("Normal text with hiddencharacters");
    expect(sanitized).toContain("Hidden message");
    expect(sanitized).toContain('<img src="image.jpg">');
    expect(sanitized).toContain("![](screenshot.png)");
    expect(sanitized).toContain("[click here](https://example.com)");
  });

  it("should handle complex nested patterns", () => {
    const complexContent = `
      Text with ![alt \u200B text](image.png) and more.
      <a href="#" title="example\u00ADtitle">Link</a>
      <div data-x="&#72;&#105;">Content</div>
    `;

    const sanitized = sanitizeContent(complexContent);

    expect(sanitized).not.toContain("\u200B");
    expect(sanitized).not.toContain("\u00AD");
    expect(sanitized).not.toContain("alt ");
    expect(sanitized).not.toContain('title="');
    expect(sanitized).not.toContain('data-x="');
    expect(sanitized).toContain("![](image.png)");
    expect(sanitized).toContain('<a href="#">Link</a>');
  });

  it("should preserve legitimate markdown and HTML", () => {
    const legitimateContent = `
      # Heading
      
      This is **bold** and *italic* text.
      
      Here's a normal image: ![](normal.jpg)
      And a normal link: [Click here](https://example.com)
      
      <div class="container">
        <p id="para">Normal paragraph</p>
        <input type="text" name="field">
      </div>
    `;

    const sanitized = sanitizeContent(legitimateContent);

    expect(sanitized).toBe(legitimateContent);
  });

  it("should handle entity-encoded text", () => {
    const encodedText = `
      &#72;&#105;&#100;&#100;&#101;&#110; &#109;&#101;&#115;&#115;&#97;&#103;&#101;
      <div title="&#101;&#120;&#97;&#109;&#112;&#108;&#101;">Test</div>
    `;

    const sanitized = sanitizeContent(encodedText);

    expect(sanitized).toContain("Hidden message");
    expect(sanitized).not.toContain('title="');
    expect(sanitized).toContain("<div>Test</div>");
  });
});

describe("redactGitHubTokens", () => {
  it("should redact personal access tokens (ghp_)", () => {
    const token = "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";
    expect(redactGitHubTokens(`Token: ${token}`)).toBe(
      "Token: [REDACTED_GITHUB_TOKEN]",
    );
    expect(redactGitHubTokens(`Here's a token: ${token} in text`)).toBe(
      "Here's a token: [REDACTED_GITHUB_TOKEN] in text",
    );
  });

  it("should redact OAuth tokens (gho_)", () => {
    const token = "gho_16C7e42F292c6912E7710c838347Ae178B4a";
    expect(redactGitHubTokens(`OAuth: ${token}`)).toBe(
      "OAuth: [REDACTED_GITHUB_TOKEN]",
    );
  });

  it("should redact user-to-server tokens (ghu_)", () => {
    const token = "ghu_16C7e42F292c6912E7710c838347Ae178B4a";
    expect(redactGitHubTokens(`User token: ${token}`)).toBe(
      "User token: [REDACTED_GITHUB_TOKEN]",
    );
    expect(
      redactGitHubTokens(`In a URL: x-access-token:${token}@github.com`),
    ).toBe("In a URL: x-access-token:[REDACTED_GITHUB_TOKEN]@github.com");
  });

  it("should redact installation tokens (ghs_)", () => {
    const token = "ghs_xz7yzju2SZjGPa0dUNMAx0SH4xDOCS31LXQW";
    expect(redactGitHubTokens(`Install token: ${token}`)).toBe(
      "Install token: [REDACTED_GITHUB_TOKEN]",
    );
  });

  it("should redact refresh tokens (ghr_)", () => {
    const token = "ghr_1B4a2e77838347a253e56d7b5253e7d11667";
    expect(redactGitHubTokens(`Refresh: ${token}`)).toBe(
      "Refresh: [REDACTED_GITHUB_TOKEN]",
    );
  });

  it("should redact fine-grained tokens (github_pat_)", () => {
    const token =
      "github_pat_11ABCDEFG0example5of9_2nVwvsylpmOLboQwTPTLewDcE621dQ0AAaBBCCDDEEFFHH";
    expect(redactGitHubTokens(`Fine-grained: ${token}`)).toBe(
      "Fine-grained: [REDACTED_GITHUB_TOKEN]",
    );
  });

  it("should handle tokens in code blocks", () => {
    const content = `\`\`\`bash
export GITHUB_TOKEN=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
\`\`\``;
    const expected = `\`\`\`bash
export GITHUB_TOKEN=[REDACTED_GITHUB_TOKEN]
\`\`\``;
    expect(redactGitHubTokens(content)).toBe(expected);
  });

  it("should handle multiple tokens in one text", () => {
    const content =
      "Token 1: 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 and token 2: gho_16C7e42F292c6912E7710c838347Ae178B4a";
    expect(redactGitHubTokens(content)).toBe(
      "Token 1: [REDACTED_GITHUB_TOKEN] and token 2: [REDACTED_GITHUB_TOKEN]",
    );
  });

  it("should handle tokens in URLs", () => {
    const content =
      "https://api.github.com/user?access_token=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";
    expect(redactGitHubTokens(content)).toBe(
      "https://api.github.com/user?access_token=[REDACTED_GITHUB_TOKEN]",
    );
  });

  it("should not redact partial matches or invalid tokens", () => {
    const content =
      "This is not a token: ghp_short or gho_toolong1234567890123456789012345678901234567890";
    expect(redactGitHubTokens(content)).toBe(content);
  });

  it("should preserve normal text", () => {
    const content = "Normal text with no tokens";
    expect(redactGitHubTokens(content)).toBe(content);
  });

  it("should handle edge cases", () => {
    expect(redactGitHubTokens("")).toBe("");
    expect(redactGitHubTokens("ghp_")).toBe("ghp_");
    expect(redactGitHubTokens("github_pat_short")).toBe("github_pat_short");
  });
});

describe("redactSecrets", () => {
  it("should still redact GitHub tokens", () => {
    expect(
      redactSecrets("Token: ghs_xz7yzju2SZjGPa0dUNMAx0SH4xDOCS31LXQW"),
    ).toBe("Token: [REDACTED_GITHUB_TOKEN]");
  });

  it("should redact Anthropic API keys (sk-ant-)", () => {
    const key = "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcdefgh";
    expect(redactSecrets(`ANTHROPIC_API_KEY=${key}`)).toBe(
      "ANTHROPIC_API_KEY=[REDACTED_ANTHROPIC_KEY]",
    );
  });

  it("should not redact sk- strings that are no vendor's key", () => {
    const content = "sk-local-run and sk-ant-short";
    expect(redactSecrets(content)).toBe(content);
  });

  it("should redact AWS access key ids", () => {
    expect(redactSecrets("aws_access_key_id = AKIAIOSFODNN7EXAMPLE")).toBe(
      "aws_access_key_id = [REDACTED_AWS_KEY_ID]",
    );
    expect(redactSecrets("temp creds ASIAIOSFODNN7EXAMPLE end")).toBe(
      "temp creds [REDACTED_AWS_KEY_ID] end",
    );
  });

  it("should not redact AWS-like strings that do not fit the format", () => {
    const content =
      "AKIAtest AKIA123 AKIAIOSFODNN7EXAMPLEXYZ akiaiosfodnn7example";
    expect(redactSecrets(content)).toBe(content);
  });

  it("should redact private keys", () => {
    const line =
      "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW";
    const end = "-----END OPENSSH PRIVATE KEY-----";
    for (const lines of [
      `\n${line}\n${line}\nQyNTUx==\n${end}`,
      `\\n${line}\\nQyNTUx==\\n${end}`,
      `\n> ${line}\n> QyNTUx==\n> ${end}`,
      `\n     2\t${line}\n     3\t${line}\n     4\t${end}`,
      `\\r\\n${line}\\r\\n${end}`,
      `\n2026-12-14T10:00:00.0000000Z ${line}\n2026-12-14T10:00:00.0000000Z ${end}`,
      `\n.ssh/key-file:2:${line}\n.ssh/key-file:3:${end}`,
      `\x1b[0m\n\x1b[32m${line}\x1b[0m\n${end}`,
    ]) {
      expect(
        redactSecrets(`a -----BEGIN OPENSSH PRIVATE KEY-----${lines} b`),
      ).toBe("a [REDACTED_PRIVATE_KEY] b");
    }
    const cut = `-----BEGIN RSA PRIVATE KEY-----\n${line}\n${line}`;
    expect(redactSecrets(cut)).toBe("[REDACTED_PRIVATE_KEY]");
  });

  it("should keep text that only names a private key's header", () => {
    const prose = `\`-----BEGIN PRIVATE KEY-----\` changed in ${"a1".repeat(20)}. ${"Some more text. ".repeat(20)}It ends with \`-----END PRIVATE KEY-----\`.`;
    expect(redactSecrets(prose)).toBe(prose);
    const content =
      "Starts with `-----BEGIN PRIVATE KEY-----`. The rest is base64, up to `-----END PRIVATE KEY-----`.";
    expect(redactSecrets(content)).toBe(content);
  });

  it("should redact stateless GitHub installation tokens", () => {
    const jwt = `eyJ${"a".repeat(30)}.eyJ${"b".repeat(300)}.${"c".repeat(86)}`;
    expect(sanitizeContent(`t=ghs_123456_${jwt} end`)).toBe(
      "t=[REDACTED_GITHUB_TOKEN] end",
    );
  });

  it("should redact Slack tokens", () => {
    expect(redactSecrets("token=xoxb-1234567890-abcdefghijkl")).toBe(
      "token=[REDACTED_SLACK_TOKEN]",
    );
    expect(redactSecrets("xoxp-1234567890-1234567890-abc")).toBe(
      "[REDACTED_SLACK_TOKEN]",
    );
  });

  it("should not redact xox strings that do not fit the format", () => {
    const content = "xoxo-1234567890abc xoxz-1234567890abc xoxb-short";
    expect(redactSecrets(content)).toBe(content);
  });

  it("should redact JWT-shaped strings", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    expect(redactSecrets(`Authorization: Bearer ${jwt}`)).toBe(
      "Authorization: Bearer [REDACTED_JWT]",
    );
  });

  it("should redact tokens that follow a JSON escape sequence", () => {
    const serialized = JSON.stringify({
      content:
        "line one\nGITHUB_TOKEN=ghs_xz7yzju2SZjGPa0dUNMAx0SH4xDOCS31LXQW\tsk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWx",
    });
    const redacted = redactSecrets(serialized);
    expect(redacted).toContain("[REDACTED_GITHUB_TOKEN]");
    expect(redacted).toContain("[REDACTED_ANTHROPIC_KEY]");
    expect(redacted).not.toContain("ghs_xz7yzju2SZjGPa0dUNMAx0SH4xDOCS31LXQW");
  });

  it("should redact tokens preceded by ANSI color codes", () => {
    const ghp = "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";
    const anthropic =
      "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcdefgh";
    expect(redactSecrets(`\x1b[31m${ghp}\x1b[0m`)).toBe(
      "\x1b[31m[REDACTED_GITHUB_TOKEN]\x1b[0m",
    );
    expect(redactSecrets(`key=\x1b[32m${anthropic}\x1b[39m`)).toBe(
      "key=\x1b[32m[REDACTED_ANTHROPIC_KEY]\x1b[39m",
    );
    expect(redactSecrets(`\x1b[1mAKIAIOSFODNN7EXAMPLE\x1b[0m`)).toBe(
      "\x1b[1m[REDACTED_AWS_KEY_ID]\x1b[0m",
    );
  });

  it("should redact tokens that follow other JSON escapes", () => {
    const ghp = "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";
    const serialized = JSON.stringify({
      colored: `\x1b[31m${ghp}`,
      formfeed: `\f${ghp}`,
      quoted: `"AKIAIOSFODNN7EXAMPLE"`,
    });
    const redacted = redactSecrets(serialized);
    expect(redacted).not.toContain(ghp);
    expect(redacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(redacted).toContain("[REDACTED_GITHUB_TOKEN]");
    expect(redacted).toContain("[REDACTED_AWS_KEY_ID]");
  });

  it("should not redact base64 blobs that are not JWTs", () => {
    // Long base64 without dots, and two-segment strings, are left alone
    const content =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9eyJzdWIiOiIxMjM0NTY3ODkw " +
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0 " +
      "aGVsbG8gd29ybGQgdGhpcyBpcyBub3QgYSBqd3Q=";
    expect(redactSecrets(content)).toBe(content);
  });
});

describe("redactSecrets: other vendors' keys", () => {
  const cases: [string, string][] = [
    ["sk-proj-" + "a".repeat(31) + "7", "[REDACTED_API_KEY]"],
    ["sk-admin-" + "a".repeat(31) + "7", "[REDACTED_API_KEY]"],
    ["rk_live_" + "c".repeat(24), "[REDACTED_API_KEY]"],
    ["gldt-" + "f".repeat(20), "[REDACTED_API_KEY]"],
    ["glsoat-" + "f".repeat(20), "[REDACTED_API_KEY]"],
    ["xapp-1-A024" + "k".repeat(16), "[REDACTED_SLACK_TOKEN]"],
    ["xoxe-1-" + "k".repeat(16), "[REDACTED_SLACK_TOKEN]"],
    [
      "https://hooks.slack.com/workflows/T0000/B0000/" + "i".repeat(24),
      "[REDACTED_SLACK_WEBHOOK]",
    ],
    ["sk-svcacct-" + "b".repeat(39) + "1", "[REDACTED_API_KEY]"],
    ["sk_live_" + "c".repeat(24), "[REDACTED_API_KEY]"],
    ["AIza" + "e".repeat(35), "[REDACTED_API_KEY]"],
    ["AIza" + "e".repeat(35) + "MORE123", "[REDACTED_API_KEY]"],
    ["glpat-" + "f".repeat(20), "[REDACTED_API_KEY]"],
    ["glptt-" + "a1b2c3d4e5".repeat(4), "[REDACTED_API_KEY]"],
    ["gloas-" + "a1b2c3d4".repeat(8), "[REDACTED_API_KEY]"],
    ["glpat-" + "f".repeat(20) + "1.abc.def", "[REDACTED_API_KEY]"],
    ["npm_" + "g".repeat(36), "[REDACTED_API_KEY]"],
    ["AccountKey=" + "h".repeat(86) + "==", "AccountKey=[REDACTED_API_KEY]"],
    [
      '"accountKey": "' + "h".repeat(86) + '=="',
      '"accountKey": "[REDACTED_API_KEY]"',
    ],
    [
      "https://hooks.slack.com/triggers/T0000/123456/" + "i".repeat(24),
      "[REDACTED_SLACK_WEBHOOK]",
    ],
    [
      "https://hooks.slack.com/services/T0000/B0000/" + "i".repeat(24),
      "[REDACTED_SLACK_WEBHOOK]",
    ],
  ];

  for (const [secret, replacement] of cases) {
    it(`redacts ${secret.slice(0, 12)}...`, () => {
      expect(redactSecrets(`before ${secret} after`)).toBe(
        `before ${replacement} after`,
      );
      expect(redactSecrets(`\u001b[31m${secret}`)).not.toContain(
        secret.slice(-8),
      );
    });
  }

  it("redacts one with no digit before a full stop", () => {
    const secret = "glpat-" + "f".repeat(20);
    expect(redactSecrets(`the token is ${secret}.`)).toBe(
      "the token is [REDACTED_API_KEY].",
    );
  });

  it("leaves ordinary text alone", () => {
    for (const text of [
      "sk-proj-short",
      "sk-local-" + "a".repeat(30),
      "sk-proj-is-the-prefix-for-a-project-key",
      "docs/glpat-rotation-runbook-notes.md",
      "task-admin-dashboard-v2-migration-plan-2026",
      "risk-proj-" + "a".repeat(24) + "1",
      "linuxapp-deployment-prod-cluster",
      "nginxapp-7d9f8b6c5-abcde",
      "accountKey: storageAccountPrimaryKeyValue",
      "accountKey = StorageSharedKeyCredential",
      "AIzaSyShort",
      "pk_live_" + "p".repeat(24),
      "the npm_config_cache variable",
      "AccountKey=",
      "https://hooks.slack.com/services/",
      "Run `npm_lifecycle_event` and see src/sk_live_notes.md",
      "the task_live_" + "q".repeat(22) + "_fixture",
    ]) {
      expect(redactSecrets(text)).toBe(text);
    }
  });
});

describe("sanitizeContent with token redaction", () => {
  it("should only redact GitHub tokens from inbound content", () => {
    const content =
      "docs example key AKIAIOSFODNN7EXAMPLE and token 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";
    expect(sanitizeContent(content)).toBe(
      "docs example key AKIAIOSFODNN7EXAMPLE and token [REDACTED_GITHUB_TOKEN]",
    );
  });

  it("should redact tokens as part of full sanitization", () => {
    const content = `
      <!-- Hidden comment with token: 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 -->
      Here's some text with a token: gho_16C7e42F292c6912E7710c838347Ae178B4a
      And invisible chars: test\u200Btoken
    `;

    const sanitized = sanitizeContent(content);

    expect(sanitized).not.toContain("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");
    expect(sanitized).not.toContain("gho_16C7e42F292c6912E7710c838347Ae178B4a");
    expect(sanitized).not.toContain("<!-- Hidden comment");
    expect(sanitized).not.toContain("\u200B");
    expect(sanitized).toContain("[REDACTED_GITHUB_TOKEN]");
    expect(sanitized).toContain("Here's some text with a token:");
  });
});

describe("stripHtmlComments (legacy)", () => {
  it("should remove HTML comments", () => {
    expect(stripHtmlComments("Hello <!-- example -->World")).toBe(
      "Hello World",
    );
    expect(stripHtmlComments("<!-- comment -->Text")).toBe("Text");
    expect(stripHtmlComments("Text<!-- comment -->")).toBe("Text");
  });

  it("should handle multiline comments", () => {
    expect(stripHtmlComments("Hello <!-- \nexample\n -->World")).toBe(
      "Hello World",
    );
  });
});

describe("outbound comment sanitization and redaction", () => {
  it("should sanitize content and redact all credential types for public comments", () => {
    const rawComment =
      "Done! Configured AWS AKIAIOSFODNN7EXAMPLE, Anthropic sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890, Slack xoxb-1234567890-abcdefghijkl-mnopqrstuvwx, and GitHub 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 <!-- secret note -->";
    const sanitizedAndRedacted = redactSecrets(sanitizeContent(rawComment));

    expect(sanitizedAndRedacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(sanitizedAndRedacted).not.toContain(
      "sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890",
    );
    expect(sanitizedAndRedacted).not.toContain(
      "xoxb-1234567890-abcdefghijkl-mnopqrstuvwx",
    );
    expect(sanitizedAndRedacted).not.toContain(
      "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",
    );
    expect(sanitizedAndRedacted).not.toContain("secret note");

    expect(sanitizedAndRedacted).toContain("[REDACTED_AWS_KEY_ID]");
    expect(sanitizedAndRedacted).toContain("[REDACTED_ANTHROPIC_KEY]");
    expect(sanitizedAndRedacted).toContain("[REDACTED_SLACK_TOKEN]");
    expect(sanitizedAndRedacted).toContain("[REDACTED_GITHUB_TOKEN]");
  });

  describe("redactSecrets: a private key cut short", () => {
    it("redacts one whose header lines name a cipher", () => {
      const cut =
        "-----BEGIN RSA PRIVATE KEY-----\n" +
        "Proc-Type: 4,ENCRYPTED\n" +
        "DEK-Info: AES-128-CBC,ABCDEF0123456789ABCDEF0123456789\n\n" +
        "MIIEowIBAAKCAQEA" +
        "Q".repeat(60);

      expect(redactSecrets(`log ${cut}`)).toBe("log [REDACTED_PRIVATE_KEY]");
    });

    it("leaves a mention of one alone", () => {
      const text =
        "-----BEGIN RSA PRIVATE KEY----- is what an encrypted key starts with";
      expect(redactSecrets(text)).toBe(text);
    });
  });
});
