/**
 * 音效系统 —— 纯 WebAudio 程序化合成，零音频资源文件。
 * 对应移植工程中的 AudioSource 池；首次用户手势后初始化（浏览器自动播放策略）。
 */
export class SoundFX {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private muted = false;

  /** 必须在用户手势回调中调用。 */
  init(): void {
    if (this.ctx) return;
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    this.ctx = new AC();
    this.master = this.ctx.createGain();
    this.master.gain.value = 0.5;
    this.master.connect(this.ctx.destination);
    this.startAmbience();
  }

  setMuted(m: boolean): void {
    this.muted = m;
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(m ? 0 : 0.5, this.ctx.currentTime, 0.05);
    }
  }

  get isMuted(): boolean {
    return this.muted;
  }

  private tone(freq: number, dur: number, type: OscillatorType, vol: number, delay = 0, glideTo?: number): void {
    if (!this.ctx || !this.master || this.muted) return;
    const t0 = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    if (glideTo !== undefined) osc.frequency.exponentialRampToValueAtTime(glideTo, t0 + dur);
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(vol, t0 + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g).connect(this.master);
    osc.start(t0);
    osc.stop(t0 + dur + 0.05);
  }

  /** 环境风声：循环滤波噪声。 */
  private startAmbience(): void {
    if (!this.ctx || !this.master) return;
    const len = this.ctx.sampleRate * 2;
    const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const lp = this.ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 320;
    const g = this.ctx.createGain();
    g.gain.value = 0.045;
    // 风势起伏 LFO
    const lfo = this.ctx.createOscillator();
    lfo.frequency.value = 0.13;
    const lfoGain = this.ctx.createGain();
    lfoGain.gain.value = 0.02;
    lfo.connect(lfoGain).connect(g.gain);
    src.connect(lp).connect(g).connect(this.master);
    src.start();
    lfo.start();
  }

  pickup(): void {
    this.tone(880, 0.14, 'sine', 0.22);
    this.tone(1320, 0.18, 'sine', 0.18, 0.07);
    this.tone(1760, 0.22, 'triangle', 0.12, 0.14);
  }

  shrineLit(): void {
    this.tone(523, 0.5, 'sine', 0.2);
    this.tone(659, 0.5, 'sine', 0.18, 0.1);
    this.tone(784, 0.7, 'sine', 0.18, 0.2);
    this.tone(1046, 0.9, 'triangle', 0.14, 0.3);
  }

  purifyTick(p: number): void {
    this.tone(300 + p * 500, 0.08, 'sine', 0.06);
  }

  purified(): void {
    this.tone(392, 0.3, 'triangle', 0.2);
    this.tone(587, 0.35, 'triangle', 0.18, 0.08);
    this.tone(880, 0.5, 'sine', 0.16, 0.16);
  }

  denied(): void {
    this.tone(220, 0.18, 'square', 0.08, 0, 180);
  }

  jump(): void {
    this.tone(260, 0.16, 'sine', 0.1, 0, 420);
  }

  land(): void {
    this.tone(140, 0.12, 'sine', 0.14, 0, 90);
  }

  uiClick(): void {
    this.tone(660, 0.07, 'sine', 0.1);
  }

  victory(): void {
    const seq = [523, 659, 784, 1046, 784, 1046, 1318];
    seq.forEach((f, i) => this.tone(f, 0.42, i % 2 ? 'sine' : 'triangle', 0.2, i * 0.16));
    this.tone(262, 2.2, 'sine', 0.12, 0.2);
  }
}
