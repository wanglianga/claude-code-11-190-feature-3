// Telemetry: exact response bodies, stage waits, and the displayed-scene
// identity. The React panel and the automated harness read this same store.

export interface RequestRecord {
  id: number;
  key: string;
  url: string;
  bytes: number;
  startedAt: number;
  finishedAt?: number;
  status: "loading" | "ok" | "error" | "aborted";
  purpose: "manifest" | "first-view" | "impeller" | "sibling" | "other";
  fromCache?: boolean;
}

export interface EventRecord {
  id: number;
  at: number;
  kind: "lap" | "open" | "close" | "revisit" | "switch" | "rapid" | "context";
  detail: string;
  bytes: number;
  waitMs: number;
}

/**
 * One drawing-capability loss → restore cycle.
 *
 * Memory accounting model (see README): the recovery reserve is measured
 * against the *confirmed* exhibit's complete resident data (home + impeller
 * fragments held on the CPU). `memAtLossBytes` is what the reserve holds the
 * moment drawing fails (GPU objects are destroyed with the context, so only
 * the CPU copy remains); `peakBytes` is the high-water mark while rebuilding
 * (CPU copy + freshly uploaded GPU buffers). Both must stay within
 * `limitBytes` = 2 × the exhibit's resident data.
 */
export interface RecoveryRecord {
  id: number;
  lostAt: number;
  restoredAt?: number;
  firstCorrectFrameAt?: number;
  /** restoredAt → first frame drawn again with the confirmed identity. */
  firstCorrectFrameMs?: number;
  /** Identity preserved across the loss, e.g. "A · 拆开护罩". */
  confirmed: string;
  /** Unconfirmed switch/step cancelled by the loss (visitor may retry). */
  cancelled?: string;
  /** CPU-resident bytes of the confirmed exhibit, retained through the loss. */
  retainedBytes: number;
  /** Recovery reserve in use at the moment of loss (GPU already gone). */
  memAtLossBytes: number;
  /** Peak reserve while rebuilding (CPU copy + re-uploaded GPU buffers). */
  peakBytes: number;
  /** 2 × the confirmed exhibit's resident data. */
  limitBytes: number;
  /** Bytes fetched from the network during recovery (must be 0). */
  networkBytes: number;
  /** Bytes re-acquired from the local retained copy (GPU re-upload). */
  localBytes: number;
  /** True when a repeated loss re-fetched already-available exhibit data. */
  refetched: boolean;
}

export interface StageRecord {
  id: number;
  name: string;
  startedAt: number;
  endedAt?: number;
  model: string;
  step: number;
  bladeCount: number;
  partNames: string[];
  waitedBytes: number;
  fromCache: boolean;
}

export interface Marks {
  bootAt: number;
  navStart?: number;
  firstFrameFromNav?: number;
  firstFrameAt?: number;
  panelAt?: number;
  firstRotateAt?: number;
  firstFullTurnAt?: number;
}

const listeners = new Set<() => void>();
let emitScheduled = false;

function emit() {
  if (emitScheduled) return;
  emitScheduled = true;
  queueMicrotask(() => {
    emitScheduled = false;
    for (const fn of listeners) fn();
  });
}

class Telemetry {
  bootAt = performance.now();
  requests: RequestRecord[] = [];
  stages: StageRecord[] = [];
  events: EventRecord[] = [];
  recoveries: RecoveryRecord[] = [];
  marks: Marks = { bootAt: performance.now() };
  private nextEvent = 1;
  private nextRequest = 1;
  private nextStage = 1;
  private nextRecovery = 1;

  subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  reset() {
    this.requests = [];
    this.stages = [];
    this.events = [];
    this.recoveries = [];
    this.marks = { bootAt: this.bootAt };
    emit();
  }

  startRequest(key: string, url: string, purpose: RequestRecord["purpose"]): RequestRecord {
    const record: RequestRecord = {
      id: this.nextRequest++, key, url, bytes: 0, startedAt: performance.now(),
      status: "loading", purpose,
    };
    this.requests.push(record);
    emit();
    return record;
  }

  finishRequest(record: RequestRecord, bytes: number) {
    if (record.status !== "loading") return record;
    record.bytes = bytes;
    record.finishedAt = performance.now();
    record.status = "ok";
    emit();
    return record;
  }

  failRequest(record: RequestRecord) {
    if (record.status !== "loading") return;
    record.finishedAt = performance.now();
    record.status = "error";
    emit();
  }

  /** In-flight body dropped because drawing capability was lost. */
  abortRequest(record: RequestRecord) {
    if (record.status !== "loading") return;
    record.finishedAt = performance.now();
    record.status = "aborted";
    emit();
  }

  receivedBytes(): number {
    return this.requests.reduce((sum, r) => (r.status === "ok" ? sum + r.bytes : sum), 0);
  }

  /** Bytes whose body finished before `until` (for first-lap accounting). */
  receivedBytesBefore(until: number | undefined): number {
    if (until === undefined) return this.receivedBytes();
    return this.requests.reduce(
      (sum, r) => (r.status === "ok" && (r.finishedAt ?? Infinity) <= until ? sum + r.bytes : sum), 0);
  }

  bytesForSuffix(suffix: string): number {
    return this.requests.reduce(
      (sum, r) => (r.status === "ok" && r.key.endsWith(suffix) ? sum + r.bytes : sum), 0);
  }

  loading(): RequestRecord[] {
    return this.requests.filter((r) => r.status === "loading");
  }

  /** Record the identity of a frame the visitor can actually see. */
  logEvent(kind: EventRecord["kind"], detail: string, bytes = 0, waitMs = 0) {
    this.events.push({ id: this.nextEvent++, at: performance.now(), kind, detail, bytes, waitMs });
    if (this.events.length > 200) this.events.shift();
    emit();
  }

  recordStage(name: string, identity: { model: string; step: number; bladeCount: number; partNames: string[] },
    waitedBytes: number, fromCache: boolean, since?: number): StageRecord {
    const stage: StageRecord = {
      id: this.nextStage++, name, startedAt: since ?? performance.now(),
      endedAt: performance.now(),
      model: identity.model, step: identity.step, bladeCount: identity.bladeCount,
      partNames: identity.partNames, waitedBytes, fromCache,
    };
    this.stages.push(stage);
    if (identity.partNames.length) emit();
    return stage;
  }

  // ---- drawing-capability recovery ----------------------------------------

  /** Drawing just failed: open a recovery record with the retained baseline. */
  beginRecovery(init: {
    confirmed: string;
    cancelled?: string;
    retainedBytes: number;
    memAtLossBytes: number;
    limitBytes: number;
  }): RecoveryRecord {
    const record: RecoveryRecord = {
      id: this.nextRecovery++,
      lostAt: performance.now(),
      confirmed: init.confirmed,
      cancelled: init.cancelled,
      retainedBytes: init.retainedBytes,
      memAtLossBytes: init.memAtLossBytes,
      peakBytes: init.memAtLossBytes,
      limitBytes: init.limitBytes,
      networkBytes: 0,
      localBytes: 0,
      refetched: false,
    };
    this.recoveries.push(record);
    this.logEvent("context", `画面暂失：保留 ${init.confirmed}`, 0, 0);
    emit();
    return record;
  }

  /** Capability restored and GPU buffers rebuilt from the retained copy. */
  markRecoveryRestored(localBytes: number, peakBytes: number) {
    const record = this.recoveries[this.recoveries.length - 1];
    if (!record || record.restoredAt !== undefined) return;
    record.restoredAt = performance.now();
    record.localBytes = localBytes;
    record.peakBytes = Math.max(record.peakBytes, peakBytes);
    emit();
  }

  /** First frame with the confirmed identity drawn again after a restore. */
  markRecoveryFirstFrame() {
    const record = this.recoveries[this.recoveries.length - 1];
    if (!record || record.restoredAt === undefined || record.firstCorrectFrameAt !== undefined) return;
    record.firstCorrectFrameAt = performance.now();
    record.firstCorrectFrameMs = record.firstCorrectFrameAt - record.restoredAt;
    this.logEvent("context", `画面恢复：${record.confirmed}`, 0, record.firstCorrectFrameMs);
    emit();
  }

  /** Peak recovery reserve across every loss in this session. */
  recoveryPeakBytes(): number {
    return this.recoveries.reduce((peak, r) => Math.max(peak, r.peakBytes), 0);
  }

  markFirstFrame() {
    if (this.marks.firstFrameAt === undefined) {
      // Navigation-relative: the kiosk's requirement is about the visitor's
      // wait from page open, not from React mount.
      const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      const t = performance.now();
      this.marks.firstFrameAt = t;
      this.marks.navStart = nav?.startTime ?? 0;
      this.marks.firstFrameFromNav = t;
      emit();
    }
  }

  markFirstRotate() {
    if (this.marks.firstRotateAt === undefined) {
      this.marks.firstRotateAt = performance.now();
      emit();
    }
  }

  markFirstFullTurn() {
    if (this.marks.firstFullTurnAt === undefined) {
      this.marks.firstFullTurnAt = performance.now();
      emit();
    }
  }

  snapshot() {
    return {
      bootAt: this.bootAt,
      receivedBytes: this.receivedBytes(),
      requests: this.requests.map((r) => ({ ...r })),
      stages: this.stages.map((s) => ({ ...s })),
      events: this.events.map((e) => ({ ...e })),
      recoveries: this.recoveries.map((r) => ({ ...r })),
      recoveryPeakBytes: this.recoveryPeakBytes(),
      marks: { ...this.marks },
      impellerBytes: this.bytesForSuffix(":detail"),
      firstLapBytes: this.receivedBytesBefore(this.marks.firstFullTurnAt),
      siblingHomeBytes: this.requests
        .filter((r) => r.purpose === "sibling" && r.status === "ok")
        .reduce((sum, r) => sum + r.bytes, 0),
    };
  }
}

export const telemetry = new Telemetry();
