import { describe, expect, it } from "vitest";
import {
  extractAssetReferences,
  extractPostAssetReferences,
  resolveAssetDestination,
} from "@src/services/asset-references";

describe("Markdown asset references", () => {
  it("reports reserved HTML comments across the document, including unused footnotes", async () => {
    const comments = [
      "<!-- pyosh-upload:11111111-2222-4333-8444-555555555555 -->",
      "<!--\tpyosh-upload:  -->",
      "<!--pyosh-upload:not a UUID?#\\part-->",
      "<!-- pyosh-upload:footnote -->",
    ];
    const contentMd = [
      comments[0],
      `A paragraph with ${comments[1]} an inline comment.`,
      `<div>\n${comments[2]}\n</div>`,
      `[^unused]: ${comments[3]}`,
      "![](/uploads/final.png)",
    ].join("\n\n");

    expect(await extractPostAssetReferences({ contentMd })).toEqual({
      references: [{ field: "contentMd", url: "/uploads/final.png" }],
      pendingComments: comments.map((url, index) => ({
        field: "contentMd",
        reason: "pending",
        url,
        placeholderId: [
          "11111111-2222-4333-8444-555555555555",
          "",
          "not a UUID?#\\part",
          "footnote",
        ][index],
      })),
    });
    expect(await extractAssetReferences({ contentMd })).toEqual([
      { field: "contentMd", url: "/uploads/final.png" },
    ]);
  });

  it("ignores reservation examples outside HTML comments with the exact prefix", async () => {
    const example = "<!-- pyosh-upload:example -->";
    const contentMd = [
      "Prose about pyosh-upload:example",
      `Escaped \\${example}`,
      "&lt;!-- pyosh-upload:example --&gt;",
      "<!-- an ordinary comment about pyosh-upload:example -->",
      "<!-- PYOSH-UPLOAD:example -->",
      "<!-- Notes: <!-- pyosh-upload:nested --> -->",
      `A code example: \`${example}\``,
      `\`\`\`md\n${example}\n\`\`\``,
      `    ${example}`,
      `![${example}](https://example.com/image.png "${example}")`,
      `<div title="${example}">attribute example</div>`,
      `<script>\nconst sample = "${example}";\n</script>`,
      `Inline <textarea>${example}</textarea> example.`,
      "<!pyosh-upload:bogus-declaration>",
    ].join("\n\n");

    expect(await extractPostAssetReferences({ contentMd })).toEqual({
      references: [
        { field: "contentMd", url: "https://example.com/image.png" },
      ],
      pendingComments: [],
    });
  });

  it("preserves HTML raw text context across Markdown blocks", async () => {
    const comment = "<!-- pyosh-upload:pending -->";
    const contentMd = [
      "<div><textarea>",
      "<!-- pyosh-upload:example -->",
      "</textarea></div>",
      comment,
    ].join("\n\n");

    expect(await extractPostAssetReferences({ contentMd })).toEqual({
      references: [],
      pendingComments: [
        {
          field: "contentMd",
          url: comment,
          reason: "pending",
          placeholderId: "pending",
        },
      ],
    });
  });

  it("isolates an unused footnote's raw text context from the main document", async () => {
    const comment = "<!-- pyosh-upload:pending -->";
    const contentMd = `[^unused]: Example <textarea>\n\n${comment}`;

    expect(await extractPostAssetReferences({ contentMd })).toEqual({
      references: [],
      pendingComments: [
        {
          field: "contentMd",
          url: comment,
          reason: "pending",
          placeholderId: "pending",
        },
      ],
    });
  });

  it("extracts renderer image nodes, definitions, escapes and entities without rewriting input", async () => {
    const contentMd =
      '\uFEFF![nested [alt] and \\]](</uploads/a.png?x=1&amp;y=2> "title")\r\n' +
      '![reference][ref]\r\n![ref]\r\n\r\n[ref]: /uploads/b\\(1\\).png "title"\r\n' +
      "![again](/uploads/a.png)\r\n| image |\r\n| --- |\r\n| ![](/uploads/table.png) |";
    expect(
      await extractAssetReferences({
        contentMd,
        thumbnailUrl: "/uploads/thumb.png",
      }),
    ).toEqual([
      { field: "contentMd", url: "/uploads/a.png?x=1&y=2" },
      { field: "contentMd", url: "/uploads/b(1).png" },
      { field: "contentMd", url: "/uploads/a.png" },
      { field: "contentMd", url: "/uploads/table.png" },
      { field: "thumbnailUrl", url: "/uploads/thumb.png" },
    ]);
  });

  it("ignores literal placeholders, fenced/indented/inline code, prose, links and unused definitions", async () => {
    const contentMd =
      "pending-upload:literal [link](pending-upload:link)\n\n" +
      "`![](pending-upload:inline)`\n\n```md\n![](pending-upload:fenced)\n```\n\n" +
      "    ![](pending-upload:indented)\n\n[unused]: pending-upload:definition\n\n" +
      "![](pending-upload:real)";
    expect(await extractAssetReferences({ contentMd })).toEqual([
      { field: "contentMd", url: "pending-upload:real" },
    ]);
  });

  it.each([
    "![![inner](/uploads/missing.png)](https://example.com/outer.png)",
    "![![inner][i]][o]\n\n[i]: /uploads/missing.png\n[o]: https://example.com/outer.png",
    "![![inner](pending-upload:nested)](https://example.com/outer.png)",
  ])("extracts only the rendered outer image from %s", async (contentMd) => {
    expect(await extractAssetReferences({ contentMd })).toEqual([
      { field: "contentMd", url: "https://example.com/outer.png" },
    ]);
  });

  it("ignores images in unused footnotes, including unreachable reference cycles", async () => {
    const contentMd =
      "Only prose.\n\n[^a]: ![](pending-upload:unused) and [^b]\n\n[^b]: ![](/uploads/missing.png) and [^a]";
    expect(await extractAssetReferences({ contentMd })).toEqual([]);
  });

  it("extracts images only from reachable footnotes, bounding nested calls and cycles", async () => {
    const contentMd =
      "Main ![](/uploads/main.png) note[^A] and again[^a]\n\n[^a]: ![](/uploads/a.png) and nested[^b]\n\n[^b]: ![](/uploads/b.png) and cycle[^a]\n\n[^unused]: ![](pending-upload:unused)";
    expect(await extractAssetReferences({ contentMd })).toEqual([
      { field: "contentMd", url: "/uploads/main.png" },
      { field: "contentMd", url: "/uploads/a.png" },
      { field: "contentMd", url: "/uploads/b.png" },
    ]);
  });

  it("keeps ordinary image definitions inside an unused footnote available to rendered images", async () => {
    const contentMd =
      "![visible][image]\n\n[^unused]: not called\n\n    [image]: /uploads/from-definition.png";
    expect(await extractAssetReferences({ contentMd })).toEqual([
      { field: "contentMd", url: "/uploads/from-definition.png" },
    ]);
  });

  it("uses the first footnote definition and ignores footnote calls in image alt text", async () => {
    const contentMd =
      "![description [^alt]](https://example.com/outer.png) Used[^note]\n\n[^note]: ![](/uploads/first.png)\n\n[^note]: ![](pending-upload:duplicate)\n\n[^alt]: ![](pending-upload:alt-only)";
    expect(await extractAssetReferences({ contentMd })).toEqual([
      { field: "contentMd", url: "https://example.com/outer.png" },
      { field: "contentMd", url: "/uploads/first.png" },
    ]);
  });

  it.each([
    ["http://api.test", "//api.test:80/uploads/a.png", "internal"],
    ["http://api.test:80", "//api.test/uploads/a.png", "internal"],
    ["https://api.test", "//api.test:443/uploads/a.png", "internal"],
    ["https://api.test:443", "//api.test/uploads/a.png", "internal"],
    ["http://api.test:443", "//api.test:443/uploads/a.png", "internal"],
    ["https://api.test:80", "//api.test:80/uploads/a.png", "internal"],
    ["http://api.test", "//api.test:443/uploads/a.png", "external"],
    ["https://api.test", "//api.test:80/uploads/a.png", "external"],
    ["http://api.test/api", "//api.test:80/api/uploads/a.png", "internal"],
    ["http://api.test", "//api.test:80/uploads/%2e%2e/a.png", "invalid"],
  ])("resolves %s against %s as %s", (base, url, kind) => {
    const destination = resolveAssetDestination(url, [base]);
    expect(destination.kind).toBe(kind);
    if (kind === "internal")
      expect(destination).toEqual({ kind: "internal", storageKey: "a.png" });
  });

  it.each([
    ["/uploads/2026/a%20b.png?size=2#image", "internal"],
    ["/uploads/2026/a%28b%29.png?size=2#image", "internal"],
    ["/uploads/../secret.png", "invalid"],
    ["/uploads/%2e%2e/secret.png", "invalid"],
    ["/uploads/2026%2fsecret.png", "invalid"],
    ["/uploads/2026/%252e.png", "invalid"],
    ["/uploads/a\\b.png", "invalid"],
    ["/uploads//a.png", "invalid"],
    ["/uploads", "invalid"],
    ["/uploads?fake-key.png", "invalid"],
    ["https://foreign.test/uploads/a.png", "external"],
    ["https://api.test.evil/uploads/a.png", "external"],
    ["//api.test/uploads/a.png", "internal"],
    ["https://api.test/other/../uploads/a.png", "invalid"],
    ["https://api.test/other/%2e%2e/uploads/a.png", "invalid"],
    ["/other/../uploads/a.png", "invalid"],
    ["/other/%2e%2e/uploads/a.png", "invalid"],
    ["https://web.test/api/other/../uploads/a.png", "invalid"],
    ["/api/other/%2e%2e/uploads/a.png", "invalid"],
    ["https://foreign.test/other/../uploads/a.png", "external"],
    ["https://api.test/%75ploads/a.png", "invalid"],
    ["https://user:password@api.test/uploads/a.png", "invalid"],
    [" https://api.test/uploads/a.png ", "invalid"],
    ["/\\api.test/uploads/a.png", "invalid"],
    ["\\\\api.test\\uploads\\a.png", "invalid"],
    ["https:/uploads/a.png", "invalid"],
    ["https:uploads/a.png", "invalid"],
    ["../uploads/a.png", "invalid"],
    ["../../uploads/a.png", "invalid"],
    ["./uploads/a.png", "invalid"],
    ["uploads/a.png", "invalid"],
    ["../api/uploads/a.png", "invalid"],
    ["images/example.png", "external"],
    ["/uploads/a.png?path=a\\b", "internal"],
    ["/uploads/a.png#path=a\\b", "internal"],
    ["https://api.test/uploads/a.png?path=a\\b#other=x\\y", "internal"],
    ["/api2/uploads/a.png", "external"],
    ["https://api.test/uploads/a.png", "internal"],
    ["https://web.test/api/uploads/a.png", "internal"],
    ["/api/uploads/a.png", "internal"],
    ["pending-upload:123", "pending"],
  ])("maps %s as %s", (url, kind) => {
    expect(
      resolveAssetDestination(url, ["https://api.test", "https://web.test/api"])
        .kind,
    ).toBe(kind);
  });
});
