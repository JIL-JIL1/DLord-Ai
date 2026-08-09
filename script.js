const APP_ID = 1089;

const SYMBOLS = ["R_10", "R_25", "R_50", "R_75", "R_100", "1HZ10V", "1HZ25V", "1HZ50V", "1HZ75V", "1HZ100V"];
const MAX_HISTORY = 200;
const PULSE_POINTS = 80;

// ---- Recalibration notes (Even/Odd vs the Over3/Under6 spec) ----
// Even/Odd has no digit overlap and a true 50% theoretical baseline
// (vs Over3/Under6's overlapping 60% baseline). Every threshold below
// is the original spec's margin ABOVE its 60% baseline, re-applied on
// top of a 50% baseline:
//   smoothing prior:      12/20 -> 10/20   (0.5 * 20)
//   consistency window >: 60%   -> 50%     (> baseline)
//   conflict p50/p20 <:   55%   -> 45%     (baseline - 5pts)
//   TRADE final >=:       67%   -> 57%     (baseline + 7pts)
//   TRADE p200 >=:        64%   -> 54%     (baseline + 4pts)
//   TRADE p50/p20 >=:     60%   -> 50%     (baseline + 0pts)
//   WAIT final range:     63-67 -> 53-57
// These are starting parameters carried over by analogy, not values
// separately backtested for Even/Odd — validate before real use.

let ws;
let scanWs;
let symbol = "R_50";
let history = [];
let renderLock = false;
let pulseHistory = [];

let pendingSignal = null;
let log = [];

const streamDiv = document.getElementById("stream");
const candidatesDiv = document.getElementById("candidates");
const verdictLabelEl = document.getElementById("verdictLabel");
const verdictDirectionEl = document.getElementById("verdictDirection");
const edgeInfoEl = document.getElementById("edgeInfo");
const logDiv = document.getElementById("log");
const scanResultsDiv = document.getElementById("scanResults");
const scanBtn = document.getElementById("scanBtn");
const scanRadar = document.getElementById("scanRadar");
const statusDot = document.getElementById("statusDot");
const statusText = document.getElementById("statusText");
const pulseCanvas = document.getElementById("pulseCanvas");
const pulseCtx = pulseCanvas.getContext("2d");

document.getElementById("startBtn").onclick = () => {
  startAnalysis(document.getElementById("symbol").value);
};

document.getElementById("symbol").onchange = (e) => {
  if (ws && ws.readyState === 1) startAnalysis(e.target.value);
};

function startAnalysis(sym) {
  symbol = sym;
  history = [];
  pulseHistory = [];
  pendingSignal = null;
  streamDiv.innerHTML = "";
  document.getElementById("symbol").value = sym;
  setStatus(false);

  if (ws) { try { ws.close(); } catch (e) {} }

  ws = new WebSocket(`wss://api.derivws.com/trading/v1/options/ws/public?app_id=${APP_ID}`);

  ws.onopen = () => {
    ws.send(JSON.stringify({
      ticks_history: symbol,
      adjust_start_time: 1,
      count: MAX_HISTORY,
      end: "latest",
      style: "ticks"
    }));
    ws.send(JSON.stringify({ ticks: symbol, subscribe: 1 }));
  };

  ws.onerror = (err) => {
    console.error("WebSocket error:", err);
    setStatus(false, "ERROR");
  };

  ws.onclose = () => setStatus(false);

  ws.onmessage = (msg) => {
    const data = JSON.parse(msg.data);

    if (data.error) {
      console.error("API error:", data.error.code, data.error.message, data);
      setStatus(false, "ERROR");
      return;
    }

    if (data.msg_type === "history" && data.history) {
      history = data.history.prices.map(getDigit).slice(-MAX_HISTORY);
      setStatus(true);
      renderStream();
      runAnalysis();
    }

    if (data.msg_type === "tick" && data.tick) {
      onTick(data.tick.quote);
    }
  };
}

function setStatus(live, label) {
  statusDot.className = "dot" + (live ? " live" : "");
  statusText.textContent = label || (live ? "LIVE" : "OFFLINE");
}

function getDigit(price) {
  return Number(String(price).slice(-1));
}

function onTick(price) {
  const digit = getDigit(price);
  resolvePendingSignal(digit);

  history.push(digit);
  if (history.length > MAX_HISTORY) history.shift();

  renderStream();
  runAnalysis();
}

function renderStream() {
  if (renderLock) return;
  renderLock = true;

  requestAnimationFrame(() => {
    streamDiv.innerHTML = "";
    const last14 = history.slice(-14);

    last14.forEach((d, i) => {
      const el = document.createElement("span");
      el.className = "digit-chip " + (d % 2 === 0 ? "even" : "odd");
      el.textContent = String(d);
      if (i === last14.length - 1) el.classList.add("newest");
      streamDiv.appendChild(el);
    });

    renderLock = false;
  });
}

// ============== CORE ENGINE ==============

function windowStats(arr, n) {
  const slice = arr.slice(-n);
  let even = 0, odd = 0;
  slice.forEach(d => {
    if (d % 2 === 0) even++; else odd++;
  });
  return { n: slice.length, even_k: even, odd_k: odd, even: even / slice.length, odd: odd / slice.length };
}

function smooth(k, n) {
  return (k + 10) / (n + 20); // 50% baseline prior
}

function consistencyScore(p200, p50, p20) {
  let score = 0;
  if (p200 > 0.50) score++;
  if (p50 > 0.50) score++;
  if (p20 > 0.50) score++;
  if (p50 > p200) score++;
  if (p20 > p50) score++;
  return score;
}

function conflictFor(p200, p50, p20) {
  if (p200 > 0.50 && p50 < 0.45 && p20 < 0.45) return "no_trade";
  if (Math.abs(p50 - p200) > 0.10) return "wait";
  return "none";
}

function classifyDecision(pFinal, consistency, p200, p50, p20, conflict) {
  if (conflict === "no_trade") return "NO_TRADE";
  if (pFinal >= 0.57 && consistency >= 4 && p200 >= 0.54 && p50 >= 0.50 && p20 >= 0.50) return "TRADE_CANDIDATE";
  if ((pFinal >= 0.53 && pFinal < 0.57) || consistency === 3 || conflict === "wait") return "WAIT";
  return "NO_TRADE";
}

function analyzeHistory(arr) {
  if (arr.length < 30) return null;

  const w200 = windowStats(arr, 200);
  const w50 = windowStats(arr, 50);
  const w20 = windowStats(arr, 20);

  const even20s = smooth(w20.even_k, w20.n);
  const odd20s = smooth(w20.odd_k, w20.n);

  const evenFinal = 0.5 * w200.even + 0.3 * w50.even + 0.2 * even20s;
  const oddFinal = 0.5 * w200.odd + 0.3 * w50.odd + 0.2 * odd20s;

  const evenConsistency = consistencyScore(w200.even, w50.even, even20s);
  const oddConsistency = consistencyScore(w200.odd, w50.odd, odd20s);

  const evenConflict = conflictFor(w200.even, w50.even, even20s);
  const oddConflict = conflictFor(w200.odd, w50.odd, odd20s);

  const evenDecision = classifyDecision(evenFinal, evenConsistency, w200.even, w50.even, even20s, evenConflict);
  const oddDecision = classifyDecision(oddFinal, oddConsistency, w200.odd, w50.odd, odd20s, oddConflict);

  // individual digit engine — identical to the Over/Under model, parity-agnostic
  const digitStats = [];
  for (let d = 0; d <= 9; d++) {
    const f200 = arr.slice(-200).filter(x => x === d).length / Math.min(arr.length, 200);
    const f50 = arr.slice(-50).filter(x => x === d).length / Math.min(arr.length, 50);
    const f20 = arr.slice(-20).filter(x => x === d).length / Math.min(arr.length, 20);

    const D = 0.5 * f200 + 0.3 * f50 + 0.2 * f20;
    const momentum = f20 - f50;
    const deviation = f200 - 0.10;

    let score = 100 * (0.6 * D + 0.3 * Math.max(momentum, 0) + 0.1 * Math.max(deviation, 0));
    score = Math.max(0, Math.min(100, Math.round(score)));

    let status = "WEAK";
    if (f200 > 0.10 && f50 > 0.10 && f20 > 0.10) status = "STRONG+";
    else if (f200 > 0.10 && f50 > 0.10) status = "STRONG";
    else if (D > 0.105) status = "MODERATE";

    digitStats.push({ digit: d, D, momentum, deviation, score, status, parity: d % 2 === 0 ? "even" : "odd" });
  }

  const topDigits = [...digitStats].sort((a, b) => b.score - a.score).slice(0, 4);

  return {
    even: { p200: w200.even, p50: w50.even, p20smoothed: even20s, final: evenFinal, consistency: evenConsistency, conflict: evenConflict, decision: evenDecision },
    odd: { p200: w200.odd, p50: w50.odd, p20smoothed: odd20s, final: oddFinal, consistency: oddConsistency, conflict: oddConflict, decision: oddDecision },
    topDigits
  };
}

function pickDirection(result, payoutR) {
  const evenIsCandidate = result.even.decision === "TRADE_CANDIDATE";
  const oddIsCandidate = result.odd.decision === "TRADE_CANDIDATE";
  const breakEven = 1 / (payoutR + 1);

  if (evenIsCandidate && oddIsCandidate) {
    const evenEdge = result.even.final - breakEven;
    const oddEdge = result.odd.final - breakEven;
    return evenEdge >= oddEdge
      ? { direction: "EVEN", stats: result.even, edge: evenEdge, breakEven }
      : { direction: "ODD", stats: result.odd, edge: oddEdge, breakEven };
  }
  if (evenIsCandidate) return { direction: "EVEN", stats: result.even, edge: result.even.final - breakEven, breakEven };
  if (oddIsCandidate) return { direction: "ODD", stats: result.odd, edge: result.odd.final - breakEven, breakEven };

  const best = result.even.final >= result.odd.final
    ? { direction: "EVEN", stats: result.even }
    : { direction: "ODD", stats: result.odd };
  return { direction: best.direction, stats: best.stats, edge: best.stats.final - breakEven, breakEven };
}

// ============== RENDERING ==============

function pct(x) { return (x * 100).toFixed(1) + "%"; }

function runAnalysis() {
  const result = analyzeHistory(history);
  if (!result) return;

  document.getElementById("evenBig").textContent = pct(result.even.final);
  document.getElementById("oddBig").textContent = pct(result.odd.final);

  pulseHistory.push({ even: result.even.final, odd: result.odd.final });
  if (pulseHistory.length > PULSE_POINTS) pulseHistory.shift();
  drawPulse();

  renderCandidates(result.topDigits);

  const payoutR = parseFloat(document.getElementById("payout").value) || 0.95;
  const picked = pickDirection(result, payoutR);

  const decisionClass = picked.stats.decision === "TRADE_CANDIDATE" ? "trade" :
    picked.stats.decision === "WAIT" ? "wait" : "no-trade";

  verdictLabelEl.textContent = picked.stats.decision.replace("_", " ");
  verdictLabelEl.className = "verdict-label " + decisionClass;
  verdictDirectionEl.textContent = picked.direction;

  edgeInfoEl.textContent = `Break-even ${pct(picked.breakEven)} · model edge ${(picked.edge * 100).toFixed(2)} pts (R=${payoutR}) · consistency ${picked.stats.consistency}/5 — a thin edge carries real model uncertainty.`;

  if (picked.stats.decision === "TRADE_CANDIDATE" || picked.stats.decision === "WAIT") {
    if (!pendingSignal || pendingSignal.direction !== picked.direction || pendingSignal.decision !== picked.stats.decision) {
      pendingSignal = {
        direction: picked.direction,
        decision: picked.stats.decision,
        weighted: picked.stats.final,
        consistency: picked.stats.consistency,
        timestamp: Date.now()
      };
    }
  }

  renderLog();
}

function drawPulse() {
  const w = pulseCanvas.width, h = pulseCanvas.height;
  pulseCtx.clearRect(0, 0, w, h);

  // grid
  pulseCtx.strokeStyle = "rgba(255,255,255,0.04)";
  pulseCtx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const y = (h / 4) * i;
    pulseCtx.beginPath();
    pulseCtx.moveTo(0, y);
    pulseCtx.lineTo(w, y);
    pulseCtx.stroke();
  }

  // 50% baseline marker
  const midY = h / 2;
  pulseCtx.strokeStyle = "rgba(255,255,255,0.12)";
  pulseCtx.setLineDash([4, 4]);
  pulseCtx.beginPath();
  pulseCtx.moveTo(0, midY);
  pulseCtx.lineTo(w, midY);
  pulseCtx.stroke();
  pulseCtx.setLineDash([]);

  if (pulseHistory.length < 2) return;

  const drawLine = (key, color) => {
    pulseCtx.beginPath();
    pulseCtx.lineWidth = 2.5;
    pulseCtx.strokeStyle = color;
    pulseCtx.shadowColor = color;
    pulseCtx.shadowBlur = 10;

    pulseHistory.forEach((p, i) => {
      const x = (i / (PULSE_POINTS - 1)) * w;
      // map 30%-70% probability range to the canvas height for visible movement
      const clamped = Math.max(0.30, Math.min(0.70, p[key]));
      const y = h - ((clamped - 0.30) / 0.40) * h;
      if (i === 0) pulseCtx.moveTo(x, y); else pulseCtx.lineTo(x, y);
    });

    pulseCtx.stroke();
    pulseCtx.shadowBlur = 0;
  };

  drawLine("odd", "#ff2f92");
  drawLine("even", "#21e6ff");
}

function renderCandidates(topDigits) {
  candidatesDiv.innerHTML = "";
  const barCounts = { "STRONG+": 4, "STRONG": 3, "MODERATE": 2, "WEAK": 1 };

  topDigits.forEach(d => {
    const card = document.createElement("div");
    card.className = "candidate-card " + d.parity;

    const bars = barCounts[d.status];
    let barsHtml = "";
    for (let i = 1; i <= 4; i++) {
      barsHtml += `<span class="${i <= bars ? "filled" : ""}"></span>`;
    }

    card.innerHTML = `
      <div class="candidate-digit">${d.digit}</div>
      <div class="candidate-parity">${d.parity.toUpperCase()}</div>
      <div class="signal-bars">${barsHtml}</div>
      <div class="candidate-score">SCORE ${d.score} · ${d.status}</div>
    `;
    candidatesDiv.appendChild(card);
  });
}

function resolvePendingSignal(actualDigit) {
  if (!pendingSignal || pendingSignal.decision !== "TRADE_CANDIDATE") {
    pendingSignal = null;
    return;
  }
  const win = pendingSignal.direction === "EVEN" ? actualDigit % 2 === 0 : actualDigit % 2 === 1;
  log.push({ ...pendingSignal, actualDigit, win });
  pendingSignal = null;
}

function renderLog() {
  if (log.length === 0) {
    logDiv.innerHTML = 'No resolved signals yet this session.<span class="cursor">▌</span>';
    return;
  }

  const wins = log.filter(l => l.win).length;
  const winRate = pct(wins / log.length);

  const lines = log.slice(-6).map(l =>
    `[${new Date(l.timestamp).toLocaleTimeString()}] ${l.direction.padEnd(4)} ${pct(l.weighted)} → ${l.win ? "WIN" : "LOSS"}`
  );

  logDiv.innerHTML =
    `SIGNALS ${log.length} · WIN RATE ${winRate}\n` +
    lines.join("\n") +
    '<span class="cursor">▌</span>';
  logDiv.style.whiteSpace = "pre-line";
  logDiv.scrollTop = logDiv.scrollHeight;
}

// ============== MARKET SCANNER ==============

scanBtn.onclick = () => scanAllMarkets();

async function scanAllMarkets() {
  scanBtn.disabled = true;
  scanRadar.classList.add("spinning");
  scanResultsDiv.innerHTML = '<p class="section-hint">Scanning every market…</p>';

  scanWs = new WebSocket(`wss://api.derivws.com/trading/v1/options/ws/public?app_id=${APP_ID}`);

  try {
    await new Promise((resolve, reject) => {
      scanWs.onopen = resolve;
      scanWs.onerror = reject;
    });

    const results = [];
    for (const sym of SYMBOLS) {
      try {
        const digits = await fetchSymbolHistory(scanWs, sym);
        const analysis = analyzeHistory(digits);
        if (analysis) results.push({ symbol: sym, analysis });
      } catch (e) {
        console.error("Scan failed for", sym, e);
      }
    }

    scanWs.close();
    renderScanResults(results);

  } catch (e) {
    console.error("Scan connection error:", e);
    scanResultsDiv.innerHTML = '<p class="section-hint">Could not reach the feed — see console.</p>';
  } finally {
    scanBtn.disabled = false;
    scanRadar.classList.remove("spinning");
  }
}

function fetchSymbolHistory(socket, sym) {
  return new Promise((resolve, reject) => {
    const handler = (msg) => {
      const data = JSON.parse(msg.data);

      if (data.error) {
        socket.removeEventListener("message", handler);
        reject(data.error);
        return;
      }

      if (data.msg_type === "history" && data.history && data.echo_req && data.echo_req.ticks_history === sym) {
        socket.removeEventListener("message", handler);
        resolve(data.history.prices.map(getDigit));
      }
    };

    socket.addEventListener("message", handler);

    socket.send(JSON.stringify({
      ticks_history: sym,
      adjust_start_time: 1,
      count: MAX_HISTORY,
      end: "latest",
      style: "ticks"
    }));
  });
}

function renderScanResults(results) {
  const payoutR = parseFloat(document.getElementById("payout").value) || 0.95;

  const scored = results.map(r => {
    const picked = pickDirection(r.analysis, payoutR);
    return { symbol: r.symbol, direction: picked.direction, decision: picked.stats.decision, weighted: picked.stats.final, consistency: picked.stats.consistency, edge: picked.edge };
  });

  const candidates = scored.filter(s => s.decision === "TRADE_CANDIDATE" || s.decision === "WAIT")
    .sort((a, b) => {
      if (a.decision !== b.decision) return a.decision === "TRADE_CANDIDATE" ? -1 : 1;
      return b.edge - a.edge;
    });

  scanResultsDiv.innerHTML = "";

  if (candidates.length === 0) {
    scanResultsDiv.innerHTML = '<p class="section-hint">No markets currently meet TRADE CANDIDATE or WAIT criteria.</p>';
    return;
  }

  candidates.forEach(c => {
    const row = document.createElement("div");
    row.className = "scan-row";
    const badgeClass = c.decision === "TRADE_CANDIDATE" ? "trade" : "wait";
    row.innerHTML = `
      <span class="sym">${symbolLabel(c.symbol)}</span>
      <span>${c.direction} · ${pct(c.weighted)} · consistency ${c.consistency}/5</span>
      <span class="scan-badge ${badgeClass}">${c.decision.replace("_", " ")}</span>
    `;
    row.onclick = () => startAnalysis(c.symbol);
    scanResultsDiv.appendChild(row);
  });
}

function symbolLabel(sym) {
  const opt = document.querySelector(`#symbol option[value="${sym}"]`);
  return opt ? opt.textContent : sym;
}
