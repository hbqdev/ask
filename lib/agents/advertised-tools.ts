// Offers the model a step's tool list without making the SDK refuse other calls.

import type { LanguageModelV3 } from '@ai-sdk/provider'
import { wrapLanguageModel } from 'ai'

import type { AnswerDeadlineOverrides } from './answer-deadline'

/**
 * Hide tools from the model WITHOUT making the SDK refuse them.
 *
 * Since ai 6.0.231 `activeTools` is enforced by the SDK: a call to a tool
 * outside the step's list never reaches our tools map and becomes a
 * `tool-error` ("Model tried to call unavailable tool ..."). Models do call
 * tools they are no longer offered (lib/agents/search-cap.ts), and that error
 * is wrong twice: the user sees a failed row where nothing failed, live and in
 * the saved message, and the model loses our refusal's instruction to answer
 * now.
 *
 * So the researcher does not pass `activeTools` to the SDK. Each step's list
 * is applied to the provider call instead (advertiseOnly): the model is
 * offered exactly the same tools, and a call it makes anyway is resolved
 * against the full tools map. What such a call does is decided by our own
 * `execute`: the round cap (lib/tools/search.ts) and enforceAnswerDeadline
 * refuse it quietly, and stable-knowledge's unadvertised `search` runs.
 *
 * This is therefore ADVERTISING, not enforcement. To block a tool, refuse in
 * its `execute` or leave it out of the map.
 */
export function advertiseOnly(
  model: LanguageModelV3,
  toolNames: readonly string[]
): LanguageModelV3 {
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: 'v3',
      transformParams: async ({ params }) =>
        params.tools
          ? {
              ...params,
              tools: params.tools.filter(t => toolNames.includes(t.name))
            }
          : params
    }
  })
}

export function isLanguageModelV3(model: unknown): model is LanguageModelV3 {
  return (
    typeof model === 'object' &&
    model !== null &&
    (model as { specificationVersion?: string }).specificationVersion === 'v3'
  )
}

/**
 * Turn a step's `activeTools` (its own, else the mode's list) into a wrapped
 * step model. A model that is not a v3 object cannot be wrapped and keeps
 * `activeTools`, i.e. the SDK's own refusal; getModel never returns one.
 */
export function withAdvertisedTools(
  step: AnswerDeadlineOverrides & { model?: unknown },
  {
    model,
    defaultActiveTools
  }: {
    /** The turn's model, used when the step does not set its own. */
    model: unknown
    defaultActiveTools: readonly string[]
  }
): AnswerDeadlineOverrides & { model?: unknown } {
  const { activeTools = [...defaultActiveTools], ...rest } = step
  const stepModel = step.model ?? model
  return isLanguageModelV3(stepModel)
    ? { ...rest, model: advertiseOnly(stepModel, activeTools) }
    : { ...rest, activeTools }
}

/**
 * What the model is told when it calls a tool it was not offered, on a step
 * where its research may still go on (else ANSWER_NOW_TOOL_NOTICE).
 */
export const NOT_OFFERED_TOOL_NOTICE =
  'This tool is not available, so the call was not run and the user saw nothing. Do not call it again and do NOT mention it. Continue with the tools you do have, or answer directly; if the request is ambiguous, answer its most likely reading and state that assumption in one short clause.'

/** `notOffered` is what the UI hides the call by (isRefusedQuestion). */
export function notOfferedResult() {
  return {
    state: 'complete',
    results: [],
    notOffered: true,
    notice: NOT_OFFERED_TOOL_NOTICE
  }
}

/**
 * Refuse a client-side tool (one with no `execute`) on steps that do not offer
 * it. The SDK ends the turn on a call that gets no result: right for a
 * question put to the user, an empty answer for a call the model should not
 * have made.
 *
 * `execute` is a getter because the SDK takes its PRESENCE as "runs on the
 * server" and reads it per call. While the tool is offered it is undefined, so
 * the call is handled exactly as without this wrapper; an `execute` that
 * returned undefined would instead count as a result and the turn would go on
 * without the user. Copying the returned tool (`{ ...t }`) freezes the getter,
 * so wrap last. `isOffered` must not change within a step.
 */
export function refuseUnlessOffered<T extends object>(
  clientTool: T,
  isOffered: () => boolean,
  refuse: (input: unknown) => unknown
): T {
  return {
    ...clientTool,
    get execute() {
      return isOffered() ? undefined : async (input: unknown) => refuse(input)
    }
  }
}
