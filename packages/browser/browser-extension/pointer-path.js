// Both channels use this curve. Its normalized samples let the page start
// from its actual rendered position without asking the native input to wait.
export const pointerMotion = Object.freeze({
  samples: Array.from({ length: 29 }, (_, index) => {
    const progress = index / 28;
    return [progress * progress * (3 - 2 * progress), Math.sin(Math.PI * progress)];
  }),
  minDurationMs: 110,
  maxDurationMs: 420,
  maxBend: 18,
});

export function humanPointerPath(from, to, maxSteps = 28) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  if (distance < 12) return [{ x: to.x, y: to.y, delayMs: 0 }];
  const steps = Math.min(maxSteps, Math.max(3, Math.ceil(distance / 28)));
  const durationMs = Math.min(pointerMotion.maxDurationMs,
    Math.max(pointerMotion.minDurationMs, 85 + distance * 0.35));
  const bend = Math.min(pointerMotion.maxBend, distance * 0.08) *
    (Math.sin(from.x * 0.013 + to.y * 0.017) < 0 ? -1 : 1);
  return Array.from({ length: steps }, (_, index) => {
    const progress = (index + 1) / steps;
    const ease = progress * progress * (3 - 2 * progress);
    const arc = Math.sin(Math.PI * progress) * bend;
    return {
      x: index === steps - 1 ? to.x : from.x + dx * ease - (dy / distance) * arc,
      y: index === steps - 1 ? to.y : from.y + dy * ease + (dx / distance) * arc,
      delayMs: index === steps - 1 ? 0 : durationMs / steps,
    };
  });
}
