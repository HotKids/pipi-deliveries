import { gatewayCredentialForLocalCache } from "./credentials";
import { postGateway, transientGatewayFailure } from "./gateway";
import { savedKeyActivatedElsewhere } from "./scripting-activation";
import type { TaxiCapture } from "./taxi-capture";
import type { TakeoutHint } from "./takeout-capture";

export function captureGeneration(): number | null {
  const credential = gatewayCredentialForLocalCache();
  return credential && !credential.rejected && !savedKeyActivatedElsewhere() ? credential.generation : null;
}

export type CaptureResult = "accepted" | "no_subscriber" | "no_match" | "failed" | "cancelled";

export async function submitCapture(
  input: TakeoutHint | TaxiCapture, sentAt: number, generation: number, isCurrent: () => boolean, deadline: number,
): Promise<CaptureResult> {
  const deadlineAtMs = Math.min(deadline, Date.now() + 6_000);
  const current = () => isCurrent() && generation === captureGeneration();
  const taxi = "action" in input;
  const route = taxi ? "/api/taxi/capture" : "/api/takeout/capture";
  const eventId = UUID.string().toLowerCase();
  const payload = taxi ? { eventId, ...input } : { eventId, sentAt, ...input };
  // A lost acknowledgement must not cause the same capture to be delivered twice.
  for (let attempt = 0; attempt < 2 && Date.now() < deadlineAtMs; attempt++) {
    if (!current()) return "cancelled";
    try {
      const response = await postGateway(route, payload, {
        deadlineAtMs, timeoutMs: 3_000,
        beforeQuery: () => {
          if (!current()) throw new Error("Capture cancelled");
        },
      });
      if (!current()) return "cancelled";
      if (response.ok !== true) return "failed";
      if (response.result === "accepted") return "accepted";
      const empty = taxi ? "no_match" : "no_subscriber";
      return response.result === empty ? empty : "failed";
    } catch (error) {
      if (!transientGatewayFailure(error)) return "failed";
    }
  }
  return "failed";
}
