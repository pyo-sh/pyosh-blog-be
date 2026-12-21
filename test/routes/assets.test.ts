import * as fs from "fs/promises";
import * as path from "path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@src/db/client";
import { assetTable } from "@src/db/schema";
import { FastifyInstance } from "fastify";
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  vi,
} from "vitest";
import { getUploadDir } from "@src/shared/uploads";
import { AssetService } from "@src/routes/assets/asset.service";
import { FileStorageService } from "@src/services/file-storage.service";
import { createTestApp, cleanup, injectAuth } from "@test/helpers/app";
import {
  seedAdmin,
  seedAsset,
  seedAssetCategory,
  truncateAll,
} from "@test/helpers/seed";

vi.mock("fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof fs>()),
}));

/** 1x1 PNG (base64) */
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const TINY_PNG = Buffer.from(TINY_PNG_BASE64, "base64");
const SAFE_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" /></svg>',
);
const UNSAFE_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script></svg>',
);
const ENCODED_UNSAFE_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><a href="&#x6a;avascript:alert(1)">x</a></svg>',
);
const FAKE_WEBP = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from("WAVE", "ascii"),
  Buffer.alloc(32, 0),
]);

/**
 * multipart/form-data 본문 빌더
 */
function buildMultipart(
  files: Array<{
    fieldName: string;
    fileName: string;
    content: Buffer;
    mimeType: string;
  }>,
  boundary: string,
  fields: Array<{ name: string; value: string; contentType?: string }> = [],
): Buffer {
  const parts: Buffer[] = [];
  for (const field of fields) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${field.name}"\r\n${field.contentType ? `Content-Type: ${field.contentType}\r\n` : ""}\r\n${field.value}\r\n`,
      ),
    );
  }
  for (const file of files) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.fieldName}"; filename="${file.fileName}"\r\nContent-Type: ${file.mimeType}\r\n\r\n`,
      ),
    );
    parts.push(file.content);
    parts.push(Buffer.from("\r\n"));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(parts);
}

function expectRouteHasOnRequestHook(
  tree: string,
  route: string,
  method: "POST" | "DELETE",
) {
  const lines = tree.trimEnd().split("\n");
  const routeIndex = lines.findIndex((line) =>
    line.includes(`${route} (${method})`),
  );

  expect(routeIndex).toBeGreaterThanOrEqual(0);
  expect(lines[routeIndex + 1]).toContain("• (onRequest)");
}

describe("Asset Routes", () => {
  let app: FastifyInstance;
  let authCookie: string;
  let uploadDir: string;

  beforeAll(async () => {
    uploadDir = await fs.mkdtemp(path.join(tmpdir(), "asset-tests-"));
    vi.stubEnv("UPLOAD_DIR", uploadDir);
    app = await createTestApp();
  });

  afterAll(async () => {
    await cleanup(app);
    await fs.rm(uploadDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    await truncateAll();
    await seedAdmin();
    authCookie = await injectAuth(app);
  });

  describe("POST /assets/upload/temporary", () => {
    const boundary = "temporary-test-boundary";
    function upload(
      attachmentId: string,
      options: {
        files?: number;
        content?: Buffer;
        metadata?: unknown;
        omitMetadata?: boolean;
        cookie?: string;
        mimeType?: string;
      } = {},
    ) {
      const payload = buildMultipart(
        Array.from({ length: options.files ?? 1 }, () => ({
          fieldName: "files",
          fileName: "editor.png",
          content: options.content ?? TINY_PNG,
          mimeType: options.mimeType ?? "image/png",
        })),
        boundary,
        options.omitMetadata
          ? []
          : [
              {
                name: "metadata",
                value: JSON.stringify(options.metadata ?? [{ attachmentId }]),
              },
            ],
      );
      return app.inject({
        method: "POST",
        url: "/assets/upload/temporary",
        headers: {
          cookie: options.cookie ?? authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });
    }

    it("validates count, metadata, authentication, MIME and file contents", async () => {
      const id = randomUUID();
      expect((await upload(id, { files: 2 })).statusCode).toBe(413);
      expect((await upload(id, { files: 6 })).statusCode).toBe(413);
      expect((await upload(id, { files: 0 })).statusCode).toBe(400);
      expect((await upload(id, { omitMetadata: true })).statusCode).toBe(400);
      expect((await upload(id, { metadata: [] })).statusCode).toBe(400);
      expect(
        (await upload(id, { metadata: { attachmentId: id } })).statusCode,
      ).toBe(400);
      expect((await upload(id, { metadata: [{}] })).statusCode).toBe(400);
      expect((await upload("invalid")).statusCode).toBe(400);
      expect((await upload(id, { cookie: "" })).statusCode).toBe(403);
      expect((await upload(id, { mimeType: "text/plain" })).statusCode).toBe(
        400,
      );
      expect(
        (await upload(id, { content: Buffer.from("bad") })).statusCode,
      ).toBe(400);
      expect(
        (await upload(id, { content: Buffer.alloc(10 * 1024 * 1024 + 1) }))
          .statusCode,
      ).toBe(413);
      expect(await db.select().from(assetTable)).toHaveLength(0);
    });

    it("rejects multipart requests missing the boundary", async () => {
      const result = await app.inject({
        method: "POST",
        url: "/assets/upload/temporary",
        headers: { cookie: authCookie, "content-type": "multipart/form-data" },
        payload: "malformed multipart body",
      });
      expect(result.statusCode).toBe(400);
      expect(result.json().message).toBe("Multipart boundary is required.");
      expect(await db.select().from(assetTable)).toHaveLength(0);
    });

    it("rejects an unterminated file part after valid metadata without storing an asset", async () => {
      await fs.mkdir(uploadDir, { recursive: true });
      const before = await fs.readdir(uploadDir, { recursive: true });
      const metadata = JSON.stringify([{ attachmentId: randomUUID() }]);
      const payload = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="unterminated.png"\r\nContent-Type: image/png\r\n\r\n`,
        ),
        TINY_PNG,
      ]);
      for (const url of ["/assets/upload/temporary", "/assets/upload"]) {
        const result = await app.inject({
          method: "POST",
          url,
          headers: {
            cookie: authCookie,
            "content-type": `multipart/form-data; boundary=${boundary}`,
          },
          payload,
        });
        expect(result.statusCode).toBe(400);
        expect(result.json().message).toBe(
          "Multipart body ended unexpectedly.",
        );
        expect(await db.select().from(assetTable)).toHaveLength(0);
        expect(
          (await fs.readdir(uploadDir, { recursive: true })).sort(),
        ).toEqual(before.sort());
      }
    });

    it.each(["metadata-first", "file-first"])(
      "rejects incomplete closing boundaries (%s) before reserving or writing assets",
      async (order) => {
        const file = {
          fieldName: "files",
          fileName: "boundary.png",
          content: TINY_PNG,
          mimeType: "image/png",
        };
        const metadata = {
          name: "metadata",
          value: JSON.stringify([{ attachmentId: randomUUID() }]),
        };
        const closing = Buffer.from(`--${boundary}--\r\n`);
        const complete = buildMultipart([file], boundary, [metadata]);
        const prefix =
          order === "metadata-first"
            ? complete.subarray(0, -closing.length)
            : Buffer.concat([
                buildMultipart([file], boundary).subarray(0, -closing.length),
                buildMultipart([], boundary, [metadata]).subarray(
                  0,
                  -closing.length,
                ),
              ]);
        const before = (
          await fs.readdir(uploadDir, { recursive: true })
        ).sort();
        const permanent = vi.spyOn(AssetService.prototype, "uploadAssets");
        const temporary = vi.spyOn(
          AssetService.prototype,
          "uploadTemporaryAsset",
        );
        try {
          for (const suffix of [
            "",
            "-",
            `--${boundary.slice(0, -1)}`,
            `--${boundary}`,
            `--${boundary}-`,
            `--${boundary}\r`,
            `--${boundary}\r\n`,
          ]) {
            for (const url of ["/assets/upload", "/assets/upload/temporary"]) {
              const result = await app.inject({
                method: "POST",
                url,
                headers: {
                  cookie: authCookie,
                  "content-type": `multipart/form-data; boundary=${boundary}`,
                },
                payload: Readable.from(
                  (async function* () {
                    yield prefix;
                    yield Buffer.from(suffix);
                    await delay(10);
                  })(),
                ),
              });
              expect(
                result.statusCode,
                `${url}: ${JSON.stringify(suffix)}`,
              ).toBe(
                url.endsWith("temporary") &&
                  suffix.startsWith(`--${boundary}\r`)
                  ? 413
                  : 400,
              );
              if (result.statusCode === 400) {
                expect(result.json().message).toBe(
                  "Multipart body ended unexpectedly.",
                );
              }
              expect(await db.select().from(assetTable)).toHaveLength(0);
              expect(
                (await fs.readdir(uploadDir, { recursive: true })).sort(),
              ).toEqual(before);
            }
          }
          expect(permanent).not.toHaveBeenCalled();
          expect(temporary).not.toHaveBeenCalled();
        } finally {
          permanent.mockRestore();
          temporary.mockRestore();
        }
      },
    );

    it.each(["", "\r\n"])(
      "accepts complete closing boundaries with trailing %j across chunks",
      async (trailing) => {
        for (const url of ["/assets/upload", "/assets/upload/temporary"]) {
          const payload = buildMultipart(
            [
              {
                fieldName: "files",
                fileName: "complete.png",
                content: TINY_PNG,
                mimeType: "image/png",
              },
            ],
            boundary,
            [
              {
                name: "metadata",
                value: JSON.stringify([{ attachmentId: randomUUID() }]),
              },
            ],
          );
          const closing = Buffer.from(`--${boundary}`);
          const result = await app.inject({
            method: "POST",
            url,
            headers: {
              cookie: authCookie,
              "content-type": `multipart/form-data; boundary="${boundary}"`,
            },
            payload: Readable.from(
              (async function* () {
                yield payload.subarray(0, -`--${boundary}--\r\n`.length);
                // Split the boundary token across network chunks.
                for (const byte of closing) yield Buffer.from([byte]);
                yield Buffer.from(`--${trailing}`);
                await delay(10);
              })(),
            ),
          });
          expect(result.statusCode).toBe(201);
          const asset = result.json().assets[0];
          const [row] = await db
            .select()
            .from(assetTable)
            .where(eq(assetTable.id, asset.id));
          expect(
            await fs.readFile(path.join(uploadDir, row.storageKey)),
          ).toEqual(TINY_PNG);
        }
      },
    );

    it.each(["text/plain", "application/json"])(
      "rejects truncated %s metadata even when its retained prefix is valid JSON",
      async (contentType) => {
        const metadata = JSON.stringify([{ attachmentId: randomUUID() }]);
        const value =
          metadata.padEnd(1024 * 1024, " ") + "invalid trailing content";
        const payload = buildMultipart(
          [
            {
              fieldName: "files",
              fileName: "editor.png",
              content: TINY_PNG,
              mimeType: "image/png",
            },
          ],
          boundary,
          [{ name: "metadata", value, contentType }],
        );
        const result = await app.inject({
          method: "POST",
          url: "/assets/upload/temporary",
          headers: {
            cookie: authCookie,
            "content-type": `multipart/form-data; boundary=${boundary}`,
          },
          payload,
        });
        expect(result.statusCode).toBe(400);
        expect(await db.select().from(assetTable)).toHaveLength(0);
      },
    );

    it("rejects duplicate metadata even when Fastify parses one part as JSON", async () => {
      const id = randomUUID();
      const metadata = JSON.stringify([{ attachmentId: id }]);
      const payload = buildMultipart(
        [
          {
            fieldName: "files",
            fileName: "editor.png",
            content: TINY_PNG,
            mimeType: "image/png",
          },
        ],
        boundary,
        [
          { name: "metadata", value: metadata },
          {
            name: "metadata",
            value: metadata,
            contentType: "application/json",
          },
        ],
      );
      const result = await app.inject({
        method: "POST",
        url: "/assets/upload/temporary",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });
      expect(result.statusCode).toBe(413);
      expect(await db.select().from(assetTable)).toHaveLength(0);
    });

    it("limits temporary uploads to one metadata text field and rejects unexpected field names", async () => {
      const metadata = JSON.stringify([{ attachmentId: randomUUID() }]);
      const file = {
        fieldName: "files",
        fileName: "editor.png",
        content: TINY_PNG,
        mimeType: "image/png",
      };
      for (const [fields, status] of [
        [[{ name: "unexpected", value: metadata }], 400],
        [
          [
            { name: "metadata", value: metadata },
            { name: "unexpected", value: "x".repeat(1024 * 1024) },
          ],
          413,
        ],
        [
          [
            { name: "metadata", value: metadata },
            { name: "displayName", value: "shadow" },
          ],
          413,
        ],
      ] as const) {
        const result = await app.inject({
          method: "POST",
          url: "/assets/upload/temporary",
          headers: {
            cookie: authCookie,
            "content-type": `multipart/form-data; boundary=${boundary}`,
          },
          payload: buildMultipart([file], boundary, [...fields]),
        });
        expect(result.statusCode).toBe(status);
      }
      expect(await db.select().from(assetTable)).toHaveLength(0);
      expect((await upload(randomUUID())).statusCode).toBe(201);
    });

    it("bounds SVG nesting depth while allowing valid nested and sibling elements", async () => {
      const svg = (groups: number) =>
        Buffer.from(
          `<s:svg xmlns:s="http://www.w3.org/2000/svg" width="1" height="1">${"<s:g>".repeat(groups)}<s:rect width="1" height="1"/>${"</s:g>".repeat(groups)}${'<s:rect width="1" height="1"/>'.repeat(200)}</s:svg>`,
        );
      for (const groups of [127, 10000]) {
        expect(
          (
            await upload(randomUUID(), {
              mimeType: "image/svg+xml",
              content: svg(groups),
            })
          ).statusCode,
        ).toBe(400);
      }
      expect(await db.select().from(assetTable)).toHaveLength(0);
      expect(
        (
          await upload(randomUUID(), {
            mimeType: "image/svg+xml",
            content: svg(126),
          })
        ).statusCode,
      ).toBe(201);
    });

    it("rejects namespaced active SVG content and serves safe SVG under a sandbox policy", async () => {
      const namespace = "http://www.w3.org/2000/svg";
      for (const content of [
        `<svg xmlns="${namespace}" xmlns:s="${namespace}"><s:script>alert(1)</s:script></svg>`,
        `<svg xmlns="${namespace}" xmlns:s="${namespace}"><s:foreignObject><div xmlns="http://www.w3.org/1999/xhtml">active</div></s:foreignObject></svg>`,
        `<svg xmlns="${namespace}" xmlns:x="http://www.w3.org/1999/xlink"><rect x:href="&#x6a;avascript:alert(1)"/></svg>`,
        `<?xml-stylesheet href="https://example.test/active.css"?><svg xmlns="${namespace}"/>`,
      ]) {
        expect(
          (
            await upload(randomUUID(), {
              mimeType: "image/svg+xml",
              content: Buffer.from(content),
            })
          ).statusCode,
        ).toBe(400);
      }
      expect(await db.select().from(assetTable)).toHaveLength(0);
      const safe = Buffer.from(
        `<s:svg xmlns:s="${namespace}" width="1" height="1"><s:rect width="1" height="1" style="fill:red"/></s:svg>`,
      );
      const response = await upload(randomUUID(), {
        mimeType: "image/svg+xml",
        content: safe,
      });
      expect(response.statusCode).toBe(201);
      const asset = response.json().assets[0];
      expect(asset.url).toMatch(/\.svg$/);
      const navigation = await app.inject({
        method: "GET",
        url: asset.url,
        headers: {
          "sec-fetch-dest": "document",
          accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
      });
      expect(navigation.statusCode).toBe(200);
      expect(navigation.rawPayload).toEqual(safe);
      expect(navigation.headers["content-type"]).toContain("image/svg+xml");
      expect(navigation.headers["content-security-policy"]).toContain(
        "sandbox;",
      );
      expect(navigation.headers["content-security-policy"]).toContain(
        "default-src 'none'",
      );
      expect(navigation.headers["content-security-policy"]).not.toContain(
        "allow-scripts",
      );
      expect(navigation.headers["content-security-policy"]).not.toContain(
        "allow-same-origin",
      );
    });

    it("returns static URL, stable expiration, and hides temporary assets from management", async () => {
      const id = randomUUID();
      const res = await upload(id);
      expect(res.statusCode).toBe(201);
      const asset = res.json().assets[0];
      expect(asset).toMatchObject({
        attachmentId: id,
        retentionStatus: "temporary",
        mimeType: "image/png",
        width: 1,
        height: 1,
      });
      expect(Date.parse(asset.expiresAt) - Date.now()).toBeGreaterThan(
        72 * 3600 * 1000 - 3000,
      );
      const retry = await upload(id);
      expect(retry.json()).toEqual(res.json());
      expect((await upload(id.toUpperCase())).json().assets[0]).toMatchObject({
        id: asset.id,
        attachmentId: id.toUpperCase(),
        expiresAt: asset.expiresAt,
      });
      const rows = await db.select().from(assetTable);
      expect(rows).toHaveLength(1);
      expect(asset.url).toBe(`/uploads/${rows[0].storageKey}`);
      expect(
        (await app.inject({ method: "GET", url: asset.url })).rawPayload,
      ).toEqual(TINY_PNG);
      const permanent = await seedAsset({
        categoryId: asset.category.id,
        displayName: "editor",
      });
      for (const status of ["reserved", "deleting", "deleted"] as const)
        await seedAsset({
          retentionStatus: status,
          categoryId: asset.category.id,
          displayName: "editor",
        });
      const headers = { cookie: authCookie };
      const list = await app.inject({
        method: "GET",
        url: `/assets?categoryId=${asset.category.id}&q=editor&limit=1`,
        headers,
      });
      expect(list.json().meta.total).toBe(1);
      expect(list.json().data[0].id).toBe(permanent.id);
      for (const row of await db.select().from(assetTable)) {
        if (row.retentionStatus === "permanent") continue;
        expect(
          (
            await app.inject({
              method: "GET",
              url: `/assets/${row.id}`,
              headers,
            })
          ).statusCode,
        ).toBe(404);
        expect(
          (
            await app.inject({
              method: "PATCH",
              url: `/assets/${row.id}`,
              headers,
              payload: { displayName: "hidden" },
            })
          ).statusCode,
        ).toBe(404);
        expect(
          (
            await app.inject({
              method: "DELETE",
              url: `/assets/${row.id}`,
              headers,
            })
          ).statusCode,
        ).toBe(404);
        expect(
          (
            await app.inject({
              method: "PATCH",
              url: "/assets/bulk/category",
              headers,
              payload: { ids: [row.id], categoryId: asset.category.id },
            })
          ).statusCode,
        ).toBe(404);
        await app.inject({
          method: "DELETE",
          url: "/assets/bulk",
          headers,
          payload: { ids: [row.id] },
        });
        expect(
          (
            await db.select().from(assetTable).where(eq(assetTable.id, row.id))
          )[0].retentionStatus,
        ).toBe(row.retentionStatus);
      }
      expect((await upload(id)).json()).toEqual(res.json());
    });

    it("rejects key conflicts and expired/deleted retries, and scopes keys by administrator", async () => {
      const id = randomUUID();
      const first = (await upload(id)).json().assets[0];
      for (const options of [
        { metadata: [{ attachmentId: id, displayName: "different" }] },
        { content: Buffer.concat([TINY_PNG, Buffer.from("x")]) },
      ]) {
        const conflict = await upload(id, options);
        expect(conflict.statusCode).toBe(409);
        expect(conflict.json().code).toBe("ASSET_UPLOAD_KEY_CONFLICT");
      }
      await seedAdmin({ username: "another-admin" });
      const login = await app.inject({
        method: "POST",
        url: "/auth/admin/login",
        payload: { username: "another-admin", password: "Test12345!" },
      });
      const rawCookie = login.headers["set-cookie"]!;
      const cookie = (
        Array.isArray(rawCookie) ? rawCookie[0] : rawCookie
      ).split(";")[0];
      const second = (await upload(id, { cookie })).json().assets[0];
      expect(second.id).not.toBe(first.id);
      expect(second.url).not.toBe(first.url);
      await db
        .update(assetTable)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(assetTable.id, first.id));
      expect((await upload(id)).json().code).toBe("ASSET_UPLOAD_EXPIRED");
      for (const status of ["deleting", "deleted"] as const) {
        await db
          .update(assetTable)
          .set({ retentionStatus: status })
          .where(eq(assetTable.id, first.id));
        expect((await upload(id)).json().code).toBe("ASSET_UPLOAD_EXPIRED");
      }
      await db
        .update(assetTable)
        .set({ retentionStatus: "permanent", expiresAt: null })
        .where(eq(assetTable.id, second.id));
      expect((await upload(id, { cookie })).json().assets[0]).toMatchObject({
        id: second.id,
        retentionStatus: "permanent",
        expiresAt: null,
      });
      expect(
        (
          await app.inject({
            method: "DELETE",
            url: `/assets/${second.id}`,
            headers: { cookie },
          })
        ).statusCode,
      ).toBe(204);
      expect((await upload(id, { cookie })).json().code).toBe(
        "ASSET_UPLOAD_EXPIRED",
      );
    });

    it("serializes concurrent writes and returns a machine-readable in-progress conflict", async () => {
      const id = randomUUID();
      const write = FileStorageService.prototype.writePreparedFile;
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const spy = vi
        .spyOn(FileStorageService.prototype, "writePreparedFile")
        .mockImplementationOnce(async function (
          this: FileStorageService,
          key,
          bytes,
        ) {
          entered();
          await blocked;
          await write.call(this, key, bytes);
        });
      const first = upload(id);
      try {
        await started;
        const conflict = await upload(id);
        expect(conflict.statusCode).toBe(409);
        expect(conflict.json().code).toBe("ASSET_UPLOAD_IN_PROGRESS");
      } finally {
        release();
      }
      const response = await first;
      expect(response.statusCode).toBe(201);
      expect((await upload(id)).json()).toEqual(response.json());
      expect(await db.select().from(assetTable)).toHaveLength(1);
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockRestore();
    });

    it("retains deleting state when unlink synchronization fails and syncs already absent files on retry", async () => {
      const id = randomUUID();
      const response = await upload(id);
      const asset = response.json().assets[0];
      const [row] = await db
        .select()
        .from(assetTable)
        .where(eq(assetTable.id, asset.id));
      await db
        .update(assetTable)
        .set({ retentionStatus: "permanent", expiresAt: null })
        .where(eq(assetTable.id, asset.id));
      const open = fs.open;
      const spy = vi.spyOn(fs, "open");
      const failSync: typeof fs.open = async (...args) => {
        const handle = await open(...args);
        vi.spyOn(handle, "sync").mockRejectedValueOnce(
          new Error("unlink sync failed"),
        );
        return handle;
      };
      spy.mockImplementationOnce(failSync).mockImplementationOnce(failSync);
      try {
        const deleted = await app.inject({
          method: "DELETE",
          url: `/assets/${asset.id}`,
          headers: { cookie: authCookie },
        });
        expect(deleted.statusCode).toBe(204);
        const [pending] = await db
          .select()
          .from(assetTable)
          .where(eq(assetTable.id, asset.id));
        expect(pending.retentionStatus).toBe("deleting");
        await expect(
          fs.stat(path.join(uploadDir, row.storageKey)),
        ).rejects.toMatchObject({ code: "ENOENT" });
        expect((await upload(id)).json().code).toBe("ASSET_UPLOAD_EXPIRED");
        const storage = new FileStorageService();
        await expect(storage.deleteFile(row.storageKey)).rejects.toThrow(
          "unlink sync failed",
        );
        // An already absent file is only considered removed after the parent sync succeeds.
        await expect(
          storage.deleteFile(row.storageKey),
        ).resolves.toBeUndefined();
        expect(spy).toHaveBeenCalledTimes(3);
      } finally {
        spy.mockRestore();
      }
    });

    it("batch-deletes permanent assets and retains all failed deletions for cleanup", async () => {
      const ids = [randomUUID(), randomUUID(), randomUUID()];
      const [first, failed, temporary] = await Promise.all(
        ids.map(async (id) => (await upload(id)).json().assets[0]),
      );
      const legacy = await seedAsset();
      const permanentUpload = await app.inject({
        method: "POST",
        url: "/assets/upload",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload: buildMultipart(
          [0, 1].map((index) => ({
            fieldName: "files",
            fileName: `ordinary-${index}.png`,
            content: TINY_PNG,
            mimeType: "image/png",
          })),
          boundary,
        ),
      });
      expect(permanentUpload.statusCode).toBe(201);
      const [ordinary, failedOrdinary] = permanentUpload.json().assets;
      for (const asset of [first, failed]) {
        await db
          .update(assetTable)
          .set({ retentionStatus: "permanent", expiresAt: null })
          .where(eq(assetTable.id, asset.id));
      }
      const remove = FileStorageService.prototype.deleteFile;
      const spy = vi
        .spyOn(FileStorageService.prototype, "deleteFile")
        .mockImplementation(async function (this: FileStorageService, key) {
          if ([failed.url, failedOrdinary.url].includes(`/uploads/${key}`))
            throw new Error("delete failed");
          await remove.call(this, key);
        });
      try {
        const result = await app.inject({
          method: "DELETE",
          url: "/assets/bulk",
          headers: { cookie: authCookie },
          payload: {
            ids: [
              first.id,
              failed.id,
              temporary.id,
              legacy.id,
              ordinary.id,
              failedOrdinary.id,
            ],
          },
        });
        expect(result.statusCode).toBe(204);
        const rows = await db.select().from(assetTable);
        expect(rows.find((row) => row.id === first.id)?.retentionStatus).toBe(
          "deleted",
        );
        expect(rows.find((row) => row.id === failed.id)?.retentionStatus).toBe(
          "deleting",
        );
        expect(
          rows.find((row) => row.id === temporary.id)?.retentionStatus,
        ).toBe("temporary");
        expect(rows.find((row) => row.id === legacy.id)).toBeUndefined();
        expect(rows.find((row) => row.id === ordinary.id)).toBeUndefined();
        const pendingOrdinary = rows.find(
          (row) => row.id === failedOrdinary.id,
        );
        expect(pendingOrdinary).toMatchObject({
          retentionStatus: "deleting",
          attachmentId: null,
        });
        expect(`/uploads/${pendingOrdinary!.storageKey}`).toBe(
          failedOrdinary.url,
        );
        expect(
          (await app.inject({ method: "GET", url: failedOrdinary.url }))
            .rawPayload,
        ).toEqual(TINY_PNG);
        expect(
          (
            await app.inject({
              method: "GET",
              url: `/assets/${failedOrdinary.id}`,
              headers: { cookie: authCookie },
            })
          ).statusCode,
        ).toBe(404);
        expect(
          (await app.inject({ method: "GET", url: ordinary.url })).statusCode,
        ).toBe(404);
        expect((await upload(ids[0])).json().code).toBe("ASSET_UPLOAD_EXPIRED");
        expect((await upload(ids[1])).json().code).toBe("ASSET_UPLOAD_EXPIRED");
      } finally {
        spy.mockRestore();
      }
    });

    it("deduplicates simultaneous first requests before waiting on the writer lock", async () => {
      const id = randomUUID();
      const service = AssetService.prototype as unknown as {
        getDefaultCategoryId(key: string): Promise<number>;
      };
      const getDefaultCategory = service.getDefaultCategoryId;
      let bothMissed!: () => void;
      const missed = new Promise<void>((resolve) => {
        bothMissed = resolve;
      });
      let releaseFirst!: () => void;
      let releaseSecond!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const secondGate = new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });
      let firstMissed!: () => void;
      const firstLookup = new Promise<void>((resolve) => {
        firstMissed = resolve;
      });
      const categorySpy = vi
        .spyOn(service, "getDefaultCategoryId")
        .mockImplementationOnce(async function (this: typeof service, key) {
          firstMissed();
          await firstGate;
          return getDefaultCategory.call(this, key);
        })
        .mockImplementationOnce(async function (this: typeof service, key) {
          bothMissed();
          await secondGate;
          return getDefaultCategory.call(this, key);
        });
      const write = FileStorageService.prototype.writePreparedFile;
      let writerEntered!: () => void;
      let releaseWriter!: () => void;
      const writerStarted = new Promise<void>((resolve) => {
        writerEntered = resolve;
      });
      const writerGate = new Promise<void>((resolve) => {
        releaseWriter = resolve;
      });
      const writeSpy = vi
        .spyOn(FileStorageService.prototype, "writePreparedFile")
        .mockImplementationOnce(async function (
          this: FileStorageService,
          key,
          bytes,
        ) {
          writerEntered();
          await writerGate;
          await write.call(this, key, bytes);
        });
      const first = upload(id);
      await firstLookup;
      const second = upload(id);
      try {
        await missed;
        releaseFirst();
        await writerStarted;
        releaseSecond();
        const result = await Promise.race([
          second,
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error("Second request blocked on reservation")),
              1500,
            ),
          ),
        ]);
        expect(result.statusCode).toBe(409);
        expect(result.json().code).toBe("ASSET_UPLOAD_IN_PROGRESS");
        // An unrelated new attachment can reserve and finish while the first writer is locked.
        expect((await upload(randomUUID())).statusCode).toBe(201);
      } finally {
        releaseFirst();
        releaseSecond();
        releaseWriter();
        await Promise.allSettled([first, second]);
        categorySpy.mockRestore();
        writeSpy.mockRestore();
      }
      const response = await first;
      expect(response.statusCode).toBe(201);
      const retry = await upload(id);
      expect(retry.json()).toEqual(response.json());
      const rows = await db
        .select()
        .from(assetTable)
        .where(eq(assetTable.attachmentId, id));
      expect(rows).toHaveLength(1);
      expect(
        await fs.readFile(path.join(uploadDir, rows[0].storageKey)),
      ).toEqual(TINY_PNG);
    });

    it("keeps a completed temporary attachment when the HTTP client cancels", async () => {
      const url = await app.listen({ host: "127.0.0.1", port: 0 });
      const id = randomUUID();
      const write = FileStorageService.prototype.writePreparedFile;
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const spy = vi
        .spyOn(FileStorageService.prototype, "writePreparedFile")
        .mockImplementationOnce(async function (
          this: FileStorageService,
          key,
          bytes,
        ) {
          await write.call(this, key, bytes);
          entered();
          await blocked;
        });
      const controller = new AbortController();
      const payload = buildMultipart(
        [
          {
            fieldName: "files",
            fileName: "editor.png",
            content: TINY_PNG,
            mimeType: "image/png",
          },
        ],
        boundary,
        [{ name: "metadata", value: JSON.stringify([{ attachmentId: id }]) }],
      );
      const request = fetch(`${url}/assets/upload/temporary`, {
        method: "POST",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        body: payload,
        signal: controller.signal,
      });
      try {
        await started;
        controller.abort();
        await expect(request).rejects.toMatchObject({ name: "AbortError" });
      } finally {
        release();
        spy.mockRestore();
      }
      await vi.waitFor(async () => {
        const [asset] = await db.select().from(assetTable);
        expect(asset.retentionStatus).toBe("temporary");
        expect(asset.expiresAt).not.toBeNull();
      });
      const [asset] = await db.select().from(assetTable);
      const retry = await upload(id);
      expect(retry.json().assets[0]).toMatchObject({
        id: asset.id,
        expiresAt: asset.expiresAt!.toISOString(),
      });
    });

    it("preserves reservation and completion across database transaction failures", async () => {
      const id = randomUUID();
      const transaction = db.transaction.bind(db);
      const spy = vi
        .spyOn(db, "transaction")
        .mockRejectedValueOnce(new Error("reservation failed"));
      try {
        expect((await upload(id)).statusCode).toBe(500);
        expect(await db.select().from(assetTable)).toHaveLength(0);
        spy
          .mockImplementationOnce(transaction)
          .mockImplementationOnce(async (callback, config) =>
            transaction(async (tx) => {
              await callback(tx);
              throw new Error("finalization rolled back");
            }, config),
          );
        expect((await upload(id)).statusCode).toBe(500);
        const [reserved] = await db.select().from(assetTable);
        expect(reserved.retentionStatus).toBe("reserved");
        expect(
          await fs.readFile(path.join(uploadDir, reserved.storageKey)),
        ).toEqual(TINY_PNG);
        spy.mockImplementationOnce(async (callback, config) => {
          await transaction(callback, config);
          throw new Error("commit acknowledgement lost");
        });
        expect((await upload(id)).statusCode).toBe(500);
        const [completed] = await db.select().from(assetTable);
        expect(completed.retentionStatus).toBe("temporary");
        expect((await upload(id)).json().assets[0]).toMatchObject({
          id: completed.id,
          expiresAt: completed.expiresAt!.toISOString(),
        });
        expect(await db.select().from(assetTable)).toHaveLength(1);
      } finally {
        spy.mockRestore();
      }
    });

    it("never publishes unsynchronized staging files, including on retry", async () => {
      const id = randomUUID();
      const open = fs.open;
      const spy = vi.spyOn(fs, "open");
      const failSync: typeof fs.open = async (...args) => {
        const handle = await open(...args);
        vi.spyOn(handle, "sync").mockRejectedValueOnce(
          new Error("sync failed"),
        );
        return handle;
      };
      spy.mockImplementationOnce(failSync).mockImplementationOnce(failSync);
      try {
        expect((await upload(id)).statusCode).toBe(500);
        const [reserved] = await db.select().from(assetTable);
        expect(reserved.retentionStatus).toBe("reserved");
        await expect(
          fs.stat(path.join(uploadDir, reserved.storageKey)),
        ).rejects.toMatchObject({ code: "ENOENT" });
        expect((await upload(id)).statusCode).toBe(500);
        const [stillReserved] = await db.select().from(assetTable);
        expect(stillReserved.retentionStatus).toBe("reserved");
        expect(stillReserved.expiresAt).toBeNull();
        const recovered = await upload(id);
        expect(recovered.statusCode).toBe(201);
        expect(recovered.json().assets[0]).toMatchObject({
          id: reserved.id,
          retentionStatus: "temporary",
        });
      } finally {
        spy.mockRestore();
      }
    });

    it("a stale writer cannot truncate an attachment completed by a retry", async () => {
      const id = randomUUID();
      const writeSpy = vi
        .spyOn(FileStorageService.prototype, "writePreparedFile")
        .mockRejectedValueOnce(new Error("connection lost before writing"));
      try {
        expect((await upload(id)).statusCode).toBe(500);
      } finally {
        writeSpy.mockRestore();
      }
      const [reserved] = await db.select().from(assetTable);
      const filePath = path.join(uploadDir, reserved.storageKey);
      const dir = path.dirname(filePath);
      await fs.mkdir(dir, { recursive: true });
      const stagingDirectory = path.join(
        dir,
        `.${createHash("sha256").update(reserved.storageKey).digest("hex")}.upload`,
      );
      await fs.mkdir(stagingDirectory);
      const abandoned = path.join(stagingDirectory, `${randomUUID()}.upload`);
      await fs.writeFile(abandoned, TINY_PNG.subarray(0, 7));
      expect(
        (
          await app.inject({
            method: "GET",
            url: `/uploads/${path.relative(uploadDir, abandoned)}`,
          })
        ).statusCode,
      ).toBe(404);
      let observed!: () => void;
      let resume!: () => void;
      const observedMissing = new Promise<void>((resolve) => {
        observed = resolve;
      });
      const resumeWriting = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const readSpy = vi
        .spyOn(fs, "readFile")
        .mockImplementationOnce(async () => {
          observed();
          await resumeWriting;
          throw Object.assign(
            new Error("observed missing file before lock loss"),
            { code: "ENOENT" },
          );
        });
      // This writer represents I/O still running after its database connection and row lock are gone.
      const stale = new FileStorageService()
        .writePreparedFile(reserved.storageKey, TINY_PNG)
        .catch((error) => error);
      const open = fs.open;
      const openSpy = vi.spyOn(fs, "open");
      try {
        await observedMissing;
        await expect(fs.stat(abandoned)).rejects.toMatchObject({
          code: "ENOENT",
        });
        const retry = await upload(id);
        expect(retry.statusCode).toBe(201);
        openSpy.mockImplementationOnce(async (...args) => {
          const handle = await open(...args);
          const writeFile = handle.writeFile.bind(handle);
          vi.spyOn(handle, "writeFile").mockImplementationOnce(async () => {
            await writeFile(TINY_PNG.subarray(0, 4));
            const stagedUrl = `/uploads/${path.relative(uploadDir, String(args[0]))}`;
            expect(
              (await app.inject({ method: "GET", url: stagedUrl })).statusCode,
            ).toBe(404);
            throw new Error("stale writer failed");
          });
          return handle;
        });
        resume();
        expect(await stale).toMatchObject({ message: "stale writer failed" });
        expect(await fs.readFile(filePath)).toEqual(TINY_PNG);
        await expect(fs.stat(stagingDirectory)).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect((await upload(id)).json()).toEqual(retry.json());
      } finally {
        resume();
        await stale;
        readSpy.mockRestore();
        openSpy.mockRestore();
      }
    });

    it("cleans staging files for a known key without scanning the monthly directory or affecting other files", async () => {
      const id = randomUUID();
      expect((await upload(id)).statusCode).toBe(201);
      const [asset] = await db.select().from(assetTable);
      const filePath = path.join(uploadDir, asset.storageKey);
      const directory = path.dirname(filePath);
      const stagingDirectory = path.join(
        directory,
        `.${createHash("sha256").update(asset.storageKey).digest("hex")}.upload`,
      );
      const otherDirectory = path.join(
        directory,
        `.${createHash("sha256").update("other-key").digest("hex")}.upload`,
      );
      await fs.mkdir(stagingDirectory);
      await fs.mkdir(otherDirectory);
      const abandoned = path.join(stagingDirectory, `${randomUUID()}.upload`);
      const unrelated = path.join(otherDirectory, `${randomUUID()}.upload`);
      await fs.writeFile(abandoned, TINY_PNG);
      await fs.writeFile(unrelated, TINY_PNG);
      const read = vi.spyOn(fs, "readdir");
      try {
        await new FileStorageService().deleteStagedFiles(asset.storageKey);
        expect(read).toHaveBeenCalledTimes(1);
        expect(read).toHaveBeenCalledWith(stagingDirectory);
      } finally {
        read.mockRestore();
      }
      expect(await fs.readFile(filePath)).toEqual(TINY_PNG);
      expect(await fs.readFile(unrelated)).toEqual(TINY_PNG);
      await expect(fs.stat(stagingDirectory)).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("keeps a reservation until the containing date directories are synchronized", async () => {
      const id = randomUUID();
      const open = fs.open;
      let failDirectorySync = true;
      const synced: string[] = [];
      const spy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (args[1] === "r") {
          synced.push(String(args[0]));
          if (failDirectorySync) {
            vi.spyOn(handle, "sync").mockRejectedValueOnce(
              new Error("directory sync failed"),
            );
          }
        }
        return handle;
      });
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          expect((await upload(id)).statusCode).toBe(500);
          const [reserved] = await db.select().from(assetTable);
          expect(reserved.retentionStatus).toBe("reserved");
          expect(reserved.expiresAt).toBeNull();
          expect(
            await fs.readFile(path.join(uploadDir, reserved.storageKey)),
          ).toEqual(TINY_PNG);
        }
        const [reserved] = await db.select().from(assetTable);
        synced.length = 0;
        failDirectorySync = false;
        expect((await upload(id)).statusCode).toBe(201);
        const month = path.dirname(path.join(uploadDir, reserved.storageKey));
        expect(synced).toEqual([month, path.dirname(month), uploadDir]);
      } finally {
        spy.mockRestore();
      }
    });

    it("recovers a reservation after write failure and a completed file after interrupted finalization", async () => {
      const id = randomUUID();
      const write = FileStorageService.prototype.writePreparedFile;
      const spy = vi
        .spyOn(FileStorageService.prototype, "writePreparedFile")
        .mockRejectedValueOnce(new Error("write failed"));
      expect((await upload(id)).statusCode).toBe(500);
      const [reserved] = await db.select().from(assetTable);
      expect(reserved.retentionStatus).toBe("reserved");
      expect(reserved.expiresAt).toBeNull();
      spy.mockImplementationOnce(async function (
        this: FileStorageService,
        key,
        bytes,
      ) {
        await write.call(this, key, bytes);
        throw new Error("interrupted after writing file");
      });
      expect((await upload(id)).statusCode).toBe(500);
      expect(
        await fs.readFile(path.join(uploadDir, reserved.storageKey)),
      ).toEqual(TINY_PNG);
      const response = await upload(id);
      expect(response.statusCode).toBe(201);
      expect(response.json().assets[0]).toMatchObject({
        id: reserved.id,
        url: `/uploads/${reserved.storageKey}`,
        retentionStatus: "temporary",
      });
      expect(await db.select().from(assetTable)).toHaveLength(1);
      spy.mockRestore();
    });
  });

  // ===== GET /assets =====

  describe("GET /assets", () => {
    it("인증 없이 → 403", async () => {
      const res = await app.inject({ method: "GET", url: "/assets" });
      expect(res.statusCode).toBe(403);
    });

    it("빈 목록 → 200 + data[]", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/assets",
        headers: { cookie: authCookie },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data).toEqual([]);
      expect(body.meta.total).toBe(0);
    });

    it("페이지네이션 meta 검증", async () => {
      await Promise.all([seedAsset(), seedAsset(), seedAsset()]);

      const res = await app.inject({
        method: "GET",
        url: "/assets?page=1&limit=2",
        headers: { cookie: authCookie },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data).toHaveLength(2);
      expect(body.meta).toMatchObject({
        page: 1,
        limit: 2,
        total: 3,
        totalPages: 2,
      });
    });

    it("categoryId와 q로 목록 필터링", async () => {
      const thumbnail = await seedAssetCategory({
        name: "Thumbnails",
        key: "thumbnail-test",
        isProtected: true,
      });
      const article = await seedAssetCategory({ name: "Article Images" });
      await seedAsset({
        categoryId: thumbnail.id,
        displayName: "Hero Thumbnail",
        storageKey: "2026/01/hero-thumb.png",
      });
      await seedAsset({
        categoryId: article.id,
        displayName: "본문 이미지",
        storageKey: "2026/01/body-image.png",
      });

      const res = await app.inject({
        method: "GET",
        url: `/assets?categoryId=${thumbnail.id}&q=Hero`,
        headers: { cookie: authCookie },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0]).toMatchObject({
        displayName: "Hero Thumbnail",
        category: { id: thumbnail.id, name: "Thumbnails" },
      });
    });
  });

  // ===== /assets/categories =====

  describe("/assets/categories", () => {
    it("기본 보호 카테고리 3개를 보장한다", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/assets/categories",
        headers: { cookie: authCookie },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            key: "thumbnail",
            name: "썸네일",
            isProtected: true,
          }),
          expect.objectContaining({
            key: "default",
            name: "기본",
            isProtected: true,
          }),
          expect.objectContaining({
            key: "uncategorized",
            name: "미분류",
            isProtected: true,
          }),
        ]),
      );
    });

    it("사용자 카테고리 생성/수정 → 201/200", async () => {
      const createRes = await app.inject({
        method: "POST",
        url: "/assets/categories",
        headers: { cookie: authCookie },
        payload: { name: "본문" },
      });

      expect(createRes.statusCode).toBe(201);
      const created = createRes.json();
      expect(created).toMatchObject({
        key: null,
        name: "본문",
        isProtected: false,
      });

      const updateRes = await app.inject({
        method: "PATCH",
        url: `/assets/categories/${created.id}`,
        headers: { cookie: authCookie },
        payload: { name: "본문 이미지", sortOrder: 10 },
      });

      expect(updateRes.statusCode).toBe(200);
      expect(updateRes.json()).toMatchObject({
        id: created.id,
        name: "본문 이미지",
        sortOrder: 10,
      });
    });

    it("보호 카테고리는 삭제할 수 없다", async () => {
      const listRes = await app.inject({
        method: "GET",
        url: "/assets/categories",
        headers: { cookie: authCookie },
      });
      const thumbnail = listRes
        .json()
        .data.find((category: { key: string }) => category.key === "thumbnail");

      const res = await app.inject({
        method: "DELETE",
        url: `/assets/categories/${thumbnail.id}`,
        headers: { cookie: authCookie },
      });

      expect(res.statusCode).toBe(400);
    });

    it("사용자 카테고리 삭제 시 연결 에셋은 미분류로 이동한다", async () => {
      const category = await seedAssetCategory({ name: "Delete Me" });
      const asset = await seedAsset({ categoryId: category.id });

      const res = await app.inject({
        method: "DELETE",
        url: `/assets/categories/${category.id}`,
        headers: { cookie: authCookie },
      });

      expect(res.statusCode).toBe(204);

      const assetRes = await app.inject({
        method: "GET",
        url: `/assets/${asset.id}`,
        headers: { cookie: authCookie },
      });
      expect(assetRes.statusCode).toBe(200);
      expect(assetRes.json().category).toMatchObject({
        key: "uncategorized",
        name: "미분류",
      });
    });
  });

  // ===== POST /assets/upload =====

  describe("POST /assets/upload", () => {
    afterEach(async () => {
      // 업로드된 파일 정리
      const uploadDir = getUploadDir();
      try {
        await fs.rm(uploadDir, { recursive: true, force: true });
      } catch {
        // 무시
      }
    });

    it("route에 CSRF onRequest hook 등록", () => {
      const routes = app.printRoutes({
        commonPrefix: false,
        includeHooks: true,
        method: "POST",
      });

      expectRouteHasOnRequestHook(routes, "/assets/upload", "POST");
    });

    it("인증 없이 → 403", async () => {
      const boundary = "testboundary";
      const payload = buildMultipart(
        [
          {
            fieldName: "files",
            fileName: "a.png",
            content: TINY_PNG,
            mimeType: "image/png",
          },
        ],
        boundary,
      );
      const res = await app.inject({
        method: "POST",
        url: "/assets/upload",
        headers: {
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });
      expect(res.statusCode).toBe(403);
    });

    it("generates a short MIME-based storage name even when the client extension is oversized", async () => {
      const boundary = "long-extension-boundary";
      const oversized = `photo.${"x".repeat(220)}`;
      const payload = buildMultipart(
        [
          {
            fieldName: "files",
            fileName: oversized,
            content: TINY_PNG,
            mimeType: "image/png",
          },
        ],
        boundary,
      );
      const response = await app.inject({
        method: "POST",
        url: "/assets/upload",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });
      expect(response.statusCode).toBe(201);
      const [asset] = await db.select().from(assetTable);
      expect(asset.retentionStatus).toBe("permanent");
      expect(asset.storageKey).toMatch(/^\d{4}\/\d{2}\/[0-9a-f-]{36}\.png$/);
      expect(Buffer.byteLength(path.basename(asset.storageKey))).toBe(40);
      expect(response.json().assets[0].url).toBe(
        `/uploads/${asset.storageKey}`,
      );
      expect(await fs.readFile(path.join(uploadDir, asset.storageKey))).toEqual(
        TINY_PNG,
      );
      expect(await db.select().from(assetTable)).toHaveLength(1);
      const invalid = await app.inject({
        method: "POST",
        url: "/assets/upload",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload: buildMultipart(
          [
            {
              fieldName: "files",
              fileName: oversized,
              content: Buffer.from("invalid PNG"),
              mimeType: "image/png",
            },
          ],
          boundary,
        ),
      });
      expect(invalid.statusCode).toBe(400);
      expect(await db.select().from(assetTable)).toEqual([asset]);
    });

    it.each(["file", "directory"])(
      "cleans up permanent upload on %s synchronization failure",
      async (kind) => {
        await fs.mkdir(uploadDir, { recursive: true });
        const filesBefore = (
          await fs.readdir(uploadDir, { recursive: true, withFileTypes: true })
        )
          .filter((entry) => entry.isFile())
          .map((entry) => entry.name)
          .sort();
        const open = fs.open;
        let syncFailed = false;
        const spy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
          const handle = await open(...args);
          if (!syncFailed && (args[1] === "r") === (kind === "directory")) {
            syncFailed = true;
            vi.spyOn(handle, "sync").mockRejectedValueOnce(
              new Error("permanent sync failed"),
            );
          }
          return handle;
        });
        try {
          const boundary = "permanent-sync-boundary";
          const response = await app.inject({
            method: "POST",
            url: "/assets/upload",
            headers: {
              cookie: authCookie,
              "content-type": `multipart/form-data; boundary=${boundary}`,
            },
            payload: buildMultipart(
              [
                {
                  fieldName: "files",
                  fileName: "test.png",
                  content: TINY_PNG,
                  mimeType: "image/png",
                },
              ],
              boundary,
            ),
          });
          expect(response.statusCode).toBe(500);
          expect(await db.select().from(assetTable)).toHaveLength(0);
          const filesAfter = (
            await fs.readdir(uploadDir, {
              recursive: true,
              withFileTypes: true,
            })
          )
            .filter((entry) => entry.isFile())
            .map((entry) => entry.name)
            .sort();
          expect(filesAfter).toEqual(filesBefore);
        } finally {
          spy.mockRestore();
        }
      },
    );

    it("records a permanent reservation before staging and retains it when interrupted cleanup is unavailable", async () => {
      let stagingPath = "";
      const writeSpy = vi
        .spyOn(FileStorageService.prototype, "writePreparedFile")
        .mockImplementationOnce(async function (
          this: FileStorageService,
          key,
          bytes,
        ) {
          const [reserved] = await db
            .select()
            .from(assetTable)
            .where(eq(assetTable.storageKey, key));
          expect(reserved).toMatchObject({
            retentionStatus: "reserved",
            attachmentId: null,
            expiresAt: null,
          });
          const directory = path.join(
            path.dirname(this.getFilePath(key)),
            `.${createHash("sha256").update(key).digest("hex")}.upload`,
          );
          await fs.mkdir(directory, { recursive: true });
          stagingPath = path.join(directory, `${randomUUID()}.upload`);
          await fs.writeFile(stagingPath, bytes.subarray(0, 4));
          throw new Error("interrupted before rename");
        });
      const updateSpy = vi.spyOn(db, "update").mockImplementationOnce(() => {
        throw new Error("cleanup DB unavailable");
      });
      try {
        const boundary = "permanent-interrupted-boundary";
        const result = await app.inject({
          method: "POST",
          url: "/assets/upload",
          headers: {
            cookie: authCookie,
            "content-type": `multipart/form-data; boundary=${boundary}`,
          },
          payload: buildMultipart(
            [
              {
                fieldName: "files",
                fileName: "interrupted.png",
                content: TINY_PNG,
                mimeType: "image/png",
              },
            ],
            boundary,
          ),
        });
        expect(result.statusCode).toBe(500);
        const [reserved] = await db.select().from(assetTable);
        expect(reserved).toMatchObject({
          retentionStatus: "reserved",
          attachmentId: null,
          expiresAt: null,
        });
        expect(await fs.readFile(stagingPath)).toEqual(TINY_PNG.subarray(0, 4));
        expect(
          (
            await app.inject({
              method: "GET",
              url: "/assets",
              headers: { cookie: authCookie },
            })
          ).json().meta.total,
        ).toBe(0);
        await new FileStorageService().deleteFile(reserved.storageKey);
        await expect(fs.stat(stagingPath)).rejects.toMatchObject({
          code: "ENOENT",
        });
      } finally {
        writeSpy.mockRestore();
        updateSpy.mockRestore();
      }
    });

    it("retains the storage key when compensation for a partially failed permanent batch cannot remove its file", async () => {
      let deletingAsset: typeof assetTable.$inferSelect | undefined;
      const spy = vi
        .spyOn(FileStorageService.prototype, "deleteFile")
        .mockImplementationOnce(async (key) => {
          [deletingAsset] = await db
            .select()
            .from(assetTable)
            .where(eq(assetTable.storageKey, key));
          throw Object.assign(new Error("file removal failed"), {
            code: "EACCES",
          });
        });
      try {
        const boundary = "permanent-batch-cleanup-boundary";
        const response = await app.inject({
          method: "POST",
          url: "/assets/upload",
          headers: {
            cookie: authCookie,
            "content-type": `multipart/form-data; boundary=${boundary}`,
          },
          payload: buildMultipart(
            [
              {
                fieldName: "files",
                fileName: "valid.png",
                content: TINY_PNG,
                mimeType: "image/png",
              },
              {
                fieldName: "files",
                fileName: "invalid.png",
                content: Buffer.from("invalid PNG"),
                mimeType: "image/png",
              },
            ],
            boundary,
          ),
        });
        expect(response.statusCode).toBe(400);
        expect(deletingAsset).toMatchObject({
          retentionStatus: "deleting",
          attachmentId: null,
        });
        expect(await db.select().from(assetTable)).toEqual([deletingAsset]);
        expect(
          await fs.readFile(path.join(uploadDir, deletingAsset!.storageKey)),
        ).toEqual(TINY_PNG);
        const list = await app.inject({
          method: "GET",
          url: "/assets",
          headers: { cookie: authCookie },
        });
        expect(list.json().meta.total).toBe(0);
      } finally {
        spy.mockRestore();
      }
    });

    it("retains a directly uploaded permanent asset when single deletion cannot confirm directory sync", async () => {
      const boundary = "permanent-delete-boundary";
      const uploadResponse = await app.inject({
        method: "POST",
        url: "/assets/upload",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload: buildMultipart(
          [
            {
              fieldName: "files",
              fileName: "direct.png",
              content: TINY_PNG,
              mimeType: "image/png",
            },
          ],
          boundary,
        ),
      });
      expect(uploadResponse.statusCode).toBe(201);
      const asset = uploadResponse.json().assets[0];
      const open = fs.open;
      const spy = vi
        .spyOn(fs, "open")
        .mockImplementationOnce(async (...args) => {
          const handle = await open(...args);
          vi.spyOn(handle, "sync").mockRejectedValueOnce(
            new Error("unlink sync failed"),
          );
          return handle;
        });
      try {
        const response = await app.inject({
          method: "DELETE",
          url: `/assets/${asset.id}`,
          headers: { cookie: authCookie },
        });
        expect(response.statusCode).toBe(204);
        const [pending] = await db
          .select()
          .from(assetTable)
          .where(eq(assetTable.id, asset.id));
        expect(pending).toMatchObject({
          retentionStatus: "deleting",
          attachmentId: null,
        });
        expect(asset.url).toBe(`/uploads/${pending.storageKey}`);
        await expect(
          fs.stat(path.join(uploadDir, pending.storageKey)),
        ).rejects.toMatchObject({ code: "ENOENT" });
        expect(
          (
            await app.inject({
              method: "GET",
              url: "/assets",
              headers: { cookie: authCookie },
            })
          ).json().meta.total,
        ).toBe(0);
        await expect(
          new FileStorageService().deleteFile(pending.storageKey),
        ).resolves.toBeUndefined();
      } finally {
        spy.mockRestore();
      }
    });

    it("PNG 업로드 → 201 + width/height 추출", async () => {
      const boundary = "testboundary";
      const payload = buildMultipart(
        [
          {
            fieldName: "files",
            fileName: "test.png",
            content: TINY_PNG,
            mimeType: "image/png",
          },
        ],
        boundary,
      );
      const res = await app.inject({
        method: "POST",
        url: "/assets/upload",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.assets).toHaveLength(1);
      const asset = body.assets[0];
      expect(asset.mimeType).toBe("image/png");
      expect(asset.url).toMatch(/^\/uploads\/\d{4}\/\d{2}\//);
      expect(asset.width).toBe(1);
      expect(asset.height).toBe(1);
      expect(asset.displayName).toBeNull();
      expect(asset.category).toMatchObject({ key: "default", name: "기본" });
    });

    it("PNG 5개 업로드 → 201 + assets 5개", async () => {
      const boundary = "testboundary";
      const payload = buildMultipart(
        Array.from({ length: 5 }, (_, index) => ({
          fieldName: "files",
          fileName: `image-${index}.png`,
          content: TINY_PNG,
          mimeType: "image/png",
        })),
        boundary,
      );
      const res = await app.inject({
        method: "POST",
        url: "/assets/upload",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });

      expect(res.statusCode).toBe(201);
      expect(res.json().assets).toHaveLength(5);
    });

    it("PNG 6개 업로드 → 413 + 최대 5개 안내 및 저장 없음", async () => {
      const boundary = "testboundary";
      const payload = buildMultipart(
        Array.from({ length: 6 }, (_, index) => ({
          fieldName: "files",
          fileName: `image-${index}.png`,
          content: TINY_PNG,
          mimeType: "image/png",
        })),
        boundary,
      );
      const uploadDir = getUploadDir();
      await fs.mkdir(uploadDir, { recursive: true });
      const filesBefore = await fs.readdir(uploadDir, { recursive: true });
      const uploadSpy = vi.spyOn(AssetService.prototype, "uploadAssets");
      const saveSpy = vi.spyOn(
        FileStorageService.prototype,
        "writePreparedFile",
      );

      try {
        const res = await app.inject({
          method: "POST",
          url: "/assets/upload",
          headers: {
            cookie: authCookie,
            "content-type": `multipart/form-data; boundary=${boundary}`,
          },
          payload,
        });

        expect(res.statusCode).toBe(413);
        expect(res.json()).toEqual({
          statusCode: 413,
          error: "HttpError",
          message: "파일 수가 제한을 초과했습니다. 최대 5개",
        });
        expect(uploadSpy).not.toHaveBeenCalled();
        expect(saveSpy).not.toHaveBeenCalled();

        const listRes = await app.inject({
          method: "GET",
          url: "/assets",
          headers: { cookie: authCookie },
        });
        expect(listRes.statusCode).toBe(200);
        expect(listRes.json().meta.total).toBe(0);
        expect(await fs.readdir(uploadDir, { recursive: true })).toEqual(
          filesBefore,
        );
      } finally {
        uploadSpy.mockRestore();
        saveSpy.mockRestore();
      }
    });

    it("파일별 displayName/categoryId 메타데이터를 저장한다", async () => {
      const category = await seedAssetCategory({ name: "Upload Target" });
      const boundary = "testboundary";
      const payload = buildMultipart(
        [
          {
            fieldName: "files",
            fileName: "named.png",
            content: TINY_PNG,
            mimeType: "image/png",
          },
        ],
        boundary,
        [
          {
            name: "metadata",
            value: JSON.stringify([
              { displayName: "대표 이미지", categoryId: category.id },
            ]),
          },
        ],
      );
      const res = await app.inject({
        method: "POST",
        url: "/assets/upload",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });

      expect(res.statusCode).toBe(201);
      const asset = res.json().assets[0];
      expect(asset).toMatchObject({
        displayName: "대표 이미지",
        category: { id: category.id, name: "Upload Target" },
      });
    });

    it("displayName이 200자를 초과하면 업로드를 거부한다", async () => {
      const boundary = "testboundary";
      const payload = buildMultipart(
        [
          {
            fieldName: "files",
            fileName: "too-long-name.png",
            content: TINY_PNG,
            mimeType: "image/png",
          },
        ],
        boundary,
        [{ name: "displayName", value: "a".repeat(201) }],
      );
      const res = await app.inject({
        method: "POST",
        url: "/assets/upload",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });

      expect(res.statusCode).toBe(400);
    });

    it("다중 업로드 메타데이터가 유효하지 않으면 일부 에셋도 생성하지 않는다", async () => {
      const boundary = "testboundary";
      const payload = buildMultipart(
        [
          {
            fieldName: "files",
            fileName: "valid-name.png",
            content: TINY_PNG,
            mimeType: "image/png",
          },
          {
            fieldName: "files",
            fileName: "invalid-name.png",
            content: TINY_PNG,
            mimeType: "image/png",
          },
        ],
        boundary,
        [
          {
            name: "metadata",
            value: JSON.stringify([
              { displayName: "valid" },
              { displayName: "b".repeat(201) },
            ]),
          },
        ],
      );
      const res = await app.inject({
        method: "POST",
        url: "/assets/upload",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });

      expect(res.statusCode).toBe(400);

      const listRes = await app.inject({
        method: "GET",
        url: "/assets",
        headers: { cookie: authCookie },
      });
      expect(listRes.json().meta.total).toBe(0);
    });

    it("다중 업로드 중 뒤 파일 검증이 실패하면 앞 파일 에셋도 정리한다", async () => {
      const boundary = "testboundary";
      const payload = buildMultipart(
        [
          {
            fieldName: "files",
            fileName: "valid.png",
            content: TINY_PNG,
            mimeType: "image/png",
          },
          {
            fieldName: "files",
            fileName: "invalid.png",
            content: Buffer.from("not actually a png"),
            mimeType: "image/png",
          },
        ],
        boundary,
      );
      const res = await app.inject({
        method: "POST",
        url: "/assets/upload",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });

      expect(res.statusCode).toBe(400);

      const listRes = await app.inject({
        method: "GET",
        url: "/assets",
        headers: { cookie: authCookie },
      });
      expect(listRes.json().meta.total).toBe(0);
    });

    it("업로드 후 반환된 /uploads URL로 정적 접근 가능", async () => {
      const boundary = "testboundary";
      const payload = buildMultipart(
        [
          {
            fieldName: "files",
            fileName: "served.png",
            content: TINY_PNG,
            mimeType: "image/png",
          },
        ],
        boundary,
      );
      const uploadRes = await app.inject({
        method: "POST",
        url: "/assets/upload",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });

      expect(uploadRes.statusCode).toBe(201);
      const body = uploadRes.json();
      const asset = body.assets[0];
      const relativePath = asset.url.replace(/^\/uploads\//, "");
      const savedFile = path.join(getUploadDir(), relativePath);

      await expect(fs.access(savedFile)).resolves.toBeUndefined();

      const staticRes = await app.inject({
        method: "GET",
        url: asset.url,
      });

      expect(staticRes.statusCode).toBe(200);
      expect(staticRes.headers["content-type"]).toContain("image/png");
      expect(Number(staticRes.headers["content-length"])).toBe(TINY_PNG.length);
    });

    it("안전한 SVG 업로드 → 201", async () => {
      const boundary = "testboundary";
      const payload = buildMultipart(
        [
          {
            fieldName: "files",
            fileName: "safe.svg",
            content: SAFE_SVG,
            mimeType: "image/svg+xml",
          },
        ],
        boundary,
      );
      const res = await app.inject({
        method: "POST",
        url: "/assets/upload",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.assets).toHaveLength(1);
      expect(body.assets[0].mimeType).toBe("image/svg+xml");
    });

    it("active content가 포함된 SVG → 400", async () => {
      const boundary = "testboundary";
      const payload = buildMultipart(
        [
          {
            fieldName: "files",
            fileName: "unsafe.svg",
            content: UNSAFE_SVG,
            mimeType: "image/svg+xml",
          },
        ],
        boundary,
      );
      const res = await app.inject({
        method: "POST",
        url: "/assets/upload",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });
      expect(res.statusCode).toBe(400);
    });

    it("엔티티 인코딩된 scriptable URL이 있는 SVG → 400", async () => {
      const boundary = "testboundary";
      const payload = buildMultipart(
        [
          {
            fieldName: "files",
            fileName: "encoded-unsafe.svg",
            content: ENCODED_UNSAFE_SVG,
            mimeType: "image/svg+xml",
          },
        ],
        boundary,
      );
      const res = await app.inject({
        method: "POST",
        url: "/assets/upload",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });
      expect(res.statusCode).toBe(400);
    });

    it("RIFF 기반 비-WebP 파일을 WebP로 위장하면 → 400", async () => {
      const boundary = "testboundary";
      const payload = buildMultipart(
        [
          {
            fieldName: "files",
            fileName: "fake.webp",
            content: FAKE_WEBP,
            mimeType: "image/webp",
          },
        ],
        boundary,
      );
      const res = await app.inject({
        method: "POST",
        url: "/assets/upload",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });
      expect(res.statusCode).toBe(400);
    });

    it("허용되지 않은 MIME → 400", async () => {
      const boundary = "testboundary";
      const payload = buildMultipart(
        [
          {
            fieldName: "files",
            fileName: "test.txt",
            content: Buffer.from("hello"),
            mimeType: "text/plain",
          },
        ],
        boundary,
      );
      const res = await app.inject({
        method: "POST",
        url: "/assets/upload",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });
      expect(res.statusCode).toBe(400);
    });

    it("파일 없이 → 400", async () => {
      const boundary = "testboundary";
      const payload = Buffer.from(`--${boundary}--\r\n`);
      const res = await app.inject({
        method: "POST",
        url: "/assets/upload",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });
      expect(res.statusCode).toBe(400);
    });

    it("파일 크기 초과 → 413", async () => {
      const boundary = "testboundary";
      const largeBuffer = Buffer.alloc(11 * 1024 * 1024); // 11MB
      const payload = buildMultipart(
        [
          {
            fieldName: "files",
            fileName: "big.png",
            content: largeBuffer,
            mimeType: "image/png",
          },
        ],
        boundary,
      );
      const res = await app.inject({
        method: "POST",
        url: "/assets/upload",
        headers: {
          cookie: authCookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });
      expect(res.statusCode).toBe(413);
      expect(res.json()).toEqual({
        statusCode: 413,
        error: "HttpError",
        message: "파일 크기가 제한을 초과했습니다. 최대 10MB",
      });
    });
  });

  // ===== GET /assets/:id =====

  describe("GET /assets/:id", () => {
    it("인증 없이 → 403", async () => {
      const asset = await seedAsset();
      const res = await app.inject({
        method: "GET",
        url: `/assets/${asset.id}`,
      });

      expect(res.statusCode).toBe(403);
    });

    it("존재하는 asset → 200", async () => {
      const asset = await seedAsset({ width: 800, height: 600 });
      const res = await app.inject({
        method: "GET",
        url: `/assets/${asset.id}`,
        headers: { cookie: authCookie },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.id).toBe(asset.id);
      expect(body.url).toBe(`/uploads/${asset.storageKey}`);
      expect(body.width).toBe(800);
      expect(body.height).toBe(600);
      expect(body.category.id).toBe(asset.categoryId);
    });

    it("없는 id → 404", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/assets/999999",
        headers: { cookie: authCookie },
      });
      expect(res.statusCode).toBe(404);
    });
  });

  // ===== PATCH /assets/:id =====

  describe("PATCH /assets/:id", () => {
    it("별명과 카테고리 수정 → 200", async () => {
      const category = await seedAssetCategory({ name: "Updated Category" });
      const asset = await seedAsset();

      const res = await app.inject({
        method: "PATCH",
        url: `/assets/${asset.id}`,
        headers: { cookie: authCookie },
        payload: { displayName: "수정된 별명", categoryId: category.id },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        id: asset.id,
        displayName: "수정된 별명",
        category: { id: category.id, name: "Updated Category" },
      });
    });

    it("없는 카테고리로 수정하면 → 400", async () => {
      const asset = await seedAsset();
      const res = await app.inject({
        method: "PATCH",
        url: `/assets/${asset.id}`,
        headers: { cookie: authCookie },
        payload: { categoryId: 999999 },
      });

      expect(res.statusCode).toBe(400);
    });
  });

  // ===== PATCH /assets/bulk/category =====

  describe("PATCH /assets/bulk/category", () => {
    it("벌크 카테고리 변경 → 204", async () => {
      const category = await seedAssetCategory({ name: "Bulk Target" });
      const [a1, a2] = await Promise.all([seedAsset(), seedAsset()]);

      const res = await app.inject({
        method: "PATCH",
        url: "/assets/bulk/category",
        headers: { cookie: authCookie },
        payload: { ids: [a1.id, a2.id], categoryId: category.id },
      });

      expect(res.statusCode).toBe(204);

      const check = await app.inject({
        method: "GET",
        url: `/assets?categoryId=${category.id}`,
        headers: { cookie: authCookie },
      });
      expect(
        check
          .json()
          .data.map((asset: { id: number }) => asset.id)
          .sort(),
      ).toEqual([a1.id, a2.id].sort());
    });
  });

  // ===== DELETE /assets/:id =====

  describe("DELETE /assets/:id", () => {
    it("route에 CSRF onRequest hook 등록", () => {
      const routes = app.printRoutes({
        commonPrefix: false,
        includeHooks: true,
        method: "DELETE",
      });

      expectRouteHasOnRequestHook(routes, "/assets/:id", "DELETE");
    });

    it("인증 없이 → 403", async () => {
      const asset = await seedAsset();
      const res = await app.inject({
        method: "DELETE",
        url: `/assets/${asset.id}`,
      });
      expect(res.statusCode).toBe(403);
    });

    it("존재하는 asset 삭제 → 204", async () => {
      const asset = await seedAsset();
      const res = await app.inject({
        method: "DELETE",
        url: `/assets/${asset.id}`,
        headers: { cookie: authCookie },
      });
      expect(res.statusCode).toBe(204);

      // 삭제 후 조회 → 404
      const check = await app.inject({
        method: "GET",
        url: `/assets/${asset.id}`,
        headers: { cookie: authCookie },
      });
      expect(check.statusCode).toBe(404);
    });

    it("없는 id → 404", async () => {
      const res = await app.inject({
        method: "DELETE",
        url: "/assets/999999",
        headers: { cookie: authCookie },
      });
      expect(res.statusCode).toBe(404);
    });
  });

  // ===== DELETE /assets/bulk =====

  describe("DELETE /assets/bulk", () => {
    it("route에 CSRF onRequest hook 등록", () => {
      const routes = app.printRoutes({
        commonPrefix: false,
        includeHooks: true,
        method: "DELETE",
      });

      expectRouteHasOnRequestHook(routes, "/assets/bulk", "DELETE");
    });

    it("인증 없이 → 403", async () => {
      const res = await app.inject({
        method: "DELETE",
        url: "/assets/bulk",
        payload: { ids: [1] },
      });
      expect(res.statusCode).toBe(403);
    });

    it("벌크 삭제 → 204, DB에서 모두 제거", async () => {
      const [a1, a2, a3] = await Promise.all([
        seedAsset(),
        seedAsset(),
        seedAsset(),
      ]);

      const res = await app.inject({
        method: "DELETE",
        url: "/assets/bulk",
        headers: { cookie: authCookie },
        payload: { ids: [a1.id, a2.id] },
      });
      expect(res.statusCode).toBe(204);

      // 삭제된 id 조회 → 404
      const check1 = await app.inject({
        method: "GET",
        url: `/assets/${a1.id}`,
        headers: { cookie: authCookie },
      });
      const check2 = await app.inject({
        method: "GET",
        url: `/assets/${a2.id}`,
        headers: { cookie: authCookie },
      });
      expect(check1.statusCode).toBe(404);
      expect(check2.statusCode).toBe(404);

      // 삭제 안 된 id는 유지
      const check3 = await app.inject({
        method: "GET",
        url: `/assets/${a3.id}`,
        headers: { cookie: authCookie },
      });
      expect(check3.statusCode).toBe(200);
    });

    it("ids 없이 → 400", async () => {
      const res = await app.inject({
        method: "DELETE",
        url: "/assets/bulk",
        headers: { cookie: authCookie },
        payload: { ids: [] },
      });
      expect(res.statusCode).toBe(400);
    });
  });
});
