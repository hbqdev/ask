import { generateText, stepCountIs, tool } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { withAdvertisedTools } from '../advertised-tools'
import {
  ANSWER_DEADLINE_MS,
  ANSWER_NOW_NOTE,
  ANSWER_NOW_TOOL_NOTICE,
  answerNowOverrides,
  answerNowResult,
  applyAnswerDeadline,
  enforceAnswerDeadline
} from '../answer-deadline'

const SYS = 'BASE PROMPT WITH CITATION RULES'

// Measured on 80 balanced-mode turns: two ran to route.ts's 300s ceiling at
// 17-18 steps and persisted NOTHING, and four more landed between 245s and
// 276s. maxSteps is a step budget with no awareness of the clock, so a turn
// that searches 17 times runs out of wall time long before it runs out of
// steps — and the route's abort saves nothing at all.
describe('applyAnswerDeadline', () => {
  it('leaves a turn alone while it still has time', () => {
    expect(
      applyAnswerDeadline({}, { elapsedMs: 30_000, systemPrompt: SYS })
    ).toEqual({})
    expect(
      applyAnswerDeadline(
        {},
        { elapsedMs: ANSWER_DEADLINE_MS - 1, systemPrompt: SYS }
      )
    ).toEqual({})
  })

  it('removes the tools once the deadline passes', () => {
    const out = applyAnswerDeadline<{ activeTools?: string[] }>(
      {},
      { elapsedMs: ANSWER_DEADLINE_MS, systemPrompt: SYS }
    )
    expect(out.activeTools).toEqual([])
  })

  it('tells the model to answer rather than only taking the tools away', () => {
    // Removing tools silently is not enough — a model prevented from calling a
    // tool will spend the step reasoning about retrying and emit no prose. It
    // does not infer that it should now answer.
    const out = applyAnswerDeadline<{ system?: string }>(
      {},
      { elapsedMs: ANSWER_DEADLINE_MS + 1, systemPrompt: SYS }
    )
    expect(out.system).toContain('TIME TO ANSWER')
    expect(out.system).toMatch(/do NOT propose further searches/i)
  })

  it('keeps the whole prompt, because `system` replaces rather than appends', () => {
    // Sending only the note would discard every prompt rule with it, including
    // the citation contract — the answer would lose its attribution on the very
    // step that writes it.
    const out = applyAnswerDeadline<{ system?: string }>(
      {},
      { elapsedMs: ANSWER_DEADLINE_MS, systemPrompt: SYS }
    )
    expect(out.system?.startsWith(SYS)).toBe(true)
    expect(out.system).toBe(`${SYS}${ANSWER_NOW_NOTE}`)
  })

  it('overrides a variant that would hand tools back', () => {
    // Applied last: which tools are visible mid-loop is a variant's
    // preference, having a step left to answer in is not. A variant that
    // replaced the prompt keeps its replacement.
    const out = applyAnswerDeadline(
      { activeTools: ['search', 'fetch'], system: 'variant prompt' },
      { elapsedMs: ANSWER_DEADLINE_MS, systemPrompt: SYS }
    )
    expect(out.activeTools).toEqual([])
    expect(out.system?.startsWith('variant prompt')).toBe(true)
    expect(out.system).not.toContain(SYS)
  })

  it('leaves real time to write in', () => {
    // route.ts aborts the whole turn at GENERATION_TIMEOUT_MS (300s). A
    // deadline near that ceiling would be no deadline at all: the reserve only
    // helps if the answer can actually finish streaming afterwards.
    expect(ANSWER_DEADLINE_MS).toBeLessThanOrEqual(300_000 - 90_000)
  })

  it('does not fire before a legitimate multi-search turn can finish', () => {
    // Turns that DID answer ran up to 276s with 9-17 steps. The deadline must
    // sit above ordinary research, or it truncates good turns to prevent a rare
    // bad one. Asserted as a floor so tightening it has to confront that.
    expect(ANSWER_DEADLINE_MS).toBeGreaterThan(120_000)
  })

  it('is a pure function of elapsed time, not of a hidden clock', () => {
    // The same inputs must always give the same answer — the researcher passes
    // Date.now() - turnStartedAt, and nothing here reads a clock of its own.
    const a = applyAnswerDeadline({}, { elapsedMs: 250_000, systemPrompt: SYS })
    const b = applyAnswerDeadline({}, { elapsedMs: 250_000, systemPrompt: SYS })
    expect(a).toEqual(b)
  })
})

// The override the deadline applies, factored out so the search cap's
// answer-now stage (lib/agents/search-cap.ts) reuses it rather than a copy.
describe('answerNowOverrides', () => {
  it('is exactly what applyAnswerDeadline applies past the deadline', () => {
    for (const o of [{}, { activeTools: ['search'], system: 'variant' }]) {
      expect(
        applyAnswerDeadline(o, {
          elapsedMs: ANSWER_DEADLINE_MS,
          systemPrompt: SYS
        })
      ).toEqual(answerNowOverrides(o, SYS))
    }
  })

  it('adds the note once, however many answer-now stages stack on a step', () => {
    const once = answerNowOverrides<{ system?: string }>({}, SYS)
    expect(answerNowOverrides(once, SYS)).toEqual(once)
    // The time deadline firing on a step the search cap already switched to
    // answer-now: one note, and still a new object, so the researcher can
    // tell by identity that the TIME deadline fired.
    const both = applyAnswerDeadline(once, {
      elapsedMs: ANSWER_DEADLINE_MS,
      systemPrompt: SYS
    })
    expect(both.system).toBe(`${SYS}${ANSWER_NOW_NOTE}`)
    expect(both).not.toBe(once)
  })
})

describe('enforceAnswerDeadline', () => {
  it('runs tools normally before the deadline, including async generators', async () => {
    const exec = vi.fn(async function* (
      input: { url: string },
      _opts: unknown
    ) {
      yield { state: 'fetching', url: input.url }
      yield { state: 'complete', results: [{ url: input.url }] }
    })
    const tools = enforceAnswerDeadline(
      { fetch: { execute: exec } },
      () => false
    )
    const iter = tools.fetch.execute({ url: 'https://a' }, {} as never)
    const seen: unknown[] = []
    for await (const v of iter as AsyncIterable<unknown>) seen.push(v)
    expect(exec).toHaveBeenCalledTimes(1)
    expect(seen).toHaveLength(2)
  })

  it('refuses every tool call after the deadline with a non-error answer-now result', async () => {
    const searchExec = vi.fn()
    const fetchExec = vi.fn()
    const refused: string[] = []
    const tools = enforceAnswerDeadline(
      {
        search: { execute: searchExec },
        fetch: { execute: fetchExec },
        askQuestion: { description: 'client-side, no execute' }
      },
      () => true,
      name => refused.push(name)
    )
    const s = (await tools.search.execute(
      { query: 'q' } as never,
      {} as never
    )) as Record<string, unknown>
    const f = (await tools.fetch.execute(
      { url: 'https://a' } as never,
      {} as never
    )) as Record<string, unknown>
    expect(searchExec).not.toHaveBeenCalled()
    expect(fetchExec).not.toHaveBeenCalled()
    expect(s).toMatchObject({ state: 'complete', results: [], query: 'q' })
    expect(s.notice).toBe(ANSWER_NOW_TOOL_NOTICE)
    expect(f).toMatchObject({ state: 'complete', results: [] })
    expect(refused).toEqual(['search', 'fetch'])
    expect(tools.askQuestion).toEqual({
      description: 'client-side, no execute'
    })
  })

  it('shapes a refused image call as the card’s error form', () => {
    expect(answerNowResult('generateImage', {})).toHaveProperty('error')
  })

  it('actually stops the AI SDK executing a call when no tools are offered', async () => {
    // Not offering tools does not stop a model emitting a call. The researcher
    // hides them at the model (withAdvertisedTools), so the SDK still resolves
    // the call and this wrapper answers it with the quiet notice. Passing
    // `activeTools: []` instead would make ai >= 6.0.231 refuse it as an error.
    const realFetch = vi.fn(async () => ({ state: 'complete', results: [] }))
    let call = 0
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        call++
        const usage = {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 }
        }
        if (call === 1) {
          return {
            content: [
              {
                type: 'tool-call' as const,
                toolCallId: 't1',
                toolName: 'fetch',
                input: JSON.stringify({ url: 'https://late.example' })
              }
            ],
            finishReason: { unified: 'tool-calls' as const, raw: 'tool_calls' },
            usage,
            warnings: []
          }
        }
        return {
          content: [{ type: 'text' as const, text: '## Answer' }],
          finishReason: { unified: 'stop' as const, raw: 'stop' },
          usage,
          warnings: []
        }
      }
    })
    const raw = {
      fetch: tool({
        inputSchema: z.object({ url: z.string() }),
        execute: realFetch
      })
    }
    const result = await generateText({
      model,
      prompt: 'hi',
      tools: enforceAnswerDeadline(raw, () => true),
      prepareStep: () =>
        withAdvertisedTools(
          { activeTools: [] },
          { model, defaultActiveTools: ['fetch'] }
        ) as never,
      stopWhen: stepCountIs(3)
    })
    expect(realFetch).not.toHaveBeenCalled()
    const toolResult = result.steps[0].toolResults[0] as { output: unknown }
    expect(toolResult.output).toMatchObject({
      answerNow: true,
      notice: ANSWER_NOW_TOOL_NOTICE
    })
    expect(result.steps[0].content.some(p => p.type === 'tool-error')).toBe(
      false
    )
    expect(result.text).toBe('## Answer')
  })
})
