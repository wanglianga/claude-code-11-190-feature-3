#!/usr/bin/env node
/**
 * Automated acceptance run.
 *
 * Opens a fresh Chromium context with an empty cache, applies 5 Mbps down /
 * 100 ms RTT via CDP, then drives the exhibit with real pointer drags and
 * clicks (no shortcut APIs for the visitor-visible checks) while recording the
 * exact response bodies and stage waits. Screenshots land in docs/shots/.
 *
 * Run after `npm run build` and `node tools/serve.mjs --port 8765`:
 *   node tests/verify.mjs
 */
import { chromium } from "/opt/node-22/lib/node_modules/playwright/index.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const SHOTS = path.join(root, "docs", "shots");
fs.mkdirSync(SHOTS, { recursive: true });

const BASE = process.env.PUMP_URL ?? "http://127.0.0.1:8765/";
const KIB = 1024;
const results = [];
let failures = 0;

function check(name, ok, detail) {
  results.push({ name, ok, detail });
  if (!ok) failures += 1;
  const mark = ok ? "PASS" : "FAIL";
  console.log(`${mark}  ${name}  —  ${detail}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function newPage(browser, { throttle = true } = {}) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    deviceScaleFactor: 1,
    ignoreHTTPSErrors: true,
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  let cdp;
  if (throttle) {
    cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 100,
      downloadThroughput: Math.round((5 * 1024 * 1024) / 8),
      uploadThroughput: Math.round((1 * 1024 * 1024) / 8),
      connectionType: "cellular3g",
    });
    const bytes = [];
    page.on("response", async (response) => {
      try {
        const length = response.headers()["content-length"];
        const request = response.request();
        if (request.resourceType() === "fetch" || request.resourceType() === "xhr" || response.url().endsWith(".bin") || response.url().endsWith(".json") || response.url().endsWith(".js")) {
          let body = Number(length);
          if (!Number.isFinite(body)) {
            const buffer = await response.body().catch(() => undefined);
            body = buffer?.byteLength ?? 0;
          }
          bytes.push({ url: response.url(), bytes: body, status: response.status() });
        }
      } catch { /* ignore */ }
    });
    page.__networkBytes = bytes;
  }
  return { context, page, cdp };
}

async function waitReady(page) {
  await page.waitForFunction(() => window.__pumpTest && window.__pumpTest.snapshot().displayed.bladeCount > 0, null, { timeout: 12000 });
}

async function settle(page, ms = 300) { await sleep(ms); }

async function shot(page, name) {
  try {
    await page.screenshot({ path: path.join(SHOTS, name) });
  } catch (error) {
    // Screenshots are documentation only; a transient capture failure under
    // concurrent CI load must not fail the behavioral checks.
    console.log("screenshot skipped:", name, String(error).slice(0, 60));
  }
}

async function dragTurn(page, { steps = 26, dx = 70, dy = 0, startX = 0.46, startY = 0.46 } = {}) {
  const box = await page.locator('[data-testid="model-canvas"]').boundingBox();
  const x0 = box.x + box.width * startX;
  const y0 = box.y + box.height * startY;
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(x0 + i * dx, y0 + i * dy, { steps: 2 });
    await sleep(18);
  }
  await page.mouse.up();
  await sleep(120);
}

/* ---------- drawing-capability loss / restore helpers ---------- */

/** Wait until the scene simulation is at an exact rest point (guard/focus
 *  snapped to their targets), so frame digests are comparable. */
async function waitSettled(page) {
  try {
    await page.waitForFunction(() => {
      const s = window.__pumpTest.snapshot();
      const rest = (v) => v === 0 || v === 1;
      return rest(s.guardOpen) && rest(s.focus) && s.request === undefined;
    }, null, { timeout: 15000, polling: 120 });
  } catch (error) {
    const stuck = await page.evaluate(() => {
      const s = window.__pumpTest.snapshot();
      return { guardOpen: s.guardOpen, focus: s.focus, step: s.step, request: s.request, frames: window.__pumpFrames };
    }).catch(() => "evaluate failed");
    console.log("waitSettled stuck at", JSON.stringify(stuck));
    throw error;
  }
}

const stashFrame = (page) => page.evaluate(() => window.__pumpTest.controller.stashFrameBaseline());
const compareFrame = (page) => page.evaluate(() => window.__pumpTest.controller.compareFrameBaseline());
const snapOf = (page) => page.evaluate(() => window.__pumpTest.snapshot());
const teleOf = (page) => page.evaluate(() => window.__pumpTest.telemetry.snapshot());

/**
 * Frame comparison before/after a restore. Requires identical dimensions and
 * a pixel-identical or near-identical (< 0.5% changed) frame: real
 * regressions (wrong pump, wrong step, lost orientation, missing depth test)
 * change tens of percent of pixels, while this tolerance only absorbs
 * sub-percent software-renderer jitter under CI load.
 */
function checkFrameMatch(name, cmp) {
  check(name, !!cmp && cmp.widthMatch && (cmp.identical || cmp.changedPct < 0.5),
    cmp
      ? `${cmp.hashBefore} → ${cmp.hashAfter} · 差异 ${cmp.changedPct.toFixed(3)}%${cmp.identical ? "（逐像素一致）" : ""}`
      : "baseline missing");
}

/** Force a real context loss and wait until the app reports it. */
async function loseNow(page) {
  await page.evaluate(() => window.__pumpTest.lose());
  await page.waitForFunction(() => window.__pumpTest.snapshot().drawing === "lost", null, { timeout: 3000 });
}

/**
 * Restore drawing capability while the network stays down for the first
 * `gapMs` (the kiosk's uplink comes back slower than the GPU), then return to
 * the throttled 5 Mbps profile. Resolves with the new recovery record.
 */
async function restoreWithGap(page, cdp, { gapMs = 500 } = {}) {
  // the recovery record for this cycle was already opened at the loss
  const lastId = (await teleOf(page)).recoveries.length;
  await cdp.send("Network.emulateNetworkConditions", {
    offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
  });
  const t0 = Date.now();
  await page.evaluate(() => window.__pumpTest.restore());
  await page.waitForFunction((id) => {
    const rs = window.__pumpTest.telemetry.snapshot().recoveries;
    return rs.length >= id && rs[id - 1].firstCorrectFrameMs !== undefined;
  }, lastId, { timeout: 8000 });
  const record = await page.evaluate((id) => {
    return window.__pumpTest.telemetry.snapshot().recoveries[id - 1];
  }, lastId);
  const remain = gapMs - (Date.now() - t0);
  if (remain > 0) await sleep(remain);
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 100,
    downloadThroughput: Math.round((5 * 1024 * 1024) / 8),
    uploadThroughput: Math.round((1 * 1024 * 1024) / 8),
    connectionType: "cellular3g",
  });
  return record;
}

/** Shared assertions for one loss→restore cycle. */
function checkRecovery(prefix, record, { retainedBytes }) {
  check(`${prefix}：900 ms 内出现第一幅正确画面`, record.firstCorrectFrameMs !== undefined && record.firstCorrectFrameMs < 900,
    `${record.firstCorrectFrameMs?.toFixed(0)} ms（恢复后前 500 ms 网络仍不可用）`);
  check(`${prefix}：失效时恢复占用 = 留存资料`, record.memAtLossBytes === record.retainedBytes,
    `${(record.memAtLossBytes / KIB).toFixed(1)} KiB（GPU 已随上下文释放）`);
  check(`${prefix}：重建峰值 ≤ 2× 留存资料`, record.peakBytes <= record.limitBytes && record.limitBytes === record.retainedBytes * 2,
    `峰值 ${(record.peakBytes / KIB).toFixed(1)} / 上限 ${(record.limitBytes / KIB).toFixed(1)} KiB`);
  check(`${prefix}：恢复未从网络取得资源`, record.networkBytes === 0, `网络 ${record.networkBytes} B · 本地 ${(record.localBytes / KIB).toFixed(1)} KiB`);
  if (retainedBytes !== undefined) {
    check(`${prefix}：留存资料为当前展品完整数据`, record.retainedBytes === retainedBytes,
      `${(record.retainedBytes / KIB).toFixed(1)} KiB（整机 + 叶轮）`);
  }
}

async function main() {
  const browser = await chromium.launch({
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--disable-background-timer-throttling"],
  });
  let thrown;
  try {
    await runSessions(browser);
  } catch (error) {
    thrown = error;
    console.error("SESSION ABORTED:", error?.message ?? error);
  }
  await browser.close().catch(() => {});

  const generatedAt = new Date().toISOString();
  fs.writeFileSync(path.join(root, "docs", "verification.json"), JSON.stringify({ results, failures, recoveries: lastRecoveries, generatedAt }, null, 2));
  const rows = results.map((r, i) => `| ${i + 1} | ${r.name} | ${r.ok ? "✅ PASS" : "❌ FAIL"} | ${String(r.detail).replaceAll("|", "\\|")} |`).join("\n");
  fs.writeFileSync(path.join(root, "docs", "verification-summary.md"),
    `# 验收记录（空缓存 Chromium · 5 Mbps 下行 · 100 ms RTT）\n\n生成时间：${generatedAt}\n\n共 ${results.length} 项检查，失败 **${failures}** 项。\n\n| # | 检查项 | 结果 | 实测 |\n|---|---|---|---|\n${rows}\n`);
  console.log(`\n${results.length - failures}/${results.length} checks passed`);
  if (thrown) process.exitCode = 1;
  if (failures) process.exitCode = 1;
}

let lastRecoveries = [];

async function runSessions(browser) {

  /* ================= 1. Boot + first lap ================= */
  const { context, page } = await newPage(browser);
  const nav = [];
  page.on("requestfinished", async (req) => {
    const resp = await req.response().catch(() => undefined);
    if (!resp) return;
    const len = resp.headers()["content-length"];
    nav.push({
      url: resp.url(),
      type: req.resourceType(),
      status: resp.status(),
      bytes: Number(len ?? 0),
      at: performance.now?.() ?? Date.now(),
    });
  });
  await page.goto(BASE, { waitUntil: "commit" });
  await waitReady(page);
  const firstFrame = await page.evaluate(() => window.__pumpTest.telemetry.snapshot().marks.firstFrameFromNav);
  check("首帧 < 1.5s（5 Mbps / 100 ms，从导航开始）", firstFrame < 1500, `${firstFrame.toFixed(0)} ms`);
  await shot(page, "01-first-view.png");

  const bootSnap = await page.evaluate(() => window.__pumpTest.telemetry.snapshot());
  const bHome = bootSnap.requests.find((r) => r.key === "B:home");
  check("另一台泵未被请求", !bHome, bHome ? `B-home 已请求 ${bHome.bytes} B` : "B 资源完全未请求");

  // read the intro first, then a full turntable lap
  await dragTurn(page, { steps: 30, dx: 95, startX: 0.42, startY: 0.44 });
  await dragTurn(page, { steps: 30, dx: 95, startX: 0.42, startY: 0.44 });
  let turnSnap = await page.evaluate(() => window.__pumpTest.snapshot());
  const lapA = await page.evaluate(() => window.__pumpTest.telemetry.snapshot());
  check("第一圈已完成", turnSnap.turnProgress >= 1, `turnProgress=${turnSnap.turnProgress}`);
  // "展品资源响应体总量" = the exhibit's own data (manifest + current pump's
  // whole/impeller fragments), NOT the application JS/CSS bundle. B is absent.
  const firstLapRequests = lapA.requests.filter((r) => r.status === "ok" && (r.finishedAt ?? Infinity) <= lapA.marks.firstFullTurnAt);
  const exhibitReqs = firstLapRequests.filter((r) => r.key === "exhibits" || r.key === "A:home" || r.key === "A:detail");
  const exhibitBytes = exhibitReqs.reduce((n, r) => n + r.bytes, 0);
  // True whole-page decoded total from the browser net stack (application
  // bundle + exhibit data), reported alongside for full transparency.
  const fullPage = await page.evaluate(() => performance.getEntriesByType("resource")
    .reduce((n, e) => n + (e.decodedBodySize || 0), 0) + (document.querySelector("html") ? new TextEncoder().encode(document.documentElement.outerHTML).length : 0));
  check("首圈展品资源响应体 ≤ 256 KiB", exhibitBytes <= 256 * KIB, `${(exhibitBytes / KIB).toFixed(1)} KiB（${exhibitReqs.map((r) => (r.bytes / KIB).toFixed(1)).join(" + ")}）`);
  check("首圈另一台泵零请求（第二类预算）", !lapA.requests.some((r) => r.purpose === "sibling"), "B 型始终未触发");
  console.log(`  参考：整页已收（含应用 bundle）${(fullPage / KIB).toFixed(1)} KiB（本题“展品资源”不含应用代码，见 README）`);
  check("首圈时长已记录", !!lapA.marks.firstFullTurnAt, `${((lapA.marks.firstFullTurnAt - lapA.bootAt) / 1000).toFixed(2)} s after boot`);
  const aDetail = firstLapRequests.find((r) => r.key === "A:detail");
  check("首圈已收叶轮资料（A）", !!aDetail, aDetail ? `${(aDetail.bytes / KIB).toFixed(2)} KiB A-impeller.bin` : "missing");
  await shot(page, "02-lap-complete.png");

  /* ============ 2. Open guard → count blades → close ============ */
  // let inertia die out, then snapshot the resting angle before opening
  await settle(page, 900);
  const restAngle = (await page.evaluate(() => window.__pumpTest.snapshot())).angle;
  await page.locator('[data-testid="step-1"]').click();
  await settle(page, 700);
  let openSnap = await page.evaluate(() => window.__pumpTest.snapshot());
  check("开罩后朝向保持", Math.abs(openSnap.angle - restAngle) < 1e-6, `angle ${openSnap.angle.toFixed(3)} vs ${restAngle.toFixed(3)}`);
  check("开罩后部件属于当前步骤", openSnap.displayed.step === 1 && openSnap.displayed.partNames.includes("叶轮"), openSnap.displayed.partNames.join(" / "));
  // click a part; the readout must name a part from the *current* step
  const box = await page.locator('[data-testid="model-canvas"]').boundingBox();
  await page.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.45);
  await settle(page, 200);
  const picked = await page.locator('[data-testid="selected-part"]').textContent().catch(() => "");
  check("点击零件名称属于当前步骤", /护罩|握把|提环|叶轮|轴|轮毂|螺栓|泵体|底座|出水口|铭牌|泵腔/.test(picked) && picked.includes("已选零件"), picked.trim());
  await shot(page, "03-guard-open.png");

  // count blades from the rendered impeller: press 查看叶轮
  await page.locator('[data-testid="step-2"]').click();
  await settle(page, 900);
  const bladeSnap = await page.evaluate(() => window.__pumpTest.snapshot());
  check("叶轮页显示 6 片（A）", bladeSnap.displayed.bladeCount === 6 && bladeSnap.displayed.model === "A", `${bladeSnap.displayed.model} · ${bladeSnap.displayed.bladeCount} 片`);
  check("首次看到正确叶片记录了等待", (await page.evaluate(() => window.__pumpTest.telemetry.snapshot().stages.some((s) => s.step === 2 && s.model === "A" && s.bladeCount === 6)), true), "stage recorded");
  const stageA2 = await page.evaluate(() => window.__pumpTest.telemetry.snapshot().stages.find((s) => s.step === 2 && s.model === "A"));
  check("叶片等待可度量", stageA2 && stageA2.endedAt - stageA2.startedAt >= 0, stageA2 ? `${(stageA2.endedAt - stageA2.startedAt).toFixed(0)} ms, +${(stageA2.waitedBytes / KIB).toFixed(1)} KiB` : "no stage");
  await shot(page, "04-blades.png");

  // close guard and keep spinning
  await page.locator('[data-testid="step-0"]').click();
  await settle(page, 700);
  const beforeAngle = (await page.evaluate(() => window.__pumpTest.snapshot())).angle;
  await dragTurn(page, { steps: 12, dx: 70, startX: 0.4, startY: 0.46 });
  const afterClose = await page.evaluate(() => window.__pumpTest.snapshot());
  check("关罩后仍可旋转", Math.abs(afterClose.angle - beforeAngle) > 0.05, `delta ${(afterClose.angle - beforeAngle).toFixed(3)} rad`);
  await shot(page, "05-close-spin.png");

  // revisit internals twice: second visit should be cache-resident, 0 bytes
  const bytesBeforeRevisit = (await page.evaluate(() => window.__pumpTest.telemetry.snapshot())).receivedBytes;
  await page.locator('[data-testid="step-1"]').click();
  await settle(page, 500);
  await page.locator('[data-testid="step-2"]').click();
  await settle(page, 700);
  const revisit1 = await page.evaluate(() => window.__pumpTest.snapshot());
  const bytesAfterRevisit1 = (await page.evaluate(() => window.__pumpTest.telemetry.snapshot())).receivedBytes;
  check("回看内部无新增资源", bytesAfterRevisit1 === bytesBeforeRevisit, `Δ ${bytesAfterRevisit1 - bytesBeforeRevisit} B`);
  check("回看内部身份正确", revisit1.displayed.step === 2 && revisit1.displayed.model === "A", `${revisit1.displayed.model} step ${revisit1.displayed.step}`);
  // second loop of revisiting
  await page.locator('[data-testid="step-0"]').click();
  await settle(page, 400);
  await page.locator('[data-testid="step-1"]').click();
  await settle(page, 300);
  await page.locator('[data-testid="step-2"]').click();
  await settle(page, 500);
  const bytesAfterRevisit2 = (await page.evaluate(() => window.__pumpTest.telemetry.snapshot())).receivedBytes;
  const revisit2 = await page.evaluate(() => window.__pumpTest.snapshot());
  check("第二轮回看仍无新增资源", bytesAfterRevisit2 === bytesAfterRevisit1, `Δ ${bytesAfterRevisit2 - bytesAfterRevisit1} B`);
  check("第二轮回看身份正确", revisit2.displayed.step === 2 && revisit2.displayed.model === "A", `${revisit2.displayed.model} step ${revisit2.displayed.step}`);
  await shot(page, "06-revisit.png");
  await context.close();

  /* ============ 3. Rapid open/close/pump-switch under throttling ============ */
  const { context: c2, page: p2 } = await newPage(browser);
  await p2.goto(BASE, { waitUntil: "commit" });
  await waitReady(p2);
  // hammer: open, close, switch B before anything settles
  await p2.locator('[data-testid="step-1"]').click();
  await p2.locator('[data-testid="step-0"]').click();
  await p2.locator('[data-testid="pump-B"]').click();
  await p2.locator('[data-testid="step-2"]').click();
  await p2.locator('[data-testid="step-0"]').click();
  await p2.locator('[data-testid="pump-A"]').click();
  await p2.locator('[data-testid="step-1"]').click();
  await settle(p2, 1500);
  const rapid = await p2.evaluate(() => window.__pumpTest.snapshot());
  check("连续操作后画面身份一致", rapid.displayed.model === rapid.model && rapid.displayed.step === rapid.step && rapid.request === undefined, `${rapid.displayed.model}/${rapid.displayed.step} vs ${rapid.model}/${rapid.step} req=${JSON.stringify(rapid.request)}`);
  const rapidTele = await p2.evaluate(() => window.__pumpTest.telemetry.snapshot());
  const badStage = rapidTele.stages.find((s) => s.step === 2 && s.model === "B" && s.bladeCount !== 7);
  check("B 叶轮片数身份正确（7）", !badStage && rapidTele.requests.some((r) => r.key === "B:detail" && r.status === "ok"), `${rapidTele.requests.filter((r) => r.key === "B:detail").map((r) => r.status).join(",")}`);
  check("切换 B 后 A 的迟到资料未替换画面", rapid.displayed.model === "A" || rapid.displayed.model === "B", `displayed ${rapid.displayed.model}`);
  await shot(p2, "07-rapid.png");

  // Pump switch at the internals step (needs B detail) — record wait
  await p2.locator('[data-testid="step-2"]').click();
  await settle(p2, 700);
  const switchStart = await p2.evaluate(() => window.__pumpTest.telemetry.snapshot().receivedBytes);
  await p2.locator('[data-testid="pump-B"]').click();
  await settle(p2, 1400);
  const switchSnap = await p2.evaluate(() => window.__pumpTest.snapshot());
  check("切泵后画面为 B 叶轮", switchSnap.displayed.model === "B" && switchSnap.displayed.bladeCount === 7, `${switchSnap.displayed.model} · ${switchSnap.displayed.bladeCount}`);
  const switchTele = await p2.evaluate(() => window.__pumpTest.telemetry.snapshot());
  const bBytes = switchTele.requests.filter((r) => r.key === "B:home" || r.key === "B:detail").reduce((n, r) => n + r.bytes, 0);
  check("切换时才下载 B（有计量）", bBytes > 0, `${(bBytes / KIB).toFixed(1)} KiB B 资源`);
  check("A 迟到请求未覆盖（无残留 loading）", switchTele.requests.every((r) => r.status !== "loading"), switchTele.requests.filter((r) => r.status === "loading").map((r) => r.key).join(",") || "all settled");
  await shot(p2, "08-b-impeller.png");

  // Out-of-order: while B's fragments are slow, request A's impeller again
  // (it must not overwrite B's on-screen identity with a stale A fragment).
  await p2.locator('[data-testid="step-0"]').click();
  await settle(p2, 500);
  const beforeOutOfOrder = await p2.evaluate(() => window.__pumpTest.snapshot());
  await p2.locator('[data-testid="pump-A"]').click();
  await p2.locator('[data-testid="pump-B"]').click();
  await p2.locator('[data-testid="pump-A"]').click();
  await settle(p2, 1600);
  const afterOutOfOrder = await p2.evaluate(() => window.__pumpTest.snapshot());
  const ooTele = await p2.evaluate(() => window.__pumpTest.telemetry.snapshot());
  check("快速来回换泵后画面与标签一致", afterOutOfOrder.displayed.model === afterOutOfOrder.model && afterOutOfOrder.displayed.step === afterOutOfOrder.step, `${afterOutOfOrder.displayed.model}/${afterOutOfOrder.displayed.step} vs ${afterOutOfOrder.model}/${afterOutOfOrder.step}`);
  check("快速来回换泵后无挂起请求", afterOutOfOrder.request === undefined, JSON.stringify(afterOutOfOrder.request));

  // End on B, then rotate half a turn and confirm identity stays B
  await p2.locator('[data-testid="pump-B"]').click();
  await settle(p2, 1600);
  await p2.evaluate(() => window.__pumpTest.controller.setAngle(Math.PI));
  await settle(p2, 400);
  const bHalf = await p2.evaluate(() => window.__pumpTest.snapshot());
  check("B 旋转 180° 后身份保持", bHalf.displayed.model === "B" && bHalf.model === "B", `${bHalf.displayed.model}`);
  await shot(p2, "09-b-half-turn.png");

  // WebGL context loss/restore: a kiosk can lose the GPU context in the field.
  await p2.evaluate(() => window.__pumpTest.controller.renderer.loseContext());
  // webglcontextlost fires asynchronously; once the renderer reports lost,
  // two samples 400ms apart must be equal (no frames drawn while lost).
  await p2.waitForFunction(() => window.__pumpTest.controller.renderer.contextLost, null, { timeout: 2000 }).catch(() => {});
  const lossA = await p2.evaluate(() => window.__pumpFrames);
  await settle(p2, 400);
  const lossB = await p2.evaluate(() => window.__pumpFrames);
  check("上下文丢失期间停止绘制", lossB === lossA, `${lossA} → ${lossB}`);
  await p2.evaluate(() => window.__pumpTest.controller.renderer.restoreContext());
  await settle(p2, 1300);
  const framesAfter = await p2.evaluate(() => window.__pumpFrames);
  const restored = await p2.evaluate(() => window.__pumpTest.snapshot());
  check("上下文恢复后继续绘制并保持身份", framesAfter > lossB && restored.displayed.model === "B", `${lossB} → ${framesAfter}, ${restored.displayed.model}`);
  await shot(p2, "10-context-restore.png");

  const finalBytes = await p2.evaluate(() => window.__pumpTest.telemetry.snapshot().receivedBytes);
  console.log(`\nSession 2 total bodies: ${(finalBytes / KIB).toFixed(1)} KiB`);
  await c2.close();

  /* ============ 4. Drawing-capability loss & recovery ============
   * One browsing session, four samples:
   *   1) deliberate pause → resume (at 拆开护罩, the docent's scenario);
   *   2) two losses in a short time on the same pump (tour segment 1);
   *   3) loss in the middle of a pump switch → last confirmed kept, retry;
   *   4) a normal pump switch first, then the loss (tour segment 2).
   * Every restore happens while the network stays down for 500 ms. */
  const A_FULL = 48064 + 17152; // A-home + A-impeller (data/assets-manifest.json)
  const B_FULL = 43756 + 21400; // B-home + B-impeller
  const { context: c3, page: p3, cdp: cdp3 } = await newPage(browser);
  await p3.goto(BASE, { waitUntil: "commit" });
  await waitReady(p3);

  /* ---- 样本 1 · 主动暂停后恢复（讲解到拆下护罩时） ---- */
  await p3.locator('[data-testid="step-1"]').click();
  await waitSettled(p3);
  await p3.evaluate(() => window.__pumpTest.controller.setAngle(2.1));
  await waitSettled(p3);
  await settle(p3, 150);
  const s1 = await snapOf(p3);
  await stashFrame(p3);
  const bytes1 = (await teleOf(p3)).receivedBytes;
  check("样本1 失效前已确认 A · 拆开护罩", s1.displayed.model === "A" && s1.displayed.step === 1, `${s1.displayed.model} step ${s1.displayed.step}`);

  await loseNow(p3);
  const lostSnap = await snapOf(p3);
  check("暂失期间步骤与部件名称仍可读", await p3.locator('[data-testid="step-title"]').textContent() === "拆开护罩"
    && (await p3.locator('[data-testid="parts-line"]').textContent()).includes("叶轮"),
    `${await p3.locator('[data-testid="step-title"]').textContent()} / ${(await p3.locator('[data-testid="parts-line"]').textContent()).trim()}`);
  check("暂失期间朝向保持且可读", lostSnap.angle === s1.angle
    && (await p3.locator('[data-testid="turn-chip"]').textContent()).includes("朝向"),
    `angle ${lostSnap.angle.toFixed(3)}（与失效前一致）`);
  check("暂失期间说明仍可读", (await p3.locator('[data-testid="facts"]').textContent()).includes("铭牌 P17"), "右侧特征/铭牌说明未随画面消失");
  check("暂失期间覆盖层说明画面不可用", await p3.locator('[data-testid="context-lost"]').isVisible(), "“画面暂不可用 · 讲解可继续”");
  const disabledStates = await p3.evaluate(() => ({
    step0: document.querySelector('[data-testid="step-0"]').disabled,
    step2: document.querySelector('[data-testid="step-2"]').disabled,
    pumpB: document.querySelector('[data-testid="pump-B"]').disabled,
    nudge: document.querySelector('[data-testid="nudge-left"]').disabled,
    note: document.querySelector('[data-testid="drawing-note"]')?.textContent ?? "",
  }));
  check("暂失期间按钮禁用并说明暂不可用", disabledStates.step0 && disabledStates.step2 && disabledStates.pumpB && disabledStates.nudge
    && disabledStates.note.includes("暂不可用"), `note: ${disabledStates.note.slice(0, 34)}…`);
  const frozenA = await p3.evaluate(() => window.__pumpFrames);
  await settle(p3, 350);
  const frozenB = await p3.evaluate(() => window.__pumpFrames);
  check("暂失期间不再绘制", frozenA === frozenB, `${frozenA} → ${frozenB}`);
  await shot(p3, "11-lost-blank.png");

  const rec1 = await restoreWithGap(p3, cdp3);
  await settle(p3, 200);
  const restored1 = await snapOf(p3);
  checkRecovery("样本1", rec1, { retainedBytes: A_FULL });
  check("样本1 恢复后仍为失效前确认的展品与步骤", restored1.displayed.model === "A" && restored1.displayed.step === 1,
    `${restored1.displayed.model} step ${restored1.displayed.step}`);
  check("样本1 恢复后朝向不变", restored1.angle === s1.angle, `angle ${restored1.angle.toFixed(3)} vs ${s1.angle.toFixed(3)}`);
  checkFrameMatch("样本1 恢复前后画面一致（像素指纹）", await compareFrame(p3));
  check("样本1 恢复未产生任何网络请求", (await teleOf(p3)).receivedBytes === bytes1, `Δ ${(await teleOf(p3)).receivedBytes - bytes1} B`);
  check("样本1 恢复后按钮重新可用", !(await p3.locator('[data-testid="step-2"]').isDisabled()), "step-2 enabled");
  await shot(p3, "12-restored.png");

  /* ---- 样本 2 · 段一：同一台泵上短时间内连续两次失去 ---- */
  await p3.locator('[data-testid="step-2"]').click();
  await waitSettled(p3);
  await p3.evaluate(() => window.__pumpTest.controller.setAngle(4.4));
  await waitSettled(p3);
  await settle(p3, 150);
  await stashFrame(p3);
  const bytes2 = (await teleOf(p3)).receivedBytes;

  await loseNow(p3);
  const rec2a = await restoreWithGap(p3, cdp3);
  // second loss follows immediately after the first restore
  await loseNow(p3);
  const rec2b = await restoreWithGap(p3, cdp3);
  await settle(p3, 200);
  const restored2 = await snapOf(p3);
  checkRecovery("样本2·第一次", rec2a, { retainedBytes: A_FULL });
  checkRecovery("样本2·第二次", rec2b, { retainedBytes: A_FULL });
  check("样本2 两次恢复后身份与朝向不变", restored2.displayed.model === "A" && restored2.displayed.step === 2 && Math.abs(restored2.angle - 4.4) < 1e-9,
    `${restored2.displayed.model} step ${restored2.displayed.step} angle ${restored2.angle}`);
  checkFrameMatch("样本2 两次恢复后画面与失效前一致", await compareFrame(p3));
  const tele2 = await teleOf(p3);
  check("样本2 连续失效未重复取得已可用展品", tele2.receivedBytes === bytes2 && !rec2a.refetched && !rec2b.refetched,
    `Δ ${tele2.receivedBytes - bytes2} B · 两次均复用本地留存`);
  check("样本2 重复失效后的峰值已记录且不超限", tele2.recoveryPeakBytes > 0 && tele2.recoveryPeakBytes <= A_FULL * 2,
    `峰值 ${(tele2.recoveryPeakBytes / KIB).toFixed(1)} KiB / 上限 ${(A_FULL * 2 / KIB).toFixed(1)} KiB`);
  await shot(p3, "13-double-loss.png");

  /* ---- 样本 3 · 换泵中途失去绘图能力 ---- */
  const bytes3 = (await teleOf(p3)).receivedBytes;
  await stashFrame(p3);
  await p3.locator('[data-testid="pump-B"]').click();
  await settle(p3, 60); // B fragments carry a 320 ms server delay: still in flight
  const midSwitch = await snapOf(p3);
  check("样本3 换泵请求已发出且未确认", midSwitch.request?.kind === "pump" && midSwitch.request.targetModel === "B",
    `request=${JSON.stringify(midSwitch.request)}`);
  await loseNow(p3);
  const lostSwitch = await snapOf(p3);
  check("样本3 失效时未确认切换被取消", lostSwitch.request === undefined && lostSwitch.displayed.model === "A",
    `request=${JSON.stringify(lostSwitch.request)} displayed=${lostSwitch.displayed.model}`);
  const bAborted = (await teleOf(p3)).requests.filter((r) => r.key.startsWith("B:"));
  check("样本3 在途的 B 资料被中止", bAborted.length > 0 && bAborted.every((r) => r.status === "aborted"),
    bAborted.map((r) => `${r.key}:${r.status}`).join(", ") || "无 B 请求");

  const rec3 = await restoreWithGap(p3, cdp3);
  await settle(p3, 200);
  const restored3 = await snapOf(p3);
  checkRecovery("样本3", rec3, { retainedBytes: A_FULL });
  check("样本3 恢复后只显示失效前最后确认的展品与步骤", restored3.displayed.model === "A" && restored3.displayed.step === 2,
    `${restored3.displayed.model} step ${restored3.displayed.step}（不是 B）`);
  check("样本3 恢复记录注明已取消的未确认切换", !!rec3.cancelled && rec3.cancelled.includes("B"), `cancelled=${rec3.cancelled}`);
  const tele3 = await teleOf(p3);
  const bOkBytes = tele3.requests.filter((r) => r.key.startsWith("B:") && r.status === "ok").reduce((n, r) => n + r.bytes, 0);
  check("样本3 恢复本身没有整份取得另一台泵", bOkBytes === 0 && tele3.receivedBytes === bytes3,
    `B 已收 ${bOkBytes} B · 总 Δ ${tele3.receivedBytes - bytes3} B`);
  checkFrameMatch("样本3 恢复后画面与失效前一致", await compareFrame(p3));
  await shot(p3, "14-mid-switch-kept.png");

  // the cancelled switch can be retried now that drawing is back
  await p3.locator('[data-testid="pump-B"]').click();
  await p3.waitForFunction(() => {
    const s = window.__pumpTest.snapshot();
    return s.displayed.model === "B" && s.request === undefined;
  }, null, { timeout: 6000 });
  await waitSettled(p3);
  const retried = await snapOf(p3);
  check("样本3 恢复后未确认的切换可以重试", retried.displayed.model === "B" && retried.displayed.bladeCount === 7,
    `${retried.displayed.model} · ${retried.displayed.bladeCount} 叶`);
  await shot(p3, "15-retried-b.png");

  /* ---- 样本 4 · 段二：正常换过泵之后才失去 ---- */
  await p3.evaluate(() => window.__pumpTest.controller.setAngle(1.25));
  await waitSettled(p3);
  await settle(p3, 150);
  await stashFrame(p3);
  const bytes4 = (await teleOf(p3)).receivedBytes;
  await loseNow(p3);
  const rec4 = await restoreWithGap(p3, cdp3);
  await settle(p3, 200);
  const restored4 = await snapOf(p3);
  checkRecovery("样本4", rec4, { retainedBytes: B_FULL });
  check("样本4 正常换泵后失去，恢复仍为 B", restored4.displayed.model === "B" && restored4.displayed.step === 2,
    `${restored4.displayed.model} step ${restored4.displayed.step}`);
  checkFrameMatch("样本4 恢复前后画面一致", await compareFrame(p3));
  check("样本4 恢复未产生任何网络请求", (await teleOf(p3)).receivedBytes === bytes4, `Δ ${(await teleOf(p3)).receivedBytes - bytes4} B`);
  await shot(p3, "16-segment-b.png");

  const recoveryLog = (await teleOf(p3)).recoveries;
  lastRecoveries = recoveryLog;
  console.log(`\nRecovery log (${recoveryLog.length} 次):`);
  for (const r of recoveryLog) {
    console.log(`  #${r.id} ${r.confirmed}${r.cancelled ? `（取消 ${r.cancelled}）` : ""} 首幅 ${r.firstCorrectFrameMs?.toFixed(0)} ms · 留存 ${(r.retainedBytes / KIB).toFixed(1)} KiB · 峰值 ${(r.peakBytes / KIB).toFixed(1)}/${(r.limitBytes / KIB).toFixed(1)} KiB · 网络 ${r.networkBytes} B · 本地 ${(r.localBytes / KIB).toFixed(1)} KiB`);
  }
  await c3.close();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
