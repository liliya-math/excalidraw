const assert = require("node:assert/strict");
const test = require("node:test");
const { RecoveryJournal, planRecovery, copyRecoveryElement } = require("./recovery-journal.ts");
const memory = () => {
  const values = new Map();
  return {
    get length() { return values.size; },
    key: (i) => [...values.keys()][i] ?? null,
    getItem: (k) => values.get(k) || null,
    setItem: (k, v) => values.set(k, v),
    removeItem: (k) => values.delete(k),
  };
};
const element = (id, version, overrides = {}) => ({
  id, version, versionNonce: 500 + version, type: "freedraw",
  isDeleted: false, locked: false, points: [[0, 0], [1, 0]], ...overrides,
});
const empty = new Set();

test("keeps a completed edit for a reopened tab; skips unfinished, image and locked edits", () => {
  const storage = memory();
  const first = new RecoveryJournal("room-a", storage, "writer-a");
  first.record([element("pen", 1), element("text", 1), element("image", 1, {type:"image"}), element("fixed", 1, {locked:true})], new Set(["pen"]));
  first.flush();
  assert.deepEqual(new RecoveryJournal("room-a", storage, "writer-b").previous().map((x) => x.element.id), ["text"]);
  first.record([element("pen", 2)], empty);
  first.flush();
  const later = new RecoveryJournal("room-a", storage, "writer-b");
  assert.deepEqual(later.previous().map((x) => x.element.id), ["text", "pen"]);
  assert.deepEqual(new RecoveryJournal("room-b", storage, "writer-b").previous(), []);
  assert.deepEqual(planRecovery(later.previous(), []).recovered.map((x) => x.id), ["text", "pen"]);
});

test("clears only exact acknowledgements, including in the case of an older response after a newer edit", () => {
  const storage = memory();
  const first = new RecoveryJournal("room", storage, "writer-a");
  first.record([element("pen", 1)], empty);
  first.record([element("pen", 2)], empty);
  first.flush();
  first.acknowledge([element("pen", 1)]);
  assert.equal(new RecoveryJournal("room", storage, "new").previous()[0].element.version, 2);
  first.acknowledge([element("pen", 2, {versionNonce: 999})]);
  assert.equal(storage.length, 1);
  first.acknowledge([element("pen", 2)]);
  assert.equal(storage.length, 0);
});

test("edits to existing elements stay in the draft even with an unchanged base", () => {
  const storage = memory();
  const first = new RecoveryJournal("room", storage, "writer-a");
  const base = element("pen", 2);
  first.observeRemote([base]);
  first.record([element("pen", 3)], empty);
  first.flush();
  const previous = new RecoveryJournal("room", storage, "new").previous();
  assert.equal(planRecovery(previous, [base]).conflicts, 1);
  assert.equal(planRecovery(previous, []).conflicts, 1);
  assert.equal(planRecovery(previous, [element("pen", 4)]).conflicts, 1);
  assert.equal(planRecovery(previous, [element("pen", 3, {isDeleted:true})]).conflicts, 1);
  assert.equal(planRecovery(previous, [element("pen", 3)]).present, 1);
  assert.equal(planRecovery(previous, [element("pen", 2, {versionNonce:7})]).conflicts, 1);
});

test("two tabs keep separate copies; disagreeing journal versions do not overwrite each other", () => {
  const storage = memory();
  for (const [tab, nonce] of [["a", 900], ["b", 901]]) {
    const draft = new RecoveryJournal("room", storage, tab);
    draft.record([element("pen", 2, {versionNonce:nonce})], empty);
    draft.flush();
  }
  const copies = new RecoveryJournal("room", storage, "new").previous();
  assert.equal(copies.length, 2);
  assert.deepEqual(planRecovery(copies, []), {recovered:[],conflicts:1,present:0});
});

test("quota failure preserves earlier durable state and can retry", () => {
  const storage = memory();
  const write = storage.setItem;
  const first = new RecoveryJournal("room", storage, "writer-a");
  first.record([element("pen", 1)], empty);
  first.flush();
  first.record([element("pen", 2)], empty);
  storage.setItem = () => { throw Error("quota"); };
  first.flush();
  assert.equal(first.failed, true);
  assert.equal(new RecoveryJournal("room", storage, "new").previous()[0].element.version, 1);
  storage.setItem = write;
  first.flush();
  assert.equal(first.failed, false);
  assert.equal(new RecoveryJournal("room", storage, "new").previous()[0].element.version, 2);
});

test("linked elements and private or protected customization are not journaled", () => {
  const storage = memory();
  const first = new RecoveryJournal("room", storage, "writer-a");
  first.record([
    element("pin", 1, {customData:{liliPin:{}}}),
    element("private", 1, {customData:{workspaceToken:"not saved"}}),
    element("link", 1, {link:"https://example.test/"}),
    element("embed", 1, {type:"embeddable"}),
    element("pen", 1, {customData:{}}),
  ], empty);
  first.flush();
  assert.deepEqual(new RecoveryJournal("room", storage, "new").previous().map((x) => x.element.id), ["pen"]);
});


test("restores isolated copies with deterministic ids and does not restore twice", () => {
  const x = element("pen", 1, {frameId:"old-frame",groupIds:["old-group"]});
  const entries = [{base:null,element:x}];
  const [picked] = planRecovery(entries, []).recovered;
  const copy = copyRecoveryElement(picked);
  assert.notEqual(copy.id, x.id);
  assert.equal(copy.id, copyRecoveryElement(picked).id);
  assert.equal(copy.frameId, null);
  assert.deepEqual(copy.groupIds, []);
  assert.equal(planRecovery(entries, [copy]).present, 1);
  assert.equal(planRecovery([{base:null,element:element("text",1,{containerId:"existing-shape"})}],[]).conflicts, 1);
});

test("an unsent recovery copy does not create a nested recovery copy after crash", () => {
  const storage = memory();
  const first = new RecoveryJournal("room", storage, "writer-a");
  const x = element("pen", 1, {frameId:null,groupIds:[]});
  first.record([x], empty);
  first.flush();
  const next = new RecoveryJournal("room", storage, "writer-b");
  next.record([copyRecoveryElement(x)], empty);
  next.flush();
  assert.equal(new RecoveryJournal("room", storage, "writer-c").previous().length, 1);
});
