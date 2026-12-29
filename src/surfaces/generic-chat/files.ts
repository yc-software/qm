import { z } from "zod";
import type { OutgoingAttachment } from "../../types.ts";
import { errMessage, httpFailure } from "../../util/errors.ts";
import { publicFetch, type AddressFetch } from "../../util/network.ts";
import {
  attachmentList,
  logAttachmentFailure,
  processInboundFiles,
  readOutgoingFiles,
  responseBytes,
  type BlobSource,
  type ProcessedInbound,
} from "../attachments.ts";
import type { GenericChatClient, GenericChatNativeFile } from "./client.ts";
import { genericChatMessageIdSchema, type GenericChatFile, type GenericChatRef } from "./protocol.ts";

export interface GenericChatUploads {
  client: GenericChatClient;
  blobs: BlobSource;
  storageFetch?: AddressFetch;
}

export const GENERIC_CHAT_TRANSFER_TIMEOUT_MS = 300_000;
const UPLOAD_FAILED = "I couldn't attach the file(s). Try again in a moment.";

const storageUrl = z.string().startsWith("https://");
const downloadSchema = z.object({ url: storageUrl });
const uploadSchema = z.object({
  file_id: genericChatMessageIdSchema,
  upload: z.object({ url: storageUrl, fields: z.record(z.string(), z.string()) }),
});

async function fetchGenericChatFile(
  client: GenericChatClient,
  account: string,
  file: GenericChatFile,
  send: AddressFetch = publicFetch,
): Promise<Uint8Array> {
  if (client.downloadFile) return client.downloadFile(account, file);
  if (!client.fileUrl) throw new Error("This surface cannot download attachments");
  const { url } = downloadSchema.parse(await client.fileUrl(account, { file_id: file.id }));
  return responseBytes(await send(url, { signal: AbortSignal.timeout(GENERIC_CHAT_TRANSFER_TIMEOUT_MS) }));
}

export function stageGenericChatFiles(
  client: GenericChatClient,
  where: Pick<GenericChatRef, "account" | "chat">,
  files: readonly GenericChatFile[],
  stage: (bytes: Uint8Array) => Promise<{ blobId: string }>,
  author?: string,
  send: AddressFetch = publicFetch,
): Promise<ProcessedInbound> {
  return processInboundFiles(
    files.map((f) => ({
      source: f,
      id: f.id,
      name: f.name,
      mimetype: f.content_type,
      ...(f.size_bytes === undefined ? {} : { size: f.size_bytes }),
    })),
    (f) => fetchGenericChatFile(client, where.account, f.source, send),
    stage,
    { where: { surface: "generic-chat", ...where }, resolveAuthor: () => author },
  );
}

async function uploadFiles(
  deps: GenericChatUploads,
  where: Pick<GenericChatRef, "account" | "chat">,
  attachments: readonly OutgoingAttachment[],
): Promise<string[]> {
  const send = deps.storageFetch ?? publicFetch;
  const fileIds: string[] = [];
  const { upload: uploadTo } = deps.client;
  if (!uploadTo) throw new Error(`${deps.client.surface} can't carry file attachments`);
  for (const { name, mimetype, file } of await readOutgoingFiles(attachments, deps.blobs)) {
    const { file_id, upload } = uploadSchema.parse(
      await uploadTo(where.account, {
        chat_id: where.chat,
        name,
        content_type: mimetype,
        size_bytes: file.length,
      }),
    );
    const form = new FormData();
    for (const [field, value] of Object.entries(upload.fields)) form.append(field, value);
    form.append("file", new Blob([new Uint8Array(file)]), name);
    const res = await send(upload.url, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(GENERIC_CHAT_TRANSFER_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`generic-chat file storage refused ${name}: ${await httpFailure(res)}`);
    fileIds.push(file_id);
  }
  return fileIds;
}

export async function uploadGenericChatFiles(
  deps: GenericChatUploads,
  where: Pick<GenericChatRef, "account" | "chat">,
  attachments: readonly OutgoingAttachment[],
): Promise<{ fileIds?: string[]; files?: GenericChatNativeFile[]; failureNote?: string }> {
  try {
    if (deps.client.nativeFiles) return { files: await readOutgoingFiles(attachments, deps.blobs) };
    return { fileIds: await uploadFiles(deps, where, attachments) };
  } catch (e) {
    logAttachmentFailure(
      "upload failed",
      { surface: "generic-chat", ...where },
      `files=${attachmentList(attachments)} reason=${errMessage(e)}`,
    );
    return { failureNote: UPLOAD_FAILED };
  }
}
