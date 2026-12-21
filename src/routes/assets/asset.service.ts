import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { MySql2Database } from "drizzle-orm/mysql2";
import { adminTable } from "@src/db/schema/admins";
import {
  assetCategoryTable,
  assetTable,
  type Asset,
  type AssetCategory,
  type NewAssetCategory,
} from "@src/db/schema/assets";
import * as schema from "@src/db/schema/index";
import { postAssetTable } from "@src/db/schema/post-assets";
import { HttpError } from "@src/errors/http-error";
import {
  FileStorageService,
  type BufferedFile,
} from "@src/services/file-storage.service";
import {
  buildPaginatedResponse,
  calculateOffset,
  type PaginatedResponse,
} from "@src/shared/pagination";
import { toUploadUrl } from "@src/shared/uploads";

export const DEFAULT_ASSET_CATEGORIES = [
  { key: "thumbnail", name: "썸네일", sortOrder: 0 },
  { key: "default", name: "기본", sortOrder: 1 },
  { key: "uncategorized", name: "미분류", sortOrder: 2 },
] as const;

export type DefaultAssetCategoryKey =
  (typeof DEFAULT_ASSET_CATEGORIES)[number]["key"];

export interface AssetCategoryResponse {
  id: number;
  key: string | null;
  name: string;
  sortOrder: number;
  isProtected: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAssetCategoryArgs {
  name: string;
}

export interface UpdateAssetCategoryArgs {
  id: number;
  name?: string;
  sortOrder?: number;
}

export interface UpdateAssetArgs {
  id: number;
  displayName?: string | null;
  categoryId?: number;
}

export interface BulkUpdateAssetCategoryArgs {
  ids: number[];
  categoryId: number;
}

export interface AssetUploadMetadata {
  displayName?: string | null;
  categoryId?: number;
}

interface PreparedAssetUploadMetadata {
  displayName: string | null;
  categoryId: number;
}

/**
 * 업로드된 Asset 응답
 */
export interface UploadedAsset {
  id: number;
  url: string;
  displayName: string | null;
  category: AssetCategoryResponse;
  mimeType: string;
  sizeBytes: number;
  width?: number;
  height?: number;
}

/**
 * Asset 목록 아이템 (createdAt 포함)
 */
export interface TemporaryUploadedAsset extends UploadedAsset {
  attachmentId: string;
  retentionStatus: "temporary" | "permanent";
  expiresAt: string | null;
}

export interface AssetListItem extends UploadedAsset {
  createdAt: string;
}

/**
 * Asset 목록 조회 쿼리
 */
export interface GetAssetListQuery {
  page?: number;
  limit?: number;
  categoryId?: number;
  q?: string;
}

/**
 * DB 레코드 + 파일 저장을 통합하는 Asset 서비스
 */
export class AssetService {
  constructor(
    private readonly db: MySql2Database<typeof schema>,
    private readonly fileStorage: FileStorageService,
  ) {}

  /**
   * 단일 파일 업로드
   * @param buffered 미리 버퍼링된 파일 데이터
   * @param metadata 파일별 표시명/카테고리 메타데이터
   * @returns 생성된 asset 정보
   */
  async uploadAsset(
    buffered: BufferedFile,
    metadata: AssetUploadMetadata = {},
  ): Promise<UploadedAsset> {
    const [preparedMetadata] = await this.prepareUploadMetadata(1, [metadata]);

    return await this.savePreparedAsset(buffered, preparedMetadata);
  }

  /**
   * 다중 파일 업로드
   * @param files 미리 버퍼링된 파일 데이터 배열
   * @param metadata 파일 순서와 매칭되는 메타데이터 배열
   * @returns 생성된 asset 배열
   */
  async uploadAssets(
    files: BufferedFile[],
    metadata: AssetUploadMetadata[] = [],
  ): Promise<UploadedAsset[]> {
    const preparedMetadata = await this.prepareUploadMetadata(
      files.length,
      metadata,
    );
    const assets: UploadedAsset[] = [];

    try {
      for (const [index, file] of files.entries()) {
        assets.push(
          await this.savePreparedAsset(file, preparedMetadata[index]!),
        );
      }
    } catch (error) {
      await Promise.all(
        assets.map(async (asset) => {
          try {
            await this.deleteAsset(asset.id);
          } catch (cleanupError) {
            console.error(
              `Failed to clean up asset after upload failure: ${asset.id}`,
              cleanupError,
            );
          }
        }),
      );
      throw error;
    }

    return assets;
  }

  async uploadTemporaryAsset(
    adminId: number,
    attachmentId: string,
    buffered: BufferedFile,
    metadata: AssetUploadMetadata,
  ): Promise<TemporaryUploadedAsset> {
    const canonicalAttachmentId = attachmentId.toLowerCase();
    const prepared = this.fileStorage.prepareFile(buffered);
    const displayName = this.normalizeDisplayName(metadata.displayName);
    const digest = createHash("sha256")
      .update(
        JSON.stringify([
          buffered.mimetype,
          displayName,
          metadata.categoryId ?? null,
        ]),
      )
      .update(buffered.buffer)
      .digest("hex");
    const key = and(
      eq(assetTable.uploadAdminId, adminId),
      eq(assetTable.attachmentId, canonicalAttachmentId),
    );
    const [existing] = await this.db.select().from(assetTable).where(key);
    if (existing) this.assertUploadKey(existing, digest);
    try {
      if (!existing) {
        const categoryId =
          metadata.categoryId ?? (await this.getDefaultCategoryId("default"));
        // Serialize reservation creation per administrator, without holding this lock during disk I/O.
        await this.db.transaction(async (tx) => {
          const [admin] = await tx
            .select({ id: adminTable.id })
            .from(adminTable)
            .where(eq(adminTable.id, adminId))
            .for("update");
          if (!admin) throw HttpError.forbidden("Admin privileges required.");
          // Recheck after acquiring the creator lock. A non-locking read avoids waiting on the writer row lock.
          const [reservation] = await tx.select().from(assetTable).where(key);
          if (reservation) {
            this.assertUploadKey(reservation, digest);

            return;
          }
          const [category] = await tx
            .select({ id: assetCategoryTable.id })
            .from(assetCategoryTable)
            .where(eq(assetCategoryTable.id, categoryId))
            .for("update");
          if (!category)
            throw HttpError.badRequest("Asset category not found.");
          // Commit the storage key before any filesystem operation.
          await tx.insert(assetTable).values({
            ...prepared,
            displayName,
            categoryId,
            uploadAdminId: adminId,
            attachmentId: canonicalAttachmentId,
            uploadDigest: digest,
            retentionStatus: "reserved",
          });
        });
      }

      return await this.db.transaction(async (tx) => {
        const [asset] = await tx
          .select()
          .from(assetTable)
          .where(key)
          .for("update", { noWait: true });
        if (!asset) throw HttpError.internal("Upload reservation missing.");
        this.assertUploadKey(asset, digest);
        if (asset.retentionStatus === "reserved") {
          await this.fileStorage.writePreparedFile(
            asset.storageKey,
            buffered.buffer,
          );
          const completedAt = Math.floor(Date.now() / 1000) * 1000;
          const expiresAt = new Date(completedAt + 72 * 60 * 60 * 1000);
          await tx
            .update(assetTable)
            .set({ retentionStatus: "temporary", expiresAt })
            .where(eq(assetTable.id, asset.id));
          asset.retentionStatus = "temporary";
          asset.expiresAt = expiresAt;
        }
        const [category] = await tx
          .select()
          .from(assetCategoryTable)
          .where(eq(assetCategoryTable.id, asset.categoryId));
        if (!category) throw HttpError.internal("Asset category not found.");

        return {
          ...this.toUploadedAsset(asset, category),
          attachmentId,
          retentionStatus: asset.retentionStatus,
          expiresAt:
            asset.retentionStatus === "permanent"
              ? null
              : asset.expiresAt!.toISOString(),
        };
      });
    } catch (error) {
      if (
        ["ER_LOCK_NOWAIT", "ER_LOCK_WAIT_TIMEOUT", "ER_LOCK_DEADLOCK"].includes(
          this.databaseErrorCode(error) ?? "",
        )
      ) {
        throw HttpError.conflict(
          "Attachment upload is in progress.",
          "ASSET_UPLOAD_IN_PROGRESS",
        );
      }
      throw error;
    }
  }

  /**
   * Asset ID로 조회
   * @param id asset ID
   * @returns asset 정보 (URL 포함)
   */
  async getAssetById(id: number): Promise<UploadedAsset> {
    await this.ensureDefaultCategories();

    const [row] = await this.db
      .select({ asset: assetTable, category: assetCategoryTable })
      .from(assetTable)
      .leftJoin(
        assetCategoryTable,
        eq(assetTable.categoryId, assetCategoryTable.id),
      )
      .where(
        and(eq(assetTable.id, id), eq(assetTable.retentionStatus, "permanent")),
      );

    if (!row?.asset) {
      throw HttpError.notFound(`Asset not found: ${id}`);
    }

    if (!row.category) {
      throw HttpError.internal("Asset category not found.");
    }

    return this.toUploadedAsset(row.asset, row.category);
  }

  /**
   * Asset 삭제 (DB + 파일)
   * @param id asset ID
   */
  async deleteAsset(id: number): Promise<void> {
    await this.getAssetById(id);
    await this.deleteAssets([id]);
  }

  /** Hide permanent assets atomically, retaining attachment keys as tombstones. */
  async deleteAssets(ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    const assets = await this.db.transaction(async (tx) => {
      const assets: Asset[] = [];
      for (const id of [...new Set(ids)].sort((a, b) => a - b)) {
        const [asset] = await tx
          .select()
          .from(assetTable)
          .where(eq(assetTable.id, id))
          .for("update");
        if (asset?.retentionStatus === "permanent") assets.push(asset);
      }
      if (assets.length) {
        await tx
          .update(assetTable)
          .set({ retentionStatus: "deleting", expiresAt: null })
          .where(
            inArray(
              assetTable.id,
              assets.map((asset) => asset.id),
            ),
          );
      }

      if (assets.length)
        await tx.delete(postAssetTable).where(
          inArray(
            postAssetTable.assetId,
            assets.map((asset) => asset.id),
          ),
        );

      return assets;
    });
    const removed = await Promise.all(
      assets.map(async (asset) => {
        try {
          await this.fileStorage.deleteFile(asset.storageKey);

          return asset;
        } catch (error) {
          console.error(`Failed to delete file: ${asset.storageKey}`, error);

          return null;
        }
      }),
    );
    const deleted = removed.filter((asset) => asset !== null);
    const attachmentIds = deleted
      .filter((asset) => asset.attachmentId !== null)
      .map((asset) => asset.id);
    const ordinaryIds = deleted
      .filter((asset) => asset.attachmentId === null)
      .map((asset) => asset.id);
    if (deleted.length) {
      try {
        await this.db.transaction(async (tx) => {
          if (attachmentIds.length) {
            await tx
              .update(assetTable)
              .set({ retentionStatus: "deleted" })
              .where(
                and(
                  inArray(assetTable.id, attachmentIds),
                  eq(assetTable.retentionStatus, "deleting"),
                ),
              );
          }
          if (ordinaryIds.length) {
            await tx
              .delete(assetTable)
              .where(
                and(
                  inArray(assetTable.id, ordinaryIds),
                  eq(assetTable.retentionStatus, "deleting"),
                ),
              );
          }
        });
      } catch (error) {
        console.error("Failed to finalize asset deletion", error);
      }
    }
  }

  /**
   * Asset 목록 조회 (페이지네이션)
   * @param query 페이지네이션 쿼리
   * @returns 페이지네이션 응답
   */
  async getAssetList(
    query: GetAssetListQuery,
  ): Promise<PaginatedResponse<AssetListItem>> {
    await this.ensureDefaultCategories();

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const offset = calculateOffset(page, limit);
    const where = this.buildAssetListWhere(query);

    const [{ total }] = await this.db
      .select({ total: sql<number>`COUNT(*)` })
      .from(assetTable)
      .where(where);

    const assets = await this.db
      .select({ asset: assetTable, category: assetCategoryTable })
      .from(assetTable)
      .leftJoin(
        assetCategoryTable,
        eq(assetTable.categoryId, assetCategoryTable.id),
      )
      .where(where)
      .orderBy(desc(assetTable.createdAt))
      .limit(limit)
      .offset(offset);

    const data = assets.map((row) => {
      if (!row.category) {
        throw HttpError.internal("Asset category not found.");
      }

      return this.toAssetListItem(row.asset, row.category);
    });

    return buildPaginatedResponse(data, total, page, limit);
  }

  /**
   * 에셋 카테고리 목록 조회
   */
  async getAssetCategories(): Promise<AssetCategoryResponse[]> {
    await this.ensureDefaultCategories();

    const categories = await this.db
      .select()
      .from(assetCategoryTable)
      .orderBy(asc(assetCategoryTable.sortOrder), asc(assetCategoryTable.id));

    return categories.map((category) => this.toAssetCategoryResponse(category));
  }

  /**
   * 사용자 에셋 카테고리 생성
   */
  async createAssetCategory(
    args: CreateAssetCategoryArgs,
  ): Promise<AssetCategoryResponse> {
    await this.ensureDefaultCategories();

    const name = this.normalizeCategoryName(args.name);
    const [maxOrder] = await this.db
      .select({
        max: sql<number>`COALESCE(MAX(${assetCategoryTable.sortOrder}), 0)`,
      })
      .from(assetCategoryTable);

    const [result] = await this.db.insert(assetCategoryTable).values({
      key: null,
      name,
      sortOrder: (maxOrder?.max ?? 0) + 1,
      isProtected: false,
    });

    return await this.getAssetCategoryById(Number(result.insertId));
  }

  /**
   * 에셋 카테고리 수정
   */
  async updateAssetCategory(
    args: UpdateAssetCategoryArgs,
  ): Promise<AssetCategoryResponse> {
    await this.ensureDefaultCategories();

    const [existing] = await this.db
      .select()
      .from(assetCategoryTable)
      .where(eq(assetCategoryTable.id, args.id))
      .limit(1);

    if (!existing) {
      throw HttpError.notFound("Asset category not found.");
    }

    const updates: Partial<NewAssetCategory> = {};
    if (args.name !== undefined) {
      updates.name = this.normalizeCategoryName(args.name);
    }
    if (args.sortOrder !== undefined) {
      updates.sortOrder = args.sortOrder;
    }

    if (Object.keys(updates).length > 0) {
      await this.db
        .update(assetCategoryTable)
        .set(updates)
        .where(eq(assetCategoryTable.id, args.id));
    }

    return await this.getAssetCategoryById(args.id);
  }

  /**
   * 사용자 에셋 카테고리 삭제 후 연결 에셋은 미분류로 이동
   */
  async deleteAssetCategory(id: number): Promise<void> {
    await this.ensureDefaultCategories();

    const uncategorizedId = await this.getDefaultCategoryId("uncategorized");

    await this.db.transaction(async (tx) => {
      const [category] = await tx
        .select()
        .from(assetCategoryTable)
        .where(eq(assetCategoryTable.id, id))
        .limit(1)
        .for("update");

      if (!category) {
        throw HttpError.notFound("Asset category not found.");
      }

      if (category.isProtected) {
        throw HttpError.badRequest(
          "Protected asset categories cannot be deleted.",
        );
      }

      await tx
        .update(assetTable)
        .set({ categoryId: uncategorizedId })
        .where(eq(assetTable.categoryId, id));

      await tx.delete(assetCategoryTable).where(eq(assetCategoryTable.id, id));
    });
  }

  /**
   * 단일 에셋 메타데이터 수정
   */
  async updateAsset(args: UpdateAssetArgs): Promise<UploadedAsset> {
    await this.ensureDefaultCategories();

    const [existing] = await this.db
      .select({ id: assetTable.id })
      .from(assetTable)
      .where(
        and(
          eq(assetTable.id, args.id),
          eq(assetTable.retentionStatus, "permanent"),
        ),
      )
      .limit(1);

    if (!existing) {
      throw HttpError.notFound("Asset not found.");
    }

    const updates: Partial<typeof assetTable.$inferInsert> = {};
    if (args.displayName !== undefined) {
      updates.displayName = this.normalizeDisplayName(args.displayName);
    }
    if (args.categoryId !== undefined) {
      await this.assertAssetCategoryExists(args.categoryId);
      updates.categoryId = args.categoryId;
    }

    if (Object.keys(updates).length > 0) {
      await this.db
        .update(assetTable)
        .set(updates)
        .where(
          and(
            eq(assetTable.id, args.id),
            eq(assetTable.retentionStatus, "permanent"),
          ),
        );
    }

    return await this.getAssetById(args.id);
  }

  /**
   * 여러 에셋의 카테고리 일괄 변경
   */
  async updateAssetsCategory(args: BulkUpdateAssetCategoryArgs): Promise<void> {
    await this.ensureDefaultCategories();
    await this.assertAssetCategoryExists(args.categoryId);

    const uniqueIds = [...new Set(args.ids)];
    if (uniqueIds.length !== args.ids.length) {
      throw HttpError.badRequest("Duplicate asset IDs are not allowed.");
    }

    const existing = await this.db
      .select({ id: assetTable.id })
      .from(assetTable)
      .where(
        and(
          inArray(assetTable.id, uniqueIds),
          eq(assetTable.retentionStatus, "permanent"),
        ),
      );

    if (existing.length !== uniqueIds.length) {
      throw HttpError.notFound("One or more assets not found.");
    }

    await this.db
      .update(assetTable)
      .set({ categoryId: args.categoryId })
      .where(
        and(
          inArray(assetTable.id, uniqueIds),
          eq(assetTable.retentionStatus, "permanent"),
        ),
      );
  }

  private async savePreparedAsset(
    buffered: BufferedFile,
    metadata: PreparedAssetUploadMetadata,
  ): Promise<UploadedAsset> {
    const prepared = this.fileStorage.prepareFile(buffered);
    // The reservation survives a process interruption before the write or atomic rename.
    const [asset] = await this.db.transaction(async (tx) => {
      const [category] = await tx
        .select({ id: assetCategoryTable.id })
        .from(assetCategoryTable)
        .where(eq(assetCategoryTable.id, metadata.categoryId))
        .for("update");
      if (!category) throw HttpError.badRequest("Asset category not found.");

      return await tx
        .insert(assetTable)
        .values({ ...prepared, ...metadata, retentionStatus: "reserved" })
        .$returningId();
    });
    try {
      return await this.db.transaction(async (tx) => {
        const [reserved] = await tx
          .select()
          .from(assetTable)
          .where(eq(assetTable.id, asset.id))
          .for("update");
        if (!reserved || reserved.retentionStatus !== "reserved")
          throw HttpError.conflict(
            "Asset upload reservation is no longer available.",
          );
        await this.fileStorage.writePreparedFile(
          reserved.storageKey,
          buffered.buffer,
        );
        const [category] = await tx
          .select()
          .from(assetCategoryTable)
          .where(eq(assetCategoryTable.id, reserved.categoryId));
        if (!category) throw HttpError.internal("Asset category not found.");
        await tx
          .update(assetTable)
          .set({ retentionStatus: "permanent" })
          .where(eq(assetTable.id, reserved.id));

        return this.toUploadedAsset(reserved, category);
      });
    } catch (error) {
      try {
        // Claim only the unfinished reservation. A lost commit acknowledgement may already have finalized it.
        const [claim] = await this.db
          .update(assetTable)
          .set({ retentionStatus: "deleting" })
          .where(
            and(
              eq(assetTable.id, asset.id),
              eq(assetTable.retentionStatus, "reserved"),
            ),
          );
        if (claim.affectedRows) {
          await this.fileStorage.deleteFile(prepared.storageKey);
          await this.db
            .delete(assetTable)
            .where(
              and(
                eq(assetTable.id, asset.id),
                eq(assetTable.retentionStatus, "deleting"),
              ),
            );
        } else {
          const [completed] = await this.db
            .select({ id: assetTable.id })
            .from(assetTable)
            .where(
              and(
                eq(assetTable.id, asset.id),
                eq(assetTable.retentionStatus, "permanent"),
              ),
            );
          if (completed) return await this.getAssetById(completed.id);
        }
      } catch (cleanupError) {
        console.error(
          `Failed to recover permanent upload reservation: ${prepared.storageKey}`,
          cleanupError,
        );
      }
      throw error;
    }
  }

  private async getAssetCategoryById(
    id: number,
  ): Promise<AssetCategoryResponse> {
    const [category] = await this.db
      .select()
      .from(assetCategoryTable)
      .where(eq(assetCategoryTable.id, id))
      .limit(1);

    if (!category) {
      throw HttpError.notFound("Asset category not found.");
    }

    return this.toAssetCategoryResponse(category);
  }

  private async ensureDefaultCategories(): Promise<void> {
    const defaults = DEFAULT_ASSET_CATEGORIES.map((category) => category.key);
    const existing = await this.db
      .select({ key: assetCategoryTable.key })
      .from(assetCategoryTable)
      .where(inArray(assetCategoryTable.key, defaults));

    const existingKeys = new Set(existing.map((category) => category.key));

    for (const category of DEFAULT_ASSET_CATEGORIES) {
      if (existingKeys.has(category.key)) {
        continue;
      }

      try {
        await this.db.insert(assetCategoryTable).values({
          key: category.key,
          name: category.name,
          sortOrder: category.sortOrder,
          isProtected: true,
        });
      } catch (error) {
        if (!this.isDuplicateEntry(error)) {
          throw error;
        }
      }
    }
  }

  private async getDefaultCategoryId(
    key: DefaultAssetCategoryKey,
  ): Promise<number> {
    await this.ensureDefaultCategories();

    const [category] = await this.db
      .select({ id: assetCategoryTable.id })
      .from(assetCategoryTable)
      .where(eq(assetCategoryTable.key, key))
      .limit(1);

    if (!category) {
      throw HttpError.internal(`Default asset category missing: ${key}`);
    }

    return category.id;
  }

  private async assertAssetCategoryExists(categoryId: number): Promise<void> {
    const [category] = await this.db
      .select({ id: assetCategoryTable.id })
      .from(assetCategoryTable)
      .where(eq(assetCategoryTable.id, categoryId))
      .limit(1);

    if (!category) {
      throw HttpError.badRequest("Asset category not found.");
    }
  }

  private async assertAssetCategoriesExist(
    categoryIds: number[],
  ): Promise<void> {
    const uniqueIds = [...new Set(categoryIds)];
    if (uniqueIds.length === 0) {
      return;
    }

    const categories = await this.db
      .select({ id: assetCategoryTable.id })
      .from(assetCategoryTable)
      .where(inArray(assetCategoryTable.id, uniqueIds));

    if (categories.length !== uniqueIds.length) {
      throw HttpError.badRequest("Asset category not found.");
    }
  }

  private async prepareUploadMetadata(
    fileCount: number,
    metadata: AssetUploadMetadata[],
  ): Promise<PreparedAssetUploadMetadata[]> {
    const defaultCategoryId = await this.getDefaultCategoryId("default");
    const preparedMetadata = Array.from({ length: fileCount }, (_, index) => ({
      displayName: this.normalizeDisplayName(metadata[index]?.displayName),
      categoryId: metadata[index]?.categoryId ?? defaultCategoryId,
    }));

    await this.assertAssetCategoriesExist(
      preparedMetadata.map((entry) => entry.categoryId),
    );

    return preparedMetadata;
  }

  private buildAssetListWhere(query: GetAssetListQuery): SQL | undefined {
    const conditions: SQL[] = [eq(assetTable.retentionStatus, "permanent")];

    if (query.categoryId !== undefined) {
      conditions.push(eq(assetTable.categoryId, query.categoryId));
    }

    const search = query.q?.trim();
    if (search) {
      const pattern = `%${search}%`;
      conditions.push(sql`(
        ${assetTable.displayName} LIKE ${pattern}
        OR ${assetTable.storageKey} LIKE ${pattern}
      )`);
    }

    return conditions.length > 0 ? and(...conditions) : undefined;
  }

  /**
   * Asset을 UploadedAsset 형태로 변환
   */
  private toUploadedAsset(
    asset: Asset,
    category: AssetCategory,
  ): UploadedAsset {
    return {
      id: asset.id,
      url: toUploadUrl(asset.storageKey),
      displayName: asset.displayName,
      category: this.toAssetCategoryResponse(category),
      mimeType: asset.mimeType,
      sizeBytes: asset.sizeBytes,
      width: asset.width ?? undefined,
      height: asset.height ?? undefined,
    };
  }

  /**
   * Asset을 AssetListItem 형태로 변환 (createdAt 포함)
   */
  private toAssetListItem(
    asset: Asset,
    category: AssetCategory,
  ): AssetListItem {
    return {
      ...this.toUploadedAsset(asset, category),
      createdAt: asset.createdAt.toISOString(),
    };
  }

  private toAssetCategoryResponse(
    category: AssetCategory,
  ): AssetCategoryResponse {
    return {
      id: category.id,
      key: category.key,
      name: category.name,
      sortOrder: category.sortOrder,
      isProtected: category.isProtected,
      createdAt: category.createdAt.toISOString(),
      updatedAt: category.updatedAt.toISOString(),
    };
  }

  private normalizeDisplayName(
    value: string | null | undefined,
  ): string | null {
    if (value === undefined || value === null) {
      return null;
    }

    const trimmed = value.trim();
    if (trimmed.length > 200) {
      throw HttpError.badRequest(
        "Asset displayName cannot exceed 200 characters.",
      );
    }

    return trimmed.length > 0 ? trimmed : null;
  }

  private normalizeCategoryName(name: string): string {
    const trimmed = name.trim();

    if (!trimmed) {
      throw HttpError.badRequest("Asset category name is required.");
    }

    return trimmed;
  }

  private assertUploadKey(
    asset: Asset,
    digest: string,
  ): asserts asset is Asset & {
    retentionStatus: "reserved" | "temporary" | "permanent";
  } {
    if (
      asset.retentionStatus === "deleting" ||
      asset.retentionStatus === "deleted" ||
      (asset.retentionStatus === "temporary" &&
        (!asset.expiresAt || asset.expiresAt.getTime() <= Date.now()))
    ) {
      throw HttpError.conflict(
        "Attachment key has expired.",
        "ASSET_UPLOAD_EXPIRED",
      );
    }
    if (asset.uploadDigest !== digest) {
      throw HttpError.conflict(
        "Attachment key has different content.",
        "ASSET_UPLOAD_KEY_CONFLICT",
      );
    }
  }

  private databaseErrorCode(error: unknown): string | undefined {
    if (typeof error !== "object" || error === null) return undefined;
    const { code, cause } = error as { code?: string; cause?: unknown };

    return code ?? (cause ? this.databaseErrorCode(cause) : undefined);
  }

  private isDuplicateEntry(error: unknown): boolean {
    return this.databaseErrorCode(error) === "ER_DUP_ENTRY";
  }
}
