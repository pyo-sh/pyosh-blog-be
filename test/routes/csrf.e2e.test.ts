import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { FastifyInstance, type InjectOptions } from "fastify";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  cleanup,
  TEST_ADMIN_USERNAME,
  TEST_ADMIN_PASSWORD,
} from "@test/helpers/app";
import { env } from "@src/shared/env";
import { seedAdmin, truncateAll } from "@test/helpers/seed";

function getSessionCookie(setCookie: string | string[] | undefined): string {
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;

  if (!raw) {
    throw new Error("No session cookie in response");
  }

  return raw.split(";")[0];
}

async function createRealCsrfApp(
  mode: "development" | "production" = "development",
): Promise<FastifyInstance> {
  vi.resetModules();
  vi.doMock("@src/shared/env", async () => {
    const actual =
      await vi.importActual<typeof import("@src/shared/env")>(
        "@src/shared/env",
      );

    return {
      ...actual,
      env: {
        ...actual.env,
        NODE_ENV: mode,
        ...(mode === "production"
          ? {
              CLIENT_URL: "https://blog.example.test",
              SESSION_COOKIE_DOMAIN: ".example.test",
              TRUSTED_PROXY_RANGES: "172.18.0.10/32",
            }
          : {}),
      },
    };
  });

  await mkdir("uploads", { recursive: true });

  const { buildApp } = await import("@src/app");
  const app = await buildApp();
  await app.ready();

  return app;
}

describe("CSRF Route Wiring", () => {
  let app: FastifyInstance;
  let uploadDir: string;

  beforeAll(async () => {
    uploadDir = await mkdtemp(join(tmpdir(), "asset-csrf-"));
    vi.stubEnv("UPLOAD_DIR", uploadDir);
    app = await createRealCsrfApp();
  });

  afterAll(async () => {
    await cleanup(app);
    await rm(uploadDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.doUnmock("@src/shared/env");
    vi.resetModules();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  it("rejects guestbook creation when the issued session cookie is missing its CSRF token", async () => {
    const csrfResponse = await app.inject({
      method: "GET",
      url: "/auth/csrf-token",
    });

    const sessionCookie = getSessionCookie(csrfResponse.headers["set-cookie"]);

    const response = await app.inject({
      method: "POST",
      url: "/guestbook",
      headers: {
        cookie: sessionCookie,
      },
      payload: {
        body: "csrf 미설정 요청",
        guestName: "방문자",
        guestEmail: "visitor@example.com",
        guestPassword: "pass1234",
      },
    });

    expect(response.statusCode).toBe(403);
  });

  it("accepts guestbook creation with the token and cookie issued by /auth/csrf-token", async () => {
    const csrfResponse = await app.inject({
      method: "GET",
      url: "/auth/csrf-token",
    });

    const { token } = csrfResponse.json();
    const sessionCookie = getSessionCookie(csrfResponse.headers["set-cookie"]);

    const response = await app.inject({
      method: "POST",
      url: "/guestbook",
      headers: {
        cookie: sessionCookie,
        "x-csrf-token": token,
      },
      payload: {
        body: "csrf 검증 통과",
        guestName: "방문자",
        guestEmail: "visitor@example.com",
        guestPassword: "pass1234",
      },
    });

    expect(response.statusCode).toBe(201);
    expect(response.json().data.body).toBe("csrf 검증 통과");
  });
  it.each(["development", "production"] as const)(
    "enforces temporary upload CSRF and supports credentialed preflight and static access (%s)",
    async (mode) => {
      await seedAdmin();
      const target =
        mode === "production" ? await createRealCsrfApp(mode) : app;
      const origin =
        mode === "production" ? "https://blog.example.test" : env.CLIENT_URL;
      const remoteAddress = mode === "production" ? "172.18.0.10" : "127.0.0.1";
      const proxyHeaders: Record<string, string> =
        mode === "production"
          ? {
              "x-forwarded-proto": "https",
              "x-forwarded-host": "api.example.test",
            }
          : {};
      const inject = (options: InjectOptions) =>
        target.inject({
          ...options,
          remoteAddress,
          headers: { ...proxyHeaders, ...options.headers },
        });
      try {
        const login = await inject({
          method: "POST",
          url: "/auth/admin/login",
          payload: {
            username: TEST_ADMIN_USERNAME,
            password: TEST_ADMIN_PASSWORD,
          },
        });
        expect(login.statusCode).toBe(200);
        if (mode === "production")
          expect(login.headers["set-cookie"]).toContain("Secure");
        const cookie = getSessionCookie(login.headers["set-cookie"]);
        const preflight = await inject({
          method: "OPTIONS",
          url: "/assets/upload/temporary",
          headers: {
            origin,
            "access-control-request-method": "POST",
            "access-control-request-headers": "content-type,x-csrf-token",
          },
        });
        expect(preflight.statusCode).toBe(204);
        expect(preflight.headers["access-control-allow-origin"]).toBe(origin);
        expect(preflight.headers["access-control-allow-credentials"]).toBe(
          "true",
        );
        const tokenResponse = await inject({
          method: "GET",
          url: "/auth/csrf-token",
          headers: { cookie, origin },
        });
        const token = tokenResponse.json().token;
        const boundary = "csrf-asset-test";
        const id = randomUUID();
        const svg =
          '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>';
        const payload = `--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n${JSON.stringify([{ attachmentId: id }])}\r\n--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="image.svg"\r\nContent-Type: image/svg+xml\r\n\r\n${svg}\r\n--${boundary}--\r\n`;
        const headers = {
          cookie,
          origin,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        };
        expect(
          (
            await inject({
              method: "POST",
              url: "/assets/upload/temporary",
              headers,
              payload,
            })
          ).statusCode,
        ).toBe(403);
        const response = await inject({
          method: "POST",
          url: "/assets/upload/temporary",
          headers: { ...headers, "x-csrf-token": token },
          payload,
        });
        expect(response.statusCode).toBe(201);
        expect(response.headers["access-control-allow-origin"]).toBe(origin);
        const asset = response.json().assets[0];
        const image = await inject({
          method: "GET",
          url: asset.url,
          headers: { origin },
        });
        expect(image.body).toBe(svg);
        expect(image.headers["content-security-policy"]).toContain("sandbox;");
        expect(image.headers["content-security-policy"]).not.toContain(
          "allow-same-origin",
        );
        expect(image.headers["cross-origin-resource-policy"]).toBe(
          mode === "production" ? "same-site" : "cross-origin",
        );
        const sameOrigin = await inject({
          method: "POST",
          url: "/assets/upload/temporary",
          headers: {
            cookie,
            "content-type": headers["content-type"],
            "x-csrf-token": token,
          },
          payload,
        });
        expect(sameOrigin.json()).toEqual(response.json());
      } finally {
        if (target !== app) await cleanup(target);
      }
    },
  );
});
