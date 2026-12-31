import { createRequire } from "node:module";
import { defaultTreeAdapter, parseFragment } from "parse5";

interface MarkdownNode {
  type: string;
  value?: string;
  url?: string;
  identifier?: string;
  children?: MarkdownNode[];
}

interface Parser {
  parse(value: string): MarkdownNode;
}

const loadParser = createRequire(__filename)(
  "./markdown-parser.cjs",
) as () => Promise<Parser>;
let parserPromise: Promise<Parser> | undefined;

export interface AssetReference {
  field: "contentMd" | "thumbnailUrl";
  url: string;
}

export type InvalidAssetReference = AssetReference & {
  reason:
    | "pending"
    | "expired"
    | "missing"
    | "deleting"
    | "uploading"
    | "invalid";
  placeholderId?: string;
};

type AssetReferenceInput = {
  contentMd: string;
  thumbnailUrl?: string | null;
};

const UPLOAD_COMMENT_PREFIX = "pyosh-upload:";

function collectPendingComments(
  html: string,
  pendingComments: Map<string, InvalidAssetReference>,
) {
  if (!html.includes(UPLOAD_COMMENT_PREFIX)) return;
  const fragment = parseFragment(html, { sourceCodeLocationInfo: true });
  const stack = [...fragment.childNodes].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (defaultTreeAdapter.isCommentNode(node) && node.sourceCodeLocation) {
      const { startOffset, endOffset } = node.sourceCodeLocation;
      const comment = html.slice(startOffset, endOffset);
      if (!comment.startsWith("<!--")) continue;
      const value = comment
        .slice(4)
        .replace(/--!?>$/, "")
        .trim();
      if (value.startsWith(UPLOAD_COMMENT_PREFIX)) {
        // The prefix reserves the comment regardless of whether its ID is a UUID.
        pendingComments.set(comment, {
          field: "contentMd",
          url: comment,
          reason: "pending",
          placeholderId: value.slice(UPLOAD_COMMENT_PREFIX.length).trim(),
        });
      }
    }
    const children =
      "content" in node
        ? node.content.childNodes
        : "childNodes" in node
          ? node.childNodes
          : [];
    for (let index = children.length - 1; index >= 0; index--)
      stack.push(children[index]);
  }
}

/** Rendered image destinations for reconciliation and historical URL checks. */
export async function extractAssetReferences(
  input: AssetReferenceInput,
): Promise<AssetReference[]> {
  return (await collectAssetReferences(input, false)).references;
}

/** Save validation also checks reserved comments throughout the Markdown source. */
export function extractPostAssetReferences(input: AssetReferenceInput) {
  return collectAssetReferences(input, true);
}

async function collectAssetReferences(
  input: AssetReferenceInput,
  includePendingComments: boolean,
) {
  const parser = await (parserPromise ??= loadParser());
  const tree = parser.parse(input.contentMd);
  const checkComments =
    includePendingComments && input.contentMd.includes(UPLOAD_COMMENT_PREFIX);
  const htmlFragments: string[][] = [];
  const definitions = new Map<string, string>();
  const footnotes = new Map<string, MarkdownNode>();
  const stack: Array<{ node: MarkdownNode; inlineHtml?: string[] }> = [
    { node: tree },
  ];
  while (stack.length) {
    const entry = stack.pop()!;
    const { node } = entry;
    let { inlineHtml } = entry;
    const identifier = node.identifier?.toUpperCase();
    // Definition lookup is document-wide and first-wins, including definitions
    // inside unused footnotes, matching remark-rehype's renderer state.
    if (node.type === "definition" && !definitions.has(identifier!)) {
      definitions.set(identifier!, node.url!);
    }
    if (node.type === "footnoteDefinition" && !footnotes.has(identifier!)) {
      footnotes.set(identifier!, node);
    }
    if (checkComments) {
      if (
        node.type === "paragraph" ||
        node.type === "heading" ||
        node.type === "tableCell"
      ) {
        // Inline tags and comments can be separate nodes in a raw text element.
        inlineHtml = [];
        htmlFragments.push(inlineHtml);
      }
      if (node.type === "html" && node.value !== undefined) {
        if (inlineHtml) inlineHtml.push(node.value);
        else htmlFragments.push([node.value]);
      }
    }
    // Image descriptions contribute alt text, never additional rendered images.
    if (
      node.children &&
      node.type !== "image" &&
      node.type !== "imageReference"
    ) {
      for (let index = node.children.length - 1; index >= 0; index--)
        stack.push({ node: node.children[index], inlineHtml });
    }
  }
  const references = new Map<string, AssetReference>();
  const reachedFootnotes = new Set<string>();
  const footnoteQueue: MarkdownNode[] = [];
  const collectRendered = (root: MarkdownNode) => {
    const visible = [root];
    while (visible.length) {
      const node = visible.pop()!;
      if (node.type === "footnoteDefinition") continue;
      if (node.type === "footnoteReference") {
        const identifier = node.identifier!.toUpperCase();
        if (!reachedFootnotes.has(identifier)) {
          reachedFootnotes.add(identifier);
          const definition = footnotes.get(identifier);
          if (definition) footnoteQueue.push(definition);
        }
        continue;
      }
      if (node.type === "image" || node.type === "imageReference") {
        const url =
          node.type === "image"
            ? node.url
            : definitions.get(node.identifier!.toUpperCase());
        if (url !== undefined)
          references.set(`contentMd:${url}`, { field: "contentMd", url });
        continue;
      }
      if (node.children) {
        for (let index = node.children.length - 1; index >= 0; index--)
          visible.push(node.children[index]);
      }
    }
  };
  collectRendered(tree);
  // Footnotes render after the main document. Newly discovered nested references
  // append to this queue; reachedFootnotes bounds cycles and repeated calls.
  for (let index = 0; index < footnoteQueue.length; index++) {
    for (const child of footnoteQueue[index].children ?? [])
      collectRendered(child);
  }
  if (input.thumbnailUrl)
    references.set(`thumbnailUrl:${input.thumbnailUrl}`, {
      field: "thumbnailUrl",
      url: input.thumbnailUrl,
    });

  const pendingComments = new Map<string, InvalidAssetReference>();
  for (const fragment of htmlFragments)
    collectPendingComments(fragment.join("\n"), pendingComments);

  return {
    references: [...references.values()],
    pendingComments: [...pendingComments.values()],
  };
}

export type AssetDestination =
  | { kind: "external" }
  | { kind: "invalid" }
  | { kind: "internal"; storageKey: string }
  | { kind: "pending"; placeholderId: string };

/** Explicit public bases, never inferred from CLIENT_URL or the RSS BASE_URL. */
export function resolveAssetDestination(
  destinationUrl: string,
  publicBases: readonly string[] = [],
): AssetDestination {
  const url = destinationUrl.split(/[?#]/, 1)[0];
  const browserInput = url
    .replace(/[\t\r\n]/g, "")
    .trim()
    .replace(/\\/g, "/");
  if (browserInput !== url) {
    const destination = resolveAssetDestination(browserInput, publicBases);

    return destination.kind === "external" ? destination : { kind: "invalid" };
  }
  if (/^pending-upload:/i.test(url)) {
    return {
      kind: "pending",
      placeholderId: url.slice("pending-upload:".length),
    };
  }
  const relativeOrigin = "https://asset-reference.invalid";
  const schemeRelative = url.startsWith("//");
  const absolute = /^https?:/i.test(url);
  if (absolute && !/^https?:\/\//i.test(url)) return { kind: "invalid" };
  const rootRelative = url.startsWith("/") && !schemeRelative;
  const documentRelative =
    !absolute &&
    !rootRelative &&
    !schemeRelative &&
    !/^[a-z][a-z0-9+.-]*:/i.test(url);
  const relative = rootRelative || documentRelative;
  if (!absolute && !relative && !schemeRelative) return { kind: "external" };
  let parsed: URL;
  try {
    parsed = new URL(url, relativeOrigin);
  } catch {
    return rootRelative && url.startsWith("/uploads/")
      ? { kind: "invalid" }
      : { kind: "external" };
  }
  if (relative && parsed.origin !== relativeOrigin) return { kind: "external" };
  const bases = publicBases.map((base) => new URL(base));
  const basePaths = [
    ...new Set([
      ...(relative ? [""] : []),
      ...bases
        .filter(
          (base) =>
            relative ||
            (schemeRelative
              ? base.origin === new URL(url, base).origin
              : base.origin === parsed.origin),
        )
        .map((base) => base.pathname.replace(/\/$/, "")),
    ]),
  ];
  if (!basePaths.length) return { kind: "external" };
  const isUploads = (pathname: string, basePath: string) => {
    const prefix = `${basePath}/uploads`;
    const pathOnly = pathname.split(/[?#]/, 1)[0];

    return pathOnly === prefix || pathOnly.startsWith(`${prefix}/`);
  };
  // Keep the raw path for validation, but inspect browser-normalized and decoded
  // paths too: dot segments or encoded prefixes must never escape validation.
  const rawPath = relative
    ? url
    : schemeRelative
      ? url.replace(/^\/\/[^/?#]*/, "")
      : url.replace(/^https?:\/\/[^/?#]*/i, "");
  const normalizedPaths = [parsed.pathname];
  try {
    normalizedPaths.push(
      new URL(decodeURIComponent(parsed.pathname), relativeOrigin).pathname,
    );
  } catch {
    /* malformed encoding is rejected below when inside uploads */
  }
  const matchingBases = basePaths.filter((basePath) =>
    isUploads(rawPath, basePath),
  );
  if (!matchingBases.length) {
    return basePaths.some((basePath) =>
      normalizedPaths.some((pathname) => isUploads(pathname, basePath)),
    )
      ? { kind: "invalid" }
      : { kind: "external" };
  }
  if (matchingBases.length > 1 || parsed.username || parsed.password)
    return { kind: "invalid" };
  const path = rawPath.slice(matchingBases[0].length);
  if (!path.startsWith("/uploads/")) return { kind: "invalid" };
  const encodedKey = path.slice("/uploads/".length).split(/[?#]/, 1)[0];
  try {
    // Encoded separators, repeated encodings and dot segments are ambiguous across proxies.
    if (/%(?:2f|5c)/i.test(encodedKey)) return { kind: "invalid" };
    const storageKey = decodeURIComponent(encodedKey);
    if (
      !storageKey ||
      storageKey.length > 500 ||
      /[\\%?#\u0000-\u001f\u007f]/.test(storageKey) ||
      storageKey.includes("..") ||
      storageKey.split("/").some((part) => !part || part === ".")
    ) {
      return { kind: "invalid" };
    }

    return { kind: "internal", storageKey };
  } catch {
    return { kind: "invalid" };
  }
}
