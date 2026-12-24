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
