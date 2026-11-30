/** Explain my thought: an elaborated reconstruction of one unfinished thought, built from the browser tabs the user
 * selected and the pages they visited (plus notes/goal only when browser evidence is thin). Always labelled AI Guess;
 * the user can listen to it (browser speech, no API), accept it, correct it in their own words (typed or spoken), or reject it. */
import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { Check, ExternalLink, RefreshCw, Sparkles, Square, Volume2, X } from 'lucide-react'
import { get, post } from '../api/client'
import type { Suggestion, Thought } from '../api/types'
import { Button, Label, Pill, ProvBox, Spinner, TextArea } from '../components/ui'
import { VoiceButton, appendSpoken } from '../components/VoiceButton'
import { useApp } from '../state/app'
import { usePanelState, usePanels } from '../state/panels'

interface Point { text: string; certainty: 'high' | 'medium' | 'low'; certainty_label: string
  evidence: { ref: string; type: string; type_label: string; label: string; url: string | null; excerpt: string } }
interface Explanation { thought_id: number; summary: string; points: Point[]; gaps: string[]; next_step: string }
type ExplainSuggestion = Suggestion & { explanation: Explanation | null }

const tone = { high: 'green', medium: 'amber', low: 'gray' } as const

function speakable(ex: Explanation, own: string | null): string {
  if (own) return `Your explanation. ${own}`
  const parts = [ex.summary]
  if (ex.points.length) parts.push('How it connects to your tabs and activity.', ...ex.points.map(p => `${p.certainty_label}. ${p.text}`))
  if (ex.gaps.length) parts.push('Still missing.', ...ex.gaps)
  if (ex.next_step) parts.push(`Suggested next step. ${ex.next_step}`)
  return parts.join(' ').replace(/[“”]/g, '')
}

export function ExplainPanel({ thoughtId, projectId }: { thoughtId: number; projectId?: number }) {
  const qc = useQueryClient()
  const { toast } = useApp()
  const panels = usePanels()
  const [round, setRound] = usePanelState('round', 0)
  const [mode, setMode] = usePanelState<'view' | 'correct'>('mode', 'view')
  const [text, setText] = usePanelState('text', '')
  const [busy, setBusy] = useState(false)
  const [speaking, setSpeaking] = useState(false)
  const utter = useRef<SpeechSynthesisUtterance | null>(null)
  const th = useQuery({ queryKey: ['thought', thoughtId], queryFn: () => get<Thought>(`/api/thoughts/${thoughtId}`) })
  const q = useQuery({ queryKey: ['explain', thoughtId, round], staleTime: Infinity,
    queryFn: () => post<ExplainSuggestion>(`/api/thoughts/${thoughtId}/explain${round ? '?regenerate=true' : ''}`) })

  const stop = () => { try { window.speechSynthesis?.cancel() } catch { /* ignore */ } setSpeaking(false) }
  useEffect(() => stop, [])

  if (q.isError) return <p className="text-sm text-danger">Couldn’t build the explanation: {(q.error as Error).message}</p>
  if (!q.data || !th.data) return <Spinner label="Reading your selected tabs and recent activity" />
  const s = q.data, ex = s.explanation, t = th.data
  const own = s.user_text

  const listen = () => {
    if (speaking) return stop()
    if (!('speechSynthesis' in window) || !ex) { toast('This browser can’t read text aloud. Try Chrome or Safari.', 'error'); return }
    stop()
    const u = new SpeechSynthesisUtterance(speakable(ex, own))
    u.rate = 0.95
    u.onend = () => setSpeaking(false)
    u.onerror = () => setSpeaking(false)
    utter.current = u
    window.speechSynthesis.speak(u)
    setSpeaking(true)
  }
  const feedback = async (verdict: 'accept' | 'partly' | 'reject') => {
    setBusy(true)
    try {
      const r = await post<ExplainSuggestion>(`/api/suggestions/${s.id}/feedback`, { verdict, correction: verdict === 'partly' ? text : '' })
      qc.setQueryData(['explain', thoughtId, round], r)
      qc.invalidateQueries({ queryKey: ['suggestions'] })
      setMode('view')
      toast(verdict === 'accept' ? 'Explanation accepted.' : verdict === 'partly' ? 'Your explanation is saved and marked User Confirmed.' : 'Explanation rejected. It won’t be shown as information.')
    } catch (e: any) { toast(e.message, 'error') } finally { setBusy(false) }
  }
  const regenerate = () => { stop(); setMode('view'); setText(''); setRound(round + 1) }

  return (
    <div className="space-y-4">
      <ProvBox kind="saved_by_you" title="Your unfinished thought">
        {t.thinking && <p>{t.thinking}</p>}
        {t.missing && <p className="mt-1"><span className="text-muted">Missing:</span> {t.missing}</p>}
        {t.next_plan && <p className="mt-1"><span className="text-muted">You planned:</span> {t.next_plan}</p>}
      </ProvBox>

      {!ex ? (
        <div className="rounded-lg border-2 border-dashed border-line p-4 text-sm text-muted">
          You rejected this explanation, so it isn’t shown. <Button size="sm" className="ml-2" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={regenerate}>Explain again</Button>
        </div>
      ) : (
        <>
          {own && <ProvBox kind="user_confirmed" title="Your explanation">{own}</ProvBox>}
          <ProvBox kind={s.status === 'accepted' ? 'user_confirmed' : 'ai_guess'} title="What this thought probably means"
            right={<span className="text-[12px] text-muted">{s.provider_label}</span>}>
            <p className={own ? 'text-muted' : ''}>{ex.summary}</p>
          </ProvBox>

          <div>
            <h3 className="mb-2 font-hand text-[24px] font-bold leading-none">How it connects to your tabs and activity</h3>
            {ex.points.length === 0 ? <p className="text-sm text-muted">No selected tab or visited page could be linked to this thought.</p> : (
              <ul className="space-y-2">
                {ex.points.map(p => (
                  <li key={p.evidence.ref} className="rounded-lg border-[1.5px] border-line bg-surface p-3 text-sm">
                    <div className="mb-1 flex flex-wrap items-center gap-2">
                      <Pill tone={tone[p.certainty]}>{p.certainty_label}</Pill>
                      <span className="text-[12px] text-muted">{p.evidence.type_label}</span>
                    </div>
                    <p>{p.text}</p>
                    {p.evidence.url && (
                      <button className="mt-1 inline-flex items-center gap-1 text-[13px] text-fact underline"
                        onClick={() => panels.open('source', { title: p.evidence.label, url: p.evidence.url, kind: p.evidence.type_label })}>
                        <ExternalLink className="h-3.5 w-3.5" />{p.evidence.label}</button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {!ex.points.some(p => p.evidence.type === 'activity') && (
              <p className="mt-2 text-[13px] text-muted">
                Tip: pages you visited are used only after you tick them on{' '}
                <Link to="/activity" className="text-fact underline">Recent Activity</Link>. Then press “Explain again”.
              </p>
            )}
          </div>

          {ex.gaps.length > 0 && (
            <div>
              <h3 className="mb-1 font-hand text-[24px] font-bold leading-none">Still missing</h3>
              <ul className="list-disc space-y-1 pl-5 text-sm">{ex.gaps.map(g => <li key={g}>{g}</li>)}</ul>
            </div>
          )}
          {ex.next_step && <ProvBox kind="ai_suggestion" title="Suggested next step">{ex.next_step}</ProvBox>}

          {mode === 'correct' ? (
            <div className="space-y-2 rounded-lg border-2 border-line p-3">
              <Label htmlFor="ex-own">What did you actually mean? <span className="font-normal text-muted">(type or press the microphone)</span></Label>
              <div className="flex gap-2">
                <TextArea id="ex-own" rows={4} value={text} onChange={e => setText(e.target.value)} placeholder="Explain the thought in your own words" />
                <VoiceButton projectId={projectId ?? t.project_id} onText={x => setText(v => appendSpoken(v, x))} />
              </div>
              <div className="flex justify-end gap-2">
                <Button onClick={() => setMode('view')}>Cancel</Button>
                <Button variant="primary" loading={busy} disabled={!text.trim()} onClick={() => feedback('partly')}>Save my version</Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2 border-t border-line pt-3">
              <Button variant="primary" icon={speaking ? <Square className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />} onClick={listen}
                aria-pressed={speaking}>{speaking ? 'Stop' : 'Listen'}</Button>
              {s.status === 'pending' && <>
                <Button icon={<Check className="h-4 w-4" />} loading={busy} onClick={() => feedback('accept')}>Accept</Button>
                <Button onClick={() => setMode('correct')}>Correct it</Button>
                <Button icon={<X className="h-4 w-4" />} loading={busy} onClick={() => feedback('reject')}>Reject</Button>
              </>}
              <Button variant="ghost" icon={<RefreshCw className="h-4 w-4" />} onClick={regenerate}>Explain again</Button>
            </div>
          )}
          <p className="text-[12px] text-muted"><Sparkles className="mr-1 inline h-3 w-3" />Built only from tabs you selected and pages you visited (sensitive and excluded sites are never used). Listen uses your browser’s own voice; nothing is sent anywhere.</p>
        </>
      )}
    </div>
  )
}
