/**
 * Plugging any LLM into the recovery agent. The agent asks for one JSON action
 * per step; you supply a function that sends a system + user prompt to your
 * model and returns its reply (parsed JSON or raw text).
 *
 * The model is optional and never trusted with the dangerous parts: the
 * guardrails (only download discovered URLs, only adopt DOIs a real title
 * search returned with a matching title) live in the loop, below the model.
 * If `complete` throws, the loop falls back to the deterministic planner.
 */
import {
  ACTION_SCHEMA,
  RECOVER_SYSTEM,
  jsonInstructionRecover,
  normalizeAction,
  type BrainAction,
  type RecoverBrain,
} from "./recover.js";

export interface CompletionRequest {
  /** The agent's instructions, including the JSON reply format. */
  system: string;
  /** The citation, the history so far, and the latest search hits. */
  user: string;
  /** A strict JSON schema for the reply, for providers with structured output. */
  schema: typeof ACTION_SCHEMA;
}

/** Your model call. Return the parsed object, or the raw reply text. */
export type Complete = (req: CompletionRequest) => Promise<unknown>;

function parseReply(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const text = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("The model did not reply with JSON.");
  return JSON.parse(text.slice(start, end + 1));
}

/** Wrap your model call as a brain for `recoverStudy` / `retrievePdfs`. */
export function makeRecoverBrain(complete: Complete): RecoverBrain {
  const system = RECOVER_SYSTEM + jsonInstructionRecover();
  return async (scratchpad: string): Promise<BrainAction> =>
    normalizeAction(parseReply(await complete({ system, user: scratchpad, schema: ACTION_SCHEMA })));
}
