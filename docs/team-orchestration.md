# 멀티 LLM 팀 협업 및 허더(멀티플렉서) 연동 가이드

여러 LLM(Claude, GPT Codex, Gemini, Grok, Cursor 등)을 리더·개발자·디자이너·검증자 역할로 나눠 협업할 때, **AI끼리는 JSON(MCP / CLI)** 으로 인계를 주고받고 **사람은 웹 화면(`팀 흐름`)** 에서 전체 트리·진행 상태·확인 필요 항목을 한눈에 보는 워크플로입니다.

## 1. 기본 원칙

- **공유 저장소는 하나**: 모든 AI와 허더가 같은 프로젝트 DB(`.skilly/memory.sqlite`)를 바라봅니다.
- **MCP와 CLI 모두 동일하게 동작**:
  - MCP가 연결된 에이전트(Antigravity, Codex, Cursor 등): `memory_*` 도구를 직접 호출
  - 허더/쉘 멀티플렉서 또는 MCP 미연결 에이전트: `node <Skilly>/dist/runtime/local/main.js call <도구명> --project <프로젝트경로> --db <DB경로>`로 동일한 JSON 입력 전달
- **자동 브리핑**: 에이전트가 세션 시작 시 `memory_resolve_project`만 호출해도 `startup_briefing.pending_handoffs`에 현재 대기·막힘·검토 필요 인계가 자동으로 표시됩니다.

---

## 2. 팀원 명부 등록 (프로젝트당 1회)

역할(`lead | dev | design | qa | review | ops | other`)과 모델을 고정 키(`member_key`)로 등록합니다.

```bash
SKILLY="/Volumes/DevSSD/Projects/Skilly/dist/runtime/local/main.js"
PROJECT="/Volumes/DevSSD/Projects/Skilly"
DB="/Volumes/DevSSD/Projects/Skilly/.skilly/memory.sqlite"
PID="<memory_resolve_project로 확인한 project.id>"

node "$SKILLY" call memory_register_member --project "$PROJECT" --db "$DB" <<EOF
{"project_id":"$PID","member_key":"lead-1","name":"리더","role":"lead","model":"Claude","notes":"작업 분배 및 최종 승인"}
EOF
```

---

## 3. 작업 인계 트리 만들기 및 상태 갱신

### (1) 루트 작업 생성 (리더)

```bash
node "$SKILLY" call memory_handoff_task --project "$PROJECT" --db "$DB" <<EOF
{
  "project_id": "$PID",
  "idempotency_key": "feature-x-root",
  "to_member_key": "lead-1",
  "title": "기능 X 요구사항 정리",
  "brief": "설계 확정 후 개발과 검증으로 분배",
  "condition": "요구사항 확정",
  "status": "completed",
  "files": ["docs/spec.md"]
}
EOF
```

### (2) 다음 모델 작업자에게 인계 (`parent_id` 연결)

위에서 반환된 `handoff.id`를 `parent_id`로 넘기면 웹 화면에 **트리 가지**와 **`끝나면 → 개발자(GPT Codex)`** 인계 경로가 자동으로 그려집니다.

```bash
node "$SKILLY" call memory_handoff_task --project "$PROJECT" --db "$DB" <<EOF
{
  "project_id": "$PID",
  "idempotency_key": "feature-x-dev",
  "parent_id": "<부모 handoff.id>",
  "from_member_key": "lead-1",
  "to_member_key": "dev-1",
  "title": "기능 X 백엔드 구현",
  "brief": "API 핸들러와 단위 테스트를 구현합니다.",
  "condition": "단위 테스트 통과",
  "status": "pending",
  "files": ["src/api/feature-x.ts"]
}
EOF
```

### (3) 작업 수락·완료·막힘 보고 (`memory_update_handoff`)

- 작업 시작: `"status": "active"`, 실제 Skilly 작업과 연결 시 `"run_id": "<run.id>"` 추가
- 작업 완료: `"status": "completed"`, `"attention_note": null`
- 사람 결정이 필요하거나 막힘: `"status": "blocked"` (또는 `"needs_review"`), `"attention_note": "사람이 결정할 내용"`

> **정지 의심(Stale) 자동 표시**: `active` 상태로 60분 이상 갱신이 없으면 웹 화면 상단 **사람 확인 필요** 띠에 자동으로 올라옵니다.

### (4) 전체 트리 JSON 조회 (허더 / AI 공용)

```bash
node "$SKILLY" call memory_query_team_flow --project "$PROJECT" --db "$DB" <<EOF
{"project_id":"$PID","stale_minutes":60}
EOF
```

---

## 4. 역할별 프롬프트 템플릿 (허더·에이전트용)

### 리더 (`lead-1`)
> 작업을 시작하면 `memory_resolve_project`로 `startup_briefing.pending_handoffs`와 `memory_query_team_flow`를 먼저 확인하라.
> 새 큰 작업을 쪼갤 때는 `memory_handoff_task`로 루트 작업을 만들고, 각 하위 작업에 `parent_id`, `from_member_key: "lead-1"`, `to_member_key`, `condition`, `files`를 명시해 인계하라.
> 사람 결정이 필요하면 `status: "blocked"`와 `attention_note`를 남겨라.

### 개발자 / 디자이너 (`dev-1`, `dev-2`, `design-1`)
> 세션 시작 시 `memory_resolve_project`에서 내 `member_key`로 온 `pending_handoffs`를 확인하라.
> 작업을 맡으면 `memory_begin_task`로 `run_id`를 받은 뒤 `memory_update_handoff`로 `status: "active"`와 `run_id`를 연결하라.
> 구현과 검증을 마치면 `memory_finish_task` 후 `memory_update_handoff(status: "completed")`로 마감하고, 후속 검증이 필요하면 `memory_handoff_task`로 `qa-1`에게 인계하라.

### 검증자 / 리뷰어 (`qa-1`, `review-1`)
> `memory_query_team_flow(member_key: "qa-1", status: "pending")`으로 인계된 검증 항목과 `condition`을 확인하라.
> 검증 통과 시 `memory_update_handoff(status: "completed")`, 실패나 정책 모호점이 있으면 `status: "blocked"`와 구체적인 `attention_note`를 기록해 리더와 사람이 즉시 볼 수 있게 하라.
