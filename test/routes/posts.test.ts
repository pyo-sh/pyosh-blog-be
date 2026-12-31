import { join } from "node:path";
import { writeFile, unlink } from "node:fs/promises";
import { FastifyInstance } from "fastify";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { createTestApp, cleanup, injectAuth } from "@test/helpers/app";
import {
  seedAdmin,
  seedAsset,
  seedCategory,
  seedComment,
  seedPost,
  truncateAll,
} from "@test/helpers/seed";
import { getUploadDir } from "@src/shared/uploads";
import { db } from "@src/db/client";
import { postTable, statsDailyTable, tagTable } from "@src/db/schema";

describe("Post Routes", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await cleanup(app);
  });

  beforeEach(async () => {
    await truncateAll();
  });

  // ===== POST /admin/posts =====

  describe("POST /admin/posts", () => {
    it("게시글 생성 성공 (태그 포함) → 201", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      await seedAsset({ storageKey: "my-first-post.jpg" });
      const file = join(getUploadDir(), "my-first-post.jpg");
      await writeFile(file, Buffer.from("test image"));

      const response = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "My First Post",
          contentMd: "# Hello\n\nThis is content.",
          categoryId: category.id,
          thumbnailUrl: "/uploads/my-first-post.jpg",
          status: "published",
          tags: ["typescript", "fastify"],
        },
      });

      expect(response.statusCode).toBe(201);
      await unlink(file);

      const body = response.json();
      expect(body.post).toBeDefined();
      expect(body.post.title).toBe("My First Post");
      expect(body.post.category.id).toBe(category.id);
      expect(body.post.thumbnailUrl).toBe("/uploads/my-first-post.jpg");
      expect(body.post.tags).toHaveLength(2);
      expect(body.post.tags.map((t: { name: string }) => t.name)).toEqual(
        expect.arrayContaining(["typescript", "fastify"]),
      );
    });

    it("thumbnailUrl 빈 문자열은 null로 저장 → 201", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const response = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "Post Without Thumbnail",
          contentMd: "# Hello",
          categoryId: category.id,
          thumbnailUrl: "",
        },
      });

      expect(response.statusCode).toBe(201);
      const body = response.json();
      expect(body.post.thumbnailUrl).toBeNull();
    });

    it("thumbnailUrl에 javascript: 스킴 전달 시 400", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const response = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "Invalid Thumbnail URL",
          contentMd: "# Hello",
          categoryId: category.id,
          thumbnailUrl: "javascript:alert(1)",
        },
      });

      expect(response.statusCode).toBe(400);
    });

    it("필수 필드 누락 (title 없음) → 400", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const response = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          contentMd: "# Hello",
          categoryId: category.id,
        },
      });

      expect(response.statusCode).toBe(400);
    });

    it("비인증 → 403", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/admin/posts",
        payload: {
          title: "My Post",
          contentMd: "# Hello",
          categoryId: 1,
        },
      });

      expect(response.statusCode).toBe(403);
    });

    it("slug가 제목에서 자동 생성된다 → 201", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const response = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "Hello World Post",
          contentMd: "# Hello",
          categoryId: category.id,
        },
      });

      expect(response.statusCode).toBe(201);
      const body = response.json();
      expect(body.post.slug).toMatch(/hello-world-post/);
    });

    it("한글 제목도 유니코드 slug로 생성한다 → 201", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const response = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "한글 제목만 있는 글",
          contentMd: "# 안녕하세요",
          categoryId: category.id,
        },
      });

      expect(response.statusCode).toBe(201);
      expect(response.json().post.slug).toBe("한글-제목만-있는-글");
    });

    it("중복 slug는 생성된 post id를 fallback으로 사용한다 → 201", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const first = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "Duplicate Title",
          contentMd: "# A",
          categoryId: category.id,
        },
      });
      const second = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "Duplicate Title",
          contentMd: "# B",
          categoryId: category.id,
        },
      });

      expect(first.statusCode).toBe(201);
      expect(second.statusCode).toBe(201);
      const firstBody = first.json();
      const secondBody = second.json();
      expect(firstBody.post.slug).toBe("duplicate-title");
      expect(secondBody.post.slug).toBe(String(secondBody.post.id));
    });

    it("제목에서 slug를 만들 수 없으면 생성된 post id를 사용한다 → 201", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const response = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "!!!",
          contentMd: "# Symbols only",
          categoryId: category.id,
        },
      });

      expect(response.statusCode).toBe(201);
      const body = response.json();
      expect(body.post.slug).toBe(String(body.post.id));
    });

    it("id fallback slug가 이미 존재하면 숫자 suffix로 유니크하게 만든다 → 201", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const existingNumericSlug = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "2",
          contentMd: "# Existing numeric slug",
          categoryId: category.id,
        },
      });

      expect(existingNumericSlug.statusCode).toBe(201);
      expect(existingNumericSlug.json().post.slug).toBe("2");

      const response = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "!!!",
          contentMd: "# Symbols only",
          categoryId: category.id,
        },
      });

      expect(response.statusCode).toBe(201);
      const body = response.json();
      expect(body.post.id).toBe(2);
      expect(body.post.slug).toBe("2-2");
    });

    it("status=published + publishedAt 없음 → publishedAt 자동 설정 → 201", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const response = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "Auto Publish",
          contentMd: "# Content",
          categoryId: category.id,
          status: "published",
        },
      });

      expect(response.statusCode).toBe(201);
      const body = response.json();
      expect(body.post.publishedAt).not.toBeNull();
    });

    it("status=published + summary 없음 → contentMd 기반 summary 자동 생성 → 201", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const response = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "Auto Summary",
          contentMd:
            "# Heading\n\n본문 **요약** 문장과 [링크](https://example.com)가 포함됩니다.",
          categoryId: category.id,
          status: "published",
        },
      });

      expect(response.statusCode).toBe(201);
      expect(response.json().post.summary).toBe(
        "Heading 본문 요약 문장과 링크가 포함됩니다.",
      );
    });

    it("summary/description에 null 전달 시 생성 허용 + published summary 자동 생성 → 201", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const response = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "Null Meta Post",
          contentMd: "# Null Heading\n\nnull 메타 필드를 허용합니다.",
          categoryId: category.id,
          status: "published",
          summary: null,
          description: null,
        },
      });

      expect(response.statusCode).toBe(201);
      expect(response.json().post.summary).toBe(
        "Null Heading null 메타 필드를 허용합니다.",
      );
      expect(response.json().post.description).toBeNull();
    });

    it("6번째 pinned 생성 시도는 409 반환", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      for (let i = 0; i < 5; i += 1) {
        await seedPost(category.id, {
          title: `Pinned Create ${i}`,
          slug: `pinned-create-${i}`,
          isPinned: true,
        });
      }

      const response = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "Overflow Pinned Post",
          contentMd: "# Overflow",
          categoryId: category.id,
          isPinned: true,
        },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json().message).toContain("Pinned post limit exceeded");
    });
  });

  // ===== GET /posts =====

  describe("GET /posts", () => {
    it("Public 목록 — published + public 게시글만 반환", async () => {
      const category = await seedCategory();

      // published + public → 노출 대상
      await seedPost(category.id, {
        status: "published",
        visibility: "public",
      });
      // draft → 제외
      await seedPost(category.id, { status: "draft", visibility: "public" });
      // private → 제외
      await seedPost(category.id, {
        status: "published",
        visibility: "private",
      });

      const response = await app.inject({
        method: "GET",
        url: "/posts",
      });

      expect(response.statusCode).toBe(200);

      const body = response.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].status).toBe("published");
      expect(body.data[0].visibility).toBe("public");
      expect(body.meta).toBeDefined();
    });

    it("searchIndexable=false 공개 글도 목록에 포함된다", async () => {
      const category = await seedCategory();
      const post = await seedPost(category.id, {
        title: "Noindex Public Post",
        status: "published",
        visibility: "public",
        searchIndexable: false,
      });

      const response = await app.inject({
        method: "GET",
        url: "/posts",
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().data).toHaveLength(1);
      expect(response.json().data[0]).toMatchObject({
        id: post.id,
        searchIndexable: false,
      });
    });

    it("페이지네이션 동작 — limit=2, 총 3개 → 2개 반환", async () => {
      const category = await seedCategory();

      for (let i = 0; i < 3; i++) {
        await seedPost(category.id, {
          status: "published",
          visibility: "public",
          publishedAt: new Date(Date.now() - i * 1000),
        });
      }

      const response = await app.inject({
        method: "GET",
        url: "/posts?page=1&limit=2",
      });

      expect(response.statusCode).toBe(200);

      const body = response.json();
      expect(body.data).toHaveLength(2);
      expect(body.meta).toBeDefined();
    });

    it("카테고리 필터링 — categoryId 쿼리로 특정 카테고리 게시글만 반환", async () => {
      const cat1 = await seedCategory({ name: "Category A" });
      const cat2 = await seedCategory({ name: "Category B" });

      await seedPost(cat1.id, { status: "published", visibility: "public" });
      await seedPost(cat2.id, { status: "published", visibility: "public" });

      const response = await app.inject({
        method: "GET",
        url: `/posts?categoryId=${cat1.id}`,
      });

      expect(response.statusCode).toBe(200);

      const body = response.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].category.id).toBe(cat1.id);
    });

    it("키워드 검색 — q 파라미터로 제목 매칭", async () => {
      const category = await seedCategory();

      await seedPost(category.id, {
        title: "TypeScript Deep Dive",
        contentMd: "# TS\n\nThis is about TypeScript.",
        status: "published",
        visibility: "public",
      });
      await seedPost(category.id, {
        title: "React Hooks Guide",
        contentMd: "# React\n\nThis is about React.",
        status: "published",
        visibility: "public",
      });

      const response = await app.inject({
        method: "GET",
        url: "/posts?q=TypeScript",
      });

      expect(response.statusCode).toBe(200);

      const body = response.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].title).toBe("TypeScript Deep Dive");
    });

    it("키워드 검색 — q 파라미터로 본문 매칭", async () => {
      const category = await seedCategory();

      await seedPost(category.id, {
        title: "Post A",
        contentMd: "# A\n\nDrizzle ORM is great.",
        status: "published",
        visibility: "public",
      });
      await seedPost(category.id, {
        title: "Post B",
        contentMd: "# B\n\nFastify is fast.",
        status: "published",
        visibility: "public",
      });

      const response = await app.inject({
        method: "GET",
        url: "/posts?q=Drizzle",
      });

      expect(response.statusCode).toBe(200);

      const body = response.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].title).toBe("Post A");
    });

    it("키워드 검색 + 카테고리 필터 조합", async () => {
      const cat1 = await seedCategory({ name: "Category A" });
      const cat2 = await seedCategory({ name: "Category B" });

      await seedPost(cat1.id, {
        title: "Fastify Tutorial",
        contentMd: "# Fastify in cat1",
        status: "published",
        visibility: "public",
      });
      await seedPost(cat2.id, {
        title: "Fastify Advanced",
        contentMd: "# Fastify in cat2",
        status: "published",
        visibility: "public",
      });

      const response = await app.inject({
        method: "GET",
        url: `/posts?q=Fastify&categoryId=${cat1.id}`,
      });

      expect(response.statusCode).toBe(200);

      const body = response.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].title).toBe("Fastify Tutorial");
      expect(body.data[0].category.id).toBe(cat1.id);
    });

    it("태그 필터링 — tagSlug 쿼리로 특정 태그 게시글만 반환", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "TypeScript Post",
          contentMd: "# TS",
          categoryId: category.id,
          status: "published",
          visibility: "public",
          tags: ["typescript"],
        },
      });

      await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "React Post",
          contentMd: "# React",
          categoryId: category.id,
          status: "published",
          visibility: "public",
          tags: ["react"],
        },
      });

      const response = await app.inject({
        method: "GET",
        url: "/posts?tagSlug=typescript",
      });

      expect(response.statusCode).toBe(200);

      const body = response.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].title).toBe("TypeScript Post");
      expect(body.data[0].tags.map((t: { slug: string }) => t.slug)).toContain(
        "typescript",
      );
    });
  });

  // ===== GET /posts/:slug =====

  describe("GET /posts/:slug", () => {
    it("상세 조회 + 이전/다음 네비게이션", async () => {
      const category = await seedCategory();
      const now = Date.now();

      const past = await seedPost(category.id, {
        title: "Past Post",
        status: "published",
        visibility: "public",
        publishedAt: new Date(now - 7200000), // 2시간 전
      });
      const current = await seedPost(category.id, {
        title: "Current Post",
        status: "published",
        visibility: "public",
        publishedAt: new Date(now - 3600000), // 1시간 전
      });
      const future = await seedPost(category.id, {
        title: "Future Post",
        status: "published",
        visibility: "public",
        publishedAt: new Date(now), // 현재
      });

      const response = await app.inject({
        method: "GET",
        url: `/posts/${current.slug}`,
      });

      expect(response.statusCode).toBe(200);

      const body = response.json();
      expect(body.post.slug).toBe(current.slug);
      expect(body.prevPost).not.toBeNull();
      expect(body.prevPost.slug).toBe(past.slug);
      expect(body.nextPost).not.toBeNull();
      expect(body.nextPost.slug).toBe(future.slug);
    });

    it("searchIndexable=false 공개 글도 상세 조회된다", async () => {
      const category = await seedCategory();
      const post = await seedPost(category.id, {
        status: "published",
        visibility: "public",
        searchIndexable: false,
      });

      const response = await app.inject({
        method: "GET",
        url: `/posts/${post.slug}`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().post.searchIndexable).toBe(false);
    });

    it("private published 글은 관리자 쿠키가 있어도 404", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id, {
        status: "published",
        visibility: "private",
      });

      const anonymousResponse = await app.inject({
        method: "GET",
        url: `/posts/${post.slug}`,
      });
      const adminResponse = await app.inject({
        method: "GET",
        url: `/posts/${post.slug}`,
        headers: { cookie },
      });

      expect(anonymousResponse.statusCode).toBe(404);
      expect(adminResponse.statusCode).toBe(404);
    });

    it("이전/다음 글은 public readable 글만 반환한다", async () => {
      const category = await seedCategory();
      const now = Date.now();

      await seedPost(category.id, {
        title: "Private Past",
        status: "published",
        visibility: "private",
        publishedAt: new Date(now - 7200000),
      });
      const publicPast = await seedPost(category.id, {
        title: "Public Past",
        status: "published",
        visibility: "public",
        publishedAt: new Date(now - 5400000),
      });
      const current = await seedPost(category.id, {
        title: "Current Post",
        status: "published",
        visibility: "public",
        publishedAt: new Date(now - 3600000),
      });
      await seedPost(category.id, {
        title: "Draft Future",
        status: "draft",
        visibility: "public",
        publishedAt: new Date(now - 1800000),
      });
      const publicFuture = await seedPost(category.id, {
        title: "Public Future",
        status: "published",
        visibility: "public",
        publishedAt: new Date(now),
      });

      const response = await app.inject({
        method: "GET",
        url: `/posts/${current.slug}`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().prevPost.slug).toBe(publicPast.slug);
      expect(response.json().nextPost.slug).toBe(publicFuture.slug);
    });

    it("존재하지 않는 slug → 404", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/posts/not-existing-slug",
      });

      expect(response.statusCode).toBe(404);
    });
  });

  // ===== PATCH /admin/posts/:id =====

  describe("PATCH /admin/posts/:id", () => {
    it("수정 성공 (태그 변경 포함) → 200", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id, {
        status: "published",
        visibility: "public",
      });

      const response = await app.inject({
        method: "PATCH",
        url: `/admin/posts/${post.id}`,
        headers: { cookie },
        payload: {
          title: "Updated Title",
          thumbnailUrl: "https://cdn.example.com/updated.jpg",
          tags: ["updated-tag"],
        },
      });

      expect(response.statusCode).toBe(200);

      const body = response.json();
      expect(body.post.title).toBe("Updated Title");
      expect(body.post.thumbnailUrl).toBe(
        "https://cdn.example.com/updated.jpg",
      );
      expect(body.post.tags).toHaveLength(1);
      expect(body.post.tags[0].name).toBe("updated-tag");
    });

    it("contentMd 수정 시 contentModifiedAt 갱신 → 200", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id);

      const response = await app.inject({
        method: "PATCH",
        url: `/admin/posts/${post.id}`,
        headers: { cookie },
        payload: { contentMd: "# Updated Content" },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.post.contentModifiedAt).not.toBeNull();
    });

    it("draft에서 published 전환 시 summary가 없으면 자동 생성 → 200", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id, {
        status: "draft",
        summary: null,
        contentMd: "# Draft Title\n\n전환 시 요약을 자동 생성합니다.",
        publishedAt: null,
      });

      const response = await app.inject({
        method: "PATCH",
        url: `/admin/posts/${post.id}`,
        headers: { cookie },
        payload: { status: "published" },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().post.summary).toBe(
        "Draft Title 전환 시 요약을 자동 생성합니다.",
      );
      expect(response.json().post.publishedAt).not.toBeNull();
    });

    it("published 글에서 summary를 null로 비우면 contentMd 기반으로 다시 생성 → 200", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id, {
        status: "published",
        summary: "기존 요약",
        contentMd: "# Updated\n\nsummary regenerated from content.",
      });

      const response = await app.inject({
        method: "PATCH",
        url: `/admin/posts/${post.id}`,
        headers: { cookie },
        payload: { summary: null },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().post.summary).toBe(
        "Updated summary regenerated from content.",
      );
    });

    it("tags=[] 전달 시 태그 전체 제거 → 200", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      // 태그가 있는 게시글 생성
      const createRes = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "Tagged Post",
          contentMd: "# Hello",
          categoryId: category.id,
          tags: ["tag-a", "tag-b"],
        },
      });
      const postId = createRes.json().post.id as number;

      const response = await app.inject({
        method: "PATCH",
        url: `/admin/posts/${postId}`,
        headers: { cookie },
        payload: { tags: [] },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().post.tags).toHaveLength(0);
    });

    it("존재하지 않는 ID → 404", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);

      const response = await app.inject({
        method: "PATCH",
        url: "/admin/posts/99999",
        headers: { cookie },
        payload: { title: "Nope" },
      });

      expect(response.statusCode).toBe(404);
    });

    it("비인증 → 403", async () => {
      const response = await app.inject({
        method: "PATCH",
        url: "/admin/posts/1",
        payload: { title: "Nope" },
      });

      expect(response.statusCode).toBe(403);
    });

    it("이미 pinned인 글은 5개가 있어도 수정 가능 → 200", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const pinnedPost = await seedPost(category.id, { isPinned: true });
      for (let i = 0; i < 4; i += 1) {
        await seedPost(category.id, {
          title: `Pinned ${i}`,
          slug: `pinned-${i}`,
          isPinned: true,
        });
      }

      const response = await app.inject({
        method: "PATCH",
        url: `/admin/posts/${pinnedPost.id}`,
        headers: { cookie },
        payload: { title: "Pinned Title Updated", isPinned: true },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().post.title).toBe("Pinned Title Updated");
      expect(response.json().post.isPinned).toBe(true);
    });

    it("6번째 pinned 시도는 409 반환", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      for (let i = 0; i < 5; i += 1) {
        await seedPost(category.id, {
          title: `Pinned Limit ${i}`,
          slug: `pinned-limit-${i}`,
          isPinned: true,
        });
      }
      const targetPost = await seedPost(category.id, {
        title: "Unpinned Target",
        slug: "unpinned-target",
        isPinned: false,
      });

      const response = await app.inject({
        method: "PATCH",
        url: `/admin/posts/${targetPost.id}`,
        headers: { cookie },
        payload: { isPinned: true },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json().message).toContain("Pinned post limit exceeded");
    });

    it("비정상 빈 slug 글을 수정하면 slug를 복구한다 → 200", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id, {
        title: "초기 제목",
        slug: "",
      });

      const response = await app.inject({
        method: "PATCH",
        url: `/admin/posts/${post.id}`,
        headers: { cookie },
        payload: { title: "복구된 제목" },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().post.slug).toBe("복구된-제목");
    });

    it("legacy -숫자 slug 글을 수정하면 slug를 복구한다 → 200", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id, {
        title: "초기 제목",
        slug: "-2",
      });

      const response = await app.inject({
        method: "PATCH",
        url: `/admin/posts/${post.id}`,
        headers: { cookie },
        payload: { title: "복구된 제목" },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().post.slug).toBe("복구된-제목");
    });
  });

  // ===== GET /admin/posts/:id =====

  describe("GET /admin/posts/:id", () => {
    it("상세 조회 성공 — contentMd 포함 PostDetail 반환 → 200", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id, {
        status: "draft",
        visibility: "private",
      });

      const response = await app.inject({
        method: "GET",
        url: `/admin/posts/${post.id}`,
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.post.id).toBe(post.id);
      expect(body.post.contentMd).toBeDefined();
      expect(body.post.category).toBeDefined();
      expect(body.post.tags).toBeDefined();
    });

    it("category ancestors 반환 — 중첩 카테고리", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const parent = await seedCategory({ name: "Parent", slug: "parent-cat" });
      const child = await seedCategory({
        name: "Child",
        slug: "child-cat",
        parentId: parent.id,
      });
      const post = await seedPost(child.id);

      const response = await app.inject({
        method: "GET",
        url: `/admin/posts/${post.id}`,
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.post.category.name).toBe("Child");
      expect(body.post.category.ancestors).toHaveLength(1);
      expect(body.post.category.ancestors[0].name).toBe("Parent");
    });

    it("category 삭제(trash)된 글 상세도 200으로 반환", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id);

      const deleteCategoryResponse = await app.inject({
        method: "DELETE",
        url: `/categories/${category.id}?action=trash`,
        headers: { cookie },
      });
      expect(deleteCategoryResponse.statusCode).toBe(204);

      const response = await app.inject({
        method: "GET",
        url: `/admin/posts/${post.id}`,
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().post.categoryId).toBeNull();
      expect(response.json().post.category).toBeNull();
    });

    it("존재하지 않는 ID → 404", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);

      const response = await app.inject({
        method: "GET",
        url: "/admin/posts/99999",
        headers: { cookie },
      });

      expect(response.statusCode).toBe(404);
    });

    it("비인증 → 403", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/admin/posts/1",
      });

      expect(response.statusCode).toBe(403);
    });
  });

  // ===== DELETE /admin/posts/:id =====

  describe("DELETE /admin/posts/:id", () => {
    it("Soft Delete → 204", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id);

      const response = await app.inject({
        method: "DELETE",
        url: `/admin/posts/${post.id}`,
        headers: { cookie },
      });

      expect(response.statusCode).toBe(204);
    });

    it("Soft Delete된 글 → Public GET /posts/:slug → 404", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id, {
        status: "published",
        visibility: "public",
      });

      // Soft Delete
      await app.inject({
        method: "DELETE",
        url: `/admin/posts/${post.id}`,
        headers: { cookie },
      });

      // Public 조회 → 404
      const response = await app.inject({
        method: "GET",
        url: `/posts/${post.slug}`,
      });

      expect(response.statusCode).toBe(404);
    });
  });

  // ===== GET /admin/posts =====

  describe("GET /admin/posts", () => {
    it("Admin은 모든 상태 게시글 조회 가능", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      await seedPost(category.id, {
        status: "published",
        visibility: "public",
      });
      await seedPost(category.id, { status: "draft", visibility: "public" });
      await seedPost(category.id, {
        status: "archived",
        visibility: "private",
      });

      const response = await app.inject({
        method: "GET",
        url: "/admin/posts",
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);

      const body = response.json();
      expect(body.data).toHaveLength(3);
    });

    it("status 필터 — status=draft → draft만 반환", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      await seedPost(category.id, { status: "draft" });
      await seedPost(category.id, { status: "published" });
      await seedPost(category.id, { status: "archived" });

      const response = await app.inject({
        method: "GET",
        url: "/admin/posts?status=draft",
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].status).toBe("draft");
    });

    it("visibility 필터 — visibility=private → private만 반환", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      await seedPost(category.id, { visibility: "public" });
      await seedPost(category.id, { visibility: "private" });

      const response = await app.inject({
        method: "GET",
        url: "/admin/posts?visibility=private",
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].visibility).toBe("private");
    });

    it("includeDeleted=true → 삭제된 글 포함", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const post = await seedPost(category.id);
      // soft delete
      await app.inject({
        method: "DELETE",
        url: `/admin/posts/${post.id}`,
        headers: { cookie },
      });

      const withoutDeleted = await app.inject({
        method: "GET",
        url: "/admin/posts",
        headers: { cookie },
      });
      const withDeleted = await app.inject({
        method: "GET",
        url: "/admin/posts?includeDeleted=true",
        headers: { cookie },
      });

      expect(withoutDeleted.json().data).toHaveLength(0);
      expect(withDeleted.json().data).toHaveLength(1);
    });

    it("deletedState=deleted → 삭제된 글만 반환", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const activePost = await seedPost(category.id);
      const deletedPost = await seedPost(category.id);

      await app.inject({
        method: "DELETE",
        url: `/admin/posts/${deletedPost.id}`,
        headers: { cookie },
      });

      const response = await app.inject({
        method: "GET",
        url: "/admin/posts?deletedState=deleted",
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);
      const data = response.json().data as {
        id: number;
        deletedAt: string | null;
      }[];

      expect(data).toHaveLength(1);
      expect(data[0].id).toBe(deletedPost.id);
      expect(data[0].id).not.toBe(activePost.id);
      expect(data[0].deletedAt).not.toBeNull();
    });

    it("deletedState=all → 삭제되지 않은 글과 삭제된 글을 함께 반환", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const activePost = await seedPost(category.id);
      const deletedPost = await seedPost(category.id);

      await app.inject({
        method: "DELETE",
        url: `/admin/posts/${deletedPost.id}`,
        headers: { cookie },
      });

      const response = await app.inject({
        method: "GET",
        url: "/admin/posts?deletedState=all",
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);
      const ids = (response.json().data as { id: number }[]).map(
        (post) => post.id,
      );

      expect(ids).toEqual(
        expect.arrayContaining([activePost.id, deletedPost.id]),
      );
    });

    it("deletedState=active가 있으면 includeDeleted=true보다 우선한다", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const activePost = await seedPost(category.id);
      const deletedPost = await seedPost(category.id);

      await app.inject({
        method: "DELETE",
        url: `/admin/posts/${deletedPost.id}`,
        headers: { cookie },
      });

      const response = await app.inject({
        method: "GET",
        url: "/admin/posts?deletedState=active&includeDeleted=true",
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);
      const data = response.json().data as {
        id: number;
        deletedAt: string | null;
      }[];

      expect(data).toHaveLength(1);
      expect(data[0].id).toBe(activePost.id);
      expect(data[0].id).not.toBe(deletedPost.id);
      expect(data[0].deletedAt).toBeNull();
    });

    it("includeDeleted=true + category 삭제(trash)된 글도 200으로 반환", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id);

      const deleteCategoryResponse = await app.inject({
        method: "DELETE",
        url: `/categories/${category.id}?action=trash`,
        headers: { cookie },
      });
      expect(deleteCategoryResponse.statusCode).toBe(204);

      const response = await app.inject({
        method: "GET",
        url: "/admin/posts?includeDeleted=true",
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);
      const deletedPost = response
        .json()
        .data.find((item: { id: number }) => item.id === post.id);
      expect(deletedPost).toBeDefined();
      expect(deletedPost.categoryId).toBeNull();
      expect(deletedPost.category).toBeNull();
    });

    it("includeDeleted=false 쿼리스트링 → 삭제된 글 제외 (회귀 방지)", async () => {
      // z.coerce.boolean() 은 Boolean("false") === true 로 강제변환되어
      // 이 쿼리를 정확히 오분해하는 버그가 있었다. 문자열 "false" 가
      // deletedAt IS NULL 필터를 유지하는지 명시적으로 확인한다.
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const activePost = await seedPost(category.id);
      const deletedPost = await seedPost(category.id);
      await app.inject({
        method: "DELETE",
        url: `/admin/posts/${deletedPost.id}`,
        headers: { cookie },
      });

      const response = await app.inject({
        method: "GET",
        url: "/admin/posts?includeDeleted=false",
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);
      const data = response.json().data as { id: number }[];
      expect(data).toHaveLength(1);
      expect(data[0].id).toBe(activePost.id);
    });

    it("페이지네이션 — limit=2, 총 3개 → meta.totalCount=3", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      await seedPost(category.id);
      await seedPost(category.id);
      await seedPost(category.id);

      const response = await app.inject({
        method: "GET",
        url: "/admin/posts?limit=2&page=1",
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.data).toHaveLength(2);
      expect(body.meta.total).toBe(3);
      expect(body.meta.totalPages).toBe(2);
    });

    it("sort=totalPageviews&order=desc → 조회수 합계 높은 순으로 반환", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const lowViewsPost = await seedPost(category.id, {
        title: "Low Views Post",
      });
      const highViewsPost = await seedPost(category.id, {
        title: "High Views Post",
      });
      const midViewsPost = await seedPost(category.id, {
        title: "Mid Views Post",
      });

      await db.insert(statsDailyTable).values([
        {
          postId: lowViewsPost.id,
          date: new Date("2026-03-01"),
          pageviews: 5,
          uniques: 3,
        },
        {
          postId: highViewsPost.id,
          date: new Date("2026-03-01"),
          pageviews: 20,
          uniques: 10,
        },
        {
          postId: highViewsPost.id,
          date: new Date("2026-03-02"),
          pageviews: 3,
          uniques: 2,
        },
        {
          postId: midViewsPost.id,
          date: new Date("2026-03-01"),
          pageviews: 11,
          uniques: 5,
        },
      ]);

      const response = await app.inject({
        method: "GET",
        url: "/admin/posts?sort=totalPageviews&order=desc",
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);

      const body = response.json();
      expect(body.data.map((post: { title: string }) => post.title)).toEqual([
        "High Views Post",
        "Mid Views Post",
        "Low Views Post",
      ]);
      expect(
        body.data.map(
          (post: { totalPageviews: number }) => post.totalPageviews,
        ),
      ).toEqual([23, 11, 5]);
    });

    it("sort=totalPageviews&order=asc → 조회수 합계 낮은 순으로 반환", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const zeroViewsPost = await seedPost(category.id, {
        title: "Zero Views Post",
      });
      const lowViewsPost = await seedPost(category.id, {
        title: "Low Views Post",
      });
      const highViewsPost = await seedPost(category.id, {
        title: "High Views Post",
      });

      await db.insert(statsDailyTable).values([
        {
          postId: lowViewsPost.id,
          date: new Date("2026-03-03"),
          pageviews: 2,
          uniques: 1,
        },
        {
          postId: highViewsPost.id,
          date: new Date("2026-03-03"),
          pageviews: 9,
          uniques: 4,
        },
      ]);

      const response = await app.inject({
        method: "GET",
        url: "/admin/posts?sort=totalPageviews&order=asc",
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);

      const body = response.json();
      expect(body.data.map((post: { title: string }) => post.title)).toEqual([
        "Zero Views Post",
        "Low Views Post",
        "High Views Post",
      ]);
      expect(
        body.data.map(
          (post: { totalPageviews: number }) => post.totalPageviews,
        ),
      ).toEqual([0, 2, 9]);
    });

    it("sort=commentCount&order=desc → 댓글 수 높은 순으로 반환", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const noCommentPost = await seedPost(category.id, {
        title: "No Comment Post",
      });
      const oneCommentPost = await seedPost(category.id, {
        title: "One Comment Post",
      });
      const threeCommentPost = await seedPost(category.id, {
        title: "Three Comment Post",
      });

      await seedComment(oneCommentPost.id);
      await seedComment(threeCommentPost.id);
      await seedComment(threeCommentPost.id);
      await seedComment(threeCommentPost.id);

      const response = await app.inject({
        method: "GET",
        url: "/admin/posts?sort=commentCount&order=desc",
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);

      const body = response.json();
      expect(body.data.map((post: { title: string }) => post.title)).toEqual([
        "Three Comment Post",
        "One Comment Post",
        "No Comment Post",
      ]);
      expect(
        body.data.map((post: { commentCount: number }) => post.commentCount),
      ).toEqual([3, 1, 0]);
    });

    it("sort=commentCount&order=asc → 필터/페이지네이션과 함께 댓글 수 낮은 순으로 반환", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const zeroCommentPost = await seedPost(category.id, {
        title: "Zero Comment Post",
        status: "published",
      });
      const oneCommentPost = await seedPost(category.id, {
        title: "One Comment Post",
        status: "published",
      });
      const twoCommentPost = await seedPost(category.id, {
        title: "Two Comment Post",
        status: "published",
      });
      await seedPost(category.id, {
        title: "Draft Post",
        status: "draft",
      });

      await seedComment(oneCommentPost.id);
      await seedComment(twoCommentPost.id);
      await seedComment(twoCommentPost.id);

      const response = await app.inject({
        method: "GET",
        url: "/admin/posts?status=published&sort=commentCount&order=asc&limit=2&page=2",
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);

      const body = response.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].title).toBe("Two Comment Post");
      expect(body.data[0].commentCount).toBe(2);
      expect(body.meta.total).toBe(3);
      expect(body.meta.totalPages).toBe(2);
    });

    it("비인증 → 403", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/admin/posts",
      });

      expect(response.statusCode).toBe(403);
    });
  });

  // ===== GET /admin/posts/pinned-count =====

  describe("GET /admin/posts/pinned-count", () => {
    it("삭제된 글을 제외한 pinned 수를 반환", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      await seedPost(category.id, { isPinned: true });
      await seedPost(category.id, { isPinned: true });
      await seedPost(category.id, { isPinned: false });
      await seedPost(category.id, {
        isPinned: true,
        deletedAt: new Date(),
      });

      const response = await app.inject({
        method: "GET",
        url: "/admin/posts/pinned-count",
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ pinnedCount: 2 });
    });

    it("비인증 → 403", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/admin/posts/pinned-count",
      });

      expect(response.statusCode).toBe(403);
    });
  });

  // ===== GET /posts/slugs =====

  describe("GET /posts/slugs", () => {
    it("발행된 공개 글의 slug + updatedAt 반환", async () => {
      const category = await seedCategory();

      const published = await seedPost(category.id, {
        status: "published",
        visibility: "public",
      });
      // draft → 제외
      await seedPost(category.id, { status: "draft", visibility: "public" });
      // private → 제외
      await seedPost(category.id, {
        status: "published",
        visibility: "private",
      });

      const response = await app.inject({
        method: "GET",
        url: "/posts/slugs",
      });

      expect(response.statusCode).toBe(200);

      const body = response.json();
      expect(body.slugs).toHaveLength(1);
      expect(body.slugs[0].slug).toBe(published.slug);
      expect(body.slugs[0].updatedAt).toBeDefined();
    });

    it("searchIndexable=false 공개 글은 slug 목록에서 제외된다", async () => {
      const category = await seedCategory();
      const visible = await seedPost(category.id, {
        slug: "indexable-slug",
        status: "published",
        visibility: "public",
        searchIndexable: true,
      });
      const noindex = await seedPost(category.id, {
        slug: "noindex-slug",
        status: "published",
        visibility: "public",
        searchIndexable: false,
      });

      const response = await app.inject({
        method: "GET",
        url: "/posts/slugs",
      });

      expect(response.statusCode).toBe(200);
      const slugs = response
        .json()
        .slugs.map((item: { slug: string }) => item.slug);
      expect(slugs).toContain(visible.slug);
      expect(slugs).not.toContain(noindex.slug);
    });

    it("발행된 글이 없으면 빈 배열 반환", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/posts/slugs",
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.slugs).toHaveLength(0);
    });
  });

  // ===== GET /posts - filter param =====

  describe("GET /posts - filter 파라미터 (tag/category/comment)", () => {
    it("filter=tag 로 태그 이름 검색", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "Post with Drizzle tag",
          contentMd: "# Content",
          categoryId: category.id,
          status: "published",
          visibility: "public",
          tags: ["drizzle-orm"],
        },
      });
      await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "Post with React tag",
          contentMd: "# Content",
          categoryId: category.id,
          status: "published",
          visibility: "public",
          tags: ["react"],
        },
      });

      const response = await app.inject({
        method: "GET",
        url: "/posts?q=drizzle&filter=tag",
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].title).toBe("Post with Drizzle tag");
    });

    it("filter=tag, 매칭 태그 없음 → 빈 배열", async () => {
      const category = await seedCategory();
      await seedPost(category.id, {
        status: "published",
        visibility: "public",
      });

      const response = await app.inject({
        method: "GET",
        url: "/posts?q=nonexistenttag&filter=tag",
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().data).toHaveLength(0);
    });

    it("filter=category 로 카테고리 이름 검색", async () => {
      const backend = await seedCategory({ name: "Backend Development" });
      const frontend = await seedCategory({ name: "Frontend Development" });

      await seedPost(backend.id, { status: "published", visibility: "public" });
      await seedPost(frontend.id, {
        status: "published",
        visibility: "public",
      });

      const response = await app.inject({
        method: "GET",
        url: "/posts?q=Backend&filter=category",
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].category.id).toBe(backend.id);
    });

    it("filter=category, 매칭 카테고리 없음 → 빈 배열", async () => {
      const category = await seedCategory({ name: "Existing Category" });
      await seedPost(category.id, {
        status: "published",
        visibility: "public",
      });

      const response = await app.inject({
        method: "GET",
        url: "/posts?q=NonExistentCategory&filter=category",
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().data).toHaveLength(0);
    });

    it("filter=comment 로 댓글 본문 검색", async () => {
      const category = await seedCategory();
      const postA = await seedPost(category.id, {
        title: "Post A",
        status: "published",
        visibility: "public",
      });
      const postB = await seedPost(category.id, {
        title: "Post B",
        status: "published",
        visibility: "public",
      });

      // postA에 "unique keyword" 포함 댓글 추가
      await app.inject({
        method: "POST",
        url: `/posts/${postA.id}/comments`,
        payload: {
          body: "This is a unique keyword comment",
          guestName: "Tester",
          guestEmail: "t@example.com",
          guestPassword: "pass1234",
        },
      });
      // postB에는 다른 댓글
      await app.inject({
        method: "POST",
        url: `/posts/${postB.id}/comments`,
        payload: {
          body: "Different comment here",
          guestName: "Tester",
          guestEmail: "t@example.com",
          guestPassword: "pass1234",
        },
      });

      const response = await app.inject({
        method: "GET",
        url: "/posts?q=unique+keyword&filter=comment",
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].title).toBe("Post A");
    });

    it("filter=comment, 매칭 댓글 없음 → 빈 배열", async () => {
      const category = await seedCategory();
      await seedPost(category.id, {
        status: "published",
        visibility: "public",
      });

      const response = await app.inject({
        method: "GET",
        url: "/posts?q=nomatchcomment&filter=comment",
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().data).toHaveLength(0);
    });
  });

  describe("GET /posts - filter 파라미터", () => {
    it("filter=title 로 제목에서만 검색", async () => {
      const category = await seedCategory();

      await seedPost(category.id, {
        title: "Drizzle ORM Guide",
        contentMd: "# Guide\n\nFastify is great.",
        status: "published",
        visibility: "public",
      });
      await seedPost(category.id, {
        title: "Fastify Tutorial",
        contentMd: "# Tutorial\n\nDrizzle is great.",
        status: "published",
        visibility: "public",
      });

      const response = await app.inject({
        method: "GET",
        url: "/posts?q=Drizzle&filter=title",
      });

      expect(response.statusCode).toBe(200);

      const body = response.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].title).toBe("Drizzle ORM Guide");
    });

    it("filter=content 로 본문에서만 검색", async () => {
      const category = await seedCategory();

      await seedPost(category.id, {
        title: "Post A",
        contentMd: "# A\n\nFastify content here.",
        status: "published",
        visibility: "public",
      });
      await seedPost(category.id, {
        title: "Fastify Post B",
        contentMd: "# B\n\nDrizzle content here.",
        status: "published",
        visibility: "public",
      });

      const response = await app.inject({
        method: "GET",
        url: "/posts?q=Fastify&filter=content",
      });

      expect(response.statusCode).toBe(200);

      const body = response.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].title).toBe("Post A");
    });
  });

  // ===== PostDetail schema - category.ancestors =====

  describe("GET /posts/:slug - category ancestors", () => {
    it("중첩 카테고리의 ancestors 반환", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);

      const parent = await seedCategory({ name: "Programming" });
      const child = await seedCategory({
        name: "TypeScript",
        parentId: parent.id,
      });

      const createRes = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "TypeScript Tips",
          contentMd: "# Tips",
          categoryId: child.id,
          status: "published",
          visibility: "public",
        },
      });

      const { post } = createRes.json();

      const response = await app.inject({
        method: "GET",
        url: `/posts/${post.slug}`,
      });

      expect(response.statusCode).toBe(200);

      const body = response.json();
      expect(body.post.category.id).toBe(child.id);
      expect(body.post.category.ancestors).toHaveLength(1);
      expect(body.post.category.ancestors[0].name).toBe("Programming");
    });
  });

  // ===== PostListItem schema - totalPageviews and commentCount =====

  describe("GET /posts - totalPageviews and commentCount in response", () => {
    it("목록 응답에 totalPageviews와 commentCount 포함", async () => {
      const category = await seedCategory();

      await seedPost(category.id, {
        status: "published",
        visibility: "public",
      });

      const response = await app.inject({
        method: "GET",
        url: "/posts",
      });

      expect(response.statusCode).toBe(200);

      const body = response.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].totalPageviews).toBeDefined();
      expect(body.data[0].commentCount).toBeDefined();
      expect(typeof body.data[0].totalPageviews).toBe("number");
      expect(typeof body.data[0].commentCount).toBe("number");
    });

    it("hidden 루트 댓글 스레드는 public commentCount와 comment 검색에서 제외", async () => {
      const category = await seedCategory();
      const post = await seedPost(category.id, {
        status: "published",
        visibility: "public",
      });

      const hiddenRoot = await seedComment(post.id, {
        body: "숨겨진 루트 댓글",
        status: "hidden",
      });
      await seedComment(post.id, {
        body: "hidden-thread-keyword",
        parentId: hiddenRoot.id,
        depth: 1,
        status: "active",
      });

      const listResponse = await app.inject({
        method: "GET",
        url: "/posts",
      });

      expect(listResponse.statusCode).toBe(200);
      expect(listResponse.json().data[0].commentCount).toBe(0);

      const detailResponse = await app.inject({
        method: "GET",
        url: `/posts/${post.slug}`,
      });

      expect(detailResponse.statusCode).toBe(200);
      expect(detailResponse.json().post.commentCount).toBe(0);

      const searchResponse = await app.inject({
        method: "GET",
        url: "/posts?q=hidden-thread-keyword&filter=comment",
      });

      expect(searchResponse.statusCode).toBe(200);
      expect(searchResponse.json().data).toHaveLength(0);
    });
  });

  // ===== DELETE /admin/posts/:id/hard =====

  describe("DELETE /admin/posts/:id/hard", () => {
    it("Hard Delete → 204, 게시글 영구 삭제", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id);

      const response = await app.inject({
        method: "DELETE",
        url: `/admin/posts/${post.id}/hard`,
        headers: { cookie },
      });

      expect(response.statusCode).toBe(204);

      // Admin GET → 404
      const getResponse = await app.inject({
        method: "GET",
        url: `/admin/posts/${post.id}`,
        headers: { cookie },
      });
      expect(getResponse.statusCode).toBe(404);
    });

    it("Hard Delete → 태그가 다른 게시글에 없으면 고아 태그 삭제", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      // 태그 있는 게시글 생성
      const createRes = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "Tagged Post",
          contentMd: "# Content",
          categoryId: category.id,
          tags: ["orphan-tag"],
        },
      });
      const postId = createRes.json().post.id;

      // Hard Delete
      const response = await app.inject({
        method: "DELETE",
        url: `/admin/posts/${postId}/hard`,
        headers: { cookie },
      });
      expect(response.statusCode).toBe(204);

      // 태그 DB에서 직접 조회 → 없어야 함
      const rows = await db
        .select()
        .from(tagTable)
        .where(eq(tagTable.slug, "orphan-tag"));
      expect(rows).toHaveLength(0);
    });

    it("Hard Delete → 태그가 다른 게시글에 있으면 유지", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      // 두 게시글에 같은 태그
      const res1 = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "Post 1",
          contentMd: "# Content",
          categoryId: category.id,
          tags: ["shared-tag"],
        },
      });
      await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "Post 2",
          contentMd: "# Content",
          categoryId: category.id,
          tags: ["shared-tag"],
        },
      });
      const postId = res1.json().post.id;

      // 첫 번째 게시글 Hard Delete
      const response = await app.inject({
        method: "DELETE",
        url: `/admin/posts/${postId}/hard`,
        headers: { cookie },
      });
      expect(response.statusCode).toBe(204);

      // 태그 DB에서 직접 조회 → 두 번째 게시글에 남아 있어야 함
      const rows = await db
        .select()
        .from(tagTable)
        .where(eq(tagTable.slug, "shared-tag"));
      expect(rows).toHaveLength(1);
    });

    it("존재하지 않는 게시글 Hard Delete → 404", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);

      const response = await app.inject({
        method: "DELETE",
        url: "/admin/posts/99999/hard",
        headers: { cookie },
      });
      expect(response.statusCode).toBe(404);
    });
  });

  // ===== PUT /admin/posts/:id/restore =====

  describe("PUT /admin/posts/:id/restore", () => {
    it("복원 성공 → 200, deletedAt이 null", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id);

      // Soft Delete
      await app.inject({
        method: "DELETE",
        url: `/admin/posts/${post.id}`,
        headers: { cookie },
      });

      // Restore
      const response = await app.inject({
        method: "PUT",
        url: `/admin/posts/${post.id}/restore`,
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().post.deletedAt).toBeNull();
    });

    it("pinned 복원으로 6개가 되면 409 반환", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      for (let i = 0; i < 5; i += 1) {
        await seedPost(category.id, {
          title: `Pinned Restore ${i}`,
          slug: `pinned-restore-${i}`,
          isPinned: true,
        });
      }
      const deletedPinnedPost = await seedPost(category.id, {
        title: "Deleted Pinned Post",
        slug: "deleted-pinned-post",
        isPinned: true,
        deletedAt: new Date(),
      });

      const response = await app.inject({
        method: "PUT",
        url: `/admin/posts/${deletedPinnedPost.id}/restore`,
        headers: { cookie },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json().message).toContain("Pinned post limit exceeded");
    });

    it("카테고리가 null인 글 복원 시 400 반환", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id);

      const deleteCategoryResponse = await app.inject({
        method: "DELETE",
        url: `/categories/${category.id}?action=trash`,
        headers: { cookie },
      });
      expect(deleteCategoryResponse.statusCode).toBe(204);

      const response = await app.inject({
        method: "PUT",
        url: `/admin/posts/${post.id}/restore`,
        headers: { cookie },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().message).toContain(
        "카테고리가 없는 게시글은 복원할 수 없습니다",
      );
    });
  });

  // ===== PATCH /admin/posts/bulk =====

  describe("PATCH /admin/posts/bulk", () => {
    it("action=update: categoryId 일괄 변경 → 204", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const cat1 = await seedCategory({ name: "Cat1" });
      const cat2 = await seedCategory({ name: "Cat2" });

      const post1 = await seedPost(cat1.id);
      const post2 = await seedPost(cat1.id);

      const response = await app.inject({
        method: "PATCH",
        url: "/admin/posts/bulk",
        headers: { cookie },
        payload: {
          ids: [post1.id, post2.id],
          action: "update",
          categoryId: cat2.id,
        },
      });

      expect(response.statusCode).toBe(204);

      const getRes = await app.inject({
        method: "GET",
        url: `/admin/posts/${post1.id}`,
        headers: { cookie },
      });
      expect(getRes.json().post.categoryId).toBe(cat2.id);
    });

    it("action=update: commentStatus 일괄 변경 → 204", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const post1 = await seedPost(category.id);
      const post2 = await seedPost(category.id);

      const response = await app.inject({
        method: "PATCH",
        url: "/admin/posts/bulk",
        headers: { cookie },
        payload: {
          ids: [post1.id, post2.id],
          action: "update",
          commentStatus: "locked",
        },
      });

      expect(response.statusCode).toBe(204);

      const getRes = await app.inject({
        method: "GET",
        url: `/admin/posts/${post1.id}`,
        headers: { cookie },
      });
      expect(getRes.json().post.commentStatus).toBe("locked");
    });

    it("action=update: 존재하지 않는 categoryId → 404", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id);

      const response = await app.inject({
        method: "PATCH",
        url: "/admin/posts/bulk",
        headers: { cookie },
        payload: { ids: [post.id], action: "update", categoryId: 99999 },
      });

      expect(response.statusCode).toBe(404);
    });

    it("action=update: categoryId, commentStatus 모두 없으면 → 400", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id);

      const response = await app.inject({
        method: "PATCH",
        url: "/admin/posts/bulk",
        headers: { cookie },
        payload: { ids: [post.id], action: "update" },
      });

      expect(response.statusCode).toBe(400);
    });

    it("action=soft_delete: 일괄 소프트 삭제 → 204", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const post1 = await seedPost(category.id);
      const post2 = await seedPost(category.id);

      const response = await app.inject({
        method: "PATCH",
        url: "/admin/posts/bulk",
        headers: { cookie },
        payload: { ids: [post1.id, post2.id], action: "soft_delete" },
      });

      expect(response.statusCode).toBe(204);

      // includeDeleted=true로 조회 시 deletedAt이 있어야 함
      const listRes = await app.inject({
        method: "GET",
        url: "/admin/posts?includeDeleted=true",
        headers: { cookie },
      });
      const data = listRes.json().data;
      const deleted = data.filter(
        (p: { id: number; deletedAt: string | null }) =>
          (p.id === post1.id || p.id === post2.id) && p.deletedAt !== null,
      );
      expect(deleted).toHaveLength(2);
    });

    it("action=restore: 일괄 복원 → 204", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const post1 = await seedPost(category.id);
      const post2 = await seedPost(category.id);

      // 먼저 소프트 삭제
      await app.inject({
        method: "PATCH",
        url: "/admin/posts/bulk",
        headers: { cookie },
        payload: { ids: [post1.id, post2.id], action: "soft_delete" },
      });

      // 복원
      const response = await app.inject({
        method: "PATCH",
        url: "/admin/posts/bulk",
        headers: { cookie },
        payload: { ids: [post1.id, post2.id], action: "restore" },
      });

      expect(response.statusCode).toBe(204);

      const getRes = await app.inject({
        method: "GET",
        url: `/admin/posts/${post1.id}`,
        headers: { cookie },
      });
      expect(getRes.json().post.deletedAt).toBeNull();
    });

    it("action=restore: categoryId=null 글 포함 시 400", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id);

      const deleteCategoryResponse = await app.inject({
        method: "DELETE",
        url: `/categories/${category.id}?action=trash`,
        headers: { cookie },
      });
      expect(deleteCategoryResponse.statusCode).toBe(204);

      const response = await app.inject({
        method: "PATCH",
        url: "/admin/posts/bulk",
        headers: { cookie },
        payload: { ids: [post.id], action: "restore" },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().message).toContain(
        "카테고리가 없는 게시글은 복원할 수 없습니다",
      );

      const [row] = await db
        .select()
        .from(postTable)
        .where(eq(postTable.id, post.id));
      expect(row?.deletedAt).not.toBeNull();
    });

    it("action=restore: pinned 복원으로 6개가 되면 409", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      for (let i = 0; i < 5; i += 1) {
        await seedPost(category.id, {
          title: `Pinned Bulk Restore ${i}`,
          slug: `pinned-bulk-restore-${i}`,
          isPinned: true,
        });
      }
      const deletedPinnedPost = await seedPost(category.id, {
        title: "Deleted Bulk Pinned Post",
        slug: "deleted-bulk-pinned-post",
        isPinned: true,
        deletedAt: new Date(),
      });

      const response = await app.inject({
        method: "PATCH",
        url: "/admin/posts/bulk",
        headers: { cookie },
        payload: { ids: [deletedPinnedPost.id], action: "restore" },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json().message).toContain("Pinned post limit exceeded");
    });

    it("action=hard_delete: 일괄 영구 삭제 → 204", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      const post1 = await seedPost(category.id);
      const post2 = await seedPost(category.id);

      const response = await app.inject({
        method: "PATCH",
        url: "/admin/posts/bulk",
        headers: { cookie },
        payload: { ids: [post1.id, post2.id], action: "hard_delete" },
      });

      expect(response.statusCode).toBe(204);

      const getRes = await app.inject({
        method: "GET",
        url: `/admin/posts/${post1.id}`,
        headers: { cookie },
      });
      expect(getRes.statusCode).toBe(404);
    });

    it("action=hard_delete: 고아 태그 삭제, 공유 태그 유지", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();

      // post1: orphan-tag-bulk (다른 글 없음)
      const res1 = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "Bulk Post 1",
          contentMd: "# Content",
          categoryId: category.id,
          tags: ["orphan-tag-bulk"],
        },
      });
      // post2: shared-tag-bulk (post3과 공유)
      const res2 = await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "Bulk Post 2",
          contentMd: "# Content",
          categoryId: category.id,
          tags: ["shared-tag-bulk"],
        },
      });
      // post3: shared-tag-bulk 공유
      await app.inject({
        method: "POST",
        url: "/admin/posts",
        headers: { cookie },
        payload: {
          title: "Bulk Post 3",
          contentMd: "# Content",
          categoryId: category.id,
          tags: ["shared-tag-bulk"],
        },
      });

      const bulkRes = await app.inject({
        method: "PATCH",
        url: "/admin/posts/bulk",
        headers: { cookie },
        payload: {
          ids: [res1.json().post.id, res2.json().post.id],
          action: "hard_delete",
        },
      });
      expect(bulkRes.statusCode).toBe(204);

      // orphan-tag-bulk → 삭제됨
      const orphanRows = await db
        .select()
        .from(tagTable)
        .where(eq(tagTable.slug, "orphan-tag-bulk"));
      expect(orphanRows).toHaveLength(0);

      // shared-tag-bulk → post3에 남아있으므로 유지
      const sharedRows = await db
        .select()
        .from(tagTable)
        .where(eq(tagTable.slug, "shared-tag-bulk"));
      expect(sharedRows).toHaveLength(1);
    });

    it("중복 ids 허용 — 존재하는 게시글이면 204", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id);

      const response = await app.inject({
        method: "PATCH",
        url: "/admin/posts/bulk",
        headers: { cookie },
        payload: { ids: [post.id, post.id], action: "soft_delete" },
      });

      expect(response.statusCode).toBe(204);
    });

    it("action!=update에서 categoryId 전달 시 → 400", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id);
      const cat2 = await seedCategory({ name: "Cat2" });

      const response = await app.inject({
        method: "PATCH",
        url: "/admin/posts/bulk",
        headers: { cookie },
        payload: { ids: [post.id], action: "soft_delete", categoryId: cat2.id },
      });

      expect(response.statusCode).toBe(400);
    });

    it("ids 중 하나라도 존재하지 않으면 전체 실패 → 404", async () => {
      await seedAdmin();
      const cookie = await injectAuth(app);
      const category = await seedCategory();
      const post = await seedPost(category.id);

      const response = await app.inject({
        method: "PATCH",
        url: "/admin/posts/bulk",
        headers: { cookie },
        payload: { ids: [post.id, 99999], action: "soft_delete" },
      });

      expect(response.statusCode).toBe(404);

      // post는 삭제되지 않아야 함 (트랜잭션 롤백)
      const getRes = await app.inject({
        method: "GET",
        url: `/admin/posts/${post.id}`,
        headers: { cookie },
      });
      expect(getRes.json().post.deletedAt).toBeNull();
    });

    it("비인증 → 403", async () => {
      const response = await app.inject({
        method: "PATCH",
        url: "/admin/posts/bulk",
        payload: { ids: [1], action: "soft_delete" },
      });
      expect(response.statusCode).toBe(403);
    });
  });
});
