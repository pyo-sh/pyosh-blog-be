import { createRequire } from "node:module";

/** Image destinations only: never render or rewrite the stored Markdown. */
interface MarkdownNode {
  type: string;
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

export async function extractAssetReferences(input: {
  contentMd: string;
  thumbnailUrl?: string | null;
}): Promise<AssetReference[]> {
  const parser = await (parserPromise ??= loadParser());
  const tree = parser.parse(input.contentMd);
  const definitions = new Map<string, string>();
  const nodes: MarkdownNode[] = [];
  const stack = [tree];
  while (stack.length) {
    const node = stack.pop()!;
    nodes.push(node);
    if (node.type === "definition" && !definitions.has(node.identifier!)) {
      definitions.set(node.identifier!, node.url!);
    }
    if (node.children) stack.push(...[...node.children].reverse());
  }
  const references: AssetReference[] = [];
  for (const node of nodes) {
    const url =
      node.type === "image"
        ? node.url
        : node.type === "imageReference"
          ? definitions.get(node.identifier!)
          : undefined;
    if (url !== undefined) references.push({ field: "contentMd", url });
  }
  if (input.thumbnailUrl)
    references.push({ field: "thumbnailUrl", url: input.thumbnailUrl });

  return references;
}

export type AssetDestination =
  | { kind: "external" }
  | { kind: "invalid" }
  | { kind: "internal"; storageKey: string }
  | { kind: "pending"; placeholderId: string };

/** Explicit public bases, never inferred from CLIENT_URL or the RSS BASE_URL. */
export function resolveAssetDestination(
  url: string,
  publicBases: readonly string[] = [],
): AssetDestination {
  if (/^pending-upload:/i.test(url)) {
    return {
      kind: "pending",
      placeholderId: url.slice("pending-upload:".length),
    };
  }
  let path: string | undefined;
  let rawPath = url;
  let origin: string | undefined;
  if (/^https?:\/\//i.test(url)) {
    try {
      const parsed = new URL(url);
      if (parsed.username || parsed.password) return { kind: "external" };
      origin = parsed.origin;
      // Keep the raw path: URL.pathname would silently normalize dot segments.
      rawPath = url.replace(/^https?:\/\/[^/?#]+/i, "");
    } catch {
      return { kind: "external" };
    }
  }
  if (
    !origin &&
    (rawPath.startsWith("/uploads/") || /^\/uploads(?:[?#]|$)/.test(rawPath))
  ) {
    path = rawPath;
  }
  for (const publicBase of publicBases) {
    const parsed = new URL(publicBase);
    if (origin && origin !== parsed.origin) continue;
    const basePath = parsed.pathname.replace(/\/$/, "");
    const prefix = `${basePath}/uploads`;
    if (
      rawPath.startsWith(`${prefix}/`) ||
      rawPath.split(/[?#]/, 1)[0] === prefix
    ) {
      path = rawPath.slice(basePath.length);
      break;
    }
  }
  if (path === undefined) return { kind: "external" };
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
