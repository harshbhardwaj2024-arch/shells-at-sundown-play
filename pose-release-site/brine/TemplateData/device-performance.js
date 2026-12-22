// Page-scoped browser observations. No timers, raw key history, storage or uploads.
(() => {
  "use strict";
  if (window.ShellsDevicePerformance) return;

  const nav = window.navigator;
  const clock = () => window.performance.now();
  const number = x => Number.isFinite(x) ? x : null;
  const label = x => typeof x === "string" ? x.slice(0, 160) : null;
  const presets = ["Potato", "Default", "Ultra"];
  let started = clock(), activeRun = null;
  const elapsed = () => Math.max(0, Math.round(clock() - started));
  let running = false, visible = !document.hidden, visibleSince = 0, visibleTotal = 0;
  let canvas = null, gl = null, gpu = null, lost = 0, restored = 0;
  let initialPreset = null, activePreset = null, presetChanges = 0;
  let power = null, batteryStatus = "pending", first = null, last = null;
  let chargingChanges = 0, dischargeMs = 0, dischargePoints = 0, dischargeVisibleMs = 0;
  let connection = null, network = null, networkChanges = 0;
  const powerLog = [], graphicsLog = [], networkLog = [];
  const inputLog = [];
  let presses = 0, releases = 0, offCanvasPresses = 0;
  const visibleMs = now => visibleTotal + (visible ? now - visibleSince : 0);

  // Keep the first and most recent observations through long runs and noisy radios.
  function record(log, item, limit) {
    if (log.length >= limit) log.splice(1, 1);
    log.push(item);
  }

  function setGraphicsPreset(preset) {
    if (!Number.isInteger(preset) || !presets[preset] || preset === activePreset) return;
    if (initialPreset === null) initialPreset = preset;
    else presetChanges++;
    activePreset = preset;
    record(graphicsLog, { atMs: elapsed(), preset: presets[preset] }, 12);
  }

  function observePower() {
    if (!power) return;
    const level = number(power.level);
    if (level === null || level < 0 || level > 1 || typeof power.charging !== "boolean") {
      batteryStatus = "unavailable";
      return;
    }
    batteryStatus = "available";
    const percent = Math.round(level * 10000) / 100;
    const charging = power.charging;
    if (last && last.percent === percent && last.charging === charging) return;
    const atMs = elapsed();
    const item = { atMs, visibleMs: visibleMs(atMs), percent, charging, preset: presets[activePreset] || null };
    if (!first) first = item;
    if (last) {
      // Charge changes end a segment. Never count the charging period as discharge.
      if (!last.charging) {
        dischargeMs += item.atMs - last.atMs;
        dischargeVisibleMs += item.visibleMs - last.visibleMs;
        dischargePoints += last.percent - percent;
      }
      if (last.charging !== charging) chargingChanges++;
    }
    last = item;
    record(powerLog, item, 32);
  }

  function startBattery() {
    if (window.isSecureContext === false) { batteryStatus = "insecure-context"; return; }
    try {
      if (typeof nav.getBattery !== "function") { batteryStatus = "unsupported"; return; }
      nav.getBattery().then(manager => {
        power = manager;
        observePower();
        manager.addEventListener("levelchange", observePower);
        manager.addEventListener("chargingchange", observePower);
      }).catch(error => {
        batteryStatus = error && error.name === "NotAllowedError" ? "denied" : "unavailable";
      });
    } catch (_) { batteryStatus = "unavailable"; }
  }

  function observeNetwork() {
    const next = {
      online: typeof nav.onLine === "boolean" ? nav.onLine : null,
      effectiveType: label(connection?.effectiveType),
      estimatedRttMs: number(connection?.rtt),
      estimatedDownlinkMbps: number(connection?.downlink),
      saveData: connection?.saveData ?? null
    };
    if (network && Object.keys(next).every(k => next[k] === network[k])) return;
    if (network) networkChanges++;
    network = next;
    record(networkLog, { atMs: elapsed(), ...next }, 8);
  }

  function inspectGpu() {
    if (!gl || gl.isContextLost?.()) return;
    try {
      const debug = gl.getExtension("WEBGL_debug_renderer_info");
      gpu = {
        version: label(gl.getParameter(gl.VERSION)),
        vendor: label(gl.getParameter(debug ? debug.UNMASKED_VENDOR_WEBGL : gl.VENDOR)),
        renderer: label(gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER)),
        unmasked: !!debug
      };
    } catch (_) { gpu = null; }
  }

  function contextLost() { lost++; }
  function contextRestored() { restored++; inspectGpu(); }

  // Compare browser delivery with Unity's existing movement segments. Only count
  // movement controls on the play surface or bare page, never text or shortcuts.
  function countMovement(event) {
    if (!activeRun || !canvas || !event.isTrusted || event.repeat || event.isComposing ||
        event.ctrlKey || event.altKey || event.metaKey || document.hidden || !document.hasFocus() ||
        (event.target !== canvas && event.target !== document.body) || event.target.isContentEditable) return;
    if (!/^(?:Key[WASD]|Arrow(?:Up|Down|Left|Right))$/.test(event.code)) return;
    if (event.type === "keydown") {
      presses++;
      if (event.target !== canvas) offCanvasPresses++;
    } else releases++;
  }

  // Cumulative samples only on focus changes and existing checkpoints. No
  // key names, event timestamps, extra polls or calls into the Unity player.
  function observeInput() {
    if (!activeRun || !canvas) return;
    const pageFocused = !document.hidden && document.hasFocus?.() === true;
    const canvasFocused = pageFocused && document.activeElement === canvas;
    const last = inputLog[inputLog.length - 1];
    if (last && last.pageFocused === pageFocused && last.canvasFocused === canvasFocused &&
        last.presses === presses && last.releases === releases) return;
    record(inputLog, { atMs: elapsed(), pageFocused, canvasFocused, presses, releases, offCanvasPresses }, 24);
  }

  // Called only after createUnityInstance resolves. Never create a canvas or
  // request a context before Unity has chosen its graphics API and attributes.
  function bindGame(module) {
    const gameCanvas = module?.canvas || document.getElementById("unity-canvas");
    if (!gameCanvas || (gameCanvas === canvas && gl)) return;
    if (canvas !== gameCanvas) {
      canvas?.removeEventListener("focus", observeInput);
      canvas?.removeEventListener("blur", observeInput);
      canvas?.removeEventListener("webglcontextlost", contextLost);
      canvas?.removeEventListener("webglcontextrestored", contextRestored);
      canvas = gameCanvas;
      canvas.addEventListener("focus", observeInput);
      canvas.addEventListener("blur", observeInput);
      observeInput();
      canvas.addEventListener("webglcontextlost", contextLost);
      canvas.addEventListener("webglcontextrestored", contextRestored);
    }
    gpu = gl = null;
    try {
      gl = module?.GL?.currentContext?.GLctx || module?.ctx || canvas.getContext("webgl2");
      inspectGpu();
    } catch (_) { gl = null; }
  }

  function onVisibility() {
    const now = elapsed();
    visibleTotal = visibleMs(now);
    visibleSince = now;
    visible = !document.hidden;
    observeInput();
    if (visible) { observePower(); observeNetwork(); }
  }

  function start() {
    if (running) return;
    running = true;
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", observeInput);
    window.addEventListener("blur", observeInput);
    window.addEventListener("keydown", countMovement, true);
    window.addEventListener("keyup", countMovement, true);
    window.addEventListener("online", observeNetwork);
    window.addEventListener("offline", observeNetwork);
    try {
      connection = nav.connection || nav.mozConnection || nav.webkitConnection || null;
      connection?.addEventListener?.("change", observeNetwork);
    } catch (_) { connection = null; }
    observeNetwork();
    startBattery();
  }

  function beginRun(runId) {
    if (runId == null || runId === "" || activeRun === runId) return;
    activeRun = runId;
    started = clock();
    visible = !document.hidden;
    visibleSince = visibleTotal = 0;
    lost = restored = presetChanges = networkChanges = 0;
    powerLog.length = graphicsLog.length = networkLog.length = 0;
    presses = releases = offCanvasPresses = inputLog.length = 0;
    observeInput();
    chargingChanges = dischargeMs = dischargePoints = dischargeVisibleMs = 0;
    first = last = network = null;
    initialPreset = activePreset;
    if (activePreset !== null) record(graphicsLog, { atMs: 0, preset: presets[activePreset] }, 12);
    observePower();
    observeNetwork();
  }

  function snapshot() {
    observeInput();
    const now = elapsed(), foreground = visibleMs(now);
    const discharging = last && !last.charging;
    const screen = window.screen;
    return {
      startedUtcMs: Math.round(window.performance.timeOrigin + started) || null,
      elapsedMs: now, visibleMs: foreground, hiddenMs: now - foreground, visible,
      input: inputLog.length ? { ...inputLog[inputLog.length - 1], timeline: inputLog.slice() } : null,
      device: {
        mobile: nav.userAgentData?.mobile ?? null,
        platform: label(nav.userAgentData?.platform),
        logicalCores: number(nav.hardwareConcurrency), approximateRamGiB: number(nav.deviceMemory),
        touch: nav.maxTouchPoints > 0
      },
      display: {
        screenWidthCss: number(screen?.width), screenHeightCss: number(screen?.height),
        orientation: label(screen?.orientation?.type),
        viewportWidthCss: number(window.innerWidth), viewportHeightCss: number(window.innerHeight),
        dpr: number(window.devicePixelRatio),
        canvasWidth: number(canvas?.width), canvasHeight: number(canvas?.height),
        drawingBufferWidth: number(gl?.drawingBufferWidth), drawingBufferHeight: number(gl?.drawingBufferHeight)
      },
      graphics: {
        initial: presets[initialPreset] || null, active: presets[activePreset] || null,
        changes: presetChanges, timeline: graphicsLog.slice(), webgl: gpu,
        contextLosses: lost, contextRestores: restored
      },
      battery: {
        status: batteryStatus, scope: "whole-device",
        firstPercent: first?.percent ?? null, percent: last?.percent ?? null,
        charging: last?.charging ?? null, chargingChanges,
        observedMs: first ? now - first.atMs : null,
        netDropPoints: first ? Math.round((first.percent - last.percent) * 100) / 100 : null,
        unpluggedMs: first ? dischargeMs + (discharging ? now - last.atMs : 0) : null,
        unpluggedVisibleMs: first ? dischargeVisibleMs + (discharging ? foreground - last.visibleMs : 0) : null,
        unpluggedDropPoints: first ? Math.round(dischargePoints * 100) / 100 : null,
        timeline: powerLog.slice()
      },
      thermal: { status: "not-exposed-by-browser", temperatureC: null, throttling: null },
      network: { current: network, changes: networkChanges, timeline: networkLog.slice() }
    };
  }

  window.ShellsDevicePerformance = { start, beginRun, bindGame, setGraphicsPreset, snapshot };
  start();
})();
