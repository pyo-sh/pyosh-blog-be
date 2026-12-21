import type { InvalidAssetReference } from "@src/services/asset-references";

export const HttpStatus = {
  CONTINUE: 100,
  SWITCHING_PROTOCOLS: 101,
  PROCESSING: 102,
  EARLYHINTS: 103,
  OK: 200,
  CREATED: 201,
  ACCEPTED: 202,
  NON_AUTHORITATIVE_INFORMATION: 203,
  NO_CONTENT: 204,
  RESET_CONTENT: 205,
  PARTIAL_CONTENT: 206,
  AMBIGUOUS: 300,
  MOVED_PERMANENTLY: 301,
  FOUND: 302,
  SEE_OTHER: 303,
  NOT_MODIFIED: 304,
  TEMPORARY_REDIRECT: 307,
  PERMANENT_REDIRECT: 308,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  PAYMENT_REQUIRED: 402,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  NOT_ACCEPTABLE: 406,
  PROXY_AUTHENTICATION_REQUIRED: 407,
  REQUEST_TIMEOUT: 408,
  CONFLICT: 409,
  GONE: 410,
  LENGTH_REQUIRED: 411,
  PRECONDITION_FAILED: 412,
  PAYLOAD_TOO_LARGE: 413,
  URI_TOO_LONG: 414,
  UNSUPPORTED_MEDIA_TYPE: 415,
  REQUESTED_RANGE_NOT_SATISFIABLE: 416,
  EXPECTATION_FAILED: 417,
  I_AM_A_TEAPOT: 418,
  MISDIRECTED: 421,
  UNPROCESSABLE_ENTITY: 422,
  FAILED_DEPENDENCY: 424,
  PRECONDITION_REQUIRED: 428,
  TOO_MANY_REQUESTS: 429,
  INTERNAL_SERVER_ERROR: 500,
  NOT_IMPLEMENTED: 501,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
  GATEWAY_TIMEOUT: 504,
  HTTP_VERSION_NOT_SUPPORTED: 505,
} as const;

export class HttpError extends Error {
  statusCode: number;

  constructor(
    statusCode: number,
    message: string,
    readonly code?: string,
    readonly invalidReferences?: InvalidAssetReference[],
  ) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
  }

  static badRequest(message: string) {
    return new HttpError(HttpStatus.BAD_REQUEST, message);
  }

  static assetReferences(invalidReferences: InvalidAssetReference[]) {
    const invalid = invalidReferences.some(
      (ref) => ref.reason === "pending" || ref.reason === "invalid",
    );

    return new HttpError(
      invalid ? 400 : 409,
      "이미지 업로드를 완료하거나 해당 이미지를 다시 선택 또는 제거해 주세요.",
      invalid ? "ASSET_REFERENCE_INVALID" : "ASSET_REFERENCE_UNAVAILABLE",
      invalidReferences,
    );
  }

  static unauthorized(message: string) {
    return new HttpError(HttpStatus.UNAUTHORIZED, message);
  }

  static forbidden(message: string) {
    return new HttpError(HttpStatus.FORBIDDEN, message);
  }

  static notFound(message: string) {
    return new HttpError(HttpStatus.NOT_FOUND, message);
  }

  static payloadTooLarge(message: string) {
    return new HttpError(HttpStatus.PAYLOAD_TOO_LARGE, message);
  }

  static conflict(message: string, code?: string) {
    return new HttpError(HttpStatus.CONFLICT, message, code);
  }

  static internal(message: string) {
    return new HttpError(HttpStatus.INTERNAL_SERVER_ERROR, message);
  }
}
