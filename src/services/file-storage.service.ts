import { createHash, randomUUID } from "crypto";
import * as fs from "fs/promises";
import * as path from "path";
import { imageSize } from "image-size";
import { SaxesParser } from "saxes";
import type { MultipartFile } from "@fastify/multipart";
import { HttpError } from "@src/errors/http-error";
import { getUploadDir } from "@src/shared/uploads";

/**
 * 파일 저장 설정 상수
 */
const ALLOWED_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/svg+xml",
];
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

/**
 * MIME 타입별 magic bytes (파일 헤더)
 * SVG는 텍스트 기반이므로 검증 대상 외
 */
const MAGIC_BYTES: Record<string, number[]> = {
  "image/jpeg": [0xff, 0xd8, 0xff],
  "image/png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  "image/gif": [0x47, 0x49, 0x46, 0x38],
};

function validateMagicBytes(buffer: Buffer, mimeType: string): boolean {
  const expected = MAGIC_BYTES[mimeType];
  if (!expected) return true;

  return expected.every((byte, i) => buffer[i] === byte);
}

function validateWebP(buffer: Buffer): boolean {
  if (buffer.length < 12) return false;

  return (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  );
}

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const MAX_SVG_DEPTH = 128;
const SVG_ELEMENTS = new Set([
  "svg",
  "g",
  "defs",
  "symbol",
  "title",
  "desc",
  "metadata",
  "style",
  "switch",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "linearGradient",
  "radialGradient",
  "stop",
  "clipPath",
  "mask",
  "pattern",
  "marker",
  "filter",
  "feBlend",
  "feColorMatrix",
  "feComponentTransfer",
  "feComposite",
  "feConvolveMatrix",
  "feDiffuseLighting",
  "feDisplacementMap",
  "feDistantLight",
  "feDropShadow",
  "feFlood",
  "feFuncA",
  "feFuncB",
  "feFuncG",
  "feFuncR",
  "feGaussianBlur",
  "feMerge",
  "feMergeNode",
  "feMorphology",
  "feOffset",
  "fePointLight",
  "feSpecularLighting",
  "feSpotLight",
  "feTile",
  "feTurbulence",
]);

function validateSvg(buffer: Buffer): boolean {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    const parser = new SaxesParser({ xmlns: true });
    let valid = true;
    let rootSeen = false;
    let depth = 0;
    parser.on("error", (error) => {
      throw error;
    });
    // opentagstart fires before namespace resolution, whose cost grows with depth.
    parser.on("opentagstart", () => {
      depth++;
      if (depth > MAX_SVG_DEPTH) throw new Error("SVG nesting limit exceeded.");
    });
    parser.on("closetag", () => {
      depth--;
    });
    parser.on("doctype", () => {
      valid = false;
    });
    parser.on("processinginstruction", () => {
      valid = false;
    });
    parser.on("xmldecl", (declaration) => {
      if (
        declaration.encoding &&
        declaration.encoding.toLowerCase() !== "utf-8"
      )
        valid = false;
    });
    parser.on("opentag", (tag) => {
      if (!rootSeen) {
        rootSeen = true;
        if (tag.local !== "svg") valid = false;
      }
      if (
        (tag.uri !== SVG_NAMESPACE && tag.uri !== "") ||
        !SVG_ELEMENTS.has(tag.local)
      )
        valid = false;
      for (const attribute of Object.values(tag.attributes)) {
        if (attribute.uri === "http://www.w3.org/2000/xmlns/") continue;
        if (
          /^on/i.test(attribute.local) ||
          /^(href|src|base)$/i.test(attribute.local) ||
          /javascript\s*:/i.test(attribute.value)
        )
          valid = false;
      }
    });
    parser.write(text).close();

    return valid && rootSeen;
  } catch {
    return false;
  }
}

function validateFileContent(buffer: Buffer, mimeType: string): boolean {
  if (mimeType === "image/webp") {
    return validateWebP(buffer);
  }

  if (mimeType === "image/svg+xml") {
    return validateSvg(buffer);
  }

  return validateMagicBytes(buffer, mimeType);
}

/**
 * 라우트에서 스트림을 미리 버퍼링한 파일 데이터
 * multipart 스트림은 route handler에서 즉시 소비해야 hang을 방지할 수 있음
 */
export interface BufferedFile {
  filename: string;
  mimetype: string;
  buffer: Buffer;
  truncated: boolean;
}

/**
 * 파일 저장 결과
 */
export interface SaveFileResult {
  storageKey: string;
  mimeType: string;
  sizeBytes: number;
  width?: number;
  height?: number;
}

/**
 * 로컬 디스크에 파일을 저장하고 관리하는 서비스
 */
export class FileStorageService {
  private readonly uploadDir = getUploadDir();
  /**
   * MultipartFile을 스트림에서 읽어 BufferedFile로 변환
   * route handler 내 async iterator 루프에서 호출해야 함
   * @fastify/multipart가 fileSize 한도 초과 시 FST_REQ_FILE_TOO_LARGE를 throw → payloadTooLarge로 변환
   */
  static async bufferFile(file: MultipartFile): Promise<BufferedFile> {
    let buffer: Buffer;
    let truncated = false;

    try {
      buffer = await file.toBuffer();
    } catch (err) {
      const ferr = err as { code?: string };
      if (ferr.code === "FST_REQ_FILE_TOO_LARGE") {
        throw HttpError.payloadTooLarge(
          `파일 크기가 제한을 초과했습니다. 최대 ${MAX_FILE_SIZE / 1024 / 1024}MB`,
        );
      }
      throw err;
    }

    truncated = file.file.truncated;

    return {
      filename: file.filename,
      mimetype: file.mimetype,
      buffer,
      truncated,
    };
  }

  prepareFile(
    buffered: BufferedFile,
    canonicalExtension = false,
  ): SaveFileResult {
    // 1. 파일 크기 초과 검증 (multipart plugin 레벨에서 truncate된 경우)
    if (buffered.truncated) {
      throw HttpError.payloadTooLarge(
        `파일 크기가 제한을 초과했습니다. 최대 ${MAX_FILE_SIZE / 1024 / 1024}MB`,
      );
    }

    // 2. MIME 타입 검증
    if (!ALLOWED_MIME_TYPES.includes(buffered.mimetype)) {
      throw HttpError.badRequest(
        `지원하지 않는 파일 형식입니다. 허용된 형식: ${ALLOWED_MIME_TYPES.join(", ")}`,
      );
    }

    const { buffer } = buffered;
    const sizeBytes = buffer.length;

    // 3. Magic bytes 검증 (MIME 위조 차단)
    if (!validateFileContent(buffer, buffered.mimetype)) {
      throw HttpError.badRequest("파일 형식이 올바르지 않습니다");
    }

    // 4. 파일 크기 검증 (2차 방어)
    if (sizeBytes > MAX_FILE_SIZE) {
      throw HttpError.payloadTooLarge(
        `파일 크기가 제한을 초과했습니다. 최대 ${MAX_FILE_SIZE / 1024 / 1024}MB`,
      );
    }

    // 5. 저장 경로 생성 (날짜별 분류: uploads/YYYY/MM/)
    const now = new Date();
    const year = now.getFullYear().toString();
    const month = (now.getMonth() + 1).toString().padStart(2, "0");
    // 6. 파일명 생성 (UUID + 확장자)
    const extension = canonicalExtension
      ? `.${buffered.mimetype === "image/svg+xml" ? "svg" : buffered.mimetype.split("/")[1]}`
      : path.extname(buffered.filename);
    const fileName = `${randomUUID()}${extension}`;
    // 8. 상대 경로 반환 (storageKey)
    const storageKey = path.posix.join(year, month, fileName);

    // 9. 이미지 크기 추출 (SVG 등 추출 불가 시 undefined)
    let width: number | undefined;
    let height: number | undefined;
    try {
      const dimensions = imageSize(buffer);
      width = dimensions.width;
      height = dimensions.height;
    } catch {
      // 크기 추출 실패는 무시 (nullable)
    }

    return {
      storageKey,
      mimeType: buffered.mimetype,
      sizeBytes,
      width,
      height,
    };
  }

  /** Write to the previously reserved storage key. Reuse a complete file on retry. */
  async writePreparedFile(storageKey: string, buffer: Buffer): Promise<void> {
    const filePath = this.getFilePath(storageKey);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await this.clearStagingDirectory(storageKey);
    let matches = false;
    try {
      const existing = await fs.readFile(filePath);
      matches = existing.equals(buffer);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (matches) {
      const file = await fs.open(filePath, "r+");
      try {
        await file.sync();
      } finally {
        await file.close();
      }
    } else {
      // A writer whose database connection has been lost cannot truncate a completed file.
      // Only publish a complete, synchronized file using an atomic rename on the same filesystem.
      const stagingDirectory = this.stagingDirectory(storageKey);
      await fs.mkdir(stagingDirectory, { recursive: true });
      const stagingPath = path.join(stagingDirectory, `${randomUUID()}.upload`);
      const file = await fs.open(stagingPath, "wx");
      try {
        try {
          await file.writeFile(buffer);
          await file.sync();
        } finally {
          await file.close();
        }
        await fs.rename(stagingPath, filePath);
        await this.removeEmptyDirectory(stagingDirectory);
      } catch (error) {
        try {
          await this.unlinkIfExists(stagingPath);
          await this.removeEmptyDirectory(stagingDirectory);
        } catch (cleanupError) {
          console.error(
            `Failed to clean staging file: ${stagingPath}`,
            cleanupError,
          );
        }
        throw error;
      }
    }
    // Flush the file entry and all date-directory entries through the upload root.
    // Repeat on recovery because a prior attempt may have failed after file synchronization.
    const uploadRoot = path.resolve(this.uploadDir);
    let directory = path.dirname(path.resolve(filePath));
    while (true) {
      await this.syncDirectory(directory);
      if (directory === uploadRoot) break;
      directory = path.dirname(directory);
    }
  }

  /**
   * 파일 삭제 (idempotent)
   * @param storageKey 저장 키
   */
  async deleteFile(storageKey: string): Promise<void> {
    const filePath = this.getFilePath(storageKey);

    await this.clearStagingDirectory(storageKey);
    await this.unlinkIfExists(filePath);
    // Persist the unlink before callers finalize a deletion. If an earlier attempt
    // already removed the file or directory, synchronize the nearest existing parent.
    await this.syncNearestDirectory(path.dirname(path.resolve(filePath)));
  }

  /** Remove only abandoned staging files belonging to a recorded storage key. */
  async deleteStagedFiles(storageKey: string): Promise<void> {
    await this.clearStagingDirectory(storageKey);
    await this.syncNearestDirectory(
      path.dirname(path.resolve(this.getFilePath(storageKey))),
    );
  }

  /**
   * 파일 전체 경로 반환 (Path Traversal 방지)
   * @param storageKey 저장 키
   * @returns 전체 파일 경로
   */
  getFilePath(storageKey: string): string {
    // Path Traversal 공격 방지
    if (storageKey.includes("..")) {
      throw HttpError.badRequest("잘못된 파일 경로입니다");
    }

    return path.join(this.uploadDir, storageKey);
  }

  /**
   * 업로드 디렉토리 생성 (서버 시작 시 1회 호출)
   */
  async ensureUploadDir(): Promise<void> {
    await fs.mkdir(this.uploadDir, { recursive: true });
  }

  private stagingDirectory(storageKey: string): string {
    const keyDigest = createHash("sha256").update(storageKey).digest("hex");

    return path.join(
      path.dirname(this.getFilePath(storageKey)),
      `.${keyDigest}.upload`,
    );
  }

  private async clearStagingDirectory(storageKey: string): Promise<void> {
    const directory = this.stagingDirectory(storageKey);
    let entries: string[];
    try {
      entries = await fs.readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const attempts = entries.filter((name) =>
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.upload$/.test(
        name,
      ),
    );
    await Promise.all(
      attempts.map((name) => this.unlinkIfExists(path.join(directory, name))),
    );
    await this.removeEmptyDirectory(directory);
  }

  private async removeEmptyDirectory(directory: string): Promise<void> {
    try {
      await fs.rmdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private async syncNearestDirectory(directory: string): Promise<void> {
    while (true) {
      try {
        await this.syncDirectory(directory);
        break;
      } catch (error) {
        const parent = path.dirname(directory);
        if (
          (error as NodeJS.ErrnoException).code !== "ENOENT" ||
          parent === directory
        )
          throw error;
        directory = parent;
      }
    }
  }

  private async unlinkIfExists(filePath: string): Promise<void> {
    try {
      await fs.unlink(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private async syncDirectory(directory: string): Promise<void> {
    const handle = await fs.open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}
