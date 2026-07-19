/**
 * 输入系统 —— 键盘状态 + 单帧按键事件。
 * 对应移植工程中的 InputManager（Unity 旧输入轴 → 原生 KeyboardEvent）。
 */
export class Input {
  private down = new Set<string>();
  private pressed = new Set<string>();
  private enabled = false;

  constructor() {
    window.addEventListener('keydown', (e) => {
      if (!this.enabled) return;
      if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) {
        e.preventDefault();
      }
      if (!e.repeat) {
        this.down.add(e.code);
        this.pressed.add(e.code);
      }
    });
    window.addEventListener('keyup', (e) => this.down.delete(e.code));
    window.addEventListener('blur', () => this.down.clear());
  }

  /** 开始界面关闭后才接收游戏按键，避免 Enter/Space 误触发。 */
  setEnabled(v: boolean): void {
    this.enabled = v;
    if (!v) this.down.clear();
  }

  isDown(...codes: string[]): boolean {
    return codes.some((c) => this.down.has(c));
  }

  /** 每帧最多消费一次“刚按下”事件。 */
  consumePressed(...codes: string[]): boolean {
    for (const c of codes) {
      if (this.pressed.has(c)) {
        this.pressed.delete(c);
        return true;
      }
    }
    return false;
  }

  /** 主循环末尾调用，清空本帧 pressed。 */
  lateUpdate(): void {
    this.pressed.clear();
  }

  /** 前进轴 -1..1 */
  get moveAxis(): number {
    const f = this.isDown('KeyW', 'ArrowUp') ? 1 : 0;
    const b = this.isDown('KeyS', 'ArrowDown') ? 1 : 0;
    return f - b;
  }

  /** 转向轴 -1(左)..1(右) */
  get turnAxis(): number {
    const l = this.isDown('KeyA', 'ArrowLeft') ? 1 : 0;
    const r = this.isDown('KeyD', 'ArrowRight') ? 1 : 0;
    return r - l;
  }

  get galloping(): boolean {
    return this.isDown('ShiftLeft', 'ShiftRight');
  }

  get interactHeld(): boolean {
    return this.isDown('KeyE');
  }
}
