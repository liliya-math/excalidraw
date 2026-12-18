type Recoverable = {
  id: string;
  type: string;
  version: number;
  versionNonce: number;
  isDeleted: boolean;
  locked: boolean;
  customData?: unknown;
  link?: string | null;
  containerId?: string | null;
  boundElements?: readonly unknown[] | null;
  startBinding?: unknown;
  endBinding?: unknown;
};
export type RecoveryEntry<T> = { base: string | null; element: T };
export function copyRecoveryElement<T extends Recoverable & {
  frameId: string | null;
  groupIds: readonly string[];
}>(element: T): T {
  // A reserved, deterministic id is disjoint from ordinary generated ids and
  // lets a retry recognize this specific copy even after another reload.
  return { ...element, id: recoveredId(element), frameId: null, groupIds: [] };
}
type Revision = { id: string; version: number; versionNonce: number; isDeleted: boolean };
const sig = (element: Revision) =>
  [element.version, element.versionNonce, Number(element.isDeleted)].join(":");
const prefix = (room: string) => "lilimath:room-recovery:v1:" + room + ":";
const MAX_CHARS = 1_000_000;
const MAX_ENTRIES = 5000;
const recoverable = (e: Recoverable) =>
  !["image", "iframe", "embeddable"].includes(e.type) && !e.locked &&
  !e.link && (!e.customData || (
    typeof e.customData === "object" && Object.keys(e.customData).length === 0
  ));
const standalone = (e: Recoverable) =>
  !e.containerId && !e.boundElements?.length && !e.startBinding && !e.endBinding;
const recoveredId = (e: Recoverable) =>
  "lili-recovered-" + e.id + "-" + e.version + "-" + e.versionNonce;
const valid = (value: unknown): value is Recoverable => {
  if (!value || typeof value !== "object") return false;
  const e = value as Recoverable;
  return typeof e.id === "string" && !!e.id &&
    typeof e.type === "string" && Number.isSafeInteger(e.version) &&
    Number.isSafeInteger(e.versionNonce) && typeof e.isDeleted === "boolean" &&
    typeof e.locked === "boolean";
};

export function planRecovery<T extends Recoverable>(
  entries: readonly RecoveryEntry<T>[],
  current: readonly T[],
) {
  const versions = new Map(current.map((e) => [e.id, e]));
  const byId = new Map<string, RecoveryEntry<T>[]>();
  for (const entry of entries) {
    const key = entry.element.id;
    byId.set(key, [...(byId.get(key) || []), entry]);
  }
  const recovered: T[] = [];
  let conflicts = 0;
  let present = 0;
  for (const [id, list] of byId) {
    const currentElement = versions.get(id);
    const currentSig = currentElement ? sig(currentElement) : null;
    const pending = list.filter((entry) => (
      sig(entry.element) !== currentSig && !versions.has(recoveredId(entry.element))
    ));
    if (!pending.length) { present++; continue; }
    // Append-only: previous edits/deletions to an existing element are retained
    // in the draft; even an unchanged remote base is not an implicit write grant.
    const options = new Map(pending.map((entry) => [sig(entry.element), entry]));
    if (
      currentElement || options.size !== 1 || pending.length !== list.length ||
      !pending.every((entry) => entry.base === null) ||
      !recoverable(pending[0].element) || !standalone(pending[0].element) ||
      pending[0].element.isDeleted
    ) {
      conflicts++;
      continue;
    }
    recovered.push(pending[0].element);
  }
  return { recovered, conflicts, present };
}

export class RecoveryJournal<T extends Recoverable> {
  private observed = new Map<string, string>();
  private pending = new Map<string, RecoveryEntry<T>>();
  private dirty = false;
  private decoded = new Map<string, { json: string; entries: RecoveryEntry<T>[] }>();
  private storageKey: string;
  failed = false;

  constructor(
    private room: string,
    private store: Storage,
    writer: string,
  ) {
    this.storageKey = prefix(room) + writer;
  }

  observeRemote(elements: readonly T[]) {
    for (const e of elements) {
      this.observed.set(e.id, sig(e));
    }
  }

  record(elements: readonly T[], transient: ReadonlySet<string>) {
    for (const e of elements) {
      if (transient.has(e.id)) continue;
      const next = sig(e);
      const old = this.observed.get(e.id) ?? null;
      if (old === next) continue;
      this.observed.set(e.id, next);
      if (!recoverable(e) || (!old && (e.isDeleted || e.id.startsWith("lili-recovered-")))) {
        // The original journal entry remains durable and can recreate this copy.
        continue;
      }
      const previous = this.pending.get(e.id);
      // Clone immediately; Excalidraw may mutate the next stroke in place.
      const copy = JSON.parse(JSON.stringify(e)) as T;
      this.pending.set(e.id, { base: previous ? previous.base : old, element: copy });
      this.dirty = true;
    }
  }

  flush() {
    if (!this.dirty) return;
    try {
      if (!this.pending.size) {
        this.store.removeItem(this.storageKey);
      } else {
        const payload = JSON.stringify([...this.pending.values()]);
        if (payload.length > MAX_CHARS || this.pending.size > MAX_ENTRIES) {
          throw new Error("Recovery journal capacity exceeded");
        }
        this.store.setItem(this.storageKey, payload);
      }
      this.failed = false;
      this.dirty = false;
    } catch {
      // Keep the previous durable copy and the new in-memory changes.
      this.failed = true;
    }
  }

  private read(): [string, RecoveryEntry<T>[]][] {
    const result: [string, RecoveryEntry<T>[]][] = [];
    const active = new Set<string>();
    for (let i = 0; i < this.store.length; i++) {
      const key = this.store.key(i);
      if (!key?.startsWith(prefix(this.room)) || key === this.storageKey) continue;
      active.add(key);
      try {
        const json = this.store.getItem(key);
        if (!json || json.length > MAX_CHARS) continue;
        const cached = this.decoded.get(key);
        if (cached?.json === json) {
          result.push([key, cached.entries]);
          continue;
        }
        const values = JSON.parse(json) as RecoveryEntry<T>[];
        if (!Array.isArray(values) || values.length > MAX_ENTRIES) continue;
        const entries = values.filter((x) =>
          x && (typeof x.base === "string" || x.base === null) &&
          valid(x.element) && recoverable(x.element),
        );
        this.decoded.set(key, { json, entries });
        result.push([key, entries]);
      } catch {
        // A malformed browser entry must not make the room unusable.
      }
    }
    for (const key of this.decoded.keys()) {
      if (!active.has(key)) this.decoded.delete(key);
    }
    return result;
  }

  previous() {
    return this.read().flatMap(([, v]) => v);
  }

  acknowledge(elements: readonly Revision[]) {
    const latest = new Map(elements.map((e) => [e.id, sig(e)]));
    for (const [id, entry] of this.pending) {
      if (latest.get(id) === sig(entry.element)) {
        this.pending.delete(id);
        this.dirty = true;
      }
    }
    this.flush();
    // Other tabs own their keys. Do not rewrite their live drafts; old entries
    // are harmless and deduplicated against the remote version on manual restore.
  }
}
