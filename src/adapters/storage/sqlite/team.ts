import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import { MemoryError, parseJsonObject, type JsonObject } from "../../../core/memory/model.js";
import {
  handoffTaskSchema, listMembersSchema, queryTeamFlowSchema, registerMemberSchema, updateHandoffSchema,
  type HandoffTaskInput, type ListMembersInput, type QueryTeamFlowInput,
  type RegisterMemberInput, type TeamFlowLibrary, type UpdateHandoffInput,
} from "../../../core/team/model.js";
import { assertWritable } from "./project-authority.js";

type Row = Record<string, SQLOutputValue>;
const json = (value: unknown): JsonObject => parseJsonObject(JSON.stringify(value));
const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

const TEAM_DDL = `
CREATE TABLE IF NOT EXISTS team_members (
  project_id TEXT NOT NULL REFERENCES projects(id),
  member_key TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  model TEXT NOT NULL,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, member_key)
) STRICT;

CREATE TABLE IF NOT EXISTS team_handoffs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repository TEXT NOT NULL,
  environment TEXT NOT NULL,
  parent_id TEXT,
  run_id TEXT,
  from_member_key TEXT,
  to_member_key TEXT NOT NULL,
  title TEXT NOT NULL,
  brief TEXT NOT NULL,
  condition TEXT,
  status TEXT NOT NULL,
  attention_note TEXT,
  files_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (project_id, to_member_key) REFERENCES team_members(project_id, member_key)
) STRICT;

CREATE INDEX IF NOT EXISTS team_handoffs_scope ON team_handoffs(project_id, repository, environment, parent_id, created_at);
CREATE INDEX IF NOT EXISTS team_handoffs_assignee ON team_handoffs(project_id, repository, environment, to_member_key, status);
`;

function text(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new MemoryError("invalid_data", `Invalid stored team field: ${key}.`);
  return value;
}

function optionalText(row: Row, key: string): string | null {
  const value = row[key];
  return typeof value === "string" ? value : null;
}

function parseFiles(raw: SQLOutputValue | undefined): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export class SqliteTeamFlow implements TeamFlowLibrary {
  constructor(private readonly db: DatabaseSync, private readonly now: () => number = Date.now) {}

  private hasTables(): boolean {
    const row = this.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('team_members', 'team_handoffs')").get();
    return Number(row?.["n"] ?? 0) === 2;
  }

  private ensureTables(): void {
    if (!this.hasTables()) this.db.exec(TEAM_DDL);
  }

  private requireProject(projectId: string): void {
    if (!this.db.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId)) {
      throw new MemoryError("not_found", "Project not found.");
    }
  }

  registerMember(raw: RegisterMemberInput): JsonObject {
    const input = registerMemberSchema.parse(raw);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.requireProject(input.project_id);
      assertWritable(this.db, input.project_id);
      this.ensureTables();
      const nowIso = new Date(this.now()).toISOString();
      const existing = this.db.prepare("SELECT created_at FROM team_members WHERE project_id = ? AND member_key = ?")
        .get(input.project_id, input.member_key);
      const createdAt = typeof existing?.["created_at"] === "string" ? existing["created_at"] : nowIso;
      this.db.prepare(`INSERT INTO team_members (project_id, member_key, name, role, model, notes, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, member_key) DO UPDATE SET
          name = excluded.name, role = excluded.role, model = excluded.model,
          notes = excluded.notes, updated_at = excluded.updated_at`)
        .run(input.project_id, input.member_key, input.name, input.role, input.model, input.notes ?? null, createdAt, nowIso);
      this.db.exec("COMMIT");
      return json({
        status: "persisted",
        member: {
          project_id: input.project_id,
          member_key: input.member_key,
          name: input.name,
          role: input.role,
          model: input.model,
          ...(input.notes ? { notes: input.notes } : {}),
          created_at: createdAt,
          updated_at: nowIso,
        },
        claims_verified: false,
      });
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
  }

  listMembers(raw: ListMembersInput): JsonObject {
    const input = listMembersSchema.parse(raw);
    this.requireProject(input.project_id);
    if (!this.hasTables()) return json({ project_id: input.project_id, members: [], claims_verified: false });
    const members = this.readMembersWithLoad(input.project_id, input.repository, input.environment, 60);
    return json({ project_id: input.project_id, members, claims_verified: false });
  }

  handoffTask(raw: HandoffTaskInput): JsonObject {
    const input = handoffTaskSchema.parse(raw);
    const receiptScope = `team-handoff:${input.project_id}`;
    const payloadHash = hash({ operation: "handoff_task", ...input });
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.requireProject(input.project_id);
      assertWritable(this.db, input.project_id);
      const savedReceipt = this.db.prepare("SELECT payload_hash, result_json FROM receipts WHERE scope = ? AND idempotency_key = ?")
        .get(receiptScope, input.idempotency_key);
      if (savedReceipt) {
        this.db.exec("ROLLBACK");
        if (String(savedReceipt["payload_hash"]) !== payloadHash) {
          throw new MemoryError("idempotency_conflict", "This idempotency key was already used with a different handoff payload.");
        }
        return parseJsonObject(String(savedReceipt["result_json"]));
      }
      this.ensureTables();
      if (!this.db.prepare("SELECT 1 FROM team_members WHERE project_id = ? AND member_key = ?").get(input.project_id, input.to_member_key)) {
        throw new MemoryError("not_found", `Target member "${input.to_member_key}" is not registered in this project. Call memory_register_member first.`);
      }
      if (input.from_member_key && !this.db.prepare("SELECT 1 FROM team_members WHERE project_id = ? AND member_key = ?").get(input.project_id, input.from_member_key)) {
        throw new MemoryError("not_found", `Source member "${input.from_member_key}" is not registered in this project.`);
      }
      if (input.parent_id) {
        const parent = this.db.prepare("SELECT id FROM team_handoffs WHERE project_id = ? AND repository = ? AND environment = ? AND id = ?")
          .get(input.project_id, input.repository, input.environment, input.parent_id);
        if (!parent) throw new MemoryError("not_found", "Parent handoff task was not found in this project/repository/environment.");
      }
      if (input.run_id) {
        const run = this.db.prepare("SELECT id FROM runs WHERE project_id = ? AND repository = ? AND environment = ? AND id = ?")
          .get(input.project_id, input.repository, input.environment, input.run_id);
        if (!run) throw new MemoryError("scope_mismatch", "Linked run_id was not found in this project/repository/environment.");
      }
      const id = randomUUID();
      const nowIso = new Date(this.now()).toISOString();
      const files = input.files ?? [];
      this.db.prepare(`INSERT INTO team_handoffs
        (id, project_id, repository, environment, parent_id, run_id, from_member_key, to_member_key, title, brief, condition, status, attention_note, files_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          id, input.project_id, input.repository, input.environment,
          input.parent_id ?? null, input.run_id ?? null, input.from_member_key ?? null, input.to_member_key,
          input.title, input.brief, input.condition ?? null, input.status, input.attention_note ?? null,
          JSON.stringify(files), nowIso, nowIso,
        );
      const result = json({
        status: "persisted",
        handoff: {
          id,
          project_id: input.project_id,
          repository: input.repository,
          environment: input.environment,
          parent_id: input.parent_id ?? null,
          run_id: input.run_id ?? null,
          from_member_key: input.from_member_key ?? null,
          to_member_key: input.to_member_key,
          title: input.title,
          brief: input.brief,
          condition: input.condition ?? null,
          status: input.status,
          attention_note: input.attention_note ?? null,
          files,
          created_at: nowIso,
          updated_at: nowIso,
        },
        claims_verified: false,
      });
      this.db.prepare("INSERT INTO receipts (scope, idempotency_key, payload_hash, result_json) VALUES (?, ?, ?, ?)")
        .run(receiptScope, input.idempotency_key, payloadHash, JSON.stringify(result));
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
  }

  updateHandoff(raw: UpdateHandoffInput): JsonObject {
    const input = updateHandoffSchema.parse(raw);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.requireProject(input.project_id);
      assertWritable(this.db, input.project_id);
      if (!this.hasTables()) throw new MemoryError("not_found", "Handoff task not found.");
      const existing = this.db.prepare("SELECT * FROM team_handoffs WHERE project_id = ? AND repository = ? AND environment = ? AND id = ?")
        .get(input.project_id, input.repository, input.environment, input.handoff_id);
      if (!existing) throw new MemoryError("not_found", "Handoff task not found in this project/repository/environment.");
      if (input.to_member_key && !this.db.prepare("SELECT 1 FROM team_members WHERE project_id = ? AND member_key = ?").get(input.project_id, input.to_member_key)) {
        throw new MemoryError("not_found", `Target member "${input.to_member_key}" is not registered in this project.`);
      }
      if (input.run_id && !this.db.prepare("SELECT 1 FROM runs WHERE project_id = ? AND repository = ? AND environment = ? AND id = ?").get(input.project_id, input.repository, input.environment, input.run_id)) {
        throw new MemoryError("scope_mismatch", "Linked run_id was not found in this project/repository/environment.");
      }
      const next = {
        status: input.status ?? text(existing, "status"),
        run_id: input.run_id !== undefined ? input.run_id : optionalText(existing, "run_id"),
        to_member_key: input.to_member_key ?? text(existing, "to_member_key"),
        title: input.title ?? text(existing, "title"),
        brief: input.brief ?? text(existing, "brief"),
        condition: input.condition !== undefined ? input.condition : optionalText(existing, "condition"),
        attention_note: input.attention_note !== undefined ? input.attention_note : optionalText(existing, "attention_note"),
        files: input.files !== undefined ? input.files : parseFiles(existing["files_json"]),
        updated_at: new Date(this.now()).toISOString(),
      };
      this.db.prepare(`UPDATE team_handoffs
        SET status = ?, run_id = ?, to_member_key = ?, title = ?, brief = ?, condition = ?, attention_note = ?, files_json = ?, updated_at = ?
        WHERE project_id = ? AND id = ?`)
        .run(
          next.status, next.run_id, next.to_member_key, next.title, next.brief,
          next.condition, next.attention_note, JSON.stringify(next.files), next.updated_at,
          input.project_id, input.handoff_id,
        );
      this.db.exec("COMMIT");
      return json({
        status: "persisted",
        handoff: {
          id: input.handoff_id,
          project_id: input.project_id,
          repository: input.repository,
          environment: input.environment,
          parent_id: optionalText(existing, "parent_id"),
          from_member_key: optionalText(existing, "from_member_key"),
          created_at: text(existing, "created_at"),
          ...next,
        },
        claims_verified: false,
      });
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
  }

  queryFlow(raw: QueryTeamFlowInput): JsonObject {
    const input = queryTeamFlowSchema.parse(raw);
    this.requireProject(input.project_id);
    const nowMs = this.now();
    const staleMs = input.stale_minutes * 60_000;
    const emptySummary = { total: 0, active: 0, pending: 0, completed: 0, blocked: 0, needs_review: 0, stale: 0, attention: 0 };
    if (!this.hasTables()) {
      return json({
        project_id: input.project_id,
        scope: { repository: input.repository ?? null, environment: input.environment ?? null },
        stale_minutes: input.stale_minutes,
        summary: emptySummary,
        members: [],
        attention: [],
        roots: [],
        claims_verified: false,
        agent_reports_promoted: false,
      });
    }

    const memberRows = this.db.prepare("SELECT * FROM team_members WHERE project_id = ? ORDER BY role, member_key").all(input.project_id);
    const memberMap = new Map<string, { member_key: string; name: string; role: string; model: string; notes: string | null }>();
    for (const row of memberRows) {
      const m = {
        member_key: text(row, "member_key"),
        name: text(row, "name"),
        role: text(row, "role"),
        model: text(row, "model"),
        notes: optionalText(row, "notes"),
      };
      memberMap.set(m.member_key, m);
    }

    const conditions = ["project_id = ?"];
    const params: SQLInputValue[] = [input.project_id];
    if (input.repository) { conditions.push("repository = ?"); params.push(input.repository); }
    if (input.environment) { conditions.push("environment = ?"); params.push(input.environment); }
    const rows = this.db.prepare(`SELECT * FROM team_handoffs WHERE ${conditions.join(" AND ")} ORDER BY created_at ASC, id ASC LIMIT ?`)
      .all(...params, input.limit);

    type Node = {
      id: string;
      parent_id: string | null;
      run_id: string | null;
      repository: string;
      environment: string;
      from_member_key: string | null;
      to_member_key: string;
      member: { member_key: string; name: string; role: string; model: string } | null;
      from_member: { member_key: string; name: string; role: string; model: string } | null;
      title: string;
      brief: string;
      condition: string | null;
      status: string;
      display_status: string;
      stale: boolean;
      attention_note: string | null;
      files: string[];
      created_at: string;
      updated_at: string;
      next_targets: { handoff_id: string; title: string; member_key: string; name: string; role: string; model: string; status: string }[];
      children: Node[];
    };

    const summary = { ...emptySummary };
    const nodes = new Map<string, Node>();
    const attention: JsonObject[] = [];

    for (const row of rows) {
      const id = text(row, "id");
      const status = text(row, "status");
      const updatedAt = text(row, "updated_at");
      const updatedMs = Date.parse(updatedAt);
      const stale = status === "active" && Number.isFinite(updatedMs) && (nowMs - updatedMs) >= staleMs;
      const displayStatus = stale ? "stale" : status;
      const toKey = text(row, "to_member_key");
      const fromKey = optionalText(row, "from_member_key");
      const member = memberMap.get(toKey) ?? null;
      const fromMember = fromKey ? memberMap.get(fromKey) ?? null : null;
      const rawAttention = optionalText(row, "attention_note");
      const attentionNote = rawAttention ?? (stale ? `${Math.max(1, Math.floor((nowMs - updatedMs) / 60_000))}분째 갱신이 없습니다. 정지 여부를 확인해 주세요.` : null);

      summary.total++;
      if (status === "completed") summary.completed++;
      else if (status === "pending") summary.pending++;
      else if (status === "blocked") summary.blocked++;
      else if (status === "needs_review") summary.needs_review++;
      else if (status === "active") summary.active++;
      if (stale) summary.stale++;

      const needsHuman = status === "blocked" || status === "needs_review" || stale;
      if (needsHuman) {
        summary.attention++;
        attention.push(json({
          id,
          title: text(row, "title"),
          status,
          display_status: displayStatus,
          stale,
          member_key: toKey,
          member_name: member?.name ?? toKey,
          member_role: member?.role ?? "other",
          member_model: member?.model ?? "",
          attention_note: attentionNote ?? (status === "blocked" ? "진행이 막혀 사람 확인이 필요합니다." : "검토가 필요합니다."),
          updated_at: updatedAt,
        }));
      }

      nodes.set(id, {
        id,
        parent_id: optionalText(row, "parent_id"),
        run_id: optionalText(row, "run_id"),
        repository: text(row, "repository"),
        environment: text(row, "environment"),
        from_member_key: fromKey,
        to_member_key: toKey,
        member: member ? { member_key: member.member_key, name: member.name, role: member.role, model: member.model } : null,
        from_member: fromMember ? { member_key: fromMember.member_key, name: fromMember.name, role: fromMember.role, model: fromMember.model } : null,
        title: text(row, "title"),
        brief: text(row, "brief"),
        condition: optionalText(row, "condition"),
        status,
        display_status: displayStatus,
        stale,
        attention_note: attentionNote,
        files: parseFiles(row["files_json"]),
        created_at: text(row, "created_at"),
        updated_at: updatedAt,
        next_targets: [],
        children: [],
      });
    }

    const roots: Node[] = [];
    for (const node of nodes.values()) {
      const parent = node.parent_id ? nodes.get(node.parent_id) : undefined;
      if (parent && parent.id !== node.id) {
        parent.children.push(node);
        parent.next_targets.push({
          handoff_id: node.id,
          title: node.title,
          member_key: node.to_member_key,
          name: node.member?.name ?? node.to_member_key,
          role: node.member?.role ?? "other",
          model: node.member?.model ?? "",
          status: node.display_status,
        });
      } else {
        roots.push(node);
      }
    }

    const matchesFilter = (node: Node): boolean => {
      if (input.member_key && node.to_member_key !== input.member_key) return false;
      if (input.status === "attention") return node.status === "blocked" || node.status === "needs_review" || node.stale;
      if (input.status === "stale") return node.stale;
      if (input.status) return node.status === input.status;
      return true;
    };
    const prune = (list: Node[]): Node[] => {
      if (!input.member_key && !input.status) return list;
      const out: Node[] = [];
      for (const node of list) {
        const filteredChildren = prune(node.children);
        if (matchesFilter(node) || filteredChildren.length > 0) {
          out.push({ ...node, children: filteredChildren });
        }
      }
      return out;
    };

    const members = this.readMembersWithLoad(input.project_id, input.repository, input.environment, input.stale_minutes);
    return json({
      project_id: input.project_id,
      scope: { repository: input.repository ?? null, environment: input.environment ?? null },
      stale_minutes: input.stale_minutes,
      summary,
      members,
      attention,
      roots: prune(roots),
      claims_verified: false,
      agent_reports_promoted: false,
    });
  }

  incomingForBriefing(projectId: string, scope: { repository: string; environment: string }): JsonObject[] {
    if (!this.hasTables()) return [];
    const rows = this.db.prepare(`SELECT h.id, h.parent_id, h.from_member_key, h.to_member_key, h.title, h.brief, h.condition, h.status, h.attention_note, h.updated_at,
        m.name AS to_name, m.role AS to_role, m.model AS to_model
      FROM team_handoffs h
      LEFT JOIN team_members m ON m.project_id = h.project_id AND m.member_key = h.to_member_key
      WHERE h.project_id = ? AND h.repository = ? AND h.environment = ? AND h.status IN ('pending', 'blocked', 'needs_review')
      ORDER BY CASE h.status WHEN 'blocked' THEN 0 WHEN 'needs_review' THEN 1 ELSE 2 END, h.updated_at DESC
      LIMIT 6`).all(projectId, scope.repository, scope.environment);
    return rows.map(row => json({
      handoff_id: text(row, "id"),
      parent_id: optionalText(row, "parent_id"),
      from_member_key: optionalText(row, "from_member_key"),
      to_member_key: text(row, "to_member_key"),
      to_name: optionalText(row, "to_name") ?? text(row, "to_member_key"),
      to_role: optionalText(row, "to_role") ?? "other",
      to_model: optionalText(row, "to_model") ?? "",
      title: text(row, "title"),
      brief: Array.from(text(row, "brief")).slice(0, 180).join(""),
      condition: optionalText(row, "condition"),
      status: text(row, "status"),
      attention_note: optionalText(row, "attention_note"),
    }));
  }

  private readMembersWithLoad(projectId: string, repository?: string, environment?: string, staleMinutes = 60): JsonObject[] {
    const memberRows = this.db.prepare("SELECT * FROM team_members WHERE project_id = ? ORDER BY role, member_key").all(projectId);
    const conditions = ["project_id = ?"];
    const params: SQLInputValue[] = [projectId];
    if (repository) { conditions.push("repository = ?"); params.push(repository); }
    if (environment) { conditions.push("environment = ?"); params.push(environment); }
    const handoffs = this.db.prepare(`SELECT to_member_key, title, status, updated_at FROM team_handoffs WHERE ${conditions.join(" AND ")} ORDER BY updated_at DESC`)
      .all(...params);
    const nowMs = this.now(), staleMs = staleMinutes * 60_000;
    return memberRows.map(row => {
      const key = text(row, "member_key");
      const mine = handoffs.filter(h => text(h, "to_member_key") === key);
      const activeTask = mine.find(h => text(h, "status") === "active");
      const counts = { active: 0, pending: 0, blocked: 0, needs_review: 0, completed: 0, stale: 0 };
      for (const h of mine) {
        const s = text(h, "status");
        if (s === "active") {
          counts.active++;
          const u = Date.parse(text(h, "updated_at"));
          if (Number.isFinite(u) && (nowMs - u) >= staleMs) counts.stale++;
        } else if (s === "pending") counts.pending++;
        else if (s === "blocked") counts.blocked++;
        else if (s === "needs_review") counts.needs_review++;
        else if (s === "completed") counts.completed++;
      }
      return json({
        member_key: key,
        name: text(row, "name"),
        role: text(row, "role"),
        model: text(row, "model"),
        notes: optionalText(row, "notes"),
        current_task: activeTask ? text(activeTask, "title") : null,
        counts,
      });
    });
  }
}
