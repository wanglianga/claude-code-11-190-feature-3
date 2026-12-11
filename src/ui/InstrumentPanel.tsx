import type { Catalog, Exhibit, ViewSnapshot } from "../core/controller";
import { telemetry } from "../core/telemetry";

interface Props {
  view: ViewSnapshot;
  exhibit: Exhibit | undefined;
  catalog: Catalog | undefined;
  firstFrameMs: number | undefined;
}

const KiB = 1024;

function requestLabel(key: string) {
  if (key === "exhibits") return "exhibits.json";
  const [model, kind] = key.split(":");
  if (kind === "home") return `${model}-home.bin`;
  if (kind === "detail") return `${model}-impeller.bin`;
  return key;
}

function fmt(ms: number | undefined) {
  if (ms === undefined) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function InstrumentPanel({ view, exhibit, catalog, firstFrameMs }: Props) {
  const snap = telemetry.snapshot();
  const sibling = snap.requests.filter((r) => r.purpose === "sibling");
  const exhibitBytes = snap.requests
    .filter((r) => r.purpose !== "sibling" && (r.key === "A:home" || r.key === "B:home" || r.key.endsWith(":detail")))
    .reduce((n, r) => (r.status === "ok" ? n + r.bytes : n), 0);
  const budget = catalog?.budget.firstLapBudgetBytes ?? 256 * KiB;
  const detailBytes = snap.impellerBytes;
  const homeBytes = snap.requests
    .filter((r) => r.purpose === "first-view" && r.status === "ok")
    .reduce((n, r) => n + r.bytes, 0);
  const idle = snap.requests.filter((r) => r.status === "loading");
  const displayedOk = view.displayed.model === view.model;

  return (
    <section className="panel" aria-label="验收面板" data-testid="instrument-panel">
      <header className="panel-head">
        <h2>验收面板</h2>
        <span className={`badge ${displayedOk ? "ok" : "warn"}`} data-testid="identity-badge">
          画面：{view.displayed.model} · {exhibit?.steps[view.displayed.step]?.title ?? "—"} · {view.displayed.bladeCount} 叶
        </span>
      </header>

      <dl className="metrics" data-testid="metrics">
        <div>
          <dt>首帧</dt>
          <dd data-testid="metric-first-frame">{firstFrameMs !== undefined ? fmt(firstFrameMs) : "—"}</dd>
          <small>展品首个可旋转画面</small>
        </div>
        <div>
          <dt>展品资源响应体</dt>
          <dd data-testid="metric-bytes" className={exhibitBytes > budget ? "over" : ""}>
            {(exhibitBytes / KiB).toFixed(1)} KiB<span className="cap"> / {Math.round(budget / KiB)} KiB</span>
          </dd>
          <small>{snap.marks.firstFullTurnAt ? "首圈转满时的展品资料（不含应用代码）" : "当前已收展品资料（不含应用代码）"}</small>
        </div>
        <div>
          <dt>另一台泵</dt>
          <dd data-testid="metric-sibling">{sibling.length === 0 ? "未下载" : sibling.reduce((n, r) => n + r.bytes, 0).toFixed(0) + " B 已请求"}</dd>
          <small>{view.model === "A" ? "B 型" : "A 型"} 保持未触发</small>
        </div>
        <div>
          <dt>第一圈</dt>
          <dd data-testid="metric-turn">{snap.marks.firstFullTurnAt ? "已满" : `${Math.round(view.turnProgress * 100)}%`}</dd>
          <small>{snap.marks.firstFullTurnAt ? fmt(snap.marks.firstFullTurnAt - snap.bootAt) + " 完成" : "合计需一次拖拽"}</small>
        </div>
      </dl>

      <div className="panel-cols">
        <div className="req-list">
          <h3>资源请求（已收 {fmtCount(snap.receivedBytes, homeBytes, detailBytes)}）</h3>
          <ul data-testid="request-list">
            {snap.requests.map((r) => (
              <li key={r.id} className={r.status}>
                <span className="mono name">{requestLabel(r.key)}</span>
                <span className="mono bytes">{r.status === "ok" ? `${(r.bytes / KiB).toFixed(2)} KiB` : r.status}</span>
                <span className="mono time">
                  {r.finishedAt ? `${(r.finishedAt - r.startedAt).toFixed(0)} ms` : "…"}
                </span>
                <span className={`purpose p-${r.purpose}`}>{r.purpose}</span>
              </li>
            ))}
          </ul>
          {!snap.requests.length && <p className="muted">尚未开始请求</p>}
        </div>
        <div className="stage-list">
          <h3>已显示的身份</h3>
          {snap.stages.length === 0 && <p className="muted">拖动、按顺序开罩、查看叶轮，步骤会出现在这里。</p>}
          <ul data-testid="stage-list">
            {snap.stages.map((s) => (
              <li key={s.id}>
                <span>{s.model} 型 · {s.step === 0 ? "整机" : s.step === 1 ? "拆开护罩" : "叶轮"}</span>
                <span className="mono">{s.bladeCount} 片</span>
                <span className="mono">{s.fromCache ? "缓存" : `+${(s.waitedBytes / KiB).toFixed(1)} KiB`}</span>
                <span className="mono time">{s.endedAt ? `${(s.endedAt - s.startedAt).toFixed(0)} ms` : "…"}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>

      <div className="event-log">
        <h3>操作与实测记录</h3>
        {snap.events.length === 0 && <p className="muted">转一圈、开罩、回看、换泵都会记录在这里。</p>}
        <ol data-testid="event-list">
          {snap.events.map((e) => (
            <li key={e.id}>
              <span className={`ev ev-${e.kind}`}>{e.kind}</span>
              <span>{e.detail}</span>
              {e.bytes > 0 && <span className="mono">{(e.bytes / KiB).toFixed(1)} KiB</span>}
              {e.waitMs > 0 && <span className="mono">{e.waitMs.toFixed(0)} ms</span>}
            </li>
          ))}
        </ol>
      </div>

      <div className="recovery-log">
        <h3>绘图能力暂失 / 恢复记录</h3>
        <p className="muted recovery-baseline" data-testid="recovery-baseline">
          平时留存资料 {fmtK(view.residentBytes)}（当前展品整机 + 叶轮，CPU 留存）· 恢复内存上限 {fmtK(view.residentBytes * 2)}
          {snap.recoveries.length > 0 && ` · 重复失效峰值 ${fmtK(snap.recoveryPeakBytes)}`}
        </p>
        {snap.recoveries.length === 0 && <p className="muted">尚未发生画面暂失。暂失与恢复会记录在这里：留存、重新取得、首幅等待与峰值。</p>}
        <ul data-testid="recovery-list">
          {snap.recoveries.map((r) => (
            <li key={r.id} data-testid="recovery-item" className={r.peakBytes > r.limitBytes ? "over" : ""}>
              <span className="rec-title">#{r.id} 保留 {r.confirmed}{r.cancelled ? ` · 已取消未确认：${r.cancelled}` : ""}</span>
              <span className="mono">首幅 {r.firstCorrectFrameMs !== undefined ? `${r.firstCorrectFrameMs.toFixed(0)} ms` : "…"}</span>
              <span className="mono">失效时 {fmtK(r.memAtLossBytes)}</span>
              <span className="mono">峰值 {fmtK(r.peakBytes)} / {fmtK(r.limitBytes)}</span>
              <span className="mono">网络 {r.networkBytes} B · 本地 {fmtK(r.localBytes)}</span>
              <span className="mono">{r.refetched ? "重复取得了已可用展品" : "未重复取得展品"}</span>
            </li>
          ))}
        </ul>
      </div>

      <footer className="panel-foot">
        <span className="mono">
          当前请求 {view.request ? `${view.request.kind} → ${view.request.targetModel} · ${view.request.targetStep}` : "空闲"}
        </span>
        <span className="mono">在途 {idle.length} 条 · 界面状态：{view.interaction}</span>
        <span className="mono">第一步提示：{exhibit?.steps[0].title}</span>
        <span className="mono">展品资料 {fmtK(exhibitBytes)}</span>
      </footer>
    </section>
  );
}

function fmtK(bytes: number) {
  return `${(bytes / KiB).toFixed(1)} KiB`;
}

function fmtCount(_total: number, home: number, detail: number) {
  void _total;
  return `${(home / KiB).toFixed(1)} + ${(detail / KiB).toFixed(1)} KiB`;
}
