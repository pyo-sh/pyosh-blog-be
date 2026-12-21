import fastifyMultipart from "@fastify/multipart";
import { FastifyInstance } from "fastify";
import fastifyPlugin from "fastify-plugin";

export const MAX_UPLOAD_FILES = 5;

/**
 * Multipart 플러그인 설정
 * 파일 업로드를 위한 @fastify/multipart 설정
 */
async function multipartPlugin(fastify: FastifyInstance) {
  await fastify.register(fastifyMultipart, {
    limits: {
      fileSize: 10 * 1024 * 1024, // 10MB
      files: MAX_UPLOAD_FILES, // 요청당 최대 파일 수
    },
    attachFieldsToBody: false, // 직접 file consume
  });
}

export default fastifyPlugin(multipartPlugin, {
  name: "multipart",
});
