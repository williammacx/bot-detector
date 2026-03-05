(() => {
  const now = () => performance.now();

  const state = {
    startMs: now(),
    lastKeyMs: null,
    lastPointerMs: null,
    lastScrollMs: null,
    lastFocusMs: now(),

    // counts
    keyCount: 0,
    pointerCount: 0,
    scrollCount: 0,
    blurCount: 0,
    pasteCount: 0,

    // timing distributions
    keyIntervals: [],
    pointerIntervals: [],

    // pointer path sampling
    pointerPoints: [],

    // form interaction
    firstInputMs: null,
    firstAnyInteractionMs: null,
    submitAttemptMs: null,

    // flags
    hasTouch: false,
    hasMouse: false,

    // for entropy calc
    lastPointer: null,
  };

  // --- helpers ---
  function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
  function mean(arr) { return arr.length ? arr.reduce((a,b)=>a+b,0)/arr.length : 0; }
  function stdev(arr) {
    if (arr.length < 2) return 0;
    const m = mean(arr);
    const v = mean(arr.map(x => (x - m) ** 2));
    return Math.sqrt(v);
  }

  function shannonEntropy(values, bins) {
    if (values.length < 8) return 0;
    let minV = Math.min(...values), maxV = Math.max(...values);
    if (minV === maxV) return 0;

    const counts = new Array(bins).fill(0);
    const span = maxV - minV;

    for (const v of values) {
      const idx = clamp(Math.floor(((v - minV) / span) * bins), 0, bins - 1);
      counts[idx]++;
    }

    const n = values.length;
    let H = 0;
    for (const c of counts) {
      if (!c) continue;
      const p = c / n;
      H -= p * Math.log2(p);
    }
    // normalize to [0,1]
    const Hmax = Math.log2(bins);
    return Hmax ? (H / Hmax) : 0;
  }

  function recordInteraction() {
    if (state.firstAnyInteractionMs == null) state.firstAnyInteractionMs = now();
  }

  // --- event listeners ---
  window.addEventListener("mousemove", (e) => {
    recordInteraction();
    state.hasMouse = true;

    const t = now();
    if (state.lastPointerMs != null) state.pointerIntervals.push(t - state.lastPointerMs);
    state.lastPointerMs = t;
    state.pointerCount++;

    // sample pointer points (cap size)
    const pt = { t, x: e.clientX, y: e.clientY };
    state.pointerPoints.push(pt);
    if (state.pointerPoints.length > 120) state.pointerPoints.shift();

    state.lastPointer = pt;
  }, { passive: true });

  window.addEventListener("touchstart", () => {
    recordInteraction();
    state.hasTouch = true;
  }, { passive: true });

  window.addEventListener("scroll", () => {
    recordInteraction();
    state.scrollCount++;
    state.lastScrollMs = now();
  }, { passive: true });

  window.addEventListener("keydown", () => {
    recordInteraction();
    const t = now();
    if (state.lastKeyMs != null) state.keyIntervals.push(t - state.lastKeyMs);
    state.lastKeyMs = t;
    state.keyCount++;
  }, { passive: true });

  window.addEventListener("paste", () => {
    recordInteraction();
    state.pasteCount++;
  }, { passive: true });

  window.addEventListener("blur", () => { state.blurCount++; }, { passive: true });
  window.addEventListener("focus", () => { state.lastFocusMs = now(); }, { passive: true });

  // Track first input focus in forms
  document.addEventListener("focusin", (e) => {
    if (state.firstInputMs == null) state.firstInputMs = now();
  });

  // --- scoring logic ---
  function computePointerFeatures() {
    const pts = state.pointerPoints;
    if (pts.length < 10) return { speedEntropy: 0, angleEntropy: 0, straightness: 1 };

    const speeds = [];
    const angles = [];
    let path = 0;
    let direct = 0;

    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const dt = (b.t - a.t) || 1;
      const dx = b.x - a.x, dy = b.y - a.y;
      const dist = Math.hypot(dx, dy);
      path += dist;
      speeds.push(dist / dt);

      if (i >= 2) {
        const p = pts[i - 2];
        const v1x = a.x - p.x, v1y = a.y - p.y;
        const v2x = b.x - a.x, v2y = b.y - a.y;
        const ang1 = Math.atan2(v1y, v1x);
        const ang2 = Math.atan2(v2y, v2x);
        let d = ang2 - ang1;
        while (d > Math.PI) d -= 2 * Math.PI;
        while (d < -Math.PI) d += 2 * Math.PI;
        angles.push(Math.abs(d));
      }
    }

    const first = pts[0], last = pts[pts.length - 1];
    direct = Math.hypot(last.x - first.x, last.y - first.y);
    const straightness = path > 0 ? clamp(direct / path, 0, 1) : 1;

    return {
      speedEntropy: shannonEntropy(speeds, 10),
      angleEntropy: shannonEntropy(angles, 10),
      straightness
    };
  }

  function webdriverSignals() {
    // A few common automation tells (not bulletproof)
    const nav = navigator;
    const reasons = [];
    let score = 0;

    if (nav.webdriver === true) { score += 45; reasons.push("navigator.webdriver is true"); }
    if (!("languages" in nav) || (nav.languages && nav.languages.length === 0)) {
      score += 10; reasons.push("No navigator languages");
    }
    if (nav.plugins && nav.plugins.length === 0) {
      score += 8; reasons.push("No browser plugins (sometimes automated)");
    }
    return { score, reasons };
  }

  function behaviorSignals() {
    const reasons = [];
    let score = 0;

    const age = now() - state.startMs;

    // Not enough time to judge? keep confidence low.
    // Still, some hard flags may raise score.
    if (age < 2500) {
      score += 10;
      reasons.push("Very new session (<2.5s)");
    }

    // Lack of human-like interaction
    if (state.pointerCount < 4 && state.scrollCount === 0 && state.keyCount < 2 && age > 5000) {
      score += 25;
      reasons.push("No meaningful interaction after 5s");
    }

    // Extremely fast to first input / submit
    if (state.firstInputMs != null) {
      const tFirstInput = state.firstInputMs - state.startMs;
      if (tFirstInput < 700) { score += 18; reasons.push("First input focused very quickly (<0.7s)"); }
    } else if (age > 8000) {
      score += 10;
      reasons.push("No form focus after 8s");
    }

    // Paste-heavy is suspicious for some contexts
    if (state.pasteCount >= 2) {
      score += 10;
      reasons.push("Multiple paste events");
    }

    // Blur/focus churn can indicate automation / tab switching
    if (state.blurCount >= 3) {
      score += 10;
      reasons.push("Frequent tab blur events");
    }

    // Keyboard timing: perfectly uniform intervals are suspicious
    if (state.keyIntervals.length >= 12) {
      const sd = stdev(state.keyIntervals);
      const m = mean(state.keyIntervals);
      // low variance + rapid typing can be bot-like
      if (m < 90 && sd < 18) {
        score += 18;
        reasons.push("Unnaturally consistent rapid keystroke intervals");
      }
      // superhuman typing speed sustained
      if (m > 0 && m < 45 && state.keyIntervals.length >= 25) {
        score += 15;
        reasons.push("Sustained extremely fast typing intervals");
      }
    }

    // Pointer movement: too straight + low entropy can be synthetic
    const pf = computePointerFeatures();
    if (state.pointerPoints.length >= 18) {
      if (pf.straightness > 0.94 && pf.angleEntropy < 0.15) {
        score += 18;
        reasons.push("Pointer path unusually straight with low angle entropy");
      }
      if (pf.speedEntropy < 0.12) {
        score += 10;
        reasons.push("Pointer speed distribution unusually uniform");
      }
    }

    // Touch/mouse mismatch can be odd (not always)
    if (state.hasTouch && state.hasMouse && state.pointerCount > 40) {
      // normal, do nothing
    } else if (!state.hasTouch && !state.hasMouse && age > 10000) {
      score += 10;
      reasons.push("No touch/mouse signals after 10s");
    }

    // Scroll absent for long sessions on content pages can be a tell
    if (age > 15000 && state.scrollCount === 0) {
      score += 8;
      reasons.push("No scroll after 15s");
    }

    return { score: clamp(score, 0, 80), reasons };
  }

  function verdictFromScore(score) {
    if (score >= 70) return { verdict: "Likely bot", cls: "bad" };
    if (score >= 45) return { verdict: "Suspicious", cls: "warn" };
    return { verdict: "Likely human", cls: "good" };
  }

  function confidenceLevel(ageMs) {
    if (ageMs < 5000) return "low";
    if (ageMs < 15000) return "medium";
    return "high";
  }

  function getResult(forceRecalc = false) {
    // forceRecalc kept for future extension; currently always recomputes.
    const ageMs = now() - state.startMs;

    const w = webdriverSignals();
    const b = behaviorSignals();

    // Weighted combine, clamp to 0..100
    let score = clamp(Math.round(w.score + b.score), 0, 100);
    const reasons = [...w.reasons, ...b.reasons];

    // Confidence depends on session age and available data
    let conf = confidenceLevel(ageMs);
    if (w.score >= 45) conf = "high"; // webdriver flag is strong

    const v = verdictFromScore(score);

    // If confidence is low, avoid harsh verdicts unless score is very high
    if (conf === "low" && score < 80) {
      // soften
      if (score >= 70) {
        score = 69;
      }
    }

    return {
      score,
      verdict: v.verdict,
      verdictClass: v.cls,
      confidence: conf,
      reasons,
      sessionAgeMs: ageMs,
      signals: {
        keyCount: state.keyCount,
        pointerCount: state.pointerCount,
        scrollCount: state.scrollCount,
        blurCount: state.blurCount,
        pasteCount: state.pasteCount,
      }
    };
  }

  function reset() {
    const keep = { startMs: now() };
    for (const k of Object.keys(state)) delete state[k];
    Object.assign(state, {
      startMs: keep.startMs,
      lastKeyMs: null,
      lastPointerMs: null,
      lastScrollMs: null,
      lastFocusMs: now(),
      keyCount: 0,
      pointerCount: 0,
      scrollCount: 0,
      blurCount: 0,
      pasteCount: 0,
      keyIntervals: [],
      pointerIntervals: [],
      pointerPoints: [],
      firstInputMs: null,
      firstAnyInteractionMs: null,
      submitAttemptMs: null,
      hasTouch: false,
      hasMouse: false,
      lastPointer: null,
    });
  }

  // Expose minimal API
  window.BotDetector = {
    getResult,
    reset,
  };
})();
