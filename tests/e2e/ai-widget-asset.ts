import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const LEGACY_VERSION = '1.0.6'
const LEGACY_SHA256 = '58254fff8b7bcc20e778592dc7d11423baf754ce212395027664fc21c179ecf9'
const WIDGET_ENTRY = 'META-INF/ai-integration/widget.js'
const VERSION_ENTRY = 'META-INF/ai-integration/version.properties'

function requiredEnv(name: string) {
  const value = process.env[name]
  if (!value) throw new Error(`위젯 시험 환경 변수 ${name}이 필요합니다.`)
  return value
}

export function packagedWidget(legacy: boolean) {
  const dist = resolve(requiredEnv('NORI_TC_FRONT_DIST'))
  const jar = resolve(requiredEnv('NORI_TC_WIDGET_JAR'))
  const version = requiredEnv('NORI_TC_EXPECTED_VERSION')
  const sha256 = requiredEnv('NORI_TC_WIDGET_EXPECTED_SHA256')
  if (legacy && (version !== LEGACY_VERSION || sha256 !== LEGACY_SHA256)) {
    throw new Error('구판 위젯 시험은 1.0.6 버전과 고정 SHA-256이 필요합니다.')
  }
  if (!legacy && version === LEGACY_VERSION) throw new Error('후보 위젯 버전을 지정해 주세요.')
  const scratch = mkdtempSync(join(tmpdir(), 'nori-tc-widget-'))
  try {
    execFileSync('jar', ['--extract', '--file', jar, WIDGET_ENTRY, VERSION_ENTRY], { cwd: scratch })
    const bytes = readFileSync(join(scratch, WIDGET_ENTRY))
    const versionProperty = readFileSync(join(scratch, VERSION_ENTRY), 'utf8').trim()
    if (versionProperty !== `integrationVersion=${version}`) throw new Error('스타터 JAR의 위젯 버전이 기대값과 다릅니다.')
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
      throw new Error('스타터 JAR의 위젯 SHA-256이 빌드 기대값과 다릅니다.')
    }
    return { bytes, dist, version, sha256 }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

// 일반 화면 시험의 mock 응답은 로컬 위젯을 사용하며 JAR 대조는 위 전용 시험에서 수행합니다.
export const widgetResponse = {
  status: 200,
  contentType: 'application/javascript',
  get body() { return readFileSync(resolve('../nori-ai-integration/front/dist/widget.js')) },
}
