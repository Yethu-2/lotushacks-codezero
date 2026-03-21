import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { IAgoraRTCClient, IAgoraRTCRemoteUser, ILocalAudioTrack, ILocalVideoTrack } from 'agora-rtc-sdk-ng'
import './App.css'
import { supabase, supabaseConfigError, supabaseConfigured } from './supabaseClient'

type AuthMode = 'signin' | 'signup'

type UserRole = 'student' | 'teacher'

type AuthedUser = {
  email: string
  displayName?: string
  role: UserRole
}

type StudyPlanItem = {
  id: string
  dayIndex: number
  isoDate: string
  label: string
  status: 'past' | 'today' | 'planned' | 'locked'
  skillFocus: string
  objective: string
  etaMinutes: number
  progress: number
  milestone?: string
}

const EXAM_DATE_STORAGE_KEY = 'ielts_exam_date_v1'
const STUDY_PLAN_STORAGE_KEY_PREFIX = 'ielts_study_plan_v1_'

let agoraSdkPromise: Promise<typeof import('agora-rtc-sdk-ng')> | null = null
function preloadAgoraSdk() {
  if (!agoraSdkPromise) agoraSdkPromise = import('agora-rtc-sdk-ng')
  return agoraSdkPromise
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        id?: {
          initialize: (options: {
            client_id: string
            callback: (response: { credential?: string }) => void
            auto_select?: boolean
            cancel_on_tap_outside?: boolean
          }) => void
          renderButton: (
            parent: HTMLElement,
            options: {
              type?: 'standard' | 'icon'
              theme?: 'outline' | 'filled_blue' | 'filled_black'
              size?: 'large' | 'medium' | 'small'
              text?: 'signin_with' | 'signup_with' | 'continue_with' | 'signin'
              shape?: 'rectangular' | 'pill' | 'circle' | 'square'
              logo_alignment?: 'left' | 'center'
              width?: number
            },
          ) => void
          cancel: () => void
        }
      }
    }
  }
}

function clamp(n: number, min: number, max: number) {
  return Math.min(max, Math.max(min, n))
}

function startOfDay(d: Date) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate())
}

function addDays(d: Date, days: number) {
  const next = new Date(d)
  next.setDate(next.getDate() + days)
  return next
}

function toIsoDate(d: Date) {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function parseIsoDate(value: string) {
  const [y, m, d] = value.split('-').map((n) => Number(n))
  if (!y || !m || !d) return null
  const dt = new Date(y, m - 1, d)
  if (Number.isNaN(dt.getTime())) return null
  return dt
}

function daysBetweenInclusive(from: Date, to: Date) {
  const a = startOfDay(from).getTime()
  const b = startOfDay(to).getTime()
  const diff = Math.round((b - a) / (1000 * 60 * 60 * 24))
  return diff + 1
}

function formatDayLabel(d: Date) {
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
}

function generateStudyPlan(nextExamIso: string, seed: number): StudyPlanItem[] {
  const today = startOfDay(new Date())
  const exam = parseIsoDate(nextExamIso)
  if (!exam) return []
  const totalDays = clamp(daysBetweenInclusive(today, exam), 1, 45)

  const focuses = [
    {
      tag: 'Speaking',
      objectives: ['Master Part 2 Cue Cards', 'Fluency drills + shadowing', 'Story arcs & structure'],
    },
    {
      tag: 'Writing',
      objectives: ['Task 2 thesis + coherence', 'Task 1 trend language', 'Band 7 grammar patterns'],
    },
    {
      tag: 'Listening',
      objectives: ['Section 3 traps', 'Note-taking speed run', 'Map + diagram accuracy'],
    },
    {
      tag: 'Reading',
      objectives: ['True/False/NG strategy', 'Skimming vs scanning', 'Time-boxed passages'],
    },
  ]

  const rotated = focuses.map((_, i) => focuses[(i + seed) % focuses.length])
  const plan: StudyPlanItem[] = []

  for (let i = 0; i < totalDays; i += 1) {
    const date = addDays(today, i)
    const iso = toIsoDate(date)
    const label = i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : `Day ${i + 1}`
    const status: StudyPlanItem['status'] = i === 0 ? 'today' : i <= 3 ? 'planned' : 'locked'
    const focus = rotated[i % rotated.length]
    const objective = focus.objectives[(i + seed) % focus.objectives.length]
    const etaMinutes = 30 + ((i + seed) % 4) * 15
    const milestone = i > 0 && i % 7 === 0 ? 'Mock Test Sunday' : undefined

    plan.push({
      id: `${iso}-${i}`,
      dayIndex: i,
      isoDate: iso,
      label,
      status,
      skillFocus: focus.tag,
      objective,
      etaMinutes,
      progress: clamp(((i + 2 + seed) % 10) / 10, 0.1, 0.95),
      milestone,
    })
  }

  return plan
}

function isValidEmail(value: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())
}

function decodeJwtPayload(token: string) {
  const parts = token.split('.')
  if (parts.length < 2) return null
  const base64Url = parts[1]
  const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/')
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')
  try {
    const json = window.atob(padded)
    return JSON.parse(json) as Record<string, unknown>
  } catch {
    return null
  }
}

function rankForXp(xp: number) {
  if (xp >= 90) return { name: 'Legend', color: 'rankLegend' }
  if (xp >= 70) return { name: 'Scholar', color: 'rankScholar' }
  if (xp >= 45) return { name: 'Challenger', color: 'rankChallenger' }
  if (xp >= 20) return { name: 'Rookie', color: 'rankRookie' }
  return { name: 'Newcomer', color: 'rankNewcomer' }
}

function Icon({
  name,
  className,
  title,
}: {
  name:
    | 'spark'
    | 'shield'
    | 'coin'
    | 'bolt'
    | 'trophy'
    | 'book'
    | 'wand'
    | 'google'
    | 'flame'
    | 'crown'
    | 'camera'
    | 'calendar'
    | 'lock'
    | 'plan'
    | 'sync'
    | 'flag'
  className?: string
  title?: string
}) {
  const paths: Record<typeof name, string> = {
    spark:
      'M12 2l1.6 5.2L19 9l-5.4 1.8L12 16l-1.6-5.2L5 9l5.4-1.8L12 2Z',
    shield:
      'M12 2l8 4v6c0 5-3.4 9.4-8 10-4.6-.6-8-5-8-10V6l8-4Z',
    coin: 'M12 2c4.4 0 8 2.2 8 5s-3.6 5-8 5-8-2.2-8-5 3.6-5 8-5Zm0 10c4.4 0 8-2.2 8-5v5c0 2.8-3.6 5-8 5s-8-2.2-8-5V7c0 2.8 3.6 5 8 5Zm0 7c4.4 0 8-2.2 8-5v3c0 2.8-3.6 5-8 5s-8-2.2-8-5v-3c0 2.8 3.6 5 8 5Z',
    bolt: 'M13 2 3 14h7l-1 8 11-14h-7l0-6Z',
    trophy:
      'M7 4h10v2h2a2 2 0 0 1 2 2v1a5 5 0 0 1-5 5h-1a6 6 0 0 1-3 3.7V20h3v2H9v-2h3v-2.3A6 6 0 0 1 9 14H8a5 5 0 0 1-5-5V8a2 2 0 0 1 2-2h2V4Zm10 4V6H7v2H5v1a3 3 0 0 0 3 3h1V8h8v4h1a3 3 0 0 0 3-3V8h-2Z',
    book: 'M6 4h10a2 2 0 0 1 2 2v14a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2V6a2 2 0 0 1 2-2Zm0 2v12h10a4 4 0 0 1 2 .6V6H6Z',
    wand: 'M4 21l9.2-9.2 2 2L6 23H4v-2Zm11.3-11.3 2-2 2 2-2 2-2-2ZM14.2 3.8l2-2 2 2-2 2-2-2ZM5.7 12.3l2-2 2 2-2 2-2-2Z',
    google:
      'M21.35 11.1H12v2.95h5.35c-.7 2.1-2.7 3.6-5.35 3.6-3.2 0-5.8-2.6-5.8-5.8S8.8 6.05 12 6.05c1.55 0 2.85.55 3.85 1.45l2.1-2.1C16.5 3.95 14.45 3 12 3 7.05 3 3 7.05 3 12s4.05 9 9 9c5.2 0 8.65-3.65 8.65-8.8 0-.6-.05-1.05-.15-1.1Z',
    flame:
      'M13.2 2.3c.4 2-.2 3.6-1.6 5.2-.8.9-1.4 1.8-1.5 3.1 0 .7.2 1.3.7 1.8-.1-1.6.8-2.7 2.1-3.6 1.9-1.3 2.8-3.2 2.3-5.5 2.3 1.9 4 4.6 4 7.6 0 4.6-3.6 8.1-8 8.1s-8-3.5-8-8c0-3.7 2.4-6.6 5.1-8.9-.3 2 .6 3.6 2.1 4.7.2-1.5.9-2.7 2.8-4.5Z',
    crown:
      'M4 7l4 4 4-6 4 6 4-4v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7Zm2 9h12v-3l-3 3-3-5-3 5-3-3v3Z',
    camera:
      'M9 4h6l1 2h3a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h3l1-2Zm3 14a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm0-2.2a1.8 1.8 0 1 1 0-3.6 1.8 1.8 0 0 1 0 3.6Z',
    calendar:
      'M7 2h2v2h6V2h2v2h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2V2Zm14 8H3v10h18V10ZM5 6v2h14V6H5Zm2 6h3v3H7v-3Zm5 0h3v3h-3v-3Z',
    lock: 'M17 10h-1V8a4 4 0 0 0-8 0v2H7a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2Zm-7-2a2 2 0 1 1 4 0v2h-4V8Z',
    plan: 'M6 2h12a2 2 0 0 1 2 2v18l-2-1-2 1-2-1-2 1-2-1-2 1-2-1-2 1V4a2 2 0 0 1 2-2Zm2 6h8v2H8V8Zm0 4h8v2H8v-2Zm0 4h6v2H8v-2Z',
    sync: 'M12 5a7 7 0 0 1 6.5 4.3h-2.2l2.9 2.9 2.8-2.9h-2.1A9 9 0 0 0 3.3 9H5A7 7 0 0 1 12 5Zm0 14a7 7 0 0 1-6.5-4.3h2.2l-2.9-2.9L2 14.7h2.1A9 9 0 0 0 20.7 15H19A7 7 0 0 1 12 19Z',
    flag: 'M6 2h2v2h10l-2 4 2 4H8v10H6V2Z',
  }

  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      role={title ? 'img' : 'presentation'}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      <path d={paths[name]} />
    </svg>
  )
}

function EdulabWordmark({ className }: { className?: string }) {
  return (
    <span className={className ? `edWordmark ${className}` : 'edWordmark'}>
      <span className="edWordEdu">Edu</span>
      <span className="edWordLab">lab</span>
    </span>
  )
}

function SkillDuoIcon({
  name,
  className,
  title,
}: {
  name: 'speaking' | 'listening' | 'writing' | 'reading'
  className?: string
  title?: string
}) {
  const layers: Record<
    typeof name,
    { back: string; front: string; viewBox?: string }
  > = {
    speaking: {
      back: 'M7 11a5 5 0 0 1 10 0v3a5 5 0 0 1-10 0v-3Z',
      front:
        'M12 3a6 6 0 0 0-6 6v5a6 6 0 0 0 5 5.92V22h2v-2.08A6 6 0 0 0 18 14V9a6 6 0 0 0-6-6Z',
    },
    listening: {
      back: 'M12 3a8 8 0 0 0-8 8v2a4 4 0 0 0 4 4h1v-4H8a2 2 0 0 1-2-2v-2a6 6 0 1 1 12 0v2a2 2 0 0 1-2 2h-1v4h1a4 4 0 0 0 4-4v-2a8 8 0 0 0-8-8Z',
      front:
        'M9 13a3 3 0 0 1 6 0v4a3 3 0 0 1-6 0v-4Zm2 0v4a1 1 0 0 0 2 0v-4a1 1 0 0 0-2 0Z',
    },
    writing: {
      back: 'M6 4h9a2 2 0 0 1 2 2v3H6V4Z',
      front:
        'M6 10h11v10a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V10Zm12.7-4.3 1.6 1.6-7.9 7.9-2.2.6.6-2.2 7.9-7.9Z',
    },
    reading: {
      back: 'M6 4h10a2 2 0 0 1 2 2v13a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2V6a2 2 0 0 1 2-2Z',
      front:
        'M6 6v10h10a4 4 0 0 1 2 .6V6H6Zm2 2h6v2H8V8Zm0 4h6v2H8v-2Z',
    },
  }

  const data = layers[name]

  return (
    <svg
      className={className}
      viewBox={data.viewBox ?? '0 0 24 24'}
      role={title ? 'img' : 'presentation'}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      <path d={data.back} className="sdSkillIconBack" />
      <path d={data.front} className="sdSkillIconFront" />
    </svg>
  )
}

type TranscriptItem = {
  id: string
  speaker: 'Examiner' | 'You'
  text: string
}

type PracticeSkill = 'speaking' | 'listening' | 'writing' | 'reading'
type CefrLevel = 'A1' | 'A2' | 'B1' | 'B2' | 'C1' | 'C2'

const PRACTICE_SESSION_STORAGE_KEY = 'ielts_practice_session_v1'
const PART2_TOPIC_OVERRIDE_STORAGE_KEY = 'edulab_part2_topic_override_v1'
const RECENT_PART2_QUERY = 'site:ielts.org OR site:britishcouncil.org "speaking part 2 topics 2026"'

const BAND8_WORD_ALTERNATIVES: Record<string, string> = {
  good: 'exemplary',
  bad: 'detrimental',
  big: 'profound',
}

const EXAMINER_HINT_TITLE = 'Hint keywords'

function formatTimer(seconds: number) {
  const s = Math.max(0, Math.floor(seconds))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
}

function extractBand5Words(text: string) {
  const lowered = text.toLowerCase()
  return Object.keys(BAND8_WORD_ALTERNATIVES).filter((w) =>
    new RegExp(`\\b${w}\\b`, 'i').test(lowered),
  )
}

function levelTargetRange(level: CefrLevel) {
  switch (level) {
    case 'A1':
      return 'Target 3.0 - 4.0'
    case 'A2':
      return 'Target 4.0 - 5.0'
    case 'B1':
      return 'Target 5.0 - 5.5'
    case 'B2':
      return 'Target 5.5 - 6.5'
    case 'C1':
      return 'Target 7.0 - 8.0'
    case 'C2':
      return 'Target 8.5 - 9.0'
  }
}

function levelAura(level: CefrLevel) {
  switch (level) {
    case 'A1':
      return 'bronze'
    case 'A2':
      return 'bronze'
    case 'B1':
      return 'silver'
    case 'B2':
      return 'silver'
    case 'C1':
      return 'gold'
    case 'C2':
      return 'diamond'
  }
}

function LevelPickerOverlay({
  skill,
  onClose,
  onStart,
}: {
  skill: PracticeSkill
  onClose: () => void
  onStart: (level: CefrLevel) => void
}) {
  const [selected, setSelected] = useState<CefrLevel>('B2')
  const levels: CefrLevel[] = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2']
  const skillTitle =
    skill === 'speaking'
      ? 'Speaking'
      : skill === 'listening'
        ? 'Listening'
        : skill === 'writing'
          ? 'Writing'
          : 'Reading'

  return (
    <div className="lpOverlay" role="dialog" aria-label="Level selector">
      <div className="lpSheet">
        <header className="lpTop">
          <div className="lpTitle">Choose your level</div>
          <div className="lpSub">{skillTitle}</div>
          <button className="lpClose" type="button" onClick={onClose}>
            Close
          </button>
        </header>

        <div className="lpRow" role="list">
          {levels.map((lvl) => {
            const active = lvl === selected
            return (
              <button
                key={lvl}
                type="button"
                role="listitem"
                className={`lpCard ${levelAura(lvl)} ${active ? 'active' : ''}`}
                onClick={() => setSelected(lvl)}
                aria-pressed={active}
              >
                <div className="lpLvl">{lvl}</div>
                <div className="lpRange">{levelTargetRange(lvl)}</div>
                <div className="lpGlow" aria-hidden="true" />
                <div className="lpShine" aria-hidden="true" />
              </button>
            )
          })}
        </div>

        <div className="lpFooter">
          <div className="lpPicked">
            Selected <span className="lpMono">{selected}</span>
          </div>
          <button className="lpReady" type="button" onClick={() => onStart(selected)}>
            <span className="lpReadyPulse" aria-hidden="true" />
            Ready to Start
          </button>
        </div>
      </div>
    </div>
  )
}

function PracticePage({
  skill,
  level,
  currentUserId,
  onBack,
  onSaveToCalendar,
}: {
  skill: PracticeSkill
  level: CefrLevel
  currentUserId: string | null
  onBack: () => void
  onSaveToCalendar: () => void
}) {
  const [seconds, setSeconds] = useState(0)
  const [hintOpen, setHintOpen] = useState(false)
  const [finished, setFinished] = useState(false)
  const apiBaseUrl = useMemo(
    () =>
      ((import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim() || 'http://localhost:8787').replace(
        /\/+$/g,
        '',
      ),
    [],
  )

  type McqKey = 'A' | 'B' | 'C' | 'D'
  type McqQuestion = {
    id: string
    question: string
    options: Record<McqKey, string>
    answer: McqKey
    explanation?: string
  }

  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [useWebSources, setUseWebSources] = useState(true)

  const [readingSet, setReadingSet] = useState<{ passage: string; questions: McqQuestion[] } | null>(null)
  const [listeningSet, setListeningSet] = useState<{ script: string; questions: McqQuestion[] } | null>(null)
  const [writingTask, setWritingTask] = useState<{ taskType: 'task1' | 'task2'; prompt: string } | null>(null)

  const [mcqAnswers, setMcqAnswers] = useState<Record<string, McqKey | undefined>>({})
  const [essayDraft, setEssayDraft] = useState('')

  const [audioLoading, setAudioLoading] = useState(false)
  const [audioError, setAudioError] = useState<string | null>(null)

  const [result, setResult] = useState<
    | null
    | {
        band?: number
        percent?: number
        correct?: number
        total?: number
        feedback: string
        actionableFixes?: string[]
        review?: Array<{ id: string; answer: McqKey; explanation?: string | null }>
      }
  >(null)

  useEffect(() => {
    if (finished) return
    const id = window.setInterval(() => setSeconds((s) => s + 1), 1000)
    return () => window.clearInterval(id)
  }, [finished])

  useEffect(() => {
    setSeconds(0)
    setHintOpen(false)
    setFinished(false)
    setError(null)
    setResult(null)
    setMcqAnswers({})
    setEssayDraft('')
    setAudioError(null)

    const run = async () => {
      if (skill === 'reading') {
        setLoading(true)
        try {
          const res = await fetch(`${apiBaseUrl}/api/practice/reading/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              level,
              questionCount: 6,
              useExa: useWebSources,
              passageMode: 'ai',
            }),
          })
          if (!res.ok) throw new Error(`Backend error ${res.status}`)
          const payload = (await res.json()) as { passage?: string; questions?: McqQuestion[] }
          if (!payload?.passage || !Array.isArray(payload?.questions)) throw new Error('Invalid reading set')
          setReadingSet({ passage: payload.passage, questions: payload.questions })
          setListeningSet(null)
          setWritingTask(null)
        } catch (e) {
          const msg = e instanceof Error ? e.message : 'Unable to load reading practice.'
          setError(msg)
        } finally {
          setLoading(false)
        }
      } else if (skill === 'listening') {
        setLoading(true)
        try {
          const res = await fetch(`${apiBaseUrl}/api/practice/listening/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ level, questionCount: 6, useExa: useWebSources }),
          })
          if (!res.ok) throw new Error(`Backend error ${res.status}`)
          const payload = (await res.json()) as { script?: string; questions?: McqQuestion[] }
          if (!payload?.script || !Array.isArray(payload?.questions)) throw new Error('Invalid listening set')
          setListeningSet({ script: payload.script, questions: payload.questions })
          setReadingSet(null)
          setWritingTask(null)
        } catch (e) {
          const msg = e instanceof Error ? e.message : 'Unable to load listening practice.'
          setError(msg)
        } finally {
          setLoading(false)
        }
      } else if (skill === 'writing') {
        setLoading(true)
        try {
          const res = await fetch(`${apiBaseUrl}/api/practice/writing/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ taskType: 'task2', useExa: useWebSources }),
          })
          if (!res.ok) throw new Error(`Backend error ${res.status}`)
          const payload = (await res.json()) as { taskType?: 'task1' | 'task2'; prompt?: string }
          const taskType = payload.taskType === 'task1' ? 'task1' : 'task2'
          const prompt = String(payload.prompt || '').trim()
          if (!prompt) throw new Error('Invalid writing prompt')
          setWritingTask({ taskType, prompt })
          setReadingSet(null)
          setListeningSet(null)
        } catch (e) {
          const msg = e instanceof Error ? e.message : 'Unable to load writing practice.'
          setError(msg)
        } finally {
          setLoading(false)
        }
      }
    }

    void run()
  }, [apiBaseUrl, level, skill, useWebSources])

  const title =
    skill === 'speaking'
      ? 'Speaking'
      : skill === 'listening'
        ? 'Listening'
        : skill === 'writing'
          ? 'Writing'
          : 'Reading'

  const metrics = useMemo(() => {
    const accuracy =
      typeof result?.percent === 'number'
        ? clamp(result.percent / 100, 0.05, 1)
        : typeof result?.band === 'number'
          ? clamp(result.band / 9, 0.05, 1)
          : 0.6
    const speed = clamp(1 - seconds / 900, 0.1, 1)
    const vocabulary = clamp(0.62 + (level === 'C2' ? 0.25 : level === 'C1' ? 0.15 : level === 'B2' ? 0.08 : 0), 0.2, 1)
    return { accuracy, speed, vocabulary }
  }, [level, result?.band, result?.percent, seconds])

  const feedback = useMemo(() => result?.feedback || 'Finish the practice to get AI feedback and a band estimate.', [result?.feedback])

  const playListeningAudio = useCallback(async () => {
    if (!listeningSet?.script || audioLoading) return
    setAudioLoading(true)
    setAudioError(null)
    try {
      const res = await fetch(`${apiBaseUrl}/api/speaking/tts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: listeningSet.script, modelId: 'eleven_multilingual_v2' }),
      })
      if (!res.ok) {
        const text = await res.text()
        throw new Error(text || `Backend error ${res.status}`)
      }
      const payload = (await res.json()) as { audioBase64?: string; mimeType?: string }
      const audioBase64 = payload.audioBase64 || ''
      if (!audioBase64) throw new Error('No audio returned')
      const binary = window.atob(audioBase64)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
      const blob = new Blob([bytes], { type: payload.mimeType || 'audio/mpeg' })
      const url = URL.createObjectURL(blob)
      const audio = new Audio(url)
      audio.onended = () => URL.revokeObjectURL(url)
      await audio.play()
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to play listening audio.'
      setAudioError(msg)
    } finally {
      setAudioLoading(false)
    }
  }, [apiBaseUrl, audioLoading, listeningSet?.script])

  const saveAttempt = useCallback(
    async (payload: {
      scoreBand?: number | null
      scorePercent?: number | null
      prompt: unknown
      answers: unknown
      result: unknown
    }) => {
      if (!supabaseConfigured) return
      if (!currentUserId || !looksLikeUuid(currentUserId)) return
      const sourceMode = useWebSources ? 'exa' : 'ai'
      await supabase.from('practice_attempts').insert({
        user_id: currentUserId,
        skill,
        level,
        source_mode: sourceMode,
        duration_seconds: seconds,
        prompt: payload.prompt as never,
        answers: payload.answers as never,
        result: payload.result as never,
        score_band: payload.scoreBand ?? null,
        score_percent: payload.scorePercent ?? null,
      })
      await upsertLeaderboardFromAttempts(currentUserId)
    },
    [currentUserId, level, seconds, skill, useWebSources],
  )

  const onFinish = useCallback(async () => {
    if (loading) return
    setError(null)
    if (skill === 'reading' && readingSet) {
      setLoading(true)
      try {
        const res = await fetch(`${apiBaseUrl}/api/practice/mcq/grade`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ questions: readingSet.questions, answers: mcqAnswers }),
        })
        if (!res.ok) throw new Error(`Backend error ${res.status}`)
        const payload = (await res.json()) as {
          correct: number
          total: number
          percent: number
          band: number
          review?: Array<{ id: string; answer: McqKey; explanation?: string | null }>
        }
        setResult({
          percent: payload.percent,
          correct: payload.correct,
          total: payload.total,
          band: payload.band,
          feedback: `Reading score: ${payload.correct}/${payload.total}. Estimated band: ${payload.band.toFixed(1)}.`,
          review: payload.review || [],
        })
        await saveAttempt({
          scoreBand: payload.band,
          scorePercent: payload.percent,
          prompt: { passage: readingSet.passage, questions: readingSet.questions },
          answers: { mcqAnswers },
          result: payload,
        })
        setFinished(true)
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Unable to grade reading.'
        setError(msg)
      } finally {
        setLoading(false)
      }
      return
    }
    if (skill === 'listening' && listeningSet) {
      setLoading(true)
      try {
        const res = await fetch(`${apiBaseUrl}/api/practice/mcq/grade`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ questions: listeningSet.questions, answers: mcqAnswers }),
        })
        if (!res.ok) throw new Error(`Backend error ${res.status}`)
        const payload = (await res.json()) as {
          correct: number
          total: number
          percent: number
          band: number
          review?: Array<{ id: string; answer: McqKey; explanation?: string | null }>
        }
        setResult({
          percent: payload.percent,
          correct: payload.correct,
          total: payload.total,
          band: payload.band,
          feedback: `Listening score: ${payload.correct}/${payload.total}. Estimated band: ${payload.band.toFixed(1)}.`,
          review: payload.review || [],
        })
        await saveAttempt({
          scoreBand: payload.band,
          scorePercent: payload.percent,
          prompt: { script: listeningSet.script, questions: listeningSet.questions },
          answers: { mcqAnswers },
          result: payload,
        })
        setFinished(true)
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Unable to grade listening.'
        setError(msg)
      } finally {
        setLoading(false)
      }
      return
    }
    if (skill === 'writing' && writingTask) {
      if (!essayDraft.trim()) {
        setError('Write an answer before finishing.')
        return
      }
      setLoading(true)
      try {
        const res = await fetch(`${apiBaseUrl}/api/practice/writing/evaluate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskType: writingTask.taskType,
            prompt: writingTask.prompt,
            essay: essayDraft,
          }),
        })
        if (!res.ok) throw new Error(`Backend error ${res.status}`)
        const payload = (await res.json()) as {
          overallBand: number
          feedback: string
          actionableFixes?: string[]
        }
        setResult({
          band: payload.overallBand,
          feedback: payload.feedback || `Estimated writing band: ${payload.overallBand.toFixed(1)}.`,
          actionableFixes: Array.isArray(payload.actionableFixes) ? payload.actionableFixes.slice(0, 3) : [],
        })
        await saveAttempt({
          scoreBand: payload.overallBand,
          scorePercent: null,
          prompt: { taskType: writingTask.taskType, prompt: writingTask.prompt },
          answers: { essay: essayDraft },
          result: payload,
        })
        setFinished(true)
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Unable to evaluate writing.'
        setError(msg)
      } finally {
        setLoading(false)
      }
    }
  }, [apiBaseUrl, essayDraft, listeningSet, loading, mcqAnswers, readingSet, saveAttempt, skill, writingTask])

  return (
    <main className="prShell">
      <div className="gaBg" aria-hidden="true">
        <div className="gaGrid" />
        <div className="gaOrbs">
          <span className="gaOrb orb1" />
          <span className="gaOrb orb2" />
          <span className="gaOrb orb3" />
        </div>
        <div className="gaScanlines" />
      </div>

      <header className="prTop">
        <div className="prTopBar">
          <button className="prBack" type="button" onClick={onBack}>
            Back
          </button>
          <div className="prTitle">
            {title} <span className="prLvl">{level}</span>
          </div>
          <div className="prTimer">
            <span className="prMono">{formatTimer(seconds)}</span>
          </div>
        </div>
      </header>

      <section className="prStage" aria-label="Active practice">
        <div className={`prSwitch ${finished ? 'summary' : 'practice'}`}>
          <div className="prPane practice">
            <div className="prHud">
              <button className="prHintBtn" type="button" onClick={() => setHintOpen((v) => !v)}>
                Hint
              </button>
              <button
                className="prHintBtn"
                type="button"
                onClick={() => setUseWebSources((v) => !v)}
                aria-pressed={useWebSources}
              >
                {useWebSources ? 'Sources: On' : 'Sources: Off'}
              </button>
              <button className="prFinishBtn" type="button" onClick={onFinish} disabled={loading}>
                {loading ? 'Working…' : 'Finish'}
              </button>
            </div>

            {hintOpen ? (
              <div className="prHintCard" role="dialog" aria-label="Suggested vocabulary">
                <div className="prHintTitle">Suggested Vocabulary</div>
                <div className="prHintChips">
                  {['coherent', 'articulate', 'moreover', 'nuance', 'impactful', 'clarify'].map((w) => (
                    <span key={w} className="prChip">
                      {w}
                    </span>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="prContent">
              {error ? <div className="prPromptText">{error}</div> : null}
              {loading ? <div className="prPromptText">Loading AI practice…</div> : null}
              {!loading && skill === 'reading' && readingSet ? (
                <div className="rdWrap">
                  <div className="rdPassage">
                    <div className="rdTitle">Reading Passage</div>
                    <div className="rdText">{readingSet.passage}</div>
                  </div>
                  <div className="rdQs">
                    {readingSet.questions.map((q, idx) => (
                      <div key={q.id} className="rdQ">
                        <div className="rdQText">
                          {idx + 1}) {q.question}
                        </div>
                        <div className="rdOpts">
                          {(['A', 'B', 'C', 'D'] as const).map((k) => (
                            <button
                              key={k}
                              type="button"
                              className={`rdOpt ${mcqAnswers[q.id] === k ? 'active' : ''}`}
                              onClick={() => setMcqAnswers((a) => ({ ...a, [q.id]: k }))}
                            >
                              {k}) {q.options[k]}
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {!loading && skill === 'listening' && listeningSet ? (
                <div className="rdWrap">
                  <div className="prPlaceholder">
                    <div className="prPromptTitle">Listening Audio</div>
                    <div className="prPromptText">Press play once. Then answer the questions.</div>
                    <div className="prHud" style={{ justifyContent: 'flex-start' }}>
                      <button className="prFinishBtn" type="button" onClick={playListeningAudio} disabled={audioLoading}>
                        {audioLoading ? 'Loading audio…' : 'Play Audio'}
                      </button>
                    </div>
                    {audioError ? <div className="prPromptText">{audioError}</div> : null}
                  </div>
                  <div className="rdQs">
                    {listeningSet.questions.map((q, idx) => (
                      <div key={q.id} className="rdQ">
                        <div className="rdQText">
                          {idx + 1}) {q.question}
                        </div>
                        <div className="rdOpts">
                          {(['A', 'B', 'C', 'D'] as const).map((k) => (
                            <button
                              key={k}
                              type="button"
                              className={`rdOpt ${mcqAnswers[q.id] === k ? 'active' : ''}`}
                              onClick={() => setMcqAnswers((a) => ({ ...a, [q.id]: k }))}
                            >
                              {k}) {q.options[k]}
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {!loading && skill === 'writing' && writingTask ? (
                <div className="prPlaceholder">
                  <div className="prPromptTitle">Writing {writingTask.taskType.toUpperCase()}</div>
                  <div className="prPromptText">{writingTask.prompt}</div>
                  <textarea
                    className="lsAnswerInput"
                    value={essayDraft}
                    onChange={(e) => setEssayDraft(e.target.value)}
                    rows={10}
                    placeholder="Type your answer here…"
                    style={{ marginTop: 14 }}
                  />
                </div>
              ) : null}
            </div>
          </div>

          <div className="prPane summary" aria-hidden={!finished}>
            <div className="fbPanel">
              <div className="fbTop">
                <div className="fbAvatar" aria-hidden="true" />
                <div className="fbSpeech">
                  <div className="fbSpeechTitle">AI Coach</div>
                  <div className="fbSpeechText">
                    {typeof result?.band === 'number'
                      ? `Estimated Band: ${result.band.toFixed(1)}`
                      : typeof result?.percent === 'number'
                        ? `Score: ${result.percent}%`
                        : 'Summary'}
                  </div>
                </div>
              </div>

              <div className="fbStats">
                <div className="fbStat">
                  <div className="fbStatLabel">Accuracy</div>
                  <div className="fbCircle" style={{ ['--p' as never]: `${Math.round(metrics.accuracy * 100)}` }}>
                    <div className="fbCircleIn">{Math.round(metrics.accuracy * 100)}%</div>
                  </div>
                </div>
                <div className="fbStat">
                  <div className="fbStatLabel">Speed</div>
                  <div className="fbCircle" style={{ ['--p' as never]: `${Math.round(metrics.speed * 100)}` }}>
                    <div className="fbCircleIn">{Math.round(metrics.speed * 100)}%</div>
                  </div>
                </div>
                <div className="fbStat">
                  <div className="fbStatLabel">Vocabulary</div>
                  <div className="fbCircle" style={{ ['--p' as never]: `${Math.round(metrics.vocabulary * 100)}` }}>
                    <div className="fbCircleIn">{Math.round(metrics.vocabulary * 100)}%</div>
                  </div>
                </div>
              </div>

              <div className="fbInsight">
                <div className="fbInsightTitle">AI Insight</div>
                <div className="fbInsightText">{feedback}</div>
              </div>

              {result?.actionableFixes?.length ? (
                <div className="fbInsight">
                  <div className="fbInsightTitle">Actionable Fixes</div>
                  <div className="fbInsightText">
                    {result.actionableFixes.map((x) => (
                      <div key={x}>{x}</div>
                    ))}
                  </div>
                </div>
              ) : null}

              {result?.review?.length ? (
                <div className="fbInsight">
                  <div className="fbInsightTitle">Answer Key</div>
                  <div className="fbInsightText">
                    {result.review.map((r) => (
                      <div key={r.id}>
                        {r.id}: {r.answer}
                        {r.explanation ? ` — ${r.explanation}` : ''}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              <div className="fbActions">
                <button className="fbBtn" type="button" onClick={onSaveToCalendar}>
                  Save to Smart Calendar
                </button>
                <button className="fbBtn ghost" type="button" onClick={onBack}>
                  Back to Home
                </button>
              </div>
            </div>
          </div>
        </div>
      </section>
    </main>
  )
}

type TutorProfile = {
  id: string
  name: string
  avatarUrl?: string | null
  rating: number
  tags: string[]
  availability: { kind: 'live' } | { kind: 'soon'; minutes: number }
  accent: string
  specialty: string
  bio: string
}

type ConsultRequestStatus = 'pending' | 'accepted' | 'rejected'

type ConsultRequest = {
  id: string
  tutorId: string
  tutorName: string
  studentId: string
  studentEmail: string
  studentName: string
  status: ConsultRequestStatus
  createdAt: string
  updatedAt: string
}

const CONSULT_REQUESTS_STORAGE_KEY = 'ielts_consult_requests_v1'

function makeConsultRequestId() {
  const c = globalThis.crypto as Crypto | undefined
  if (c?.randomUUID) return c.randomUUID()
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function looksLikeUuid(value: string) {
  const v = value.trim()
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v)
}

function loadConsultRequests(): ConsultRequest[] {
  const raw = localStorage.getItem(CONSULT_REQUESTS_STORAGE_KEY)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .map((r) => (r && typeof r === 'object' ? (r as Record<string, unknown>) : null))
      .filter((r): r is Record<string, unknown> => !!r)
      .map((r) => ({
        id: String(r.id || ''),
        tutorId: String(r.tutorId || ''),
        tutorName: String(r.tutorName || ''),
        studentId: String(r.studentId || ''),
        studentEmail: String(r.studentEmail || ''),
        studentName: String(r.studentName || ''),
        status: (String(r.status || 'pending') as ConsultRequestStatus) || 'pending',
        createdAt: String(r.createdAt || ''),
        updatedAt: String(r.updatedAt || ''),
      }))
      .filter((r) => r.id && r.tutorId && r.studentId)
  } catch {
    return []
  }
}

function saveConsultRequests(reqs: ConsultRequest[]) {
  localStorage.setItem(CONSULT_REQUESTS_STORAGE_KEY, JSON.stringify(reqs))
}

function TutorMarketplacePage({
  tutors,
  errorMessage,
  loading,
  onOpenTutor,
  onRefresh,
  onBecomeTutor,
  onBack,
}: {
  tutors: TutorProfile[]
  errorMessage?: string | null
  loading?: boolean
  onOpenTutor: (id: string) => void
  onRefresh?: () => void
  onBecomeTutor?: () => void
  onBack: () => void
}) {
  return (
    <main className="tmShell">
      <div className="tmBg" aria-hidden="true" />
      <header className="tmTop">
        <div className="tmBar">
          <button className="tmBack" type="button" onClick={onBack}>
            Back
          </button>
          <div className="tmTitle">Tutor Marketplace</div>
          <div className="tmSub">
            Professional consultations
          </div>
          {onRefresh ? (
            <div style={{ marginLeft: 'auto' }}>
              <button className="tmBack" type="button" onClick={onRefresh}>
                Refresh
              </button>
            </div>
          ) : null}
        </div>
      </header>

      <section className="tmBody" aria-label="Tutor discovery">
        <div className="tmList" role="list">
          {tutors.length ? (
            tutors.map((t) => (
              <button
                key={t.id}
                type="button"
                className="tmCard"
                role="listitem"
                onClick={() => onOpenTutor(t.id)}
              >
                <div className="tmAvatar" aria-hidden="true">
                  {t.avatarUrl ? <img className="tmAvatarImg" src={t.avatarUrl} alt="" /> : null}
                </div>
                <div className="tmInfo">
                  <div className="tmNameRow">
                    <div className="tmName">{t.name}</div>
                    <div className="tmRating">
                      ★ <span className="tmMono">{t.rating.toFixed(1)}</span>
                    </div>
                  </div>
                  <div className="tmRoleTag">IELTS Specialist</div>
                  <div className="tmTags">
                    {t.tags.map((tag) => (
                      <span key={tag} className="tmChip">
                        {tag}
                      </span>
                    ))}
                  </div>
                </div>
                <div className="tmRight">
                  {t.availability.kind === 'live' ? (
                    <div className="tmLive">
                      <span className="tmLiveDot" aria-hidden="true" />
                      Live Now
                    </div>
                  ) : (
                    <div className="tmSoon">Available in {t.availability.minutes}m</div>
                  )}
                </div>
              </button>
            ))
          ) : (
            <div className="tmEmpty" role="status">
              <div>
                {loading
                  ? 'Loading tutors…'
                  : errorMessage
                    ? errorMessage
                    : 'No tutors found in the database yet.'}
              </div>
              {onBecomeTutor ? (
                <div style={{ marginTop: 14 }}>
                  <button className="tmCard" type="button" onClick={onBecomeTutor} style={{ justifyContent: 'center' }}>
                    Become a Tutor (Teacher)
                  </button>
                </div>
              ) : null}
            </div>
          )}
        </div>
      </section>
    </main>
  )
}

function TutorBioPage({
  tutor,
  request,
  onBack,
  onInstantCall,
  onWatchLive,
  onBook,
  onJoinBooked,
}: {
  tutor: TutorProfile
  request: ConsultRequest | null
  onBack: () => void
  onInstantCall: () => void
  onWatchLive: () => void
  onBook: () => void
  onJoinBooked: () => void
}) {
  useEffect(() => {
    if (tutor.availability.kind !== 'live') return
    void preloadAgoraSdk()
  }, [tutor.availability.kind])

  return (
    <main className="tbShell">
      <div className="tmBg" aria-hidden="true" />
      <header className="tmTop">
        <div className="tmBar">
          <button className="tmBack" type="button" onClick={onBack}>
            Back
          </button>
          <div className="tmTitle">Tutor Bio</div>
          <div className="tmSub">Details & booking</div>
        </div>
      </header>

      <section className="tbBody" aria-label="Tutor bio">
        <div className="tbCard">
          <div className="tbHeader">
            <div className="tbAvatar" aria-hidden="true">
              {tutor.avatarUrl ? <img className="tmAvatarImg" src={tutor.avatarUrl} alt="" /> : null}
            </div>
            <div className="tbMeta">
              <div className="tbNameRow">
                <div className="tbName">{tutor.name}</div>
                <div className="tbRating">
                  ★ <span className="tmMono">{tutor.rating.toFixed(1)}</span>
                </div>
              </div>
              <div className="tbSmall">
                {tutor.accent} • {tutor.specialty}
              </div>
              {tutor.availability.kind === 'live' ? (
                <div className="tbLive">
                  <span className="tmLiveDot" aria-hidden="true" />
                  Live Now
                </div>
              ) : (
                <div className="tbSoon">Available in {tutor.availability.minutes}m</div>
              )}
              {request?.status === 'pending' ? (
                <div className="tbSoon">Consultation request pending</div>
              ) : request?.status === 'accepted' ? (
                <div className="tbLive">
                  <span className="tmLiveDot" aria-hidden="true" />
                  Consultation accepted
                </div>
              ) : request?.status === 'rejected' ? (
                <div className="tbSoon">Consultation rejected</div>
              ) : null}
            </div>
          </div>

          <div className="tbTags">
            {tutor.tags.map((tag) => (
              <span key={tag} className="tmChip">
                {tag}
              </span>
            ))}
          </div>

          <div className="tbBio">{tutor.bio}</div>

          <div className="tbActions">
            {tutor.availability.kind === 'live' ? (
              <button className="tbBtn" type="button" onClick={onWatchLive}>
                Watch Live
              </button>
            ) : null}
            {request?.status === 'accepted' ? (
              <button className="tbBtn primary" type="button" onClick={onJoinBooked}>
                Join Consultation
              </button>
            ) : (
              <button className="tbBtn" type="button" onClick={onBook} disabled={request?.status === 'pending'}>
                {request?.status === 'pending' ? 'Pending Approval' : 'Book Session'}
              </button>
            )}
            <button className="tbBtn primary" type="button" onClick={onInstantCall}>
              Instant Call
            </button>
          </div>
        </div>
      </section>
    </main>
  )
}

function StudentLiveStudioWatchPage({
  tutor,
  onBack,
}: {
  tutor: TutorProfile
  onBack: () => void
}) {
  const apiBaseUrl = useMemo(
    () =>
      ((import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim() || 'http://localhost:8787').replace(
        /\/+$/g,
        '',
      ),
    [],
  )
  const [joined, setJoined] = useState(false)
  const [callError, setCallError] = useState<string | null>(null)
  const [liveStatus, setLiveStatus] = useState<
    'idle' | 'loading_engine' | 'fetching_token' | 'joining' | 'connected' | 'waiting_video' | 'playing'
  >('idle')
  const remoteVideoRef = useRef<HTMLDivElement | null>(null)
  const rtcRef = useRef<{
    client: IAgoraRTCClient
    uid: number
    channelName: string
  } | null>(null)
  const joinInFlightRef = useRef(false)

  const leave = useCallback(async () => {
    const rtc = rtcRef.current
    if (!rtc) return
    rtcRef.current = null
    joinInFlightRef.current = false
    setJoined(false)
    setCallError(null)
    setLiveStatus('idle')
    try {
      try {
        await rtc.client.leave()
      } catch {
        // ignore
      }
    } finally {
      if (remoteVideoRef.current) remoteVideoRef.current.innerHTML = ''
    }
  }, [])

  const join = useCallback(async () => {
    if (rtcRef.current) return
    if (joinInFlightRef.current) return
    joinInFlightRef.current = true
    setCallError(null)
    setLiveStatus('loading_engine')
    const mod = await preloadAgoraSdk()
    const AgoraRTC = mod.default
    const uid = Math.floor(Math.random() * 1_000_000_000) + 1
    const channelName = `studio_${tutor.id}`
    const client = AgoraRTC.createClient({ mode: 'rtc', codec: 'vp8' })
    try {
      setLiveStatus('fetching_token')
      const tokenRes = await fetch(`${apiBaseUrl}/api/agora/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channelName, uid, role: 'publisher', expireSeconds: 3600 }),
      })
      if (!tokenRes.ok) throw new Error(`Token error ${tokenRes.status}`)
      const tokenPayload = (await tokenRes.json()) as { token?: string; appId?: string }
      const token = String(tokenPayload.token || '').trim()
      const appId = String(tokenPayload.appId || '').trim()
      if (!token || !appId) throw new Error('Invalid Agora token response')

      setLiveStatus('joining')
      client.on('user-published', async (user: IAgoraRTCRemoteUser, mediaType) => {
        await client.subscribe(user, mediaType)
        if (mediaType === 'video') {
          if (remoteVideoRef.current) remoteVideoRef.current.innerHTML = ''
          if (remoteVideoRef.current) user.videoTrack?.play(remoteVideoRef.current)
          setLiveStatus('playing')
        }
        if (mediaType === 'audio') {
          user.audioTrack?.play()
        }
      })
      client.on('user-unpublished', (user: IAgoraRTCRemoteUser, mediaType) => {
        if (mediaType === 'video') {
          if (remoteVideoRef.current) remoteVideoRef.current.innerHTML = ''
          setLiveStatus((s) => (s === 'playing' ? 'waiting_video' : s))
        }
        if (mediaType === 'audio') user.audioTrack?.stop()
      })
      client.on('user-left', () => {
        if (remoteVideoRef.current) remoteVideoRef.current.innerHTML = ''
        setLiveStatus((s) => (s === 'playing' ? 'waiting_video' : s))
      })

      const joinTimeoutMs = 9_000
      await Promise.race([
        client.join(appId, channelName, token, uid),
        new Promise((_, reject) => window.setTimeout(() => reject(new Error('Agora join timed out.')), joinTimeoutMs)),
      ])
      rtcRef.current = { client, uid, channelName }
      setJoined(true)
      setLiveStatus('connected')

      try {
        const existing = client.remoteUsers || []
        for (const user of existing) {
          if (user.hasVideo) {
            await client.subscribe(user, 'video')
            if (remoteVideoRef.current) remoteVideoRef.current.innerHTML = ''
            if (remoteVideoRef.current) user.videoTrack?.play(remoteVideoRef.current)
            setLiveStatus('playing')
          }
          if (user.hasAudio) {
            await client.subscribe(user, 'audio')
            user.audioTrack?.play()
          }
        }
        setLiveStatus((s) => (s === 'connected' ? 'waiting_video' : s))
      } catch {
        setLiveStatus((s) => (s === 'connected' ? 'waiting_video' : s))
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to join live stream.'
      setCallError(msg)
      setLiveStatus('idle')
      try {
        await client.leave()
      } catch {
        // ignore
      }
      if (remoteVideoRef.current) remoteVideoRef.current.innerHTML = ''
      setJoined(false)
      joinInFlightRef.current = false
    }
    joinInFlightRef.current = false
  }, [apiBaseUrl, tutor.id])

  useEffect(() => {
    void preloadAgoraSdk()
  }, [])

  useEffect(() => {
    void join()
    return () => {
      void leave()
    }
  }, [join, leave])

  return (
    <main className="thShell">
      <div className="thBg" aria-hidden="true" />
      <header className="thTop">
        <div className="thBar">
          <button className="thBtn" type="button" onClick={() => void leave().finally(onBack)}>
            Back
          </button>
          <div className="thTitle">
            <span className="thBrandInline">
              <EdulabWordmark />
            </span>{' '}
            <span className="thBrandSep" aria-hidden="true">
              •
            </span>{' '}
            Live Stream <span className="thMono">{tutor.name}</span>
          </div>
          <div />
        </div>
      </header>

      <section className="thStudio" aria-label="Live stream watch">
        <div className="thPreview">
          <div className="lcAgoraVideo" ref={remoteVideoRef} />
          <div className="thLiveBadge">
            <span className="thLiveDot" aria-hidden="true" />
            Live
          </div>
          <div className="thViewers">
            Status{' '}
            <span className="thMono">
              {callError
                ? 'Error'
                : liveStatus === 'loading_engine'
                  ? 'Loading Video Engine'
                : liveStatus === 'fetching_token'
                  ? 'Fetching Token'
                  : liveStatus === 'joining'
                    ? 'Joining Agora'
                    : liveStatus === 'connected'
                      ? 'Connected'
                      : liveStatus === 'waiting_video'
                        ? 'Waiting for Video'
                        : liveStatus === 'playing'
                          ? 'Playing'
                          : 'Idle'}
            </span>
          </div>
          {!joined ? <div className="thPreviewLabel">Joining Agora channel…</div> : null}
          {callError ? <div className="thPreviewLabel">{callError}</div> : null}
        </div>
        <aside className="thSide" aria-label="Live stream details">
          <div className="thPanel" style={{ width: '100%' }}>
            <div className="thPanelTitle">Channel</div>
            <div className="thNote">
              <span className="thMono">studio_{tutor.id.slice(0, 8)}</span>
            </div>
            <div className="thNote" style={{ marginTop: 10 }}>If the teacher hasn’t started streaming yet, you’ll see a blank screen until they publish video.</div>
          </div>
        </aside>
      </section>
    </main>
  )
}

function MissingTutorPage({ onBack }: { onBack: () => void }) {
  return (
    <main className="tmShell">
      <div className="tmBg" aria-hidden="true" />
      <header className="tmTop">
        <div className="tmBar">
          <button className="tmBack" type="button" onClick={onBack}>
            Back
          </button>
          <div className="tmTitle">Tutor Unavailable</div>
          <div className="tmSub">This tutor is not available right now</div>
        </div>
      </header>
      <section className="tmBody" aria-label="Tutor not found">
        <div className="tmEmpty" role="status">
          No tutor found. Ask a teacher to sign up, then they will appear in the tutor list.
        </div>
      </section>
    </main>
  )
}

function LandingPage({
  onSignIn,
  onStartStudent,
  onStartTeacher,
}: {
  onSignIn: () => void
  onStartStudent: () => void
  onStartTeacher: () => void
}) {
  const highlights = [
    'Learning IELTS alone is frustrating: you don’t get real feedback, you can’t practice under pressure, and finding good materials takes time.',
    'We wanted a single place where students can practice all four IELTS skills with realistic prompts, AI feedback, and optional live tutoring.',
  ] as const

  const dailyLoop = [
    'Snap a building photo → get a Part 2 cue card',
    'Shadow 90 seconds → earn points',
    'Learn 12 daily vocab words → earn points',
  ] as const

  const whatItDoes = [
    {
      title: 'Speaking',
      text: 'High-pressure examiner-style mock flow (Part 1 → Part 2 cue card → Part 3), with scoring and actionable fixes.',
      icon: 'spark' as const,
    },
    {
      title: 'Reading',
      text: 'AI-generated passages + multiple-choice questions with instant scoring.',
      icon: 'book' as const,
    },
    {
      title: 'Listening',
      text: 'AI-generated listening scripts converted to AI voice audio, followed by multiple-choice questions and scoring.',
      icon: 'flame' as const,
    },
    {
      title: 'Writing',
      text: 'Task prompts (Task 1/2) with AI evaluation, band estimate, feedback, and fixes.',
      icon: 'plan' as const,
    },
    {
      title: 'Live Learning',
      text: 'Real-time video consultation using Agora for teacher ↔ student practice sessions.',
      icon: 'camera' as const,
    },
    {
      title: 'Auth + Profiles',
      text: 'Supabase authentication (Google + email/password) and user profile storage.',
      icon: 'lock' as const,
    },
  ] as const

  const howWeBuiltIt = [
    {
      title: 'Built With Trae',
      text: 'Entire codebase developed using Trae IDE.',
      chips: ['Trae IDE', 'UI Engine'],
    },
    {
      title: 'Frontend',
      text: 'Fast, single-page UI.',
      chips: ['React', 'TypeScript', 'Vite'],
    },
    {
      title: 'Backend',
      text: 'Node.js + Express REST API.',
      chips: ['Node.js', 'Express'],
    },
    {
      title: 'AI + Content',
      text: 'Question generation, feedback, and evaluation/scoring.',
      chips: ['OpenRouter'],
    },
    {
      title: 'Materials',
      text: 'Real-world topic/material inspiration for practice content.',
      chips: ['Exa AI'],
    },
    {
      title: 'Audio',
      text: 'Text-to-speech for Listening and examiner voice support.',
      chips: ['ElevenLabs'],
    },
    {
      title: 'Realtime Video',
      text: 'Agora Web RTC with server-side token generation.',
      chips: ['Agora Web RTC', 'Agora Access Token'],
    },
    {
      title: 'Database/Auth',
      text: 'Profiles stored in Postgres with row-level security policies.',
      chips: ['Supabase Auth', 'Supabase Postgres', 'RLS'],
    },
  ] as const

  const features = [
    {
      title: 'Quest Log',
      text: 'Daily tasks & challenges powered by AI topics.',
      icon: 'plan' as const,
    },
    {
      title: 'AI Practice',
      text: 'All four IELTS skills with realistic prompts and feedback.',
      icon: 'spark' as const,
    },
    {
      title: 'Live Studio',
      text: 'Teachers go live with Agora. Students can watch or join.',
      icon: 'camera' as const,
    },
    {
      title: 'Leaderboard',
      text: 'Every quest and practice session earns points.',
      icon: 'trophy' as const,
    },
  ] as const

  return (
    <main className="lpShell">
      <div className="gaBg" aria-hidden="true">
        <div className="gaGrid" />
        <div className="gaOrbs">
          <span className="gaOrb orb1" />
          <span className="gaOrb orb2" />
          <span className="gaOrb orb3" />
        </div>
        <div className="gaParticles">
          {Array.from({ length: 16 }).map((_, i) => (
            <span key={i} className="gaParticle" style={{ ['--i' as never]: i }} />
          ))}
        </div>
        <div className="gaScanlines" />
      </div>

      <header className="lpTop">
        <div className="lpNav">
          <div className="lpBrand">
            <span className="lpMark" aria-hidden="true">
              <Icon name="book" className="lpMarkIcon" />
            </span>
            <span className="lpWordmark">
              <EdulabWordmark />
            </span>
          </div>
          <div className="lpNavRight">
            <button className="sdNavBtn" type="button" onClick={onSignIn}>
              Sign in
            </button>
          </div>
        </div>
      </header>

      <section className="lpBody" aria-label="Landing">
        <section className="lpHero" aria-label="Hero">
          <div className="lpHeroText">
            <h1 className="lpTitle">
              Train for IELTS like a game.
              <span className="lpTitleAccent"> Practice daily, go live, climb ranks.</span>
            </h1>
            <p className="lpSub">
              Edulab is an AI-powered IELTS practice platform that helps students train daily and get feedback fast.
            </p>
            <div className="lpCtas">
              <button className="sdNavBtn primary" type="button" onClick={onStartStudent}>
                Start as Student
              </button>
              <button className="sdNavBtn" type="button" onClick={onStartTeacher}>
                Start as Teacher
              </button>
            </div>
            <div className="lpMeta">
              <span className="lpMetaChip">
                <Icon name="spark" className="lpMetaIcon" /> AI quests
              </span>
              <span className="lpMetaChip">
                <Icon name="camera" className="lpMetaIcon" /> Agora live
              </span>
              <span className="lpMetaChip">
                <Icon name="trophy" className="lpMetaIcon" /> Points
              </span>
            </div>
          </div>

          <div className="lpHeroCard" aria-label="Highlights">
            <div className="lpCardTop">
              <div className="lpCardTitle">Today</div>
              <div className="lpCardTag">Daily Loop</div>
            </div>
            <div className="lpCardList" role="list">
              {dailyLoop.map((t) => (
                <div key={t} className="lpCardItem" role="listitem">
                  <span className="lpDot" aria-hidden="true" />
                  {t}
                </div>
              ))}
            </div>
          </div>
        </section>

        <section className="lpSection" aria-label="Problem">
          <div className="lpSectionTop">
            <div className="lpSectionTitle">Why Edulab</div>
            <div className="lpSectionSub">The problem</div>
          </div>
          <div className="lpBullets" role="list">
            {highlights.map((t) => (
              <div key={t} className="lpBullet" role="listitem">
                <span className="lpDot" aria-hidden="true" />
                {t}
              </div>
            ))}
          </div>
        </section>

        <section className="lpSection" aria-label="What it does">
          <div className="lpSectionTop">
            <div className="lpSectionTitle">What it does</div>
            <div className="lpSectionSub">Skills + live tutoring</div>
          </div>
          <div className="lpGrid lpGridWide" role="list">
            {whatItDoes.map((f) => (
              <article key={f.title} className="lpFeature" role="listitem">
                <div className="lpFeatureIcon" aria-hidden="true">
                  <Icon name={f.icon} className="lpFeatureIconSvg" />
                </div>
                <div className="lpFeatureTitle">{f.title}</div>
                <div className="lpFeatureText">{f.text}</div>
              </article>
            ))}
          </div>
        </section>

        <section className="lpSection" aria-label="Features">
          <div className="lpSectionTop">
            <div className="lpSectionTitle">What’s inside</div>
            <div className="lpSectionSub">Everything needed for a full demo in one web app.</div>
          </div>
          <div className="lpGrid" role="list">
            {features.map((f) => (
              <article key={f.title} className="lpFeature" role="listitem">
                <div className="lpFeatureIcon" aria-hidden="true">
                  <Icon name={f.icon} className="lpFeatureIconSvg" />
                </div>
                <div className="lpFeatureTitle">{f.title}</div>
                <div className="lpFeatureText">{f.text}</div>
              </article>
            ))}
          </div>
        </section>

        <section className="lpSection" aria-label="How we built it">
          <div className="lpSectionTop">
            <div className="lpSectionTitle">How we built it</div>
            <div className="lpSectionSub">Stack</div>
          </div>
          <div className="lpBuildGrid" role="list">
            {howWeBuiltIt.map((s) => (
              <article key={s.title} className="lpBuildCard" role="listitem">
                <div className="lpBuildTitle">{s.title}</div>
                <div className="lpBuildText">{s.text}</div>
                <div className="lpChips" role="list">
                  {s.chips.map((c) => (
                    <span key={c} className="lpChip" role="listitem">
                      {c}
                    </span>
                  ))}
                </div>
              </article>
            ))}
          </div>
        </section>

        <footer className="lpFooter" aria-label="Footer">
          <div className="lpFooterLine">
            Built for demo day • Student + Teacher modes • Supabase + Agora + AI
          </div>
        </footer>
      </section>
    </main>
  )
}

type ChatMessage = { id: string; from: 'You' | 'Tutor'; text: string }

function LiveConsultationPage({
  tutor,
  sessionId,
  onBack,
  onEnd,
}: {
  tutor: TutorProfile
  sessionId?: string
  onBack: () => void
  onEnd: () => void
}) {
  const apiBaseUrl = useMemo(
    () =>
      ((import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim() || 'http://localhost:8787').replace(
        /\/+$/g,
        '',
      ),
    [],
  )
  const [chat, setChat] = useState<ChatMessage[]>(() => [
    { id: 't-1', from: 'Tutor', text: 'Hi! Tell me what part you want to focus on today.' },
  ])
  const [draft, setDraft] = useState('')
  const [boardItems, setBoardItems] = useState<string[]>(() => [
    'Part 1: short answers, natural pace',
    'Correct: “I used to…” vs “I’m used to…”',
  ])
  const [pipOn, setPipOn] = useState(true)
  const [joined, setJoined] = useState(false)
  const [callError, setCallError] = useState<string | null>(null)
  const [micOn, setMicOn] = useState(true)
  const [camOn, setCamOn] = useState(true)
  const chatBodyRef = useRef<HTMLDivElement | null>(null)
  const remoteVideoRef = useRef<HTMLDivElement | null>(null)
  const localVideoRef = useRef<HTMLDivElement | null>(null)
  const rtcRef = useRef<{
    client: IAgoraRTCClient
    uid: number
    channelName: string
    localAudio?: ILocalAudioTrack
    localVideo?: ILocalVideoTrack
    remoteUid?: string
  } | null>(null)

  useEffect(() => {
    const el = chatBodyRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [chat.length])

  const leaveCall = useCallback(async () => {
    const rtc = rtcRef.current
    if (!rtc) return
    rtcRef.current = null
    setJoined(false)
    setCallError(null)
    try {
      try {
        await rtc.client.unpublish([rtc.localAudio, rtc.localVideo].filter(Boolean) as unknown as [])
      } catch {
        // ignore
      }
      try {
        rtc.localAudio?.stop()
        rtc.localAudio?.close()
      } catch {
        // ignore
      }
      try {
        rtc.localVideo?.stop()
        rtc.localVideo?.close()
      } catch {
        // ignore
      }
      try {
        await rtc.client.leave()
      } catch {
        // ignore
      }
    } finally {
      if (remoteVideoRef.current) remoteVideoRef.current.innerHTML = ''
      if (localVideoRef.current) localVideoRef.current.innerHTML = ''
    }
  }, [])

  const joinCall = useCallback(async () => {
    if (joined) return
    setCallError(null)
    const mod = await preloadAgoraSdk()
    const AgoraRTC = mod.default
    const uid = Math.floor(Math.random() * 1_000_000_000) + 1
    const channelName = `consult_${sessionId || tutor.id}`
    const client = AgoraRTC.createClient({ mode: 'rtc', codec: 'vp8' })

    try {
      const tokenRes = await fetch(`${apiBaseUrl}/api/agora/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channelName, uid, role: 'publisher', expireSeconds: 3600 }),
      })
      if (!tokenRes.ok) throw new Error(`Token error ${tokenRes.status}`)
      const tokenPayload = (await tokenRes.json()) as { token?: string; appId?: string }
      const token = String(tokenPayload.token || '').trim()
      const appId = String(tokenPayload.appId || '').trim()
      if (!token || !appId) throw new Error('Invalid Agora token response')

      client.on('user-published', async (user: IAgoraRTCRemoteUser, mediaType) => {
        await client.subscribe(user, mediaType)
        if (mediaType === 'video') {
          if (remoteVideoRef.current) remoteVideoRef.current.innerHTML = ''
          if (remoteVideoRef.current) user.videoTrack?.play(remoteVideoRef.current)
        }
        if (mediaType === 'audio') {
          user.audioTrack?.play()
        }
      })

      client.on('user-unpublished', (user: IAgoraRTCRemoteUser, mediaType) => {
        if (mediaType === 'video') {
          if (remoteVideoRef.current) remoteVideoRef.current.innerHTML = ''
        }
        if (mediaType === 'audio') {
          user.audioTrack?.stop()
        }
      })

      client.on('user-left', () => {
        if (remoteVideoRef.current) remoteVideoRef.current.innerHTML = ''
      })

      const [localAudio, localVideo] = await AgoraRTC.createMicrophoneAndCameraTracks()
      localAudio.setEnabled(micOn)
      localVideo.setEnabled(camOn)

      await client.join(appId, channelName, token, uid)
      await client.publish([localAudio, localVideo])

      rtcRef.current = { client, uid, channelName, localAudio, localVideo }
      if (localVideoRef.current) localVideo.play(localVideoRef.current)
      setJoined(true)
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to join Agora call.'
      setCallError(msg)
      try {
        await client.leave()
      } catch {
        // ignore
      }
      if (remoteVideoRef.current) remoteVideoRef.current.innerHTML = ''
      if (localVideoRef.current) localVideoRef.current.innerHTML = ''
      setJoined(false)
    }
  }, [apiBaseUrl, camOn, joined, micOn, sessionId, tutor.id])

  useEffect(() => {
    return () => {
      void leaveCall()
    }
  }, [leaveCall])

  useEffect(() => {
    const rtc = rtcRef.current
    if (!rtc) return
    rtc.localAudio?.setEnabled(micOn)
  }, [micOn])

  useEffect(() => {
    const rtc = rtcRef.current
    if (!rtc) return
    rtc.localVideo?.setEnabled(camOn)
  }, [camOn])

  useEffect(() => {
    const rtc = rtcRef.current
    if (!rtc) return
    if (!joined) return
    if (!pipOn) return
    if (!localVideoRef.current) return
    try {
      localVideoRef.current.innerHTML = ''
    } catch {
      // ignore
    }
    try {
      rtc.localVideo?.play(localVideoRef.current)
    } catch {
      // ignore
    }
  }, [joined, pipOn])

  return (
    <main className="lcShell">
      <div className="lcBg" aria-hidden="true" />

      <header className="lcTop">
        <div className="lcBar">
          <button className="lcBack" type="button" onClick={onBack}>
            Back
          </button>
          <div className="lcTitle">
            Live Consultation <span className="lcMono">{tutor.name}</span>
          </div>
          <div className="lcRight">
            <button
              className={`lcBtn ${joined ? 'lcLeave' : 'lcJoin'}`}
              type="button"
              onClick={joined ? leaveCall : joinCall}
            >
              {joined ? 'Leave' : 'Join'}
            </button>
            <button className={`lcBtn ${micOn ? 'active' : ''}`} type="button" onClick={() => setMicOn((v) => !v)} disabled={!joined}>
              {micOn ? 'Mic On' : 'Mic Off'}
            </button>
            <button className={`lcBtn ${camOn ? 'active' : ''}`} type="button" onClick={() => setCamOn((v) => !v)} disabled={!joined}>
              {camOn ? 'Cam On' : 'Cam Off'}
            </button>
            <button className="lcBtn" type="button" onClick={() => setPipOn((v) => !v)}>
              {pipOn ? 'PiP On' : 'PiP Off'}
            </button>
            <button
              className="lcBtn danger"
              type="button"
              onClick={() => {
                void leaveCall().finally(onEnd)
              }}
            >
              End Call
            </button>
          </div>
        </div>
      </header>

      <section className="lcStage" aria-label="Live consultation room">
        <div className="lcVideo">
          <div className="lcTutorVideo" aria-label="Tutor video stream">
            <div className="lcAgoraVideo" ref={remoteVideoRef} />
            <div className="lcTutorBadge">
              <span className="tmLiveDot" aria-hidden="true" />
              {joined ? 'Agora Connected' : 'Agora Disconnected'}
            </div>
            <div className="lcTutorName">{tutor.name}</div>

            {pipOn ? (
              <div className="lcPip" aria-label="Student camera preview">
                <div className="lcPipRing" aria-hidden="true" />
                <div className="lcAgoraPip" ref={localVideoRef} />
              </div>
            ) : null}
          </div>

          {callError ? <div className="lcCallError">{callError}</div> : null}

          <div className="lcBoard" aria-label="Shared whiteboard">
            <div className="lcBoardTop">
              <div className="lcBoardTitle">Shared Whiteboard</div>
              <div className="lcBoardBtns">
                <button
                  className="lcBtn"
                  type="button"
                  onClick={() =>
                    setBoardItems((items) => [
                      ...items,
                      'Document scanned: highlighted corrections added.',
                    ])
                  }
                >
                  Scan Doc
                </button>
                <button
                  className="lcBtn"
                  type="button"
                  onClick={() =>
                    setBoardItems((items) => [...items, 'Note summary queued.'])
                  }
                >
                  Note Summary
                </button>
              </div>
            </div>

            <div className="lcBoardBody" role="list">
              {boardItems.map((it, i) => (
                <div key={`${it}-${i}`} className="lcBoardItem" role="listitem">
                  {it}
                </div>
              ))}
            </div>
          </div>
        </div>

        <aside className="lcChat" aria-label="Live chat">
          <div className="lcChatTop">
            <div className="lcChatTitle">Live Chat</div>
            <div className="lcChatSub">Ask questions while practicing</div>
          </div>
          <div className="lcChatBody" ref={chatBodyRef}>
            {chat.map((m) => (
              <div key={m.id} className={`lcMsg ${m.from === 'You' ? 'me' : 'tutor'}`}>
                <div className="lcMsgFrom">{m.from}</div>
                <div className="lcMsgText">{m.text}</div>
              </div>
            ))}
          </div>
          <form
            className="lcChatForm"
            onSubmit={(e) => {
              e.preventDefault()
              const text = draft.trim()
              if (!text) return
              setChat((c) => [...c, { id: `${Date.now()}-me`, from: 'You', text }])
              setDraft('')
              window.setTimeout(() => {
                setChat((c) => [
                  ...c,
                  {
                    id: `${Date.now()}-tutor`,
                    from: 'Tutor',
                    text: 'Good. Try adding a short example and a reason.',
                  },
                ])
              }, 650)
            }}
          >
            <input
              className="lcChatInput"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="Type a question…"
            />
            <button className="lcSend" type="submit">
              Send
            </button>
          </form>
        </aside>
      </section>
    </main>
  )
}

type TeacherBooking = {
  id: string
  studentId: string
  studentName: string
  timeLabel: string
  focus: string
}

function TeacherDashboardPage({
  teacherName,
  avatarUrl,
  avatarUploading,
  avatarError,
  onUploadAvatar,
  profileDraft,
  profileSaving,
  profileError,
  onChangeProfileDraft,
  onSaveProfile,
  bookings,
  consultRequests,
  onAcceptConsult,
  onRejectConsult,
  onStartConsult,
  onOpenHistory,
  onOpenStudio,
  onLogout,
}: {
  teacherName?: string
  avatarUrl: string | null
  avatarUploading: boolean
  avatarError: string | null
  onUploadAvatar: (file: File) => void
  profileDraft: {
    displayName: string
    bio: string
    accent: string
    specialty: string
    tagsCsv: string
    availabilityKind: 'live' | 'soon'
    availabilityMinutes: number
  }
  profileSaving: boolean
  profileError: string | null
  onChangeProfileDraft: (next: Partial<{
    displayName: string
    bio: string
    accent: string
    specialty: string
    tagsCsv: string
    availabilityKind: 'live' | 'soon'
    availabilityMinutes: number
  }>) => void
  onSaveProfile: () => void
  bookings: TeacherBooking[]
  consultRequests: ConsultRequest[]
  onAcceptConsult: (requestId: string) => void
  onRejectConsult: (requestId: string) => void
  onStartConsult: (requestId: string) => void
  onOpenHistory: (studentId: string) => void
  onOpenStudio: () => void
  onLogout: () => void
}) {
  const pending = consultRequests.filter((r) => r.status === 'pending')
  const accepted = consultRequests.filter((r) => r.status === 'accepted')
  const studentCount = useMemo(() => {
    const set = new Set<string>()
    for (const r of accepted) set.add(r.studentId)
    return set.size
  }, [accepted])
  const availabilityLabel =
    profileDraft.availabilityKind === 'live'
      ? 'Live Now'
      : `Soon • ${Math.max(1, Math.min(180, Number(profileDraft.availabilityMinutes) || 10))}m`
  const avatarInitial = useMemo(() => {
    const s = (teacherName || profileDraft.displayName || 'T').trim()
    return s ? s.slice(0, 1).toUpperCase() : 'T'
  }, [profileDraft.displayName, teacherName])
  const avatarInputRef = useRef<HTMLInputElement | null>(null)
  return (
    <main className="sdShell">
      <div className="gaBg" aria-hidden="true">
        <div className="gaGrid" />
        <div className="gaOrbs">
          <span className="gaOrb orb1" />
          <span className="gaOrb orb2" />
          <span className="gaOrb orb3" />
        </div>
        <div className="gaParticles">
          {Array.from({ length: 16 }).map((_, i) => (
            <span key={i} className="gaParticle" style={{ ['--i' as never]: i }} />
          ))}
        </div>
        <div className="gaScanlines" />
      </div>

      <header className="sdTop">
        <div className="sdIsland" role="navigation" aria-label="Teacher top navigation">
          <div className="sdLeft">
            <button className="sdBrand" type="button" onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}>
              <span className="sdBrandMark" aria-hidden="true">
                <Icon name="book" className="sdBrandIcon" />
              </span>
              <span className="sdBrandText">
                <EdulabWordmark />
              </span>
            </button>
            <div className="thDashAvatar" aria-hidden="true">
              {avatarUrl ? <img className="thDashAvatarImg" src={avatarUrl} alt="" /> : <span className="thDashAvatarInitial">{avatarInitial}</span>}
            </div>
            <div className="sdDivider" aria-hidden="true" />
            <div className="sdStreak">
              <div className="sdStreakTop">Teacher</div>
              <div className="sdStreakBottom">{teacherName || 'Teacher'}</div>
            </div>
          </div>

          <div className="sdRight">
            <button className="sdNavBtn primary" type="button" onClick={onOpenStudio}>
              Live Studio
            </button>
            <button className="sdNavBtn" type="button" onClick={onLogout}>
              Log out
            </button>
          </div>
        </div>
      </header>

      <section className="sdContent" aria-label="Teacher dashboard">
      <section className="sdSection" aria-label="Teacher overview">
        <div className="sdSectionTop">
          <div className="sdSectionTitle">Dashboard</div>
          <div className="sdSectionMeta">
            Availability <span className="sdMono">{availabilityLabel}</span>
          </div>
        </div>

        <div className="thPanelGrid" style={{ marginTop: 14 }}>
          <div className="thMetric">
            <div className="thMetricLabel">Pending Requests</div>
            <div className="thMetricValue">{pending.length}</div>
          </div>
          <div className="thMetric">
            <div className="thMetricLabel">Accepted</div>
            <div className="thMetricValue">{accepted.length}</div>
          </div>
          <div className="thMetric">
            <div className="thMetricLabel">Students</div>
            <div className="thMetricValue">{studentCount}</div>
          </div>
        </div>
      </section>

      <section className="sdSection" aria-label="Tutor profile editor">
        <div className="sdSectionTop">
          <div className="sdSectionTitle">Your Tutor Profile</div>
          <div className="sdSectionMeta">Shown to students in the tutor list</div>
        </div>

        <div className="thPanel" style={{ width: '100%', marginTop: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 12 }}>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
              <div className="thDashAvatar" aria-hidden="true" style={{ width: 52, height: 52 }}>
                {avatarUrl ? <img className="thDashAvatarImg" src={avatarUrl} alt="" /> : <span className="thDashAvatarInitial">{avatarInitial}</span>}
              </div>
              <div>
                <div className="sdMono">Profile photo</div>
                <div style={{ fontSize: 12, color: 'rgba(255,255,255,0.62)' }}>JPG/PNG/WebP • up to 5MB</div>
              </div>
            </div>
            <div>
              <input
                ref={avatarInputRef}
                type="file"
                accept="image/*"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.currentTarget.files?.[0]
                  if (!file) return
                  onUploadAvatar(file)
                  e.currentTarget.value = ''
                }}
              />
              <button className="sdNavBtn" type="button" onClick={() => avatarInputRef.current?.click()} disabled={avatarUploading}>
                {avatarUploading ? 'Uploading…' : 'Upload Photo'}
              </button>
            </div>
          </div>
          {avatarError ? <div className="thNote" style={{ marginTop: 10 }}>{avatarError}</div> : null}
          <div className="thPanelGrid" style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}>
            <div className="thMetric">
              <div className="thMetricLabel">Display Name</div>
              <input
                className="lcChatInput"
                value={profileDraft.displayName}
                onChange={(e) => onChangeProfileDraft({ displayName: e.target.value })}
                placeholder="Your name (shown to students)"
              />
            </div>
            <div className="thMetric">
              <div className="thMetricLabel">Accent</div>
              <input
                className="lcChatInput"
                value={profileDraft.accent}
                onChange={(e) => onChangeProfileDraft({ accent: e.target.value })}
                placeholder="e.g., American, British, Neutral"
              />
            </div>
            <div className="thMetric" style={{ gridColumn: '1 / -1' }}>
              <div className="thMetricLabel">Bio</div>
              <textarea
                className="lsAnswerInput"
                value={profileDraft.bio}
                onChange={(e) => onChangeProfileDraft({ bio: e.target.value })}
                rows={4}
                placeholder="Describe what you help students with…"
              />
            </div>
            <div className="thMetric">
              <div className="thMetricLabel">Specialty</div>
              <input
                className="lcChatInput"
                value={profileDraft.specialty}
                onChange={(e) => onChangeProfileDraft({ specialty: e.target.value })}
                placeholder="e.g., Speaking Part 2, Writing Task 2"
              />
            </div>
            <div className="thMetric">
              <div className="thMetricLabel">Tags (comma separated)</div>
              <input
                className="lcChatInput"
                value={profileDraft.tagsCsv}
                onChange={(e) => onChangeProfileDraft({ tagsCsv: e.target.value })}
                placeholder="e.g., Pronunciation, Fluency, Band 7+"
              />
            </div>
            <div className="thMetric">
              <div className="thMetricLabel">Availability</div>
              <select
                className="lcChatInput"
                value={profileDraft.availabilityKind}
                onChange={(e) => onChangeProfileDraft({ availabilityKind: e.target.value === 'soon' ? 'soon' : 'live' })}
              >
                <option value="live">Live Now</option>
                <option value="soon">Available Soon</option>
              </select>
            </div>
            <div className="thMetric">
              <div className="thMetricLabel">Minutes (if Soon)</div>
              <input
                className="lcChatInput"
                type="number"
                value={profileDraft.availabilityMinutes}
                onChange={(e) => onChangeProfileDraft({ availabilityMinutes: Number(e.target.value || 0) })}
                min={0}
                max={180}
              />
            </div>
          </div>
          {profileError ? <div className="thNote" style={{ marginTop: 10 }}>{profileError}</div> : null}
          <div style={{ marginTop: 12, display: 'flex', gap: 10 }}>
            <button className="sdNavBtn primary" type="button" onClick={onSaveProfile} disabled={profileSaving}>
              {profileSaving ? 'Saving…' : 'Save Profile'}
            </button>
          </div>
        </div>
      </section>

      <section className="sdSection" aria-label="Consultations">
        <div className="sdSectionTop">
          <div className="sdSectionTitle">Today’s Bookings</div>
          <div className="sdSectionMeta">Accepted consultations</div>
        </div>
        <div className="thBookingRow" role="list" style={{ marginTop: 14 }}>
          {bookings.length ? (
            bookings.map((b) => (
              <div key={b.id} className="thBookingCard" role="listitem">
                <div className="thBookingAvatar" aria-hidden="true" />
                <div className="thBookingMeta">
                  <div className="thBookingName">{b.studentName}</div>
                  <div className="thBookingSub">
                    <span className="thMono">{b.timeLabel}</span> • {b.focus}
                  </div>
                </div>
                <div className="thBookingActions">
                  <button className="thBtn" type="button" onClick={() => onOpenHistory(b.studentId)}>
                    View Study History
                  </button>
                  <button className="thBtn primary" type="button" onClick={() => onStartConsult(b.id)}>
                    Start Call
                  </button>
                </div>
              </div>
            ))
          ) : (
            <div className="thPanel" style={{ width: '100%' }}>
              <div className="thNote">No bookings yet.</div>
            </div>
          )}
        </div>
      </section>

      <section className="sdSection" aria-label="Consultation requests">
        <div className="sdSectionTop">
          <div className="sdSectionTitle">Consultation Requests</div>
          <div className="sdSectionMeta">Approve a student, then start the call</div>
        </div>
        <div className="thBookingRow" role="list" style={{ marginTop: 14 }}>
          {pending.length ? (
            pending.map((r) => (
              <div key={r.id} className="thBookingCard" role="listitem">
                <div className="thBookingAvatar" aria-hidden="true" />
                <div className="thBookingMeta">
                  <div className="thBookingName">{r.studentName || r.studentEmail || 'Student'}</div>
                  <div className="thBookingSub">
                    <span className="thMono">Request</span> • {r.tutorName}
                  </div>
                </div>
                <div className="thBookingActions">
                  <button className="thBtn" type="button" onClick={() => onRejectConsult(r.id)}>
                    Reject
                  </button>
                  <button
                    className="thBtn primary"
                    type="button"
                    onClick={() => {
                      onAcceptConsult(r.id)
                      onStartConsult(r.id)
                    }}
                  >
                    Accept & Start
                  </button>
                </div>
              </div>
            ))
          ) : (
            <div className="thPanel" style={{ width: '100%' }}>
              <div className="thNote">No pending requests yet.</div>
            </div>
          )}
        </div>
      </section>
      </section>
    </main>
  )
}

function TeacherStudentHistoryPage({
  teacherId,
  studentId,
  studentName,
  onBack,
}: {
  teacherId: string
  studentId: string
  studentName: string
  onBack: () => void
}) {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [attempts, setAttempts] = useState<
    Array<{ id: string; skill: PracticeSkill; createdAt: string; scoreBand: number | null; scorePercent: number | null }>
  >([])
  const [notes, setNotes] = useState<Array<{ id: string; note: string; createdAt: string }>>([])
  const [noteDraft, setNoteDraft] = useState('')
  const [savingNote, setSavingNote] = useState(false)

  const load = useCallback(async () => {
    if (!supabaseConfigured) return
    if (!looksLikeUuid(teacherId) || !looksLikeUuid(studentId)) return
    setLoading(true)
    setError(null)
    try {
      const [{ data: attemptRows, error: attemptError }, { data: noteRows, error: noteError }] = await Promise.all([
        supabase
          .from('practice_attempts')
          .select('id, skill, score_band, score_percent, created_at')
          .eq('user_id', studentId)
          .order('created_at', { ascending: false })
          .limit(50),
        supabase
          .from('teacher_student_notes')
          .select('id, note, created_at')
          .eq('teacher_id', teacherId)
          .eq('student_id', studentId)
          .order('created_at', { ascending: false })
          .limit(25),
      ])
      if (attemptError) throw attemptError
      if (noteError) throw noteError

      setAttempts(
        (attemptRows || []).map((r) => ({
          id: String(r.id),
          skill: String(r.skill) as PracticeSkill,
          createdAt: String(r.created_at || ''),
          scoreBand: typeof r.score_band === 'number' ? r.score_band : null,
          scorePercent: typeof r.score_percent === 'number' ? r.score_percent : null,
        })),
      )
      setNotes(
        (noteRows || []).map((r) => ({
          id: String(r.id),
          note: String(r.note || ''),
          createdAt: String(r.created_at || ''),
        })),
      )
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to load study history.'
      setError(msg)
      setAttempts([])
      setNotes([])
    } finally {
      setLoading(false)
    }
  }, [studentId, teacherId])

  useEffect(() => {
    void load()
  }, [load])

  const summary = useMemo(() => {
    const bySkill = new Map<PracticeSkill, number[]>()
    for (const a of attempts) {
      if (typeof a.scoreBand !== 'number') continue
      const arr = bySkill.get(a.skill) || []
      if (arr.length < 8) arr.push(a.scoreBand)
      bySkill.set(a.skill, arr)
    }
    const mk = (skill: PracticeSkill) => {
      const arr = bySkill.get(skill) || []
      if (!arr.length) return '—'
      const avg = arr.reduce((x, y) => x + y, 0) / arr.length
      return avg.toFixed(1)
    }
    return {
      speaking: mk('speaking'),
      listening: mk('listening'),
      reading: mk('reading'),
      writing: mk('writing'),
    }
  }, [attempts])

  const addNote = useCallback(async () => {
    const text = noteDraft.trim()
    if (!text) return
    if (!supabaseConfigured) return
    if (!looksLikeUuid(teacherId) || !looksLikeUuid(studentId)) return
    if (savingNote) return
    setSavingNote(true)
    try {
      const { error: insertError } = await supabase.from('teacher_student_notes').insert({
        teacher_id: teacherId,
        student_id: studentId,
        note: text,
      })
      if (insertError) throw insertError
      setNoteDraft('')
      await load()
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to save note.'
      setError(msg)
    } finally {
      setSavingNote(false)
    }
  }, [load, noteDraft, savingNote, studentId, teacherId])

  return (
    <main className="thShell">
      <div className="thBg" aria-hidden="true" />
      <header className="thTop">
        <div className="thBar">
          <button className="thBtn" type="button" onClick={onBack}>
            Back
          </button>
          <div className="thTitle">
            <span className="thBrandInline">
              <EdulabWordmark />
            </span>{' '}
            <span className="thBrandSep" aria-hidden="true">
              •
            </span>{' '}
            Study History <span className="thMono">{studentName}</span>
          </div>
          <div />
        </div>
      </header>

      <section className="thBody" aria-label="Study history">
        <div className="thPanel" style={{ width: '100%' }}>
          <div className="thPanelTitle">Overview</div>
          <div className="thPanelGrid">
            <div className="thMetric">
              <div className="thMetricLabel">Speaking</div>
              <div className="thMetricValue">{summary.speaking}</div>
            </div>
            <div className="thMetric">
              <div className="thMetricLabel">Listening</div>
              <div className="thMetricValue">{summary.listening}</div>
            </div>
            <div className="thMetric">
              <div className="thMetricLabel">Reading</div>
              <div className="thMetricValue">{summary.reading}</div>
            </div>
            <div className="thMetric">
              <div className="thMetricLabel">Writing</div>
              <div className="thMetricValue">{summary.writing}</div>
            </div>
          </div>
          {loading ? <div className="thNote" style={{ marginTop: 10 }}>Loading…</div> : null}
          {error ? <div className="thNote" style={{ marginTop: 10 }}>{error}</div> : null}
        </div>

        <div className="thPanel" style={{ width: '100%', marginTop: 14 }}>
          <div className="thPanelTitle">Recent Attempts</div>
          {attempts.length ? (
            <div className="thBookingRow" role="list" style={{ marginTop: 12 }}>
              {attempts.slice(0, 10).map((a) => {
                const when = a.createdAt ? new Date(a.createdAt) : null
                const whenLabel =
                  when && Number.isFinite(when.getTime())
                    ? when.toLocaleString([], { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' })
                    : '—'
                const scoreLabel =
                  typeof a.scoreBand === 'number'
                    ? `Band ${a.scoreBand.toFixed(1)}`
                    : typeof a.scorePercent === 'number'
                      ? `Score ${Math.round(a.scorePercent)}%`
                      : 'Completed'
                return (
                  <div key={a.id} className="thBookingCard" role="listitem">
                    <div className="thBookingAvatar" aria-hidden="true" />
                    <div className="thBookingMeta">
                      <div className="thBookingName">{a.skill}</div>
                      <div className="thBookingSub">
                        <span className="thMono">{whenLabel}</span> • {scoreLabel}
                      </div>
                    </div>
                    <div />
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="thNote" style={{ marginTop: 10 }}>No attempts found.</div>
          )}
        </div>

        <div className="thPanel" style={{ width: '100%', marginTop: 14 }}>
          <div className="thPanelTitle">Teacher Notes</div>
          <div style={{ marginTop: 10 }}>
            <textarea
              className="lsAnswerInput"
              value={noteDraft}
              onChange={(e) => setNoteDraft(e.target.value)}
              rows={3}
              placeholder="Write feedback for the student…"
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 10 }}>
              <button className="thBtn primary" type="button" onClick={() => void addNote()} disabled={savingNote}>
                {savingNote ? 'Saving…' : 'Add Note'}
              </button>
            </div>
          </div>
          {notes.length ? (
            <div style={{ marginTop: 12, display: 'grid', gap: 10 }}>
              {notes.map((n) => {
                const when = n.createdAt ? new Date(n.createdAt) : null
                const whenLabel =
                  when && Number.isFinite(when.getTime())
                    ? when.toLocaleString([], { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' })
                    : ''
                return (
                  <div key={n.id} className="thNote" style={{ marginTop: 0 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
                      <span>{whenLabel}</span>
                      <span className="thMono">{studentName}</span>
                    </div>
                    <div style={{ marginTop: 6 }}>{n.note}</div>
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="thNote" style={{ marginTop: 10 }}>No notes yet.</div>
          )}
        </div>
      </section>
    </main>
  )
}

function TeacherLiveStudioPage({
  teacherId,
  consultRequests,
  onBack,
  onStartConsult,
  onOpenHistory,
}: {
  teacherId: string
  consultRequests: ConsultRequest[]
  onBack: () => void
  onStartConsult: (requestId: string) => void
  onOpenHistory: (studentId: string) => void
}) {
  const apiBaseUrl = useMemo(
    () =>
      ((import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim() || 'http://localhost:8787').replace(
        /\/+$/g,
        '',
      ),
    [],
  )
  const pending = useMemo(() => consultRequests.filter((r) => r.status === 'pending'), [consultRequests])
  const accepted = useMemo(() => consultRequests.filter((r) => r.status === 'accepted'), [consultRequests])
  const acceptedStudents = useMemo(() => {
    const map = new Map<string, { studentId: string; studentName: string }>()
    for (const r of accepted) {
      if (!map.has(r.studentId)) {
        map.set(r.studentId, {
          studentId: r.studentId,
          studentName: r.studentName || r.studentEmail || 'Student',
        })
      }
    }
    return Array.from(map.values())
  }, [accepted])

  const [live, setLive] = useState(false)
  const [callError, setCallError] = useState<string | null>(null)
  const [micOn, setMicOn] = useState(true)
  const [camOn, setCamOn] = useState(true)
  const localVideoRef = useRef<HTMLDivElement | null>(null)
  const rtcRef = useRef<{
    client: IAgoraRTCClient
    uid: number
    channelName: string
    localAudio?: ILocalAudioTrack
    localVideo?: ILocalVideoTrack
  } | null>(null)

  const stopLive = useCallback(async () => {
    const rtc = rtcRef.current
    if (!rtc) return
    rtcRef.current = null
    setLive(false)
    setCallError(null)
    try {
      try {
        await rtc.client.unpublish([rtc.localAudio, rtc.localVideo].filter(Boolean) as unknown as [])
      } catch {
        // ignore
      }
      try {
        rtc.localAudio?.stop()
        rtc.localAudio?.close()
      } catch {
        // ignore
      }
      try {
        rtc.localVideo?.stop()
        rtc.localVideo?.close()
      } catch {
        // ignore
      }
      try {
        await rtc.client.leave()
      } catch {
        // ignore
      }
    } finally {
      if (localVideoRef.current) localVideoRef.current.innerHTML = ''
    }
  }, [])

  const startLive = useCallback(async () => {
    if (live) return
    setCallError(null)
    const mod = await preloadAgoraSdk()
    const AgoraRTC = mod.default
    const uid = Math.floor(Math.random() * 1_000_000_000) + 1
    const channelName = `studio_${teacherId}`
    const client = AgoraRTC.createClient({ mode: 'rtc', codec: 'vp8' })
    try {
      const tokenRes = await fetch(`${apiBaseUrl}/api/agora/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channelName, uid, role: 'publisher', expireSeconds: 3600 }),
      })
      if (!tokenRes.ok) throw new Error(`Token error ${tokenRes.status}`)
      const tokenPayload = (await tokenRes.json()) as { token?: string; appId?: string }
      const token = String(tokenPayload.token || '').trim()
      const appId = String(tokenPayload.appId || '').trim()
      if (!token || !appId) throw new Error('Invalid Agora token response')

      const [localAudio, localVideo] = await AgoraRTC.createMicrophoneAndCameraTracks()
      localAudio.setEnabled(micOn)
      localVideo.setEnabled(camOn)

      await client.join(appId, channelName, token, uid)
      await client.publish([localAudio, localVideo])

      rtcRef.current = { client, uid, channelName, localAudio, localVideo }
      if (localVideoRef.current) localVideo.play(localVideoRef.current)
      setLive(true)
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to start live stream.'
      setCallError(msg)
      try {
        await client.leave()
      } catch {
        // ignore
      }
      if (localVideoRef.current) localVideoRef.current.innerHTML = ''
      setLive(false)
    }
  }, [apiBaseUrl, camOn, live, micOn, teacherId])

  useEffect(() => {
    const rtc = rtcRef.current
    if (!rtc) return
    void rtc.localAudio?.setEnabled(micOn)
  }, [micOn])

  useEffect(() => {
    const rtc = rtcRef.current
    if (!rtc) return
    void rtc.localVideo?.setEnabled(camOn)
  }, [camOn])

  useEffect(() => {
    return () => {
      void stopLive()
    }
  }, [stopLive])

  return (
    <main className="thShell">
      <div className="thBg" aria-hidden="true" />
      <header className="thTop">
        <div className="thBar">
          <button className="thBtn" type="button" onClick={onBack}>
            Back
          </button>
          <div className="thTitle">
            <span className="thBrandInline">
              <EdulabWordmark />
            </span>{' '}
            <span className="thBrandSep" aria-hidden="true">
              •
            </span>{' '}
            Teacher Studio <span className="thMono">{looksLikeUuid(teacherId) ? teacherId.slice(0, 8) : ''}</span>
          </div>
          <div />
        </div>
      </header>

      <section className="thStudio" aria-label="Teacher live studio">
        <div className="thPreview">
          <div className="lcAgoraVideo" ref={localVideoRef} />
          {live ? (
            <div className="thLiveBadge">
              <span className="thLiveDot" aria-hidden="true" />
              Live
            </div>
          ) : null}
          <div className="thViewers">
            Channel <span className="thMono">studio_{looksLikeUuid(teacherId) ? teacherId.slice(0, 8) : ''}</span>
          </div>
          {!live ? <div className="thPreviewLabel">Preview • Start Live to broadcast</div> : null}
          {callError ? <div className="thPreviewLabel">{callError}</div> : null}

          <div className="thToolbar" aria-label="Studio controls">
            <button className={`thTool ${micOn ? 'active' : ''}`} type="button" onClick={() => setMicOn((v) => !v)} disabled={!live}>
              {micOn ? 'Mic On' : 'Mic Off'}
            </button>
            <button className={`thTool ${camOn ? 'active' : ''}`} type="button" onClick={() => setCamOn((v) => !v)} disabled={!live}>
              {camOn ? 'Cam On' : 'Cam Off'}
            </button>
            {live ? (
              <button className="thTool danger" type="button" onClick={() => void stopLive()}>
                End Live
              </button>
            ) : (
              <button className="thTool" type="button" onClick={() => void startLive()}>
                Start Live
              </button>
            )}
          </div>
        </div>

        <aside className="thSide" aria-label="Studio sidebar">
          <div className="thPanel" style={{ width: '100%' }}>
            <div className="thPanelTitle">Pending Requests</div>
            <div className="thNote">Approve students, then start a 1:1 video call.</div>
            <div className="thBookingRow" role="list" style={{ marginTop: 12 }}>
              {pending.length ? (
                pending.map((r) => (
                  <div key={r.id} className="thBookingCard" role="listitem">
                    <div className="thBookingAvatar" aria-hidden="true" />
                    <div className="thBookingMeta">
                      <div className="thBookingName">{r.studentName || r.studentEmail || 'Student'}</div>
                      <div className="thBookingSub">
                        <span className="thMono">{r.createdAt ? new Date(r.createdAt).toLocaleString() : 'Request'}</span>
                      </div>
                    </div>
                    <div className="thBookingActions">
                      <button className="thBtn" type="button" onClick={() => onOpenHistory(r.studentId)}>
                        Study History
                      </button>
                      <button className="thBtn primary" type="button" onClick={() => onStartConsult(r.id)}>
                        Accept & Start
                      </button>
                    </div>
                  </div>
                ))
              ) : (
                <div className="thNote" style={{ marginTop: 0 }}>No pending requests.</div>
              )}
            </div>
          </div>

          <div className="thPanel" style={{ width: '100%', marginTop: 14 }}>
            <div className="thPanelTitle">Accepted Students</div>
            <div className="thBookingRow" role="list" style={{ marginTop: 12 }}>
              {acceptedStudents.length ? (
                acceptedStudents.map((s) => (
                  <div key={s.studentId} className="thBookingCard" role="listitem">
                    <div className="thBookingAvatar" aria-hidden="true" />
                    <div className="thBookingMeta">
                      <div className="thBookingName">{s.studentName}</div>
                      <div className="thBookingSub">
                        <span className="thMono">{s.studentId.slice(0, 8)}</span> • Accepted
                      </div>
                    </div>
                    <div className="thBookingActions">
                      <button className="thBtn" type="button" onClick={() => onOpenHistory(s.studentId)}>
                        Study History
                      </button>
                    </div>
                  </div>
                ))
              ) : (
                <div className="thNote" style={{ marginTop: 0 }}>No accepted students yet.</div>
              )}
            </div>
          </div>
        </aside>
      </section>
    </main>
  )
}

type TeacherConsultMessage = { id: string; from: 'You' | 'Student'; text: string }

function PrivateConsultationPage({
  tutorId,
  sessionId,
  studentName,
  onBack,
}: {
  tutorId: string
  sessionId: string
  studentName: string
  onBack: () => void
}) {
  const apiBaseUrl = useMemo(
    () =>
      ((import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim() || 'http://localhost:8787').replace(
        /\/+$/g,
        '',
      ),
    [],
  )

  const [chat, setChat] = useState<TeacherConsultMessage[]>(() => [
    { id: 's-1', from: 'Student', text: 'Hello teacher.' },
  ])
  const [draft, setDraft] = useState('')
  const [boardItems, setBoardItems] = useState<string[]>(() => [
    'Focus: Part 2 story arc + timing',
    'Pronunciation: word stress and linking',
  ])
  const [pipOn, setPipOn] = useState(true)
  const [joined, setJoined] = useState(false)
  const [callError, setCallError] = useState<string | null>(null)
  const [micOn, setMicOn] = useState(true)
  const [camOn, setCamOn] = useState(true)
  const chatBodyRef = useRef<HTMLDivElement | null>(null)
  const remoteVideoRef = useRef<HTMLDivElement | null>(null)
  const localVideoRef = useRef<HTMLDivElement | null>(null)
  const rtcRef = useRef<{
    client: IAgoraRTCClient
    uid: number
    channelName: string
    localAudio?: ILocalAudioTrack
    localVideo?: ILocalVideoTrack
    remoteUid?: string
  } | null>(null)

  useEffect(() => {
    const el = chatBodyRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [chat.length])

  const leaveCall = useCallback(async () => {
    const rtc = rtcRef.current
    if (!rtc) return
    rtcRef.current = null
    setJoined(false)
    setCallError(null)
    try {
      try {
        await rtc.client.unpublish([rtc.localAudio, rtc.localVideo].filter(Boolean) as unknown as [])
      } catch {
        // ignore
      }
      try {
        rtc.localAudio?.stop()
        rtc.localAudio?.close()
      } catch {
        // ignore
      }
      try {
        rtc.localVideo?.stop()
        rtc.localVideo?.close()
      } catch {
        // ignore
      }
      try {
        await rtc.client.leave()
      } catch {
        // ignore
      }
    } finally {
      if (remoteVideoRef.current) remoteVideoRef.current.innerHTML = ''
      if (localVideoRef.current) localVideoRef.current.innerHTML = ''
    }
  }, [])

  const joinCall = useCallback(async () => {
    if (joined) return
    setCallError(null)
    const mod = await preloadAgoraSdk()
    const AgoraRTC = mod.default
    const uid = Math.floor(Math.random() * 1_000_000_000) + 1
    const channelName = `consult_${sessionId || tutorId}`
    const client = AgoraRTC.createClient({ mode: 'rtc', codec: 'vp8' })

    try {
      const tokenRes = await fetch(`${apiBaseUrl}/api/agora/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channelName, uid, role: 'publisher', expireSeconds: 3600 }),
      })
      if (!tokenRes.ok) throw new Error(`Token error ${tokenRes.status}`)
      const tokenPayload = (await tokenRes.json()) as { token?: string; appId?: string }
      const token = String(tokenPayload.token || '').trim()
      const appId = String(tokenPayload.appId || '').trim()
      if (!token || !appId) throw new Error('Invalid Agora token response')

      client.on('user-published', async (user: IAgoraRTCRemoteUser, mediaType) => {
        await client.subscribe(user, mediaType)
        if (mediaType === 'video') {
          if (remoteVideoRef.current) remoteVideoRef.current.innerHTML = ''
          if (remoteVideoRef.current) user.videoTrack?.play(remoteVideoRef.current)
        }
        if (mediaType === 'audio') {
          user.audioTrack?.play()
        }
      })

      client.on('user-unpublished', (user: IAgoraRTCRemoteUser, mediaType) => {
        if (mediaType === 'video') {
          if (remoteVideoRef.current) remoteVideoRef.current.innerHTML = ''
        }
        if (mediaType === 'audio') {
          user.audioTrack?.stop()
        }
      })

      client.on('user-left', () => {
        if (remoteVideoRef.current) remoteVideoRef.current.innerHTML = ''
      })

      const [localAudio, localVideo] = await AgoraRTC.createMicrophoneAndCameraTracks()
      localAudio.setEnabled(micOn)
      localVideo.setEnabled(camOn)

      await client.join(appId, channelName, token, uid)
      await client.publish([localAudio, localVideo])
      if (localVideoRef.current) localVideo.play(localVideoRef.current)

      rtcRef.current = {
        client,
        uid,
        channelName,
        localAudio,
        localVideo,
      }
      setJoined(true)
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to join Agora call.'
      setCallError(msg)
      try {
        await client.leave()
      } catch {
        // ignore
      }
    }
  }, [apiBaseUrl, camOn, joined, micOn, sessionId, tutorId])

  useEffect(() => {
    return () => {
      void leaveCall()
    }
  }, [leaveCall])

  useEffect(() => {
    const rtc = rtcRef.current
    if (!rtc) return
    rtc.localAudio?.setEnabled(micOn)
  }, [micOn])

  useEffect(() => {
    const rtc = rtcRef.current
    if (!rtc) return
    rtc.localVideo?.setEnabled(camOn)
  }, [camOn])

  useEffect(() => {
    const rtc = rtcRef.current
    if (!rtc) return
    if (!joined) return
    if (!pipOn) return
    if (!localVideoRef.current) return
    try {
      localVideoRef.current.innerHTML = ''
    } catch {
      // ignore
    }
    try {
      rtc.localVideo?.play(localVideoRef.current)
    } catch {
      // ignore
    }
  }, [joined, pipOn])

  return (
    <main className="lcShell">
      <div className="lcBg" aria-hidden="true" />

      <header className="lcTop">
        <div className="lcBar">
          <button className="lcBack" type="button" onClick={onBack}>
            Back
          </button>
          <div className="lcTitle">
            Live Consultation <span className="lcMono">{studentName}</span>
          </div>
          <div className="lcRight">
            <button
              className={`lcBtn ${joined ? 'lcLeave' : 'lcJoin'}`}
              type="button"
              onClick={joined ? leaveCall : joinCall}
            >
              {joined ? 'Leave' : 'Join'}
            </button>
            <button className={`lcBtn ${micOn ? 'active' : ''}`} type="button" onClick={() => setMicOn((v) => !v)} disabled={!joined}>
              {micOn ? 'Mic On' : 'Mic Off'}
            </button>
            <button className={`lcBtn ${camOn ? 'active' : ''}`} type="button" onClick={() => setCamOn((v) => !v)} disabled={!joined}>
              {camOn ? 'Cam On' : 'Cam Off'}
            </button>
            <button className="lcBtn" type="button" onClick={() => setPipOn((v) => !v)}>
              {pipOn ? 'PiP On' : 'PiP Off'}
            </button>
            <button
              className="lcBtn danger"
              type="button"
              onClick={() => {
                void leaveCall().finally(onBack)
              }}
            >
              End Call
            </button>
          </div>
        </div>
      </header>

      <section className="lcStage" aria-label="Live consultation room">
        <div className="lcVideo">
          <div className="lcTutorVideo" aria-label="Student video stream">
            <div className="lcAgoraVideo" ref={remoteVideoRef} />
            <div className="lcTutorBadge">
              <span className="tmLiveDot" aria-hidden="true" />
              {joined ? 'Agora Connected' : 'Agora Disconnected'}
            </div>
            <div className="lcTutorName">{studentName}</div>

            {pipOn ? (
              <div className="lcPip" aria-label="Teacher camera preview">
                <div className="lcPipRing" aria-hidden="true" />
                <div className="lcAgoraPip" ref={localVideoRef} />
              </div>
            ) : null}
          </div>

          {callError ? <div className="lcCallError">{callError}</div> : null}

          <div className="lcBoard" aria-label="Shared whiteboard">
            <div className="lcBoardTop">
              <div className="lcBoardTitle">Shared Whiteboard</div>
              <div className="lcBoardBtns">
                <button
                  className="lcBtn"
                  type="button"
                  onClick={() =>
                    setBoardItems((items) => [...items, 'Note: improve coherence with linking phrases.'])
                  }
                >
                  Add Note
                </button>
                <button
                  className="lcBtn"
                  type="button"
                  onClick={() => setBoardItems((items) => [...items, 'Voice note queued.'])}
                >
                  Voice Note
                </button>
              </div>
            </div>

            <div className="lcBoardBody" role="list">
              {boardItems.map((it, i) => (
                <div key={`${it}-${i}`} className="lcBoardItem" role="listitem">
                  {it}
                </div>
              ))}
            </div>
          </div>
        </div>

        <aside className="lcChat" aria-label="Live chat">
          <div className="lcChatTop">
            <div className="lcChatTitle">Live Chat</div>
            <div className="lcChatSub">Discuss in real time</div>
          </div>
          <div className="lcChatBody" ref={chatBodyRef}>
            {chat.map((m) => (
              <div key={m.id} className={`lcMsg ${m.from === 'You' ? 'me' : 'tutor'}`}>
                <div className="lcMsgFrom">{m.from}</div>
                <div className="lcMsgText">{m.text}</div>
              </div>
            ))}
          </div>
          <form
            className="lcChatForm"
            onSubmit={(e) => {
              e.preventDefault()
              const text = draft.trim()
              if (!text) return
              setChat((c) => [...c, { id: `${Date.now()}-me`, from: 'You', text }])
              setDraft('')
            }}
          >
            <input
              className="lcChatInput"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="Type a message…"
            />
            <button className="lcSend" type="submit">
              Send
            </button>
          </form>
        </aside>
      </section>
    </main>
  )
}

type LeaderboardSegment = 'global' | 'local' | 'weekly'

type LeaderboardUser = {
  id: string
  username: string
  powerScore: number
  bandPrediction: number
  country: 'VN' | 'Global'
  weeklyBoost: number
}

type StudentGoals = {
  dreamUniversity: string
  targetBand: string
}

type PracticeHistoryItem = {
  id: string
  isoDate: string
  skill: PracticeSkill
  summary: string
}

function isFiniteNumber(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n)
}

function attemptPoints(a: { score_percent?: number | null; score_band?: number | null }) {
  const pct = a.score_percent
  if (isFiniteNumber(pct)) return clamp(pct, 0, 100)
  const band = a.score_band
  if (isFiniteNumber(band)) return clamp(band, 0, 9) * 10
  return 0
}

async function upsertLeaderboardFromAttempts(userId: string) {
  if (!supabaseConfigured) return
  if (!looksLikeUuid(userId)) return

  const { data: attempts, error: attemptsError } = await supabase
    .from('practice_attempts')
    .select('score_band, score_percent, created_at')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(200)
  if (attemptsError) return

  const { data: profile } = await supabase
    .from('profiles')
    .select('display_name, country')
    .eq('id', userId)
    .maybeSingle()

  const now = Date.now()
  const weekCutoff = now - 7 * 24 * 60 * 60 * 1000

  let power = 0
  let weekly = 0
  const bands: number[] = []

  for (const row of attempts || []) {
    const createdAt = typeof row.created_at === 'string' ? Date.parse(row.created_at) : NaN
    const pts = attemptPoints({ score_percent: row.score_percent, score_band: row.score_band })
    power += pts
    if (Number.isFinite(createdAt) && createdAt >= weekCutoff) weekly += pts
    if (isFiniteNumber(row.score_band)) bands.push(row.score_band)
  }

  const bandPrediction =
    bands.length > 0 ? Number((bands.slice(0, 20).reduce((a, b) => a + b, 0) / Math.min(20, bands.length)).toFixed(1)) : null

  await supabase.from('leaderboard_entries').upsert(
    {
      user_id: userId,
      display_name: profile?.display_name ? String(profile.display_name).trim() : null,
      country: profile?.country ? String(profile.country).trim() : 'Global',
      power_score: Math.round(power),
      weekly_score: Math.round(weekly),
      band_prediction: bandPrediction,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'user_id' },
  )
}

function StudentProfilePage({
  currentUserId,
  userEmail,
  displayName,
  onBack,
  onOpenLeaderboard,
  onSyncCalendar,
}: {
  currentUserId: string | null
  userEmail: string
  displayName?: string
  onBack: () => void
  onOpenLeaderboard: () => void
  onSyncCalendar: () => void
}) {
  const [toast, setToast] = useState<string | null>(null)
  const toastTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current)
    }
  }, [])

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => setToast(null), 1800)
  }, [])

  const [goals, setGoals] = useState<StudentGoals>({ dreamUniversity: '', targetBand: '7.0' })
  const [saving, setSaving] = useState(false)
  const [loading, setLoading] = useState(false)
  const [history, setHistory] = useState<PracticeHistoryItem[]>([])
  const [contributions, setContributions] = useState<number[]>(() => Array.from({ length: 52 * 7 }).fill(0) as number[])
  const [scorecards, setScorecards] = useState<
    Array<{ skill: PracticeSkill; label: string; band: number; delta: number }>
  >([
    { skill: 'reading', label: 'Reading', band: 0, delta: 0 },
    { skill: 'writing', label: 'Writing', band: 0, delta: 0 },
    { skill: 'listening', label: 'Listening', band: 0, delta: 0 },
    { skill: 'speaking', label: 'Speaking', band: 0, delta: 0 },
  ])
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null)
  const [avatarUploading, setAvatarUploading] = useState(false)
  const avatarInputRef = useRef<HTMLInputElement | null>(null)
  const avatarInitial = useMemo(() => {
    const s = (displayName || userEmail || 'S').trim()
    return s ? s.slice(0, 1).toUpperCase() : 'S'
  }, [displayName, userEmail])

  const loadStudentData = useCallback(async () => {
    if (!supabaseConfigured) return
    if (!currentUserId || !looksLikeUuid(currentUserId)) return
    setLoading(true)
    try {
      const [{ data: profile, error: profileError }, { data: attempts, error: attemptsError }] = await Promise.all([
        supabase
          .from('profiles')
          .select('dream_university, target_band, avatar_url')
          .eq('id', currentUserId)
          .maybeSingle(),
        supabase
          .from('practice_attempts')
          .select('id, skill, score_band, score_percent, created_at')
          .eq('user_id', currentUserId)
          .order('created_at', { ascending: false })
          .limit(120),
      ])

      if (profileError) throw profileError
      if (attemptsError) throw attemptsError

      setGoals({
        dreamUniversity: profile?.dream_university ? String(profile.dream_university) : '',
        targetBand: profile?.target_band ? String(profile.target_band) : '7.0',
      })
      setAvatarUrl(profile?.avatar_url ? String(profile.avatar_url).trim() : null)

      const items: PracticeHistoryItem[] = (attempts || []).map((a) => {
        const skill = a.skill as PracticeSkill
        const isoDate = a.created_at ? toIsoDate(new Date(a.created_at)) : toIsoDate(new Date())
        const band = isFiniteNumber(a.score_band) ? a.score_band.toFixed(1) : null
        const pct = isFiniteNumber(a.score_percent) ? `${Math.round(a.score_percent)}%` : null
        const summary =
          band && pct ? `Band ${band} • ${pct}` : band ? `Band ${band}` : pct ? `Score ${pct}` : 'Completed'
        return { id: String(a.id), isoDate, skill, summary }
      })
      setHistory(items.slice(0, 12))

      const now = startOfDay(new Date())
      const weeks = 52
      const days = 7
      const grid = Array.from({ length: weeks * days }).fill(0) as number[]
      const countsByDay = new Map<string, number>()
      for (const a of attempts || []) {
        if (!a.created_at) continue
        const d = toIsoDate(new Date(a.created_at))
        countsByDay.set(d, (countsByDay.get(d) || 0) + 1)
      }
      for (let w = 0; w < weeks; w += 1) {
        for (let d = 0; d < days; d += 1) {
          const dt = addDays(now, -(w * days + d))
          const key = toIsoDate(dt)
          const c = countsByDay.get(key) || 0
          const v = c <= 0 ? 0 : c === 1 ? 1 : c === 2 ? 2 : c === 3 ? 3 : 4
          grid[w * days + d] = v
        }
      }
      setContributions(grid)

      const bySkill = new Map<PracticeSkill, number[]>()
      for (const a of attempts || []) {
        const skill = a.skill as PracticeSkill
        const band = isFiniteNumber(a.score_band) ? a.score_band : null
        if (!band) continue
        const list = bySkill.get(skill) || []
        list.push(band)
        bySkill.set(skill, list)
      }
      const mk = (skill: PracticeSkill, label: string) => {
        const arr = bySkill.get(skill) || []
        const band = arr[0] ?? 0
        const prev = arr[1] ?? band
        return { skill, label, band: Number(band.toFixed(1)), delta: Number((band - prev).toFixed(1)) }
      }
      setScorecards([mk('reading', 'Reading'), mk('writing', 'Writing'), mk('listening', 'Listening'), mk('speaking', 'Speaking')])
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to load student data.'
      showToast(msg)
    } finally {
      setLoading(false)
    }
  }, [currentUserId, showToast])

  useEffect(() => {
    void loadStudentData()
  }, [loadStudentData])

  const uploadStudentAvatar = useCallback(
    async (file: File) => {
      if (!supabaseConfigured) return
      if (!currentUserId || !looksLikeUuid(currentUserId)) return
      if (avatarUploading) return
      const maxBytes = 5 * 1024 * 1024
      if (file.size > maxBytes) {
        showToast('Image too large. Max 5MB.')
        return
      }
      if (!file.type.startsWith('image/')) {
        showToast('Please upload an image file.')
        return
      }
      setAvatarUploading(true)
      try {
        const ext = (file.name.split('.').pop() || '').trim().toLowerCase() || 'jpg'
        const safeExt = ext.replace(/[^a-z0-9]/g, '').slice(0, 6) || 'jpg'
        const objectPath = `${currentUserId}/avatar.${safeExt}`
        const { error: uploadError } = await supabase.storage.from('avatars').upload(objectPath, file, {
          upsert: true,
          contentType: file.type,
          cacheControl: '3600',
        })
        if (uploadError) throw uploadError

        const { data: publicData } = supabase.storage.from('avatars').getPublicUrl(objectPath)
        const baseUrl = String(publicData.publicUrl || '').trim()
        if (!baseUrl) throw new Error('No public URL returned.')
        const finalUrl = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}v=${Date.now()}`

        const { error: profileError } = await supabase.from('profiles').upsert(
          {
            id: currentUserId,
            avatar_url: finalUrl,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'id' },
        )
        if (profileError) throw profileError

        setAvatarUrl(finalUrl)
        showToast('Profile photo updated.')
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Unable to upload image.'
        showToast(msg)
      } finally {
        setAvatarUploading(false)
      }
    },
    [avatarUploading, currentUserId, showToast],
  )

  const voiceBars = useMemo(() => Array.from({ length: 22 }), [])

  async function onSaveGoals() {
    setSaving(true)
    try {
      if (!supabaseConfigured) throw new Error('Supabase is not configured.')
      if (!currentUserId || !looksLikeUuid(currentUserId)) throw new Error('Missing Supabase user.')
      const target = Number(goals.targetBand)
      const targetBand = Number.isFinite(target) ? Math.max(0, Math.min(9, target)) : null
      const { error } = await supabase
        .from('profiles')
        .upsert(
          {
            id: currentUserId,
            dream_university: goals.dreamUniversity.trim() || null,
            target_band: targetBand,
          },
          { onConflict: 'id' },
        )
      if (error) throw error
      showToast('Saved.')
      onSyncCalendar()
      void loadStudentData()
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to save goals.'
      showToast(msg)
    }
    setSaving(false)
  }

  return (
    <main className="spShell">
      <div className="spBg" aria-hidden="true" />

      <header className="spTop">
        <div className="spBar">
          <button className="spBack" type="button" onClick={onBack}>
            Back
          </button>
          <div className="spTitle">Student Profile</div>
          <button className="spRankLink" type="button" onClick={onOpenLeaderboard}>
            <Icon name="trophy" className="spTrophy" />
            Current Rank
          </button>
        </div>
      </header>

      <section className="spBody" aria-label="Student profile">
        <section className="spIdentity" aria-label="Identity header">
          <div className="spAvatarHero">
            <div className="spAvatar" aria-hidden="true">
              {avatarUrl ? <img className="spAvatarImg" src={avatarUrl} alt="" /> : <span className="spAvatarInitial">{avatarInitial}</span>}
            </div>
            <input
              ref={avatarInputRef}
              type="file"
              accept="image/*"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.currentTarget.files?.[0]
                if (!file) return
                void uploadStudentAvatar(file)
                e.currentTarget.value = ''
              }}
            />
            <button
              className="spEdit"
              type="button"
              onClick={() => avatarInputRef.current?.click()}
              aria-label="Edit avatar"
              disabled={avatarUploading}
            >
              <Icon name="camera" className="spEditIcon" />
            </button>
          </div>
          <div className="spIdMeta">
            <div className="spName">{displayName || 'Student'}</div>
            <div className="spEmail">{userEmail}</div>
          </div>

          <div className="spHeatWrap" aria-label="Contribution graph">
            <div className="spHeatTop">Practice Consistency • 12 months</div>
            <div className="spHeat">
              {contributions.map((v, idx) => (
                <span key={idx} className={`spCell lv${v}`} />
              ))}
            </div>
          </div>
        </section>

        <section className="spScorecard" aria-label="IELTS scorecard">
          <div className="spSectionTitle">IELTS Scorecard</div>
          <div className="spGrid">
            {scorecards.map((c) => (
              <div key={c.skill} className={`spSkillCard ${c.skill}`}>
                <div className="spSkillTop">
                  <div className="spSkillName">{c.label}</div>
                  <div className={`spDelta ${c.delta >= 0 ? 'up' : 'down'}`}>
                    {c.delta >= 0 ? '▲' : '▼'} {Math.abs(c.delta).toFixed(1)}
                  </div>
                </div>
                <div className="spBand">
                  <span className="spBandNum">{c.band ? c.band.toFixed(1) : '—'}</span>
                  <span className="spBandLbl">Band</span>
                </div>
              </div>
            ))}
          </div>

          <div className="spVoiceBest" aria-label="Best speaking performance">
            <div className="spVoiceTop">
              <div className="spVoiceTitle">Best Speaking Performance</div>
              <div className="spVoiceSub">{loading ? 'Loading…' : 'Waveform preview'}</div>
            </div>
            <button className="spPlay" type="button" onClick={() => showToast('Coming soon')}>
              Play 10s
            </button>
            <div className="spWave" aria-hidden="true">
              {voiceBars.map((_, i) => (
                <span key={i} className="spWBar" style={{ ['--i' as never]: i }} />
              ))}
            </div>
          </div>
        </section>

        <section className="spGoals" aria-label="Bio and goals">
          <div className="spSectionTitle">Bio & Goals</div>
          <div className="spGoalRow">
            <label className="spLabel">
              Dream University
              <textarea
                className="spInput spTextArea"
                value={goals.dreamUniversity}
                onChange={(e) => setGoals((g) => ({ ...g, dreamUniversity: e.target.value }))}
                placeholder="e.g., University of Melbourne"
              />
            </label>
            <label className="spLabel">
              Target Band Score
              <input
                className="spInput"
                value={goals.targetBand}
                onChange={(e) => setGoals((g) => ({ ...g, targetBand: e.target.value }))}
                placeholder="e.g., 7.5"
              />
            </label>
          </div>
          <button className="spSave" type="button" onClick={onSaveGoals} disabled={saving}>
            {saving ? 'Syncing…' : 'Save & Sync'}
          </button>
        </section>

        <section className="spHistory" aria-label="Practice history">
          <div className="spSectionTitle">Practice History</div>
          <div className="spTimeline">
            {history.map((h) => (
              <div key={h.id} className="spEvent">
                <div className="spEventDot" aria-hidden="true" />
                <div className="spEventBody">
                  <div className="spEventTop">
                    <span className="spEventDate">{h.isoDate}</span>
                    <span className={`spEventSkill ${h.skill}`}>{h.skill}</span>
                  </div>
                  <div className="spEventText">{h.summary}</div>
                </div>
              </div>
            ))}
          </div>
        </section>
      </section>

      {toast ? (
        <div className="spToast" role="status" aria-live="polite">
          {toast}
        </div>
      ) : null}
    </main>
  )
}

function QuestDailyPhotoPage({
  currentUserId,
  completed,
  onBack,
  onCompleted,
  onStartSpeaking,
}: {
  currentUserId: string | null
  completed: boolean
  onBack: () => void
  onCompleted: () => void
  onStartSpeaking: (cueCard: string) => void
}) {
  const apiBaseUrl = useMemo(
    () => String(import.meta.env.VITE_API_BASE_URL || 'http://localhost:8787').trim().replace(/\/+$/, ''),
    [],
  )
  const [file, setFile] = useState<File | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [imageUrl, setImageUrl] = useState<string | null>(null)
  const [analyzing, setAnalyzing] = useState(false)
  const [cueCard, setCueCard] = useState('')
  const [extractedText, setExtractedText] = useState('')
  const [labels, setLabels] = useState<string[]>([])

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl)
    }
  }, [previewUrl])

  const pickFile = useCallback((f: File) => {
    setFile(f)
    setError(null)
    setCueCard('')
    setExtractedText('')
    setLabels([])
    setImageUrl(null)
    const nextUrl = URL.createObjectURL(f)
    setPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev)
      return nextUrl
    })
  }, [])

  const saveCompletion = useCallback(
    async (meta: Record<string, unknown>) => {
      if (!supabaseConfigured) throw new Error('Supabase is not configured.')
      if (!currentUserId || !looksLikeUuid(currentUserId)) throw new Error('Missing Supabase user.')
      const today = toIsoDate(new Date())
      const { error: upError } = await supabase
        .from('quest_completions')
        .upsert(
          {
            user_id: currentUserId,
            quest_id: 'daily-photo',
            quest_date: today,
            metadata: meta as never,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'user_id,quest_id,quest_date' },
        )
      if (upError) throw upError
      const points = 40
      await supabase.from('practice_attempts').insert({
        user_id: currentUserId,
        skill: 'speaking',
        level: null,
        source_mode: 'quest',
        duration_seconds: null,
        prompt: { questId: 'daily-photo', topic: 'building' },
        answers: { imageUrl: meta.image_url || null },
        result: { points, ...meta },
        score_band: null,
        score_percent: points,
      })
      await upsertLeaderboardFromAttempts(currentUserId)
      onCompleted()
    },
    [currentUserId, onCompleted],
  )

  const uploadAndAnalyze = useCallback(async () => {
    if (uploading || analyzing) return
    if (!file) {
      setError('Choose an image first.')
      return
    }
    if (!supabaseConfigured) {
      setError(supabaseConfigError || 'Supabase is not configured.')
      return
    }
    if (!currentUserId || !looksLikeUuid(currentUserId)) {
      setError('Missing Supabase user.')
      return
    }

    const maxBytes = 5 * 1024 * 1024
    if (file.size > maxBytes) {
      setError('Image too large. Max 5MB.')
      return
    }
    if (!file.type.startsWith('image/')) {
      setError('Please upload an image file.')
      return
    }

    setUploading(true)
    setError(null)
    try {
      const ext = (file.name.split('.').pop() || '').trim().toLowerCase() || 'jpg'
      const safeExt = ext.replace(/[^a-z0-9]/g, '').slice(0, 6) || 'jpg'
      const objectPath = `${currentUserId}/${toIsoDate(new Date())}/building.${safeExt}`
      const { error: uploadError } = await supabase.storage.from('quest_uploads').upload(objectPath, file, {
        upsert: true,
        contentType: file.type,
        cacheControl: '3600',
      })
      if (uploadError) throw uploadError

      const { data: publicData } = supabase.storage.from('quest_uploads').getPublicUrl(objectPath)
      const baseUrl = String(publicData.publicUrl || '').trim()
      if (!baseUrl) throw new Error('No public URL returned.')
      const finalUrl = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}v=${Date.now()}`
      setImageUrl(finalUrl)
      setUploading(false)

      setAnalyzing(true)
      const res = await fetch(`${apiBaseUrl}/api/quests/daily-photo/building`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageUrl: finalUrl }),
      })
      if (!res.ok) throw new Error(`Backend error ${res.status}`)
      const payload = (await res.json()) as {
        cueCard?: string
        extractedText?: string
        labels?: string[]
      }
      const nextCue = String(payload.cueCard || '').trim()
      const nextText = String(payload.extractedText || '').trim()
      const nextLabels = Array.isArray(payload.labels) ? payload.labels.map((x) => String(x).trim()).filter(Boolean) : []
      setCueCard(nextCue)
      setExtractedText(nextText)
      setLabels(nextLabels)
      await saveCompletion({
        image_url: finalUrl,
        cue_card: nextCue,
        extracted_text: nextText,
        labels: nextLabels,
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to complete quest.'
      setError(msg)
    } finally {
      setUploading(false)
      setAnalyzing(false)
    }
  }, [analyzing, apiBaseUrl, currentUserId, file, saveCompletion, uploading])

  return (
    <main className="sdShell">
      <div className="gaBg" aria-hidden="true">
        <div className="gaGrid" />
        <div className="gaOrbs">
          <span className="gaOrb orb1" />
          <span className="gaOrb orb2" />
          <span className="gaOrb orb3" />
        </div>
        <div className="gaParticles">
          {Array.from({ length: 16 }).map((_, i) => (
            <span key={i} className="gaParticle" style={{ ['--i' as never]: i }} />
          ))}
        </div>
        <div className="gaScanlines" />
      </div>

      <div className="sdContent">
        <section className="sdSection" aria-label="Daily photo quest">
          <div className="sdSectionTop">
            <div className="sdSectionTitle">Daily Challenge</div>
            <div className="sdSectionMeta">Snap a photo of a building for Part 2 practice</div>
          </div>

          <div style={{ marginTop: 14, display: 'flex', gap: 10 }}>
            <button className="sdNavBtn" type="button" onClick={onBack}>
              Back
            </button>
            {cueCard ? (
              <button className="sdNavBtn primary" type="button" onClick={() => onStartSpeaking(cueCard)}>
                Start Speaking
              </button>
            ) : null}
          </div>

          <div className="thPanel" style={{ width: '100%', marginTop: 14 }}>
            <div style={{ display: 'flex', gap: 12, alignItems: 'center', justifyContent: 'space-between' }}>
              <div>
                <div className="sdMono">Upload photo</div>
                <div style={{ fontSize: 12, color: 'rgba(255,255,255,0.62)' }}>Camera capture supported on mobile</div>
              </div>
              <label className="sdNavBtn" style={{ cursor: 'pointer' }}>
                Choose Image
                <input
                  type="file"
                  accept="image/*"
                  capture="environment"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const f = e.currentTarget.files?.[0]
                    if (!f) return
                    pickFile(f)
                    e.currentTarget.value = ''
                  }}
                />
              </label>
            </div>

            {previewUrl ? (
              <div style={{ marginTop: 12 }}>
                <img
                  src={previewUrl}
                  alt="Selected building"
                  style={{ width: '100%', maxHeight: 320, objectFit: 'cover', borderRadius: 16, border: '1px solid rgba(255,255,255,0.12)' }}
                />
              </div>
            ) : null}

            <div style={{ marginTop: 12, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <button className="sdNavBtn primary" type="button" onClick={() => void uploadAndAnalyze()} disabled={completed || uploading || analyzing || !file}>
                {completed ? 'Completed' : uploading ? 'Uploading…' : analyzing ? 'Analyzing…' : 'Generate Cue Card'}
              </button>
              {imageUrl ? <div className="sdMono">Uploaded</div> : null}
            </div>

            {error ? <div className="thNote" style={{ marginTop: 12 }}>{error}</div> : null}
          </div>

          {cueCard ? (
            <div className="thPanel" style={{ width: '100%', marginTop: 14 }}>
              <div className="thPanelTitle">Your Part 2 Cue Card</div>
              <pre style={{ whiteSpace: 'pre-wrap', marginTop: 10, fontFamily: 'var(--mono)', color: 'rgba(255,255,255,0.88)' }}>{cueCard}</pre>
              {labels.length ? (
                <div style={{ marginTop: 10, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {labels.map((l) => (
                    <span key={l} className="sdBandPill">{l}</span>
                  ))}
                </div>
              ) : null}
              {extractedText ? (
                <div className="thNote" style={{ marginTop: 12 }}>
                  {extractedText}
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      </div>
    </main>
  )
}

function QuestShadowPage({
  currentUserId,
  completed,
  onBack,
  onCompleted,
}: {
  currentUserId: string | null
  completed: boolean
  onBack: () => void
  onCompleted: () => void
}) {
  const [secondsLeft, setSecondsLeft] = useState(90)
  const [running, setRunning] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!running) return
    const id = window.setInterval(() => {
      setSecondsLeft((s) => Math.max(0, s - 1))
    }, 1000)
    return () => window.clearInterval(id)
  }, [running])

  useEffect(() => {
    if (secondsLeft === 0) setRunning(false)
  }, [secondsLeft])

  const save = useCallback(async () => {
    if (saving) return
    if (!supabaseConfigured) return
    if (!currentUserId || !looksLikeUuid(currentUserId)) return
    setSaving(true)
    setError(null)
    try {
      const today = toIsoDate(new Date())
      const { error: upError } = await supabase
        .from('quest_completions')
        .upsert(
          {
            user_id: currentUserId,
            quest_id: 'shadow',
            quest_date: today,
            metadata: { seconds: 90, completed_at: new Date().toISOString() } as never,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'user_id,quest_id,quest_date' },
        )
      if (upError) throw upError
      const points = 30
      await supabase.from('practice_attempts').insert({
        user_id: currentUserId,
        skill: 'speaking',
        level: null,
        source_mode: 'quest',
        duration_seconds: 90,
        prompt: { questId: 'shadow', seconds: 90 },
        answers: { completed: true },
        result: { points },
        score_band: null,
        score_percent: points,
      })
      await upsertLeaderboardFromAttempts(currentUserId)
      onCompleted()
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to save quest.'
      setError(msg)
    } finally {
      setSaving(false)
    }
  }, [currentUserId, onCompleted, saving])

  return (
    <main className="sdShell">
      <div className="gaBg" aria-hidden="true">
        <div className="gaGrid" />
        <div className="gaOrbs">
          <span className="gaOrb orb1" />
          <span className="gaOrb orb2" />
          <span className="gaOrb orb3" />
        </div>
        <div className="gaParticles">
          {Array.from({ length: 16 }).map((_, i) => (
            <span key={i} className="gaParticle" style={{ ['--i' as never]: i }} />
          ))}
        </div>
        <div className="gaScanlines" />
      </div>
      <div className="sdContent">
        <section className="sdSection" aria-label="Shadow drill quest">
          <div className="sdSectionTop">
            <div className="sdSectionTitle">Speaking Drill</div>
            <div className="sdSectionMeta">Shadow a native clip for 90 seconds</div>
          </div>

          <div style={{ marginTop: 14, display: 'flex', gap: 10 }}>
            <button className="sdNavBtn" type="button" onClick={onBack}>
              Back
            </button>
          </div>

          <div className="thPanel" style={{ width: '100%', marginTop: 14 }}>
            <div className="thPanelTitle">Timer</div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 12 }}>
              <div style={{ fontFamily: 'var(--mono)', fontSize: 36, color: 'rgba(255,255,255,0.92)' }}>
                {formatTimer(secondsLeft)}
              </div>
              <div style={{ display: 'flex', gap: 10 }}>
                <button className="sdNavBtn" type="button" onClick={() => setSecondsLeft(90)} disabled={running}>
                  Reset
                </button>
                <button className="sdNavBtn primary" type="button" onClick={() => setRunning((v) => !v)} disabled={completed || secondsLeft === 0}>
                  {completed ? 'Completed' : running ? 'Pause' : 'Start'}
                </button>
              </div>
            </div>
            <div style={{ marginTop: 12, display: 'flex', justifyContent: 'flex-end' }}>
              <button
                className="sdNavBtn primary"
                type="button"
                onClick={() => void save()}
                disabled={completed || saving || secondsLeft > 0}
              >
                {completed ? 'Completed' : saving ? 'Saving…' : 'Mark Complete'}
              </button>
            </div>
            {error ? <div className="thNote" style={{ marginTop: 12 }}>{error}</div> : null}
          </div>
        </section>
      </div>
    </main>
  )
}

function QuestVocabPage({
  currentUserId,
  completed,
  onBack,
  onCompleted,
}: {
  currentUserId: string | null
  completed: boolean
  onBack: () => void
  onCompleted: () => void
}) {
  const apiBaseUrl = useMemo(
    () => String(import.meta.env.VITE_API_BASE_URL || 'http://localhost:8787').trim().replace(/\/+$/, ''),
    [],
  )
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [topic, setTopic] = useState<string>('Daily Topic')
  const [words, setWords] = useState<Array<{ word: string; pos?: string; meaning?: string; example?: string }>>([])
  const [saving, setSaving] = useState(false)
  const [view, setView] = useState<'cards' | 'list'>('cards')
  const [index, setIndex] = useState(0)
  const [flipped, setFlipped] = useState(false)
  const [learnedByWord, setLearnedByWord] = useState<Record<string, boolean>>({})
  const [expandedWord, setExpandedWord] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(`${apiBaseUrl}/api/quests/vocab`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic: 'daily', count: 12 }),
      })
      if (!res.ok) throw new Error(`Backend error ${res.status}`)
      const payload = (await res.json()) as { topic?: string; words?: Array<Record<string, unknown>> }
      setTopic(String(payload.topic || 'Daily Topic').trim() || 'Daily Topic')
      const list = Array.isArray(payload.words) ? payload.words : []
      const next = list
        .map((x) => ({
          word: String(x.word || '').trim(),
          pos: String(x.pos || '').trim() || undefined,
          meaning: String(x.meaning || '').trim() || undefined,
          example: String(x.example || '').trim() || undefined,
        }))
        .filter((x) => x.word)
        .slice(0, 12)
      setWords(next)
      setIndex(0)
      setFlipped(false)
      setLearnedByWord({})
      setExpandedWord(null)
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to load vocabulary.'
      setError(msg)
      setWords([])
    } finally {
      setLoading(false)
    }
  }, [apiBaseUrl])

  useEffect(() => {
    void load()
  }, [load])

  const total = words.length
  const learnedCount = useMemo(() => words.filter((w) => learnedByWord[w.word]).length, [learnedByWord, words])
  const canComplete = total > 0 && learnedCount >= total
  const current = index < total ? words[index] : null
  const progressPercent = total > 0 ? Math.round((learnedCount / total) * 100) : 0

  const toggleLearned = useCallback((w: string) => {
    setLearnedByWord((m) => ({ ...m, [w]: !m[w] }))
  }, [])

  const markLearnedAndNext = useCallback(() => {
    if (!current) return
    setLearnedByWord((m) => ({ ...m, [current.word]: true }))
    setIndex((i) => Math.min(total, i + 1))
    setFlipped(false)
  }, [current, total])

  const nextCard = useCallback(() => {
    setIndex((i) => Math.min(total, i + 1))
    setFlipped(false)
  }, [total])

  const save = useCallback(async () => {
    if (saving) return
    if (!supabaseConfigured) return
    if (!currentUserId || !looksLikeUuid(currentUserId)) return
    setSaving(true)
    setError(null)
    try {
      const today = toIsoDate(new Date())
      const learnedWords = words.filter((w) => learnedByWord[w.word]).map((w) => w.word)
      const { error: upError } = await supabase
        .from('quest_completions')
        .upsert(
          {
            user_id: currentUserId,
            quest_id: 'vocab',
            quest_date: today,
            metadata: { topic, words, learnedWords, learnedCount: learnedWords.length } as never,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'user_id,quest_id,quest_date' },
        )
      if (upError) throw upError
      const points = 50
      await supabase.from('practice_attempts').insert({
        user_id: currentUserId,
        skill: 'reading',
        level: null,
        source_mode: 'quest',
        duration_seconds: null,
        prompt: { questId: 'vocab', topic },
        answers: { learnedWords },
        result: { points, learnedCount: learnedWords.length, total: words.length },
        score_band: null,
        score_percent: points,
      })
      await upsertLeaderboardFromAttempts(currentUserId)
      onCompleted()
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to save quest.'
      setError(msg)
    } finally {
      setSaving(false)
    }
  }, [currentUserId, learnedByWord, onCompleted, saving, topic, words])

  return (
    <main className="sdShell">
      <div className="gaBg" aria-hidden="true">
        <div className="gaGrid" />
        <div className="gaOrbs">
          <span className="gaOrb orb1" />
          <span className="gaOrb orb2" />
          <span className="gaOrb orb3" />
        </div>
        <div className="gaParticles">
          {Array.from({ length: 16 }).map((_, i) => (
            <span key={i} className="gaParticle" style={{ ['--i' as never]: i }} />
          ))}
        </div>
        <div className="gaScanlines" />
      </div>
      <div className="sdContent">
        <section className="sdSection" aria-label="Vocabulary quest">
          <div className="sdSectionTop">
            <div className="sdSectionTitle">Vocabulary Quest</div>
            <div className="sdSectionMeta">Today’s topic: {topic}</div>
          </div>

          <div className="fcToolbar">
            <button className="sdNavBtn" type="button" onClick={onBack}>
              Back
            </button>
            <div className="fcMeta">
              <div className="fcMetaTop">Learn all words</div>
              <div className="fcTopic">
                {learnedCount}/{total || 12} learned
              </div>
            </div>
            <div className="fcRight">
              <button className="sdNavBtn" type="button" onClick={() => void load()} disabled={loading}>
                {loading ? 'Loading…' : 'New Topic'}
              </button>
              <button className="sdNavBtn" type="button" onClick={() => setView('cards')} disabled={view === 'cards'}>
                Cards
              </button>
              <button className="sdNavBtn" type="button" onClick={() => setView('list')} disabled={view === 'list'}>
                List
              </button>
              <div className="fcPills">
                <span className="fcPill">{progressPercent}%</span>
              </div>
              <button className="sdNavBtn primary" type="button" onClick={() => void save()} disabled={completed || saving || !canComplete}>
                {completed ? 'Completed' : saving ? 'Saving…' : 'Complete Quest'}
              </button>
            </div>
          </div>

          {error ? <div className="thNote" style={{ marginTop: 12 }}>{error}</div> : null}

          <div className="thPanel fcPanel" style={{ width: '100%', marginTop: 14 }}>
            {!words.length ? (
              <div className="thNote" style={{ marginTop: 0 }}>{loading ? 'Loading…' : 'No words yet.'}</div>
            ) : view === 'cards' ? (
              <>
                <div className="thPanelTitle">Cards</div>
                <div className="fcProgress">
                  <div className="fcProgressFill" style={{ width: `${progressPercent}%` }} />
                </div>
                {current ? (
                  <>
                    <button type="button" className={`fcCardBtn ${flipped ? 'flipped' : ''}`} onClick={() => setFlipped((v) => !v)}>
                      <div className="fcCardFace front">
                        <div className="fcWord">{current.word}</div>
                        <div className="fcPos">{current.pos || 'word'}</div>
                        <div className="fcHint">Tap to reveal meaning</div>
                      </div>
                      <div className="fcCardFace back">
                        <div className="fcMeaning">{current.meaning || '—'}</div>
                        {current.example ? <div className="fcExample">“{current.example}”</div> : null}
                        <div className="fcHint">Tap to flip back</div>
                      </div>
                    </button>
                    <div className="fcActions">
                      <button className="sdNavBtn" type="button" onClick={nextCard}>
                        Skip
                      </button>
                      <button
                        className="sdNavBtn primary"
                        type="button"
                        onClick={markLearnedAndNext}
                        disabled={!!learnedByWord[current.word]}
                      >
                        {learnedByWord[current.word] ? 'Learned' : 'Mark Learned'}
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="thNote" style={{ marginTop: 12 }}>
                    Finished deck. Switch to List to review, or generate a new topic.
                  </div>
                )}
              </>
            ) : (
              <>
                <div className="thPanelTitle">Word List</div>
                <div style={{ marginTop: 12, display: 'grid', gap: 10 }}>
                  {words.map((w) => {
                    const open = expandedWord === w.word
                    const isLearned = !!learnedByWord[w.word]
                    return (
                      <button
                        key={w.word}
                        type="button"
                        className="tmCard"
                        style={{ width: '100%', textAlign: 'left' }}
                        onClick={() => setExpandedWord((prev) => (prev === w.word ? null : w.word))}
                      >
                        <div className="tmInfo" style={{ width: '100%' }}>
                          <div className="tmNameRow" style={{ alignItems: 'baseline', justifyContent: 'space-between' }}>
                            <div style={{ display: 'inline-flex', alignItems: 'baseline', gap: 10 }}>
                              <div className="tmName" style={{ fontSize: 18 }}>{w.word}</div>
                              <div className="tmMono" style={{ opacity: 0.75 }}>{w.pos || ''}</div>
                            </div>
                            <div style={{ display: 'inline-flex', gap: 10, alignItems: 'center' }}>
                              <span className="fcPill" style={{ padding: '6px 10px' }}>{isLearned ? 'Learned' : 'New'}</span>
                              <button
                                className={`sdNavBtn ${isLearned ? '' : 'primary'}`}
                                type="button"
                                onClick={(e) => {
                                  e.preventDefault()
                                  e.stopPropagation()
                                  toggleLearned(w.word)
                                }}
                              >
                                {isLearned ? 'Unmark' : 'Mark'}
                              </button>
                            </div>
                          </div>
                          {open ? (
                            <div style={{ marginTop: 10 }}>
                              {w.meaning ? <div style={{ color: 'rgba(255,255,255,0.9)' }}>{w.meaning}</div> : null}
                              {w.example ? <div style={{ marginTop: 8, opacity: 0.82 }}>“{w.example}”</div> : null}
                            </div>
                          ) : (
                            <div style={{ marginTop: 8, opacity: 0.7 }}>Tap to reveal meaning</div>
                          )}
                        </div>
                      </button>
                    )
                  })}
                </div>
              </>
            )}
          </div>
        </section>
      </div>
    </main>
  )
}

function FlashcardsPage({
  currentUserId,
  onBack,
}: {
  currentUserId: string | null
  onBack: () => void
}) {
  const apiBaseUrl = useMemo(
    () => String(import.meta.env.VITE_API_BASE_URL || 'http://localhost:8787').trim().replace(/\/+$/, ''),
    [],
  )
  const [topic, setTopic] = useState('Daily Topic')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [cards, setCards] = useState<Array<{ word: string; pos?: string; meaning?: string; example?: string }>>([])
  const [index, setIndex] = useState(0)
  const [flipped, setFlipped] = useState(false)
  const [known, setKnown] = useState(0)
  const [again, setAgain] = useState(0)
  const [saving, setSaving] = useState(false)

  const current = cards[index] || null

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    setCards([])
    setIndex(0)
    setFlipped(false)
    setKnown(0)
    setAgain(0)
    try {
      const res = await fetch(`${apiBaseUrl}/api/quests/vocab`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic: 'daily', count: 12 }),
      })
      if (!res.ok) throw new Error(`Backend error ${res.status}`)
      const payload = (await res.json()) as { topic?: string; words?: Array<Record<string, unknown>> }
      setTopic(String(payload.topic || 'Daily Topic').trim() || 'Daily Topic')
      const list = Array.isArray(payload.words) ? payload.words : []
      const mapped = list
        .map((x) => ({
          word: String(x.word || '').trim(),
          pos: String(x.pos || '').trim() || undefined,
          meaning: String(x.meaning || '').trim() || undefined,
          example: String(x.example || '').trim() || undefined,
        }))
        .filter((x) => x.word)
        .slice(0, 12)
      setCards(mapped)
      if (!mapped.length) setError('No flashcards generated.')
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to load flashcards.'
      setError(msg)
    } finally {
      setLoading(false)
    }
  }, [apiBaseUrl])

  useEffect(() => {
    void load()
  }, [load])

  const total = cards.length || 0
  const finished = total > 0 && index >= total
  const percent = total > 0 ? Math.round((known / total) * 100) : 0

  const markKnown = useCallback(() => {
    if (!current) return
    setKnown((v) => v + 1)
    setIndex((i) => i + 1)
    setFlipped(false)
  }, [current])

  const markAgain = useCallback(() => {
    if (!current) return
    setAgain((v) => v + 1)
    setCards((list) => {
      const next = [...list]
      const card = next[index]
      if (card) next.push(card)
      return next
    })
    setIndex((i) => i + 1)
    setFlipped(false)
  }, [current, index])

  const saveSession = useCallback(async () => {
    if (saving) return
    if (!supabaseConfigured) return
    if (!currentUserId || !looksLikeUuid(currentUserId)) return
    if (!total) return
    setSaving(true)
    setError(null)
    try {
      const band = Math.max(4, Math.min(9, 4 + (percent / 100) * 5))
      const roundedBand = Math.round(band * 2) / 2
      await supabase.from('practice_attempts').insert({
        user_id: currentUserId,
        skill: 'reading',
        level: null,
        source_mode: 'flashcards',
        duration_seconds: null,
        prompt: { topic, count: 12 },
        answers: { known, again },
        result: { percent, total, known, again },
        score_band: roundedBand,
        score_percent: percent,
      })
      await upsertLeaderboardFromAttempts(currentUserId)
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to save session.'
      setError(msg)
    } finally {
      setSaving(false)
    }
  }, [again, currentUserId, known, percent, saving, topic, total])

  return (
    <main className="sdShell">
      <div className="gaBg" aria-hidden="true">
        <div className="gaGrid" />
        <div className="gaOrbs">
          <span className="gaOrb orb1" />
          <span className="gaOrb orb2" />
          <span className="gaOrb orb3" />
        </div>
        <div className="gaParticles">
          {Array.from({ length: 16 }).map((_, i) => (
            <span key={i} className="gaParticle" style={{ ['--i' as never]: i }} />
          ))}
        </div>
        <div className="gaScanlines" />
      </div>
      <div className="sdContent">
        <section className="sdSection" aria-label="Flashcards">
          <div className="sdSectionTop">
            <div className="sdSectionTitle">Word Cards</div>
            <div className="sdSectionMeta">Quick flashcards game</div>
          </div>

          <div className="fcToolbar">
            <button className="sdNavBtn" type="button" onClick={onBack}>
              Back
            </button>
            <div className="fcMeta">
              <div className="fcMetaTop">Today’s Topic</div>
              <div className="fcTopic">{topic}</div>
            </div>
            <div className="fcRight">
              <button className="sdNavBtn" type="button" onClick={() => void load()} disabled={loading}>
                {loading ? 'Loading…' : 'New Topic'}
              </button>
              <div className="fcPills">
                <span className="fcPill">{total ? `${Math.min(index + 1, total)}/${total}` : '—'}</span>
                <span className="fcPill">Known {known}</span>
                <span className="fcPill">Again {again}</span>
              </div>
            </div>
          </div>

          {error ? <div className="thNote" style={{ marginTop: 12 }}>{error}</div> : null}

          <div className="thPanel fcPanel" style={{ width: '100%', marginTop: 14 }}>
            {finished ? (
              <>
                <div className="thPanelTitle">Finished</div>
                <div className="fcScoreRow">
                  <div className="fcScoreNum">{percent}%</div>
                  <div className="fcScoreMeta">
                    <div className="fcScoreLine">
                      Known <span className="thMono">{known}</span> • Again <span className="thMono">{again}</span>
                    </div>
                    <div className="fcScoreSub">Saved as a practice attempt when you press Save Result</div>
                  </div>
                </div>
                <div style={{ marginTop: 12, display: 'flex', gap: 10 }}>
                  <button className="sdNavBtn primary" type="button" onClick={() => void saveSession()} disabled={saving || !supabaseConfigured}>
                    {saving ? 'Saving…' : 'Save Result'}
                  </button>
                  <button className="sdNavBtn" type="button" onClick={() => void load()} disabled={loading}>
                    New Topic
                  </button>
                </div>
              </>
            ) : current ? (
              <>
                <div className="thPanelTitle">Card</div>
                <div className="fcProgress">
                  <div className="fcProgressFill" style={{ width: `${total ? Math.min(100, Math.round((index / total) * 100)) : 0}%` }} />
                </div>
                <button type="button" className={`fcCardBtn ${flipped ? 'flipped' : ''}`} onClick={() => setFlipped((v) => !v)}>
                  <div className="fcCardFace front">
                    <div className="fcWord">{current.word}</div>
                    {current.pos ? <div className="fcPos">{current.pos}</div> : <div className="fcPos">Word</div>}
                    <div className="fcHint">Tap to reveal meaning</div>
                  </div>
                  <div className="fcCardFace back">
                    <div className="fcMeaning">{current.meaning || '—'}</div>
                    {current.example ? <div className="fcExample">“{current.example}”</div> : null}
                    <div className="fcHint">Tap to flip back</div>
                  </div>
                </button>

                <div className="fcActions">
                  <button className="sdNavBtn" type="button" onClick={markAgain}>
                    Again
                  </button>
                  <button className="sdNavBtn primary" type="button" onClick={markKnown}>
                    Known
                  </button>
                </div>
              </>
            ) : (
              <div className="thNote" style={{ marginTop: 0 }}>{loading ? 'Loading…' : 'No cards.'}</div>
            )}
          </div>
        </section>
      </div>
    </main>
  )
}

function LeaderboardPage({
  currentUserId,
  onBack,
  onGoLive,
}: {
  currentUserId: string | null
  onBack: () => void
  onGoLive: (sourceRect: DOMRect) => void
}) {
  const [segment, setSegment] = useState<LeaderboardSegment>('global')
  const [entered, setEntered] = useState(false)
  const [rows, setRows] = useState<LeaderboardUser[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  const avatarVarsFor = useCallback((username: string) => {
    let hash = 0
    for (let i = 0; i < username.length; i += 1) {
      hash = (hash * 31 + username.charCodeAt(i)) >>> 0
    }
    const h1 = hash % 360
    const h2 = (h1 + 90 + (hash % 40)) % 360
    const h3 = (h1 + 210 + (hash % 60)) % 360
    return { ['--h1' as never]: h1, ['--h2' as never]: h2, ['--h3' as never]: h3 }
  }, [])

  const avatarInitialsFor = useCallback((username: string) => {
    const base = username.split('#')[0]?.trim() || username.trim()
    const letters = base.replace(/[^a-z0-9]/gi, '')
    const first = letters.slice(0, 1).toUpperCase()
    const second = letters.slice(1, 2).toUpperCase()
    return `${first}${second}`.trim() || 'A'
  }, [])

  useEffect(() => {
    const id = window.requestAnimationFrame(() => setEntered(true))
    return () => window.cancelAnimationFrame(id)
  }, [])

  const loadLeaderboard = useCallback(async () => {
    if (!supabaseConfigured) return
    setLoading(true)
    setLoadError(null)
    try {
      const { data, error } = await supabase
        .from('leaderboard_entries')
        .select('user_id, display_name, country, power_score, weekly_score, band_prediction')
        .order('power_score', { ascending: false })
        .limit(200)
      if (error) throw error
      const mapped: LeaderboardUser[] = (data || []).map((r) => {
        const name = String(r.display_name || 'User').trim() || 'User'
        const country = String(r.country || 'Global').trim() === 'VN' ? 'VN' : 'Global'
        const band = isFiniteNumber(r.band_prediction) ? Number(r.band_prediction.toFixed(1)) : 0
        return {
          id: String(r.user_id),
          username: name,
          powerScore: Number(r.power_score) || 0,
          bandPrediction: band,
          country,
          weeklyBoost: Number(r.weekly_score) || 0,
        }
      })
      setRows(mapped)
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to load leaderboard.'
      setLoadError(msg)
      setRows([])
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadLeaderboard()
  }, [loadLeaderboard])

  const users = useMemo(() => {
    const filtered =
      segment === 'local' ? rows.filter((u) => u.country === 'VN') : rows
    const sorted =
      segment === 'weekly'
        ? [...filtered].sort((a, b) => b.weeklyBoost - a.weeklyBoost)
        : [...filtered].sort((a, b) => b.powerScore - a.powerScore)
    return sorted.map((u, idx) => ({ ...u, rank: idx + 1 }))
  }, [rows, segment])

  const pointsLabel = segment === 'weekly' ? 'Weekly Points' : 'Points'
  const pointsFor = useCallback(
    (u: LeaderboardUser) => (segment === 'weekly' ? u.weeklyBoost : u.powerScore),
    [segment],
  )

  const top3 = users.slice(0, 3)
  const rest = users.slice(3, 100)

  const currentRow = currentUserId
    ? users.find((u) => u.id === currentUserId)
    : null

  const rank10 = users.find((u) => u.rank === 10) || null
  const ctaPoints = currentRow && rank10 ? Math.max(0, pointsFor(rank10) - pointsFor(currentRow)) : 50

  return (
    <main className={`lbShell ${entered ? 'entered' : ''}`}>
      <div className="lbBg" aria-hidden="true" />
      <header className="lbTop">
        <div className="lbBar">
          <button className="lbBack" type="button" onClick={onBack}>
            Back
          </button>
          <div className="lbTitle">
            <Icon name="trophy" className="lbTrophy" /> Hall of Fame
          </div>
          <div className="lbSeg" role="tablist" aria-label="Leaderboard segment">
            {([
              { id: 'global', label: 'Global' },
              { id: 'local', label: 'Local' },
              { id: 'weekly', label: 'Weekly' },
            ] as const).map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={segment === t.id}
                className={`lbSegBtn ${segment === t.id ? 'active' : ''}`}
                onClick={() => setSegment(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>
      </header>

      <section className="lbBody" aria-label="Leaderboard">
        {loading ? <div className="lbRow" style={{ justifyContent: 'center' }}>Loading…</div> : null}
        {loadError ? <div className="lbRow" style={{ justifyContent: 'center' }}>{loadError}</div> : null}
        <section className="lbPodium" aria-label="Top 3 podium">
          <div className="lbPodiumGrid">
            <div className="lbPodiumSlot silver">
              <div className="lbAvatar">
                <div
                  className="lbAvatarPic"
                  style={avatarVarsFor(top3[1]?.username ?? 'RunnerUp')}
                  aria-hidden="true"
                >
                  <span className="lbAvatarInitials">{avatarInitialsFor(top3[1]?.username ?? 'RunnerUp')}</span>
                </div>
                <span className="lbBandBadge">{top3[1]?.bandPrediction ? top3[1].bandPrediction : '—'}</span>
              </div>
              <div className="lbPName">{top3[1]?.username ?? 'RunnerUp'}</div>
              <div className="lbUserSub">
                {pointsLabel} <span className="lbMono">{top3[1] ? pointsFor(top3[1]) : 0}</span> pts
              </div>
              <div className="lbPedestal">#2</div>
            </div>

            <div className="lbPodiumSlot gold">
              <div className="lbAvatar crown">
                <div
                  className="lbAvatarPic"
                  style={avatarVarsFor(top3[0]?.username ?? 'Champion')}
                  aria-hidden="true"
                >
                  <span className="lbAvatarInitials">{avatarInitialsFor(top3[0]?.username ?? 'Champion')}</span>
                </div>
                <Icon name="crown" className="lbCrown" />
                <span className="lbBandBadge">{top3[0]?.bandPrediction ? top3[0].bandPrediction : '—'}</span>
              </div>
              <div className="lbPName">{top3[0]?.username ?? 'Champion'}</div>
              <div className="lbUserSub">
                {pointsLabel} <span className="lbMono">{top3[0] ? pointsFor(top3[0]) : 0}</span> pts
              </div>
              <div className="lbPedestal tall">#1</div>
            </div>

            <div className="lbPodiumSlot bronze">
              <div className="lbAvatar">
                <div
                  className="lbAvatarPic"
                  style={avatarVarsFor(top3[2]?.username ?? 'Third')}
                  aria-hidden="true"
                >
                  <span className="lbAvatarInitials">{avatarInitialsFor(top3[2]?.username ?? 'Third')}</span>
                </div>
                <span className="lbBandBadge">{top3[2]?.bandPrediction ? top3[2].bandPrediction : '—'}</span>
              </div>
              <div className="lbPName">{top3[2]?.username ?? 'Third'}</div>
              <div className="lbUserSub">
                {pointsLabel} <span className="lbMono">{top3[2] ? pointsFor(top3[2]) : 0}</span> pts
              </div>
              <div className="lbPedestal">#3</div>
            </div>
          </div>
        </section>

        <section className="lbList" aria-label="Rankings list">
          {rest.map((u) => {
            const isYou = currentUserId && u.id === currentUserId
            return (
              <div key={u.id} className={`lbRow ${isYou ? 'you' : ''}`}>
                <div className="lbRank">#{u.rank}</div>
                <div className="lbRowAvatar" aria-hidden="true">
                  <div className="lbAvatarPic" style={avatarVarsFor(u.username)}>
                    <span className="lbAvatarInitials">{avatarInitialsFor(u.username)}</span>
                  </div>
                </div>
                <div className="lbUser">
                  <div className="lbUserTop">
                    <div className="lbUserName">{u.username}</div>
                    {isYou ? <span className="lbYouTag">You</span> : null}
                  </div>
                  <div className="lbUserSub">
                    {pointsLabel} <span className="lbMono">{pointsFor(u)}</span> pts
                  </div>
                </div>
                <div className="lbPower">
                  <span className="lbMono">{pointsFor(u)}</span>
                  <span className="lbMono" style={{ opacity: 0.7, marginLeft: 6 }}>
                    pts
                  </span>
                </div>
              </div>
            )
          })}
        </section>
      </section>

      <footer className="lbCta">
        <div className="lbCtaText">
          You are only <span className="lbMono">{ctaPoints}</span> points away from Rank 10! Complete quests or practice to climb.
        </div>
        <button
          className="lbGoLive"
          type="button"
          onClick={(e) => onGoLive((e.currentTarget as HTMLButtonElement).getBoundingClientRect())}
        >
          Go Live
        </button>
      </footer>
    </main>
  )
}

function ExamMatchmakingOverlay({
  fromRect,
  onCancel,
  onEnterRoom,
}: {
  fromRect: { left: number; top: number; width: number; height: number }
  onCancel: () => void
  onEnterRoom: () => void
}) {
  const [entered, setEntered] = useState(false)
  const [matched, setMatched] = useState(false)
  const [previewPlaying, setPreviewPlaying] = useState(false)

  const tx = fromRect.left
  const ty = fromRect.top
  const sx = clamp(fromRect.width / window.innerWidth, 0.02, 1)
  const sy = clamp(fromRect.height / window.innerHeight, 0.02, 1)

  useEffect(() => {
    const id = window.setTimeout(() => setMatched(true), 3000)
    return () => window.clearTimeout(id)
  }, [])

  useEffect(() => {
    const id = window.requestAnimationFrame(() => setEntered(true))
    return () => window.cancelAnimationFrame(id)
  }, [])

  return (
    <div className="mmOverlay" role="dialog" aria-label="Exam matchmaking">
      <div
        className={`mmHero ${entered ? 'entered' : ''}`}
        style={
          {
            ['--tx' as never]: tx,
            ['--ty' as never]: ty,
            ['--sx' as never]: sx,
            ['--sy' as never]: sy,
          } as React.CSSProperties
        }
      >
        <div className={`mmContent ${entered ? 'entered' : ''}`}>
          <header className="mmTop">
            <div className="mmTitle">ExamMatchmaking</div>
            <button className="mmClose" type="button" onClick={onCancel}>
              Close
            </button>
          </header>

          <div className="mmRadarWrap">
            <div className="mmRadar" aria-hidden="true">
              <div className="mmRadarSweep" />
              <div className="mmRadarPulse p1" />
              <div className="mmRadarPulse p2" />
              <div className="mmRadarPulse p3" />
              <div className="mmRadarGrid" />
            </div>
            <div className="mmRadarText">
              <div className="mmRadarTop">Searching for AI Examiner…</div>
              <div className="mmRadarSub">
                {matched ? 'Match found. Preparing voice channel.' : 'Zero-latency loop initializing.'}
              </div>
            </div>
          </div>

          <section className={`mmCard ${matched ? 'matched' : ''}`} aria-label="Examiner match card">
            <div className="mmCardLeft">
              <div className="mmAvatar" aria-hidden="true" />
            </div>
            <div className="mmCardMid">
              <div className="mmName">James (UK Accent)</div>
              <div className="mmSpec">Specialty: Academic Speaking</div>
              <div className="mmReady">
                <span className="mmReadyDot" aria-hidden="true" />
                Agora Voice Channel Ready
              </div>
              <div className="mmPreview">
                <button
                  className={`mmPlay ${previewPlaying ? 'playing' : ''}`}
                  type="button"
                  onClick={() => setPreviewPlaying((v) => !v)}
                >
                  Play Intro
                </button>
                <div className={`mmWave ${previewPlaying ? 'playing' : ''}`} aria-hidden="true">
                  {Array.from({ length: 18 }).map((_, i) => (
                    <span key={i} className="mmBar" style={{ ['--i' as never]: i }} />
                  ))}
                </div>
              </div>
            </div>
            <div className="mmCardRight">
              <button className="mmEnter" type="button" disabled={!matched} onClick={onEnterRoom}>
                Enter Room
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}

function AIVoiceLabPage({
  onBack,
  onLogout,
  onSaveToCalendar,
  displayName,
  currentUserId,
}: {
  onBack: () => void
  onLogout: () => void
  onSaveToCalendar: () => void
  displayName?: string
  currentUserId: string | null
}) {
  const [muted, setMuted] = useState(false)
  const [ttsEnabled, setTtsEnabled] = useState(true)
  const [ttsLoading, setTtsLoading] = useState(false)
  const [ttsError, setTtsError] = useState<string | null>(null)
  const [recording, setRecording] = useState(false)
  const [sttLoading, setSttLoading] = useState(false)
  const [sttError, setSttError] = useState<string | null>(null)
  const [backendStatus, setBackendStatus] = useState<{ ok: boolean; message: string } | null>(null)
  const [hintOpen, setHintOpen] = useState(false)
  const [finished, setFinished] = useState(false)
  const [mode, setMode] = useState<'ai' | 'student'>('ai')
  const [countdown, setCountdown] = useState(13 * 60)
  const [fluency, setFluency] = useState(72)
  const [grammarBand, setGrammarBand] = useState(7.0)
  const [rareWords, setRareWords] = useState(3)
  const [confidence, setConfidence] = useState(0.62)
  const [typed, setTyped] = useState('')
  const [started, setStarted] = useState(false)
  const [promptIndex, setPromptIndex] = useState(0)
  const [studentDraft, setStudentDraft] = useState('')
  const [evaluation, setEvaluation] = useState<{ shadowBand: number; actionableFixes: string[]; model?: string } | null>(null)
  const [evaluating, setEvaluating] = useState(false)
  const [evalError, setEvalError] = useState<string | null>(null)
  const [part2PrepRemaining, setPart2PrepRemaining] = useState<number | null>(null)
  const [part2Topic, setPart2Topic] = useState(() => {
    const stored = localStorage.getItem(PART2_TOPIC_OVERRIDE_STORAGE_KEY)
    if (stored && stored.trim()) {
      localStorage.removeItem(PART2_TOPIC_OVERRIDE_STORAGE_KEY)
      return stored.trim()
    }
    return 'Describe a skill you learned that improved your daily life.'
  })
  const [part2TopicSource, setPart2TopicSource] = useState('')
  const [topicLoading, setTopicLoading] = useState(false)
  const [topicError, setTopicError] = useState<string | null>(null)
  const [band9Example, setBand9Example] = useState('')
  const [band9Source, setBand9Source] = useState('')
  const [band9Generated, setBand9Generated] = useState(false)
  const [exampleTargetBand, setExampleTargetBand] = useState<'any' | '7' | '8' | '9'>('9')
  const [exampleLoading, setExampleLoading] = useState(false)
  const [exampleError, setExampleError] = useState<string | null>(null)
  const [materialsQuery, setMaterialsQuery] = useState('IELTS Speaking Part 2 cue cards 2024 2025 2026')
  const [materials, setMaterials] = useState<Array<{ title: string; url: string }>>([])
  const [materialsLoading, setMaterialsLoading] = useState(false)
  const [materialsError, setMaterialsError] = useState<string | null>(null)
  const [resourcesOpen, setResourcesOpen] = useState(false)
  const [transcript, setTranscript] = useState<TranscriptItem[]>(() => [
    { id: 'intro', speaker: 'Examiner', text: "Hello. Let’s begin your IELTS Speaking test." },
  ])

  const transcriptBodyRef = useRef<HTMLDivElement | null>(null)
  const visualizerRef = useRef<HTMLDivElement | null>(null)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const mediaChunksRef = useRef<BlobPart[]>([])
  const apiBaseUrl = useMemo(
    () =>
      ((import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim() || 'http://localhost:8787').replace(
        /\/+$/g,
        '',
      ),
    [],
  )

  const currentPartLabel = useMemo(() => {
    if (promptIndex <= 1) return 'IELTS Speaking Part 1'
    if (promptIndex === 2) return 'IELTS Speaking Part 2'
    return 'IELTS Speaking Part 3'
  }, [promptIndex])

  const part2Ready = useMemo(() => promptIndex !== 2 || part2PrepRemaining === 0, [part2PrepRemaining, promptIndex])

  useEffect(() => {
    if (promptIndex !== 2) {
      setPart2PrepRemaining(null)
      return
    }
    if (part2PrepRemaining === null) return
    if (part2PrepRemaining <= 0) return
    const id = window.setInterval(() => {
      setPart2PrepRemaining((s) => (s === null ? null : Math.max(0, s - 1)))
    }, 1000)
    return () => window.clearInterval(id)
  }, [part2PrepRemaining, promptIndex])

  useEffect(() => {
    let active = true
    const run = async () => {
      try {
        const res = await fetch(`${apiBaseUrl}/health`)
        if (!res.ok) throw new Error(String(res.status))
        const data = (await res.json()) as { ok?: boolean }
        if (!active) return
        const ok = !!data?.ok
        setBackendStatus({
          ok,
          message: ok ? 'Backend connected' : 'Backend returned an error',
        })
      } catch {
        if (!active) return
        setBackendStatus({
          ok: false,
          message: `Cannot reach backend at ${apiBaseUrl}`,
        })
      }
    }
    run()
    return () => {
      active = false
    }
  }, [apiBaseUrl])

  const playTts = useCallback(
    async (text: string) => {
      const clean = text.trim()
      if (!clean || !ttsEnabled || muted) return
      setTtsError(null)
      if (ttsLoading) return
      setTtsLoading(true)
      try {
        const res = await fetch(`${apiBaseUrl}/api/speaking/tts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: clean,
            modelId: 'eleven_multilingual_v2',
          }),
        })
        if (!res.ok) {
          const maybeJson = await res.text()
          try {
            const parsed = JSON.parse(maybeJson) as { error?: string; detail?: string }
            throw new Error(parsed.detail || parsed.error || `Backend error ${res.status}`)
          } catch {
            throw new Error(maybeJson || `Backend error ${res.status}`)
          }
        }
        const payload = (await res.json()) as { audioBase64?: string; mimeType?: string }
        const audioBase64 = payload.audioBase64 || ''
        if (!audioBase64) throw new Error('No audio returned')
        const binary = window.atob(audioBase64)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
        const blob = new Blob([bytes], { type: payload.mimeType || 'audio/mpeg' })
        const url = URL.createObjectURL(blob)
        const audio = new Audio(url)
        audio.onended = () => URL.revokeObjectURL(url)
        await audio.play()
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Unable to play AI audio right now.'
        setTtsError(msg)
      } finally {
        setTtsLoading(false)
      }
    },
    [apiBaseUrl, muted, ttsEnabled, ttsLoading],
  )

  const onFindRecentPart2Topic = useCallback(async () => {
    if (topicLoading) return
    setTopicLoading(true)
    setTopicError(null)
    try {
      const res = await fetch(`${apiBaseUrl}/api/exa/recent-topic`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query: RECENT_PART2_QUERY,
        }),
      })
      if (!res.ok) {
        const maybeJson = await res.text()
        try {
          const parsed = JSON.parse(maybeJson) as { error?: string; detail?: string }
          throw new Error(parsed.detail || parsed.error || `Backend error ${res.status}`)
        } catch {
          throw new Error(maybeJson || `Backend error ${res.status}`)
        }
      }
      const payload = (await res.json()) as { topic?: string | null; source?: string | null }
      const candidate = payload.topic || ''
      if (!candidate) throw new Error('No recent topic found')
      const cleaned = candidate.replace(/\s+/g, ' ').trim()
      if (!/^(describe|talk about)\b/i.test(cleaned)) {
        throw new Error('Result was not a Part 2 cue card. Try again.')
      }
      setPart2Topic(cleaned)
      setPart2TopicSource(payload.source || '')
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to fetch topic from backend right now.'
      setTopicError(msg)
    } finally {
      setTopicLoading(false)
    }
  }, [apiBaseUrl, topicLoading])

  const onFindBand9Example = useCallback(async () => {
    if (exampleLoading || !part2Topic) return
    setExampleLoading(true)
    setExampleError(null)
    try {
      const res = await fetch(`${apiBaseUrl}/api/exa/band9-example`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          topic: part2Topic,
          targetBand: exampleTargetBand === 'any' ? null : exampleTargetBand,
        }),
      })
      if (!res.ok) {
        const maybeJson = await res.text()
        try {
          const parsed = JSON.parse(maybeJson) as { error?: string; detail?: string }
          throw new Error(parsed.detail || parsed.error || `Backend error ${res.status}`)
        } catch {
          throw new Error(maybeJson || `Backend error ${res.status}`)
        }
      }
      const payload = (await res.json()) as {
        example?: string | null
        source?: string | null
        generated?: boolean
      }
      const sample = payload.example || ''
      if (!sample) throw new Error('No transcript example found')
      setBand9Example(sample.trim())
      setBand9Source(payload.source || '')
      setBand9Generated(Boolean(payload.generated))
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to fetch Band 9 transcript from backend right now.'
      setExampleError(msg)
    } finally {
      setExampleLoading(false)
    }
  }, [apiBaseUrl, exampleLoading, exampleTargetBand, part2Topic])

  const onFindMaterials = useCallback(async () => {
    if (materialsLoading) return
    const query = materialsQuery.trim()
    if (!query) return
    setMaterialsLoading(true)
    setMaterialsError(null)
    try {
      const res = await fetch(`${apiBaseUrl}/api/exa/materials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query,
          type: 'auto',
          numResults: 10,
          mode: 'highlights',
          maxCharacters: 4000,
          livecrawl: 'always',
        }),
      })
      if (!res.ok) {
        const maybeJson = await res.text()
        try {
          const parsed = JSON.parse(maybeJson) as { error?: string; detail?: string }
          throw new Error(parsed.detail || parsed.error || `Backend error ${res.status}`)
        } catch {
          throw new Error(maybeJson || `Backend error ${res.status}`)
        }
      }
      const payload = (await res.json()) as {
        results?: Array<{ title?: string | null; url?: string | null }>
      }
      const list =
        payload.results
          ?.filter((r) => r?.title && r?.url)
          .slice(0, 6)
          .map((r) => ({ title: String(r.title), url: String(r.url) })) || []
      setMaterials(list)
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to fetch materials right now.'
      setMaterialsError(msg)
      setMaterials([])
    } finally {
      setMaterialsLoading(false)
    }
  }, [apiBaseUrl, materialsLoading, materialsQuery])

  const askExaminer = useCallback((text: string) => {
    const clean = text.trim()
    if (!clean) return
    setTranscript((t) => [
      ...t,
      { id: `${Date.now()}-ai`, speaker: 'Examiner', text: clean },
    ])
    setTyped(clean)
    setMode('student')
    void playTts(clean)
  }, [playTts])

  const requestNextExaminer = useCallback(
    async (part: 1 | 2 | 3, transcriptSnapshot: Array<{ speaker: 'Examiner' | 'You'; text: string }>) => {
      const res = await fetch(`${apiBaseUrl}/api/speaking/next-question`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          part,
          part2Topic: part2Topic.trim(),
          transcript: transcriptSnapshot,
        }),
      })
      if (!res.ok) {
        const maybeJson = await res.text()
        try {
          const parsed = JSON.parse(maybeJson) as { error?: string; detail?: string }
          throw new Error(parsed.detail || parsed.error || `Backend error ${res.status}`)
        } catch {
          throw new Error(maybeJson || `Backend error ${res.status}`)
        }
      }
      const payload = (await res.json()) as { text?: string; part2Topic?: string | null }
      const nextText = String(payload.text || '').trim()
      const nextPart2 = String(payload.part2Topic || '').trim()
      if (part === 2 && nextPart2) setPart2Topic(nextPart2)
      return nextText
    },
    [apiBaseUrl, part2Topic],
  )

  const startSession = useCallback(() => {
    setStarted(true)
    setFinished(false)
    setEvaluation(null)
    setEvaluating(false)
    setEvalError(null)
    setPromptIndex(0)
    setStudentDraft('')
    setPart2PrepRemaining(null)
    setMode('student')
    setTyped('')
    const initialTranscript: TranscriptItem[] = []
    setTranscript(initialTranscript)
    void (async () => {
      try {
        const next = await requestNextExaminer(1, [])
        askExaminer(next)
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Unable to start examiner right now.'
        setEvalError(msg)
      }
    })()
  }, [askExaminer, requestNextExaminer])

  const startRecording = useCallback(async () => {
    if (recording || sttLoading || finished) return
    setSttError(null)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const recorder = new MediaRecorder(stream)
      mediaRecorderRef.current = recorder
      mediaChunksRef.current = []

      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size) mediaChunksRef.current.push(e.data)
      }

      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop())
        const blob = new Blob(mediaChunksRef.current, { type: recorder.mimeType || 'audio/webm' })
        mediaChunksRef.current = []
        try {
          setSttLoading(true)
          const base64 = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => {
              const result = String(reader.result || '')
              const idx = result.indexOf('base64,')
              if (idx === -1) return reject(new Error('Invalid data url'))
              resolve(result.slice(idx + 'base64,'.length))
            }
            reader.onerror = () => reject(new Error('Failed to read audio'))
            reader.readAsDataURL(blob)
          })
          const res = await fetch(`${apiBaseUrl}/api/speaking/stt`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              audioBase64: base64,
              mimeType: blob.type || 'audio/webm',
              filename: 'speech.webm',
            }),
          })
          if (!res.ok) {
            const maybeJson = await res.text()
            try {
              const parsed = JSON.parse(maybeJson) as { error?: string; detail?: string }
              throw new Error(parsed.detail || parsed.error || `Backend error ${res.status}`)
            } catch {
              throw new Error(maybeJson || `Backend error ${res.status}`)
            }
          }
          const payload = (await res.json()) as { text?: string }
          const text = (payload.text || '').trim()
          if (!text) throw new Error('Empty transcript')
          setStudentDraft((prev) => (prev ? `${prev} ${text}` : text))
        } catch (e) {
          const msg = e instanceof Error ? e.message : 'Unable to transcribe audio right now.'
          setSttError(msg)
        } finally {
          setSttLoading(false)
        }
      }

      recorder.start()
      setRecording(true)
    } catch {
      setSttError('Microphone permission denied or unavailable.')
    }
  }, [apiBaseUrl, finished, recording, sttLoading])

  const stopRecording = useCallback(() => {
    const rec = mediaRecorderRef.current
    if (!rec) return
    if (rec.state === 'inactive') return
    rec.stop()
    setRecording(false)
  }, [])

  const studentSpeech = useMemo(
    () =>
      transcript
        .filter((m) => m.speaker === 'You')
        .map((m) => m.text)
        .join(' '),
    [transcript],
  )

  const shadowBand = useMemo(() => {
    const lexical = clamp(5.8 + rareWords * 0.07, 5.8, 8.8)
    const flow = clamp(5.5 + fluency / 35, 5.5, 8.8)
    const pronunciation = clamp(5.7 + confidence * 2.1, 5.7, 8.8)
    const avg = (grammarBand + lexical + flow + pronunciation) / 4
    return Math.round(avg * 2) / 2
  }, [confidence, fluency, grammarBand, rareWords])

  const actionableFixes = useMemo(() => {
    const fixes: string[] = []
    const band5Words = extractBand5Words(studentSpeech)
    if (band5Words.length) {
      const mapped = band5Words
        .slice(0, 3)
        .map((w) => `${w} → ${BAND8_WORD_ALTERNATIVES[w]}`)
        .join(', ')
      fixes.push(`Replace lower-band words with stronger alternatives: ${mapped}.`)
    }
    fixes.push('Extend Part 2 answers with a clear timeline: opening, turning point, and reflection.')
    fixes.push('Use one complex sentence per answer with contrast markers like "whereas" or "however".')
    fixes.push('Improve pronunciation by stressing content words and pausing after idea groups.')
    return fixes.slice(0, 3)
  }, [studentSpeech])

  const displayedBand = useMemo(() => evaluation?.shadowBand ?? shadowBand, [evaluation, shadowBand])

  const displayedFixes = useMemo(
    () => (evaluation?.actionableFixes?.length ? evaluation.actionableFixes : actionableFixes),
    [actionableFixes, evaluation],
  )

  const onSubmitStudent = useCallback(async () => {
    const clean = studentDraft.trim()
    if (!started || finished || evaluating || !clean) return

    const nextTranscript = [
      ...transcript,
      { id: `${Date.now()}-you`, speaker: 'You' as const, text: clean },
    ]
    setTranscript(nextTranscript)
    setStudentDraft('')
    setMode('ai')

    if (promptIndex === 2 && !part2Ready) {
      setEvalError('Start the 1-minute preparation first, then submit your long turn.')
      setMode('student')
      return
    }

    const nextIndex = Math.min(promptIndex + 1, 3)
    if (nextIndex === promptIndex) {
      setMode('student')
      return
    }
    setPromptIndex(nextIndex)

    const part: 1 | 2 | 3 = nextIndex <= 1 ? 1 : nextIndex === 2 ? 2 : 3
    window.setTimeout(() => {
      void (async () => {
        try {
          const snapshot = nextTranscript.map((m) => ({ speaker: m.speaker, text: m.text }))
          const next = await requestNextExaminer(part, snapshot)
          askExaminer(next)
        } catch (e) {
          const msg = e instanceof Error ? e.message : 'Unable to continue examiner right now.'
          setEvalError(msg)
          setMode('student')
        }
      })()
    }, 420)
  }, [askExaminer, evaluating, finished, part2Ready, promptIndex, requestNextExaminer, started, studentDraft, transcript])

  const finishAndScore = useCallback(async () => {
    if (!started || finished || evaluating) return
    const transcriptText = transcript
      .filter((m) => m.speaker === 'You')
      .map((m) => m.text)
      .join(' ')
      .trim()
    if (!transcriptText) {
      setEvalError('Please answer at least one question before finishing.')
      return
    }

    setEvaluating(true)
    setEvalError(null)
    try {
      const res = await fetch(`${apiBaseUrl}/api/speaking/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transcriptText, part2Topic }),
      })
      if (!res.ok) throw new Error(`Backend error ${res.status}`)
      const payload = (await res.json()) as {
        shadowBand?: number
        actionableFixes?: string[]
        model?: string
      }
      const fixes = Array.isArray(payload.actionableFixes) ? payload.actionableFixes : []
      const band = typeof payload.shadowBand === 'number' ? payload.shadowBand : shadowBand
      setEvaluation({ shadowBand: band, actionableFixes: fixes.slice(0, 3), model: payload.model })
      if (supabaseConfigured && currentUserId && looksLikeUuid(currentUserId)) {
        const durationSeconds = clamp(13 * 60 - countdown, 0, 13 * 60)
        await supabase.from('practice_attempts').insert({
          user_id: currentUserId,
          skill: 'speaking',
          level: null,
          source_mode: 'ai',
          duration_seconds: durationSeconds,
          prompt: { part2Topic },
          answers: { transcript },
          result: { band, fixes: fixes.slice(0, 3), model: payload.model },
          score_band: band,
          score_percent: null,
        })
        await upsertLeaderboardFromAttempts(currentUserId)
      }
      setFinished(true)
    } catch {
      setEvalError('Unable to evaluate right now. Showing local feedback.')
      setFinished(true)
    } finally {
      setEvaluating(false)
    }
  }, [apiBaseUrl, countdown, currentUserId, evaluating, finished, part2Topic, shadowBand, started, transcript])

  useEffect(() => {
    if (finished) return
    const id = window.setInterval(() => setCountdown((s) => Math.max(0, s - 1)), 1000)
    return () => window.clearInterval(id)
  }, [finished])

  useEffect(() => {
    if (finished) return
    const id = window.setInterval(() => {
      setConfidence((c) => clamp(c + (Math.random() - 0.5) * 0.12, 0.08, 0.95))
      setFluency((v) => clamp(v + Math.round((Math.random() - 0.5) * 4), 40, 98))
      setGrammarBand((b) => clamp(b + (Math.random() - 0.5) * 0.2, 6.0, 8.5))
      setRareWords((n) => clamp(n + (Math.random() < 0.25 ? 1 : 0), 0, 99))
    }, 1400)
    return () => window.clearInterval(id)
  }, [finished])

  useEffect(() => {
    if (finished) return
    const el = visualizerRef.current
    if (!el) return
    const id = window.setInterval(() => {
      const a = mode === 'ai' ? 0.55 : 0.45
      const b = mode === 'ai' ? 1.0 : 0.9
      const amp = a + Math.random() * (b - a)
      el.style.setProperty('--amp', amp.toFixed(3))
    }, 120)
    return () => window.clearInterval(id)
  }, [finished, mode])

  useEffect(() => {
    const el = transcriptBodyRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [transcript.length, typed])

  return (
    <main className="lsShell">
      <div className="gaBg" aria-hidden="true">
        <div className="gaGrid" />
        <div className="gaOrbs">
          <span className="gaOrb orb1" />
          <span className="gaOrb orb2" />
          <span className="gaOrb orb3" />
        </div>
        <div className="gaScanlines" />
      </div>

      <header className="lsTop">
        <div className="lsTopBar">
          <div className="lsLeft">
            <button className="lsBack" type="button" onClick={onBack}>
              Back
            </button>
            <div className="lsStatus">
              <div className="lsAgora">
                <span className="lsAgoraMark" aria-hidden="true" />
                Agora
              </div>
              <div className="lsLivePill">
                <span className="lsLiveDot" aria-hidden="true" />
                Live Connection
              </div>
              <div className="lsLatency">Low Latency</div>
            </div>
          </div>

          <div className="lsCenter">
            <div className="lsTitle">{currentPartLabel}</div>
            <div className="lsTimer">
              <span className="lsMono">{formatTimer(countdown)}</span>
            </div>
          </div>

          <div className="lsRight">
            <div className="lsCandidate">
              Candidate <span className="lsMono">{displayName || 'Student'}</span>
            </div>
            <button className="lsLogout" type="button" onClick={onLogout}>
              Log out
            </button>
          </div>
        </div>
      </header>

      <section className="lsStage" aria-label="Live speaking interface">
        <div className="lsExaminer">
          <div className="lsAvatar" aria-label="AI examiner avatar">
            <div className="lsAvatarFace" aria-hidden="true" />
            <div className="lsAvatarLabel">AI Examiner</div>
          </div>

          <div className={`lsVisualizer ${mode} ${muted ? 'muted' : ''}`} ref={visualizerRef}>
            <div className="lsHumanAvatar" aria-hidden="true">
              <div className="lsHumanHalo" />
              <div className="lsHumanHead">
                <div className="lsHumanHair" />
                <div className="lsHumanFace">
                  <div className="lsHumanBrow left" />
                  <div className="lsHumanBrow right" />
                  <div className="lsHumanEye left" />
                  <div className="lsHumanEye right" />
                  <div className="lsHumanNose" />
                  <div className="lsHumanMouth" />
                </div>
              </div>
              <div className="lsHumanBody">
                <div className="lsHumanSuit" />
                <div className="lsHumanTie" />
              </div>
            </div>
            <div className="lsWaveRing r1" aria-hidden="true" />
            <div className="lsWaveRing r2" aria-hidden="true" />
            <div className="lsWaveRing r3" aria-hidden="true" />
          </div>

          <div className="lsCaption">
            <div className="lsCaptionTop">
              <span className="lsCaptionTag">Current Turn</span>
              <span className={`lsSpeaker ${mode}`}>{mode === 'ai' ? 'Examiner' : 'You'}</span>
            </div>
            <div className="lsCaptionText">
              {mode === 'ai' ? (
                <>
                  <span className="lsType">{typed}</span>
                </>
              ) : (
              <>Your turn. Speak or type your answer.</>
              )}
            </div>
          </div>
        </div>

        <aside className="lsOverlay" aria-label="Performance dashboard">
          <div className="lsCard">
            <div className="lsCardTitle">Fluency Meter</div>
            <div className="lsRing" style={{ ['--p' as never]: `${fluency}` }}>
              <div className="lsRingInner">
                <div className="lsRingValue">{fluency}%</div>
                <div className="lsRingSub">Flow</div>
              </div>
            </div>
          </div>
          <div className="lsCard">
            <div className="lsCardTitle">Grammar</div>
            <div className="lsBigNum">
              {grammarBand.toFixed(1)} <span className="lsTinyInline">Band</span>
            </div>
            <div className="lsTiny">Predictor</div>
          </div>
          <div className="lsCard">
            <div className="lsCardTitle">Vocabulary</div>
            <div className="lsBigNum">
              {rareWords} <span className="lsTinyInline">rare words</span>
            </div>
            <div className="lsTiny">Used so far</div>
          </div>

          <div className="lsSentiment">
            <div className="lsSentimentTitle">Confidence</div>
            <div className="lsSentimentBar" aria-hidden="true">
              <div className="lsSentimentFill" style={{ height: `${Math.round(confidence * 100)}%` }} />
            </div>
          </div>
        </aside>

        <section className="lsTranscript" aria-label="Conversation transcript">
          <div className="lsTranscriptTop">
            <div className="lsTranscriptTitle">Conversation</div>
            <div className="lsTranscriptActions">
              <div className="lsTranscriptHint">Scrolls in real-time</div>
              <button
                className={`lsBtn lsBtnSmall ${resourcesOpen ? 'active' : ''}`}
                type="button"
                onClick={() => setResourcesOpen((v) => !v)}
              >
                Resources
              </button>
            </div>
          </div>
          <div className="lsTranscriptTop">
            <div className="lsTranscriptHint">
              {currentPartLabel === 'IELTS Speaking Part 2'
                ? `Part 2 Cue Card (Examiner): ${part2Topic}`
                : 'Part 2 Cue Card: (appears in Part 2)'}
            </div>
            {currentPartLabel === 'IELTS Speaking Part 2' && part2TopicSource ? (
              <a href={part2TopicSource} target="_blank" rel="noreferrer" className="lsTranscriptHint">
                Source
              </a>
            ) : null}
          </div>
          {topicError ? <div className="lsTranscriptHint">{topicError}</div> : null}
          {resourcesOpen ? (
            <div className="lsResources" aria-label="Resources panel">
              <div className="lsResourcesRow">
                <input
                  className="lsField"
                  value={materialsQuery}
                  onChange={(e) => setMaterialsQuery(e.target.value)}
                  placeholder="Search IELTS practice materials…"
                />
                <button className="lsBtn lsBtnSmall" type="button" onClick={onFindMaterials} disabled={materialsLoading}>
                  {materialsLoading ? 'Searching…' : 'Find Materials'}
                </button>
              </div>
              {materialsError ? <div className="lsTranscriptHint">{materialsError}</div> : null}
              {materials.length ? (
                <div className="lsLinks" aria-label="Practice links">
                  {materials.map((r) => (
                    <a key={r.url} href={r.url} target="_blank" rel="noreferrer" className="lsLink">
                      {r.title}
                    </a>
                  ))}
                </div>
              ) : null}

              <div className="lsResourcesRow">
                <select
                  className="lsField"
                  value={exampleTargetBand}
                  onChange={(e) => setExampleTargetBand(e.target.value as 'any' | '7' | '8' | '9')}
                  aria-label="Sample answer level"
                >
                  <option value="any">Any level</option>
                  <option value="7">Band 7+</option>
                  <option value="8">Band 8+</option>
                  <option value="9">Band 9+</option>
                </select>
                <button className="lsBtn lsBtnSmall" type="button" onClick={onFindBand9Example} disabled={exampleLoading}>
                  {exampleLoading ? 'Finding…' : 'Find Sample Answer'}
                </button>
              </div>

              {exampleError ? <div className="lsTranscriptHint">{exampleError}</div> : null}
              {band9Example ? (
                <div className="lsExample" aria-label="Sample answer">
                  <div className="lsExampleTitle">
                    Sample Answer {exampleTargetBand === 'any' ? '' : `(Band ${exampleTargetBand}+)`}
                  </div>
                  <div className="lsExampleText">{band9Example}</div>
                  <div className="lsExampleMeta">
                    {band9Generated ? <span className="lsTranscriptHint">Generated</span> : null}
                    {band9Source && !band9Generated ? (
                      <a href={band9Source} target="_blank" rel="noreferrer" className="lsLink">
                        Source
                      </a>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
          <div className="lsTranscriptBody" ref={transcriptBodyRef}>
            {transcript.map((m) => (
              <div key={m.id} className={`lsLine ${m.speaker === 'You' ? 'you' : 'ai'}`}>
                <span className="lsLineSpeaker">{m.speaker}:</span>
                <span className="lsLineText">{m.text}</span>
              </div>
            ))}
          </div>
        </section>

        <footer className="lsControls" aria-label="Control center">
          {started && !finished && mode === 'student' ? (
            <div className="lsAnswerPop" role="group" aria-label="Your answer">
              <div className="lsHintTitle">{promptIndex === 2 ? 'Part 2 Long Turn (no interruption)' : 'Your Answer'}</div>
              {backendStatus ? (
                <div className="lsTranscriptHint">{backendStatus.message}</div>
              ) : null}
              {promptIndex === 2 ? (
                <div className="lsAnswerRow">
                  <button
                    className="lsBtn"
                    type="button"
                    onClick={() => {
                      setEvalError(null)
                      setPart2PrepRemaining(60)
                    }}
                    disabled={part2PrepRemaining !== null && part2PrepRemaining > 0}
                  >
                    {part2PrepRemaining === null
                      ? 'Start 1-min Prep'
                      : part2PrepRemaining > 0
                        ? `Preparing… ${part2PrepRemaining}s`
                        : 'Prep Complete'}
                  </button>
                </div>
              ) : null}
              <div className="lsVoiceRow">
                <button
                  className={`lsBtn ${ttsEnabled ? 'active' : ''}`}
                  type="button"
                  onClick={() => {
                    setTtsError(null)
                    setTtsEnabled((v) => !v)
                  }}
                >
                  {ttsEnabled ? 'AI Voice On' : 'AI Voice Off'}
                </button>
              </div>
              {ttsError ? <div className="lsTranscriptHint">{ttsError}</div> : null}
              {sttError ? <div className="lsTranscriptHint">{sttError}</div> : null}
              <textarea
                className="lsAnswerInput"
                value={studentDraft}
                onChange={(e) => setStudentDraft(e.target.value)}
                rows={promptIndex === 2 ? 6 : 3}
                placeholder={promptIndex === 2 ? 'Speak for up to 2 minutes. Type your long turn here…' : 'Type your answer…'}
              />
              <div className="lsAnswerRow">
                <button
                  className={`lsBtn ${recording ? 'active' : ''}`}
                  type="button"
                  onClick={() => {
                    setSttError(null)
                    if (recording) stopRecording()
                    else startRecording()
                  }}
                  disabled={evaluating || sttLoading || (promptIndex === 2 && !part2Ready)}
                >
                  {recording ? 'Stop Recording' : sttLoading ? 'Transcribing…' : 'Record Answer'}
                </button>
                <button
                  className="lsBtn primary"
                  type="button"
                  onClick={onSubmitStudent}
                  disabled={!studentDraft.trim() || evaluating || (promptIndex === 2 && !part2Ready)}
                >
                  {promptIndex === 2 ? (evaluating ? 'Evaluating…' : 'Submit Long Turn') : 'Submit Answer'}
                </button>
                <button className="lsBtn" type="button" onClick={() => setStudentDraft('')}>
                  Clear
                </button>
              </div>
              {evalError ? <div className="lsTranscriptHint">{evalError}</div> : null}
            </div>
          ) : null}
          {hintOpen ? (
            <div className="lsHintPop" role="dialog" aria-label="Hint keywords">
              <div className="lsHintTitle">{EXAMINER_HINT_TITLE}</div>
              <div className="lsHintChips">
                {['structure', 'examples', 'time markers', 'feelings', 'contrast', 'detail'].map((k) => (
                  <span key={k} className="lsChip">
                    {k}
                  </span>
                ))}
              </div>
            </div>
          ) : null}
          <div className="lsControlsRow">
            <div className="lsControlsGroup" aria-label="Session tools">
              <button className="lsBtn primary" type="button" onClick={startSession} disabled={started}>
                {started ? 'Session Started' : 'Start Session'}
              </button>
              <button
                className="lsBtn"
                type="button"
                onClick={onFindRecentPart2Topic}
                disabled={topicLoading}
              >
                {topicLoading ? 'Finding Topic...' : 'Find Recent Part 2 Topic'}
              </button>
              <button className="lsBtn" type="button" onClick={() => setHintOpen((v) => !v)}>
                Ask for Hint
              </button>
              <button
                className={`lsBtn ${muted ? 'active' : ''}`}
                type="button"
                onClick={() => setMuted((m) => !m)}
              >
                {muted ? 'Muted' : 'Mute'}
              </button>
            </div>
            <div className="lsControlsGroup" aria-label="Session actions">
              <button className="lsBtn primary" type="button" onClick={finishAndScore} disabled={evaluating}>
                {evaluating ? 'Scoring…' : 'Finish & Get Score'}
              </button>
              <button className="lsBtn danger" type="button" onClick={onBack}>
                End Session
              </button>
            </div>
          </div>
        </footer>

        {finished ? (
          <div className="lsSummary" role="dialog" aria-label="Performance summary">
            <div className="lsSummarySheet">
              <div className="fbTop">
                <div className="fbAvatar" aria-hidden="true" />
                <div className="fbSpeech">
                  <div className="fbSpeechTitle">AI Coach</div>
                  <div className="fbSpeechText">
                    That’s an interesting point. Shadow Band Score: {displayedBand.toFixed(1)}. I see strong effort under pressure.
                  </div>
                </div>
              </div>

              <div className="fbStats">
                <div className="fbStat">
                  <div className="fbStatLabel">Accuracy</div>
                  <div className="fbCircle" style={{ ['--p' as never]: `${Math.round(clamp(fluency / 100, 0, 1) * 100)}` }}>
                    <div className="fbCircleIn">{Math.round(clamp(fluency / 100, 0, 1) * 100)}%</div>
                  </div>
                </div>
                <div className="fbStat">
                  <div className="fbStatLabel">Speed</div>
                  <div className="fbCircle" style={{ ['--p' as never]: `${Math.round(clamp(1 - countdown / (13 * 60), 0.1, 1) * 100)}` }}>
                    <div className="fbCircleIn">{Math.round(clamp(1 - countdown / (13 * 60), 0.1, 1) * 100)}%</div>
                  </div>
                </div>
                <div className="fbStat">
                  <div className="fbStatLabel">Vocabulary</div>
                  <div className="fbCircle" style={{ ['--p' as never]: `${Math.round(clamp(rareWords / 20, 0.1, 1) * 100)}` }}>
                    <div className="fbCircleIn">{Math.round(clamp(rareWords / 20, 0.1, 1) * 100)}%</div>
                  </div>
                </div>
              </div>

              <div className="fbSpeechText">
                {displayedFixes.map((fix) => (
                  <div key={fix}>{fix}</div>
                ))}
              </div>

              <div className="fbActions">
                <button className="fbBtn" type="button" onClick={onSaveToCalendar}>
                  Save to Smart Calendar
                </button>
                <button className="fbBtn ghost" type="button" onClick={onBack}>
                  Back to Home
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </section>
    </main>
  )
}

function App() {
  const [mode, setMode] = useState<AuthMode>('signin')
  const [hashPath, setHashPath] = useState(() => {
    const raw = window.location.hash.replace(/^#/, '').trim()
    return raw || '/'
  })
  const navigate = useCallback((path: string) => {
    window.location.hash = path
  }, [])
  const apiBaseUrl = useMemo(
    () => String(import.meta.env.VITE_API_BASE_URL || 'http://localhost:8787').trim().replace(/\/+$/, ''),
    [],
  )
  const [matchmakingOpen, setMatchmakingOpen] = useState(false)
  const [matchmakingRect, setMatchmakingRect] = useState<{
    left: number
    top: number
    width: number
    height: number
  } | null>(null)
  const [levelPickerSkill, setLevelPickerSkill] = useState<PracticeSkill | null>(null)
  const [user, setUser] = useState<AuthedUser | null>(null)
  const [currentUserId, setCurrentUserId] = useState<string | null>(null)
  const [role, setRole] = useState<UserRole | null>(null)
  const [email, setEmail] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [shake, setShake] = useState(false)
  const [successBurst, setSuccessBurst] = useState(false)
  const clearShakeTimerRef = useRef<number | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const clearToastTimerRef = useRef<number | null>(null)
  const [consultRequests, setConsultRequests] = useState<ConsultRequest[]>(() => loadConsultRequests())
  const sdTreeCanvasRef = useRef<HTMLDivElement | null>(null)
  const sdTreeScrollRef = useRef<HTMLDivElement | null>(null)
  const sdParallaxRafRef = useRef<number | null>(null)
  const sdParallaxTargetRef = useRef({ px: 0, py: 0, sy: 0 })
  const googleButtonElRef = useRef<HTMLDivElement | null>(null)
  const [googleReady, setGoogleReady] = useState(false)
  const [googleConfigured, setGoogleConfigured] = useState(true)
  const googleHasRenderedRef = useRef(false)
  const googleRenderedModeRef = useRef<AuthMode | null>(null)
  const googleClientId = useMemo(() => {
    const raw = (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined)?.trim()
    return raw ? raw : null
  }, [])
  const pendingRoleKey = useMemo(() => 'ielts_pending_role_v1', [])
  const [splashPhase, setSplashPhase] = useState<'enter' | 'exit' | 'done'>('enter')
  const splashTimersRef = useRef<number[]>([])

  const dismissSplash = useCallback(() => {
    setSplashPhase((p) => {
      if (p === 'done') return 'done'
      if (p === 'exit') return 'exit'
      return 'exit'
    })
    splashTimersRef.current.forEach((t) => window.clearTimeout(t))
    splashTimersRef.current = []
    splashTimersRef.current.push(window.setTimeout(() => setSplashPhase('done'), 420))
  }, [])

  useEffect(() => {
    if (splashPhase !== 'enter') return
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false
    const exitAt = reduceMotion ? 220 : 1200
    const doneAt = reduceMotion ? 360 : 1600
    splashTimersRef.current.push(window.setTimeout(() => setSplashPhase('exit'), exitAt))
    splashTimersRef.current.push(window.setTimeout(() => setSplashPhase('done'), doneAt))
    return () => {
      splashTimersRef.current.forEach((t) => window.clearTimeout(t))
      splashTimersRef.current = []
    }
  }, [splashPhase])

  const splash =
    splashPhase === 'done' ? null : (
      <div
        className={`edSplash ${splashPhase === 'exit' ? 'exit' : ''}`}
        role="dialog"
        aria-label="Edulab splash"
        aria-modal="true"
        onClick={dismissSplash}
        onKeyDown={(e) => {
          if (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ') dismissSplash()
        }}
        tabIndex={0}
      >
        <div className="edSplashInner">
          <div className="edSplashMark" aria-hidden="true">
            <Icon name="book" className="edSplashIcon" />
          </div>
          <div className="edSplashTitle">
            <EdulabWordmark />
          </div>
          <div className="edSplashSub">Bridging Common Supervision Innovations</div>
        </div>
      </div>
    )

  useEffect(() => {
    const onHashChange = () => {
      const raw = window.location.hash.replace(/^#/, '').trim()
      setHashPath(raw || '/')
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  const loadAuthedUserFromSupabase = useCallback(
    async (supabaseUser: { id: string; email?: string | null; user_metadata?: Record<string, unknown> } | null) => {
      if (!supabaseUser) {
        setUser(null)
        setCurrentUserId(null)
        return
      }

      const emailValue = String(supabaseUser.email || '').trim()
      const meta = supabaseUser.user_metadata || {}
      const metaName =
        (typeof meta.full_name === 'string' ? meta.full_name : null) ||
        (typeof meta.name === 'string' ? meta.name : null) ||
        null

      setCurrentUserId(supabaseUser.id)

      const pending = sessionStorage.getItem(pendingRoleKey)
      const pendingRole: UserRole | null = pending === 'teacher' ? 'teacher' : pending === 'student' ? 'student' : null

      const { data: profile } = await supabase
        .from('profiles')
        .select('role, display_name')
        .eq('id', supabaseUser.id)
        .maybeSingle()

      const roleFromProfile: UserRole | null =
        profile?.role === 'teacher' ? 'teacher' : profile?.role === 'student' ? 'student' : null

      const displayNameValue =
        (profile?.display_name ? String(profile.display_name).trim() : '') ||
        (metaName ? String(metaName).trim() : '') ||
        ''

      const desiredRole = pendingRole || roleFromProfile || role || 'student'
      const resolvedRole = desiredRole

      if (supabaseConfigured) {
        const desiredName = displayNameValue || displayName.trim()
        const shouldUpsert =
          !roleFromProfile ||
          (pendingRole && roleFromProfile !== pendingRole) ||
          (!profile?.display_name && !!desiredName)
        if (shouldUpsert) {
          await supabase.from('profiles').upsert(
            {
              id: supabaseUser.id,
              email: emailValue || null,
              display_name: desiredName || null,
              role: desiredRole,
            },
            { onConflict: 'id' },
          )
        }
      }

      if (pendingRole) sessionStorage.removeItem(pendingRoleKey)
      setRole(resolvedRole)
      setUser({
        email: emailValue || 'unknown@supabase',
        displayName: displayNameValue || undefined,
        role: resolvedRole,
      })
    },
    [displayName, pendingRoleKey, role],
  )

  useEffect(() => {
    if (!supabaseConfigured) return
    let active = true
    const run = async () => {
      const { data } = await supabase.auth.getSession()
      if (!active) return
      void loadAuthedUserFromSupabase(data.session?.user || null)
    }
    run()
    const { data } = supabase.auth.onAuthStateChange((_event, session) => {
      void loadAuthedUserFromSupabase(session?.user || null)
    })
    return () => {
      active = false
      data.subscription.unsubscribe()
    }
  }, [loadAuthedUserFromSupabase])

  useEffect(() => {
    if (!user) return
    if (user.role !== 'student') return
    if (!hashPath || hashPath === '/' || !hashPath.startsWith('/student')) {
      navigate('/student')
    }
  }, [hashPath, navigate, user])

  useEffect(() => {
    if (!user) return
    if (user.role !== 'teacher') return
    if (!hashPath || hashPath === '/' || !hashPath.startsWith('/teacher')) {
      navigate('/teacher')
    }
  }, [hashPath, navigate, user])

  useEffect(() => {
    return () => {
      if (clearShakeTimerRef.current) window.clearTimeout(clearShakeTimerRef.current)
      if (clearToastTimerRef.current) window.clearTimeout(clearToastTimerRef.current)
      if (sdParallaxRafRef.current) window.cancelAnimationFrame(sdParallaxRafRef.current)
    }
  }, [])

  const xp = useMemo(() => {
    const base =
      (role ? 10 : 0) +
      clamp(email.trim().length / 3, 0, 25) +
      clamp(password.length * 3, 0, 35) +
      (mode === 'signup' ? clamp(displayName.trim().length * 2.5, 0, 25) : 0) +
      (mode === 'signup' ? clamp(confirmPassword.length * 2, 0, 15) : 0)
    return Math.round(clamp(base, 0, 100))
  }, [confirmPassword.length, displayName, email, mode, password.length, role])

  const rank = useMemo(() => rankForXp(xp), [xp])

  const questTitle =
    mode === 'signin' ? 'Return to the Arena' : 'Create Your Hero Profile'

  const triggerShake = useCallback(
    (message: string) => {
      setError(message)
      setShake(false)
      window.requestAnimationFrame(() => {
        setShake(true)
        if (clearShakeTimerRef.current) window.clearTimeout(clearShakeTimerRef.current)
        clearShakeTimerRef.current = window.setTimeout(() => setShake(false), 520)
      })
    },
    [setError, setShake],
  )

  const showToast = useCallback((message: string) => {
    setToast(message)
    if (clearToastTimerRef.current) window.clearTimeout(clearToastTimerRef.current)
    clearToastTimerRef.current = window.setTimeout(() => setToast(null), 2200)
  }, [])

  useEffect(() => {
    saveConsultRequests(consultRequests)
  }, [consultRequests])

  const currentStudentKey = useMemo(() => {
    const id = String(currentUserId || '').trim()
    if (id) return id
    const em = String(user?.email || '').trim()
    if (em) return em
    return 'anonymous'
  }, [currentUserId, user?.email])

  const currentStudentLabel = useMemo(() => {
    const name = String(user?.displayName || '').trim()
    if (name) return name
    const em = String(user?.email || '').trim()
    return em || 'Student'
  }, [user?.displayName, user?.email])

  const [teacherProfileDraft, setTeacherProfileDraft] = useState<{
    displayName: string
    bio: string
    accent: string
    specialty: string
    tagsCsv: string
    availabilityKind: 'live' | 'soon'
    availabilityMinutes: number
  }>({
    displayName: '',
    bio: '',
    accent: '',
    specialty: '',
    tagsCsv: '',
    availabilityKind: 'live',
    availabilityMinutes: 0,
  })
  const [teacherProfileSaving, setTeacherProfileSaving] = useState(false)
  const [teacherProfileError, setTeacherProfileError] = useState<string | null>(null)
  const [tutorRefreshNonce, setTutorRefreshNonce] = useState(0)
  const [teacherAvatarUrl, setTeacherAvatarUrl] = useState<string | null>(null)
  const [teacherAvatarUploading, setTeacherAvatarUploading] = useState(false)
  const [teacherAvatarError, setTeacherAvatarError] = useState<string | null>(null)

  const loadTeacherProfile = useCallback(async () => {
    if (!supabaseConfigured) return
    if (!currentUserId || !looksLikeUuid(currentUserId)) return
    const { data, error: profileError } = await supabase
      .from('profiles')
      .select('display_name, bio, accent, specialty, tags, availability_kind, availability_minutes, avatar_url')
      .eq('id', currentUserId)
      .maybeSingle()
    if (profileError) {
      setTeacherProfileError(profileError.message)
      return
    }
    const tags = Array.isArray((data as { tags?: unknown } | null)?.tags) ? (data as { tags: unknown[] }).tags : []
    const kindRaw = String((data as { availability_kind?: unknown } | null)?.availability_kind || '').trim()
    const minutesRaw = Number((data as { availability_minutes?: unknown } | null)?.availability_minutes)
    const avatar = String((data as { avatar_url?: unknown } | null)?.avatar_url || '').trim()
    setTeacherAvatarUrl(avatar || null)
    setTeacherProfileDraft({
      displayName: String((data as { display_name?: unknown } | null)?.display_name || user?.displayName || '').trim(),
      bio: String((data as { bio?: unknown } | null)?.bio || '').trim(),
      accent: String((data as { accent?: unknown } | null)?.accent || '').trim(),
      specialty: String((data as { specialty?: unknown } | null)?.specialty || '').trim(),
      tagsCsv: tags.map((t) => String(t).trim()).filter(Boolean).join(', '),
      availabilityKind: kindRaw === 'soon' ? 'soon' : 'live',
      availabilityMinutes: Number.isFinite(minutesRaw) ? Math.max(0, Math.min(180, minutesRaw)) : 0,
    })
    setTeacherProfileError(null)
    setTeacherAvatarError(null)
  }, [currentUserId, user?.displayName])

  const uploadTeacherAvatar = useCallback(
    async (file: File) => {
      if (!supabaseConfigured) {
        setTeacherAvatarError(supabaseConfigError || 'Supabase is not configured.')
        return
      }
      if (!currentUserId || !looksLikeUuid(currentUserId)) {
        setTeacherAvatarError('Missing Supabase user id.')
        return
      }
      if (teacherAvatarUploading) return

      const maxBytes = 5 * 1024 * 1024
      if (file.size > maxBytes) {
        setTeacherAvatarError('Image too large. Max 5MB.')
        return
      }
      if (!file.type.startsWith('image/')) {
        setTeacherAvatarError('Please upload an image file.')
        return
      }

      setTeacherAvatarUploading(true)
      setTeacherAvatarError(null)
      try {
        const ext = (file.name.split('.').pop() || '').trim().toLowerCase() || 'jpg'
        const safeExt = ext.replace(/[^a-z0-9]/g, '').slice(0, 6) || 'jpg'
        const objectPath = `${currentUserId}/avatar.${safeExt}`
        const { error: uploadError } = await supabase.storage.from('avatars').upload(objectPath, file, {
          upsert: true,
          contentType: file.type,
          cacheControl: '3600',
        })
        if (uploadError) throw uploadError

        const { data: publicData } = supabase.storage.from('avatars').getPublicUrl(objectPath)
        const baseUrl = String(publicData.publicUrl || '').trim()
        if (!baseUrl) throw new Error('No public URL returned.')
        const finalUrl = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}v=${Date.now()}`

        const { error: profileError } = await supabase.from('profiles').upsert(
          {
            id: currentUserId,
            avatar_url: finalUrl,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'id' },
        )
        if (profileError) throw profileError

        setTeacherAvatarUrl(finalUrl)
        setTutorRefreshNonce((n) => n + 1)
        showToast('Profile photo updated.')
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Unable to upload image.'
        setTeacherAvatarError(msg)
      } finally {
        setTeacherAvatarUploading(false)
      }
    },
    [currentUserId, showToast, teacherAvatarUploading],
  )

  useEffect(() => {
    if (user?.role !== 'teacher') return
    void loadTeacherProfile()
  }, [loadTeacherProfile, user?.role])

  const onChangeTeacherProfileDraft = useCallback((next: Partial<typeof teacherProfileDraft>) => {
    setTeacherProfileDraft((p) => ({ ...p, ...next }))
  }, [])

  const saveTeacherProfile = useCallback(async () => {
    if (!supabaseConfigured) {
      setTeacherProfileError(supabaseConfigError || 'Supabase is not configured.')
      return
    }
    if (!currentUserId || !looksLikeUuid(currentUserId)) {
      setTeacherProfileError('Missing Supabase user id.')
      return
    }
    if (teacherProfileSaving) return
    setTeacherProfileSaving(true)
    setTeacherProfileError(null)
    try {
      const tags = teacherProfileDraft.tagsCsv
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(0, 10)
      const availabilityMinutes =
        teacherProfileDraft.availabilityKind === 'soon'
          ? Math.max(1, Math.min(180, Number(teacherProfileDraft.availabilityMinutes) || 10))
          : 0
      const { error: upError } = await supabase.from('profiles').upsert(
        {
          id: currentUserId,
          role: 'teacher',
          display_name: teacherProfileDraft.displayName.trim() || null,
          bio: teacherProfileDraft.bio.trim() || null,
          accent: teacherProfileDraft.accent.trim() || null,
          specialty: teacherProfileDraft.specialty.trim() || null,
          tags,
          availability_kind: teacherProfileDraft.availabilityKind,
          availability_minutes: availabilityMinutes,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'id' },
      )
      if (upError) throw upError
      setUser((u) => (u ? { ...u, displayName: teacherProfileDraft.displayName.trim() || u.displayName, role: 'teacher' } : u))
      setRole('teacher')
      showToast('Tutor profile saved.')
      void loadTeacherProfile()
      setTutorRefreshNonce((n) => n + 1)
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to save profile.'
      setTeacherProfileError(msg)
    } finally {
      setTeacherProfileSaving(false)
    }
  }, [currentUserId, loadTeacherProfile, showToast, teacherProfileDraft, teacherProfileSaving])

  const becomeTutor = useCallback(async () => {
    if (!user) return
    if (!supabaseConfigured) {
      triggerShake(supabaseConfigError || 'Supabase is not configured.')
      return
    }
    if (!currentUserId || !looksLikeUuid(currentUserId)) {
      triggerShake('Missing Supabase user id.')
      return
    }
    setTeacherProfileDraft((p) => ({
      ...p,
      displayName: p.displayName || user.displayName || user.email.split('@')[0] || '',
    }))
    await supabase.from('profiles').upsert(
      {
        id: currentUserId,
        email: user.email,
        display_name: (user.displayName || user.email.split('@')[0] || '').trim() || null,
        role: 'teacher',
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'id' },
    )
    setUser((u) => (u ? { ...u, role: 'teacher' } : u))
    setRole('teacher')
    navigate('/teacher')
  }, [currentUserId, navigate, triggerShake, user])

  const bookConsultation = useCallback(
    async (tutor: TutorProfile) => {
      const now = new Date().toISOString()
      const studentEmail = String(user?.email || '').trim()

      if (supabaseConfigured && currentUserId && looksLikeUuid(currentUserId) && looksLikeUuid(tutor.id)) {
        const { data, error: insertError } = await supabase
          .from('consult_requests')
          .insert({
            tutor_id: tutor.id,
            tutor_name: tutor.name,
            student_id: currentUserId,
            student_email: studentEmail || null,
            student_name: currentStudentLabel,
            status: 'pending',
          })
          .select('id, tutor_id, tutor_name, student_id, student_email, student_name, status, created_at, updated_at')
          .single()

        if (insertError) throw insertError
        const req: ConsultRequest = {
          id: String(data.id),
          tutorId: String(data.tutor_id),
          tutorName: String(data.tutor_name || tutor.name),
          studentId: String(data.student_id),
          studentEmail: String(data.student_email || studentEmail),
          studentName: String(data.student_name || currentStudentLabel),
          status: (data.status as ConsultRequestStatus) || 'pending',
          createdAt: String(data.created_at || now),
          updatedAt: String(data.updated_at || now),
        }
        setConsultRequests((prev) => [req, ...prev.filter((r) => r.id !== req.id)])
        showToast('Consultation request sent. Waiting for teacher acceptance.')
        return req
      }

      const req: ConsultRequest = {
        id: makeConsultRequestId(),
        tutorId: tutor.id,
        tutorName: tutor.name,
        studentId: currentStudentKey,
        studentEmail,
        studentName: currentStudentLabel,
        status: 'pending',
        createdAt: now,
        updatedAt: now,
      }
      setConsultRequests((prev) => [req, ...prev])
      showToast('Consultation request sent. Waiting for teacher acceptance.')
      return req
    },
    [currentStudentKey, currentStudentLabel, currentUserId, showToast, user?.email],
  )

  const updateConsultationRequest = useCallback(
    async (id: string, status: ConsultRequestStatus) => {
      const now = new Date().toISOString()
      setConsultRequests((prev) => prev.map((r) => (r.id === id ? { ...r, status, updatedAt: now } : r)))

      if (supabaseConfigured && currentUserId && looksLikeUuid(currentUserId) && looksLikeUuid(id) && user?.role === 'teacher') {
        await supabase
          .from('consult_requests')
          .update({ status, updated_at: now })
          .eq('id', id)
          .eq('tutor_id', currentUserId)
      }
    },
    [currentUserId, user?.role],
  )

  const startTeacherConsult = useCallback(
    async (requestId: string) => {
      const req = consultRequests.find((r) => r.id === requestId) || null
      if (!req) return
      if (req.status !== 'accepted') {
        await updateConsultationRequest(requestId, 'accepted')
      }
      if (!supabaseConfigured) return
      if (!currentUserId || !looksLikeUuid(currentUserId) || !looksLikeUuid(requestId)) return
      if (!looksLikeUuid(req.studentId)) return
      const channelName = `consult_${requestId}`
      await supabase.from('consult_sessions').insert({
        tutor_id: currentUserId,
        student_id: req.studentId,
        consult_request_id: requestId,
        channel_name: channelName,
        started_at: new Date().toISOString(),
      })
    },
    [consultRequests, currentUserId, updateConsultationRequest],
  )

  useEffect(() => {
    const role = user?.role
    if (!supabaseConfigured) return
    if (!role || !currentUserId) return
    if (!looksLikeUuid(currentUserId)) return
    let active = true

    const fetchRequests = async () => {
      const filterKey = role === 'teacher' ? 'tutor_id' : 'student_id'
      const { data } = await supabase
        .from('consult_requests')
        .select('id, tutor_id, tutor_name, student_id, student_email, student_name, status, created_at, updated_at')
        .eq(filterKey, currentUserId)
        .order('created_at', { ascending: false })
      if (!active) return
      const list = (data || []).map((r) => ({
        id: String(r.id),
        tutorId: String((r as { tutor_id: unknown }).tutor_id),
        tutorName: String((r as { tutor_name: unknown }).tutor_name || ''),
        studentId: String((r as { student_id: unknown }).student_id),
        studentEmail: String((r as { student_email: unknown }).student_email || ''),
        studentName: String((r as { student_name: unknown }).student_name || ''),
        status: (String((r as { status: unknown }).status || 'pending') as ConsultRequestStatus) || 'pending',
        createdAt: String((r as { created_at: unknown }).created_at || ''),
        updatedAt: String((r as { updated_at: unknown }).updated_at || ''),
      }))
      setConsultRequests(list)
    }

    void fetchRequests()

    const channel = supabase
      .channel(`consult_requests_${currentUserId}_${role}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'consult_requests',
          filter: `${role === 'teacher' ? 'tutor_id' : 'student_id'}=eq.${currentUserId}`,
        },
        () => {
          void fetchRequests()
        },
      )
      .subscribe()

    return () => {
      active = false
      void supabase.removeChannel(channel)
    }
  }, [currentUserId, user?.role])

  const scheduleParallax = useCallback(() => {
    if (sdParallaxRafRef.current) return
    sdParallaxRafRef.current = window.requestAnimationFrame(() => {
      sdParallaxRafRef.current = null
      const el = sdTreeCanvasRef.current
      if (!el) return
      const { px, py, sy } = sdParallaxTargetRef.current
      el.style.setProperty('--px', px.toFixed(3))
      el.style.setProperty('--py', py.toFixed(3))
      el.style.setProperty('--sy', sy.toFixed(3))
    })
  }, [])

  const onSkillTreePointerMove = useCallback(
    (e: React.PointerEvent) => {
      const el = sdTreeCanvasRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const x = (e.clientX - (rect.left + rect.width / 2)) / (rect.width / 2)
      const y = (e.clientY - (rect.top + rect.height / 2)) / (rect.height / 2)
      sdParallaxTargetRef.current.px = clamp(x, -1, 1)
      sdParallaxTargetRef.current.py = clamp(y, -1, 1)
      scheduleParallax()
    },
    [scheduleParallax],
  )

  const onSkillTreePointerLeave = useCallback(() => {
    sdParallaxTargetRef.current.px = 0
    sdParallaxTargetRef.current.py = 0
    scheduleParallax()
  }, [scheduleParallax])

  const onSkillTreeScroll = useCallback(() => {
    const el = sdTreeScrollRef.current
    if (!el) return
    const normalized = (el.scrollTop - 180) / 420
    sdParallaxTargetRef.current.sy = clamp(normalized, -1, 1)
    scheduleParallax()
  }, [scheduleParallax])

  const onDemoGoogleLogin = useCallback(async () => {
    if (busy) return
    if (mode === 'signup' && !role) return triggerShake('Choose a role first: Student or Teacher.')
    setError(null)
    setBusy(true)
    try {
      if (role) sessionStorage.setItem(pendingRoleKey, role)
      const redirectTo = `${window.location.origin}${window.location.pathname}${window.location.search}#${mode === 'signup' ? '/' : '/'}`
      const { error: err } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo },
      })
      if (err) throw err
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Google sign-in failed.'
      triggerShake(msg)
      setBusy(false)
    }
  }, [busy, mode, pendingRoleKey, role, triggerShake])

  const openLevelPicker = useCallback((skill: PracticeSkill) => {
    setLevelPickerSkill(skill)
  }, [])

  const openSkillEntry = useCallback(
    (skill: PracticeSkill) => {
      if (skill === 'speaking') {
        navigate('/student/speaking')
        return
      }
      openLevelPicker(skill)
    },
    [navigate, openLevelPicker],
  )

  const startSkillPractice = useCallback(
    (skill: PracticeSkill, level: CefrLevel) => {
      localStorage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify({ skill, level }))
      setLevelPickerSkill(null)
      if (skill === 'speaking') {
        navigate('/student/voice-lab')
        return
      }
      navigate(`/student/practice/${skill}`)
    },
    [navigate],
  )

  const [tutors, setTutors] = useState<TutorProfile[]>(() => [])
  const [tutorLoadError, setTutorLoadError] = useState<string | null>(null)
  const [tutorLoading, setTutorLoading] = useState(false)
  const loadTutorsFromSupabase = useCallback(async () => {
    setTutorLoading(true)
    if (!supabaseConfigured) {
      setTutorLoadError(supabaseConfigError || 'Supabase is not configured.')
      setTutors([])
      setTutorLoading(false)
      return
    }
    const { data, error: loadError } = await supabase
      .from('profiles')
      .select('id, display_name, bio, accent, specialty, tags, rating, availability_kind, availability_minutes, avatar_url')
      .eq('role', 'teacher')
      .order('created_at', { ascending: false })

    if (loadError) {
      setTutorLoadError(`Unable to load tutors. ${loadError.message}`)
      setTutors([])
      setTutorLoading(false)
      return
    }

    const fromDb: TutorProfile[] = (data || []).map((r) => {
      const row = r as {
        id: unknown
        display_name?: unknown
        bio?: unknown
        accent?: unknown
        specialty?: unknown
        tags?: unknown
        rating?: unknown
        availability_kind?: unknown
        availability_minutes?: unknown
        avatar_url?: unknown
      }
      const id = String(row.id)
      const name = String(row.display_name || 'Teacher').trim() || 'Teacher'
      const avatarUrl = String(row.avatar_url || '').trim() || null
      const bio = String(row.bio || '').trim() || 'Teacher on Edulab. Book a session to start a live consultation.'
      const accent = String(row.accent || '').trim() || 'Neutral Accent'
      const specialty = String(row.specialty || '').trim() || 'IELTS Speaking'
      const tags = Array.isArray(row.tags) ? row.tags.map((x) => String(x).trim()).filter(Boolean).slice(0, 6) : []
      const rating = Number(row.rating)
      const kindRaw = String(row.availability_kind || '').trim()
      const minutesRaw = Number(row.availability_minutes)
      const availability =
        kindRaw === 'soon'
          ? { kind: 'soon' as const, minutes: Number.isFinite(minutesRaw) ? Math.max(1, Math.min(180, minutesRaw)) : 10 }
          : { kind: 'live' as const }
      return {
        id,
        name,
        avatarUrl,
        rating: Number.isFinite(rating) ? Math.max(0, Math.min(5, rating)) : 4.9,
        tags: tags.length ? tags : ['Live Tutor', 'AI-Assisted'],
        availability,
        accent,
        specialty,
        bio,
      }
    })
    setTutorLoadError(null)
    setTutors(fromDb)
    setTutorLoading(false)
  }, [])

  useEffect(() => {
    if (!hashPath.startsWith('/student/tutors')) return
    void loadTutorsFromSupabase()
  }, [hashPath, loadTutorsFromSupabase, tutorRefreshNonce])

  useEffect(() => {
    if (!supabaseConfigured) return
    if (!hashPath.startsWith('/student/tutors')) return
    const channel = supabase
      .channel(`profiles_teachers_${Date.now()}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'profiles', filter: 'role=eq.teacher' },
        () => {
          void loadTutorsFromSupabase()
        },
      )
      .subscribe()
    return () => {
      void supabase.removeChannel(channel)
    }
  }, [hashPath, loadTutorsFromSupabase])

  const [fluencyScore, setFluencyScore] = useState(0.72)
  const [confidence, setConfidence] = useState(68)
  const [studentStreakDays, setStudentStreakDays] = useState(0)
  const [studentRecentBands, setStudentRecentBands] = useState<number[]>([])
  const [studentSkillProgress, setStudentSkillProgress] = useState<Record<PracticeSkill, { band: number | null; progress: number }>>({
    speaking: { band: null, progress: 0 },
    listening: { band: null, progress: 0 },
    reading: { band: null, progress: 0 },
    writing: { band: null, progress: 0 },
  })
  const [questDoneById, setQuestDoneById] = useState<Record<string, boolean>>({})
  const [questSyncNonce, setQuestSyncNonce] = useState(0)
  const [questLoadError, setQuestLoadError] = useState<string | null>(null)
  const [studentActivities, setStudentActivities] = useState<
    Array<{
      id: string
      createdAt: string
      skill: PracticeSkill
      sourceMode: string
      scorePercent: number | null
      prompt: unknown
      result: unknown
    }>
  >([])
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>('fluency')
  const [poppedSkillId, setPoppedSkillId] = useState<string | null>(null)
  const clearPoppedTimerRef = useRef<number | null>(null)
  const [examDate, setExamDate] = useState(() => {
    const saved = localStorage.getItem(EXAM_DATE_STORAGE_KEY)?.trim()
    const parsed = saved ? parseIsoDate(saved) : null
    const fallback = toIsoDate(addDays(new Date(), 24))
    return parsed ? toIsoDate(parsed) : fallback
  })
  const [syncingPlan, setSyncingPlan] = useState(false)
  const [syncProgress, setSyncProgress] = useState(0)
  const [syncNonce, setSyncNonce] = useState(0)
  const syncIntervalRef = useRef<number | null>(null)
  const examDateWriteTimerRef = useRef<number | null>(null)
  const [syncedStudyPlan, setSyncedStudyPlan] = useState<StudyPlanItem[] | null>(null)
  const studyPlanStorageKey = useMemo(
    () => (currentUserId && looksLikeUuid(currentUserId) ? `${STUDY_PLAN_STORAGE_KEY_PREFIX}${currentUserId}` : null),
    [currentUserId],
  )

  useEffect(() => {
    if (!user) return
    if (user.role !== 'student') return
    if (!supabaseConfigured) return
    if (!currentUserId || !looksLikeUuid(currentUserId)) return
    let active = true
    void (async () => {
      try {
        const { data, error } = await supabase
          .from('practice_attempts')
          .select('id, skill, source_mode, score_band, score_percent, prompt, result, created_at')
          .eq('user_id', currentUserId)
          .order('created_at', { ascending: false })
          .limit(120)
        if (!active) return
        if (error) throw error
        const attempts = (data || []).map((r) => ({
          id: String(r.id),
          skill: String(r.skill) as PracticeSkill,
          sourceMode: String((r as { source_mode?: unknown }).source_mode || '').trim() || 'ai',
          scoreBand: typeof r.score_band === 'number' ? r.score_band : null,
          scorePercent: typeof r.score_percent === 'number' ? r.score_percent : null,
          prompt: (r as { prompt?: unknown }).prompt,
          result: (r as { result?: unknown }).result,
          createdAt: String(r.created_at || ''),
        }))

        setStudentActivities(
          attempts.slice(0, 8).map((a) => ({
            id: a.id,
            createdAt: a.createdAt,
            skill: a.skill,
            sourceMode: a.sourceMode,
            scorePercent: a.scorePercent,
            prompt: a.prompt,
            result: a.result,
          })),
        )

        const recentBands: number[] = []
        for (const a of attempts) {
          if (typeof a.scoreBand === 'number') recentBands.push(a.scoreBand)
          if (recentBands.length >= 4) break
        }
        setStudentRecentBands(recentBands)

        const daySet = new Set<string>()
        for (const a of attempts) {
          if (!a.createdAt) continue
          const t = Date.parse(a.createdAt)
          if (!Number.isFinite(t)) continue
          daySet.add(toIsoDate(new Date(t)))
        }
        let streak = 0
        for (let i = 0; i < 365; i += 1) {
          const d = addDays(startOfDay(new Date()), -i)
          const key = toIsoDate(d)
          if (!daySet.has(key)) break
          streak += 1
        }
        setStudentStreakDays(streak)

        const perSkill: Record<PracticeSkill, number[]> = { speaking: [], listening: [], reading: [], writing: [] }
        for (const a of attempts) {
          if (typeof a.scoreBand !== 'number') continue
          const arr = perSkill[a.skill]
          if (arr.length < 6) arr.push(a.scoreBand)
        }
        const mk = (skill: PracticeSkill) => {
          const arr = perSkill[skill]
          if (!arr.length) return { band: null as number | null, progress: 0 }
          const latest = arr[0]
          return { band: Number(latest.toFixed(1)), progress: clamp(latest / 9, 0, 1) }
        }
        const nextProgress = {
          speaking: mk('speaking'),
          listening: mk('listening'),
          reading: mk('reading'),
          writing: mk('writing'),
        }
        setStudentSkillProgress(nextProgress)

        const speakingBand = nextProgress.speaking.band
        const overallBand =
          speakingBand ??
          (() => {
            const bands: number[] = []
            for (const k of ['speaking', 'listening', 'reading', 'writing'] as const) {
              const b = nextProgress[k].band
              if (typeof b === 'number') bands.push(b)
            }
            if (!bands.length) return null
            return bands.reduce((x, y) => x + y, 0) / bands.length
          })()
        const newFluency = typeof overallBand === 'number' ? clamp(overallBand / 9, 0.15, 0.95) : 0.35
        setFluencyScore(newFluency)

        const points = attempts.slice(0, 10).map((a) => attemptPoints({ score_percent: a.scorePercent, score_band: a.scoreBand }))
        const avgPoints = points.length ? points.reduce((x, y) => x + y, 0) / points.length : 50
        setConfidence(clamp(Math.round(30 + avgPoints * 0.65), 20, 96))
      } catch {
        setStudentRecentBands([])
        setStudentStreakDays(0)
        setStudentActivities([])
      }
    })()
    return () => {
      active = false
    }
  }, [currentUserId, user])

  useEffect(() => {
    if (!user) return
    if (user.role !== 'student') return
    if (!supabaseConfigured) return
    if (!currentUserId || !looksLikeUuid(currentUserId)) return
    let active = true
    void (async () => {
      try {
        const today = toIsoDate(new Date())
        const { data, error } = await supabase
          .from('quest_completions')
          .select('quest_id')
          .eq('user_id', currentUserId)
          .eq('quest_date', today)
        if (!active) return
        if (error) throw error
        const map: Record<string, boolean> = {}
        for (const r of data || []) {
          map[String((r as { quest_id?: unknown }).quest_id || '').trim()] = true
        }
        setQuestDoneById(map)
        setQuestLoadError(null)
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Unable to load quests.'
        setQuestLoadError(msg)
      }
    })()
    return () => {
      active = false
    }
  }, [currentUserId, questSyncNonce, user])

  useEffect(() => {
    return () => {
      if (clearPoppedTimerRef.current) window.clearTimeout(clearPoppedTimerRef.current)
      if (syncIntervalRef.current) window.clearInterval(syncIntervalRef.current)
    }
  }, [])

  const daysRemaining = useMemo(() => {
    const exam = parseIsoDate(examDate)
    if (!exam) return 0
    const diff = Math.round(
      (startOfDay(exam).getTime() - startOfDay(new Date()).getTime()) / (1000 * 60 * 60 * 24),
    )
    return clamp(diff, 0, 999)
  }, [examDate])

  useEffect(() => {
    localStorage.setItem(EXAM_DATE_STORAGE_KEY, examDate)
  }, [examDate])

  useEffect(() => {
    if (!user) return
    if (user.role !== 'student') return
    if (!supabaseConfigured) return
    if (!currentUserId || !looksLikeUuid(currentUserId)) return
    let active = true
    void (async () => {
      try {
        const { data, error } = await supabase.from('profiles').select('exam_date').eq('id', currentUserId).maybeSingle()
        if (!active) return
        if (error) throw error
        const exam = String((data as { exam_date?: unknown } | null)?.exam_date || '').trim()
        if (exam && parseIsoDate(exam)) setExamDate(exam)
      } catch {
        // ignore
      }
    })()
    return () => {
      active = false
    }
  }, [currentUserId, user])

  useEffect(() => {
    if (!user) return
    if (user.role !== 'student') return
    if (!supabaseConfigured) return
    if (!currentUserId || !looksLikeUuid(currentUserId)) return
    if (!parseIsoDate(examDate)) return
    if (examDateWriteTimerRef.current) window.clearTimeout(examDateWriteTimerRef.current)
    examDateWriteTimerRef.current = window.setTimeout(() => {
      void supabase.from('profiles').upsert({ id: currentUserId, exam_date: examDate }, { onConflict: 'id' })
    }, 650)
    return () => {
      if (examDateWriteTimerRef.current) window.clearTimeout(examDateWriteTimerRef.current)
    }
  }, [currentUserId, examDate, user])

  useEffect(() => {
    if (!studyPlanStorageKey) {
      setSyncedStudyPlan(null)
      return
    }
    const raw = localStorage.getItem(studyPlanStorageKey)
    if (!raw) {
      setSyncedStudyPlan(null)
      return
    }
    try {
      const parsed = JSON.parse(raw) as { examDate?: unknown; items?: unknown }
      const storedExam = String(parsed.examDate || '').trim()
      if (storedExam !== examDate) {
        setSyncedStudyPlan(null)
        return
      }
      const items = Array.isArray(parsed.items) ? (parsed.items as StudyPlanItem[]) : null
      setSyncedStudyPlan(items && items.length ? items : null)
    } catch {
      setSyncedStudyPlan(null)
    }
  }, [examDate, studyPlanStorageKey])

  const planSeed = useMemo(() => {
    const seed = (parseIsoDate(examDate)?.getDate() ?? 1) % 7
    return seed + syncNonce * 2
  }, [examDate, syncNonce])

  const studyPlan = useMemo(() => syncedStudyPlan ?? generateStudyPlan(examDate, planSeed), [examDate, planSeed, syncedStudyPlan])

  const onSyncPlan = useCallback(() => {
    if (syncingPlan) return
    setSyncingPlan(true)
    setSyncProgress(15)
    showToast('Syncing with AI…')
    if (syncIntervalRef.current) window.clearInterval(syncIntervalRef.current)
    syncIntervalRef.current = null
    const storageKey = studyPlanStorageKey
    void (async () => {
      try {
        setSyncProgress(35)
        const res = await fetch(`${apiBaseUrl}/api/study-plan/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ examDate }),
        })
        setSyncProgress(70)
        if (!res.ok) throw new Error(`Plan error ${res.status}`)
        const payload = (await res.json()) as { items?: unknown }
        const items = Array.isArray(payload.items) ? (payload.items as StudyPlanItem[]) : null
        if (!items || !items.length) throw new Error('Empty plan response')
        setSyncedStudyPlan(items)
        if (storageKey) {
          localStorage.setItem(storageKey, JSON.stringify({ examDate, items, updatedAt: new Date().toISOString() }))
        }
        setSyncProgress(100)
        showToast('Plan updated.')
      } catch {
        setSyncNonce((n) => n + 1)
        setSyncProgress(100)
        showToast('Using local plan.')
      } finally {
        window.setTimeout(() => {
          setSyncingPlan(false)
          setSyncProgress(0)
        }, 180)
      }
    })()
  }, [apiBaseUrl, examDate, showToast, syncingPlan, studyPlanStorageKey])

  useEffect(() => {
    if (user) return
    if (!googleClientId) {
      queueMicrotask(() => {
        setGoogleConfigured(false)
        setGoogleReady(false)
      })
      return
    }
    queueMicrotask(() => {
      setGoogleConfigured(true)
    })
    let active = true
    let tries = 0
    const tick = () => {
      tries += 1
      const api = window.google?.accounts?.id
      if (!active) return
      if (api) {
        setGoogleReady(true)
        return
      }
      if (tries >= 60) {
        setGoogleReady(false)
        return
      }
      window.setTimeout(tick, 100)
    }
    tick()
    return () => {
      active = false
      window.google?.accounts?.id?.cancel?.()
    }
  }, [googleClientId, user])

  useEffect(() => {
    if (!googleReady) return
    if (!googleClientId) return
    if (!googleButtonElRef.current) return
    if (googleHasRenderedRef.current && googleRenderedModeRef.current === mode) return
    const api = window.google?.accounts?.id
    if (!api) return

    googleButtonElRef.current.innerHTML = ''
    api.initialize({
      client_id: googleClientId,
      callback: async (response) => {
        if (busy) return
        if (!supabaseConfigured) return triggerShake(supabaseConfigError || 'Supabase is not configured.')
        if (mode === 'signup' && !role) return triggerShake('Choose a role first: Student or Teacher.')
        const credential = response.credential
        if (!credential) return triggerShake('Google sign-in failed. Please try again.')
        const payload = decodeJwtPayload(credential)
        const emailFromGoogle =
          typeof payload?.email === 'string' ? (payload.email as string) : ''
        if (!emailFromGoogle) return triggerShake('Google sign-in did not return an email.')

        setError(null)
        setBusy(true)
        try {
      if (mode === 'signup' && role) sessionStorage.setItem(pendingRoleKey, role)
          const { error: err } = await supabase.auth.signInWithIdToken({ provider: 'google', token: credential })
          if (err) throw err
          setSuccessBurst(true)
          window.setTimeout(() => setSuccessBurst(false), 900)
        } catch (e) {
          const msg = e instanceof Error ? e.message : 'Google sign-in failed.'
          triggerShake(msg)
        } finally {
          setBusy(false)
        }
      },
      cancel_on_tap_outside: true,
    })
    api.renderButton(googleButtonElRef.current, {
      type: 'standard',
      theme: 'filled_black',
      size: 'large',
      text: mode === 'signup' ? 'signup_with' : 'signin_with',
      shape: 'pill',
      logo_alignment: 'left',
      width: 360,
    })
    googleHasRenderedRef.current = true
    googleRenderedModeRef.current = mode
  }, [busy, googleClientId, googleReady, mode, pendingRoleKey, role, triggerShake])

  function resetFormForMode(nextMode: AuthMode) {
    setMode(nextMode)
    setError(null)
    setPassword('')
    setConfirmPassword('')
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (busy) return

    const trimmedEmail = email.trim()
    const trimmedName = displayName.trim()

    if (!supabaseConfigured) return triggerShake(supabaseConfigError || 'Supabase is not configured.')
    if (mode === 'signup' && !role) return triggerShake('Choose a role: Student or Teacher.')
    if (!trimmedEmail) return triggerShake('Email is required.')
    if (!isValidEmail(trimmedEmail)) return triggerShake('Enter a valid email address.')
    if (!password) return triggerShake('Password is required.')
    if (password.length < 8) return triggerShake('Password must be at least 8 characters.')

    if (mode === 'signup') {
      if (!trimmedName) return triggerShake('Display name is required.')
      if (trimmedName.length < 2) return triggerShake('Display name is too short.')
      if (!confirmPassword) return triggerShake('Please confirm your password.')
      if (confirmPassword !== password) return triggerShake("Passwords don't match.")
    }

    setError(null)
    setBusy(true)
    try {
      if (mode === 'signup') {
        if (role) sessionStorage.setItem(pendingRoleKey, role)
        const { error: err } = await supabase.auth.signUp({
          email: trimmedEmail,
          password,
          options: {
            data: { full_name: trimmedName, role },
          },
        })
        if (err) throw err
      } else {
        const { error: err } = await supabase.auth.signInWithPassword({ email: trimmedEmail, password })
        if (err) throw err
      }
      setSuccessBurst(true)
      window.setTimeout(() => setSuccessBurst(false), 900)
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Authentication failed.'
      triggerShake(msg)
    } finally {
      setBusy(false)
    }
  }

  async function onLogout() {
    await supabase.auth.signOut()
    setUser(null)
    setCurrentUserId(null)
    setPassword('')
    setConfirmPassword('')
    setRole(null)
    setError(null)
    setMode('signin')
    setMatchmakingOpen(false)
    setMatchmakingRect(null)
    setLevelPickerSkill(null)
    googleHasRenderedRef.current = false
    googleRenderedModeRef.current = null
    window.location.hash = ''
  }

  if (user) {
    const name = user.displayName?.trim()
    if (user.role === 'teacher') {
      const bookings: TeacherBooking[] = consultRequests
        .filter((r) => r.status === 'accepted')
        .slice(0, 6)
        .map((r) => {
          const dt = r.createdAt ? new Date(r.createdAt) : null
          const timeLabel = dt && Number.isFinite(dt.getTime())
            ? dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
            : '—'
          return {
            id: r.id,
            studentId: r.studentId,
            studentName: r.studentName || r.studentEmail || 'Student',
            timeLabel,
            focus: 'Live Consultation',
          }
        })

      const historyMatch = hashPath.match(/^\/teacher\/history\/([a-z0-9-]+)$/i)
      const consultMatch = hashPath.match(/^\/teacher\/consultation\/([a-z0-9-]+)$/i)

      if (hashPath === '/teacher/studio') {
        return (
          <>
            {splash}
            <TeacherLiveStudioPage
              teacherId={String(currentUserId || '')}
              consultRequests={consultRequests}
              onBack={() => navigate('/teacher')}
              onStartConsult={(requestId) => {
                void startTeacherConsult(requestId).finally(() => navigate(`/teacher/consultation/${requestId}`))
              }}
              onOpenHistory={(studentId) => navigate(`/teacher/history/${studentId}`)}
            />
          </>
        )
      }

      if (consultMatch) {
        const consultId = consultMatch[1]
        const req = consultRequests.find((r) => r.id === consultId) || null
        const studentName =
          req?.studentName ||
          bookings.find((b) => b.studentId === consultId)?.studentName ||
          consultId
        return (
          <>
            {splash}
            <PrivateConsultationPage
              tutorId={String(currentUserId || '')}
              sessionId={consultId}
              studentName={studentName}
              onBack={() => navigate('/teacher')}
            />
          </>
        )
      }

      if (historyMatch) {
        const studentId = historyMatch[1]
        const studentName = bookings.find((b) => b.studentId === studentId)?.studentName ?? studentId
        return (
          <>
            {splash}
            <TeacherStudentHistoryPage
              teacherId={String(currentUserId || '')}
              studentId={studentId}
              studentName={studentName}
              onBack={() => navigate('/teacher')}
            />
          </>
        )
      }

      return (
        <>
          {splash}
          <TeacherDashboardPage
            teacherName={name}
            avatarUrl={teacherAvatarUrl}
            avatarUploading={teacherAvatarUploading}
            avatarError={teacherAvatarError}
            onUploadAvatar={uploadTeacherAvatar}
            profileDraft={teacherProfileDraft}
            profileSaving={teacherProfileSaving}
            profileError={teacherProfileError}
            onChangeProfileDraft={onChangeTeacherProfileDraft}
            onSaveProfile={saveTeacherProfile}
            bookings={bookings}
            consultRequests={consultRequests}
            onAcceptConsult={(requestId) => updateConsultationRequest(requestId, 'accepted')}
            onRejectConsult={(requestId) => updateConsultationRequest(requestId, 'rejected')}
            onStartConsult={(requestId) => {
              void startTeacherConsult(requestId).finally(() => navigate(`/teacher/consultation/${requestId}`))
            }}
            onOpenHistory={(studentId) => navigate(`/teacher/history/${studentId}`)}
            onOpenStudio={() => navigate('/teacher/studio')}
            onLogout={onLogout}
          />
        </>
      )
    }
    if (user.role === 'student') {
      const isCalendarPage = hashPath === '/student/calendar'
      if (hashPath === '/student/profile') {
        return (
          <>
            {splash}
            <StudentProfilePage
              currentUserId={currentUserId}
              userEmail={user.email}
              displayName={name}
              onBack={() => navigate('/student')}
              onOpenLeaderboard={() => navigate('/student/leaderboard')}
              onSyncCalendar={() => {
                setSyncNonce((n) => n + 1)
                navigate('/student/calendar')
              }}
            />
          </>
        )
      }
      if (hashPath === '/student/leaderboard') {
        return (
          <>
            {splash}
            <LeaderboardPage
              currentUserId={currentUserId}
              onBack={() => navigate('/student')}
              onGoLive={(rect) => {
                setMatchmakingRect({
                  left: rect.left,
                  top: rect.top,
                  width: rect.width,
                  height: rect.height,
                })
                setMatchmakingOpen(true)
              }}
            />
          </>
        )
      }
      const tutorMatch = hashPath.match(/^\/student\/tutors\/([a-z0-9-]+)$/i)
      const consultMatch = hashPath.match(/^\/student\/consultation\/([a-z0-9-]+)(?:\/([a-z0-9-]+))?$/i)
      if (hashPath === '/student/tutors') {
        return (
          <>
            {splash}
            <TutorMarketplacePage
              tutors={tutors}
              errorMessage={tutorLoadError}
              loading={tutorLoading}
              onRefresh={() => {
                void loadTutorsFromSupabase()
              }}
              onOpenTutor={(id) => navigate(`/student/tutors/${id}`)}
              onBecomeTutor={user ? becomeTutor : undefined}
              onBack={() => navigate('/student')}
            />
          </>
        )
      }
      if (tutorMatch) {
        const id = tutorMatch[1]
        const tutor = tutors.find((t) => t.id === id)
        if (!tutor) {
          return (
            <>
              {splash}
              <MissingTutorPage onBack={() => navigate('/student/tutors')} />
            </>
          )
        }
        const request =
          consultRequests.find((r) => r.tutorId === tutor.id && r.studentId === currentStudentKey && r.status === 'accepted') ||
          consultRequests.find((r) => r.tutorId === tutor.id && r.studentId === currentStudentKey && r.status === 'pending') ||
          null
        return (
          <>
            {splash}
            <TutorBioPage
              tutor={tutor}
              request={request}
              onBack={() => navigate('/student/tutors')}
              onWatchLive={() => navigate(`/student/live/${tutor.id}`)}
              onBook={() => {
                if (request?.status === 'pending') {
                  showToast('Request already sent. Waiting for teacher.')
                  return
                }
                if (request?.status === 'accepted') {
                  navigate(`/student/consultation/${tutor.id}/${request.id}`)
                  return
                }
                void bookConsultation(tutor)
              }}
              onJoinBooked={() => {
                if (request?.status !== 'accepted') {
                  showToast('This consultation is not accepted yet.')
                  return
                }
                navigate(`/student/consultation/${tutor.id}/${request.id}`)
              }}
              onInstantCall={() => {
                if (request?.status === 'accepted') {
                  navigate(`/student/consultation/${tutor.id}/${request.id}`)
                  return
                }
                if (request?.status === 'pending') {
                  showToast('Request already sent. Waiting for teacher.')
                  return
                }
                void bookConsultation(tutor)
              }}
            />
          </>
        )
      }
      const liveMatch = hashPath.match(/^\/student\/live\/([0-9a-f-]{36})$/)
      if (liveMatch) {
        const tutorId = liveMatch[1]
        const tutor = tutors.find((t) => t.id === tutorId)
        if (!tutor) {
          return (
            <>
              {splash}
              <MissingTutorPage onBack={() => navigate('/student/tutors')} />
            </>
          )
        }
        return (
          <>
            {splash}
            <StudentLiveStudioWatchPage tutor={tutor} onBack={() => navigate(`/student/tutors/${tutor.id}`)} />
          </>
        )
      }
      if (consultMatch) {
        const tutorId = consultMatch[1]
        const sessionId = consultMatch[2] || undefined
        const tutor = tutors.find((t) => t.id === tutorId)
        if (!tutor) {
          return (
            <>
              {splash}
              <MissingTutorPage onBack={() => navigate('/student/tutors')} />
            </>
          )
        }
        return (
          <>
            {splash}
            <LiveConsultationPage
              tutor={tutor}
              sessionId={sessionId}
              onBack={() => navigate(`/student/tutors/${tutor.id}`)}
              onEnd={() => navigate('/student/tutors')}
            />
          </>
        )
      }
      const practiceMatch = hashPath.match(/^\/student\/practice\/(reading|listening|writing)$/)
      if (practiceMatch) {
        const skill = practiceMatch[1] as PracticeSkill
        const stored = localStorage.getItem(PRACTICE_SESSION_STORAGE_KEY)
        const parsed = stored ? (JSON.parse(stored) as { level?: CefrLevel }) : null
        const level = parsed?.level && ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'].includes(parsed.level)
          ? (parsed.level as CefrLevel)
          : 'B2'
        return (
          <>
            {splash}
            <PracticePage
              skill={skill}
              level={level}
              currentUserId={currentUserId}
              onBack={() => navigate('/student')}
              onSaveToCalendar={() => navigate('/student/calendar')}
            />
          </>
        )
      }
      const questMatch = hashPath.match(/^\/student\/quests\/(daily-photo|shadow|vocab)$/)
      if (questMatch) {
        const questId = questMatch[1]
        const completed = !!questDoneById[questId]
        const onCompleted = () => setQuestSyncNonce((n) => n + 1)
        if (questId === 'daily-photo') {
          return (
            <>
              {splash}
              <QuestDailyPhotoPage
                currentUserId={currentUserId}
                completed={completed}
                onBack={() => navigate('/student')}
                onCompleted={onCompleted}
                onStartSpeaking={(cue) => {
                  localStorage.setItem(PART2_TOPIC_OVERRIDE_STORAGE_KEY, cue)
                  navigate('/student/speaking')
                }}
              />
            </>
          )
        }
        if (questId === 'shadow') {
          return (
            <>
              {splash}
              <QuestShadowPage
                currentUserId={currentUserId}
                completed={completed}
                onBack={() => navigate('/student')}
                onCompleted={onCompleted}
              />
            </>
          )
        }
        return (
          <>
            {splash}
            <QuestVocabPage
              currentUserId={currentUserId}
              completed={completed}
              onBack={() => navigate('/student')}
              onCompleted={onCompleted}
            />
          </>
        )
      }
      if (hashPath === '/student/flashcards') {
        return (
          <>
            {splash}
            <FlashcardsPage currentUserId={currentUserId} onBack={() => navigate('/student')} />
          </>
        )
      }
      const isVoiceLabPage =
        hashPath === '/student/voice-lab' || hashPath === '/student/speaking'
      if (isVoiceLabPage) {
        return (
          <>
            {splash}
            <AIVoiceLabPage
              displayName={name}
              currentUserId={currentUserId}
              onBack={() => navigate('/student')}
              onLogout={onLogout}
              onSaveToCalendar={() => navigate('/student/calendar')}
            />
          </>
        )
      }
      const streakDays = studentStreakDays
      const bandScores = studentRecentBands
      const glow = clamp(0.15 + fluencyScore * 0.95, 0.2, 1.0)
      const canvasW = 640
      const canvasH = 860
      const skills = [
        { id: 'fluency', label: 'Fluency', x: 156, y: 140, unlockAt: 0.0, nextAt: 0.35 },
        { id: 'vocabulary', label: 'Vocabulary', x: 468, y: 220, unlockAt: 0.35, nextAt: 0.55 },
        { id: 'pronunciation', label: 'Pronunciation', x: 232, y: 430, unlockAt: 0.55, nextAt: 0.75 },
        { id: 'grammar', label: 'Grammar', x: 438, y: 640, unlockAt: 0.75, nextAt: 1.0 },
      ] as const

      const unlockedById = Object.fromEntries(
        skills.map((s) => [s.id, fluencyScore >= s.unlockAt]),
      ) as Record<(typeof skills)[number]['id'], boolean>

      const edges = [
        { a: 'fluency', b: 'vocabulary' },
        { a: 'fluency', b: 'pronunciation' },
        { a: 'vocabulary', b: 'grammar' },
        { a: 'pronunciation', b: 'grammar' },
      ] as const

      const doublePulse = fluencyScore > 0.8

      const quests = [
        {
          id: 'daily-photo',
          title: 'Daily Challenge',
          text: "Snap a photo of a 'Building' for Part 2 practice.",
          icon: 'camera' as const,
          action: 'Camera vOCR',
        },
        {
          id: 'shadow',
          title: 'Speaking Drill',
          text: 'Shadow a native clip for 90 seconds.',
          icon: 'spark' as const,
          action: 'Start',
        },
        {
          id: 'vocab',
          title: 'Vocabulary Quest',
          text: 'Learn 12 words about today’s AI topic.',
          icon: 'book' as const,
          action: 'Open',
        },
        {
          id: 'flashcards',
          title: 'Word Cards',
          text: 'Flip through 12 cards for today’s AI topic.',
          icon: 'book' as const,
          action: 'Play',
        },
      ] as const

      const hubCards = ([
        {
          id: 'speaking',
          label: 'Speaking',
          subtitle: 'Speaking',
          color: 'speaking',
          progressLabel: studentSkillProgress.speaking.band ? `Band ${studentSkillProgress.speaking.band.toFixed(1)} Progress` : 'Practice to get a band',
          progress: studentSkillProgress.speaking.progress,
          live: true,
        },
        {
          id: 'listening',
          label: 'Listening',
          subtitle: 'Listening',
          color: 'listening',
          progressLabel: studentSkillProgress.listening.band ? `Band ${studentSkillProgress.listening.band.toFixed(1)} Progress` : 'Practice to get a band',
          progress: studentSkillProgress.listening.progress,
          live: false,
        },
        {
          id: 'writing',
          label: 'Writing',
          subtitle: 'Writing',
          color: 'writing',
          progressLabel: studentSkillProgress.writing.band ? `Band ${studentSkillProgress.writing.band.toFixed(1)} Progress` : 'Practice to get a band',
          progress: studentSkillProgress.writing.progress,
          live: false,
        },
        {
          id: 'reading',
          label: 'Reading',
          subtitle: 'Reading',
          color: 'reading',
          progressLabel: studentSkillProgress.reading.band ? `Band ${studentSkillProgress.reading.band.toFixed(1)} Progress` : 'Practice to get a band',
          progress: studentSkillProgress.reading.progress,
          live: false,
        },
      ] as const)

      return (
        <>
          {splash}
          <main className="sdShell">
          <div className="gaBg" aria-hidden="true">
            <div className="gaGrid" />
            <div className="gaOrbs">
              <span className="gaOrb orb1" />
              <span className="gaOrb orb2" />
              <span className="gaOrb orb3" />
            </div>
            <div className="gaParticles">
              {Array.from({ length: 16 }).map((_, i) => (
                <span key={i} className="gaParticle" style={{ ['--i' as never]: i }} />
              ))}
            </div>
            <div className="gaScanlines" />
          </div>

          <header className="sdTop">
            <div className="sdIsland" role="navigation" aria-label="Student top navigation">
              <div className="sdLeft">
                <button className="sdBrand" type="button" onClick={() => navigate('/student')} aria-label="Edulab home">
                  <span className="sdBrandMark" aria-hidden="true">
                    <Icon name="book" className="sdBrandIcon" />
                  </span>
                  <span className="sdBrandText">
                    <EdulabWordmark />
                  </span>
                </button>
                <div className="sdFlame">
                  <Icon name="flame" className="sdFlameIcon" />
                  <span className="sdFlameGlow" aria-hidden="true" />
                </div>
                <div className="sdStreak">
                  <div className="sdStreakTop">Streak</div>
                  <div className="sdStreakBottom">{streakDays} days</div>
                </div>
              </div>

              <div className="sdDivider" aria-hidden="true" />

              <div className="sdRight">
                <div className="sdRankBadge">
                  <Icon name="crown" className="sdRankIcon" />
                  IELTS Legend
                </div>
                {isCalendarPage ? (
                  <button className="sdNavBtn" type="button" onClick={() => navigate('/student')}>
                    Back
                  </button>
                ) : (
                  <>
                    <button className="sdNavBtn" type="button" onClick={() => navigate('/student/tutors')}>
                      Tutors
                    </button>
                    <button className="sdNavBtn" type="button" onClick={() => navigate('/student/leaderboard')}>
                      <Icon name="trophy" className="sdNavIcon" />
                      Leaderboard
                    </button>
                    <button className="sdNavBtn" type="button" onClick={() => navigate('/student/profile')}>
                      Profile
                    </button>
                    <button
                      className="sdNavBtn"
                      type="button"
                      onClick={() => navigate('/student/calendar')}
                    >
                      <Icon name="calendar" className="sdNavIcon" />
                      Calendar
                    </button>
                  </>
                )}
                <button className="sdLogout" type="button" onClick={onLogout}>
                  Log out
                </button>
              </div>
            </div>
          </header>

          <section className="sdContent" aria-label="Student dashboard">
            {isCalendarPage ? (
              <section className="sdCalendar" aria-label="Smart study calendar">
                <header className="sdCalHeader">
                  <div className="sdCalLeft">
                    <div className="sdCalTitle">Goal Setter</div>
                    <div className="sdCalPick">
                      <Icon name="calendar" className="sdCalIcon" />
                      <div className="sdCalPickMeta">
                        <div className="sdCalPickLabel">IELTS Exam Date</div>
                        <input
                          className="sdCalInput"
                          type="date"
                          value={examDate}
                          onChange={(e) => setExamDate(e.target.value)}
                        />
                      </div>
                    </div>
                  </div>

                  <div className="sdCalRight">
                    <div className="sdCountdown">
                      <div className="sdCountdownTop">Days Remaining</div>
                      <div className="sdCountdownValue">{daysRemaining}</div>
                      <div className="sdCountdownSub">2026 AI plan</div>
                    </div>

                    <div className="sdCalActions">
                      <button
                        className="sdSyncBtn"
                        type="button"
                        onClick={onSyncPlan}
                        disabled={syncingPlan}
                      >
                        <Icon name="sync" className="sdSyncIcon" />
                        Sync with AI
                      </button>
                      <div className={`sdSyncBar ${syncingPlan ? 'active' : ''}`} aria-hidden="true">
                        <div className="sdSyncFill" style={{ width: `${syncProgress}%` }} />
                      </div>
                    </div>
                  </div>
                </header>

                <div className="sdTimeline">
                  <div className="sdTimelineLine" aria-hidden="true" />
                  <div className="sdTimelineList" role="list">
                    {studyPlan.map((d) => {
                      const isToday = d.status === 'today'
                      const icon =
                        d.status === 'locked'
                          ? 'lock'
                          : d.status === 'planned'
                            ? 'plan'
                            : isToday
                              ? 'flag'
                              : 'spark'
                      return (
                        <div key={d.id} className={`sdDay ${d.status}`} role="listitem">
                          <div className="sdDayRail">
                            <div className={`sdDayDot ${isToday ? 'current' : ''}`}>
                              <Icon name={icon} className="sdDayDotIcon" />
                              {isToday ? <span className="sdDayPulse" aria-hidden="true" /> : null}
                            </div>
                            {d.milestone ? (
                              <div className="sdMilestone">
                                <Icon name="trophy" className="sdMilestoneIcon" />
                                {d.milestone}
                              </div>
                            ) : null}
                          </div>

                          <button
                            type="button"
                            className={`sdTile ${isToday ? 'current' : ''} ${d.status === 'locked' ? 'locked' : ''}`}
                            disabled={d.status === 'locked'}
                            onClick={() => {
                              const focus = String(d.skillFocus || '').toLowerCase()
                              if (focus.includes('speaking')) {
                                navigate('/student/speaking')
                                return
                              }
                              if (focus.includes('listening')) {
                                navigate('/student/practice/listening')
                                return
                              }
                              if (focus.includes('writing')) {
                                navigate('/student/practice/writing')
                                return
                              }
                              navigate('/student/practice/reading')
                            }}
                          >
                            <div className="sdTileTop">
                              <div className="sdTileDate">
                                <div className="sdTileLabel">{d.label}</div>
                                <div className="sdTileSub">
                                  {formatDayLabel(parseIsoDate(d.isoDate) ?? new Date())}
                                </div>
                              </div>
                              <div className="sdTileEta">{d.etaMinutes} mins</div>
                            </div>

                            <div className="sdTileMid">
                              <span className="sdFocusTag">{d.skillFocus}</span>
                              <div className="sdObjective">{d.objective}</div>
                            </div>

                            <div className="sdTileBottom">
                              <div className="sdTileProgressTrack" aria-hidden="true">
                                <div
                                  className="sdTileProgressFill"
                                  style={{ width: `${Math.round(d.progress * 100)}%` }}
                                />
                              </div>
                              <div className="sdTileProgressMeta">
                                <span>AI Strategy</span>
                                <span className="sdMono">{Math.round(d.progress * 100)}%</span>
                              </div>
                            </div>
                          </button>
                        </div>
                      )
                    })}
                  </div>
                </div>
              </section>
            ) : (
              <>
                <section className="sdHub" aria-label="Skill selection hub">
                  {hubCards.map((c, idx) => (
                    <button
                      key={c.id}
                      type="button"
                      className={`sdSkillCard ${c.color} ${poppedSkillId === c.id ? 'popped' : ''}`}
                      style={{ ['--i' as never]: idx }}
                      onClick={() => {
                        setPoppedSkillId(c.id)
                        if (clearPoppedTimerRef.current)
                          window.clearTimeout(clearPoppedTimerRef.current)
                        clearPoppedTimerRef.current = window.setTimeout(
                          () => setPoppedSkillId(null),
                          320,
                        )
                        openSkillEntry(c.id)
                      }}
                    >
                      <div className="sdSkillTop">
                        <div className="sdSkillIconWrap" aria-hidden="true">
                          <SkillDuoIcon name={c.id} className="sdSkillIcon" />
                        </div>
                        <div className="sdSkillMeta">
                          <div className="sdSkillTitleRow">
                            <div className="sdSkillTitle">{c.label}</div>
                            {c.live ? (
                              <span className="sdLiveTag">
                                <span className="sdLiveDot" aria-hidden="true" />
                                Live
                              </span>
                            ) : null}
                          </div>
                          {c.subtitle && c.subtitle !== c.label ? (
                            <div className="sdSkillSub">{c.subtitle}</div>
                          ) : null}
                        </div>
                      </div>

                      <div className="sdSkillBottom">
                        <div className="sdSkillProgressTop">
                          <span>{c.progressLabel}</span>
                          <span className="sdMono">{Math.round(c.progress * 100)}%</span>
                        </div>
                        <div className="sdSkillProgressTrack" aria-hidden="true">
                          <div
                            className="sdSkillProgressFill"
                            style={{ width: `${Math.round(c.progress * 100)}%` }}
                          />
                        </div>
                      </div>

                      <span className="sdSkillGlow" aria-hidden="true" />
                      <span className="sdSkillPop" aria-hidden="true" />
                    </button>
                  ))}
                </section>

                <div className="sdHero">
                  <div className="sdHello">
                    Welcome{name ? `, ${name}` : ''}.
                    <div className="sdSub">{user.email}</div>
                  </div>
                </div>

                <section className="sdSection" aria-label="Skill Tree">
                  <div className="sdSectionTop">
                    <div className="sdSectionTitle">Skill Tree</div>
                    <div className="sdSectionMeta">
                      Fluency Score <span className="sdMono">{fluencyScore.toFixed(2)}</span>
                    </div>
                  </div>

              <div className="sdTreeScroll" ref={sdTreeScrollRef} onScroll={onSkillTreeScroll}>
                <div
                  className="sdTreeParallax"
                  onPointerMove={onSkillTreePointerMove}
                  onPointerLeave={onSkillTreePointerLeave}
                >
                  <div className="sdTreeCanvas" ref={sdTreeCanvasRef}>
                    <div
                      className="sdTree"
                      style={{ ['--glow' as never]: glow, ['--w' as never]: canvasW, ['--h' as never]: canvasH }}
                    >
                      <svg
                        className="sdLines"
                        viewBox={`0 0 ${canvasW} ${canvasH}`}
                        preserveAspectRatio="xMidYMid meet"
                        aria-hidden="true"
                      >
                        {edges.map((e) => {
                          const a = skills.find((s) => s.id === e.a)!
                          const b = skills.find((s) => s.id === e.b)!
                          const unlocked = unlockedById[e.a] && unlockedById[e.b]
                          return (
                            <line
                              key={`${e.a}-${e.b}`}
                              x1={a.x}
                              y1={a.y}
                              x2={b.x}
                              y2={b.y}
                              className={`sdEdge ${unlocked ? 'unlocked' : 'locked'}`}
                            />
                          )
                        })}
                      </svg>

                      {skills.map((s) => {
                        const unlocked = unlockedById[s.id]
                        const p = clamp(
                          (fluencyScore - s.unlockAt) / Math.max(0.0001, s.nextAt - s.unlockAt),
                          0,
                          1,
                        )
                        const isActive = selectedSkillId === s.id
                        return (
                          <button
                            key={s.id}
                            type="button"
                            className={`sdNode ${isActive ? 'active' : ''} ${unlocked ? 'unlocked' : 'locked'} ${doublePulse && unlocked ? 'pulse2' : ''}`}
                            style={{ left: `${s.x}px`, top: `${s.y}px` }}
                            onClick={() => {
                              if (!unlocked) return showToast('Locked: keep training to unlock.')
                              setSelectedSkillId(s.id)
                            }}
                            aria-pressed={isActive}
                          >
                            <span className="sdNodeCore" aria-hidden="true">
                              <svg className="sdNodeRing" viewBox="0 0 36 36">
                                <circle className="sdRingTrack" cx="18" cy="18" r="15.915" />
                                <circle
                                  className="sdRingProgress"
                                  cx="18"
                                  cy="18"
                                  r="15.915"
                                  strokeDasharray={`${(p * 100).toFixed(1)} 100`}
                                />
                              </svg>
                              <span className="sdNodeDot" />
                            </span>
                            <span className="sdNodeLabel">{s.label}</span>
                            <span className="sdNodeGlow" aria-hidden="true" />
                            {doublePulse && unlocked ? (
                              <span className="sdPulseWrap" aria-hidden="true">
                                <span className="sdPulseRing r1" />
                                <span className="sdPulseRing r2" />
                              </span>
                            ) : null}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                </div>
              </div>
                </section>

            <section className="sdSection" aria-label="Quest Log">
              <div className="sdSectionTop">
                <div className="sdSectionTitle">Quest Log</div>
                <div className="sdSectionMeta">Daily tasks & challenges</div>
              </div>
              {questLoadError ? (
                <div className="thNote" style={{ marginTop: 12 }}>
                  {questLoadError}
                </div>
              ) : null}
              <div className="sdQuestRow" role="list">
                {quests.map((q) => (
                  (() => {
                    const tracked = q.id === 'daily-photo' || q.id === 'shadow' || q.id === 'vocab'
                    const done = tracked ? !!questDoneById[q.id] : false
                    return (
                  <article key={q.id} className="sdQuestCard" role="listitem">
                    <div className="sdQuestIcon">
                      <Icon name={q.icon} className="sdQuestIconSvg" />
                    </div>
                    <div className="sdQuestBody">
                      <div className="sdQuestTitle">{q.title}</div>
                      <div className="sdQuestText">{q.text}</div>
                      <button
                        className="sdQuestAction"
                        type="button"
                        onClick={() => (q.id === 'flashcards' ? navigate('/student/flashcards') : navigate(`/student/quests/${q.id}`))}
                        disabled={done}
                      >
                        {done ? 'Completed' : q.action}
                      </button>
                    </div>
                  </article>
                    )
                  })()
                ))}
              </div>
            </section>

            <section className="sdSection" aria-label="Recent activity">
              <div className="sdSectionTop">
                <div className="sdSectionTitle">Recent Activity</div>
                <div className="sdSectionMeta">Quests + practice sessions</div>
              </div>
              <div className="thBookingRow" role="list" style={{ marginTop: 14 }}>
                {studentActivities.length ? (
                  studentActivities.slice(0, 6).map((a) => {
                    const when = a.createdAt ? new Date(a.createdAt) : null
                    const whenLabel =
                      when && Number.isFinite(when.getTime())
                        ? when.toLocaleString([], { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' })
                        : '—'
                    const prompt = a.prompt as { questId?: unknown; topic?: unknown } | null
                    const questId = prompt && typeof prompt === 'object' ? String((prompt as { questId?: unknown }).questId || '').trim() : ''
                    const topic = prompt && typeof prompt === 'object' ? String((prompt as { topic?: unknown }).topic || '').trim() : ''
                    const isQuest = a.sourceMode === 'quest' && !!questId
                    const title =
                      isQuest && questId === 'daily-photo'
                        ? 'Daily Challenge'
                        : isQuest && questId === 'shadow'
                          ? 'Speaking Drill'
                          : isQuest && questId === 'vocab'
                            ? 'Vocabulary Quest'
                            : a.sourceMode === 'flashcards'
                              ? 'Word Cards'
                              : `${a.skill} practice`
                    const meta =
                      isQuest && topic
                        ? topic
                        : a.scorePercent !== null
                          ? `+${Math.round(a.scorePercent)} pts`
                          : a.skill
                    return (
                      <div key={a.id} className="thBookingCard" role="listitem">
                        <div className="thBookingAvatar" aria-hidden="true" />
                        <div className="thBookingMeta">
                          <div className="thBookingName">{title}</div>
                          <div className="thBookingSub">
                            <span className="thMono">{whenLabel}</span> • {meta}
                          </div>
                        </div>
                        <div />
                      </div>
                    )
                  })
                ) : (
                  <div className="thPanel" style={{ width: '100%' }}>
                    <div className="thNote">No activity yet. Complete a quest or practice session.</div>
                  </div>
                )}
              </div>
            </section>

            <section className="sdStats" aria-label="Performance Stats">
              <div className="sdStatsTop">
                <div className="sdStatsTitle">Performance Stats</div>
                <div className="sdStatsMeta">Real-time confidence + recent bands</div>
              </div>

              <div className="sdStatsGrid">
                <div className="sdGauge">
                  <div
                    className="sdGaugeRing"
                    style={{ ['--p' as never]: `${confidence}` }}
                    aria-label={`Confidence gauge: ${confidence}%`}
                  >
                    <div className="sdGaugeInner">
                      <div className="sdGaugeValue">{confidence}%</div>
                      <div className="sdGaugeLabel">Confidence</div>
                    </div>
                  </div>
                </div>

                <div className="sdBands">
                  <div className="sdBandsTitle">Recent IELTS Bands</div>
                  <div className="sdBandsRow">
                    {bandScores.length ? (
                      bandScores.map((b, i) => (
                        <div key={`${b}-${i}`} className="sdBandPill">
                          {b.toFixed(1)}
                        </div>
                      ))
                    ) : (
                      <div className="sdBandsHint">Complete a practice session to generate bands.</div>
                    )}
                  </div>
                  <div className="sdBandsHint">
                    Based on your recent practice attempts.
                  </div>
                </div>
              </div>
            </section>
              </>
            )}
          </section>

          {!isCalendarPage ? (
            <button
              type="button"
              className="sdFab"
              onClick={() => navigate('/student/speaking')}
            >
              <span className="sdFabPulse" aria-hidden="true" />
              Real Time AI Speaking Test
            </button>
          ) : null}

          {matchmakingOpen && matchmakingRect ? (
            <ExamMatchmakingOverlay
              fromRect={matchmakingRect}
              onCancel={() => setMatchmakingOpen(false)}
              onEnterRoom={() => {
                setMatchmakingOpen(false)
                navigate('/student/voice-lab')
              }}
            />
          ) : null}

          {levelPickerSkill ? (
            <LevelPickerOverlay
              skill={levelPickerSkill}
              onClose={() => setLevelPickerSkill(null)}
              onStart={(lvl) => startSkillPractice(levelPickerSkill, lvl)}
            />
          ) : null}

          {toast ? (
            <div className="sdToast" role="status" aria-live="polite">
              {toast}
            </div>
          ) : null}
          </main>
        </>
      )
    }
    return (
      <>
        {splash}
        <main className="gaShell">
        <div className="gaBg" aria-hidden="true">
          <div className="gaGrid" />
          <div className="gaOrbs">
            <span className="gaOrb orb1" />
            <span className="gaOrb orb2" />
            <span className="gaOrb orb3" />
          </div>
          <div className="gaScanlines" />
        </div>

        <section className="gaStage">
          <div className="gaCard gaCardWide">
            <header className="gaHeader">
              <div className="gaBrand">
                <div className="gaBrandMark" aria-hidden="true">
                  <Icon name="book" className="gaBrandIcon" />
                </div>
                <div className="gaBrandText">
                  <div className="gaBrandTitle">
                    <EdulabWordmark />
                  </div>
                  <div className="gaBrandSub">Bridging Common Supervision Innovations</div>
                </div>
              </div>
              <div className="gaPills">
                <div className="gaPill">
                  <Icon name="shield" className="gaPillIcon" />
                  Authenticated
                </div>
                <div className={`gaPill gaRolePill ${user.role}`}>
                  <Icon name={user.role === 'teacher' ? 'wand' : 'book'} className="gaPillIcon" />
                  {user.role === 'teacher' ? 'Teacher' : 'Student'}
                </div>
              </div>
            </header>

            <div className="gaAuthed">
              <div className="gaAuthedTitle">Welcome{name ? `, ${name}` : ''}.</div>
              <div className="gaAuthedMeta">{user.email}</div>

              <div className="gaAuthedPanel">
                <div className="gaStatRow">
                  <div className="gaStat">
                    <div className="gaStatLabel">
                      <Icon name="bolt" className="gaMiniIcon" />
                      Rank
                    </div>
                    <div className={`gaStatValue ${rank.color}`}>{rank.name}</div>
                  </div>
                  <div className="gaStat">
                    <div className="gaStatLabel">
                      <Icon name={user.role === 'teacher' ? 'wand' : 'book'} className="gaMiniIcon" />
                      Role
                    </div>
                    <div className="gaStatValue">{user.role === 'teacher' ? 'Teacher' : 'Student'}</div>
                  </div>
                  <div className="gaStat">
                    <div className="gaStatLabel">
                      <Icon name="coin" className="gaMiniIcon" />
                      XP
                    </div>
                    <div className="gaStatValue">{xp}</div>
                  </div>
                  <div className="gaStat">
                    <div className="gaStatLabel">
                      <Icon name="spark" className="gaMiniIcon" />
                      Streak
                    </div>
                    <div className="gaStatValue">1</div>
                  </div>
                </div>

                <div className="gaCtaRow">
                  <button className="gaButton gaButtonGhost" type="button" onClick={onLogout}>
                    Log out
                  </button>
                </div>
              </div>

              <div className="gaHint">
                This build only includes authentication UI + a lightweight local session.
              </div>
            </div>
          </div>
        </section>
        </main>
      </>
    )
  }

  if (hashPath === '/' || hashPath === '/home' || hashPath === '/landing') {
    return (
      <>
        {splash}
        <LandingPage
          onSignIn={() => {
            setRole(null)
            resetFormForMode('signin')
            navigate('/auth')
          }}
          onStartStudent={() => {
            setRole('student')
            resetFormForMode('signup')
            navigate('/auth')
          }}
          onStartTeacher={() => {
            setRole('teacher')
            resetFormForMode('signup')
            navigate('/auth')
          }}
        />
      </>
    )
  }

  if (hashPath !== '/auth') {
    window.location.hash = '/auth'
    return null
  }

  return (
    <>
      {splash}
      <main className="gaShell">
      <div className="gaBg" aria-hidden="true">
        <div className="gaGrid" />
        <div className="gaOrbs">
          <span className="gaOrb orb1" />
          <span className="gaOrb orb2" />
          <span className="gaOrb orb3" />
        </div>
        <div className="gaParticles">
          {Array.from({ length: 16 }).map((_, i) => (
            <span key={i} className="gaParticle" style={{ ['--i' as never]: i }} />
          ))}
        </div>
        <div className="gaScanlines" />
      </div>

      <section className="gaStage">
        <div className={`gaCard ${shake ? 'gaShake' : ''}`}>
          <header className="gaHeader">
            <div className="gaBrand">
              <div className="gaBrandMark" aria-hidden="true">
                <Icon name="book" className="gaBrandIcon" />
              </div>
              <div className="gaBrandText">
                <div className="gaBrandTitle">
                  <EdulabWordmark />
                </div>
                <div className="gaBrandSub">Bridging Common Supervision Innovations</div>
              </div>
            </div>

            <div className="gaTabs" role="tablist" aria-label="Authentication mode">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'signin'}
                className={`gaTab ${mode === 'signin' ? 'active' : ''}`}
                onClick={() => resetFormForMode('signin')}
              >
                Sign in
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'signup'}
                className={`gaTab ${mode === 'signup' ? 'active' : ''}`}
                onClick={() => resetFormForMode('signup')}
              >
                Sign up
              </button>
            </div>
          </header>

          <div className="gaBody">
            <aside className="gaSide">
              <div className="gaQuestTitle">{questTitle}</div>
              <div className="gaQuestText">
                Choose your role, then sign in to enter the practice arena.
              </div>

              <div className="gaBadges">
                <div className="gaBadge">
                  <Icon name="shield" className="gaBadgeIcon" />
                  Secure Vault
                </div>
                <div className="gaBadge">
                  <Icon name="coin" className="gaBadgeIcon" />
                  XP Rewards
                </div>
                <div className="gaBadge">
                  <Icon name="spark" className="gaBadgeIcon" />
                  Daily Streak
                </div>
                <div className="gaBadge">
                  <Icon name={role === 'teacher' ? 'wand' : 'book'} className="gaBadgeIcon" />
                  {role ? (role === 'teacher' ? 'Teacher Role' : 'Student Role') : 'Choose Role'}
                </div>
              </div>
            </aside>

            <div className="gaFormWrap">
              <form className="gaForm" onSubmit={onSubmit}>
                <div className="gaFormHeader">
                  <div className="gaFormTitle">
                    {mode === 'signin' ? 'Sign in to continue' : 'Create an account'}
                  </div>
                  <div className="gaFormSub">
                    {mode === 'signin'
                      ? 'Enter your credentials to start practicing.'
                      : 'Choose a name, then claim your first streak.'}
                  </div>
                </div>

                <fieldset className="gaRoleField" aria-label="Choose your role">
                  <div className="gaRoleTop">
                    <span className="gaLabel">Choose your role</span>
                    <span className={`gaRoleHint ${role ? 'chosen' : ''}`}>
                      {role ? 'Locked in' : 'Required'}
                    </span>
                  </div>
                  <div className="gaRoleCards">
                    <button
                      type="button"
                      className={`gaRoleCard ${role === 'student' ? 'selected' : ''}`}
                      onClick={() => setRole('student')}
                      aria-pressed={role === 'student'}
                    >
                      <span className="gaRoleIcon">
                        <Icon name="book" />
                      </span>
                      <span className="gaRoleText">
                        <span className="gaRoleName">Student</span>
                        <span className="gaRoleDesc">Practice, grow, and level up.</span>
                      </span>
                      <span className="gaRoleGlow" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={`gaRoleCard ${role === 'teacher' ? 'selected' : ''}`}
                      onClick={() => setRole('teacher')}
                      aria-pressed={role === 'teacher'}
                    >
                      <span className="gaRoleIcon">
                        <Icon name="wand" />
                      </span>
                      <span className="gaRoleText">
                        <span className="gaRoleName">Teacher</span>
                        <span className="gaRoleDesc">Guide learners and assign quests.</span>
                      </span>
                      <span className="gaRoleGlow" aria-hidden="true" />
                    </button>
                  </div>
                </fieldset>

                <div className="gaDivider" role="separator" aria-label="Or sign in with Google">
                  <span className="gaDividerLine" aria-hidden="true" />
                  <span className="gaDividerText">or</span>
                  <span className="gaDividerLine" aria-hidden="true" />
                </div>

                <div className={`gaSocialWrap ${role ? '' : 'locked'}`}>
                  <div className="gaSocialTitle">Continue with Google</div>
                  <div className="gaSocialRow">
                    {!googleConfigured ? (
                      <button
                        type="button"
                        className="gaGoogleDemoButton"
                        onClick={onDemoGoogleLogin}
                        disabled={busy}
                      >
                        <span className="gaGoogleDemoMark" aria-hidden="true">
                          <Icon name="google" className="gaGoogleIcon" />
                        </span>
                        <span className="gaGoogleDemoText">Continue with Google</span>
                        <span className="gaGoogleDemoTag">Demo</span>
                      </button>
                    ) : (
                      <div className="gaGoogleButton" ref={googleButtonElRef} />
                    )}
                  </div>
                  {!googleConfigured ? (
                    <div className="gaSocialHint">
                      Demo-only Google login (no OAuth setup) for hackathon showcasing.
                    </div>
                  ) : !googleReady ? (
                    <div className="gaSocialHint">Loading Google sign-in…</div>
                  ) : !role ? (
                    <div className="gaSocialHint">Pick a role to unlock social login.</div>
                  ) : (
                    <div className="gaSocialHint">Fast access, same quest profile.</div>
                  )}
                </div>

                {mode === 'signup' ? (
                  <label className="gaField">
                    <span className="gaLabel">Display name</span>
                    <input
                      className="gaInput"
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                      placeholder="e.g., ListeningKnight"
                      autoComplete="nickname"
                      required
                    />
                  </label>
                ) : null}

                <label className="gaField">
                  <span className="gaLabel">Email</span>
                  <input
                    className="gaInput"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@example.com"
                    autoComplete="email"
                    inputMode="email"
                    required
                  />
                </label>

                <label className="gaField">
                  <span className="gaLabel">Password</span>
                  <div className="gaInputRow">
                    <input
                      className="gaInput gaInputWithButton"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Minimum 8 characters"
                      autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
                      type={showPassword ? 'text' : 'password'}
                      required
                    />
                    <button
                      type="button"
                      className="gaIconButton"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                    >
                      {showPassword ? 'Hide' : 'Show'}
                    </button>
                  </div>
                </label>

                {mode === 'signup' ? (
                  <label className="gaField">
                    <span className="gaLabel">Confirm password</span>
                    <input
                      className="gaInput"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="Repeat password"
                      autoComplete="new-password"
                      type={showPassword ? 'text' : 'password'}
                      required
                    />
                  </label>
                ) : null}

                {error ? (
                  <div className="gaError" role="alert">
                    <span className="gaErrorDot" aria-hidden="true" />
                    {error}
                  </div>
                ) : (
                  <div className="gaError gaErrorSpacer" aria-hidden="true" />
                )}

                <button className={`gaButton ${busy ? 'busy' : ''}`} type="submit" disabled={busy}>
                  <span className="gaButtonGlow" aria-hidden="true" />
                  <span className="gaButtonText">
                    {busy
                      ? 'Launching...'
                      : mode === 'signin'
                        ? 'Enter the Arena'
                        : 'Create Hero & Start'}
                  </span>
                </button>

                <div className="gaFooterRow">
                  <button
                    type="button"
                    className="gaLink"
                    onClick={() => triggerShake('Password reset is UI-only for now.')}
                  >
                    Forgot password?
                  </button>
                  <div className="gaTiny">
                    {mode === 'signin' ? (
                      <>
                        New here?{' '}
                        <button
                          type="button"
                          className="gaLink"
                          onClick={() => resetFormForMode('signup')}
                        >
                          Create an account
                        </button>
                      </>
                    ) : (
                      <>
                        Already have an account?{' '}
                        <button
                          type="button"
                          className="gaLink"
                          onClick={() => resetFormForMode('signin')}
                        >
                          Sign in
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </form>
            </div>
          </div>
        </div>

        <div className={`gaBurst ${successBurst ? 'active' : ''}`} aria-hidden="true">
          {Array.from({ length: 14 }).map((_, i) => (
            <span key={i} className="gaBurstRay" style={{ ['--i' as never]: i }} />
          ))}
        </div>
      </section>
      </main>
    </>
  )
}

export default App
