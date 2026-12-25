---
title: Chat turn
---

# One chat turn, end to end

This page follows a single prompt from the moment the user presses Enter until the
answer is saved and indexed. It is the backbone of Ask: almost every other page
(search pipeline, streaming, memory, uploads) plugs into one of the stages below.

Step through it interactively first, then read the detail per stage.

<TurnWalkthrough />

::: tip Where the time goes
A turn is a **serial** pipeline with a few deliberately parallel branches. The
answering model dominates wall-clock time; the pipeline stages in front of it are
each timeboxed so a slow dependency degrades a feature instead of the turn. Every
turn emits one `[latency]` line with per-stage fields (`prepare_ms`, `classify_ms`,
`recall_ms`, `recall_wait_ms`, `search_ms`, `crawl_ms`, `rerank_ms`, `ttft_ms`,
`gen_ms`, `total_ms`, …) — see [Telemetry](/operations/telemetry).
:::

## The whole turn as a sequence

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser (components/chat.tsx)
    participant R as POST /api/chat (route.ts)
    participant S as createChatStreamResponse
    participant PG as Postgres
    participant C as Classifier model
    participant RC as Recall (pgvector + reranker)
    participant A as Researcher (ToolLoopAgent)
    participant T as Tools (search/fetch/…)
    participant M as Answering model
    participant RD as Redis

    B->>R: sendMessage → POST {trigger, chatId, message, isNewChat}
    Note over B: home chat: pushState /search/{id}, chat-bump{isNew}
    R->>R: getCurrentUserId, guest gate, searchMode/sources cookies, selectModel
    R->>R: registerGeneration(chatId) → kill signal ∪ 300s timeout (NOT req.signal)
    R->>S: createChatStreamResponse (guest → ephemeral path, no persistence)
    alt follow-up (isNewChat=false)
        S->>S: waitForStoppedTurn (≤5s, only after a Stop)
        S->>PG: loadChatUncached + owner check (403 on mismatch)
        S->>PG: upsert user message
    else new chat
        S--)PG: createChatWithFirstMessage (background, not awaited)
    end
    par classifier (bypassed on URL / Retry / speed)
        S->>C: classifyQuery (soft 4s, hard 10s)
    and speculative recall prefetch (not in speed mode)
        S->>RC: prefetchRecallCandidates(raw text): embed + DB, no rerank
    end
    S-->>B: SSE opens: start, data-attachments, data-classifier(running)
    S->>S: transformFileParts → convertToModelMessages → pruneMessages → truncate
    S--)M: generateChatTitle (new chat, parallel, 8s)
    M--)B: data-title (as soon as it resolves)
    C-->>S: {skipSearch, needsSources, needsRecent, standaloneQuery, expandedQueries}
    S->>RC: race recall vs RECALL_BUDGET_MS (1.5s)
    S-->>B: data-classifier(done), data-recall chips
    S->>S: doc/URL retrieval → budget → synthetic documentRetrieval parts
    S->>A: researcher(turn mode, activeTools, maxSteps)
    opt research turn, ALWAYS_SEARCH on, no user-supplied URL/attachment (step 0)
        A->>T: forced search(standaloneQuery), issued by a synthetic model, no model call
        T-->>A: results
        A-->>B: tool parts stream live
    end
    loop until plain-text answer / step cap / round cap / 200s deadline
        A->>M: step (tools advertised = activeTools)
        M-->>A: tool calls or text
        A->>T: execute tool (any tool in the map, advertised or not)
        T-->>A: results (search: crawl + rerank + excerpts)
        A-->>B: tool parts stream live
    end
    M-->>B: answer text (narration stripped until the markdown heading)
    S--)RD: tee'd SSE mirrored (resumable stream, pointer TTL 300s)
    S->>S: onFinish: unregister, [latency] line, Stop/abort handling
    S->>PG: stripNarration → rehydrateFullContent → persistStreamResults
    S--)PG: extractMemories → saveCandidates (async)
    S--)PG: indexMessage user + answer → conversation_chunks (async)
    B->>B: onFinish: chat-bump (home chat) or chat-history-updated → sidebar refresh
```

## 1. Browser submit {#_1-browser-submit}

`components/chat.tsx` owns the conversation via the AI SDK's `useChat`
(`components/chat.tsx:212`). The composer (`chat-panel.tsx`) calls `onSubmit`
(`chat.tsx:851`), which builds a user message from the text plus any uploaded file
parts and sends it through `safeSendMessage` (`chat.tsx:491`). The transport's
`prepareSendMessagesRequest` (`chat.tsx:232`) shapes the body:

| Field | Meaning |
|---|---|
| `trigger` | `submit-message` or `regenerate-message` (Edit / Retry) |
| `chatId` | Client-generated id (`generateId()` on the homepage) or the route id |
| `message` | Only the new/edited message — authenticated turns never send history; the server reloads it |
| `messages` | Guests only: the full client-side history (they have nothing persisted) |
| `isNewChat` | `true` when this is the first message and nothing was loaded from the server |
| `systemInstructions` | From `localStorage.systemInstructions` (Settings) |
| `voice` | `true` only when voice is built in and the read-aloud toggle is on |

For a chat started on the homepage the URL is then `pushState`d to `/search/<id>` —
the Next.js route stays `/`. See [Client state → new-chat flow](/request-lifecycle/client-state#new-chat-flow)
for why that matters.

## 2. Route entry: auth, gates, model {#_2-route-entry-auth-gates-model}

`app/api/chat/route.ts:38`:

1. Validate the trigger (`regenerate-message` needs `messageId`; `submit-message` needs `message`).
2. `getCurrentUserId()` (`lib/auth/get-current-user.ts:16`). With `ENABLE_AUTH=false`
   (the lab) everyone is one fixed anonymous user id, so every turn takes the
   authenticated, persisting path. Requests with a `/share/` referer get 403.
3. No user and `ENABLE_GUEST_CHAT!=='true'` → 401. Guests get an IP-based daily limit,
   but **all three rate limiters (`guest-limit`, `chat-limits`, `adaptive-limit`)
   return "allowed" unless `MORPHIC_CLOUD_DEPLOYMENT=true`** — on self-hosted Ask they
   are inert (`lib/rate-limit/guest-limit.ts:34`).
4. `searchMode` cookie → `speed | balanced | quality` (legacy `quick`→`speed`,
   `adaptive`→`balanced`; default `balanced`). `sources` cookie → default `['web']`.
5. `selectModel` (`lib/utils/model-selection.ts:118`): an authenticated user's saved
   model preference wins over `DEFAULT_CHAT_MODEL`; the `selectedModel` cookie is
   used only for guests. 503 if no enabled model.
6. Abort wiring — see [Streaming → disconnect survival](/request-lifecycle/streaming#disconnect-survival).
   Authenticated: `registerGeneration(chatId)` + 300s timeout. Guest: `req.signal` + 300s timeout.
7. Dispatch: guest → `createEphemeralChatStreamResponse` (no DB, no recall, no
   narration strip, word-level `smoothStream`); authenticated → `createChatStreamResponse`.
8. Fire-and-forget PostHog analytics, then `revalidateTag('chat-<id>', 'max')`.

## 3. Load chat and ownership {#_3-load-chat-and-ownership}

`lib/streaming/create-chat-stream-response.ts:178`. Only for follow-ups:

- `waitForStoppedTurn(chatId)` — if the previous turn in this chat was just Stopped,
  wait (bounded, 5s) for its partial to be saved, so the new turn's history contains
  it. Without this the model sees two consecutive user messages and re-answers the
  earlier one.
- `loadChatUncached(chatId, userId)` — **always uncached** (`lib/actions/chat.ts:156`).
  The cached `loadChat` uses `unstable_cache` with `revalidate: 60` and a tag
  revalidated with the `'max'` profile, i.e. stale-while-revalidate; it has served
  transcripts missing the previous answer, which caused the long-standing "it answers
  my previous question again" bug.
- **Fail closed:** no chat, or `chat.userId !== userId` → 403.

New chats skip the read entirely.

## 4. Prepare messages {#_4-prepare-messages}

`lib/streaming/helpers/prepare-messages.ts:21`:

| Case | What happens |
|---|---|
| New chat | File-part URLs are signed, then `createChatWithFirstMessage` is **started in the background** (chat row titled "Untitled" + first user message). The promise is stored on the context; `persistStreamResults` and the Stop path await it later. |
| Follow-up | The user message is upserted synchronously and appended to the loaded history. |
| Regenerate an answer | Delete from the target assistant message onward; history = everything before it (in memory — the cached read would be stale). |
| Edit a user message | Upsert the edited message, delete everything after it. |

## 5. Classifier {#_5-classifier}

Kicked off **before** the stream opens and awaited only just before the agent is
built (`create-chat-stream-response.ts:286-322`), so it overlaps message prep.

`classifyQuery` (`lib/agents/query-classifier.ts:350`) runs a fixed model (not the
user's chat model) on the last ~20 messages and returns:

| Output | Used for |
|---|---|
| `skipSearch` | the message is **not a question** (greeting/thanks/venting, a pure transform of text already present, pure arithmetic, an image request, an explicit remember/forget instruction that asks nothing else) → `direct` turn mode, recall gated off. Any question is `false` |
| `needsRecent` | `time_range=month` on this turn's searches |
| `needsSources` | logged only while `ALWAYS_SEARCH` is on; with `ALWAYS_SEARCH=off`, `needsSources` and `needsRecent` both false → `stable-knowledge` mode (no search advertised) |
| `intent` | search tuning |
| `standaloneQuery` | follow-up rewritten to stand alone; the **forced first search's query**, the scope hint in the system prompt, the recall query and the doc-retrieval query |
| `expandedQueries` | query expansion **fused into the same call** (a separate expander call used to cost 6.6–12.3s serially); the standalone `query-expander.ts` is only a fallback when the model returns none |

Which prompt it runs is decided per call: `CLASSIFIER_SYSTEM_PROMPT` ("every question
searches") by default, `LEGACY_CLASSIFIER_SYSTEM_PROMPT` with `ALWAYS_SEARCH=off`
(`getClassifierSystemPrompt`, `query-classifier.ts:296-302`). See
[D37](/history/decisions#d37-always-search-every-question).

**Bypass** (default classification: `skipSearch:false`, `needsSources:true`, raw text as
the query, no expansions) when:

- the message contains a URL (the page must be fetched; with `ALWAYS_SEARCH=off`, stable-knowledge mode would not advertise `fetch`),
- the trigger is regenerate (Retry is the user's override for a wrongly-handled turn; the classifier is deterministic and would repeat the mistake),
- `searchMode === 'speed'` (speed searches the raw query anyway; the researcher rewrites its own follow-ups).

A bypassed turn, and a turn whose classifier fails, times out or returns nothing (same
default values, `query-classifier.ts:363-378`), is a research turn. A URL turn is **not**
forced (the user supplied the source; see step 9). Retry, speed and classifier-failure turns
are forced on the raw message with its URLs removed, unless the message carries an attachment
it only points at. The guest path bypasses only for a URL.

**User-supplied source.** Next to the bypass check, `detectUserSuppliedSource`
(`lib/agents/always-search.ts:118-137`, called at `create-chat-stream-response.ts:294-296`)
reads the latest message's **parts**: a URL in the text or a pasted link chip (`url`), an
attachment with no typed text (`attachment-only`), or an attachment whose text only points at
it (`attachment-reference`, e.g. "what is this", "summarise this file"). It is read from the
parts because the classifier sees text only and does not run on the bypass paths. The result
goes to the researcher and cancels the forced first search.

**Cost & knobs.** `CLASSIFIER_MODEL_ID` (code default `gemma4:12b`; the lab compose
pins `deepseek-v4-pro:cloud`; check each env's compose/.env for its value),
`CLASSIFIER_OLLAMA_BASE_URL` (falls back to `OLLAMA_BASE_URL`), `CLASSIFIER_BUDGET_MS`
(soft cap, default 4000 — on expiry the turn continues with the default
classification and logs `outcome:'budget'`), hard HTTP timeout 10s (constant). Measured
(2026-09): ~1.1–1.3s on a plain turn with deepseek; real balanced follow-ups that also
generate the fused expansions ran a ~4.6s median before the soft budget existed.

## 6. Inside the stream: attachments, pruning, truncation {#_6-inside-the-stream-attachments-pruning-truncation}

From here on everything runs inside `createUIMessageStream({ execute })`
(`create-chat-stream-response.ts:364`). That is a deliberate UX choice: the browser
receives a `start` chunk immediately and the pre-answer waits are rendered as
steps instead of dead air.

1. `start` chunk with `messageMetadata {traceId, searchMode, modelId}`.
2. Strip spec blocks from history; for OpenAI models also strip reasoning parts.
3. **Attachments** — if any user message has file parts, emit `data-attachments`
   (running → done) around `transformFileParts` (`helpers/transform-file-parts.ts:361`):
   PDFs/docs become ranked chunks (collected into `documentSources` for citation),
   images become data URIs for vision models, worker-path files may wait for the
   ingestor (`INGEST_WAIT_TIMEOUT_MS`, code default 30s). Vision capability is only
   probed when there is an attachment. Details: [RAG & uploads](/knowledge/rag-uploads).
4. `data-classifier` (running) is written unless the classifier was bypassed.
5. `convertToModelMessages` → `pruneMessages({ reasoning: 'before-last-message',
   toolCalls: 'before-last-2-messages', emptyMessages: 'remove' })` — earlier turns'
   bulky search results leave the live prompt as early as the next turn.
6. Truncate to the model's **probed** context window (`resolveContextWindow`,
   `getMaxAllowedTokens` reserves output + a 10% buffer). Unknown window → no truncation.
7. **Title** (new chats only): `generateChatTitle` starts in parallel (`TITLE_MODEL_ID`,
   code default `gemma4:12b`, 8s timeout; `TITLE_USE_CHAT_MODEL=true` uses the chat
   model). On a model failure, an empty reply or a reply longer than a title, the generator
   returns the first 75 characters of the question (`lib/agents/title-generator.ts:69`);
   `"Untitled"` is used only if the call itself rejects
   (`lib/streaming/create-chat-stream-response.ts:490-493`). The reply is cleaned first: the
   first non-empty line that does **not** end with `:` is taken, and a leading `Title:` label
   is dropped (`lib/agents/title-generator.ts:113-117`, since 2026-09-25). That skips lead-ins
   such as "Here is the short, concise title (4 words):", which a lab chat once stored as its
   title; a colon inside a real title ("Python 3.15: What Changed") is kept. When it resolves
   it is streamed as `data-title`; it is persisted in `onFinish`.

## 7. Recall race {#_7-recall-race}

`create-chat-stream-response.ts:511-594`. After `await classificationPromise`:

- `chooseRecall` (`helpers/choose-recall.ts`): `gated` if `skipSearch` (no rerank);
  `speculative` if the effective query equals the raw text (rerank the candidates
  prefetched in step 5); otherwise `refetch` (embed, DB and rerank on the standalone
  query). The rerank is deliberately not speculative: a discarded one held the reranker
  GPU and delayed the refetch (see
  [recall latency](/knowledge/memory-recall#recall-latency)).
- The recall work is raced against **`RECALL_BUDGET_MS`** (default 1500). If it loses,
  the turn continues with no recall block; the work still finishes in the background.
- Telemetry: `recall_ms` = true cost (stamped when the work resolves),
  `recall_wait_ms` = critical-path wait, `recall_budget_hit`.
- Hits are streamed as a `data-recall` part (attribution chips). That part is
  **live-only**: it is stripped before persistence (see
  [Streaming → persistence](/request-lifecycle/streaming#persistence)).

Measured (2026-09-07, lab): recall 3–6s uncapped; capping at 1.5s roughly halved
time-to-first-token (7.7s → 3.6s). But the cap then dropped recall on most turns. Since
2026-09-23 recall itself takes about 1.3s (rerank pool 10 × 384 tokens, no speculative
rerank), so it fits the cap; prod and lab run a pool of 8 since 2026-09-25 (about 1.1s on the
refetch path). A web-search rerank in flight on the same GPU can still push a single turn over
the cap (see [recall latency](/knowledge/memory-recall#recall-latency)). Speed mode skips
recall entirely.

Then expansion is resolved: fused `expandedQueries` if present, else the fallback
expander — never awaited here; the first search awaits it (bounded). `data-classifier`
is rewritten as `done` with the decision and duration.

## 8. Attached documents and pasted URLs {#_8-attached-documents-and-pasted-urls}

`create-chat-stream-response.ts:649-805`. Document chunks from step 6 and **this turn's**
pasted URLs (`data-sourceUrl` parts, fetched + ranked by `retrieveUrlChunks`, top 10)
are merged, deduped by a deterministic `sourceId`, relative URLs dropped, capped at
`MAX_INJECTED_DOC_SOURCES = 8` (newest kept), then **token-budgeted**
(`budgetDocumentSources`) against the window left after truncation, so injection can
never push the prompt into a provider 400. `DOC_INJECT_MAX_TOKENS` caps lower; `0`
disables the clip.

Each surviving source becomes a synthetic `documentRetrieval` tool call: two UI
chunks streamed to the browser (so the client can build citation maps) and an
assistant tool-call + tool-result pair appended to the model messages **after**
prune/truncate (so they cannot be pruned). Each excerpt in that tool result carries a
ready-made `cite` handle (`CITATION_HANDLES`, default on). The researcher prompt then lists the
toolCallIds and permits citing them by copying an excerpt's handle (with the flag off: as
`[1](#<id>)`). `documentRetrieval` is not a
tool the model can call — it only ever appears this way. Details:
[RAG & uploads](/knowledge/rag-uploads).

## 9. Turn mode and tools {#_9-turn-mode-and-tools}

`researcher()` = `createResearcher` (`lib/agents/researcher.ts`) builds a
`ToolLoopAgent` (`researcher.ts:1086`). `resolveTurnMode` (`researcher.ts:185-219`):

| Turn mode | When | Prompt | Advertised tools (`activeTools`) | maxSteps |
|---|---|---|---|---|
| `direct` | `skipSearch` | `DIRECT_ANSWER_PROMPT` (answer from the conversation) | search, fetch, calculate, get_weather, remember, recall | 10 |
| `stable-knowledge` | **only with `ALWAYS_SEARCH=off`**: `!needsSources && !needsRecent` | `STABLE_KNOWLEDGE_PROMPT` (answer from knowledge, don't search) | calculate, get_weather, remember, recall | 10 |
| `research` / speed | otherwise | speed prompt | search, fetch, calculate, get_weather, remember, recall | 20 |
| `research` / balanced | | adaptive prompt | + todoWrite | 50 |
| `research` / quality | | quality prompt | + todoWrite | 100 |

`generateImage` is added in every mode when image generation is configured **and**
there is a user id. `askQuestion` is in the tools map but never advertised, so a call to it is
refused quietly and the turn goes on (`refuseUnlessOffered`, `lib/agents/advertised-tools.ts`).

**Forced first search (`ALWAYS_SEARCH`, default on).** On a `research` turn, step 0 is a
web search that the answering model does not choose:

1. `resolveForcedFirstSearch` (`researcher.ts:230-247`) returns null (not forced) when the
   user supplied the source (`userSuppliedSource`, above): the turn keeps its mode prompt
   and tools, so a URL is read with `fetch` or the injected attached source, and the model
   may still search. Otherwise it takes `standaloneQuery`, removes URLs and clips it to 400
   characters; if nothing is left, the turn is not forced either.
2. The system prompt gets the forced-search addendum (`getForcedSearchPromptAddendum()`,
   appended at `researcher.ts:874-876`): the first search already ran; ground and cite (with
   `CITATION_HANDLES` on, by copying each result's `cite` string); the "clarifying your own
   prior answer" exception does not apply; and (since 2026-09-27) it is the **first** search,
   not the only one: keep researching as the mode's protocol says, and search again if the
   results are irrelevant
   ([D37 addendum](/history/decisions#addendum-2026-09-27-the-forced-search-is-the-first-search)).
3. `prepareStep` returns `model: forcedSearchModel` for step 0 (`researcher.ts:1244-1246`).
   That synthetic model (`lib/agents/always-search.ts:264`) emits one `search` call and
   nothing else; the SDK executes it through the full `search` wrapper chain below. The
   answering model runs from step 1 with the results in context.
4. `onTurnPlan` reports `{turnMode, forcedSearch, forcedSkip}` for the `[latency]` line
   (`researcher.ts:713-717`); `forcedSkip` names the user-supplied source when a research
   turn was not forced.

`toolChoice` cannot do this job because the Ollama provider ignores it; the step's model
override is resolved by the AI SDK itself. Details, evidence and the revert switch:
[D37](/history/decisions#d37-always-search-every-question).

The tools map (`researcher.ts:960`) always contains **every** tool:
`search, fetch, askQuestion, calculate, get_weather, remember, recall,
[generateImage], todoWrite`.

::: danger activeTools is advertising, not enforcement
A step's `activeTools` only filters which tool *definitions* are sent to the
provider (`withAdvertisedTools`, `lib/agents/advertised-tools.ts`; the SDK is not given the
list, because `ai` >= 6.0.231 would turn such a call into an error). Execution looks up `tools[toolName]` in the **full** map. A model that
calls a tool it was not offered still gets it executed. Ask relies on this on
purpose (the `search` escape hatch in `stable-knowledge` mode). If a turn must
**not** call a tool, remove it from the `tools` map — an unknown tool name does not
crash the turn (the SDK marks the call invalid and continues). `toolChoice` is not
an alternative either: the Ollama provider ignores it.
:::

Other per-turn wiring:

- System prompt += source addendum, an untrusted-content rule (web text is data, not
  instructions), the resolved `standaloneQuery` as the **entire scope of the turn**,
  image-tool guidance, and the current date/time.
- `remember` writes are candidate-only on research turns (a retrieved page could have
  induced them) and immediate on direct/stable-knowledge turns (`researcher.ts:966-975`).
  An explicit "remember that …" / "forget …" instruction is a classifier skip, so it is a
  `direct` turn and its memory is **confirmed**; a `remember` call the model makes on its own
  during a research turn is a candidate (see
  [memory › candidate vs confirmed](/knowledge/memory-recall#candidate-vs-confirmed-and-the-prompt-injection-mitigation)).
- Search tool wrappers: per-turn URL dedup and repeated-query short-circuit, source
  forcing, speed quick-mode; the first search of balanced/quality runs `advanced`
  depth, later ones `basic`.
- `FLOW_VARIANT` (default `baseline`, a no-op) can reshape the loop — lab experiment knob.
  A non-baseline variant's own step-0 control is overridden by the forced search.
- The answering model's reasoning is controlled by `ANSWER_THINK` (code default off);
  see [Models & reasoning](/search/models-reasoning).

## 10. The tool loop and its caps {#_10-the-tool-loop-and-its-caps}

`researchAgent.stream(...)` (`create-chat-stream-response.ts:902`). No `toolChoice`
and no "done" tool: apart from the forced step 0 of a research turn (above), every
step is the model's own choice, and the loop ends when the model replies with plain
text. The forced search is round 1 of the search-round cap. These independent limits
keep it bounded:

| Cap | Where | Default | Effect |
|---|---|---|---|
| Step cap | `stopWhen: stepCountIs(maxSteps)` | 10 / 20 / 50 / 100 | hard stop (can end on a tool step — rarely reached in practice) |
| Search-round cap | `lib/tools/search.ts:381-415` (budget: `lib/tools/search-rounds.ts:35-49`) | `SEARCH_ROUNDS_MAX`=3, `SEARCH_ROUNDS_MAX_QUALITY`=10 (5 before 2026-09-30) | further `search` calls return an empty result with a notice: "answer now, begin with the `## ` heading", or in quality "no more searches; you may still fetch URLs found this turn". Dedup short-circuits and near-duplicate skips don't count; parallel calls in one step can overshoot it ([pipeline](/search/pipeline#round-cap)) |
| After the cap (since 2026-10-07; lab, staging and prod) | `prepareStep` → `lib/agents/search-cap.ts` | `POST_CAP_TOOL_STEPS_MAX`=4 | `search` is no longer offered from the first step that starts with the budget spent: read from the search tool's own round counter, so no refused call is needed (lab and staging; prod still waits for the first refusal until it ships); a refused search also counts. Each withdrawn step that is not answer-only gets a note saying why `search` is gone. A `search` call from the withdrawal step on (any mode), or a 4th tool-using step without `search` (modes without a fetch budget: speed and balanced), makes every later step answer-only: no tools, the "TIME TO ANSWER" note, and calls refused in `execute` ([pipeline](/search/pipeline#round-cap), [D45](/history/decisions#d45-search-withdrawn-after-the-round-cap-then-answer-only-steps)) |
| Fetch cap (since 2026-09-30) | `lib/tools/fetch-budget.ts` | quality `FETCH_ROUNDS_MAX_QUALITY`=8 calls; other modes none (`FETCH_ROUNDS_MAX` unset) | a further `fetch` call returns an empty result with an "answer from what you have" notice |
| Answer deadline | `prepareStep` → `applyAnswerDeadline` (`lib/agents/answer-deadline.ts:40`) | 200s | tools no longer advertised + a "TIME TO ANSWER" note appended to the system prompt, and every tool's `execute` refuses with an "answer now" result (`enforceAnswerDeadline`), so the model writes before the 300s abort (which would persist nothing) |
| Advanced-search call (since 2026-09-27) | `createAdvancedSearchDeadline` (`lib/tools/search/advanced-search-deadline.ts:93`) | 20s to response headers, 180s total (`ADVANCED_SEARCH_HEADERS_TIMEOUT_MS`, `ADVANCED_SEARCH_TIMEOUT_MS`) | the first search falls back to a basic SearXNG search instead of hanging ([pipeline](/search/pipeline#advanced-search-deadline-and-fallback)) |
| Generation timeout | `route.ts:36` | 300s | aborts the turn; nothing persisted |

**What `prepareStep` does before each step, in order** (`lib/agents/researcher.ts:1110-1248`).
Each item folds into the per-step overrides of the one before it:

1. **Flow variant** (`flow.prepareStep`; `{}` for `baseline`): its own per-step tools or prompt.
2. **Withdraw `search` once the budget is spent** (`:1118-1141`). The first step that starts
   with the turn's search budget spent (`searchBudgetSpent`: the search tool's round counter
   `searchRounds.used` has reached `resolveSearchRoundsBudget(mode)`, or a `searchLimitReached`
   result came back) is recorded once in `searchWithdrawnAt` (`:946`, set at `:1124-1136`, with
   the `[search-cap] search withdrawn` line). From that step on, `withdrawSearchAfterCap`
   (`:1138-1141`) filters `search` out of the variant's tool list, or out of the mode's list
   when the variant set none.
3. **Answer-only if `search` was called from the withdrawal step on**
   (`answerNowOnSearchEvasion`, `:1145-1149`), every mode.
4. **Answer-only after `POST_CAP_TOOL_STEPS_MAX` tool steps without `search`**
   (`answerNowAfterPostCapToolSteps`, `:1152-1157`), modes without a fetch budget only. Items
   3 and 4 set one flag per turn (`searchCapAnswerNow`, `:955`) and log one `[search-cap]` line,
   under whichever fired first (`:1160-1167`).
5. **The 200 s answer deadline** (`applyAnswerDeadline`, `:1173-1181`), applied after the
   search-cap stages so its answer-only step wins over them. Its `[deadline] … tools withdrawn`
   line is logged only when the time deadline itself fires.
6. **The withdrawal note** (`withSearchWithdrawnNote`, `:1182-1190`): on a step that lost
   `search` in item 2 and is not answer-only, `buildSearchWithdrawnNote` for the mode
   (`searchWithdrawnNote`, `:949`) is appended once to the system prompt, so a model that never
   saw a refused search is told why the tool is gone. Answer-only steps carry only
   `ANSWER_NOW_NOTE`.
7. **Date and citation reminder**: a replaced system prompt gets the current date re-appended
   (`:1194-1199`); the citation reminder (off by default) treats a step made answer-only by item
   3, 4 or 5 as the answer step (`:1217`).
8. **Forced first search**: step 0 runs on the synthetic search model (`:1244-1246`).

Items 3–5 share one override (`answerNowOverrides`, `lib/agents/answer-deadline.ts:80-95`: no
tools, `ANSWER_NOW_NOTE` appended once) and one enforcement: `enforceAnswerDeadline` wraps every
tool's `execute` (`researcher.ts:988-1001`) and refuses a call once the deadline has passed or
the search cap has switched the turn to answer-only. Removing a tool from the step's list alone
is not enough: [`activeTools` is advertising](#_9-turn-mode-and-tools), and one model kept
calling `search` after it was withdrawn, and even on an answer-only step with no tools offered
([models & reasoning](/search/models-reasoning#activetools-does-not-block-a-tool)).

What a search call does (providers, crawl, rerank, excerpting, prefetch vs crawl per
mode) is covered in [Search pipeline](/search/pipeline). Each call reports its stage
timings through `onToolTiming` into the turn's `[latency]` line, and deposits full
crawled text into `fullContentSink` (used at persistence).

Server-generated progress lines for the research panel come from
`createFlowProgressEmitter` (`lib/streaming/flow-progress.ts`) via `onStepFinish`.

## 11. The answer stream {#_11-the-answer-stream}

The agent's UI stream is merged into the response (`writer.merge(result.toUIMessageStream({ sendStart: false }))`)
through two timers (first chunk → `ttft_ms`; per-part-type first-seen offsets). On a
forced-search turn the first chunk belongs to the synthetic step 0, which emits its tool call
with no model round trip, so `ttft_ms` measures only the pre-work; time to first prose is
`stream["text-start"]`. The
`smoothAndStripNarration()` transform removes "thinking out loud" preambles in English
before the `## ` heading, and cuts a preamble glued to the heading (`…breakdown.## `) once the
answer after it outweighs it, exactly as persist will; what it lets through (other languages,
a glued preamble released before its seam arrived) is cleaned when the message is rendered
and saved. On voice turns the final text is cleaned for speech (`stripForSpeech`) into a `data-spokenGist`
part inside `execute` (the only scope where the writer is still open). All of this
is detailed in [Streaming](/request-lifecycle/streaming).

## 12. onFinish: persist, then learn {#_12-onfinish-persist-then-learn}

`create-chat-stream-response.ts:977`, in order:

1. `unregisterGeneration` (only removes the entry if it is still this turn's controller).
2. Wait ≤1s for token usage; audit citations (`auditCitations`, `:995`: own / recovered /
   unresolved, by the same resolver rendering uses); emit the `[latency]` line
   (with `turn_mode`, `forced_search` and `forced_skip`, `create-chat-stream-response.ts:1021-1028`).
3. Abort handling: aborted and not a user Stop → **discard**. User Stop → sanitize +
   newer-turn guard (see [Streaming → Stop](/request-lifecycle/streaming#stop)).
4. `stripNarrationFromMessage` → `rehydrateFullContent` (swap excerpts back to full
   crawled text so the next turn can answer follow-ups from history; by URL, keeping the live
   result order so stored citations keep pointing at the same pages) → `persistStreamResults`.
5. **Memory extraction** (async, `MEMORY_ENABLED!=='off'` and the user's memory
   setting on): `extractMemories` on the user text + standalone query →
   `saveCandidates`. One `[memory]` log line per turn with outcome
   `disabled | no_user_text | no_candidates | saved | failed`.
6. **Recall indexing** (async, `RECALL_ENABLED!=='off'`): `indexMessage` for the user
   question and for the answer's final text only (`extractIndexableText` drops
   inter-step narration, a preamble glued to the heading, and citation markers).
7. `finally`: release anyone waiting on a stopped turn; flush Langfuse if tracing is on.

## Stage cost summary

Figures are from the lab/prod measurements recorded in the change log; treat them as
orders of magnitude, not SLOs. Re-measure with the `[latency]` line.

| Stage | Critical path? | Typical cost | Bound / knob |
|---|---|---|---|
| Auth + cookies + model select | yes | small (not separately measured) | — |
| Wait for stopped turn | only right after a Stop | ≤5s | `STOPPED_TURN_SETTLE_TIMEOUT_MS` (constant) |
| Load chat + upsert user msg | yes (follow-ups) | one indexed query each | — |
| Attachments / ingest wait | only with files | seconds; ingest wait up to the timeout | `INGEST_WAIT_TIMEOUT_MS` |
| Classifier | yes (overlaps prep) | ~1–5s | `CLASSIFIER_BUDGET_MS` 4000, hard 10s; bypassed in speed |
| Recall | capped | 3–6s true, ≤1.5s waited | `RECALL_BUDGET_MS` 1500; off in speed |
| Title | no (parallel) | ≤8s | `TITLE_MODEL_ID` |
| Doc/URL injection | only with docs/URLs | URL fetch + embed per URL | `DOC_INJECT_MAX_TOKENS` |
| Search stage (per round) | yes | speed ~7s total turn; balanced ~8s; quality 26–48s | `SEARCH_ROUNDS_MAX(_QUALITY)`, see search pipeline |
| Forced first search | yes, every question (since 2026-09-26) except a pasted URL or an attachment the text only points at | the first round above; on questions that used to skip search, first prose ~7–20s later | `ALWAYS_SEARCH=off` restores the old gate |
| Answering model | yes | dominates: 13–60s on fast models, minutes on loopy ones | model choice; `ANSWER_THINK`; 200s deadline |
| Persist | after the stream | small | retry on failure |
| Memory + recall indexing | no (async) | seconds | `MEMORY_ENABLED`, `RECALL_ENABLED` |

## How to change things safely

- **Add a pre-answer stage:** put it inside `execute` and surface it as a `data-*`
  part with `running`/`done` states (same id to replace in place), like
  `data-classifier`. Timebox it with a race like recall, and add a `latency.mark`.
- **Add a tool:** register it in the `tools` map *and* the relevant `activeTools`
  lists; add a `ToolSection` case or it renders as a generic dynamic tool. Remember a
  tool in the map is callable even when not advertised.
- **Block a tool on some turns:** remove it from `tools`, not just `activeTools`.
- **Touch persistence:** keep `persistStreamResults` the single write path — it is
  the choke point that strips `data-recall` (RLS leak) and narration.
- **Read chat history on the server:** always `loadChatUncached`.
