import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { fixture, project, run } from "./helpers.mjs";
import { openLocal } from "../dist/runtime/local/app.js";
import { startViewer } from "../dist/transport/viewer/server.js";

const mainCli = fileURLToPath(new URL("../dist/runtime/local/main.js", import.meta.url));

test("team roster, nested handoff tree, stale detection, startup_briefing and viewer API stay consistent", async t => {
  const f = fixture(t);
  const binding = {
    version: 1, key: "team-demo", name: "Team Demo",
    repository: "main", environment: "development",
  };
  writeFileSync(join(f.directory, "skilly.project.json"), JSON.stringify(binding));
  const app = openLocal(f.path, binding, f.directory);
  t.after(() => app.close());
  const call = (name, input) => app.dispatcher.call(name, input);

  const resolved0 = await call("memory_resolve_project", {});
  const pid = resolved0.project.id;

  // Read-only query before any team tables exist must succeed cleanly without mutating DB:
  const beforeBytes = readFileSync(f.path);
  const emptyFlow = await call("memory_query_team_flow", { project_id: pid });
  assert.deepEqual(emptyFlow.roots, []);
  assert.deepEqual(emptyFlow.members, []);
  assert.deepEqual(readFileSync(f.path), beforeBytes);

  // Register team members:
  await call("memory_register_member", { project_id: pid, member_key: "lead-1", name: "리더", role: "lead", model: "Claude" });
  await call("memory_register_member", { project_id: pid, member_key: "design-1", name: "디자이너", role: "design", model: "Gemini" });
  await call("memory_register_member", { project_id: pid, member_key: "dev-1", name: "개발자 A", role: "dev", model: "GPT Codex" });
  await call("memory_register_member", { project_id: pid, member_key: "qa-1", name: "검증자", role: "qa", model: "Grok" });

  // Reject unregistered target member:
  await assert.rejects(
    call("memory_handoff_task", {
      project_id: pid, to_member_key: "ghost-1", title: "무효", brief: "없는 멤버", idempotency_key: "bad-member",
    }),
    { code: "not_found" },
  );

  // Build tree: lead-1 (completed) -> dev-1 (active, linked to run) -> qa-1 (pending)
  //                               -> design-1 (blocked)
  const devRunId = await run(call, pid, { goal: "팝업 프론트 구현", repository: "main", idempotency_key: "dev-run" });

  const rootHandoff = await call("memory_handoff_task", {
    project_id: pid, to_member_key: "lead-1", title: "기획: 교수 따라가기 개선",
    brief: "요구사항을 정리하고 구현·디자인으로 분배합니다.", condition: "요구서 확정",
    status: "completed", files: ["docs/follow-req.md"], idempotency_key: "h-root",
  });
  // Idempotent replay returns identical receipt, altered payload conflicts:
  assert.deepEqual(
    await call("memory_handoff_task", {
      project_id: pid, to_member_key: "lead-1", title: "기획: 교수 따라가기 개선",
      brief: "요구사항을 정리하고 구현·디자인으로 분배합니다.", condition: "요구서 확정",
      status: "completed", files: ["docs/follow-req.md"], idempotency_key: "h-root",
    }),
    rootHandoff,
  );
  await assert.rejects(
    call("memory_handoff_task", {
      project_id: pid, to_member_key: "lead-1", title: "다른 제목",
      brief: "변경된 내용", status: "completed", idempotency_key: "h-root",
    }),
    { code: "idempotency_conflict" },
  );

  const devHandoff = await call("memory_handoff_task", {
    project_id: pid, parent_id: rootHandoff.handoff.id, from_member_key: "lead-1", to_member_key: "dev-1",
    run_id: devRunId, title: "팝업 프론트 구현", brief: "연결 버튼 상태 구현",
    condition: "단위 테스트 통과", status: "active", files: ["components/follow-popup.tsx"],
    idempotency_key: "h-dev",
  });
  const qaHandoff = await call("memory_handoff_task", {
    project_id: pid, parent_id: devHandoff.handoff.id, from_member_key: "dev-1", to_member_key: "qa-1",
    title: "실서버 화면 검증", brief: "학생 먼저·교수 나중 시나리오 검증",
    condition: "시나리오 3종 통과", status: "pending", idempotency_key: "h-qa",
  });
  const blockedHandoff = await call("memory_handoff_task", {
    project_id: pid, parent_id: rootHandoff.handoff.id, from_member_key: "lead-1", to_member_key: "design-1",
    title: "빈 상태 UI 결정 대기", brief: "권한 없을 때 문구 확정 필요",
    status: "blocked", attention_note: "사람 결정 필요: 빈 상태 안내 문구를 확정해 주세요.",
    idempotency_key: "h-blocked",
  });

  // Backdate devHandoff updated_at by 3 hours to test stale detection:
  const rawDb = new DatabaseSync(f.path);
  try {
    rawDb.prepare("UPDATE team_handoffs SET updated_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(), devHandoff.handoff.id);
  } finally {
    rawDb.close();
  }

  // Verify tree & stale/blocked attention via MCP:
  const flow = await call("memory_query_team_flow", { project_id: pid, stale_minutes: 60 });
  assert.equal(flow.summary.total, 4);
  assert.equal(flow.summary.completed, 1);
  assert.equal(flow.summary.active, 1);
  assert.equal(flow.summary.pending, 1);
  assert.equal(flow.summary.blocked, 1);
  assert.equal(flow.summary.stale, 1);
  assert.equal(flow.summary.attention, 2);
  assert.equal(flow.roots.length, 1);
  assert.equal(flow.roots[0].next_targets.length, 2);
  const devNode = flow.roots[0].children.find(c => c.id === devHandoff.handoff.id);
  assert.equal(devNode.stale, true);
  assert.equal(devNode.display_status, "stale");
  assert.equal(devNode.next_targets[0].member_key, "qa-1");
  assert.equal(devNode.next_targets[0].model, "Grok");

  // Verify attention filter prunes tree while preserving ancestors:
  const attnFlow = await call("memory_query_team_flow", { project_id: pid, status: "attention" });
  assert.equal(attnFlow.roots.length, 1);
  const prunedDev = attnFlow.roots[0].children.find(c => c.id === devHandoff.handoff.id);
  assert.equal(prunedDev.children.length, 0);

  // Verify startup_briefing automatically surfaces pending/blocked handoffs:
  const resolved1 = await call("memory_resolve_project", {});
  assert.equal(resolved1.startup_briefing.pending_handoffs.length, 2);
  assert.deepEqual(
    resolved1.startup_briefing.pending_handoffs.map(h => h.handoff_id),
    [blockedHandoff.handoff.id, qaHandoff.handoff.id],
  );

  // Verify updateHandoff transitions status & clears attention_note:
  const updated = await call("memory_update_handoff", {
    project_id: pid, handoff_id: blockedHandoff.handoff.id, status: "completed", attention_note: null,
  });
  assert.equal(updated.handoff.status, "completed");
  assert.equal(updated.handoff.attention_note, null);

  // Verify CLI (`skilly call`) works identically for multiplexer orchestration:
  const cliRes = spawnSync(
    process.execPath,
    [mainCli, "call", "memory_list_members", "--project", f.directory, "--db", f.path],
    { input: JSON.stringify({ project_id: pid }), encoding: "utf8" },
  );
  assert.equal(cliRes.status, 0, cliRes.stderr);
  const cliMembers = JSON.parse(cliRes.stdout);
  assert.equal(cliMembers.members.length, 4);

  // Verify HTTP viewer /api/team-flow matches MCP projection:
  const viewer = await startViewer({ db: f.path, port: 0 });
  t.after(() => viewer.close());
  const token = new URLSearchParams(new URL(viewer.url).hash.slice(1)).get("token");
  assert.equal((await fetch(`${viewer.origin}/api/team-flow?project=${pid}`)).status, 401);
  const httpRes = await fetch(`${viewer.origin}/api/team-flow?project=${pid}&repository=main&environment=development`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(httpRes.status, 200);
  const httpFlow = await httpRes.json();
  const mcpFlow = await call("memory_query_team_flow", { project_id: pid });
  assert.deepEqual(httpFlow.roots, mcpFlow.roots);
  assert.deepEqual(httpFlow.summary, mcpFlow.summary);
  assert.deepEqual(httpFlow.members, mcpFlow.members);

  // Verify authenticated POST /api/team-flow/update enforces origin and updates handoff state:
  const postPayload = JSON.stringify({
    project_id: pid, repository: "main", environment: "development",
    handoff_id: qaHandoff.handoff.id, status: "completed", attention_note: null,
  });
  const noOrigin = await fetch(`${viewer.origin}/api/team-flow/update`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: postPayload,
  });
  assert.equal(noOrigin.status, 403);
  const okPost = await fetch(`${viewer.origin}/api/team-flow/update`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, Origin: viewer.origin, "Content-Type": "application/json" },
    body: postPayload,
  });
  assert.equal(okPost.status, 200);
  assert.equal((await okPost.json()).handoff.status, "completed");
});
