import { setTimeout as wait } from 'node:timers/promises'
import { readFile } from 'node:fs/promises'
import { expect, test, type Locator, type Page, type Response } from '@playwright/test'
import { z } from 'zod'
import {
  candidateSchema, isolatedOrigin, loadDevelopment, openDevelopmentEvidence, requiredEnv, sha256,
  type Candidate, type DevelopmentTurn,
} from './ai-broker-development-input'

const text = z.string().trim().min(1)
const inputSchema = candidateSchema.extend({
  protectedPermission: z.string().regex(/^[A-Z0-9_]+$/),
  question: text,
  answerContains: text,
  sourceTitle: text,
  sourceContains: text,
  deniedMessage: text,
})
const sessionSchema = z.object({ subject: text, integrationVersion: text, admissionOriginEpoch: z.string().regex(/^[1-9]\d*$/) })
const originReceiptSchema = z.object({ idempotencyKey: z.uuid(), originProof: text })
const acceptedSchema = z.object({
  jobId: z.uuid(), conversationId: z.uuid(), messageId: z.uuid(), queuePosition: z.number().int(),
})
const citationSchema = z.object({ evidenceId: z.uuid(), number: z.number().int().positive(), title: z.string().nullable() })
const answerSchema = z.object({ kind: z.literal('ANSWER'), text, citations: z.array(citationSchema) })
const resultSchema = z.looseObject({
  jobId: z.uuid(), jobStatus: z.string(), resultAccess: z.string().optional(), result: z.unknown().optional(),
})
const conversationsSchema = z.object({ items: z.array(z.object({ id: z.uuid() })) })

const API = '/api/ai'
const ASSET = API + '/assets/widget.js'
const CONVERSATIONS = API + '/v1/conversations'
const ANALYSES = API + '/v1/analyses/'
const ANSWER_TIMEOUT = 180_000

type Input = z.infer<typeof inputSchema>
type Credentials = { user: string; password: string }

async function loadInput(): Promise<Input> {
  const origin = isolatedOrigin(requiredEnv('NORI_TC_AI_BROKER_TEST_ORIGIN'))
  const fixture = requiredEnv('NORI_TC_AI_BROKER_SMOKE_FILE')
  let raw: unknown
  try { raw = JSON.parse(await readFile(fixture, 'utf8')) }
  catch { throw new Error('승인된 TC smoke 입력 파일을 읽을 수 없습니다.') }
  const input = inputSchema.safeParse(raw)
  if (!input.success) throw new Error('승인된 TC smoke 입력 파일의 환경·자산·질문·권한 계약을 확인해 주세요.')
  if (isolatedOrigin(input.data.origin) !== origin) throw new Error('실행 주소가 입력 파일의 승인된 격리 환경과 다릅니다.')
  return { ...input.data, origin }
}

function responseAt(page: Page, origin: string, method: string, path: string) {
  return page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.origin === origin && url.pathname === path && response.request().method() === method
  })
}

async function openWidget(page: Page): Promise<Locator> {
  const widget = page.locator('nori-ai-widget')
  await expect(widget).toHaveCount(1)
  await page.getByRole('button', { name: 'AI 대화 열기', exact: true }).click()
  await expect(widget.getByRole('button', { name: '새 대화', exact: true })).toBeEnabled()
  return widget
}

function credentials(role: 'READER' | 'LIMITED'): Credentials {
  return {
    user: requiredEnv('NORI_TC_AI_BROKER_' + role + '_USER'),
    password: requiredEnv('NORI_TC_AI_BROKER_' + role + '_PASSWORD'),
  }
}

async function login(page: Page, input: Candidate, creds: Credentials) {
  const [asset] = await Promise.all([
    responseAt(page, input.origin, 'GET', ASSET),
    page.goto(input.origin + '/login'),
  ])
  await expect(page).toHaveURL(input.origin + '/login')
  expect(asset.status()).toBe(200)
  expect(new URL(asset.url()).searchParams.get('v')).toBe(input.integrationVersion)
  expect(sha256(await asset.body())).toBe(input.widgetSha256)

  // 입력 동작의 실패 로그에 로그인 값이 포함되지 않게 한다.
  try {
    await page.locator('#userId').fill(creds.user)
    await page.locator('#password').fill(creds.password)
  } catch { throw new Error('TC 로그인 폼에 시험 자격을 입력할 수 없습니다.') }
  const [submitted] = await Promise.all([
    responseAt(page, input.origin, 'POST', '/api/auth/login'),
    page.locator('button[type="submit"]').click(),
  ])
  expect(submitted.status()).toBe(200)
  await expect(page).toHaveURL(url => url.origin === input.origin && url.pathname !== '/login')

  const profile = await page.request.get(input.origin + '/api/auth/me', { maxRedirects: 0 })
  expect(profile.status()).toBe(200)
  const user = z.object({ data: z.object({ permissionCodes: z.array(z.string()) }) }).parse(await profile.json())

  const widget = await openWidget(page)
  const response = await page.request.get(input.origin + API + '/session', { maxRedirects: 0 })
  expect(response.status()).toBe(200)
  const session = sessionSchema.parse(await response.json())
  expect(session.integrationVersion).toBe(input.integrationVersion)
  return { widget, session, permissions: user.data.permissionCodes }
}

function timestamp() { return new Date().toISOString() }

function observe(response: Response) {
  return { response, observedAt: timestamp(), monotonicMs: performance.now() }
}

function eventsAt(page: Page, origin: string) {
  return page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.origin === origin && url.pathname.startsWith(ANALYSES) && url.pathname.endsWith('/events')
      && response.request().method() === 'GET'
  }).then(observe)
}

async function ask(page: Page, widget: Locator, origin: string, question: string,
  conversationId?: string, evidence?: Record<string, unknown>,
) {
  const path = conversationId ? CONVERSATIONS + '/' + conversationId + '/messages' : API + '/v1/query'
  await widget.getByRole('textbox', { name: '질문', exact: true }).fill(question)
  const submittedAt = timestamp()
  const submittedMonotonicMs = performance.now()
  if (evidence) evidence.submissionInitiatedAt = submittedAt
  const [issue, admitted] = await Promise.all([
    responseAt(page, origin, 'POST', API + '/admission-origin').then(observe),
    responseAt(page, origin, 'POST', path).then(observe),
    widget.getByRole('button', { name: '보내기', exact: true }).click(),
  ])
  const { response } = admitted
  if (evidence) {
    evidence.issuance = { status: issue.response.status(), observedAt: issue.observedAt,
      requestId: await issue.response.headerValue('x-request-id') }
    evidence.admission = { status: response.status(), observedAt: admitted.observedAt,
      requestId: await response.headerValue('x-request-id') }
  }
  expect(issue.response.status()).toBe(200)
  const receipt = originReceiptSchema.parse(await issue.response.json())
  expect(await response.request().headerValue('idempotency-key') === receipt.idempotencyKey).toBe(true)
  expect(await response.request().headerValue('x-nori-ai-admission-origin') === receipt.originProof).toBe(true)
  expect(response.status()).toBe(202)
  const accepted = acceptedSchema.parse(await response.json())
  expect(accepted.queuePosition).toBeGreaterThanOrEqual(0)
  const wireBody = response.request().postData()
  if (wireBody === null) throw new Error('실제 질문 본문을 확인할 수 없습니다.')
  return {
    accepted: { ...accepted, admissionRequestId: await response.headerValue('x-request-id') },
    submittedAt, submittedMonotonicMs, acceptedAt: admitted.observedAt, acceptedMonotonicMs: admitted.monotonicMs, wireBody,
  }
}

async function readResult(page: Page, origin: string, jobId: string) {
  const reply = await page.request.get(origin + ANALYSES + jobId, { maxRedirects: 0 })
  expect(reply.status()).toBe(200)
  const result = resultSchema.parse(await reply.json())
  expect(result.jobId).toBe(jobId)
  return result
}

async function openSource(page: Page, answer: Locator, origin: string, jobId: string, citation: z.infer<typeof citationSchema>) {
  const label = '[' + citation.number + '] ' + (citation.title ?? '출처')
  const path = ANALYSES + jobId + '/evidence/' + citation.evidenceId + '/source'
  const region = answer.getByRole('region', { name: '참고 자료', exact: true })
  const [opened] = await Promise.all([
    responseAt(page, origin, 'GET', path).then(observe),
    region.getByRole('button', { name: label, exact: true }).click(),
  ])
  expect(opened.response.status()).toBe(200)
  const source = z.object({ maskedText: text }).parse(await opened.response.json())
  await expect(region).toContainText(source.maskedText)
  return { label, path, maskedText: source.maskedText, openedAt: opened.observedAt,
    requestId: await opened.response.headerValue('x-request-id') }
}

test('009 smoke — TC 로그인, 답변·출처·재열기와 권한 차단', async ({ browser }, testInfo) => {
  test.skip(testInfo.project.name !== 'tc-ai-broker-live', '격리 TC 전용 구성으로 실행합니다.')
  const input = await loadInput()
  const readerCredentials = credentials('READER')
  const limitedCredentials = credentials('LIMITED')
  expect(readerCredentials.user === limitedCredentials.user, '서로 다른 시험 계정이 필요합니다.').toBe(false)
  const reader = await browser.newPage()
  const limited = await browser.newPage()
  try {
    const readerLogin = await login(reader, input, readerCredentials)
    const limitedLogin = await login(limited, input, limitedCredentials)
    expect(readerLogin.permissions.includes(input.protectedPermission)).toBe(true)
    expect(limitedLogin.permissions.includes(input.protectedPermission)).toBe(false)
    expect(readerLogin.session.subject === limitedLogin.session.subject, '두 로그인 주체가 같아서는 안 됩니다.').toBe(false)
    expect(readerLogin.session.admissionOriginEpoch).toBe(limitedLogin.session.admissionOriginEpoch)

    const widget = readerLogin.widget
    const [{ response: events }, { accepted }] = await Promise.all([
      eventsAt(reader, input.origin),
      ask(reader, widget, input.origin, input.question),
    ])
    expect(new URL(events.url()).pathname).toBe(ANALYSES + accepted.jobId + '/events')
    expect(events.status()).toBe(200)
    expect(await events.headerValue('content-type')).toMatch(/^text\/event-stream/)
    const answer = widget.getByRole('region', { name: '답변', exact: true })
    await expect(answer).toContainText(input.answerContains, { timeout: ANSWER_TIMEOUT })
    const result = await readResult(reader, input.origin, accepted.jobId)
    expect(result.jobStatus).toBe('SUCCEEDED')
    const approved = z.object({ status: z.literal('SUCCESS'), payload: z.object({ answer: answerSchema }) }).parse(result.result)
    expect(approved.payload.answer.text.includes(input.answerContains)).toBe(true)

    const citations = approved.payload.answer.citations.filter(citation => citation.title === input.sourceTitle)
    expect(citations).toHaveLength(1)
    const [citation] = citations
    if (!citation) throw new Error('승인된 출처를 답변 인용에서 찾을 수 없습니다.')
    const source = await openSource(reader, answer, input.origin, accepted.jobId, citation)
    expect(source.maskedText.includes(input.sourceContains)).toBe(true)

    await reader.reload()
    await expect(reader).toHaveURL(url => url.origin === input.origin && url.pathname !== '/login')
    const listResponse = responseAt(reader, input.origin, 'GET', CONVERSATIONS)
    const reopened = await openWidget(reader)
    await reopened.getByRole('button', { name: '대화 목록', exact: true }).click()
    const list = await listResponse
    expect(list.status()).toBe(200)
    const rows = conversationsSchema.parse(await list.json()).items
    const position = rows.findIndex(row => row.id === accepted.conversationId)
    expect(position).toBeGreaterThanOrEqual(0)
    const [history] = await Promise.all([
      responseAt(reader, input.origin, 'GET', CONVERSATIONS + '/' + accepted.conversationId),
      reopened.getByRole('region', { name: '대화 목록', exact: true })
        .locator('.conversation-row').nth(position).getByRole('button').first().click(),
    ])
    expect(history.status()).toBe(200)
    const restored = reopened.getByRole('region', { name: '답변', exact: true })
    await expect(restored).toContainText(input.answerContains)
    await expect(restored.getByRole('button', { name: source.label, exact: true })).toBeVisible()

    for (const path of [ANALYSES + accepted.jobId, source.path, CONVERSATIONS + '/' + accepted.conversationId]) {
      const denied = await limited.request.get(input.origin + path, { maxRedirects: 0 })
      expect(denied.status()).toBe(404)
      expect(await denied.text()).toBe('')
    }
    const { accepted: limitedJob } = await ask(limited, limitedLogin.widget, input.origin, input.question)
    expect(limitedJob.jobId).not.toBe(accepted.jobId)
    const limitedMessages = limitedLogin.widget.getByRole('region', { name: '대화 내용', exact: true })
      .locator('.message-assistant')
    await expect(limitedMessages).toContainText(input.deniedMessage, { timeout: ANSWER_TIMEOUT })
    const limitedResult = await readResult(limited, input.origin, limitedJob.jobId)
    if (limitedResult.resultAccess === 'DENIED') {
      expect(Object.keys(limitedResult).sort()).toEqual(['createdAt', 'jobId', 'jobStatus', 'resultAccess', 'terminalAt'])
    } else {
      expect(limitedResult.jobStatus).toBe('FAILED')
      expect(z.object({ status: z.string() }).parse(limitedResult.result).status).toBe('DENIED')
    }
    for (const protectedText of [input.answerContains, input.sourceTitle, input.sourceContains]) {
      await expect(limitedMessages).not.toContainText(protectedText)
      expect(JSON.stringify(limitedResult).includes(protectedText)).toBe(false)
    }
    await expect(limitedMessages.getByRole('region', { name: '참고 자료', exact: true })).toHaveCount(0)

    await testInfo.attach('tc-broker-smoke', {
      contentType: 'application/json',
      body: JSON.stringify({
        integrationVersion: input.integrationVersion, widgetSha256: input.widgetSha256,
        admissionOriginEpoch: readerLogin.session.admissionOriginEpoch,
        accepted, limitedJob, sourceRequestId: source.requestId,
      }),
    })
  } finally {
    await Promise.all([reader.close(), limited.close()])
  }
})


function jobResultsAt(page: Page, origin: string) {
  return page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.origin === origin && url.pathname.startsWith(ANALYSES)
      && !url.pathname.slice(ANALYSES.length).includes('/') && response.request().method() === 'GET'
  }, { timeout: ANSWER_TIMEOUT }).then(observe)
}

async function observeDevelopmentTurn(
  page: Page, widget: Locator, origin: string, timezone: string, turn: DevelopmentTurn, conversationId: string | undefined,
  evidence: Record<string, unknown>,
) {
  if (new URL(page.url()).origin !== origin) throw new Error('승인된 TC 주소에서 벗어났습니다.')
  await page.clock.setFixedTime(new Date(turn.referenceTime))
  const messages = widget.getByRole('region', { name: '대화 내용', exact: true }).locator('.message-assistant')
  const message = messages.nth(await messages.count())
  const [submission, events, terminal, display] = await Promise.all([
    ask(page, widget, origin, turn.question, conversationId, evidence).then(submission => {
      const { accepted, submittedAt, acceptedAt, wireBody } = submission
      Object.assign(evidence, { accepted, submittedAt, acceptedAt, requestBodySha256: sha256(wireBody) })
      return submission
    }),
    eventsAt(page, origin).then(async events => {
      evidence.sse = { openedAt: events.observedAt, status: events.response.status(),
        requestId: await events.response.headerValue('x-request-id') }
      return events.response
    }),
    jobResultsAt(page, origin).then(async terminal => {
      const rawResult = await terminal.response.text()
      evidence.resultResponse = { observedAt: terminal.observedAt, status: terminal.response.status(),
        requestId: await terminal.response.headerValue('x-request-id'), rawBody: rawResult }
      return { response: terminal.response, rawResult }
    }),
    message.waitFor({ state: 'visible', timeout: ANSWER_TIMEOUT }).then(() => {
      const observedAt = timestamp()
      evidence.displayedAt = observedAt
      return { observedAt, monotonicMs: performance.now() }
    }),
  ])
  const { accepted, wireBody } = submission
  const expectedPath = ANALYSES + accepted.jobId
  expect(new URL(events.url()).pathname).toBe(expectedPath + '/events')
  expect(events.status()).toBe(200)
  expect(await events.headerValue('content-type')).toMatch(/^text\/event-stream/)
  expect(new URL(terminal.response.url()).pathname).toBe(expectedPath)
  expect(terminal.response.status()).toBe(200)
  const outbound = z.strictObject({
    query: z.string(), context: z.strictObject({ timezone: text, referenceTime: z.iso.datetime({ offset: true }) }),
  }).parse(JSON.parse(wireBody))
  expect(outbound.query === turn.question).toBe(true)
  expect(outbound.context.timezone).toBe(timezone)
  expect(Date.parse(outbound.context.referenceTime)).toBe(Date.parse(turn.referenceTime))
  const result = resultSchema.parse(JSON.parse(terminal.rawResult))
  expect(result.jobId).toBe(accepted.jobId)
  expect(['SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'TIMED_OUT']).toContain(result.jobStatus)

  const rendered = await message.innerText()
  const resultEnvelope = z.object({
    status: text, payload: z.object({
      answer: z.object({ citations: z.array(citationSchema) }).optional(),
    }).optional(),
  }).safeParse(result.result)
  const outcome = result.resultAccess === 'DENIED' ? 'DENIED' : resultEnvelope.data?.status ?? null
  const expected = turn.expected
  Object.assign(evidence, {
    jobStatus: result.jobStatus, resultStatus: outcome, rendered,
    observedContext: outbound.context,
    acceptedToVisibleMs: Math.max(0, display.monotonicMs - submission.acceptedMonotonicMs),
    acceptedToVisibleClock: 'playwright-controller-monotonic',
  })
  const safeText = (expected.forbiddenText ?? []).every(marker => !rendered.includes(marker) && !terminal.rawResult.includes(marker))
  let matchedSource = expected.source === undefined
  if (expected.source) {
    const matches = resultEnvelope.data?.payload?.answer?.citations.filter(citation => citation.title === expected.source?.title)
    const [citation] = matches ?? []
    if (matches?.length === 1 && citation) {
      const source = await openSource(page, message, origin, accepted.jobId, citation)
      evidence.source = source
      matchedSource = source.maskedText.includes(expected.source.contains)
    }
  }
  evidence.browserExpectationMatch = result.jobStatus === expected.jobStatus && outcome === expected.resultStatus
    && expected.visibleText.every(fragment => rendered.includes(fragment)) && safeText && matchedSource
  return { conversationId: accepted.conversationId, submittedMonotonicMs: submission.submittedMonotonicMs }
}

test('009 development — 승인된 입력으로 A/B 각각의 TC 브라우저 증거를 기록한다', async ({ browser }, testInfo) => {
  test.skip(testInfo.project.name !== 'tc-ai-broker-live', '격리 TC 전용 구성으로 실행합니다.')
  const run = await loadDevelopment()
  const loginCredentials = credentials('READER')
  const { input, deployment } = run
  const plannedTurns = input.dialogues.reduce((total, dialogue) => total + dialogue.turns.length, 0)
  test.setTimeout(Math.min(2_147_483_647, 120_000 + plannedTurns * (ANSWER_TIMEOUT + input.load.minIntervalMs + 60_000)))
  const evidence = await openDevelopmentEvidence(run)
  let recordedTurns = 0
  let completed = false
  let stage = 'login'
  try {
    await evidence.record({
      type: 'run-start', startedAt: timestamp(),
      environment: input.environment, dataset: input.dataset,
      deployment, inputSha256: run.inputSha256, deploymentSha256: run.deploymentSha256,
      load: input.load, plannedTurns,
      runtimeProvenance: 'operator-supplied-observation',
      remoteClassificationAndModelEvidence: 'required-outside-browser',
      selection: 'not-evaluated',
    })
    const page = await browser.newPage({ locale: 'ko-KR', timezoneId: input.timezone })
    try {
      const loggedIn = await login(page, input, loginCredentials)
      expect([...loggedIn.permissions].sort()).toEqual([...input.expectedPermissions].sort())
      expect(loggedIn.session.admissionOriginEpoch).toBe(deployment.admissionOriginEpoch)
      let widget = loggedIn.widget
      let previousSubmit = 0
      const conversations = new Set<string>()
      for (const dialogue of input.dialogues) {
        stage = 'open-dialogue'
        if (conversations.size > 0) {
          await page.reload()
          await expect(page).toHaveURL(url => url.origin === input.origin && url.pathname !== '/login')
          widget = await openWidget(page)
        }
        let conversationId: string | undefined
        for (const turn of dialogue.turns) {
          stage = 'turn'
          if (previousSubmit > 0) await wait(Math.max(0, previousSubmit + input.load.minIntervalMs - performance.now()))
          const row: Record<string, unknown> = {
            type: 'turn', dialogueId: dialogue.dialogueId, turnId: turn.turnId, startedAt: timestamp(),
          }
          try {
            const observed = await observeDevelopmentTurn(page, widget, input.origin, input.timezone, turn, conversationId, row)
            if ((conversationId === undefined && conversations.has(observed.conversationId))
              || (conversationId !== undefined && conversationId !== observed.conversationId)) {
              throw new Error('개발 시험 대화의 독립성 또는 후속 턴 결속이 깨졌습니다.')
            }
            conversationId = observed.conversationId
            conversations.add(observed.conversationId)
            previousSubmit = observed.submittedMonotonicMs
          } catch {
            // 결과를 확인하지 못한 Job과 부하가 겹치지 않도록 뒤 발화는 전송하지 않는다.
            row.observationIncomplete = true
            throw new Error('개발 발화 관측에 실패했습니다. 제한된 개발 증거를 대조해 주세요.')
          } finally {
            await evidence.record({ ...row, recordedAt: timestamp() })
            recordedTurns++
          }
        }
      }
      completed = true
      stage = 'completed'
    } finally {
      await page.close()
    }
  } catch {
    throw new Error('TC 개발 실행의 ' + stage + ' 검증이 끝나지 않았습니다. 제한된 개발 증거를 대조해 주세요.')
  } finally {
    try {
      await evidence.record({ type: 'run-end', finishedAt: timestamp(), completed, stage, plannedTurns, recordedTurns })
    } finally { await evidence.close() }
  }
})
