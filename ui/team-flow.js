const ROLE_LABELS = { lead: "리더", dev: "개발자", design: "디자이너", qa: "검증자", review: "리뷰어", ops: "운영", other: "팀원" };
const STATUS_LABELS = {
  completed: "완료", active: "진행중", pending: "인계 대기",
  blocked: "막힘", needs_review: "검토 필요", stale: "정지 의심",
};

function relative(iso) {
  const mins = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(mins) || mins < 0) return iso || "—";
  if (mins < 1) return "방금 전";
  if (mins < 60) return `${mins}분 전`;
  if (mins < 1440) return `${Math.floor(mins / 60)}시간 전`;
  return `${Math.floor(mins / 1440)}일 전`;
}

export function createTeamFlow({ document, request, onTask }) {
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  };
  const roleBadge = (role) => el("span", `tf-role ${role || "other"}`, ROLE_LABELS[role] || "팀원");

  let dialog, project, data = null, filter = "all", selectedId = null, epoch = 0;
  let byId = new Map(), parentById = new Map();

  function indexTree(roots) {
    byId = new Map();
    parentById = new Map();
    const walk = (list, parent) => {
      for (const node of list || []) {
        byId.set(node.id, node);
        if (parent) parentById.set(node.id, parent);
        walk(node.children, node);
      }
    };
    walk(roots, null);
  }

  function isAttention(node) {
    return node.display_status === "blocked" || node.display_status === "needs_review" || node.display_status === "stale";
  }

  function visible(node) {
    if (filter === "all") return true;
    const hit = filter === "active" ? node.status === "active" : isAttention(node);
    return hit || (node.children || []).some(visible);
  }

  function ensureDialog() {
    if (dialog) return dialog;
    dialog = el("dialog", "team-flow-dialog");
    dialog.setAttribute("aria-label", "팀 작업 흐름");
    document.body.append(dialog);
    return dialog;
  }

  function renderNextLine(node) {
    const line = el("div", "tf-next");
    const targets = node.next_targets || [];
    if (!targets.length) {
      line.classList.add("end");
      line.textContent = node.status === "completed" ? "마지막 단계 · 인계 없음" : "마지막 단계";
      return line;
    }
    line.append(el("span", "", node.status === "completed" ? "완료되어 넘겨짐" : "끝나면"), el("span", "tf-arrow", "→"));
    for (const target of targets) {
      const chip = el("span", "tf-tgt");
      chip.append(roleBadge(target.role), el("span", "", target.model || target.name));
      line.append(chip);
    }
    return line;
  }

  function renderNodeCard(node) {
    const m = node.member || { name: node.to_member_key, role: "other", model: "" };
    const card = el("div", `tf-node ${node.display_status}${selectedId === node.id ? " sel" : ""}`);
    card.dataset.id = node.id;
    const row1 = el("div", "tf-row1");
    const pill = el("span", `tf-pill ${node.display_status}`);
    pill.append(el("i", `tf-dot ${node.display_status}`), document.createTextNode(STATUS_LABELS[node.display_status] || node.display_status));
    row1.append(roleBadge(m.role), el("span", "tf-who", m.name), ...(m.model ? [el("span", "tf-model", m.model)] : []), pill);
    card.append(row1, el("div", "tf-title", node.title), el("p", "tf-desc", node.brief), renderNextLine(node));
    if (node.children?.length) {
      const fold = el("button", "tf-fold", "접기/펼치기");
      fold.type = "button";
      fold.addEventListener("click", (event) => {
        event.stopPropagation();
        card.parentElement?.classList.toggle("collapsed");
      });
      card.append(fold);
    }
    card.addEventListener("click", () => select(node.id, false));
    return card;
  }

  function renderBranch(node) {
    const li = el("li");
    li.append(renderNodeCard(node));
    const kids = (node.children || []).filter(visible);
    if (kids.length) {
      const ul = el("ul");
      for (const child of kids) ul.append(renderBranch(child));
      li.append(ul);
    }
    return li;
  }

  function renderDetail(container) {
    container.replaceChildren();
    const node = selectedId ? byId.get(selectedId) : null;
    if (!node) {
      container.append(el("p", "tf-empty", "트리에서 작업을 선택하면 상세와 AI용 JSON을 볼 수 있습니다."));
      return;
    }
    const m = node.member || { name: node.to_member_key, role: "other", model: "" };
    const head = el("div", "tf-row1");
    head.append(roleBadge(m.role), el("span", "tf-who", m.name), ...(m.model ? [el("span", "tf-model", m.model)] : []));
    container.append(head, el("h4", "", node.title), el("p", "tf-desc", node.brief));
    if (node.attention_note) container.append(el("p", "tf-warn", node.attention_note));

    const dl = el("dl", "tf-kv");
    const add = (label, value) => {
      dl.append(el("dt", "", label));
      const dd = el("dd");
      if (value instanceof Node) dd.append(value);
      else dd.textContent = String(value);
      dl.append(dd);
    };
    add("상태", `${STATUS_LABELS[node.display_status] || node.display_status} · ${relative(node.updated_at)}`);
    const parent = parentById.get(node.id);
    add("받은 곳", parent ? `${parent.member?.name || parent.to_member_key} (${parent.member?.model || "—"}) 에서 인계` : "시작 작업");
    add("끝나면", node.next_targets?.length
      ? `${node.next_targets.map(t => `${t.name}(${t.model || t.role})`).join(", ")} 에게 인계`
      : "인계 없음");
    add("인계 조건", node.condition || "—");
    const filesWrap = el("div", "tf-files");
    if (node.files?.length) for (const file of node.files) filesWrap.append(el("code", "", file));
    else filesWrap.textContent = "—";
    add("관련 파일", filesWrap);
    container.append(dl);

    if (node.run_id && onTask) {
      const openRunBtn = el("button", "button", "연결된 작업 기록 보기 →");
      openRunBtn.type = "button";
      openRunBtn.addEventListener("click", () => { dialog.close(); void onTask(node.run_id); });
      container.append(openRunBtn);
    }

    const actionsBox = el("div", "tf-actions");
    actionsBox.append(el("p", "tf-actions-title", "사람 확인 · 상태 변경"));
    const noteInput = el("input", "tf-note-input");
    noteInput.type = "text";
    noteInput.maxLength = 600;
    noteInput.placeholder = "결정 메모 또는 막힘 사유 (선택)";
    const btnRow = el("div", "tf-action-row");
    const feedback = el("p", "tf-feedback", "");
    feedback.setAttribute("role", "status");

    const buttons = [];
    const applyStatus = async (nextStatus, clearAttention) => {
      for (const b of buttons) b.disabled = true;
      feedback.className = "tf-feedback";
      feedback.textContent = "상태를 저장하는 중…";
      try {
        const typed = noteInput.value.trim();
        const payload = {
          project_id: project.id,
          repository: node.repository,
          environment: node.environment,
          handoff_id: node.id,
          status: nextStatus,
          attention_note: clearAttention ? null : (typed || (nextStatus === "blocked" ? "사람이 막힘으로 표시했습니다." : null)),
        };
        await request("/api/team-flow/update", { method: "POST", body: JSON.stringify(payload) });
        await load();
      } catch (error) {
        feedback.className = "tf-feedback error";
        feedback.textContent = error instanceof Error ? error.message : "상태를 저장하지 못했습니다.";
        for (const b of buttons) b.disabled = false;
      }
    };
    const addBtn = (label, cls, nextStatus, clearAttention) => {
      const b = el("button", `tf-action-btn ${cls}`.trim(), label);
      b.type = "button";
      b.addEventListener("click", () => { void applyStatus(nextStatus, clearAttention); });
      buttons.push(b);
      btnRow.append(b);
    };
    if (node.status !== "completed") addBtn("승인 · 완료", "primary", "completed", true);
    if (node.status === "blocked" || node.status === "needs_review" || node.stale) addBtn("막힘 해제 → 대기", "", "pending", true);
    if (node.status === "pending" || node.status === "blocked" || node.status === "needs_review") addBtn("진행중으로", "", "active", true);
    if (node.status === "active" || node.status === "pending") addBtn("막힘 표시", "danger", "blocked", false);
    if (node.status === "completed") addBtn("다시 대기로", "", "pending", true);
    actionsBox.append(noteInput, btnRow, feedback);
    container.append(actionsBox);

    const aiBox = el("details", "tf-ai");
    aiBox.append(el("summary", "", "AI가 보는 형태 (JSON)"));
    const aiPayload = {
      handoff_id: node.id,
      member_key: node.to_member_key,
      role: m.role,
      model: m.model,
      status: node.status,
      display_status: node.display_status,
      stale: node.stale,
      run_id: node.run_id,
      brief: node.brief,
      handoff: {
        parent_id: node.parent_id,
        from_member_key: node.from_member_key,
        on_done: (node.next_targets || []).map(t => ({ handoff_id: t.handoff_id, to_member_key: t.member_key, role: t.role, model: t.model })),
        condition: node.condition,
      },
      files: node.files || [],
      attention_note: node.attention_note,
      claims_verified: false,
    };
    aiBox.append(el("pre", "", JSON.stringify(aiPayload, null, 2)));
    container.append(aiBox);
  }

  function renderRoster(container) {
    container.replaceChildren();
    const members = data?.members || [];
    if (!members.length) {
      container.append(el("p", "tf-empty", "등록된 팀원이 아직 없습니다."));
      return;
    }
    for (const m of members) {
      const row = el("div", "tf-member");
      const av = el("div", `tf-av ${m.role || "other"}`, (m.name || m.member_key || "?").slice(0, 1));
      const textWrap = el("div", "tf-m-text");
      textWrap.append(
        el("div", "tf-m-name", `${m.name} · ${ROLE_LABELS[m.role] || "팀원"}`),
        el("div", "tf-m-sub", `${m.model}${m.current_task ? ` · 작업 중: ${m.current_task}` : " · 대기 중"}`),
      );
      const load = el("div", "tf-m-load", `대기 ${m.counts?.pending ?? 0}건`);
      row.append(av, textWrap, load);
      container.append(row);
    }
  }

  function select(id, scroll) {
    selectedId = id;
    renderContent();
    if (scroll) {
      const target = dialog.querySelector(`.tf-node[data-id="${id}"]`);
      if (target) target.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }

  function renderContent() {
    if (!dialog) return;
    dialog.replaceChildren();
    const shell = el("div", "tf-shell");

    const head = el("header", "tf-head");
    const headLeft = el("div");
    headLeft.append(
      el("p", "tf-eyebrow", "TEAM FLOW"),
      el("h2", "", `${project?.name || "서비스"} · 팀 작업 흐름`),
      el("p", "tf-sub", "누가 무슨 일을 하고, 끝나면 어떤 모델 작업자에게 인계되는지 트리 형태로 봅니다."),
    );
    const headRight = el("div", "tf-head-right");
    const chips = el("div", "tf-chips");
    const s = data?.summary || { active: 0, pending: 0, completed: 0, attention: 0 };
    for (const [label, count, cls] of [["진행중", s.active, "active"], ["인계 대기", s.pending, "pending"], ["완료", s.completed, "completed"], ["사람 확인 필요", s.attention, "blocked"]]) {
      const chip = el("span", "tf-chip");
      chip.append(el("i", `tf-dot ${cls}`), document.createTextNode(label), el("strong", "", count));
      chips.append(chip);
    }
    const refreshBtn = el("button", "button quiet", "↻ 새로고침");
    refreshBtn.type = "button";
    refreshBtn.addEventListener("click", () => { void load(); });
    const closeBtn = el("button", "button", "닫기");
    closeBtn.type = "button";
    closeBtn.addEventListener("click", () => dialog.close());
    headRight.append(chips, refreshBtn, closeBtn);
    head.append(headLeft, headRight);
    shell.append(head);

    const body = el("div", "tf-body");
    if (!data) {
      body.append(el("p", "tf-empty", "팀 흐름을 불러오는 중…"));
      shell.append(body);
      dialog.append(shell);
      return;
    }

    if (data.attention?.length) {
      const attSection = el("section", "tf-attention");
      attSection.append(el("h3", "", `사람 확인이 필요합니다 · ${data.attention.length}건`));
      const attList = el("div", "tf-att-list");
      for (const item of data.attention) {
        const btn = el("button", `tf-att ${item.display_status}`);
        btn.type = "button";
        btn.append(
          el("strong", "", `${STATUS_LABELS[item.display_status] || item.display_status} · ${item.title}`),
          el("span", "", `${item.member_name}(${item.member_model || item.member_role}) — ${item.attention_note}`),
        );
        btn.addEventListener("click", () => select(item.id, true));
        attList.append(btn);
      }
      attSection.append(attList);
      body.append(attSection);
    }

    const grid = el("div", "tf-grid");
    const treePanel = el("section", "tf-panel");
    const treeHead = el("div", "tf-panel-head");
    treeHead.append(el("span", "", "작업 흐름 트리"));
    const filterGroup = el("div", "tf-filters");
    for (const [key, label] of [["all", "전체"], ["active", "진행중"], ["attn", "사람 확인 필요"]]) {
      const btn = el("button", filter === key ? "on" : "", label);
      btn.type = "button";
      btn.addEventListener("click", () => { filter = key; renderContent(); });
      filterGroup.append(btn);
    }
    treeHead.append(filterGroup);
    treePanel.append(treeHead);

    const treeWrap = el("div", "tf-treewrap");
    const tree = el("div", "tf-tree");
    const visibleRoots = (data.roots || []).filter(visible);
    if (!data.roots?.length) {
      const emptyBox = el("div", "tf-empty");
      emptyBox.append(
        el("p", "", "아직 이 서비스에 등록된 팀 인계 트리가 없습니다."),
        el("p", "", "MCP 도구(memory_register_member / memory_handoff_task) 또는 허더 CLI(skilly call)로 팀원과 인계를 등록하면 트리가 자동으로 그려집니다."),
        el("pre", "", `skilly call memory_register_member --project <경로> --db <DB> <<'EOF'\n{"project_id":"${project?.id || "<UUID>"}","member_key":"lead-1","name":"리더","role":"lead","model":"Claude"}\nEOF`),
      );
      treeWrap.append(emptyBox);
    } else if (!visibleRoots.length) {
      treeWrap.append(el("p", "tf-empty", "선택한 필터 조건에 맞는 작업이 없습니다."));
    } else {
      const ul = el("ul");
      for (const root of visibleRoots) ul.append(renderBranch(root));
      tree.append(ul);
      treeWrap.append(tree);
    }
    treePanel.append(treeWrap);

    const legend = el("div", "tf-legend");
    for (const [cls, label] of [["completed", "완료"], ["active", "진행중"], ["pending", "인계 대기"], ["blocked", "막힘"], ["needs_review", "검토 필요"], ["stale", "정지 의심"]]) {
      const sItem = el("span");
      sItem.append(el("i", `tf-dot ${cls}`), document.createTextNode(label));
      legend.append(sItem);
    }
    treePanel.append(legend);
    grid.append(treePanel);

    const side = el("aside", "tf-side");
    const detailPanel = el("section", "tf-panel");
    detailPanel.append(el("div", "tf-panel-head", "선택한 작업"));
    const detailBody = el("div", "tf-detail");
    renderDetail(detailBody);
    detailPanel.append(detailBody);

    const rosterPanel = el("section", "tf-panel");
    rosterPanel.append(el("div", "tf-panel-head", "팀원"));
    const rosterBody = el("div", "tf-roster");
    renderRoster(rosterBody);
    rosterPanel.append(rosterBody);

    side.append(detailPanel, rosterPanel);
    grid.append(side);
    body.append(grid);
    shell.append(body);
    dialog.append(shell);
  }

  async function load() {
    if (!project?.id) return;
    const token = ++epoch;
    const response = await request(`/api/team-flow?project=${encodeURIComponent(project.id)}`);
    if (token !== epoch) return;
    data = response;
    indexTree(data.roots || []);
    if (!selectedId || !byId.has(selectedId)) {
      selectedId = data.attention?.[0]?.id || data.roots?.[0]?.id || null;
    }
    renderContent();
  }

  return {
    async open(selectedProject) {
      if (!selectedProject?.id) throw new Error("먼저 팀 흐름을 볼 서비스를 선택해 주세요.");
      project = selectedProject;
      data = null;
      filter = "all";
      selectedId = null;
      const d = ensureDialog();
      renderContent();
      if (!d.open) d.showModal();
      await load();
    },
  };
}
