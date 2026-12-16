import {
  analyzeSharedOutputs,
  bank as reference,
  decodeDetector,
  detectorHash,
  NORMAL_CONFIDENCE_THRESHOLD,
  supportsSharedDetector,
} from "./fingerprint-core.js";

const targetModel = "gpt-6.3-astra";
let bankPromise;
export function loadBank() {
  if (!bankPromise)
    bankPromise = readBank().catch((error) => {
      bankPromise = null;
      throw error;
    });
  return bankPromise;
}
async function readBank() {
  const response = await fetch(
    new URL(`shared_detector.bin?v=${detectorHash}`, document.baseURI),
    {
      credentials: "same-origin",
    },
  );
  if (!response.ok) throw new Error("无法读取指纹库。");
  const bytes = await response.arrayBuffer();
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hash = Array.from(sum, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  if (hash !== detectorHash) throw new Error("指纹库校验失败，请检查安装包。");
  const detector = decodeDetector(new Uint8Array(bytes));
  if (!supportsSharedDetector(reference, detector))
    throw new Error("指纹库与 Dubias 检测器不匹配，请检查安装包。");
  return detector;
}

// Only a completed response paired with its original question enters calibration.
export function scoreAccount(rows, questions, detector) {
  const completed = rows.filter(
    (row) => row.status === "done" && questions.has(row.question_id),
  );
  if (!completed.length) return null;
  const outputs = completed.map((row) => ({
    text: row.text,
    expected_count: questions.get(row.question_id).expected_count,
  }));
  const score = analyzeSharedOutputs(outputs, reference, detector, { allowPartial: true });
  return {
    score,
    accepted: new Map(
      score.diagnostics.map((d, i) => [completed[i].question_id, d.accepted]),
    ),
  };
}

export function accountReports(rows, questions, detector, cache = new Map()) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.account_id)) groups.set(row.account_id, []);
    groups.get(row.account_id).push(row);
  }
  return Array.from(groups, ([id, answers]) => {
    const signature = JSON.stringify([answers, Boolean(detector)]);
    const previous = cache.get(id);
    if (previous?.signature === signature) return previous;
    const pending = answers.some((row) => active(row.status));
    const result = detector && !pending ? scoreAccount(answers, questions, detector) : null;
    const report = { id, rows: answers, pending, result, signature };
    cache.set(id, report);
    return report;
  });
}

export function predictionTone(score) {
  if (
    score.used_outputs !== 3 ||
    score.probability_status !== "reference_calibrated" ||
    !Number.isFinite(score.probability) ||
    score.probability < NORMAL_CONFIDENCE_THRESHOLD
  ) return "";
  return score.prediction === targetModel ? "match" : "mismatch";
}

export function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}
const labels = {
  queued: "排队中",
  waiting_capacity: "等待空位",
  running: "请求中",
  done: "已完成",
  failed: "失败",
  cancelled: "已取消",
  interrupted: "已中断",
};
export const label = (state) => labels[state] || state || "未知";
export const active = (state) =>
  state === "running" || state === "queued" || state === "waiting_capacity";

function renderProgress(run, invalid) {
  const progress = document.getElementById("runProgress");
  const bar = document.getElementById("progressBar");
  const labelNode = document.getElementById("progressLabel");
  const detailNode = document.getElementById("progressDetail");
  if (!progress || !bar || !labelNode || !detailNode) return;

  const total = run.rows.length;
  const complete = run.rows.filter((row) => !active(row.status)).length;
  const inFlight = run.rows.filter((row) => row.status === "running").length;
  const percentage = total ? Math.round((complete / total) * 100) : 0;
  const isPending = active(run.state);
  const visualPct = isPending
    ? total
      ? Math.max(
          6,
          Math.min(96, Math.round(((complete + inFlight * 0.35) / total) * 100)),
        )
      : 8
    : percentage;

  const runningRow = run.rows.find((row) => row.status === "running");
  const waitingRow = run.rows.find((row) => row.status === "waiting_capacity");
  const failed = run.rows.filter((row) => row.status === "failed").length;
  const batchFailed = run.state === "done" && (run.failure || (total > 0 && failed === total));

  let progressLabel = label(run.state);
  if (isPending) {
    if (runningRow) {
      const acctName = runningRow.name || `#${runningRow.account_id}`;
      progressLabel = `正在请求 ${acctName}…`;
    } else if (waitingRow) {
      const acctName = waitingRow.name || `#${waitingRow.account_id}`;
      progressLabel = `${acctName} 等待并发空位…`;
    } else {
      progressLabel = "正在调度队列…";
    }
  } else if (batchFailed) {
    progressLabel = "检测失败";
  } else if (run.state === "done") {
    progressLabel = "检测完成";
  } else if (run.state === "cancelled") {
    progressLabel = "已取消";
  } else if (run.state === "interrupted") {
    progressLabel = "已中断";
  }

  const stateKey = batchFailed ? "failed" : run.state;
  labelNode.textContent = progressLabel;
  const count = isPending
    ? inFlight > 0
      ? `${complete}/${total} · ${inFlight} 进行中`
      : `${complete}/${total}`
    : `${complete} / ${total}`;
  detailNode.textContent = [
    count,
    failed > 0 ? `失败 ${failed}` : "",
    invalid > 0 ? `输出无效 ${invalid}` : "",
  ].filter(Boolean).join(" · ");
  progress.dataset.state = stateKey;
  bar.setAttribute("aria-valuenow", String(percentage));
  bar.setAttribute("aria-valuetext", `${complete} / ${total}`);
  bar.dataset.state = stateKey;
  bar.firstElementChild.style.width = `${visualPct}%`;
  progress.hidden = false;
}

function percentage(fraction) {
  const value = fraction * 100;
  if (value > 0 && value < 0.01) return "<0.01%";
  if (value > 99.99 && value < 100) return ">99.99%";
  return value.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) + "%";
}

function probabilityList(score) {
  const calibrated = Number.isFinite(score.probability);
  const group = el("details", null, "detail-box probs-box");
  const sum = el("summary", null, "detail-summary");
  sum.append(
    el("span", calibrated ? "候选模型置信度" : "候选模型排名"),
    el("span", `${score.results.length} 个候选`, "detail-meta"),
  );
  group.append(sum);

  const list = el("div", null, "probs");
  for (const [index, candidate] of score.results.entries()) {
    const row = el(
      "div",
      null,
      `prob-row${candidate.probability >= 0.01 ? " notable" : ""}`,
    );
    const name = el("span", candidate.display_name, "prob-name");
    name.title = candidate.display_name;
    if (!calibrated) {
      row.classList.add("rank-only");
      row.append(name, el("span", `#${index + 1}`, "prob-val"));
      list.append(row);
      continue;
    }
    const track = el("span", null, "prob-bar");
    const fill = el("span");
    fill.style.width = `${Math.max(candidate.probability * 100, 0.4)}%`;
    track.append(fill);
    row.append(
      name,
      track,
      el("span", percentage(candidate.probability), "prob-val"),
    );
    list.append(row);
  }
  group.append(list);
  return group;
}

function buildBadges(result, rows, pending, compatible) {
  const wrap = el("div", null, "account-badges");
  if (pending) {
    const done = rows.filter((r) => !active(r.status)).length;
    const isRunning = rows.some((r) => r.status === "running");
    const isWaiting =
      !isRunning && rows.some((r) => r.status === "waiting_capacity");
    if (isRunning) {
      wrap.append(
        el("span", `请求中 ${done}/${rows.length}`, "sample-pill active"),
      );
    } else if (isWaiting) {
      wrap.append(
        el("span", `等待空位 ${done}/${rows.length}`, "sample-pill warning"),
      );
    } else {
      wrap.append(el("span", `排队中 ${done}/${rows.length}`, "sample-pill"));
    }
    return wrap;
  }
  if (!compatible) {
    wrap.append(el("span", "已返回 · 未评分", "sample-pill"));
    return wrap;
  }
  const score = result?.score;
  if (!score?.results.length) {
    const text = score?.decision === "not_model" ? score.prediction_name : "无有效输出";
    wrap.append(el("span", text, "sample-pill"));
    return wrap;
  }
  wrap.append(
    el("span", `有效 ${score.used_outputs}/${rows.length}`, "sample-pill"),
  );
  const calibrated = Number.isFinite(score.probability);
  if (calibrated && score.prediction !== targetModel) {
    const astra = score.results.find((item) => item.model === targetModel);
    if (astra) wrap.append(el("span", `6.3 Astra ${percentage(astra.probability)}`, "sample-pill"));
  }
  const tone = predictionTone(score);
  const verdict = tone === "match" ? "匹配" : tone === "mismatch" ? "其他模型"
    : calibrated ? "待确认" : "仅排名";
  const primary = el("span", null, `pred-badge ${tone}`.trim());
  primary.append(el("span", verdict), el("span", score.prediction_name, "pred-name"));
  if (calibrated) primary.append(el("strong", percentage(score.probability)));
  wrap.append(primary);
  return wrap;
}

function setAnswerStatus(node, status, rejected) {
  const tone = rejected || status === "failed" ? "bad"
    : status === "done" ? "good"
    : status === "running" ? "active" : "";
  node.className = `state ${tone}`.trim();
  node.textContent = rejected ? "输出无效" : label(status);
}

function answer(row, question, rejected) {
  const node = el("div", null, "detail-box answer");
  const sum = el("div", null, "detail-summary");
  sum.append(el("span", `挑战 ${question?.number ?? "?"}`, "ans-title"));

  const meta = el("span", null, "detail-meta");
  if (row.model) {
    const model = el("span", row.model, "model-tag");
    model.title = `上游返回的型号 · ${row.model}`;
    meta.append(model);
  }
  const state = el("span");
  setAnswerStatus(state, row.status, rejected);
  meta.append(state);
  sum.append(meta);
  node.append(sum);

  const body = el("div", null, "answer-body");
  if (row.error) {
    const diagnostic = row.code ? `${row.error} (${row.code})` : row.error;
    body.append(el("p", diagnostic, "ans-error"));
  }
  if (row.text) {
    body.append(el("pre", row.text));
  } else if (!row.error) {
    const waitCopy =
      row.status === "running"
        ? "正在等待上游模型返回输出…"
        : row.status === "waiting_capacity"
          ? "账号并发已满，正在等待空位…"
          : row.status === "queued"
            ? "等待前序请求完成后发起…"
            : "暂无输出";
    body.append(el("p", waitCopy, "footnote"));
  }
  node.append(body);
  return node;
}

const renderedRuns = new WeakMap();

export function renderRun(container, run, bank, bankVersion) {
  const questions = new Map(run.questions.map((q) => [q.id, q]));
  const sameVersion = run.bank_version === bankVersion && bankVersion === detectorHash;
  const compatible = sameVersion && Boolean(bank);
  let view = renderedRuns.get(container);
  if (!view || view.id !== run.id || view.list.parentNode !== container) {
    view = {
      id: run.id,
      warning: el("p", "指纹库与当前批次版本不一致，仅显示原始输出。", "warning-banner"),
      recovery: el("p", null, "warning-banner"),
      list: el("div", null, "account-list"),
      accounts: new Map(),
      reports: new Map(),
    };
    container.replaceChildren(view.warning, view.recovery, view.list);
    renderedRuns.set(container, view);
  }
  view.warning.hidden = sameVersion;
  const recoveryFailed = run.failure?.code === "GROUP_RESTORE_FAILED";
  view.recovery.hidden = !recoveryFailed;
  if (recoveryFailed)
    view.recovery.textContent = `账号 #${run.failure.account_id}：${run.failure.message}`;

  let invalid = 0;
  for (const report of accountReports(
    run.rows,
    questions,
    compatible ? bank : null,
    view.reports,
  )) {
    const { id, rows, result, pending } = report;
    if (result) invalid += Array.from(result.accepted.values()).filter((value) => !value).length;
    let account = view.accounts.get(id);
    if (!account) {
      const section = el("article", null, "account-result");
      const head = el("div", null, "account-head");
      const title = el("div", null, "account-title");
      title.append(
        el("h3", rows[0].name || "账号"),
        el("span", `#${id}`, "acct-id"),
      );
      head.append(title);
      const answers = el("div", null, "answers-grid");
      section.append(head, answers);
      view.list.append(section);
      account = { head, answers, rows: new Map() };
      view.accounts.set(id, account);
    }

    if (account.report === report) continue;
    account.report = report;
    const badges = buildBadges(result, rows, pending, compatible);
    if (account.badges) account.badges.replaceWith(badges);
    else account.head.append(badges);
    account.badges = badges;
    account.probabilities?.remove();
    if (result?.score.results.length) {
      account.probabilities = probabilityList(result.score);
      account.answers.after(account.probabilities);
    }
    for (const row of rows) {
      const existing = account.rows.get(row.question_id);
      const rejected = result?.accepted.get(row.question_id) === false;
      const signature = JSON.stringify(row);
      if (existing?.signature === signature) {
        if (existing.rejected !== rejected) {
          setAnswerStatus(existing.node.querySelector(".detail-meta .state"), row.status, rejected);
          existing.rejected = rejected;
        }
        continue;
      }
      const q = questions.get(row.question_id);
      const node = answer(row, q, rejected);
      if (existing) existing.node.replaceWith(node);
      else account.answers.append(node);
      account.rows.set(row.question_id, { signature, node, rejected });
    }
  }
  renderProgress(run, invalid);
}
