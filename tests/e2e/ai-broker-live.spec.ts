import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { z } from 'zod'

const text = z.string().trim().min(1)
const inputSchema = z.strictObject({
  environment: z.literal('isolated'),
  origin: text,
  integrationVersion: text,
  widgetSha256: z.string().regex(/^[a-f0-9]{64}$/),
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
const answerSchema = z.object({
  kind: z.literal('ANSWER'),
  text,
  citations: z.array(z.object({ evidenceId: z.uuid(), number: z.number().int().positive(), title: z.string().nullable() })),
})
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
type Role = 'READER' | 'LIMITED'

function requiredEnv(name: string): string {
  const value = process.env[name]
  if (!value?.trim()) throw new Error(name + ' 환경 변수가 필요합니다.')
  return value
}

function isolatedOrigin(value: string): string {
  const url = URL.parse(value)
  if (!url || url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('격리 시험 주소는 경로 없는 HTTPS origin 또는 로컬 루프백 origin이어야 합니다.')
  }
  return url.origin
}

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

async function login(page: Page, input: Input, role: Role, creds: Record<Role, { user: string; password: string }>) {
  const [asset] = await Promise.all([
    responseAt(page, input.origin, 'GET', ASSET),
    page.goto(input.origin + '/login'),
  ])
  await expect(page).toHaveURL(input.origin + '/login')
  expect(asset.status()).toBe(200)
  expect(new URL(asset.url()).searchParams.get('v')).toBe(input.integrationVersion)
  expect(createHash('sha256').update(await asset.body()).digest('hex')).toBe(input.widgetSha256)

  // 입력 동작의 실패 로그에 로그인 값이 포함되지 않게 한다.
  try {
    await page.locator('#userId').fill(creds[role].user)
    await page.locator('#password').fill(creds[role].password)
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
  expect(user.data.permissionCodes.includes(input.protectedPermission)).toBe(role === 'READER')

  const widget = await openWidget(page)
  const response = await page.request.get(input.origin + API + '/session', { maxRedirects: 0 })
  expect(response.status()).toBe(200)
  const session = sessionSchema.parse(await response.json())
  expect(session.integrationVersion).toBe(input.integrationVersion)
  return { widget, session }
}

async function ask(page: Page, widget: Locator, input: Input) {
  await widget.getByRole('textbox', { name: '질문', exact: true }).fill(input.question)
  const [issued, response] = await Promise.all([
    responseAt(page, input.origin, 'POST', API + '/admission-origin'),
    responseAt(page, input.origin, 'POST', API + '/v1/query'),
    widget.getByRole('button', { name: '보내기', exact: true }).click(),
  ])
  expect(issued.status()).toBe(200)
  const receipt = originReceiptSchema.parse(await issued.json())
  expect(await response.request().headerValue('idempotency-key') === receipt.idempotencyKey).toBe(true)
  expect(await response.request().headerValue('x-nori-ai-admission-origin') === receipt.originProof).toBe(true)
  expect(response.status()).toBe(202)
  const accepted = acceptedSchema.parse(await response.json())
  expect(accepted.queuePosition).toBeGreaterThanOrEqual(0)
  return { ...accepted, admissionRequestId: await response.headerValue('x-request-id') }
}

async function readResult(page: Page, origin: string, jobId: string) {
  const reply = await page.request.get(origin + ANALYSES + jobId, { maxRedirects: 0 })
  expect(reply.status()).toBe(200)
  const result = resultSchema.parse(await reply.json())
  expect(result.jobId).toBe(jobId)
  return result
}

test('009 smoke — TC 로그인, 답변·출처·재열기와 권한 차단', async ({ browser }, testInfo) => {
  test.skip(testInfo.project.name !== 'tc-ai-broker-live', '격리 TC 전용 구성으로 실행합니다.')
  const input = await loadInput()
  const credentials = {
    READER: { user: requiredEnv('NORI_TC_AI_BROKER_READER_USER'), password: requiredEnv('NORI_TC_AI_BROKER_READER_PASSWORD') },
    LIMITED: { user: requiredEnv('NORI_TC_AI_BROKER_LIMITED_USER'), password: requiredEnv('NORI_TC_AI_BROKER_LIMITED_PASSWORD') },
  }
  expect(credentials.READER.user === credentials.LIMITED.user, '서로 다른 시험 계정이 필요합니다.').toBe(false)
  const reader = await browser.newPage()
  const limited = await browser.newPage()
  try {
    const readerLogin = await login(reader, input, 'READER', credentials)
    const limitedLogin = await login(limited, input, 'LIMITED', credentials)
    expect(readerLogin.session.subject === limitedLogin.session.subject, '두 로그인 주체가 같아서는 안 됩니다.').toBe(false)
    expect(readerLogin.session.admissionOriginEpoch).toBe(limitedLogin.session.admissionOriginEpoch)

    const widget = readerLogin.widget
    const [events, accepted] = await Promise.all([
      reader.waitForResponse(response => {
        const url = new URL(response.url())
        return url.origin === input.origin && url.pathname.startsWith(ANALYSES) && url.pathname.endsWith('/events')
          && response.request().method() === 'GET'
      }),
      ask(reader, widget, input),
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
    const sourceLabel = '[' + citation.number + '] ' + input.sourceTitle
    const sourcePath = ANALYSES + accepted.jobId + '/evidence/' + citation.evidenceId + '/source'
    const source = answer.getByRole('region', { name: '참고 자료', exact: true })
    const [opened] = await Promise.all([
      responseAt(reader, input.origin, 'GET', sourcePath),
      source.getByRole('button', { name: sourceLabel, exact: true }).click(),
    ])
    expect(opened.status()).toBe(200)
    const sourceBody = z.object({ maskedText: text }).parse(await opened.json())
    expect(sourceBody.maskedText.includes(input.sourceContains)).toBe(true)
    await expect(source).toContainText(input.sourceContains)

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
    await expect(restored.getByRole('button', { name: sourceLabel, exact: true })).toBeVisible()

    for (const path of [ANALYSES + accepted.jobId, sourcePath, CONVERSATIONS + '/' + accepted.conversationId]) {
      const denied = await limited.request.get(input.origin + path, { maxRedirects: 0 })
      expect(denied.status()).toBe(404)
      expect(await denied.text()).toBe('')
    }
    const limitedJob = await ask(limited, limitedLogin.widget, input)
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
        accepted, limitedJob, sourceRequestId: await opened.headerValue('x-request-id'),
      }),
    })
  } finally {
    await Promise.all([reader.close(), limited.close()])
  }
})
