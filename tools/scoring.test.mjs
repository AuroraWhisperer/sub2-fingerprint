import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { analyzeSharedOutputs, bank, decodeDetector, detectorHash } from "../web/fingerprint-core.js";
import { accountReports, loadBank, predictionTone, scoreAccount } from "../web/results.js";

const asset = (name) => readFile(new URL(`../web/${name}`, import.meta.url));
const bankBytes = await asset("shared_detector.bin");
const detector = decodeDetector(bankBytes);
const questions = new Map([
  ["q1", { expected_count: 218 }],
  ["q2", { expected_count: 223 }],
  ["q3", { expected_count: 233 }],
]);

// Synthetic number sequences keep the suite offline and independent of any account.
function sample(account, id, stride) {
  const length = questions.get(id).expected_count;
  const text = Array.from(
    { length },
    (_, i) => ((i * stride + length) % 355) + 1,
  ).join(",");
  return { account_id: account, question_id: id, status: "done", text };
}
function upstream(rows) {
  return analyzeSharedOutputs(
    rows.map((row) => ({
      text: row.text,
      expected_count: questions.get(row.question_id).expected_count,
    })),
    bank,
    detector,
    { allowPartial: true },
  );
}

const a = [sample(10, "q1", 47), sample(10, "q2", 83), sample(10, "q3", 131)];
const b = [sample(20, "q1", 71), sample(20, "q2", 5)];

test("bundled Dubias detector, ranker and challenges match the pinned revision", async () => {
  assert.ok(bank.models.some(({ id }) => id === "gpt-6.3-astra"));
  assert.equal(createHash("sha256").update(bankBytes).digest("hex"), detectorHash);
  const hashes = [
    [
      bankBytes,
      "37c2117e6c96658a23affeb43fffe65504aef3ee50e29fc33c998e99c2e1fda7",
    ],
    [
      await asset("fingerprint-core.js"),
      "2c846368ac694cefeca1bcb99423bf6cc91ee5bcb5d83389f2d6ede8bf4692df",
    ],
    [
      await asset("challenge-browser.js"),
      "9abc720ff3f93294e54a466c25472cbc9ca1d3b7e0b23d806e92b81339377e80",
    ],
  ];
  for (const [bytes, digest] of hashes)
    assert.equal(createHash("sha256").update(bytes).digest("hex"), digest);
});

test("the bank loader requests the bundled file by content hash under the app path", async (t) => {
  const originalDocument = globalThis.document;
  const baseURI = "https://example.test/modeltrace/";
  globalThis.document = { baseURI };
  t.after(() => { globalThis.document = originalDocument; });
  const fetchBank = t.mock.method(globalThis, "fetch", async () => new Response(bankBytes));
  const loaded = await loadBank();
  assert.equal(loaded.base_sha256, detector.base_sha256);
  assert.equal(await loadBank(), loaded);
  const hash = createHash("sha256").update(bankBytes).digest("hex");
  assert.equal(fetchBank.mock.callCount(), 1);
  assert.equal(fetchBank.mock.calls[0].arguments[0].href, `${baseURI}shared_detector.bin?v=${hash}`);
});

test("one, two and three answers match all of the original scorer outputs", () => {
  for (let count = 1; count <= 3; count++) {
    const rows = a.slice(0, count);
    const result = scoreAccount(rows, questions, detector).score;
    assert.deepEqual(result, upstream(rows));
    assert.equal(result.used_outputs, count);
    if (count < 3) {
      assert.equal(result.decision, "partial");
      assert.ok(result.results.every((item) => item.probability === null));
      assert.equal(predictionTone(result), "");
      continue;
    }
    assert.equal(result.probability_status, "reference_calibrated");
    assert.ok(
      Math.abs(result.results.reduce((sum, r) => sum + r.probability, 0) - 1) <
        1e-12,
    );
  }
});

test("failed, unfinished, unknown and refused answers cannot increase the calibrated sample size", () => {
  const refused = { ...a[2], text: "无法提供数字。" };
  const failed = { ...a[1], status: "failed" };
  const running = { ...a[1], status: "running" };
  const unknown = { ...a[1], question_id: "unrecognized" };
  const result = scoreAccount(
    [a[0], failed, running, unknown, refused],
    questions,
    detector,
  );
  assert.deepEqual(result.score, upstream([a[0], refused]));
  assert.deepEqual(
    result.accepted,
    new Map([
      ["q1", true],
      ["q3", false],
    ]),
  );
  assert.equal(result.score.used_outputs, 1);
  assert.equal(scoreAccount([failed, running, unknown], questions, detector), null);
  const rejected = scoreAccount([refused], questions, detector);
  assert.equal(rejected.score.decision, "unscorable");
  assert.equal(rejected.accepted.get("q3"), false);
  assert.equal(predictionTone(rejected.score), "");
});

test("a non-model sequence stays neutral even if enough numbers were returned", () => {
  const rows = ["q1", "q2", "q3"].map((id) => sample(10, id, 7));
  const { score } = scoreAccount(rows, questions, detector);
  assert.equal(score.decision, "not_model");
  assert.equal(score.results.length, 0);
  assert.equal(predictionTone(score), "");
});

test("interleaved accounts reuse question IDs without pooling each other’s answers", () => {
  const failedB = { ...b[1], status: "failed" };
  const cancelledC = { ...a[0], account_id: 30, status: "cancelled" };
  const rows = [a[0], b[0], cancelledC, failedB, a[1]];
  const reports = new Map(
    accountReports(rows, questions, detector).map((report) => [report.id, report]),
  );
  assert.equal(reports.size, 3);
  assert.deepEqual(reports.get(10).rows, [a[0], a[1]]);
  assert.deepEqual(reports.get(20).rows, [b[0], failedB]);
  assert.deepEqual(reports.get(10).result.score, upstream([a[0], a[1]]));
  assert.deepEqual(reports.get(20).result.score, upstream([b[0]]));
  assert.equal(reports.get(30).result, null);
  assert.notDeepEqual(
    reports.get(10).result.score.results,
    reports.get(20).result.score.results,
  );
  assert.ok(
    accountReports(rows, questions, null).every(
      (report) => report.result === null,
    ),
  );
});

test("completed accounts score once while later accounts are queued or running", () => {
  const thirdB = sample(20, "q3", 17);
  const failedB = { ...b[1], status: "failed", code: "TIMEOUT", text: "" };
  const rows = [a[2], thirdB, a[0], b[0], a[1], failedB];
  const cache = new Map();
  let finished;
  for (const status of ["queued", "waiting_capacity", "running"]) {
    const pendingRows = rows.map((row) =>
      row === thirdB ? { ...row, status } : row,
    );
    const pending = accountReports(pendingRows, questions, detector, cache);
    const result = pending.find(({ id }) => id === 10).result;
    assert.ok(result.score);
    finished ??= result;
    assert.equal(result, finished);
    assert.equal(pending.find(({ id }) => id === 20).result, null);
    assert.deepEqual(pending.find(({ id }) => id === 10).rows, [
      a[2],
      a[0],
      a[1],
    ]);
  }

  const reports = new Map(
    accountReports(rows, questions, detector, cache).map((report) => [
      report.id,
      report,
    ]),
  );
  const first = reports.get(10);
  const second = reports.get(20);
  assert.equal(first.result, finished);
  assert.deepEqual(first.result.score, upstream([a[2], a[0], a[1]]));
  assert.deepEqual(second.result.score, upstream([thirdB, b[0]]));
  assert.deepEqual([...first.result.accepted.keys()], ["q3", "q1", "q2"]);
  assert.deepEqual([...second.result.accepted.keys()], ["q3", "q1"]);
  assert.equal(
    `${first.result.score.used_outputs}/${first.rows.length}`,
    "3/3",
  );
  assert.equal(
    `${second.result.score.used_outputs}/${second.rows.length}`,
    "2/3",
  );
  assert.equal(
    second.rows.find((row) => row.question_id === "q2").code,
    "TIMEOUT",
  );
});

test("only calibrated, three-answer predictions at or above 75% get a verdict color", () => {
  const score = {
    used_outputs: 3, probability_status: "reference_calibrated",
    prediction: "gpt-6.3-astra", probability: 0.75,
  };
  assert.equal(predictionTone(score), "match");
  for (const prediction of ["gpt-6.2-astra", "gpt-6-astra", "other"]) {
    assert.equal(predictionTone({ ...score, prediction }), "mismatch");
    assert.equal(predictionTone({ ...score, prediction, probability: 0.7499 }), "");
  }
  for (const probability of [0.7499, null, NaN]) {
    assert.equal(predictionTone({ ...score, probability }), "");
  }
  assert.equal(predictionTone({ ...score, used_outputs: 2 }), "");
  assert.equal(predictionTone({ ...score, probability_status: "unavailable" }), "");
});
