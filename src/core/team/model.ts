import { z } from "zod";
import type { JsonObject } from "../memory/model.js";
import { workKey } from "../work/schema.js";

export const teamRoles = ["lead", "dev", "design", "qa", "review", "ops", "other"] as const;
export type TeamRole = (typeof teamRoles)[number];

export const handoffStatuses = ["pending", "active", "completed", "blocked", "needs_review"] as const;
export type HandoffStatus = (typeof handoffStatuses)[number];

const text = (max: number) => z.string().trim().min(1).max(max);
const scope = z.string().trim().min(1).max(100);
const uuid = z.uuid();

export const registerMemberFields = {
  member_key: workKey,
  name: text(80),
  role: z.enum(teamRoles),
  model: text(80),
  notes: text(400).optional(),
};

export const registerMemberSchema = z.strictObject({
  project_id: uuid,
  ...registerMemberFields,
});
export type RegisterMemberInput = z.infer<typeof registerMemberSchema>;

export const listMembersSchema = z.strictObject({
  project_id: uuid,
  repository: scope.optional(),
  environment: scope.optional(),
});
export type ListMembersInput = z.infer<typeof listMembersSchema>;

export const handoffTaskFields = {
  parent_id: uuid.optional(),
  run_id: uuid.optional(),
  from_member_key: workKey.optional(),
  to_member_key: workKey,
  title: text(160),
  brief: text(2000),
  condition: text(400).optional(),
  status: z.enum(handoffStatuses).default("pending"),
  attention_note: text(600).optional(),
  files: z.array(text(240)).max(12).optional(),
};

export const handoffTaskSchema = z.strictObject({
  project_id: uuid,
  repository: scope,
  environment: scope,
  idempotency_key: z.string().min(1).max(128),
  ...handoffTaskFields,
});
export type HandoffTaskInput = z.infer<typeof handoffTaskSchema>;

export const updateHandoffFields = {
  handoff_id: uuid,
  status: z.enum(handoffStatuses).optional(),
  run_id: uuid.optional(),
  to_member_key: workKey.optional(),
  title: text(160).optional(),
  brief: text(2000).optional(),
  condition: z.union([text(400), z.null()]).optional(),
  attention_note: z.union([text(600), z.null()]).optional(),
  files: z.array(text(240)).max(12).optional(),
};

export const updateHandoffSchema = z.strictObject({
  project_id: uuid,
  repository: scope,
  environment: scope,
  ...updateHandoffFields,
});
export type UpdateHandoffInput = z.infer<typeof updateHandoffSchema>;

export const queryTeamFlowSchema = z.strictObject({
  project_id: uuid,
  repository: scope.optional(),
  environment: scope.optional(),
  member_key: workKey.optional(),
  status: z.enum([...handoffStatuses, "stale", "attention"]).optional(),
  stale_minutes: z.int().min(1).max(43_200).default(60),
  limit: z.int().min(1).max(200).default(100),
});
export type QueryTeamFlowInput = z.infer<typeof queryTeamFlowSchema>;

export interface TeamFlowLibrary {
  registerMember(input: RegisterMemberInput): JsonObject;
  listMembers(input: ListMembersInput): JsonObject;
  handoffTask(input: HandoffTaskInput): JsonObject;
  updateHandoff(input: UpdateHandoffInput): JsonObject;
  queryFlow(input: QueryTeamFlowInput): JsonObject;
}
