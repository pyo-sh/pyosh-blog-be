import { mkdir, writeFile, unlink } from "node:fs/promises";
import * as disk from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { cleanup, createTestApp, injectAuth } from "@test/helpers/app";
import {
  seedAdmin,
  seedAsset,
  seedCategory,
  seedPost,
  truncateAll,
} from "@test/helpers/seed";
import { db } from "@src/db/client";
import {
  assetTable,
  postAssetTable,
  postTable,
  tagTable,
  type NewAsset,
} from "@src/db/schema";
import { PostService } from "@src/routes/posts/post.service";
import { TagService } from "@src/routes/tags/tag.service";
import {
  backfillPostAssets,
  type BackfillEvent,
} from "@src/services/post-assets-backfill";
import { FileStorageService } from "@src/services/file-storage.service";
import { cleanExpired } from "@src/services/asset-cleanup";
import { syncPostAssets } from "@src/services/post-assets.service";

vi.hoisted(() => {
  vi.stubEnv(
    "ASSET_PUBLIC_BASES",
    "https://api.pyosh.com,https://site.test/api,https://site.test,http://http.test",
  );
});

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
}));

describe("Post asset transactions (Fastify / MySQL)", () => {
  let app: FastifyInstance;
  let cookie: string;
  let adminId: number;
  let categoryId: number;
  const paths: string[] = [];
  const storage = new FileStorageService();

  beforeAll(async () => {
    app = await createTestApp();
  });
  afterAll(async () => {
    for (const file of paths)
      await unlink(file).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    await cleanup(app);
    vi.unstubAllEnvs();
  });
  beforeEach(async () => {
    vi.restoreAllMocks();
    await truncateAll();
    adminId = (await seedAdmin()).id;
    categoryId = (await seedCategory()).id;
    cookie = await injectAuth(app);
  });

  async function asset(overrides: Partial<NewAsset> = {}) {
    const row = await seedAsset(overrides);
    const file = storage.getFilePath(row.storageKey);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, Buffer.from("test image"));
    paths.push(file);
    return { ...row, url: `/uploads/${row.storageKey}` };
  }
  function create(payload: Record<string, unknown> = {}) {
    return app.inject({
      method: "POST",
      url: "/admin/posts",
      headers: { cookie },
      payload: { title: "Assets", contentMd: "body", categoryId, ...payload },
    });
  }
  function patch(id: number, payload: Record<string, unknown>) {
    return app.inject({
      method: "PATCH",
      url: `/admin/posts/${id}`,
      headers: { cookie },
      payload,
    });
  }
  async function relations(id: number) {
    return (
      await db
        .select()
        .from(postAssetTable)
        .where(eq(postAssetTable.postId, id))
    )
      .map((row) => row.assetId)
      .sort((a, b) => a - b);
  }

  it("integrates #130 upload, post confirmation, and idempotent upload retry without changing the URL", async () => {
    const attachmentId = randomUUID();
    const boundary = "post-asset-integration";
    const payload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n${JSON.stringify([{ attachmentId }])}\r\n--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="editor.svg"\r\nContent-Type: image/svg+xml\r\n\r\n`,
      ),
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" /></svg>',
      ),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const upload = () =>
      app.inject({
        method: "POST",
        url: "/assets/upload/temporary",
        headers: {
          cookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });
    const initial = await upload();
    expect(initial.statusCode, initial.body).toBe(201);
    const a = initial.json().assets[0];
    const [stored] = await db
      .select()
      .from(assetTable)
      .where(eq(assetTable.id, a.id));
    paths.push(storage.getFilePath(stored.storageKey));
    expect(a.retentionStatus).toBe("temporary");
    expect(
      (await create({ contentMd: `![](${a.url})`, thumbnailUrl: a.url }))
        .statusCode,
    ).toBe(201);
    const retry = await upload();
    expect(retry.statusCode, retry.body).toBe(201);
    expect(retry.json().assets[0]).toMatchObject({
      id: a.id,
      url: a.url,
      retentionStatus: "permanent",
      expiresAt: null,
    });
    expect((await app.inject({ method: "GET", url: a.url })).statusCode).toBe(
      200,
    );
  });

  it.each(["draft", "archived", "published"])(
    "promotes and deduplicates body/thumbnail on %s create",
    async (status) => {
      const uploaded = await asset({
        retentionStatus: "temporary",
        uploadAdminId: adminId,
        expiresAt: new Date(Date.now() + 72 * 3600_000),
      });
      const contentMd = `\uFEFF![a [b]](<${uploaded.url}> "title")\r\n![][ref]\r\n\r\n[ref]: ${uploaded.url}`;
      const result = await create({
        contentMd,
        thumbnailUrl: uploaded.url,
        status,
        visibility: "private",
        tags: ["asset"],
      });
      expect(result.statusCode, result.body).toBe(201);
      const post = result.json().post;
      expect(post.contentMd).toBe(contentMd);
      expect(post.tags[0].name).toBe("asset");
      expect(await relations(post.id)).toEqual([uploaded.id]);
      expect((await db.select().from(assetTable))[0]).toMatchObject({
        retentionStatus: "permanent",
        expiresAt: null,
        storageKey: uploaded.storageKey,
      });
      expect((await patch(post.id, { status: "published" })).statusCode).toBe(
        200,
      );
      expect((await patch(post.id, { status: "draft" })).statusCode).toBe(200);
      expect(await relations(post.id)).toEqual([uploaded.id]);
    },
  );

  it("diffs final PATCH content, preserves omitted thumbnail, honors null and shared permanent assets", async () => {
    const a = await asset();
    const b = await asset();
    const first = (
      await create({ contentMd: `![](${a.url})`, thumbnailUrl: a.url })
    ).json().post;
    const second = (await create({ thumbnailUrl: a.url })).json().post;
    expect(
      (await patch(first.id, { contentMd: `![](${b.url})` })).statusCode,
    ).toBe(200);
    expect(await relations(first.id)).toEqual([a.id, b.id]);
    expect((await patch(first.id, { thumbnailUrl: null })).statusCode).toBe(
      200,
    );
    expect(await relations(first.id)).toEqual([b.id]);
    expect(await relations(second.id)).toEqual([a.id]);
    await patch(first.id, { contentMd: "removed" });
    await patch(second.id, { thumbnailUrl: null });
    expect(await relations(first.id)).toEqual([]);
    expect(
      (await db.select().from(assetTable)).every(
        (row) => row.retentionStatus === "permanent",
      ),
    ).toBe(true);
  });

  it("uses explicit API/proxy/same-origin bases and safe encoding while preserving the original destinations", async () => {
    const a = await asset({ storageKey: "2026/12/한글 image.png" });
    const key = a.storageKey.split("/").map(encodeURIComponent).join("/");
    for (const prefix of [
      "https://api.pyosh.com",
      "https://site.test/api",
      "/api",
      "https://site.test",
    ]) {
      const url = `${prefix}/uploads/${key}?size=2#image`;
      const result = await create({
        contentMd: `![image](<${url}>)`,
        thumbnailUrl: url,
      });
      expect(result.statusCode, result.body).toBe(201);
      expect(result.json().post.thumbnailUrl).toBe(url);
      expect(await relations(result.json().post.id)).toEqual([a.id]);
    }
    expect(
      (
        await create({
          thumbnailUrl: "https://api.pyosh.com/uploads/missing.png",
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await create({
          thumbnailUrl: "https://api.pyosh.com.evil/uploads/missing.png",
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await create({
          thumbnailUrl: "https://api.pyosh.com/uploads/%2e%2e/secret",
        })
      ).statusCode,
    ).toBe(400);
  });

  it.each(["//http.test:80", "//api.pyosh.com:443"])(
    "validates and promotes scheme-relative default-port assets at %s",
    async (origin) => {
      const missing = await create({
        thumbnailUrl: `${origin}/uploads/missing.png`,
      });
      expect(missing.statusCode, missing.body).toBe(409);
      const otherAdmin = await seedAdmin({ username: "other" });
      const a = await asset({
        retentionStatus: "temporary",
        uploadAdminId: otherAdmin.id,
        expiresAt: new Date(Date.now() + 3600_000),
      });
      const url = `${origin}${a.url}`;
      const rejected = await create({ contentMd: `![](${url})` });
      expect(rejected.statusCode, rejected.body).toBe(409);
      expect(await db.select().from(postAssetTable)).toEqual([]);
      expect((await db.select().from(assetTable))[0].retentionStatus).toBe(
        "temporary",
      );
      await db
        .update(assetTable)
        .set({ uploadAdminId: adminId })
        .where(eq(assetTable.id, a.id));
      const saved = await create({ contentMd: `![](${url})`, thumbnailUrl: url });
      expect(saved.statusCode, saved.body).toBe(201);
      expect(await relations(saved.json().post.id)).toEqual([a.id]);
      expect((await db.select().from(assetTable))[0].retentionStatus).toBe(
        "permanent",
      );
    },
  );

  it("rejects URLs that normalize into a trusted uploads namespace before bypassing ownership or promotion", async () => {
    const a = await asset({
      retentionStatus: "temporary",
      uploadAdminId: adminId,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    for (const prefix of [
      "https://api.pyosh.com/other/../uploads",
      "https://api.pyosh.com/other/%2e%2e/uploads",
      "/other/../uploads",
      "/other/%2e%2e/uploads",
      "/api/other/../uploads",
      "../uploads",
      "../../uploads",
      "./uploads",
      "uploads",
      "../api/uploads",
    ]) {
      const result = await create({
        contentMd: `![](${prefix}/${a.storageKey})`,
      });
      expect(result.statusCode, result.body).toBe(400);
      expect(result.json().invalidReferences[0].reason).toBe("invalid");
    }
    expect((await db.select().from(assetTable))[0].retentionStatus).toBe(
      "temporary",
    );
    expect(await db.select().from(postAssetTable)).toEqual([]);
  });

  it("bounds repeated-definition validation, file checks, diagnostics and error responses", async () => {
    const a = await asset();
    const contentMd = "![][image]\n".repeat(2000) + `\n[image]: ${a.url}`;
    const stat = vi.spyOn(disk, "stat");
    const result = await create({
      contentMd,
      thumbnailUrl: `${a.url}?thumbnail=true`,
    });
    expect(result.statusCode, result.body).toBe(201);
    expect(stat).toHaveBeenCalledTimes(1);
    stat.mockClear();
    await backfillPostAssets(db);
    expect(stat).toHaveBeenCalledTimes(1);
    const missingContent =
      "![][image]\n".repeat(2000) + "\n[image]: /uploads/missing.png";
    const unavailable = await create({ contentMd: missingContent });
    expect(unavailable.statusCode).toBe(409);
    expect(unavailable.json().invalidReferences).toHaveLength(1);
    expect(unavailable.body.length).toBeLessThan(1000);
    const missing = await seedPost(categoryId, { contentMd: missingContent });
    const events: BackfillEvent[] = [];
    await backfillPostAssets(db, { report: (event) => events.push(event) });
    expect(events.filter((event) => event.postId === missing.id)).toHaveLength(
      1,
    );
    const pending = await create({
      contentMd:
        "![][image]\n".repeat(2000) + "\n[image]: pending-upload:repeated",
    });
    expect(pending.statusCode).toBe(400);
    expect(pending.json().invalidReferences).toHaveLength(1);
  });

  it.each([
    ["temporary", "expired"],
    ["reserved", "uploading"],
    ["deleting", "deleting"],
    ["deleted", "missing"],
  ] as const)(
    "returns serialized 409 details for %s and rolls back post data",
    async (retentionStatus, reason) => {
      const a = await asset({
        retentionStatus,
        uploadAdminId: adminId,
        expiresAt: new Date(Date.now() - 1000),
      });
      const result = await create({ contentMd: `![](${a.url})` });
      expect(result.statusCode, result.body).toBe(409);
      expect(result.json()).toMatchObject({
        statusCode: 409,
        error: "HttpError",
        code: "ASSET_REFERENCE_UNAVAILABLE",
        invalidReferences: [{ field: "contentMd", url: a.url, reason }],
      });
      expect(await db.select().from(postTable)).toEqual([]);
      expect(await db.select().from(postAssetTable)).toEqual([]);
    },
  );

  it("validates temporary ownership, permits the common permanent library, and checks missing files/case", async () => {
    const other = await seedAdmin({ username: "other" });
    const a = await asset({
      retentionStatus: "temporary",
      uploadAdminId: other.id,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    expect((await create({ thumbnailUrl: a.url })).statusCode).toBe(409);
    await db
      .update(assetTable)
      .set({ retentionStatus: "permanent" })
      .where(eq(assetTable.id, a.id));
    expect((await create({ thumbnailUrl: a.url })).statusCode).toBe(201);
    expect(
      (
        await create({
          thumbnailUrl: a.url.toUpperCase().replace("/UPLOADS/", "/uploads/"),
        })
      ).statusCode,
    ).toBe(409);
    await unlink(storage.getFilePath(a.storageKey));
    expect((await create({ thumbnailUrl: a.url })).statusCode).toBe(409);
  });

  it("rejects actual pending placeholders in both fields, even on old posts, but permits literal examples", async () => {
    for (const payload of [
      { contentMd: "![](pending-upload:abc)" },
      { thumbnailUrl: "pending-upload:abc" },
    ]) {
      const result = await create(payload);
      expect(result.statusCode).toBe(400);
      expect(result.json()).toMatchObject({
        code: "ASSET_REFERENCE_INVALID",
        invalidReferences: [
          {
            url: "pending-upload:abc",
            reason: "pending",
            placeholderId: "abc",
          },
        ],
      });
    }
    expect(
      (
        await create({
          contentMd: "`![](pending-upload:abc)` [link](pending-upload:x)",
        })
      ).statusCode,
    ).toBe(201);
    const old = await seedPost(categoryId, {
      contentMd: "![](pending-upload:old)",
    });
    expect((await patch(old.id, { title: "metadata" })).statusCode).toBe(400);
  });

  it.each(["draft", "archived", "published"])(
    "rejects reserved upload comments on %s create and update without persisting partial changes",
    async (status) => {
      const existing = await asset();
      const uploaded = await asset({
        retentionStatus: "temporary",
        uploadAdminId: adminId,
        expiresAt: new Date(Date.now() + 3600_000),
      });
      const initial = await create({
        contentMd: `![](${existing.url})`,
        status: "draft",
      });
      expect(initial.statusCode, initial.body).toBe(201);
      const { id } = initial.json().post;
      const postsBefore = await db.select().from(postTable);
      const [assetBefore] = await db
        .select()
        .from(assetTable)
        .where(eq(assetTable.id, uploaded.id));
      const placeholderId = randomUUID();
      const comment = `<!-- pyosh-upload:${placeholderId} -->`;
      const emptyComment = "<!-- pyosh-upload: -->";
      const finalContentMd = `![](${uploaded.url})\n\nAn example: \`${comment}\``;
      const payload = {
        contentMd: `${finalContentMd}\n\n${comment}\n\n${emptyComment}`,
        thumbnailUrl: uploaded.url,
        status,
        title: "Changed title",
      };
      const invalidReferences = [
        { field: "contentMd", url: comment, reason: "pending", placeholderId },
        {
          field: "contentMd",
          url: emptyComment,
          reason: "pending",
          placeholderId: "",
        },
      ];

      for (const rejected of [
        await create(payload),
        await patch(id, payload),
      ]) {
        expect(rejected.statusCode, rejected.body).toBe(400);
        expect(rejected.json()).toMatchObject({
          code: "ASSET_REFERENCE_INVALID",
          invalidReferences,
        });
      }
      expect(await db.select().from(postTable)).toEqual(postsBefore);
      expect(await relations(id)).toEqual([existing.id]);
      expect(
        await db
          .select()
          .from(assetTable)
          .where(eq(assetTable.id, uploaded.id)),
      ).toEqual([assetBefore]);

      const saved = await patch(id, { ...payload, contentMd: finalContentMd });
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json().post).toMatchObject({
        contentMd: finalContentMd,
        status,
        thumbnailUrl: uploaded.url,
      });
      expect(await relations(id)).toEqual([uploaded.id]);
      const [assetAfter] = await db
        .select()
        .from(assetTable)
        .where(eq(assetTable.id, uploaded.id));
      expect(assetAfter).toMatchObject({
        retentionStatus: "permanent",
        expiresAt: null,
      });
    },
  );

  it("rejects status-only updates while a previously stored reserved comment remains", async () => {
    const contentMd = "<!-- pyosh-upload:manual?#identifier -->";
    const old = await seedPost(categoryId, { contentMd, status: "draft" });

    for (const status of ["archived", "published"]) {
      const result = await patch(old.id, { status });
      expect(result.statusCode, result.body).toBe(400);
      expect(result.json()).toMatchObject({
        code: "ASSET_REFERENCE_INVALID",
        invalidReferences: [
          {
            field: "contentMd",
            url: contentMd,
            reason: "pending",
            placeholderId: "manual?#identifier",
          },
        ],
      });
    }
    const [stored] = await db
      .select()
      .from(postTable)
      .where(eq(postTable.id, old.id));
    expect(stored).toMatchObject({ status: "draft", contentMd });
  });

  it("allows retained historical missing URLs but refuses newly added missing or malformed internal URLs", async () => {
    const contentMd = "![old](/uploads/lost.png)";
    const old = await seedPost(categoryId, {
      contentMd,
      thumbnailUrl: "/uploads/lost-thumb.png",
    });
    expect(
      (await patch(old.id, { title: "metadata", contentMd })).statusCode,
    ).toBe(200);
    expect(
      (await patch(old.id, { contentMd: "![](/uploads/new-missing.png)" }))
        .statusCode,
    ).toBe(409);
    expect((await create({ contentMd })).statusCode).toBe(409);
    const invalid = await create({
      contentMd: "![](/uploads/%2e%2e/private.png)",
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().invalidReferences[0].reason).toBe("invalid");
    expect(
      (
        await create({
          contentMd: "![](https://foreign.test/uploads/missing.png)",
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (await db.select().from(postTable).where(eq(postTable.id, old.id)))[0]
        .contentMd,
    ).toBe(contentMd);
  });

  it("does not mistake a previous external relative URL for an existing internal storage key", async () => {
    const old = await seedPost(categoryId, {
      contentMd: "![](2026/12/missing.png)",
    });
    const result = await patch(old.id, {
      contentMd: "![](/uploads/2026/12/missing.png)",
    });
    expect(result.statusCode).toBe(409);
    expect(result.json().invalidReferences).toEqual([
      {
        field: "contentMd",
        url: "/uploads/2026/12/missing.png",
        reason: "missing",
      },
    ]);
    expect(
      (await db.select().from(postTable).where(eq(postTable.id, old.id)))[0]
        .contentMd,
    ).toBe(old.contentMd);
  });

  it.each([
    [
      "contentMd",
      "thumbnailUrl",
      "/uploads/lost-cross-field.png",
      409,
      "missing",
    ],
    [
      "thumbnailUrl",
      "contentMd",
      "/uploads/lost-cross-field.png",
      409,
      "missing",
    ],
    [
      "contentMd",
      "thumbnailUrl",
      "/uploads/%2e%2e/invalid.png",
      400,
      "invalid",
    ],
    [
      "thumbnailUrl",
      "contentMd",
      "/uploads/%2e%2e/invalid.png",
      400,
      "invalid",
    ],
  ] as const)(
    "keeps old %s exceptions scoped when adding %s",
    async (oldField, newField, url, statusCode, reason) => {
      const original = await seedPost(categoryId, {
        contentMd: oldField === "contentMd" ? `![](${url})` : "original body",
        thumbnailUrl: oldField === "thumbnailUrl" ? url : null,
      });
      expect(
        (await patch(original.id, { title: "metadata remains editable" }))
          .statusCode,
      ).toBe(200);
      const before = (
        await db.select().from(postTable).where(eq(postTable.id, original.id))
      )[0];
      const response = await patch(original.id, {
        title: "must roll back",
        [newField]: newField === "contentMd" ? `![](${url})` : url,
      });
      expect(response.statusCode, response.body).toBe(statusCode);
      expect(response.json().invalidReferences).toEqual([
        { field: newField, url, reason },
      ]);
      expect(
        (
          await db.select().from(postTable).where(eq(postTable.id, original.id))
        )[0],
      ).toEqual(before);
      expect(await relations(original.id)).toEqual([]);
    },
  );

  it.each(["contentMd", "thumbnailUrl"] as const)(
    "preserves old missing %s destinations through canonical URL conversion",
    async (field) => {
      const oldUrl =
        "https://api.pyosh.com/uploads/lost-canonical.png?old=true#old";
      const newUrl = "/uploads/lost-canonical.png?new=true#new";
      const original = await seedPost(categoryId, {
        contentMd: field === "contentMd" ? `![old](${oldUrl})` : "body",
        thumbnailUrl: field === "thumbnailUrl" ? oldUrl : null,
      });
      const response = await patch(original.id, {
        [field]: field === "contentMd" ? `![new alt](${newUrl})` : newUrl,
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().post[field]).toBe(
        field === "contentMd" ? `![new alt](${newUrl})` : newUrl,
      );
    },
  );

  it("allows unchanged broken destinations in both fields and explicit thumbnail removal", async () => {
    const url = "/uploads/already-lost-in-both.png";
    const contentMd = `![](${url})`;
    const original = await seedPost(categoryId, {
      contentMd,
      thumbnailUrl: url,
    });
    expect((await patch(original.id, { title: "title only" })).statusCode).toBe(
      200,
    );
    expect(
      (await patch(original.id, { contentMd, thumbnailUrl: url })).statusCode,
    ).toBe(200);
    const removed = await patch(original.id, { thumbnailUrl: null });
    expect(removed.statusCode, removed.body).toBe(200);
    expect(removed.json().post).toMatchObject({
      contentMd,
      thumbnailUrl: null,
    });
  });

  it.each(["inline", "reference"] as const)(
    "does not validate or promote an image inside %s image alt text",
    async (syntax) => {
      const inner = await asset({
        retentionStatus: "temporary",
        uploadAdminId: adminId,
        expiresAt: new Date(Date.now() + 3600_000),
      });
      const contentMd =
        syntax === "inline"
          ? `![![inner](${inner.url})](https://example.com/outer.png)`
          : `![![inner][i]][o]\n\n[i]: ${inner.url}\n[o]: https://example.com/outer.png`;
      const response = await create({ contentMd });
      expect(response.statusCode, response.body).toBe(201);
      expect(response.json().post.contentMd).toBe(contentMd);
      expect(await relations(response.json().post.id)).toEqual([]);
      expect(
        (
          await db.select().from(assetTable).where(eq(assetTable.id, inner.id))
        )[0].retentionStatus,
      ).toBe("temporary");
    },
  );

  it.each(["POST", "PATCH"] as const)(
    "%s rejects oversized thumbnail URLs before database writes",
    async (method) => {
      const original =
        method === "PATCH" ? await seedPost(categoryId) : undefined;
      const before = await db.select().from(postTable);
      for (const prefix of [
        "/uploads/",
        "pending-upload:",
        "https://example.com/",
      ]) {
        const payload = {
          thumbnailUrl: prefix + "a".repeat(501),
          tags: ["not-created"],
        };
        const response = await (original
          ? patch(original.id, payload)
          : create(payload));
        expect(response.statusCode, response.body).toBe(400);
        expect(await db.select().from(postTable)).toEqual(before);
        expect(await db.select().from(tagTable)).toEqual([]);
        expect(await db.select().from(postAssetTable)).toEqual([]);
      }
    },
  );

  it("accepts a trimmed 500-character thumbnail URL on create and patch", async () => {
    const prefix = "https://example.com/";
    const thumbnailUrl = prefix + "a".repeat(500 - prefix.length);
    const response = await create({ thumbnailUrl: ` ${thumbnailUrl} ` });
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json().post.thumbnailUrl).toBe(thumbnailUrl);
    const patched = await patch(response.json().post.id, { thumbnailUrl });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json().post.thumbnailUrl).toBe(thumbnailUrl);
  });

  it("promotes only rendered footnote images and keeps unused footnote uploads temporary", async () => {
    const retention = {
      retentionStatus: "temporary",
      uploadAdminId: adminId,
      expiresAt: new Date(Date.now() + 3600_000),
    } as const;
    const used = await asset(retention);
    const nested = await asset(retention);
    const unused = await asset(retention);
    const definitions = `\n\n[^used]: ![](${used.url}) and nested[^nested]\n\n[^nested]: ![](${nested.url}) and cycle[^used]\n\n[^unused]: ![](${unused.url}) ![](pending-upload:ignored)`;
    const contentMd = `Main[^used]${definitions}`;
    const response = await create({ contentMd });
    expect(response.statusCode, response.body).toBe(201);
    const post = response.json().post;
    expect(post.contentMd).toBe(contentMd);
    expect(await relations(post.id)).toEqual([used.id, nested.id]);
    expect(
      (
        await db.select().from(assetTable).where(eq(assetTable.id, unused.id))
      )[0].retentionStatus,
    ).toBe("temporary");
    expect(
      (await db.select().from(assetTable).where(eq(assetTable.id, used.id)))[0]
        .retentionStatus,
    ).toBe("permanent");
    expect(
      (
        await db.select().from(assetTable).where(eq(assetTable.id, nested.id))
      )[0].retentionStatus,
    ).toBe("permanent");
    expect(
      (await patch(post.id, { contentMd: `No calls${definitions}` }))
        .statusCode,
    ).toBe(200);
    expect(await relations(post.id)).toEqual([]);
    expect(
      (await db.select().from(assetTable).where(eq(assetTable.id, used.id)))[0]
        .retentionStatus,
    ).toBe("permanent");
  });

  it("rejects newly activated missing and pending footnote images without changing old content", async () => {
    const definitions =
      "\n\n[^lost]: ![](/uploads/lost-footnote.png)\n\n[^pending]: ![](pending-upload:active)";
    const original = await seedPost(categoryId, {
      contentMd: `No calls${definitions}`,
    });
    expect(
      (await patch(original.id, { title: "metadata only" })).statusCode,
    ).toBe(200);
    const missing = await patch(original.id, {
      contentMd: `Use[^lost]${definitions}`,
    });
    expect(missing.statusCode, missing.body).toBe(409);
    expect(missing.json().invalidReferences).toEqual([
      {
        field: "contentMd",
        url: "/uploads/lost-footnote.png",
        reason: "missing",
      },
    ]);
    const pending = await patch(original.id, {
      contentMd: `Use[^pending]${definitions}`,
    });
    expect(pending.statusCode, pending.body).toBe(400);
    expect(pending.json().invalidReferences).toEqual([
      {
        field: "contentMd",
        url: "pending-upload:active",
        reason: "pending",
        placeholderId: "active",
      },
    ]);
    expect(
      (
        await db.select().from(postTable).where(eq(postTable.id, original.id))
      )[0].contentMd,
    ).toBe(original.contentMd);
  });

  it("rolls back promotion and relations on a later database failure, then reuses the uploaded URL", async () => {
    const a = await asset({
      retentionStatus: "temporary",
      uploadAdminId: adminId,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const service = new PostService(db, new TagService(db));
    const spy = vi
      .spyOn(
        service as unknown as { getPostByIdInternal(): Promise<unknown> },
        "getPostByIdInternal",
      )
      .mockRejectedValueOnce(new Error("read failed"));
    await expect(
      service.createPost(
        {
          title: "rollback",
          categoryId,
          contentMd: `![](${a.url})`,
          tags: ["rollback-tag"],
        },
        adminId,
      ),
    ).rejects.toThrow("read failed");
    expect((await db.select().from(assetTable))[0].retentionStatus).toBe(
      "temporary",
    );
    expect(await db.select().from(postTable)).toEqual([]);
    expect(await db.select().from(postAssetTable)).toEqual([]);
    spy.mockRestore();
    expect(await db.select().from(tagTable)).toEqual([]);
    expect((await create({ thumbnailUrl: a.url })).statusCode).toBe(201);
  });

  it.each(["POST", "PATCH"] as const)(
    "%s rejects invalid asset references without creating new tags",
    async (method) => {
      const post = (await create({ tags: ["existing"] })).json().post;
      const before = await db.select().from(tagTable);
      const expired = await asset({
        retentionStatus: "temporary",
        uploadAdminId: adminId,
        expiresAt: new Date(Date.now() - 1000),
      });
      for (const [url, status] of [
        ["pending-upload:tagged", 400],
        [expired.url, 409],
      ] as const) {
        const payload = { contentMd: `![](${url})`, tags: ["must-not-exist"] };
        const response = await (method === "POST"
          ? create(payload)
          : patch(post.id, payload));
        expect(response.statusCode, response.body).toBe(status);
        expect(await db.select().from(tagTable)).toEqual(before);
        expect(await db.select().from(postTable)).toHaveLength(1);
      }
      expect(
        (
          await app.inject({
            method: "GET",
            url: `/admin/posts/${post.id}`,
            headers: { cookie },
          })
        ).json().post.tags[0].name,
      ).toBe("existing");
    },
  );

  it("returns a concurrently created tag even when the post transaction already has an older snapshot", async () => {
    const post = await seedPost(categoryId);
    await db.transaction(async (tx) => {
      await tx.select().from(assetTable);
      await new TagService(db).getOrCreateTags(["arrived-after-snapshot"]);
      const service = new PostService(tx, new TagService(db));
      const result = await service.updatePost(
        post.id,
        { tags: ["arrived-after-snapshot", "created-in-save"] },
        adminId,
      );
      expect(result.tags.map((tag) => tag.name).sort()).toEqual([
        "arrived-after-snapshot",
        "created-in-save",
      ]);
    });
  });

  it("atomically creates shared tags during concurrent saves of distinct posts", async () => {
    const a = await asset();
    const b = await asset();
    const responses = await Promise.all([
      create({
        title: "Atomic tag A",
        thumbnailUrl: a.url,
        tags: ["atomic shared"],
      }),
      create({
        title: "Atomic tag B",
        thumbnailUrl: b.url,
        tags: ["atomic shared"],
      }),
    ]);
    for (const response of responses) {
      expect(response.statusCode, response.body).toBe(201);
      expect(response.json().post.tags).toHaveLength(1);
      expect(response.json().post.tags[0].name).toBe("atomic shared");
    }
    expect(await db.select().from(tagTable)).toHaveLength(1);
    expect(responses[0].json().post.tags[0].id).toBe(
      responses[1].json().post.tags[0].id,
    );
  });

  it("resolves unique slugs for concurrent same-title posts sharing one asset", async () => {
    const a = await asset();
    const results = await Promise.all([
      create({ title: "Concurrent shared slug", thumbnailUrl: a.url }),
      create({ title: "Concurrent shared slug", thumbnailUrl: a.url }),
    ]);
    for (const result of results)
      expect(result.statusCode, result.body).toBe(201);
    const posts = results.map((result) => result.json().post);
    expect(new Set(posts.map((post) => post.slug)).size).toBe(2);
    expect(posts.map((post) => post.slug)).toContain("concurrent-shared-slug");
    const fallback = posts.find(
      (post) => post.slug !== "concurrent-shared-slug",
    )!;
    expect(fallback.slug).toBe(String(fallback.id));
    for (const post of posts) expect(await relations(post.id)).toEqual([a.id]);
  });

  it("checks preferred and fallback slug collisions with current reads after an old snapshot", async () => {
    const a = await asset();
    await db.transaction(async (tx) => {
      await tx.select().from(assetTable);
      const first = await create({
        title: "Snapshot slug",
        thumbnailUrl: a.url,
      });
      expect(first.statusCode).toBe(201);
      const service = new PostService(tx, new TagService(db));
      const next = await service.createPost(
        { title: "Snapshot slug", categoryId, contentMd: `![](${a.url})` },
        adminId,
      );
      expect(next.slug).toBe(String(next.id));
    });
    await db.transaction(async (tx) => {
      await tx.select().from(assetTable);
      // Two committed posts exist above. The competitor takes ID 3 and slug 4;
      // the new post gets ID 4 but must see the competing numeric fallback.
      await seedPost(categoryId, { slug: "4" });
      const service = new PostService(tx, new TagService(db));
      const next = await service.createPost(
        { title: "!!!", categoryId, contentMd: `![](${a.url})` },
        adminId,
      );
      expect(next.id).toBe(4);
      expect(next.slug).toBe("4-2");
    });
  });

  it("ignores query and fragment backslashes when identifying a valid internal thumbnail", async () => {
    const a = await asset();
    for (const suffix of ["?path=a\\b", "#path=a\\b", "?x=a\\b#y=c\\d"]) {
      const result = await create({ thumbnailUrl: a.url + suffix });
      expect(result.statusCode, result.body).toBe(201);
      expect(await relations(result.json().post.id)).toEqual([a.id]);
      expect(result.json().post.thumbnailUrl).toBe(a.url + suffix);
    }
  });

  it("merges simultaneous partial PATCHes against the locked latest post and serializes shared promotion", async () => {
    const a = await asset({
      retentionStatus: "temporary",
      uploadAdminId: adminId,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const b = await asset();
    const post = (await create()).json().post;
    const results = await Promise.all([
      patch(post.id, { contentMd: `![](${a.url})` }),
      patch(post.id, { thumbnailUrl: b.url }),
    ]);
    expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(await relations(post.id)).toEqual([a.id, b.id]);
    const results2 = await Promise.all([
      create({ thumbnailUrl: a.url }),
      create({ thumbnailUrl: a.url }),
    ]);
    expect(results2.map((r) => r.statusCode)).toEqual([201, 201]);
  });

  it("saves the first attachments concurrently for distinct posts and distinct assets", async () => {
    const first = (await create()).json().post;
    const second = (await create()).json().post;
    const a = await asset({
      retentionStatus: "temporary",
      uploadAdminId: adminId,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const b = await asset({
      retentionStatus: "temporary",
      uploadAdminId: adminId,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const results = await Promise.all([
      patch(first.id, { thumbnailUrl: a.url }),
      patch(second.id, { thumbnailUrl: b.url }),
    ]);
    expect(results.map((result) => result.statusCode)).toEqual([200, 200]);
    expect(await relations(first.id)).toEqual([a.id]);
    expect(await relations(second.id)).toEqual([b.id]);
  });

  it("redacts external private destinations and internal query secrets from backfill diagnostics", async () => {
    const post = await seedPost(categoryId, {
      visibility: "private",
      status: "draft",
      contentMd:
        "![](https://user:credential@private.test/signed-secret-path?token=query-secret#fragment-secret) ![](//user:credential@api.pyosh.com/uploads/missing.png)",
      thumbnailUrl:
        "https://api.pyosh.com/uploads/missing.png?token=internal-secret#hash-secret",
    });
    const events: BackfillEvent[] = [];
    await backfillPostAssets(db, { report: (event) => events.push(event) });
    const diagnostic = JSON.stringify(events);
    expect(diagnostic).not.toMatch(
      /credential|signed-secret|query-secret|fragment-secret|internal-secret|hash-secret/,
    );
    expect(events).toContainEqual({
      postId: post.id,
      field: "contentMd",
      url: "[external image]",
      reason: "external",
    });
    expect(events).toContainEqual({
      postId: post.id,
      field: "thumbnailUrl",
      url: "https://api.pyosh.com/uploads/missing.png",
      reason: "missing",
    });
  });

  it("rechecks a deletion claim with a current read even after a stale REPEATABLE READ snapshot", async () => {
    const a = await asset({
      retentionStatus: "temporary",
      uploadAdminId: adminId,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const post = await seedPost(categoryId, { contentMd: "unchanged" });
    await db.transaction(async (tx) => {
      await tx
        .select()
        .from(postTable)
        .where(eq(postTable.id, post.id))
        .for("update");
      expect(
        (await tx.select().from(assetTable).where(eq(assetTable.id, a.id)))[0]
          .retentionStatus,
      ).toBe("temporary");
      const failed = await cleanExpired(
        db,
        {
          deleteFile: async () => {
            throw new Error("interrupted");
          },
        },
        app.log,
        a.expiresAt!,
      );
      expect(failed.failed).toBe(1);
      await expect(
        syncPostAssets(
          tx,
          post.id,
          { contentMd: `![](${a.url})` },
          post,
          adminId,
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        invalidReferences: [{ reason: "deleting" }],
      });
    });
    expect(await relations(post.id)).toEqual([]);
    expect(
      (await db.select().from(postTable).where(eq(postTable.id, post.id)))[0]
        .contentMd,
    ).toBe("unchanged");
    expect((await db.select().from(assetTable))[0].retentionStatus).toBe(
      "deleting",
    );
  });

  it("does not promote an expired PATCH asset or overwrite the previous post and relations", async () => {
    const original = await asset();
    const expired = await asset({
      retentionStatus: "temporary",
      uploadAdminId: adminId,
      expiresAt: new Date(Date.now() - 1000),
    });
    const post = (await create({ thumbnailUrl: original.url })).json().post;
    const result = await patch(post.id, {
      thumbnailUrl: expired.url,
      title: "must roll back",
    });
    expect(result.statusCode).toBe(409);
    expect(result.json().invalidReferences).toEqual([
      { field: "thumbnailUrl", url: expired.url, reason: "expired" },
    ]);
    expect(await relations(post.id)).toEqual([original.id]);
    expect(
      (await db.select().from(postTable).where(eq(postTable.id, post.id)))[0],
    ).toMatchObject({ title: post.title, thumbnailUrl: original.url });
  });

  it("resumes a backfill interrupted between post transactions and reports ambiguous mappings separately", async () => {
    const a = await asset({ storageKey: "2026/12/Exact.png" });
    const first = await seedPost(categoryId, { thumbnailUrl: a.url });
    const second = await seedPost(categoryId, {
      contentMd: "![](/uploads/missing.png)",
    });
    const third = await seedPost(categoryId, { thumbnailUrl: a.url });
    await expect(
      backfillPostAssets(db, {
        report: () => {
          throw new Error("interrupted");
        },
      }),
    ).rejects.toThrow("interrupted");
    expect(await relations(first.id)).toEqual([a.id]);
    expect(await relations(third.id)).toEqual([]);
    await backfillPostAssets(db);
    expect(await relations(third.id)).toEqual([a.id]);
    expect(await relations(second.id)).toEqual([]);
    const ambiguous = await seedPost(categoryId, {
      thumbnailUrl: a.url.replace("Exact", "exact"),
    });
    const events: BackfillEvent[] = [];
    await backfillPostAssets(db, { report: (event) => events.push(event) });
    expect(events).toContainEqual({
      postId: ambiguous.id,
      field: "thumbnailUrl",
      url: ambiguous.thumbnailUrl,
      reason: "ambiguous",
    });
    expect(await relations(ambiguous.id)).toEqual([]);
  });

  it("keeps soft-delete/restore references and cascades hard/bulk delete without deleting assets", async () => {
    const a = await asset();
    const p = (await create({ thumbnailUrl: a.url })).json().post;
    const q = (await create({ thumbnailUrl: a.url })).json().post;
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/admin/posts/${p.id}`,
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(204);
    expect(await relations(p.id)).toEqual([a.id]);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/admin/posts/${p.id}/restore`,
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(200);
    expect(await relations(p.id)).toEqual([a.id]);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/admin/posts/${p.id}/hard`,
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: "/admin/posts/bulk",
          headers: { cookie },
          payload: { ids: [q.id], action: "hard_delete" },
        })
      ).statusCode,
    ).toBe(204);
    expect(await db.select().from(postAssetTable)).toEqual([]);
    expect((await db.select().from(assetTable))[0].retentionStatus).toBe(
      "permanent",
    );
  });

  it("manual permanent deletion detaches relations without removing the post, including attachment tombstones", async () => {
    for (const attachmentId of [null, "11111111-1111-4111-8111-111111111111"]) {
      const a = await asset({
        attachmentId,
        uploadAdminId: attachmentId ? adminId : null,
      });
      const p = (await create({ thumbnailUrl: a.url })).json().post;
      const result = await app.inject({
        method: "DELETE",
        url: `/assets/${a.id}`,
        headers: { cookie },
      });
      expect(result.statusCode, result.body).toBe(204);
      expect(await relations(p.id)).toEqual([]);
      expect((await patch(p.id, { title: "retained" })).statusCode).toBe(200);
      expect((await create({ thumbnailUrl: a.url })).statusCode).toBe(409);
    }
  });

  it("backfills every post lifecycle without rewriting content, dates or retention and verifies gaps on rerun", async () => {
    const a = await asset();
    const missing = await seedAsset();
    const expectedIds: number[] = [];
    for (const status of ["draft", "archived", "published"] as const) {
      for (const deletedAt of [null, new Date()]) {
        const p = await seedPost(categoryId, {
          status,
          visibility: "private",
          deletedAt,
          contentMd: `![](${a.url}) ![](/uploads/${missing.storageKey}) ![](https://foreign.test/uploads/x.png)`,
          thumbnailUrl: a.url,
        });
        expectedIds.push(p.id);
      }
    }
    const before = await db.select().from(postTable);
    const events: BackfillEvent[] = [];
    expect(
      (await backfillPostAssets(db, { verifyOnly: true })).mismatches,
    ).toBe(6);
    expect(
      (await backfillPostAssets(db, { report: (event) => events.push(event) }))
        .posts,
    ).toBe(6);
    expect(events.some((event) => event.reason === "external")).toBe(true);
    expect(events.some((event) => event.reason === "missing")).toBe(true);
    expect((await backfillPostAssets(db)).mismatches).toBe(0);
    expect(
      (await backfillPostAssets(db, { verifyOnly: true })).mismatches,
    ).toBe(0);
    for (const id of expectedIds) expect(await relations(id)).toEqual([a.id]);
    expect(await db.select().from(postTable)).toEqual(before);
    expect(
      (await db.select().from(assetTable)).every(
        (row) => row.retentionStatus === "permanent",
      ),
    ).toBe(true);
    await db
      .delete(postAssetTable)
      .where(eq(postAssetTable.postId, expectedIds[0]));
    expect(
      (await backfillPostAssets(db, { verifyOnly: true })).mismatches,
    ).toBe(1);
    await backfillPostAssets(db);
    expect(
      (await backfillPostAssets(db, { verifyOnly: true })).mismatches,
    ).toBe(0);
  });
});
