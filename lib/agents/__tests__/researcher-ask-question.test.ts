import type { ModelMessage } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi
} from 'vitest'

import type { SearchMode } from '../../types/search'
import { NOT_OFFERED_TOOL_NOTICE } from '../advertised-tools'
import { ANSWER_NOW_TOOL_NOTICE } from '../answer-deadline'
import { createResearcher } from '../researcher'

// `askQuestion` through the REAL researcher loop. It is a client-side tool (no
// `execute`), so an unanswered call ends the turn: right for a question the
// model was offered to ask, an empty answer for one it was not. The model
// follows a per-test script regardless of what it is offered.

type Action = 'search' | 'ask' | 'answer'

const state = vi.hoisted(() => ({
  script: [] as unknown[],
  calls: 0,
  advertised: [] as string[][],
  lastMessages: [] as unknown[],
  clockOffsetMs: 0,
  // The clock passes the answer deadline during this model call.
  deadlineAfterCall: null as number | null,
  // Per step, the tools a flow variant offers instead of the mode's list.
  variantTools: null as string[] | null
}))

const QUESTION = {
  question: 'Which one?',
  options: [{ value: 'a', label: 'A' }],
  allowsInput: false
}

vi.mock('@/lib/memory/inject', () => ({
  getMemoryInjection: vi.fn(async () => '')
}))

vi.mock('../flows/variants', async () => {
  const actual =
    await vi.importActual<typeof import('../flows/variants')>(
      '../flows/variants'
    )
  return {
    ...actual,
    resolveFlowVariant: (raw?: string) => ({
      ...actual.resolveFlowVariant(raw),
      ...(state.variantTools && {
        prepareStep: () => ({ activeTools: state.variantTools })
      })
    })
  }
})

vi.mock('../../utils/registry', () => ({
  getModel: vi.fn(
    () =>
      new MockLanguageModelV3({
        doStream: async ({ tools, prompt }) => {
          const n = ++state.calls
          state.advertised.push((tools ?? []).map(t => t.name))
          state.lastMessages.push(prompt[prompt.length - 1])
          if (n === state.deadlineAfterCall) state.clockOffsetMs = 250_000
          const actions = [state.script[n - 1] ?? 'answer'].flat()
          const answers = actions.includes('answer')
          return {
            stream: new ReadableStream({
              start(c) {
                c.enqueue({ type: 'stream-start', warnings: [] })
                if (answers) {
                  c.enqueue({ type: 'text-start', id: 't' })
                  c.enqueue({ type: 'text-delta', id: 't', delta: '## Answer' })
                  c.enqueue({ type: 'text-end', id: 't' })
                } else {
                  actions.forEach((action, i) =>
                    c.enqueue({
                      type: 'tool-call',
                      toolCallId: `call-${n}-${i}`,
                      toolName: action === 'ask' ? 'askQuestion' : 'search',
                      input: JSON.stringify(
                        action === 'ask' ? QUESTION : { query: `q ${n}-${i}` }
                      )
                    })
                  )
                }
                c.enqueue({
                  type: 'finish',
                  finishReason: answers
                    ? { unified: 'stop', raw: 'stop' }
                    : { unified: 'tool-calls', raw: 'tool_calls' },
                  usage: {
                    inputTokens: {
                      total: 1,
                      noCache: 1,
                      cacheRead: undefined,
                      cacheWrite: undefined
                    },
                    outputTokens: { total: 1, text: 1, reasoning: undefined }
                  }
                })
                c.close()
              }
            })
          }
        }
      })
  )
}))

vi.mock('../../tools/search', async () => {
  const { tool } = await vi.importActual<typeof import('ai')>('ai')
  const { searchSchema } = await vi.importActual<
    typeof import('@/lib/schema/search')
  >('@/lib/schema/search')
  return {
    createSearchTool: vi.fn(
      (_model: string, opts?: { searchRounds?: { used: number } }) =>
        tool({
          description: 'fake search',
          inputSchema: searchSchema,
          async *execute({ query }: any) {
            if (opts?.searchRounds) opts.searchRounds.used++
            yield {
              state: 'complete' as const,
              query,
              images: [],
              number_of_results: 1,
              results: [
                {
                  title: query,
                  url: `https://example.com/${query}`,
                  content: 'c'
                }
              ]
            }
          }
        })
    )
  }
})

type Turn = {
  searchMode?: SearchMode
  skipSearch?: boolean
  needsSources?: boolean
  messages?: ModelMessage[]
}

async function runTurn(
  script: (Action | Action[])[],
  { messages, ...turn }: Turn = {}
) {
  state.script = script
  const agent = await createResearcher({
    model: 'ollama:mistral-large-4:cloud',
    searchMode: 'balanced',
    alwaysSearch: false,
    skipSearch: false,
    needsSources: true,
    currentChatId: 'chat-ask-question-test',
    ...turn
  })
  const result = await agent.stream({
    messages: messages ?? [{ role: 'user', content: 'the user question' }]
  })
  // What the web and mobile clients, stream resume and the saved message get.
  const chunks: { type: string; toolCallId?: string; output?: any }[] = []
  for await (const chunk of result.toUIMessageStream({
    onError: e => String(e)
  })) {
    chunks.push(chunk as (typeof chunks)[number])
  }
  return {
    steps: await result.steps,
    text: await result.text,
    chunks,
    messages: (await result.response).messages
  }
}

const errorChunks = (chunks: { type: string }[]) =>
  chunks.filter(c => c.type.endsWith('error'))
const outputOf = (
  chunks: Awaited<ReturnType<typeof runTurn>>['chunks'],
  id: string
) =>
  chunks.find(c => c.type === 'tool-output-available' && c.toolCallId === id)
    ?.output
/** Model call `n` (0-based) got `text` as its latest message. */
const modelReads = (n: number, text: string) =>
  JSON.stringify(state.lastMessages[n]).includes(
    JSON.stringify(text).slice(1, -1)
  )

let log: MockInstance<typeof console.log>
const refusalLogs = () =>
  log.mock.calls
    .map(args => String(args[0]))
    .filter(line => line.includes('refused askQuestion'))

beforeEach(() => {
  state.script = []
  state.calls = 0
  state.advertised.length = 0
  state.lastMessages.length = 0
  state.clockOffsetMs = 0
  state.deadlineAfterCall = null
  state.variantTools = null
  const realNow = Date.now.bind(Date)
  vi.spyOn(Date, 'now').mockImplementation(
    () => realNow() + state.clockOffsetMs
  )
  log = vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('createResearcher — an askQuestion call the model was not offered', () => {
  it('past the answer deadline: refused quietly, and the turn goes on to its answer', async () => {
    state.deadlineAfterCall = 1
    const { steps, text, chunks } = await runTurn(['search', 'ask', 'answer'])
    expect(state.advertised[1]).toEqual([])
    expect(text).toBe('## Answer')
    expect(steps).toHaveLength(3)
    expect(outputOf(chunks, 'call-2-0')).toMatchObject({ answerNow: true })
    expect(errorChunks(chunks)).toEqual([])
    expect(modelReads(2, ANSWER_NOW_TOOL_NOTICE)).toBe(true)
    expect(refusalLogs()).toHaveLength(1)
  })

  it('on a search-cap answer-now step: the same, also next to another refused call', async () => {
    const { steps, text, chunks } = await runTurn([
      ['search', 'search', 'search'],
      'search', // withdrawn: from here on the turn is answer-now
      ['ask', 'search'],
      'answer'
    ])
    expect(state.advertised[2]).toEqual([])
    expect(text).toBe('## Answer')
    expect(steps).toHaveLength(4)
    expect(outputOf(chunks, 'call-3-0')).toMatchObject({ answerNow: true })
    expect(outputOf(chunks, 'call-3-1')).toMatchObject({ answerNow: true })
    expect(errorChunks(chunks)).toEqual([])
  })

  it.each<[string, Turn]>([
    ['balanced', {}],
    ['quality', { searchMode: 'quality' }],
    ['speed', { searchMode: 'speed' }],
    ['direct', { skipSearch: true }],
    ['stable-knowledge', { needsSources: false }]
  ])(
    '%s never offers it: refused without ending the research',
    async (_mode, turn) => {
      const { text, chunks } = await runTurn(['ask', 'search', 'answer'], turn)
      expect(state.advertised[0]).not.toContain('askQuestion')
      expect(state.advertised[0].length).toBeGreaterThan(0)
      expect(text).toBe('## Answer')
      const refusal = outputOf(chunks, 'call-1-0')
      expect(refusal).toMatchObject({ notOffered: true })
      // Research is not over, so this must not say "answer now".
      expect(refusal).not.toHaveProperty('answerNow')
      expect(modelReads(1, NOT_OFFERED_TOOL_NOTICE)).toBe(true)
      expect(outputOf(chunks, 'call-2-0').results).toHaveLength(1)
      expect(errorChunks(chunks)).toEqual([])
    }
  )
})

describe('createResearcher — an askQuestion call the model was offered', () => {
  beforeEach(() => {
    state.variantTools = ['search', 'askQuestion']
  })

  it('ends the turn waiting for the user, and the reply is answered', async () => {
    const { steps, text, chunks, messages } = await runTurn([
      'search',
      'ask',
      'answer'
    ])
    expect(state.advertised[1]).toContain('askQuestion')
    expect(steps).toHaveLength(2)
    expect(text).toBe('')
    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: 'tool-input-available',
        toolCallId: 'call-2-0',
        input: QUESTION
      })
    )
    // Pending: this is what the question card renders from.
    expect(outputOf(chunks, 'call-2-0')).toBeUndefined()
    expect(errorChunks(chunks)).toEqual([])
    expect(refusalLogs()).toEqual([])

    const reply = { selectedOptions: ['A'], inputText: '' }
    const next = await runTurn(['search', 'ask', 'answer'], {
      messages: [
        { role: 'user', content: 'the user question' },
        ...messages,
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'call-2-0',
              toolName: 'askQuestion',
              output: { type: 'json', value: reply }
            }
          ]
        }
      ]
    })
    expect(next.text).toBe('## Answer')
    expect(JSON.stringify(state.lastMessages[2])).toContain('selectedOptions')
  })

  it('is still a question when the deadline passes while the model is asking it', async () => {
    state.deadlineAfterCall = 1
    const { steps, chunks } = await runTurn(['ask', 'answer'])
    expect(steps).toHaveLength(1)
    expect(outputOf(chunks, 'call-1-0')).toBeUndefined()
  })

  it('is refused once the deadline has withdrawn it', async () => {
    state.deadlineAfterCall = 1
    const { text, chunks } = await runTurn(['search', 'ask', 'answer'])
    expect(state.advertised[1]).toEqual([])
    expect(outputOf(chunks, 'call-2-0')).toMatchObject({ answerNow: true })
    expect(text).toBe('## Answer')
  })
})
