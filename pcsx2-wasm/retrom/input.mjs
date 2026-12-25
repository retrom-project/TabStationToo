// SPDX-License-Identifier: GPL-3.0-or-later

// DualShock 2 input names as defined by pcsx2web_pad_input() in pcsx2-wasm/Main.cpp.
export const PAD_INPUT_NAMES = [
  'Up', 'Right', 'Down', 'Left',
  'Triangle', 'Circle', 'Cross', 'Square',
  'Select', 'Start', 'L1', 'L2', 'R1', 'R2', 'L3', 'R3', 'Analog',
  'LUp', 'LRight', 'LDown', 'LLeft',
  'RUp', 'RRight', 'RDown', 'RLeft',
];

// W3C Standard Gamepad button index -> single DualShock 2 input name (strictly 1:1).
export const STANDARD_BUTTON_TO_DS2 = [
  'Cross',    // 0: Bottom face (A / Cross)
  'Circle',   // 1: Right face (B / Circle)
  'Square',   // 2: Left face (X / Square)
  'Triangle', // 3: Top face (Y / Triangle)
  'L1',       // 4: Left bumper
  'R1',       // 5: Right bumper
  'L2',       // 6: Left trigger (analog value)
  'R2',       // 7: Right trigger (analog value)
  'Select',   // 8: Back / Select
  'Start',    // 9: Start
  'L3',       // 10: Left stick press
  'R3',       // 11: Right stick press
  'Up',       // 12: D-pad up
  'Down',     // 13: D-pad down
  'Left',     // 14: D-pad left
  'Right',    // 15: D-pad right
];

// Keyboard fallback on Port 1 (non-overlapping with Escape/Tab host shortcuts).
export const KEYBOARD_TO_DS2 = {
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  KeyZ: 'Cross',
  KeyX: 'Circle',
  KeyA: 'Square',
  KeyS: 'Triangle',
  Enter: 'Start',
  NumpadEnter: 'Start',
  Backspace: 'Select',
  KeyQ: 'L1',
  KeyW: 'R1',
  Digit1: 'L2',
  Digit2: 'R2',
  KeyC: 'L3',
  KeyV: 'R3',
  KeyI: 'LUp',
  KeyK: 'LDown',
  KeyJ: 'LLeft',
  KeyL: 'LRight',
};

const STICK_DEADZONE = 0.15;

export function sampleStandardGamepad(pad) {
  const values = Object.create(null);
  for (const name of PAD_INPUT_NAMES) {
    values[name] = 0;
  }
  if (!pad) {
    return values;
  }
  for (let i = 0; i < STANDARD_BUTTON_TO_DS2.length; i++) {
    const button = pad.buttons?.[i];
    if (!button) {
      continue;
    }
    const name = STANDARD_BUTTON_TO_DS2[i];
    if (name === 'L2' || name === 'R2') {
      const v = typeof button.value === 'number' && Number.isFinite(button.value) ? button.value : (button.pressed ? 1 : 0);
      values[name] = Math.max(0, Math.min(1, v > 0.05 ? v : (button.pressed ? 1 : 0)));
    } else {
      values[name] = button.pressed ? 1 : 0;
    }
  }
  const axis = (index) => {
    const raw = pad.axes?.[index] ?? 0;
    if (!Number.isFinite(raw) || Math.abs(raw) < STICK_DEADZONE) {
      return 0;
    }
    return Math.max(-1, Math.min(1, raw));
  };
  const lx = axis(0), ly = axis(1), rx = axis(2), ry = axis(3);
  values.LLeft = lx < 0 ? -lx : 0;
  values.LRight = lx > 0 ? lx : 0;
  values.LUp = ly < 0 ? -ly : 0;
  values.LDown = ly > 0 ? ly : 0;
  values.RLeft = rx < 0 ? -rx : 0;
  values.RRight = rx > 0 ? rx : 0;
  values.RUp = ry < 0 ? -ry : 0;
  values.RDown = ry > 0 ? ry : 0;
  return values;
}

export function bindInput(module, canvas, win, onGesture) {
  const inputIds = new Map();
  for (const name of PAD_INPUT_NAMES) {
    const id = module.ccall('pcsx2web_pad_input', 'number', ['string'], [name]);
    if (id >= 0) {
      inputIds.set(name, id);
    }
  }
  if (inputIds.size < STANDARD_BUTTON_TO_DS2.length) {
    throw Error('PCSX2_INPUT_INIT_FAILED');
  }

  let stopped = false;
  let paused = false;
  let focused = true;
  let rafId = 0;
  const pressedKeys = new Set();
  const lastSent = [new Map(), new Map()];

  const sendIfChanged = (port, name, value) => {
    const id = inputIds.get(name);
    if (id === undefined) {
      return;
    }
    const clamped = Math.max(0, Math.min(1, value));
    if (lastSent[port].get(name) === clamped) {
      return;
    }
    if (module._pcsx2web_pad(port, id, clamped) === 1) {
      lastSent[port].set(name, clamped);
    }
  };

  const releaseAll = () => {
    pressedKeys.clear();
    for (let port = 0; port < 2; port++) {
      for (const name of inputIds.keys()) {
        sendIfChanged(port, name, 0);
      }
    }
  };

  const tick = () => {
    if (stopped) {
      return;
    }
    const active = !paused && focused && !win.document.hidden;
    const pads = active
      ? [...(win.navigator.getGamepads?.() ?? [])].filter((pad) => pad?.connected && pad.mapping === 'standard').slice(0, 2)
      : [];

    for (let port = 0; port < 2; port++) {
      const values = sampleStandardGamepad(active ? pads[port] ?? null : null);
      if (port === 0 && active) {
        for (const code of pressedKeys) {
          const target = KEYBOARD_TO_DS2[code];
          if (target) {
            values[target] = 1;
          }
        }
      }
      for (const name of inputIds.keys()) {
        const val = values[name] ?? 0;
        if (active && val > 0 && (lastSent[port].get(name) ?? 0) === 0) {
          onGesture?.();
        }
        sendIfChanged(port, name, val);
      }
    }
    rafId = win.requestAnimationFrame(tick);
  };

  const onKeyDown = (event) => {
    onGesture?.();
    focused = true;
    if (stopped || paused || event.ctrlKey || event.altKey || event.metaKey) {
      return;
    }
    if (Object.hasOwn(KEYBOARD_TO_DS2, event.code)) {
      pressedKeys.add(event.code);
      event.preventDefault();
    }
  };
  const onKeyUp = (event) => {
    if (Object.hasOwn(KEYBOARD_TO_DS2, event.code)) {
      pressedKeys.delete(event.code);
      event.preventDefault();
    }
  };
  const onPointerDown = () => {
    onGesture?.();
    focused = true;
    canvas.focus();
  };
  const onBlur = () => {
    focused = false;
    releaseAll();
  };
  const onFocus = () => {
    focused = true;
  };
  const onVisibilityChange = () => {
    if (win.document.hidden) {
      releaseAll();
    }
  };

  canvas.addEventListener('pointerdown', onPointerDown);
  win.addEventListener('keydown', onKeyDown);
  win.addEventListener('keyup', onKeyUp);
  win.addEventListener('blur', onBlur);
  win.addEventListener('focus', onFocus);
  win.document.addEventListener('visibilitychange', onVisibilityChange);
  tick();

  return {
    pause() {
      paused = true;
      releaseAll();
    },
    resume() {
      paused = false;
    },
    stop() {
      stopped = true;
      win.cancelAnimationFrame(rafId);
      releaseAll();
      canvas.removeEventListener('pointerdown', onPointerDown);
      win.removeEventListener('keydown', onKeyDown);
      win.removeEventListener('keyup', onKeyUp);
      win.removeEventListener('blur', onBlur);
      win.removeEventListener('focus', onFocus);
      win.document.removeEventListener('visibilitychange', onVisibilityChange);
    },
  };
}
