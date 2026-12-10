/**
 * Puts a skeleton's pulses in step with one already on screen, such as the header's placeholder,
 * so a skeleton that takes over from another (the route's, as its page mounts) pulses on rather
 * than restarting, which reads as a blink. Pass it as the skeleton root's ref. With no pulse on
 * screen, under reduced motion (no pulse runs) or without the Web Animations API (jsdom), it
 * changes nothing.
 *
 * @param node - The skeleton's root, once mounted.
 */
export function joinSkeletonPulse(node: HTMLElement | null): void {
  if (node === null || typeof node.getAnimations !== "function") return;
  const own = new Set(node.getAnimations({ subtree: true }).filter(isPulse));
  if (own.size === 0) return;
  const start = document
    .getAnimations()
    .find((animation) => isPulse(animation) && !own.has(animation))?.startTime;
  if (start === null || start === undefined) return;
  for (const animation of own) animation.startTime = start;
}

/** Tailwind's `animate-pulse`, the one loop `SkeletonBlock` runs. */
function isPulse(animation: Animation): boolean {
  return "animationName" in animation && animation.animationName === "pulse";
}
