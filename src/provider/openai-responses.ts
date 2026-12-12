import type { ModelAttempt } from "./index.ts";

const BASE_URL = "https://api.openai.com/v1";
const MODEL = "gpt-6.2-sol";
const REASONING_EFFORT = "medium";

const MAX_OUTPUT_TOKENS: number | undefined = undefined;

export function createOpenAIAttempt(apiKey: string): ModelAttempt { throw new Error("not built yet"); }
