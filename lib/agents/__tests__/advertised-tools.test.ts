import { generateText, stepCountIs, tool } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import {
  advertiseOnly,
  isLanguageModelV3,
  NOT_OFFERED_TOOL_NOTICE,
  notOfferedResult,
  refuseUnlessOffered,
  withAdvertisedTools
} from '../advertised-tools'

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 }
}

/** Calls `fetch` once whatever it is offered, then answers. */
function stubbornModel() {
  return new MockLanguageModelV3({
    doGenerate: [
      {
        content: [
          {
            type: 'tool-call',
            toolCallId: 't1',
            toolName: 'fetch',
            input: JSON.stringify({ url: 'https://a.example' })
          }
        ],
        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
        usage: USAGE,
        warnings: []
      },
      {
        content: [{ type: 'text', text: '## Answer' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: USAGE,
        warnings: []
      }
    ]
  })
}

const offered = (m: MockLanguageModelV3) =>
  m.doGenerateCalls.map(c => (c.tools ?? []).map(t => t.name))

describe('isLanguageModelV3', () => {
  it('accepts a v3 model object and nothing else', () => {
    expect(isLanguageModelV3(new MockLanguageModelV3())).toBe(true)
    expect(isLanguageModelV3('openai/gpt-4o')).toBe(false)
    expect(isLanguageModelV3({ specificationVersion: 'v2' })).toBe(false)
    expect(isLanguageModelV3(null)).toBe(false)
    expect(isLanguageModelV3(undefined)).toBe(false)
  })
})

describe('advertiseOnly', () => {
  const tools = ['search', 'fetch'].map(name => ({
    type: 'function' as const,
    name,
    inputSchema: { type: 'object' as const }
  }))
  const prompt = [
    { role: 'user' as const, content: [{ type: 'text' as const, text: 'q' }] }
  ]

  it('sends the provider only the named tools, for streams and generations', async () => {
    const base = new MockLanguageModelV3({
      doGenerate: {
        content: [],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: USAGE,
        warnings: []
      },
      doStream: { stream: new ReadableStream() }
    })
    const model = advertiseOnly(base, ['fetch'])
    await model.doGenerate({ prompt, tools })
    await model.doStream({ prompt, tools })
    for (const call of [base.doGenerateCalls[0], base.doStreamCalls[0]]) {
      expect(call.tools?.map(t => t.name)).toEqual(['fetch'])
      expect(call.prompt).toEqual(prompt)
    }
    // The caller's list is not mutated.
    expect(tools).toHaveLength(2)
  })

  it('an empty list offers nothing; a call without tools stays without', async () => {
    const base = new MockLanguageModelV3({
      doStream: async () => ({ stream: new ReadableStream() })
    })
    const model = advertiseOnly(base, [])
    await model.doStream({ prompt, tools })
    await model.doStream({ prompt })
    expect(base.doStreamCalls[0].tools).toEqual([])
    expect(base.doStreamCalls[1].tools).toBeUndefined()
  })

  it('keeps the model identity', () => {
    const base = new MockLanguageModelV3({ provider: 'p', modelId: 'm' })
    expect(advertiseOnly(base, [])).toMatchObject({
      specificationVersion: 'v3',
      provider: 'p',
      modelId: 'm'
    })
  })
})

describe('withAdvertisedTools', () => {
  const ctx = (model: unknown) => ({ model, defaultActiveTools: ['fetch'] })

  it('moves the restriction from activeTools to the step model', () => {
    const base = new MockLanguageModelV3({ modelId: 'turn' })
    const out = withAdvertisedTools(
      { activeTools: [] as string[], system: 's' },
      ctx(base)
    )
    // No activeTools: with one, the SDK would refuse the call by itself.
    expect(out).not.toHaveProperty('activeTools')
    expect(out.system).toBe('s')
    expect((out.model as MockLanguageModelV3).modelId).toBe('turn')
  })

  it("wraps the step's own model when it has one", () => {
    const own = new MockLanguageModelV3({ modelId: 'step' })
    const out = withAdvertisedTools(
      { model: own },
      ctx(new MockLanguageModelV3({ modelId: 'turn' }))
    )
    expect((out.model as MockLanguageModelV3).modelId).toBe('step')
  })

  it('falls back to activeTools for a model it cannot wrap', () => {
    expect(withAdvertisedTools({}, ctx('openai/gpt-4o'))).toEqual({
      activeTools: ['fetch']
    })
    expect(
      withAdvertisedTools({ activeTools: [] }, ctx('openai/gpt-4o'))
    ).toEqual({ activeTools: [] })
  })

  it.each([
    { name: "the step's list", step: { activeTools: ['other'] } },
    { name: "the mode's list", step: {}, defaults: ['other'] }
  ])(
    'through the real SDK, a call outside $name reaches our execute',
    async ({ step, defaults = ['fetch', 'other'] }) => {
      const model = stubbornModel()
      const execute = vi.fn(async () => ({ refused: true }))
      const result = await generateText({
        model,
        prompt: 'hi',
        tools: {
          fetch: tool({ inputSchema: z.object({ url: z.string() }), execute }),
          other: tool({ inputSchema: z.object({}) })
        },
        prepareStep: () =>
          withAdvertisedTools(step, {
            model,
            defaultActiveTools: defaults
          }) as never,
        stopWhen: stepCountIs(3)
      })
      expect(offered(model)).toEqual([['other'], ['other']])
      expect(execute).toHaveBeenCalledTimes(1)
      expect(result.steps[0].toolResults[0]?.output).toEqual({ refused: true })
      expect(result.steps[0].content.some(p => p.type === 'tool-error')).toBe(
        false
      )
      expect(result.text).toBe('## Answer')
    }
  )
})

describe('notOfferedResult', () => {
  it('is a quiet result carrying the UI flag and the instruction', () => {
    expect(notOfferedResult()).toEqual({
      state: 'complete',
      results: [],
      notOffered: true,
      notice: NOT_OFFERED_TOOL_NOTICE
    })
  })
})

describe('refuseUnlessOffered', () => {
  // Client-side: no `execute`, so the SDK stops and waits for the user.
  const plain = tool({ inputSchema: z.object({ url: z.string() }) })
  const run = async (fetchTool: typeof plain) => {
    const { steps, text } = await generateText({
      model: stubbornModel(),
      prompt: 'hi',
      tools: { fetch: fetchTool },
      stopWhen: stepCountIs(3)
    })
    return { text, contents: steps.map(s => s.content) }
  }

  it('offered: the SDK handles a call exactly as for the plain tool', async () => {
    const refuse = vi.fn()
    const wrapped = refuseUnlessOffered(plain, () => true, refuse)
    expect(wrapped.execute).toBeUndefined()
    const result = await run(wrapped)
    expect(result).toEqual(await run(plain))
    expect(result.contents).toHaveLength(1)
    expect(refuse).not.toHaveBeenCalled()
  })

  it('not offered: the call gets the refusal and the loop goes on', async () => {
    const refuse = vi.fn(() => ({ refused: true }))
    const result = await run(refuseUnlessOffered(plain, () => false, refuse))
    expect(result.text).toBe('## Answer')
    expect(result.contents[0]).toContainEqual(
      expect.objectContaining({
        type: 'tool-result',
        output: { refused: true }
      })
    )
    expect(refuse).toHaveBeenCalledExactlyOnceWith({ url: 'https://a.example' })
  })

  it('follows isOffered from one step to the next', () => {
    let offered = false
    const wrapped = refuseUnlessOffered(plain, () => offered, vi.fn())
    expect(wrapped.execute).toBeTypeOf('function')
    offered = true
    expect(wrapped.execute).toBeUndefined()
  })
})
