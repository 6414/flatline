(() => {
  const reduceMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;

  function fitCanvas(canvas) {
    const ratio = window.devicePixelRatio || 1;
    const width = canvas.clientWidth || 860;
    const height = canvas.clientHeight || 200;
    const w = Math.max(1, Math.round(width * ratio));
    const h = Math.max(1, Math.round(height * ratio));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    return { ctx, width, height, ratio };
  }

  function clamp(n, lo, hi) {
    return Math.max(lo, Math.min(hi, n));
  }

  function gauss(x, mu, sigma, amp) {
    const d = (x - mu) / sigma;
    return amp * Math.exp(-0.5 * d * d);
  }

  function pqrst(phase) {
    const p = ((phase % 1) + 1) % 1;
    return (
      gauss(p, 0.17, 0.026, 0.13) -
      gauss(p, 0.352, 0.009, 0.18) +
      gauss(p, 0.398, 0.010, 1) -
      gauss(p, 0.444, 0.012, 0.30) +
      gauss(p, 0.64, 0.046, 0.22)
    );
  }

  function toneColors(tone) {
    if (tone === "flatline") {
      return { line: "#ff4258", fill: "rgba(255, 66, 88, 0.20)", glow: "rgba(255, 66, 88, 0.45)", pill: "#ff4258" };
    }
    if (tone === "elevated") {
      return { line: "#e2b15a", fill: "rgba(201, 162, 39, 0.18)", glow: "rgba(226, 177, 90, 0.40)", pill: "#e2b15a" };
    }
    return { line: "#d8d4d0", fill: "rgba(156, 203, 126, 0.14)", glow: "rgba(156, 203, 126, 0.32)", pill: "#9ccb7e" };
  }

  class Scope {
    constructor() {
      this.spark = null;
      this.ecg = null;
      this.alarmWave = null;
      this.tip = null;
      this.read = null;
      this.fmtPrice = (n) => String(n);
      this.state = {
        rows: [],
        price: null,
        lines: [],
        hover: null,
        hoverX: null,
        tone: "sinus",
        symbol: "BTC",
      };
      this.ecgBuf = null;
      this.ecgW = 0;
      this.cursor = 0;
      this.phase = 0;
      this.bpm = 68;
      this.amp = 1;
      this.lastTs = 0;
      this.running = false;
    }

    mount({ spark, ecg, alarmWave, tip, read, fmtPrice }) {
      this.spark = spark;
      this.ecg = ecg;
      this.alarmWave = alarmWave;
      this.tip = tip;
      this.read = read;
      if (fmtPrice) this.fmtPrice = fmtPrice;
    }

    update(next) {
      this.state = { ...this.state, ...next };
      this.drawChart();
      this.syncReadout();
    }

    start() {
      if (this.running) return;
      this.running = true;
      const loop = (ts) => {
        if (!this.running) return;
        this.step(ts);
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    }

    targetBpm(tone) {
      if (tone === "flatline") return 0;
      if (tone === "elevated") return 122;
      return 68;
    }

    step(ts) {
      const dt = this.lastTs ? Math.min(48, ts - this.lastTs) : 16;
      this.lastTs = ts;
      const tone = this.state.tone || "sinus";
      const target = this.targetBpm(tone);
      const ease = reduceMotion() ? 1 : 1 - Math.exp(-dt / 280);
      this.bpm += (target - this.bpm) * ease;
      const targetAmp = tone === "flatline" ? 0 : 1;
      this.amp += (targetAmp - this.amp) * ease;
      if (tone !== "flatline" && this.bpm > 1) {
        this.phase = (this.phase + (this.bpm / 60) * (dt / 1000)) % 1;
      }
      this.advanceEcg(dt);
      this.drawEcg(this.ecg, false);
      if (this.alarmWave && !this.alarmWave.closest("[hidden]")) this.drawEcg(this.alarmWave, true);
      this.drawChart();
      this.syncReadout();
    }

    syncReadout() {
      if (!this.read) return;
      const tone = this.state.tone || "sinus";
      if (tone === "flatline" || this.bpm < 8) {
        this.read.textContent = "0 BPM · FLATLINE";
        this.read.dataset.tone = "flatline";
        return;
      }
      const bpm = Math.round(this.bpm);
      if (tone === "elevated") {
        this.read.textContent = `${bpm} BPM · ELEVATED`;
        this.read.dataset.tone = "elevated";
        return;
      }
      this.read.textContent = `${bpm} BPM · SINUS`;
      this.read.dataset.tone = "sinus";
    }

    plotBox(width, height) {
      const scaleW = width < 420 ? 58 : 74;
      return {
        left: 10,
        right: width - scaleW,
        top: 16,
        bottom: height - 14,
        scaleW,
      };
    }

    drawChart() {
      const canvas = this.spark;
      if (!canvas) return;
      const { ctx, width, height } = fitCanvas(canvas);
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = "#10100f";
      ctx.fillRect(0, 0, width, height);

      const box = this.plotBox(width, height);
      const rows = this.state.rows || [];
      const price = this.state.price;
      const lines = this.state.lines || [];
      const tone = this.state.tone || "sinus";
      const colors = toneColors(tone);
      const values = rows.map((row) => row.price);
      if (Number.isFinite(price)) values.push(price);
      for (const alert of lines) values.push(alert.view?.effective_trigger || alert.trigger);

      this.drawGrid(ctx, box, width);

      if (rows.length < 2 || values.length < 2) {
        this.drawWaiting(ctx, box, width, height);
        return;
      }

      let min = Math.min(...values);
      let max = Math.max(...values);
      const pad = Math.max((max - min) * 0.18, Math.abs(max) * 0.00028, 0.0000001);
      min -= pad;
      max += pad;
      const span = Math.max(max - min, 0.0000001);
      const xAt = (i, n) => box.left + (i / Math.max(1, n - 1)) * (box.right - box.left);
      const yAt = (value) => box.top + (1 - (value - min) / span) * (box.bottom - box.top);

      ctx.save();
      ctx.beginPath();
      ctx.rect(box.left, box.top - 2, box.right - box.left, box.bottom - box.top + 4);
      ctx.clip();

      ctx.beginPath();
      rows.forEach((row, i) => {
        const x = xAt(i, rows.length);
        const y = yAt(row.price);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.lineTo(xAt(rows.length - 1, rows.length), box.bottom);
      ctx.lineTo(xAt(0, rows.length), box.bottom);
      ctx.closePath();
      const fill = ctx.createLinearGradient(0, box.top, 0, box.bottom);
      fill.addColorStop(0, colors.fill);
      fill.addColorStop(1, "rgba(16, 16, 15, 0)");
      ctx.fillStyle = fill;
      ctx.fill();

      ctx.beginPath();
      rows.forEach((row, i) => {
        const x = xAt(i, rows.length);
        const y = yAt(row.price);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = colors.line;
      ctx.lineWidth = 1.6;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.stroke();
      ctx.restore();

      this.drawScale(ctx, box, width, min, max, price, yAt);
      this.drawTriggers(ctx, box, width, height, lines, price, yAt);
      this.drawLive(ctx, box, rows, price, xAt, yAt, colors);
      this.drawHover(ctx, box, rows, xAt, yAt);
    }

    drawGrid(ctx, box, width) {
      ctx.strokeStyle = "rgba(255,255,255,0.06)";
      ctx.lineWidth = 1;
      for (let i = 0; i < 4; i += 1) {
        const y = box.top + ((box.bottom - box.top) * i) / 3;
        ctx.beginPath();
        ctx.moveTo(box.left, y + 0.5);
        ctx.lineTo(box.right, y + 0.5);
        ctx.stroke();
      }
      ctx.strokeStyle = "rgba(255,255,255,0.04)";
      ctx.beginPath();
      ctx.moveTo(box.right + 0.5, box.top);
      ctx.lineTo(box.right + 0.5, box.bottom);
      ctx.stroke();
    }

    drawWaiting(ctx, box, width, height) {
      const mid = (box.top + box.bottom) / 2;
      ctx.strokeStyle = "rgba(255,255,255,0.08)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(box.left, mid + 0.5);
      ctx.lineTo(box.right, mid + 0.5);
      ctx.stroke();
      if (!reduceMotion()) {
        const t = (Date.now() % 2400) / 2400;
        const x = box.left + t * (box.right - box.left);
        const glow = ctx.createLinearGradient(x - 48, 0, x + 48, 0);
        glow.addColorStop(0, "rgba(220, 31, 58, 0)");
        glow.addColorStop(0.5, "rgba(220, 31, 58, 0.28)");
        glow.addColorStop(1, "rgba(220, 31, 58, 0)");
        ctx.strokeStyle = glow;
        ctx.beginPath();
        ctx.moveTo(Math.max(box.left, x - 48), mid + 0.5);
        ctx.lineTo(Math.min(box.right, x + 48), mid + 0.5);
        ctx.stroke();
      }
      ctx.fillStyle = "#686868";
      ctx.font = "12px 'OpenMono Kinky', monospace";
      ctx.fillText("waiting for prints", box.left, box.top + 2);
    }

    drawScale(ctx, box, width, min, max, price, yAt) {
      ctx.font = "11px 'OpenMono Kinky', monospace";
      ctx.fillStyle = "#686868";
      ctx.textAlign = "right";
      const labels = [
        { value: max, y: box.top + 8 },
        { value: min, y: box.bottom },
      ];
      if (Number.isFinite(price) && !(this.state.rows || []).length) {
        labels.push({ value: price, y: clamp(yAt(price), box.top + 10, box.bottom - 2), live: true });
      }
      const placed = [];
      for (const label of labels) {
        if (placed.some((y) => Math.abs(y - label.y) < 12)) continue;
        placed.push(label.y);
        ctx.fillStyle = label.live ? "#f2f2f2" : "#686868";
        ctx.fillText(this.fmtPrice(label.value), width - 8, label.y);
      }
      ctx.textAlign = "left";
    }

    drawTriggers(ctx, box, width, height, lines, price, yAt) {
      for (const alert of lines) {
        const line = alert.view?.effective_trigger || alert.trigger;
        const y = clamp(yAt(line), box.top + 1, box.bottom - 1);
        ctx.setLineDash([4, 5]);
        ctx.strokeStyle = alert.direction === "ABOVE" ? "rgba(156, 203, 126, 0.85)" : "rgba(255, 66, 88, 0.9)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(box.left, y + 0.5);
        ctx.lineTo(box.right, y + 0.5);
        ctx.stroke();
        ctx.setLineDash([]);

        const awayPct = Number.isFinite(price) && line ? Math.abs((price - line) / line) * 100 : null;
        const away = Number.isFinite(awayPct) ? `${awayPct.toFixed(2)}% away` : "—";
        const peak = alert.view?.peak_price;
        const trail = alert.trailing && Number.isFinite(peak) && peak > 0 ? `  PEAK ${this.fmtPrice(peak)}` : "";
        const text = `TRIGGER  ${this.fmtPrice(line)}  ${away}${trail}`;
        ctx.font = "10px 'OpenMono Kinky', monospace";
        const tw = ctx.measureText(text).width;
        const bw = tw + 12;
        const bh = 16;
        let bx = box.left + 6;
        let by = y - bh - 4;
        if (by < box.top) by = y + 4;
        if (by + bh > box.bottom) by = box.bottom - bh;
        if (bx + bw > box.right - 4) bx = Math.max(box.left + 4, box.right - bw - 4);
        ctx.fillStyle = "rgba(9, 9, 9, 0.88)";
        ctx.fillRect(bx, by, bw, bh);
        ctx.strokeStyle = alert.direction === "ABOVE" ? "rgba(156, 203, 126, 0.45)" : "rgba(255, 66, 88, 0.5)";
        ctx.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
        ctx.fillStyle = "#f2f2f2";
        ctx.fillText(text, bx + 6, by + 11.5);
      }
    }

    drawLive(ctx, box, rows, price, xAt, yAt, colors) {
      if (!rows.length) return;
      const last = rows[rows.length - 1];
      const lx = xAt(rows.length - 1, rows.length);
      const ly = yAt(Number.isFinite(price) ? price : last.price);
      const pulse = reduceMotion() ? 0 : (Math.sin(Date.now() / 280) + 1) / 2;
      ctx.beginPath();
      ctx.fillStyle = colors.glow;
      ctx.arc(lx, ly, 6 + pulse * 2.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.fillStyle = colors.pill;
      ctx.arc(lx, ly, 3.1, 0, Math.PI * 2);
      ctx.fill();

      const label = this.fmtPrice(Number.isFinite(price) ? price : last.price);
      ctx.font = "11px 'OpenMono Kinky', monospace";
      const tw = ctx.measureText(label).width;
      const bw = tw + 12;
      const bh = 18;
      let bx = lx - bw - 8;
      if (bx < box.left) bx = Math.min(box.right - bw, lx + 8);
      let by = ly - bh - 8;
      if (by < box.top) by = ly + 8;
      if (by + bh > box.bottom) by = box.bottom - bh;
      ctx.fillStyle = "rgba(9, 9, 9, 0.9)";
      ctx.fillRect(bx, by, bw, bh);
      ctx.strokeStyle = colors.pill;
      ctx.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
      ctx.fillStyle = "#f2f2f2";
      ctx.fillText(label, bx + 6, by + 13);
    }

    drawHover(ctx, box, rows, xAt, yAt) {
      if (this.state.hover == null || !rows[this.state.hover]) {
        if (this.tip) this.tip.hidden = true;
        return;
      }
      const row = rows[this.state.hover];
      const x = xAt(this.state.hover, rows.length);
      const y = yAt(row.price);
      ctx.strokeStyle = "rgba(255,255,255,0.46)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x + 0.5, box.top);
      ctx.lineTo(x + 0.5, box.bottom);
      ctx.stroke();
      ctx.beginPath();
      ctx.fillStyle = "#f2f2f2";
      ctx.arc(x, y, 3, 0, Math.PI * 2);
      ctx.fill();
      if (this.tip && this.spark) {
        const stamp = new Date(row.at).toLocaleTimeString();
        this.tip.hidden = false;
        this.tip.textContent = `${this.state.symbol}  ${this.fmtPrice(row.price)}  ·  ${stamp}`;
        const rect = this.spark.getBoundingClientRect();
        const tipW = this.tip.offsetWidth || 160;
        const last = rows[rows.length - 1];
        const live = Number.isFinite(this.state.price) ? this.state.price : last.price;
        ctx.font = "11px 'OpenMono Kinky', monospace";
        const pillW = ctx.measureText(this.fmtPrice(live)).width + 12;
        const lx = xAt(rows.length - 1, rows.length);
        let pillLeft = lx - pillW - 8;
        if (pillLeft < box.left) pillLeft = Math.min(box.right - pillW, lx + 8);
        let left = x + 12;
        if (left + tipW > pillLeft - 6) left = x - tipW - 12;
        if (left + tipW > pillLeft - 6) left = pillLeft - tipW - 6;
        left = clamp(left, 8, Math.max(8, rect.width - tipW - 8));
        let top = y - 30;
        if (top < 22) top = Math.min(y + 12, rect.height - 28);
        top = clamp(top, 8, Math.max(8, rect.height - 28));
        this.tip.style.transform = `translate(${left}px, ${top}px)`;
      }
    }

    hoverAt(clientX) {
      const canvas = this.spark;
      const rows = this.state.rows || [];
      if (!canvas || rows.length < 2) return null;
      const rect = canvas.getBoundingClientRect();
      const box = this.plotBox(rect.width, rect.height);
      const x = clientX - rect.left;
      const t = (x - box.left) / Math.max(1, box.right - box.left);
      return clamp(Math.round(t * (rows.length - 1)), 0, rows.length - 1);
    }

    ensureEcgBuf(width) {
      const w = Math.max(1, Math.round(width));
      if (this.ecgBuf && this.ecgW === w) return;
      this.ecgBuf = new Float32Array(w);
      this.ecgW = w;
      this.cursor = 0;
    }

    advanceEcg(dt) {
      const canvas = this.ecg;
      if (!canvas) return;
      const width = canvas.clientWidth || 860;
      this.ensureEcgBuf(width);
      if (reduceMotion()) {
        for (let x = 0; x < this.ecgW; x += 1) {
          const phase = (x / this.ecgW) * 4;
          this.ecgBuf[x] = pqrst(phase) * this.amp;
        }
        this.cursor = this.ecgW - 1;
        return;
      }
      const sweepMs = 3400;
      const px = (this.ecgW / sweepMs) * dt;
      const steps = Math.max(1, Math.round(px));
      for (let i = 0; i < steps; i += 1) {
        this.cursor = (this.cursor + 1) % this.ecgW;
        const samplePhase = this.phase + (i / steps) * ((this.bpm / 60) * (dt / 1000));
        this.ecgBuf[this.cursor] = pqrst(samplePhase) * this.amp;
      }
      if (this.state.tone === "flatline") {
        const decay = Math.exp(-dt / 90);
        for (let i = 0; i < this.ecgW; i += 1) this.ecgBuf[i] *= decay;
      }
    }

    drawEcg(canvas, overlay) {
      if (!canvas) return;
      const { ctx, width, height } = fitCanvas(canvas);
      ctx.clearRect(0, 0, width, height);
      if (!overlay) {
        ctx.fillStyle = "#0d0c0c";
        ctx.fillRect(0, 0, width, height);
        this.drawMmGrid(ctx, width, height);
      }

      if (!overlay) this.ensureEcgBuf(width);
      const mid = height * 0.58;
      const ampPx = overlay ? height * 0.34 : height * 0.36;
      const tone = this.state.tone || "sinus";
      const color = tone === "elevated" ? "#ff6a4a" : tone === "flatline" ? "#ff4258" : "#ff5a6c";
      const gap = overlay ? 22 : 16;
      const sampleAt = (x) => {
        if (!this.ecgBuf || !this.ecgW) return 0;
        const src = Math.round((x / Math.max(1, width - 1)) * (this.ecgW - 1));
        return this.ecgBuf[src] || 0;
      };
      const cursorX = this.ecgW ? (this.cursor / Math.max(1, this.ecgW - 1)) * (width - 1) : 0;

      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.lineWidth = overlay ? 2.3 : 1.45;

      if (reduceMotion()) {
        ctx.beginPath();
        for (let x = 0; x < width; x += 1) {
          const y = mid - sampleAt(x) * ampPx;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = color;
        ctx.stroke();
        return;
      }

      for (let x = 0; x < width - 1; x += 1) {
        const age = (cursorX - x + width) % width;
        const ahead = (x - cursorX + width) % width;
        if (ahead > 0 && ahead < gap) continue;
        const fade = 0.10 + 0.90 * (1 - age / width);
        ctx.strokeStyle = color;
        ctx.globalAlpha = fade;
        ctx.beginPath();
        ctx.moveTo(x, mid - sampleAt(x) * ampPx);
        ctx.lineTo(x + 1, mid - sampleAt(x + 1) * ampPx);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      const cy = mid - sampleAt(cursorX) * ampPx;
      ctx.beginPath();
      ctx.fillStyle = "rgba(255, 90, 108, 0.28)";
      ctx.arc(cursorX, cy, overlay ? 6 : 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.fillStyle = "#fff4f5";
      ctx.arc(cursorX, cy, overlay ? 2.4 : 2.1, 0, Math.PI * 2);
      ctx.fill();
    }

    drawMmGrid(ctx, width, height) {
      const step = 8;
      ctx.lineWidth = 1;
      for (let x = 0; x <= width; x += step) {
        ctx.strokeStyle = x % (step * 5) === 0 ? "rgba(220, 31, 58, 0.045)" : "rgba(255,255,255,0.035)";
        ctx.beginPath();
        ctx.moveTo(x + 0.5, 0);
        ctx.lineTo(x + 0.5, height);
        ctx.stroke();
      }
      for (let y = 0; y <= height; y += step) {
        ctx.strokeStyle = y % (step * 5) === 0 ? "rgba(220, 31, 58, 0.045)" : "rgba(255,255,255,0.035)";
        ctx.beginPath();
        ctx.moveTo(0, y + 0.5);
        ctx.lineTo(width, y + 0.5);
        ctx.stroke();
      }
    }
  }

  window.FlatlineScope = new Scope();
})();
