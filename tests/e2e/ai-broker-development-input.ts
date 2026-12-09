import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, open, readFile, realpath, stat, unlink } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

const text = z.string().trim().min(1)
const safeId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
const sha = z.string().regex(/^[a-f0-9]{64}$/)
const imageDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/)
const isoTime = z.iso.datetime({ offset: true })
const permissions = z.array(z.string().regex(/^[A-Z0-9_]+$/)).min(1)

export const candidateSchema = z.strictObject({
  environment: z.literal('isolated'),
  origin: text,
  integrationVersion: text,
  widgetSha256: sha,
})

const sharedConditions = z.strictObject({
  brokerImageDigest: imageDigest,
  tcFrontImageDigest: imageDigest,
  tcBackendImageDigest: imageDigest,
  tcSnapshotRevision: text,
  documentIndexRevision: text,
  modelProfilesSha256: sha,
  sharedRegistrationInputsSha256: sha,
  budgetsAndCapacitySha256: sha,
  backgroundLoadSha256: sha,
  testActorRef: safeId,
})

const registrationA = z.strictObject({ revision: text, contrastExamplesEnabled: z.literal(false) })
const registrationB = z.strictObject({
  revision: text, contrastExamplesEnabled: z.literal(true), approvedContrastExamplesSha256: sha,
})
const turnSchema = z.strictObject({
  turnId: safeId,
  question: text,
  referenceTime: isoTime,
  expected: z.strictObject({
    jobStatus: z.enum(['SUCCEEDED', 'PARTIAL', 'FAILED']),
    resultStatus: text,
    visibleText: z.array(text).min(1),
    forbiddenText: z.array(text).optional(),
    source: z.strictObject({ title: text, contains: text }).optional(),
  }),
})

const developmentSchema = candidateSchema.extend({
  dataset: z.literal('deidentified-development'),
  testClusterUid: z.uuid(),
  pairId: safeId,
  timezone: text,
  expectedPermissions: permissions,
  load: z.strictObject({ mode: z.literal('serial'), minIntervalMs: z.number().int().nonnegative().max(2_147_483_647) }),
  conditions: sharedConditions,
  variants: z.strictObject({ A: registrationA, B: registrationB }),
  dialogues: z.array(z.strictObject({ dialogueId: safeId, turns: z.array(turnSchema).min(1) })).min(1),
})

const deploymentSchema = candidateSchema.extend({
  pairId: safeId,
  runId: safeId,
  arm: z.enum(['A', 'B']),
  approvedInputSha256: sha,
  conditions: sharedConditions,
  activeRegistration: z.union([registrationA, registrationB]),
  admissionOriginEpoch: z.string().regex(/^[1-9]\d*$/),
  testClusterUid: z.uuid(),
  oldGatewayBlocked: z.literal(true),
  observedAt: z.iso.datetime(),
  observationRef: safeId,
})

export type Candidate = z.infer<typeof candidateSchema>
export type DevelopmentTurn = z.infer<typeof turnSchema>

export function requiredEnv(name: string): string {
  const value = process.env[name]
  if (!value?.trim()) throw new Error(name + ' 환경 변수가 필요합니다.')
  return value
}

export function isolatedOrigin(value: string): string {
  const url = URL.parse(value)
  if (!url || url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('격리 시험 주소는 경로 없는 HTTPS origin 또는 로컬 루프백 origin이어야 합니다.')
  }
  return url.origin
}

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

async function approvedFile<S extends z.ZodType>(key: string, schema: S): Promise<{ data: z.infer<S>; digest: string }> {
  const path = requiredEnv(key)
  let raw: Buffer
  let value: unknown
  try {
    raw = await readFile(path)
    value = JSON.parse(raw.toString('utf8'))
  } catch { throw new Error(key + ' 승인 입력 파일을 읽을 수 없습니다.') }
  const result = schema.safeParse(value)
  if (!result.success) throw new Error(key + ' 승인 입력 파일의 개발 시험 계약을 확인해 주세요.')
  return { data: result.data, digest: sha256(raw) }
}

async function restrictedDirectory(): Promise<string> {
  const path = requiredEnv('NORI_TC_AI_BROKER_DEVELOPMENT_EVIDENCE_DIR')
  if (!isAbsolute(path)) throw new Error('증거 저장소는 사전에 만든 절대 경로여야 합니다.')
  const directory = await realpath(path)
  const repository = await realpath(fileURLToPath(new URL('../../', import.meta.url)))
  const fromRepository = relative(repository, directory)
  if (fromRepository === '' || (!isAbsolute(fromRepository) && fromRepository !== '..' && !fromRepository.startsWith('..' + sep))) {
    throw new Error('개발 증거 저장소는 저장소 작업 트리 밖에 있어야 합니다.')
  }
  const info = await stat(directory)
  // Windows에서는 운영자가 미리 제한한 ACL의 시험 저장소를 지정합니다.
  if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o007) !== 0)) {
    throw new Error('접근이 제한된 개발 증거 디렉터리가 필요합니다.')
  }
  await access(directory, constants.W_OK)
  return directory
}

export async function loadDevelopment() {
  const origin = isolatedOrigin(requiredEnv('NORI_TC_AI_BROKER_TEST_ORIGIN'))
  const arm = z.enum(['A', 'B']).safeParse(requiredEnv('NORI_TC_AI_BROKER_DEVELOPMENT_ARM'))
  if (!arm.success) throw new Error('개발 시험 실행 구간은 A 또는 B여야 합니다.')
  const approved = await approvedFile('NORI_TC_AI_BROKER_DEVELOPMENT_FILE', developmentSchema)
  const observed = await approvedFile('NORI_TC_AI_BROKER_DEVELOPMENT_DEPLOYMENT_FILE', deploymentSchema)
  const input = approved.data
  const deployment = observed.data
  if (origin !== isolatedOrigin(input.origin) || origin !== isolatedOrigin(deployment.origin)
    || input.pairId !== deployment.pairId || input.testClusterUid !== deployment.testClusterUid
    || arm.data !== deployment.arm || approved.digest !== deployment.approvedInputSha256
    || input.integrationVersion !== deployment.integrationVersion || input.widgetSha256 !== deployment.widgetSha256
    || JSON.stringify(input.conditions) !== JSON.stringify(deployment.conditions)
    || JSON.stringify(input.variants[arm.data]) !== JSON.stringify(deployment.activeRegistration)
    || input.variants.A.revision === input.variants.B.revision || Date.parse(deployment.observedAt) > Date.now()) {
    throw new Error('실행 주소, 입력 지문, A/B 등록, 런타임 관측 또는 공통 비교 조건이 승인 기록과 다릅니다.')
  }
  try { new Intl.DateTimeFormat('ko-KR', { timeZone: input.timezone }) }
  catch { throw new Error('승인된 개발 시험 시간대가 올바르지 않습니다.') }

  const dialogues = input.dialogues.map(dialogue => dialogue.dialogueId)
  const turns = input.dialogues.flatMap(dialogue => dialogue.turns.map(turn => turn.turnId))
  if (new Set(dialogues).size !== dialogues.length || new Set(turns).size !== turns.length
    || new Set(input.expectedPermissions).size !== input.expectedPermissions.length) {
    throw new Error('개발 입력의 대화, 발화 또는 권한 식별자가 중복됩니다.')
  }
  return { input: { ...input, origin }, deployment, inputSha256: approved.digest, deploymentSha256: observed.digest,
    directory: await restrictedDirectory() }
}

export async function openDevelopmentEvidence(run: Awaited<ReturnType<typeof loadDevelopment>>) {
  const { directory, deployment } = run
  const stem = deployment.pairId + '.' + deployment.runId
  const lockPath = join(directory, stem + '.lock')
  // 같은 보호 저장소를 사용하는 한 실행 쌍의 A/B가 동시에 시작하지 않게 한다.
  const lock = await open(lockPath, 'wx', 0o600)
  async function unlock() {
    try { await lock.close() } finally { await unlink(lockPath) }
  }
  try {
    const file = await open(join(directory, stem + '.' + deployment.arm + '.jsonl'), 'wx', 0o600)
    return {
      async record(value: unknown) {
        await file.writeFile(JSON.stringify(value) + '\n', 'utf8')
        await file.sync()
      },
      async close() {
        try { await file.close() } finally { await unlock() }
      },
    }
  } catch (error) {
    await unlock()
    throw error
  }
}
