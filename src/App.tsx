import { useEffect, useMemo, useRef, useState } from "react";
import { Controller, type Catalog, type ViewSnapshot } from "./core/controller";
import { telemetry } from "./core/telemetry";
import { InstrumentPanel } from "./ui/InstrumentPanel";
import { Guide } from "./ui/Guide";
import { PART_NAMES } from "./core/mesh";

export interface TestApi {
  controller: Controller;
  telemetry: typeof telemetry;
  snapshot(): ViewSnapshot;
  catalog(): Catalog | undefined;
  turn(): void;
  open(): void;
  close(): void;
  step(n: number): void;
  pick(model: "A" | "B"): void;
  lose(): void;
  restore(): void;
}

declare global {
  interface Window {
    __pumpTest?: TestApi;
    /** Fixture-compatible hook: window.testContext("lose" | "restore"). */
    testContext?: (action: "lose" | "restore") => void;
  }
}

const EMPTY: ViewSnapshot = {
  model: "A",
  step: 0,
  angle: 0,
  displayed: { model: "A", step: 0, bladeCount: 0, partNames: ["整机"] },
  guardOpen: 0,
  focus: 0,
  interaction: "准备",
  turnProgress: 0,
  request: undefined,
  drawing: "ok",
  residentBytes: 0,
};

const stageLabel = (step: number) => ["整机外观", "打开护罩", "叶轮特写"][step] ?? "整机外观";

export function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const controllerRef = useRef<Controller | null>(null);
  const [view, setView] = useState<ViewSnapshot>(EMPTY);
  const [catalog, setCatalog] = useState<Catalog>();
  const [firstFrameMs, setFirstFrameMs] = useState<number>();
  const [error, setError] = useState<string>();
  const [bootPhase, setBootPhase] = useState<"loading" | "shell" | "living" | "error">("loading");
  const [panelOpen, setPanelOpen] = useState(true);
  const [, setTelemetryTick] = useState(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const controller = new Controller(canvas, {
      onSnapshot: setView,
      onFirstFrame: (ms) => {
        setFirstFrameMs(ms);
        setBootPhase("living");
      },
      onError: (msg) => {
        setError(msg);
        setBootPhase("error");
      },
    });
    controllerRef.current = controller;
    void controller.boot().then(() => {
      setCatalog(controller.catalog ?? undefined);
      if (controller.catalog) setBootPhase((p) => (p === "error" ? p : p === "living" ? p : "shell"));
    });
    const unsub = telemetry.subscribe(() => setTelemetryTick((v) => v + 1));
    window.__pumpTest = {
      controller,
      telemetry,
      snapshot: () => controller.snapshot(),
      catalog: () => controller.catalog,
      turn: () => controller.nudge(Math.PI * 0.2),
      open: () => controller.openGuard(),
      close: () => controller.closeGuard(),
      step: (n) => controller.setStep(n as 0 | 1 | 2),
      pick: (model) => controller.selectPump(model),
      lose: () => controller.renderer?.loseContext(),
      restore: () => controller.renderer?.restoreContext(),
    };
    window.testContext = (action) => {
      if (action === "lose") controller.renderer?.loseContext();
      else controller.renderer?.restoreContext();
    };
    return () => {
      unsub();
      controller.dispose();
      delete window.__pumpTest;
      delete window.testContext;
    };
  }, []);

  const exhibit = useMemo(() => {
    if (!catalog) return undefined;
    return catalog.exhibits.find((e) => e.id === view.model) ?? catalog.exhibits[0];
  }, [catalog, view.model]);

  const busy = view.request !== undefined;
  const pendingText = view.request
    ? view.request.kind === "pump"
      ? `切换 ${view.request.targetModel} 型水泵…`
      : "等待叶轮资料…"
    : undefined;

  return (
    <main className="kiosk">
      <section className="machine" aria-label="当前展品">
        <div className="viewport">
          <canvas ref={canvasRef} className="model-canvas" data-testid="model-canvas" />
          <div className="boot" aria-hidden={bootPhase !== "loading"}>
            {bootPhase === "loading" && (
              <>
                <span className="spinner" />
                <b>正在装配模型</b>
                <small>仅载入当前的水泵</small>
              </>
            )}
          </div>
          {view.drawing === "lost" && (
            <div className="context-lost" data-testid="context-lost" role="status">
              <b>画面暂不可用 · 讲解可继续</b>
              <span>已保存当前步骤、朝向与零件位置，说明仍可阅读。</span>
              <span>画面恢复后自动继续；未确认的切换可在恢复后重试。</span>
            </div>
          )}
          <div className={`readout ${busy ? "is-busy" : ""}`} data-testid="readout">
            <div className="readout-main">
              <span className="tag" data-testid="model-tag">{view.displayed.model} 型水泵</span>
              <strong data-testid="step-title">
                {exhibit && view.displayed.model === view.model
                  ? exhibit.steps[view.displayed.step]?.title
                  : stageLabel(view.displayed.step)}
              </strong>
              <span className="muted" data-testid="parts-line">{view.displayed.partNames.join(" · ")}</span>
              {view.selectedPart && (
                <span className="selected-chip" data-testid="selected-part">
                  已选零件 · {PART_NAMES[view.selectedPart] ?? "未知"}
                </span>
              )}
            </div>
            {busy && <div className="busy-chip" data-testid="pending">{pendingText}</div>}
          </div>
          <div className="turn-chip" data-testid="turn-chip">
            <span className="mono">朝向 {Math.round((view.angle * 180) / Math.PI) % 360}°</span>
            <span className="turn-meter"><i style={{ width: `${Math.round(view.turnProgress * 100)}%` }} /></span>
            <span className="muted">{view.turnProgress >= 1 ? "已转满一圈" : "转一圈看全外观"}</span>
          </div>
        </div>

        <Guide
          exhibit={exhibit}
          view={view}
          busy={busy}
          drawing={view.drawing}
          onStep={(step) => controllerRef.current?.setStep(step)}
          onSelectPump={(id) => controllerRef.current?.selectPump(id)}
          onNudge={(delta) => controllerRef.current?.nudge(delta)}
        />
      </section>

      {exhibit && (
        <aside className="side">
          <header className="side-head">
            <p className="eyebrow">{catalog?.venue}</p>
            <h1>{catalog?.title}</h1>
            <p className="subtitle">{catalog?.subtitle}</p>
          </header>
          <p className="intro">{exhibit.intro}</p>
          <dl className="facts" data-testid="facts">
            <dt>机型</dt><dd>{exhibit.kind}</dd>
            <dt>护罩握把</dt><dd>{exhibit.description.handle}</dd>
            <dt>护罩螺栓</dt><dd>{exhibit.description.bolts}</dd>
            <dt>铭牌</dt><dd>{exhibit.description.plate}</dd>
            <dt>叶轮</dt><dd>{exhibit.blade.name} · {exhibit.blade.count} 片</dd>
          </dl>
          <div className="panel-toggle">
            <button type="button" onClick={() => setPanelOpen((o) => !o)} aria-expanded={panelOpen}>
              {panelOpen ? "收起验收面板" : "展开验收面板"}
            </button>
          </div>
        </aside>
      )}

      {panelOpen && (
        <InstrumentPanel
          view={view}
          exhibit={exhibit}
          catalog={catalog}
          firstFrameMs={firstFrameMs}
        />
      )}

      {error && (
        <div className="fatal" role="alert">
          <h2>展品无法启动</h2>
          <p>{error}</p>
        </div>
      )}
    </main>
  );
}
