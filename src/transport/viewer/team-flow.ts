import type { IncomingMessage } from "node:http";
import { z } from "zod";
import { SqliteMemoryStore } from "../../adapters/storage/sqlite/store.js";
import { handoffStatuses } from "../../core/team/model.js";
import { ViewerError } from "../../core/viewer/model.js";

const scope = z.string().trim().min(1).max(100);
const inputSchema = z.strictObject({
  project_id: z.uuid(),
  repository: scope,
  environment: scope,
  handoff_id: z.uuid(),
  status: z.enum(handoffStatuses),
  attention_note: z.union([z.string().trim().min(1).max(600), z.null()]).optional(),
});

export async function updateTeamHandoff(path: string, request: IncomingMessage) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers["content-type"] ?? "")) {
    throw new ViewerError("invalid_input", "상태 변경 요청은 JSON 형식이어야 합니다.");
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  let oversized = false;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 4096) { oversized = true; chunks.length = 0; }
    else if (!oversized) chunks.push(chunk);
  }
  if (oversized) throw new ViewerError("invalid_input", "상태 변경 요청이 너무 큽니다.");
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new ViewerError("invalid_input", "상태 변경 요청을 읽지 못했습니다.");
  }
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) throw new ViewerError("invalid_input", "인계 항목과 변경할 상태를 다시 확인해 주세요.");
  const store = new SqliteMemoryStore(path);
  try {
    return store.team.updateHandoff(parsed.data);
  } finally {
    store.close();
  }
}
