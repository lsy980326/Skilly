import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fixture, project, run, checkpoint } from "./helpers.mjs";
import { openLocal } from "../dist/runtime/local/app.js";
import { SqliteViewer } from "../dist/adapters/storage/sqlite/viewer.js";
import { initialize } from "../dist/adapters/storage/transfer/database.js";
import { inspectMemory } from "../scripts/inspect-memory.mjs";

test("memory_query_context finds structured report files, symbols and titles missing from body without matching JSON keys", async t => {
  const f = fixture(t);
  const pid = await project(f.call);
  const rid = await run(f.call, pid);

  const saved = await f.call("memory_checkpoint", checkpoint(pid, rid, {
    topic: "presence-sync",
    kind: "change",
    body: "구독 직후 초기 접속자 명단을 전달하도록 순서를 바로잡았습니다.",
    report_origin: "contemporaneous",
    report: {
      title: "접속 명단 브로커 전달 순서 수정",
      summary: "학생이 먼저 들어온 뒤 교수 화면에서 사라지던 현상을 해결했습니다.",
      changes: ["구독 핸들러 이후 스냅샷 전송"],
      next_steps: ["실제 개발 서버 재확인"],
      technical: {
        files: ["src/classroom/ClassroomPresenceBroker.ts", "ui/workstream.js"],
        symbols: ["dispatchInitialPresenceSnapshot"],
        commands: ["node --test tests/presence.test.mjs"],
      },
    },
  }));

  // File path, basename, symbol, and report title are absent from body, yet searchable:
  for (const q of [
    "ClassroomPresenceBroker.ts",
    "src/classroom/ClassroomPresenceBroker.ts",
    "dispatchInitialPresenceSnapshot",
    "브로커 전달 순서",
    "presence.test.mjs",
  ]) {
    const res = await f.call("memory_query_context", { project_id: pid, query: q });
    assert.equal(res.status, "matched", `Expected match for query: ${q}`);
    assert.equal(res.records[0].id, saved.record_id);
    assert.equal(res.records[0].report_summary.title, "접속 명단 브로커 전달 순서 수정");
    assert.deepEqual(res.records[0].report_summary.files, ["src/classroom/ClassroomPresenceBroker.ts", "ui/workstream.js"]);
    assert.deepEqual(res.records[0].report_summary.symbols, ["dispatchInitialPresenceSnapshot"]);
  }

  // JSON schema keys like "technical" or "limitations" must not match when absent from values:
  for (const schemaKey of ["technical", "limitations"]) {
    const res = await f.call("memory_query_context", { project_id: pid, query: schemaKey });
    assert.equal(res.records.length, 0, `JSON key "${schemaKey}" should not false-match`);
  }
});

test("memory_query_context falls back to ranked partial-term matches when strict AND yields zero rows", async t => {
  const f = fixture(t);
  const pid = await project(f.call);
  const rid = await run(f.call, pid);

  const weak = await f.call("memory_checkpoint", checkpoint(pid, rid, {
    idempotency_key: "weak",
    topic: "classroom",
    body: "교수 화면 버튼 색상만 조정했습니다.",
  }));
  const strong = await f.call("memory_checkpoint", checkpoint(pid, rid, {
    idempotency_key: "strong",
    topic: "classroom-follow",
    body: "교수 따라가기 팝업에서 연결 무반응 문제를 수정했습니다.",
    report: {
      title: "따라가기 팝업 무반응 수정",
      summary: "구독 응답 지연을 처리했습니다.",
      technical: { files: ["ui/follow-popup.js"] },
    },
  }));
  // Superseded record must remain excluded even in partial fallback:
  const old = await f.call("memory_checkpoint", checkpoint(pid, rid, {
    idempotency_key: "old",
    topic: "legacy-follow",
    body: "교수 따라가기 팝업 무반응 구형 메모",
  }));
  await f.call("memory_checkpoint", checkpoint(pid, rid, {
    idempotency_key: "new-replace",
    topic: "legacy-follow",
    supersedes: old.record_id,
    body: "대체된 무관 메모",
  }));

  // 4 terms where 3 match `strong`, 1 matches `weak`, and 1 ("미존재키워드") matches nothing:
  const res = await f.call("memory_query_context", {
    project_id: pid,
    query: "따라가기 팝업 무반응 미존재키워드",
  });
  assert.equal(res.status, "matched");
  assert.equal(res.records[0].id, strong.record_id);
  assert.equal(res.records.some(r => r.id === old.record_id), false);
  assert.equal(res.records.some(r => r.id === weak.record_id), false);
});

test("memory_query_overview tasks search matches unlinked tasks by reported file and symbol with viewer parity", async t => {
  const f = fixture(t);
  const pid = await project(f.call);
  // Deliberately omit `features` (mirroring the 56% unlinked tasks in real usage):
  const rid = await run(f.call, pid, { goal: "화면 응답성 수정", idempotency_key: "unlinked-run" });
  await f.call("memory_checkpoint", checkpoint(pid, rid, {
    body: "클릭 핸들러 중복 등록을 제거했습니다.",
    report_origin: "contemporaneous",
    report: {
      title: "중복 핸들러 제거",
      summary: "클릭 시 두 번 호출되던 문제를 막았습니다.",
      technical: {
        files: ["ui/workstream.js"],
        symbols: ["bindWorkstreamEvents"],
      },
    },
  }));

  const viewer = new SqliteViewer(f.path);
  t.after(() => viewer.close());

  for (const [q, expectedKind] of [
    ["ui/workstream.js", "report_file"],
    ["bindWorkstreamEvents", "report_symbol"],
    ["중복 핸들러", "report_title"],
  ]) {
    const mcp = await f.call("memory_query_overview", { project_id: pid, view: "tasks", query: q });
    assert.deepEqual(mcp.items.map(i => i.id), [rid]);
    assert.ok(mcp.items[0].match_reasons.some(r => r.kind === expectedKind), `Expected reason ${expectedKind} for ${q}`);
    const human = viewer.runs(pid, { query: q });
    assert.deepEqual(human.items.map(i => i.id), [rid]);
    assert.deepEqual(human.items[0].match_reasons, mcp.items[0].match_reasons);
  }
});

test("startup_briefing automatically surfaces active decisions, incomplete plans and recent summaries on resolve and begin", async t => {
  const f = fixture(t);
  const binding = {
    version: 1, key: "briefing-proj", name: "Briefing Project",
    repository: "main", environment: "development",
    component: { key: "web", name: "Web" },
  };
  writeFileSync(join(f.directory, "skilly.project.json"), JSON.stringify(binding));
  const app = openLocal(f.path, binding, f.directory);
  t.after(() => app.close());
  const call = (name, input) => app.dispatcher.call(name, input);

  const initial = await call("memory_resolve_project", {});
  assert.deepEqual(initial.startup_briefing, {
    active_decisions: [],
    incomplete_plans: [],
    recent_summaries: [],
    pending_handoffs: [],
    claims_verified: false,
    agent_reports_promoted: false,
  });
  const pid = initial.project.id;

  const rid = (await call("memory_begin_task", {
    project_id: pid, goal: "초기 아키텍처 결정 및 계획 등록", mode: "change",
    components: [{ key: "web", name: "Web" }],
    features: [{ key: "presence", name: "접속 상태" }],
    idempotency_key: "begin-1",
  })).run.id;

  // Record one active decision and one withdrawn decision:
  await call("memory_checkpoint", {
    project_id: pid, run_id: rid, topic: "presence", kind: "decision",
    body: "초기 명단은 SUBSCRIBE 직후 단일 스냅샷으로 보낸다.",
    report_origin: "contemporaneous",
    decision: {
      subject: "presence-snapshot-order",
      title: "접속 명단 전송 시점",
      action: "decide",
      choice_key: "after-subscribe",
      targets: [],
      expected_current_ids: [],
      component_key: "web",
      feature_key: "presence",
      source: { kind: "user_statement", reference: "설계 합의", quote: "구독 직후 보낸다" },
    },
    idempotency_key: "dec-1",
  });
  const tempDec = await call("memory_checkpoint", {
    project_id: pid, run_id: rid, topic: "presence", kind: "decision",
    body: "철회될 임시 결정",
    report_origin: "contemporaneous",
    decision: {
      subject: "temp-rule", title: "임시 규칙", action: "decide", choice_key: "temp",
      targets: [], expected_current_ids: [], component_key: "web",
      source: { kind: "user_statement", reference: "임시", quote: "임시" },
    },
    idempotency_key: "dec-temp",
  });
  await call("memory_checkpoint", {
    project_id: pid, run_id: rid, topic: "presence", kind: "decision",
    body: "임시 결정 철회",
    report_origin: "contemporaneous",
    decision: {
      subject: "temp-rule", title: "임시 규칙 철회", action: "withdraw",
      targets: [tempDec.record_id], expected_current_ids: [tempDec.record_id], component_key: "web",
      source: { kind: "user_statement", reference: "철회", quote: "철회" },
    },
    idempotency_key: "dec-withdraw",
  });

  // Save a 2-item plan and complete 1 item:
  await call("memory_save_plan", {
    project_id: pid, run_id: rid, plan_key: "presence-rollout", title: "접속 명단 개선 계획",
    source_kind: "conversation", source_ref: "대화 합의", source_body: "1. 브로커 수정\n2. 화면 검증",
    items: [
      { key: "broker", title: "브로커 스냅샷 순서 수정", component_key: "web", criteria: [{ key: "c1", text: "순서 보장" }] },
      { key: "ui-check", title: "교수 팝업 실서버 확인", component_key: "web", criteria: [{ key: "c2", text: "팝업 표시" }] },
    ],
    idempotency_key: "plan-1",
  });
  const cp = await call("memory_checkpoint", {
    project_id: pid, run_id: rid, topic: "presence", kind: "change",
    body: "브로커 스냅샷 순서 수정 완료", report_origin: "contemporaneous", idempotency_key: "cp-broker",
  });
  await call("memory_update_plan_item", {
    project_id: pid, run_id: rid, plan_key: "presence-rollout", version: 1, item_key: "broker",
    record_id: cp.record_id, state: "completed", note: "브로커 반영 완료",
    criteria_results: [{ key: "c1", met: true, detail: "단위 테스트 확인" }],
    idempotency_key: "plan-upd-1",
  });

  await call("memory_finish_task", {
    project_id: pid, run_id: rid, outcome: "completed",
    summary: "브로커 순서 수정 완료, 교수 팝업 확인 남음",
    report_origin: "contemporaneous",
    report: {
      title: "브로커 접속 명단 수정",
      summary: "구독 직후 명단을 보내도록 수정했습니다.",
      next_steps: ["교수 팝업 실서버 확인"],
    },
    idempotency_key: "finish-1",
  });

  // Next session resolves project and gets deterministic automatic briefing:
  const resolvedA = await call("memory_resolve_project", {});
  const resolvedB = await call("memory_resolve_project", {});
  assert.deepEqual(resolvedA, resolvedB);

  const brief = resolvedA.startup_briefing;
  assert.equal(brief.claims_verified, false);
  assert.equal(brief.agent_reports_promoted, false);
  assert.deepEqual(brief.active_decisions.map(d => d.subject), ["presence-snapshot-order"]);
  assert.equal(brief.active_decisions[0].choices[0].choice_key, "after-subscribe");
  assert.equal(brief.incomplete_plans.length, 1);
  assert.equal(brief.incomplete_plans[0].plan_key, "presence-rollout");
  assert.deepEqual(brief.incomplete_plans[0].remaining_items.map(i => i.key), ["ui-check"]);
  assert.equal(brief.recent_summaries.length, 1);
  assert.equal(brief.recent_summaries[0].title, "브로커 접속 명단 수정");
  assert.deepEqual(brief.recent_summaries[0].next_steps, ["교수 팝업 실서버 확인"]);

  // Begin task also embeds startup_briefing:
  const nextBegin = await call("memory_begin_task", {
    project_id: pid, goal: "교수 팝업 후속 검증", mode: "change", idempotency_key: "begin-2",
  });
  assert.deepEqual(nextBegin.startup_briefing, brief);
});

test("inspectMemory reads schema v16 and v17 databases without mutating bytes", async t => {
  const f = fixture(t);
  await f.app.close();
  writeFileSync(join(f.directory, "skilly.project.json"), JSON.stringify({
    version: 1, key: "v17-check", name: "v17-check", repository: "default", environment: "development",
  }));
  const v17Path = join(f.directory, "fresh-v17.sqlite");
  const db = new DatabaseSync(v17Path);
  try {
    initialize(db, false, 16);
    db.exec(readFileSync(new URL("../migrations/017-attachments.sql", import.meta.url), "utf8"));
  } finally {
    db.close();
  }
  const before = readFileSync(v17Path);
  const report = inspectMemory({ project: f.directory, db: v17Path });
  assert.equal(report.status, "project_not_registered");
  assert.deepEqual(readFileSync(v17Path), before);
});
