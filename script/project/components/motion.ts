// Optional animation wrappers that safely no-op inside Node unit tests
// where Scripting's global Animation/Transition/withAnimation bindings are absent.
export function animateSmooth(duration: number, work: () => void): void {
  if (typeof withAnimation === "function" && typeof Animation?.smooth === "function") {
    withAnimation(Animation.smooth({ duration }), work);
    return;
  }
  work();
}

export function animateSpring(duration: number, bounce: number, work: () => void): void {
  if (typeof withAnimation === "function" && typeof Animation?.spring === "function") {
    withAnimation(Animation.spring({ duration, bounce }), work);
    return;
  }
  work();
}

export function scaleOpacityTransition(scale = 0.94): any {
  if (typeof Transition?.scale === "function" && typeof Transition?.opacity === "function") {
    return Transition.scale(scale).combined(Transition.opacity());
  }
  return undefined;
}
