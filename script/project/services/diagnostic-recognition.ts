import { asPlainObject } from "./value-guards";

export const RECOGNITION_COUNTS = [
  "imageWidth", "imageHeight", "imageBytes", "requestBytes", "promptChars", "providerProcessingMs",
  "inputTokens", "cachedTokens", "outputTokens", "reasoningTokens",
] as const;
export const RECOGNITION_OPTIONS = {
  onlineFormat: ["json", "json_schema"],
  reasoningEffort: ["none", "low"],
  serviceTier: ["default", "auto", "flex", "priority", "scale", "ultrafast"],
} as const;

type Options = typeof RECOGNITION_OPTIONS;
type Metrics = Partial<Record<typeof RECOGNITION_COUNTS[number], number>> &
  { -readonly [K in keyof Options]?: Options[K][number] };

export function metricCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647
    ? value : undefined;
}

export function recordProviderUsage(out: Metrics, root: Record<string, unknown>, protocol: string) {
  const tier = root.service_tier;
  out.serviceTier = RECOGNITION_OPTIONS.serviceTier.find(value => value === tier);
  const usage = asPlainObject(protocol === "gemini" ? root.usageMetadata : root.usage);
  const gemini = protocol === "gemini";
  const chat = protocol === "chat_completions";
  out.inputTokens = metricCount(gemini ? usage.promptTokenCount : chat ? usage.prompt_tokens : usage.input_tokens);
  out.cachedTokens = metricCount(gemini ? usage.cachedContentTokenCount :
    asPlainObject(chat ? usage.prompt_tokens_details : usage.input_tokens_details).cached_tokens);
  out.outputTokens = metricCount(gemini ? usage.candidatesTokenCount : chat ? usage.completion_tokens : usage.output_tokens);
  out.reasoningTokens = metricCount(gemini ? usage.thoughtsTokenCount :
    asPlainObject(chat ? usage.completion_tokens_details : usage.output_tokens_details).reasoning_tokens);
}

export type RecognitionDetails = Metrics & {
  /**
   * recognition.online.*: the configured provider, protocol and model name, like Pipi (owner 2026-11-21: 记上（推荐）;
   * the model name is the owner's own configuration). Closed enums; a model name outside 1–64 letters, digits,
   * `.`, `_` or `-` is left out.
   */
  onlineProvider?: "openai" | "gemini" | "compatible";
  onlineProtocol?: "responses" | "chat_completions" | "gemini";
  onlineModel?: string;
};

export const ONLINE_PROVIDERS = new Set(["openai", "gemini", "compatible"]);
export const ONLINE_PROTOCOLS = new Set(["responses", "chat_completions", "gemini"]);
export const ONLINE_MODEL = /^[A-Za-z0-9._-]{1,64}$/;
