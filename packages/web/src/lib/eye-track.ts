/** Lightweight shared cursor tracker for floating Grok-bot avatars (~0% idle CPU). */

interface TrackState {
  curX: number;
  curY: number;
  curTilt: number;
  rect?: DOMRect;
  rectTs: number;
}

const entries = new Map<SVGSVGElement, TrackState>();
let pointerX = 0;
let pointerY = 0;
let active = false;
let rafId = 0;
let idleTimer: number | null = null;
let listening = false;

function schedule() {
  if (!rafId && entries.size > 0 && typeof window !== 'undefined') {
    rafId = window.requestAnimationFrame(tick);
  }
}

function resetValues(el: SVGSVGElement) {
  el.style.setProperty('--eye-x', '0px');
  el.style.setProperty('--eye-y', '0px');
  el.style.setProperty('--bot-tilt', '0deg');
}

function tick(now: number) {
  rafId = 0;
  let moving = false;
  const vh = typeof window !== 'undefined' ? (window.innerHeight || 900) : 900;

  for (const [el, state] of entries) {
    if (active) {
      if (!state.rect || now - state.rectTs > 120) {
        state.rect = el.getBoundingClientRect();
        state.rectTs = now;
      }
    }

    let tx = 0;
    let ty = 0;
    let tTilt = 0;

    if (active && state.rect && state.rect.width >= 20 && state.rect.bottom >= -40 && state.rect.top <= vh + 40) {
      const cx = state.rect.left + state.rect.width * 0.5;
      const cy = state.rect.top + state.rect.height * 0.5;
      const dx = pointerX - cx;
      const dy = pointerY - cy;
      const dist = Math.hypot(dx, dy);
      const strength = dist > 1 ? Math.min(1, dist / (dist + 85)) : 0;
      const nx = dist > 0 ? dx / dist : 0;
      const ny = dist > 0 ? dy / dist : 0;
      tx = nx * 3.8 * strength;
      ty = ny * 2.8 * strength;
      tTilt = nx * 4.2 * strength;
    }

    state.curX += (tx - state.curX) * 0.18;
    state.curY += (ty - state.curY) * 0.18;
    state.curTilt += (tTilt - state.curTilt) * 0.18;

    if (
      Math.abs(tx - state.curX) > 0.03 ||
      Math.abs(ty - state.curY) > 0.03 ||
      Math.abs(tTilt - state.curTilt) > 0.03
    ) {
      moving = true;
    } else {
      state.curX = tx;
      state.curY = ty;
      state.curTilt = tTilt;
    }

    el.style.setProperty('--eye-x', `${state.curX.toFixed(2)}px`);
    el.style.setProperty('--eye-y', `${state.curY.toFixed(2)}px`);
    el.style.setProperty('--bot-tilt', `${state.curTilt.toFixed(2)}deg`);
  }

  if (moving) schedule();
}

function onPointerMove(event: PointerEvent) {
  pointerX = event.clientX;
  pointerY = event.clientY;
  active = true;
  if (idleTimer !== null) window.clearTimeout(idleTimer);
  idleTimer = window.setTimeout(() => {
    active = false;
    idleTimer = null;
    schedule();
  }, 3500);
  schedule();
}

function onPointerLeave() {
  active = false;
  if (idleTimer !== null) {
    window.clearTimeout(idleTimer);
    idleTimer = null;
  }
  schedule();
}

function attach() {
  if (listening || typeof window === 'undefined') return;
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  window.addEventListener('pointerleave', onPointerLeave, { passive: true });
  listening = true;
}

function detach() {
  if (!listening || typeof window === 'undefined') return;
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerleave', onPointerLeave);
  listening = false;
  if (idleTimer !== null) {
    window.clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (rafId) {
    window.cancelAnimationFrame(rafId);
    rafId = 0;
  }
}

export function registerBotEyeTrack(el: SVGSVGElement): () => void {
  if (typeof window === 'undefined') return () => {};
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    resetValues(el);
    return () => {};
  }
  entries.set(el, { curX: 0, curY: 0, curTilt: 0, rectTs: 0 });
  attach();
  return () => {
    entries.delete(el);
    if (entries.size === 0) detach();
  };
}
