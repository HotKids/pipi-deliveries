// Optional animation wrappers that safely no-op inside Node unit tests
// where Scripting's global Animation/withAnimation bindings are absent.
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
