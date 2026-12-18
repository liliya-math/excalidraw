const assert = require("node:assert/strict");
const test = require("node:test");
const { copySceneAck, matchesSceneAck } = require("./scene-ack.ts");

const entry = (id, version, versionNonce = 7) => ({
  id,
  version,
  versionNonce,
  isDeleted: false,
  index: id,
});

test("matching total versions do not imply server acknowledgement", () => {
  const prior = [entry("A", 2), entry("B", 3)];
  const saved = copySceneAck(prior);
  assert.equal(matchesSceneAck(saved, prior), true);
  assert.equal(matchesSceneAck(saved, [entry("A", 3), entry("B", 2)]), false);
  assert.equal(matchesSceneAck(saved, [entry("A", 2), entry("C", 3)]), false);
  assert.equal(matchesSceneAck(saved, [entry("A", 2, 8), entry("B", 3)]), false);
  assert.equal(matchesSceneAck(saved, [...prior].reverse()), false);
  assert.equal(matchesSceneAck(undefined, []), false);
});

test("the acknowledgement never mutates with later local edits", () => {
  const data = [entry("A", 2)];
  const saved = copySceneAck(data);
  data[0].version++;
  assert.equal(matchesSceneAck(saved, data), false);
});
