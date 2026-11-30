/**
 * Feature 18 — Voice Thought Capture.
 * - Explicit Start / Stop. Keeps listening through pauses until the user presses Stop
 *   (auto-stops after 3 minutes). Words appear live while speaking.
 * - Uses the browser's speech recognition when available. In Chrome this sends audio to the
 *   browser vendor's speech service, so the user is told that before the first use.
 * - Otherwise, if the user allowed audio upload in Settings and the server has AI configured,
 *   the clip is uploaded to Re-Focus AI for transcription.
 * - Otherwise the button explains that typing is the fallback.
 * The transcript is inserted into the text field, where it stays editable.
 */
import { useEffect, useRef, useState } from 'react'
import { Mic, Square } from 'lucide-react'
import { api } from '../api/client'
import { useApp } from '../state/app'
import { cx } from './ui'

const CONSENT_KEY = 'refocus.voiceConsent'
const MAX_MS = 180_000

/** Add spoken text to what is already typed, with one space between. */
export const appendSpoken = (prev: string, t: string) => (prev.trim() ? prev.replace(/\s+$/, '') + ' ' : '') + t

function speechCtor(): any { return (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition || null }

export function VoiceButton({ onText, projectId, once }: { onText: (t: string) => void; projectId?: number; once?: boolean }) {
  const { me, toast } = useApp()
  const [state, setState] = useState<'idle' | 'consent' | 'recording' | 'transcribing'>('idle')
  const [live, setLive] = useState('')
  const rec = useRef<any>(null)
  const want = useRef(false)
  const onTextRef = useRef(onText)
  onTextRef.current = onText
  const timer = useRef<number | null>(null)
  const Speech = speechCtor()
  const canUpload = !!me?.preferences.voice_upload_allowed && typeof MediaRecorder !== 'undefined' && !!navigator.mediaDevices
  const mode: 'speech' | 'upload' | 'none' = Speech ? 'speech' : canUpload ? 'upload' : 'none'

  useEffect(() => () => { stop() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  function stop() {
    want.current = false
    if (timer.current) { clearTimeout(timer.current); timer.current = null }
    try { rec.current?.stop() } catch { /* already stopped */ }
  }

  async function start() {
    if (mode === 'speech') {
      const r = new Speech()
      r.lang = navigator.language || 'en-US'
      r.interimResults = true     // show words while speaking
      r.continuous = !once        // keep listening through short pauses (search: one phrase)
      r.onresult = (e: any) => {
        let interim = ''
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const t = String(e.results[i][0].transcript || '').trim()
          if (!t) continue
          if (e.results[i].isFinal) { onTextRef.current(t); if (once) want.current = false }
          else interim += (interim ? ' ' : '') + t
        }
        setLive(interim)
      }
      r.onerror = (e: any) => {
        if (e.error === 'no-speech' || e.error === 'aborted') return
        want.current = false
        toast(e.error === 'not-allowed' ? 'Microphone permission was denied. You can type instead.' : 'Voice capture failed. You can type instead.', 'error')
      }
      // Chrome ends a session after a long silence; restart until the user presses Stop.
      r.onend = () => {
        setLive('')
        if (want.current) { try { r.start(); return } catch { /* fall through */ } }
        setState('idle')
      }
      want.current = true
      rec.current = r
      r.start()
      setState('recording')
    } else if (mode === 'upload') {
      let stream: MediaStream
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }) } catch {
        toast('Microphone permission was denied. You can type instead.', 'error'); setState('idle'); return
      }
      const chunks: Blob[] = []
      const mr = new MediaRecorder(stream)
      mr.ondataavailable = e => chunks.push(e.data)
      mr.onstop = async () => {
        stream.getTracks().forEach(t => t.stop())
        setState('transcribing')
        try {
          const form = new FormData()
          form.append('audio', new Blob(chunks, { type: mr.mimeType || 'audio/webm' }), 'thought.webm')
          if (projectId) form.append('project_id', String(projectId))
          const r = await api<{ text: string }>('/api/voice/transcribe', { method: 'POST', form })
          if (r.text) onText(r.text)
        } catch (e: any) { toast(e.message || 'Transcription is unavailable. Please type instead.', 'error') }
        setState('idle')
      }
      rec.current = mr
      mr.start()
      setState('recording')
    }
    timer.current = window.setTimeout(stop, MAX_MS)
  }

  const click = () => {
    if (mode === 'none') { toast('Voice input is not available in this browser. Please type your thought.', 'info'); return }
    if (state === 'recording') { stop(); return }
    let ok = false
    try { ok = localStorage.getItem(CONSENT_KEY) === mode } catch { /* ignore */ }
    if (!ok) { setState('consent'); return }
    start()
  }

  return (
    <div className="relative shrink-0">
      <button type="button" onClick={click} disabled={state === 'transcribing'}
        aria-label={state === 'recording' ? 'Stop recording' : 'Start voice capture'} aria-pressed={state === 'recording'}
        title={mode === 'none' ? 'Voice input unavailable here — please type' : state === 'recording' ? 'Stop' : 'Speak your thought'}
        className={cx('flex h-10 w-10 items-center justify-center rounded-md border',
          state === 'recording' ? 'border-danger bg-danger-bg text-danger' : 'border-line bg-surface text-ink hover:bg-canvas', mode === 'none' && 'opacity-50')}>
        {state === 'recording' ? <Square className="h-4 w-4 fill-current" /> : <Mic className="h-4 w-4" />}
      </button>
      {state === 'recording' && (
        <div role="status" aria-live="polite" className="absolute right-0 top-11 z-20 w-64 rounded-lg border border-danger/40 bg-surface p-2 text-[12px] shadow-lg">
          <div className="font-semibold text-danger">● Listening — press ■ to stop</div>
          {live ? <div className="mt-1 italic text-ink">{live}…</div> : <div className="mt-1 text-muted">Speak now. Your words go into the box.</div>}
        </div>
      )}
      {state === 'transcribing' && <span className="absolute -bottom-5 right-0 whitespace-nowrap text-[11px] text-muted">Transcribing…</span>}
      {state === 'consent' && (
        <div role="dialog" aria-label="Voice capture permission" className="absolute right-0 top-11 z-20 w-72 rounded-lg border border-line bg-surface p-3 text-[13px] shadow-xl">
          <p className="mb-2 font-semibold">Use your microphone?</p>
          <p className="mb-3 text-muted">
            {mode === 'speech'
              ? 'Your browser turns speech into text. In Chrome and Edge, the audio is sent to the browser company’s speech service. Recording stops when you press Stop or after 60 seconds.'
              : 'Your clip is uploaded to Re-Focus AI and transcribed by the configured AI service, then the audio is discarded. Recording stops when you press Stop or after 60 seconds.'}
          </p>
          <div className="flex justify-end gap-2">
            <button className="rounded-md px-3 py-1.5 hover:bg-canvas" onClick={() => setState('idle')}>Cancel</button>
            <button className="rounded-md bg-navy px-3 py-1.5 font-semibold text-[rgb(var(--on-navy))]"
              onClick={() => { try { localStorage.setItem(CONSENT_KEY, mode) } catch { /* ignore */ } setState('idle'); start() }}>Allow and start</button>
          </div>
        </div>
      )}
    </div>
  )
}
