(() => {
  const SOUNDS = {
    klaxon: "Red Alert Klaxon",
    airraid: "Air-Raid Siren",
    pulse: "High-Pitch Pulse",
    buzzer: "Emergency Buzzer",
  };

  class Siren {
    constructor() {
      this.ctx = null;
      this.master = null;
      this.nodes = [];
      this.timer = null;
      this.kind = "klaxon";
      this.volume = 0.86;
      this.playing = false;
      this.escalate = true;
      this.feedPlaying = false;
    }

    names() {
      return SOUNDS;
    }

    async unlock() {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) throw new Error("Web Audio is unavailable");
      if (!this.ctx) this.ctx = new Ctx();
      if (this.ctx.state !== "running") await this.ctx.resume();
      const buffer = this.ctx.createBuffer(1, 1, 22050);
      const src = this.ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(this.ctx.destination);
      src.start(0);
      if (!this.master) {
        this.master = this.ctx.createGain();
        this.master.connect(this.ctx.destination);
      }
      this.master.gain.value = this.volume;
    }

    setVolume(value) {
      this.volume = Math.max(0, Math.min(1, Number(value) || 0));
      if (this.master && !this.playing) this.master.gain.value = this.volume;
    }

    setEscalate(on) {
      this.escalate = Boolean(on);
    }

    setKind(kind) {
      this.kind = SOUNDS[kind] ? kind : "klaxon";
      if (this.playing) {
        this.stop();
        this.start(this.kind);
      }
    }

    stop() {
      this.playing = false;
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
      for (const node of this.nodes) {
        try {
          node.stop?.();
        } catch {
          /* already stopped */
        }
        try {
          node.disconnect?.();
        } catch {
          /* already gone */
        }
      }
      this.nodes = [];
    }

    start(kind = this.kind) {
      if (!this.ctx || !this.master) return;
      this.stop();
      this.playing = true;
      this.kind = kind;
      const now = this.ctx.currentTime;
      this.master.gain.cancelScheduledValues(now);
      if (this.escalate) {
        this.master.gain.setValueAtTime(Math.max(0.35, this.volume * 0.38), now);
        this.master.gain.linearRampToValueAtTime(this.volume, now + 22);
      } else {
        this.master.gain.setValueAtTime(this.volume, now);
      }
      if (kind === "airraid") this.airraid();
      else if (kind === "pulse") this.pulse();
      else if (kind === "buzzer") this.buzzer();
      else this.klaxon();
      try {
        if (navigator.vibrate && navigator.userActivation?.isActive) {
          navigator.vibrate([400, 120, 400, 120, 800]);
        }
      } catch {
        /* vibration needs a user gesture in some browsers */
      }
    }

    osc(type, freq) {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = type;
      osc.frequency.value = freq;
      gain.gain.value = 0.0001;
      osc.connect(gain);
      gain.connect(this.master);
      osc.start();
      this.nodes.push(osc, gain);
      return { osc, gain };
    }

    klaxon() {
      const a = this.osc("square", 440);
      const b = this.osc("square", 620);
      let high = false;
      const tick = () => {
        if (!this.playing) return;
        high = !high;
        const now = this.ctx.currentTime;
        a.gain.gain.setTargetAtTime(high ? 0.0001 : 0.55, now, 0.02);
        b.gain.gain.setTargetAtTime(high ? 0.55 : 0.0001, now, 0.02);
      };
      tick();
      this.timer = setInterval(tick, 280);
    }

    airraid() {
      const voice = this.osc("sawtooth", 320);
      voice.gain.gain.value = 0.42;
      const sweep = () => {
        if (!this.playing) return;
        const now = this.ctx.currentTime;
        voice.osc.frequency.cancelScheduledValues(now);
        voice.osc.frequency.setValueAtTime(280, now);
        voice.osc.frequency.linearRampToValueAtTime(920, now + 1.4);
        voice.osc.frequency.linearRampToValueAtTime(280, now + 2.8);
      };
      sweep();
      this.timer = setInterval(sweep, 2800);
    }

    pulse() {
      const voice = this.osc("square", 1280);
      let on = false;
      const tick = () => {
        if (!this.playing) return;
        on = !on;
        voice.gain.gain.setTargetAtTime(on ? 0.5 : 0.0001, this.ctx.currentTime, 0.005);
      };
      tick();
      this.timer = setInterval(tick, 90);
    }

    async warningChime() {
      await this.unlock();
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = 520;
      gain.gain.value = 0.0001;
      osc.connect(gain);
      gain.connect(this.ctx.destination);
      const now = this.ctx.currentTime;
      gain.gain.exponentialRampToValueAtTime(0.05, now + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.45);
      osc.start(now);
      osc.stop(now + 0.48);
    }

    async feedLost() {
      await this.unlock();
      if (this.feedPlaying) return;
      this.feedPlaying = true;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = "square";
      osc.frequency.value = 740;
      gain.gain.value = 0.0001;
      osc.connect(gain);
      gain.connect(this.ctx.destination);
      const now = this.ctx.currentTime;
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.12, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.18);
      gain.gain.exponentialRampToValueAtTime(0.12, now + 0.28);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.46);
      osc.start(now);
      osc.stop(now + 0.5);
      setTimeout(() => {
        this.feedPlaying = false;
      }, 900);
    }

    buzzer() {
      const a = this.osc("square", 164);
      const b = this.osc("sawtooth", 171);
      a.gain.gain.value = 0.38;
      b.gain.gain.value = 0.22;
    }
  }

  window.FlatlineSiren = Siren;
})();
