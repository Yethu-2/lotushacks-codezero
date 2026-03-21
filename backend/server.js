import express from 'express'
import cors from 'cors'
import dotenv from 'dotenv'
import agora from 'agora-access-token'

dotenv.config()

const { RtcTokenBuilder, RtcRole } = agora
const app = express()
const port = Number(process.env.PORT || 8787)
const recentPart2Query =
  'site:ielts.org OR site:britishcouncil.org "speaking part 2 topics 2026"'

app.use(
  cors({
    origin: process.env.WEB_ORIGIN || true,
  }),
)
app.use(express.json({ limit: '1mb' }))

function extractBand5Words(text) {
  const map = {
    good: 'exemplary',
    bad: 'detrimental',
    big: 'profound',
  }
  const lowered = String(text || '').toLowerCase()
  return Object.entries(map)
    .filter(([word]) => new RegExp(`\\b${word}\\b`, 'i').test(lowered))
    .map(([word, replacement]) => `${word} → ${replacement}`)
}

async function postJson(url, payload, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    const text = await res.text()
    throw new Error(text || `Request failed ${res.status}`)
  }
  return res.json()
}

async function exaSearchWithText(apiKey, query, numResults = 10) {
  const headers = { 'x-api-key': apiKey }
  let payload
  try {
    payload = await postJson(
      'https://api.exa.ai/search',
      {
        query,
        numResults,
        contents: {
          text: { verbosity: 'compact', includeSections: ['body'] },
          livecrawl: 'always',
        },
      },
      headers,
    )
  } catch {
    payload = await postJson(
      'https://api.exa.ai/search',
      { query, numResults, text: true },
      headers,
    )
  }

  const results = Array.isArray(payload?.results) ? payload.results : []
  const hasAnyText = results.some((r) => typeof r?.text === 'string' && r.text.trim())
  if (hasAnyText) return results

  const urls = results
    .map((r) => r?.url || r?.id)
    .filter(Boolean)
    .slice(0, 10)

  if (!urls.length) return results

  let contentsPayload
  try {
    contentsPayload = await postJson(
      'https://api.exa.ai/contents',
      {
        urls,
        text: true,
        livecrawl: 'always',
      },
      headers,
    )
  } catch {
    return results
  }

  const contentResults = Array.isArray(contentsPayload?.results) ? contentsPayload.results : []
  const byUrl = new Map()
  for (const r of contentResults) {
    const url = r?.url || r?.id
    if (url && typeof r?.text === 'string') byUrl.set(url, r.text)
  }

  return results.map((r) => {
    const url = r?.url || r?.id
    const text = url ? byUrl.get(url) : undefined
    return text ? { ...r, text } : r
  })
}

function sanitizeUrl(raw) {
  const url = String(raw || '').trim()
  return url.replace(/[)\].,;:]+$/g, '')
}

function looksLike404OrPromo(text) {
  const t = String(text || '').toLowerCase()
  if (!t) return false
  if (t.includes('404') && (t.includes('page not found') || t.includes('couldn’t be found') || t.includes('could not be found'))) {
    return true
  }
  if (
    t.includes('guaranteed ielts') ||
    t.includes('join our') ||
    t.includes('free live classes') ||
    t.includes('all courses') ||
    t.includes('band 9.0 getter') ||
    t.includes('ielts essays') ||
    t.includes('task 2') ||
    t.includes('no result')
  ) {
    return true
  }
  if (t.includes('bài mẫu') || t.includes('bai mau') || t.includes('đề') || t.includes('luyện thi')) return true
  if (t.includes('cookie') && t.includes('privacy')) return true
  return false
}

function looksNonEnglish(text) {
  const t = String(text || '')
  if (!t) return false
  const sample = t.slice(0, 1200)
  if (/[À-ž]/.test(sample) && (sample.match(/[À-ž]/g) || []).length >= 12) return true
  return false
}

function extractBand9AnswerFromPageText(pageText) {
  const text = String(pageText || '').trim()
  if (!text) return ''

  const cleanedLines = text
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .filter((l) => !/^(all courses|free live classes|ielts practice tests|guaranteed ielts)/i.test(l))
    .filter((l) => !/band\s*9\.0\s*getter/i.test(l))
    .filter((l) => !/ielts essays/i.test(l))
    .filter((l) => !/task\s*2/i.test(l))
    .filter((l) => !/^no result$/i.test(l))

  const cleaned = cleanedLines.join('\n')

  if (looksLike404OrPromo(cleaned)) return ''

  const findSectionAfterHeading = (headingRegex) => {
    const idx = cleanedLines.findIndex((l) => headingRegex.test(l))
    if (idx === -1) return ''
    const collected = []
    for (let i = idx + 1; i < cleanedLines.length; i += 1) {
      const line = cleanedLines[i]
      if (/^(follow[- ]?up|part\s*3|questions|answer key)/i.test(line)) break
      if (/^(home|ielts|speaking|writing|reading|listening)\b/i.test(line) && line.length < 24) break
      collected.push(line)
      if (collected.join(' ').length > 1200) break
    }
    const out = collected.join(' ').replace(/\s+/g, ' ').trim()
    if (out.length < 180) return ''
    if (!/\b(i|my|we)\b/i.test(out)) return ''
    return out
  }

  const fromHeading =
    findSectionAfterHeading(/\bsample answer\b/i) ||
    findSectionAfterHeading(/\bmodel answer\b/i) ||
    findSectionAfterHeading(/\bband\s*9\b.*\banswer\b/i)
  if (fromHeading) return fromHeading.length > 1100 ? `${fromHeading.slice(0, 1100).trim()}…` : fromHeading

  const sections = cleaned.split(/\n{2,}/g).map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean)
  if (!sections.length) return ''

  const answerish = sections
    .filter((p) => p.length >= 200)
    .filter((p) => /\b(i|my|we)\b/i.test(p))
    .filter((p) => !/home\s*-\s*/i.test(p))
    .filter((p) => !/^#+\s*/.test(p))
    .map((p) => {
      const lower = p.toLowerCase()
      const score =
        (/\bi\b|\bmy\b|\bwe\b/.test(lower) ? 2 : 0) +
        (/\bfirst\b|\bthen\b|\bafter\b|\bfinally\b|\bover time\b/.test(lower) ? 2 : 0) +
        (/\bband\s*9\b/.test(lower) ? 1 : 0) -
        (/\bget set\b|\bjoin\b|\bguaranteed\b|\bcourse\b|\btrainer\b|\bsubscribe\b|\btask 2\b|\bielts essays\b/.test(lower) ? 3 : 0) -
        ((lower.match(/\bielts\b/g) || []).length > 3 ? 2 : 0)
      return { p, score }
    })
    .sort((a, b) => b.score - a.score || b.p.length - a.p.length)

  const best = answerish[0]?.p || ''
  if (!best) return ''
  const trimToFirstPerson = (p) => {
    const idx = p.search(/\bI\b/)
    if (idx <= 0) return p
    const sliced = p.slice(Math.max(0, idx - 2)).trim()
    return sliced
  }
  const trimmed = trimToFirstPerson(best)
  return trimmed.length > 1100 ? `${trimmed.slice(0, 1100).trim()}…` : trimmed
}

function cueCardQueryFromTopic(topic) {
  const raw = String(topic || '').replace(/\s+/g, ' ').trim()
  if (!raw) return ''
  const cutAtYouShouldSay = raw.split(/you should say:/i)[0]?.trim() || raw
  const firstSentence = cutAtYouShouldSay.split(/[.?!]\s/)[0]?.trim() || cutAtYouShouldSay
  const withoutLeading = firstSentence.replace(/^(moving on to part 2\.?\s*)/i, '').trim()
  return withoutLeading.length > 180 ? withoutLeading.slice(0, 180).trim() : withoutLeading
}

function extractFallbackAnswerFromPageText(pageText) {
  const text = String(pageText || '').trim()
  if (!text) return ''
  if (looksLike404OrPromo(text) || looksNonEnglish(text)) return ''
  const paragraphs = text
    .split(/\n{2,}/g)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .filter((p) => p.length >= 160)
    .filter((p) => !/^#+\s*/.test(p))
    .filter((p) => !/home\s*-\s*/i.test(p))

  const firstPerson = paragraphs.find((p) => /\b(i|my|we)\b/i.test(p))
  const best = firstPerson || paragraphs[0] || ''
  if (!best) return ''
  const idx = best.search(/\bI\b/)
  const trimmed = idx > 0 ? best.slice(Math.max(0, idx - 2)).trim() : best
  return trimmed.length > 1100 ? `${trimmed.slice(0, 1100).trim()}…` : trimmed
}

app.get('/health', (_req, res) => {
  res.json({ ok: true })
})

app.post('/api/exa/recent-topic', async (req, res) => {
  const key = String(process.env.EXA_API_KEY || '').trim()
  if (!key) {
    res.status(500).json({ error: 'EXA_API_KEY missing' })
    return
  }
  try {
    const query = req.body?.query || recentPart2Query
    let results = await exaSearchWithText(key, query, 10)
    if (!results.length) {
      const a = await exaSearchWithText(key, 'site:ielts.org speaking part 2 topics 2026', 10)
      const b = await exaSearchWithText(
        key,
        'site:britishcouncil.org speaking part 2 topics 2026',
        10,
      )
      const byUrl = new Map()
      for (const r of [...a, ...b]) {
        const url = r?.url || r?.id
        if (!url) continue
        if (!byUrl.has(url)) byUrl.set(url, r)
      }
      results = Array.from(byUrl.values())
    }

    const first = results[0] || null
    const candidate =
      first?.text
        ?.split('\n')
        .map((x) => x.trim())
        .find((x) => x.length > 40 && /describe|topic|part 2|cue card/i.test(x)) ||
      first?.title ||
      ''
    res.json({
      topic: candidate || null,
      source: first?.url || null,
      raw: results || [],
    })
  } catch (error) {
    res.status(502).json({ error: 'Failed to retrieve topic from Exa', detail: String(error) })
  }
})

app.post('/api/exa/band9-example', async (req, res) => {
  const key = String(process.env.EXA_API_KEY || '').trim()
  const topic = String(req.body?.topic || '').trim()
  if (!key) {
    res.status(500).json({ error: 'EXA_API_KEY missing' })
    return
  }
  if (!topic) {
    res.status(400).json({ error: 'topic is required' })
    return
  }
  try {
    const cueCardQuery = cueCardQueryFromTopic(topic)
    const keyPhrase =
      cueCardQuery
        .replace(/^describe\s+/i, '')
        .replace(/^talk about\s+/i, '')
        .replace(/^a\s+/i, '')
        .trim() || cueCardQuery

    const queries = [
      `"${cueCardQuery}" "IELTS Speaking Part 2" "sample answer"`,
      `"${cueCardQuery}" "IELTS Speaking Part 2" "model answer"`,
      `"${cueCardQuery}" cue card "sample answer"`,
      `"${cueCardQuery}" band 9 "sample answer"`,
      `ielts speaking part 2 sample answer "${keyPhrase}"`,
      `ielts speaking part 2 model answer "${keyPhrase}"`,
    ].filter(Boolean)

    let results = []
    for (const q of queries) {
      // eslint-disable-next-line no-await-in-loop
      results = await exaSearchWithText(key, q, 25)
      if (results.length) break
    }

    const candidates = results
      .map((r) => ({
        ...r,
        url: sanitizeUrl(r?.url || r?.id),
      }))
      .filter((r) => r.url)
      .filter((r) => !looksLike404OrPromo(r.text))
      .filter((r) => !looksNonEnglish(r.text))

    let best = null
    let sample = ''
    let generated = false
    for (const r of candidates) {
      const extracted = extractBand9AnswerFromPageText(r.text)
      if (extracted) {
        best = r
        sample = extracted
        break
      }
    }

    if (!sample) {
      for (const r of candidates) {
        const extracted = extractFallbackAnswerFromPageText(r.text)
        if (extracted) {
          best = r
          sample = extracted
          break
        }
      }
    }

    if (!sample) {
      const openRouterKey = String(process.env.OPENROUTER_API_KEY || '').trim()
      if (openRouterKey) {
        try {
          const payload = await postJson(
            'https://openrouter.ai/api/v1/chat/completions',
            {
              model: process.env.OPENROUTER_MODEL || 'openai/gpt-4o-mini',
              messages: [
                {
                  role: 'user',
                  content: `Write a high-scoring IELTS Speaking Part 2 (Band 9 style) answer for this cue card topic:\n${cueCardQuery}\n\nRequirements:\n- First person, natural and fluent.\n- 2 minutes length (about 230-320 words).\n- Clear structure: background, what happened, feelings, reflection.\n- Include some Band 8+ vocabulary but keep it realistic.\nReturn only the answer text.`,
                },
              ],
            },
            { Authorization: `Bearer ${openRouterKey}` },
          )
          const content = String(payload?.choices?.[0]?.message?.content || '').trim()
          if (content) {
            sample = content.length > 1400 ? `${content.slice(0, 1400).trim()}…` : content
            generated = true
          }
        } catch {
          // ignore
        }
      }
    }

    res.json({
      example: sample || null,
      source: best?.url || null,
      generated,
      raw: results || [],
    })
  } catch (error) {
    res.status(502).json({ error: 'Failed to retrieve example from Exa', detail: String(error) })
  }
})

app.post('/api/speaking/evaluate', async (req, res) => {
  const transcriptText = String(req.body?.transcriptText || '').trim()
  const part2Topic = String(req.body?.part2Topic || '').trim()
  const openRouterKey = String(process.env.OPENROUTER_API_KEY || '').trim()

  const localFallback = () => {
    const replacementHints = extractBand5Words(transcriptText)
    const fixes = []
    if (replacementHints.length) {
      fixes.push(`Upgrade lexical choices: ${replacementHints.join(', ')}.`)
    }
    fixes.push('Add clearer signposting in Part 2: opening, turning point, outcome.')
    fixes.push('Increase grammatical range with one conditional and one relative clause.')
    fixes.push('Stabilize pronunciation by pausing after idea groups and stressing keywords.')
    res.json({
      shadowBand: 6.5,
      actionableFixes: fixes.slice(0, 3),
      model: 'local-fallback',
      topic: part2Topic || null,
    })
  }

  if (!openRouterKey || !transcriptText) {
    localFallback()
    return
  }

  const prompt = `You are an IELTS Speaking examiner. Evaluate the transcript and return strict JSON with keys:
shadowBand (number), actionableFixes (array of exactly 3 short strings).
Focus on fluency, lexical resource, grammatical range, pronunciation.
If transcript uses words like good/bad/big, include a replacement in fixes.
Topic: ${part2Topic || 'N/A'}
Transcript:
${transcriptText}`

  try {
    const payload = await postJson(
      'https://openrouter.ai/api/v1/chat/completions',
      {
        model: process.env.OPENROUTER_MODEL || 'openai/gpt-4o-mini',
        messages: [{ role: 'user', content: prompt }],
        response_format: { type: 'json_object' },
      },
      {
        Authorization: `Bearer ${openRouterKey}`,
      },
    )
    const content = payload.choices?.[0]?.message?.content
    const parsed = content ? JSON.parse(content) : null
    if (!parsed?.shadowBand || !Array.isArray(parsed?.actionableFixes)) {
      localFallback()
      return
    }
    res.json({
      shadowBand: Number(parsed.shadowBand),
      actionableFixes: parsed.actionableFixes.slice(0, 3),
      model: payload.model || 'openrouter',
      topic: part2Topic || null,
    })
  } catch {
    localFallback()
  }
})

app.post('/api/speaking/tts', async (req, res) => {
  const key = String(process.env.ELEVENLABS_API_KEY || '').trim()
  if (!key) {
    res.status(500).json({ error: 'ELEVENLABS_API_KEY missing' })
    return
  }
  const text = String(req.body?.text || '').trim()
  if (!text) {
    res.status(400).json({ error: 'text is required' })
    return
  }
  const voiceId = String(req.body?.voiceId || process.env.ELEVENLABS_VOICE_ID || '').trim()
  if (!voiceId) {
    res.status(400).json({ error: 'voiceId is required' })
    return
  }
  const modelId = String(req.body?.modelId || 'eleven_multilingual_v2')
  try {
    const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'xi-api-key': key,
      },
      body: JSON.stringify({
        text,
        model_id: modelId,
      }),
    })
    if (!response.ok) {
      const errorText = await response.text()
      throw new Error(errorText)
    }
    const buffer = Buffer.from(await response.arrayBuffer())
    res.json({
      audioBase64: buffer.toString('base64'),
      mimeType: response.headers.get('content-type') || 'audio/mpeg',
      modelId,
    })
  } catch (error) {
    res.status(502).json({ error: 'Failed to generate TTS audio', detail: String(error) })
  }
})

app.post('/api/speaking/stt', async (req, res) => {
  const key = String(process.env.OPENAI_API_KEY || '').trim()
  if (!key) {
    res.status(500).json({ error: 'OPENAI_API_KEY missing' })
    return
  }

  const audioBase64 = String(req.body?.audioBase64 || '').trim()
  const mimeType = String(req.body?.mimeType || '').trim() || 'audio/webm'
  const filename = String(req.body?.filename || '').trim() || 'speech.webm'

  if (!audioBase64) {
    res.status(400).json({ error: 'audioBase64 is required' })
    return
  }

  try {
    const audioBuffer = Buffer.from(audioBase64, 'base64')
    const audioBlob = new Blob([audioBuffer], { type: mimeType })
    const form = new FormData()
    form.append('file', audioBlob, filename)
    form.append('model', 'whisper-1')
    form.append('language', 'en')

    const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
      },
      body: form,
    })

    if (!response.ok) {
      const errorText = await response.text()
      throw new Error(errorText)
    }

    const payload = await response.json()
    res.json({ text: payload?.text || '' })
  } catch (error) {
    res.status(502).json({ error: 'Failed to transcribe audio', detail: String(error) })
  }
})

app.post('/api/agora/token', (req, res) => {
  const appId = String(process.env.AGORA_APP_ID || '').trim()
  const appCertificate = String(process.env.AGORA_APP_CERTIFICATE || '').trim()
  if (!appId || !appCertificate) {
    res.status(500).json({ error: 'AGORA_APP_ID or AGORA_APP_CERTIFICATE missing' })
    return
  }
  const channelName = String(req.body?.channelName || '').trim()
  if (!channelName) {
    res.status(400).json({ error: 'channelName is required' })
    return
  }
  const uid = Number(req.body?.uid || 0)
  const role = req.body?.role === 'publisher' ? RtcRole.PUBLISHER : RtcRole.SUBSCRIBER
  const expireSeconds = Number(req.body?.expireSeconds || 3600)
  const privilegeExpiredTs = Math.floor(Date.now() / 1000) + expireSeconds
  const token = RtcTokenBuilder.buildTokenWithUid(
    appId,
    appCertificate,
    channelName,
    uid,
    role,
    privilegeExpiredTs,
  )
  res.json({
    token,
    appId,
    channelName,
    uid,
    expireAt: privilegeExpiredTs,
  })
})

app.listen(port, () => {
  console.log(`IELTS backend running on http://localhost:${port}`)
})
