import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

const TEXT_TYPES = ['text', 'search', 'tel', 'url', 'email', 'number', 'password', '']
const ANIM_MS = 2000

function caretPoint() {
  const el = document.activeElement
  if (!el) return null
  const tag = el.tagName
  const isInput = tag === 'INPUT' && TEXT_TYPES.includes((el.getAttribute('type') || '').toLowerCase())
  if (!isInput && tag !== 'TEXTAREA') return null
  const rect = el.getBoundingClientRect()
  if (!rect.width || !rect.height) return null
  try {
    const cs = getComputedStyle(el)
    const ctx = document.createElement('canvas').getContext('2d')
    ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
    const value = el.value || ''
    const upto = typeof el.selectionStart === 'number' ? value.slice(0, el.selectionStart) : value
    const lines = upto.split('\n')
    const w = ctx.measureText(lines[lines.length - 1]).width
    const padL = parseFloat(cs.paddingLeft) || 0
    const x = rect.left + Math.min(padL + w - (el.scrollLeft || 0), rect.width - 8)
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.3 || 18
    const y = tag === 'TEXTAREA'
      ? rect.top + Math.min((parseFloat(cs.paddingTop) || 0) + lines.length * lh - lh / 2, rect.height - 6)
      : rect.top + rect.height / 2
    return { x, y }
  } catch {
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  }
}

function place(base, dy = -34) {
  const vv = window.visualViewport
  const top = vv ? vv.offsetTop : 0
  const left = vv ? vv.offsetLeft : 0
  const w = vv ? vv.width : window.innerWidth
  const h = vv ? vv.height : window.innerHeight
  return {
    x: Math.min(Math.max(base.x, left + 90), left + w - 90),
    y: Math.min(Math.max(base.y + dy, top + 50), top + h - 50),
  }
}

const CSS = `
@keyframes fbDot { 0%,100% { transform: translate(-50%,-50%) scale(.7); opacity:.55 } 50% { transform: translate(-50%,-50%) scale(1.15); opacity:1 } }
@keyframes fbBlow {
  0%   { transform: scale(.08); opacity: 0 }
  8%   { opacity: 1 }
  32%  { transform: scale(1.12) }
  42%  { transform: scale(.97) }
  50%  { transform: scale(1) }
  78%  { transform: scale(1); opacity: 1 }
  86%  { transform: scale(1.22); opacity: 1 }
  92%  { transform: scale(1.4); opacity: 0 }
  100% { transform: scale(1.4); opacity: 0 }
}
@keyframes fbNote { 0% { opacity: 0; transform: translate(-50%,-30%) } 10%,85% { opacity: 1; transform: translate(-50%,-50%) } 100% { opacity: 0; transform: translate(-50%,-50%) } }
@keyframes fbText { 0%,22% { opacity: 0 } 40%,84% { opacity: 1 } 90%,100% { opacity: 0 } }
@keyframes fbShard { 0%,84% { transform: translate(-50%,-50%) scale(0); opacity: 0 } 86% { opacity: 1; transform: translate(-50%,-50%) scale(1) } 100% { opacity: 0; transform: translate(calc(-50% + var(--dx)), calc(-50% + var(--dy))) scale(.3) } }
`

export default function AutosaveIndicator({ status, message, onRetry, manualHint, floating }) {
  const lastPoint = useRef(null)
  const [anim, setAnim] = useState(null)
  const [note, setNote] = useState(null)

  useEffect(() => {
    if (!floating) return
    const p = caretPoint()
    if (p) lastPoint.current = p
    if (status === 'saved') {
      const id = Date.now()
      const base = lastPoint.current || { x: window.innerWidth / 2, y: window.innerHeight * 0.4 }
      const { x, y } = place(base)
      setAnim({ id, x, y })
      setTimeout(() => setAnim(a => (a && a.id === id ? null : a)), ANIM_MS)
      return
    }
    if (status === 'error' || (status === 'idle' && message)) {
      const id = Date.now()
      const base = lastPoint.current || { x: window.innerWidth / 2, y: window.innerHeight * 0.4 }
      const { x, y } = place(base, -40)
      setNote({ id, x, y, text: status === 'error' ? `Not saved: ${message}` : message, bad: status === 'error' })
      setTimeout(() => setNote(n => (n && n.id === id ? null : n)), 4200)
    }
    if (status !== 'saving' && status !== 'pending') setAnim(null)
  }, [status, message, floating])

  let text = null
  let color = '#64748b'
  if (manualHint) text = manualHint
  else if (status === 'saving') text = 'Saving…'
  else if (status === 'pending') text = 'Unsaved changes — saving shortly…'
  else if (status === 'saved') { text = 'All changes saved'; color = '#15803d' }
  else if (status === 'error') { text = `Not saved: ${message}`; color = '#b91c1c' }
  else if (message) text = message

  let bubble = null
  if (floating && typeof document !== 'undefined') {
    const base = lastPoint.current || { x: window.innerWidth / 2, y: window.innerHeight * 0.4 }
    if (anim) {
      const shards = Array.from({ length: 9 }, (_, i) => {
        const a = (i / 9) * Math.PI * 2
        return { dx: Math.cos(a) * 46, dy: Math.sin(a) * 30 }
      })
      bubble = (
        <div key={anim.id} aria-hidden="true" style={{ position: 'fixed', left: anim.x, top: anim.y, zIndex: 100000, pointerEvents: 'none' }}>
          <div style={{
            transform: 'translate(-50%,-50%)', position: 'absolute', whiteSpace: 'nowrap',
          }}>
            <div style={{
              padding: '10px 20px', borderRadius: 999, background: '#16a34a', color: '#fff', fontWeight: 700, fontSize: 15,
              boxShadow: '0 6px 20px rgba(22,163,74,.45), inset 0 -3px 6px rgba(0,0,0,.12), inset 0 3px 6px rgba(255,255,255,.35)',
              animation: `fbBlow ${ANIM_MS}ms ease-out forwards`,
            }}>
              <span style={{ animation: `fbText ${ANIM_MS}ms linear forwards`, display: 'inline-block' }}>Autosaved✅</span>
            </div>
          </div>
          {shards.map((s, i) => (
            <span key={i} style={{
              position: 'absolute', left: 0, top: 0, width: 7, height: 7, borderRadius: '50%', background: '#4ade80',
              '--dx': `${s.dx}px`, '--dy': `${s.dy}px`, animation: `fbShard ${ANIM_MS}ms ease-out forwards`,
            }} />
          ))}
        </div>
      )
    } else if (note) {
      bubble = (
        <div key={note.id} aria-hidden="true" style={{
          position: 'fixed', left: note.x, top: note.y, zIndex: 100000, pointerEvents: 'none',
          maxWidth: '80vw', padding: '8px 14px', borderRadius: 14, fontSize: 13, fontWeight: 600, textAlign: 'center',
          color: '#fff', background: note.bad ? '#dc2626' : '#475569', boxShadow: '0 4px 14px rgba(0,0,0,.3)',
          animation: 'fbNote 4200ms ease-out forwards',
        }}>{note.text}</div>
      )
    } else if (status === 'saving' || status === 'pending') {
      const p = place(base)
      bubble = (
        <div aria-hidden="true" style={{
          position: 'fixed', left: p.x, top: p.y,
          width: 12, height: 12, borderRadius: '50%', background: '#38bdf8', zIndex: 100000, pointerEvents: 'none',
          boxShadow: '0 0 8px rgba(56,189,248,.7)', animation: 'fbDot 0.9s ease-in-out infinite',
        }} />
      )
    }
  }

  return (
    <>
      {floating && <style>{CSS}</style>}
      {text && (
        <div role="status" aria-live="polite" style={{
          padding: '4px 16px', fontSize: 12, color, background: status === 'error' ? '#fef2f2' : '#f8fafc',
          borderBottom: '1px solid #e2e8f0', display: 'flex', gap: 10, alignItems: 'center', flexShrink: 0,
        }}>
          <span>{text}</span>
          {status === 'error' && onRetry && (
            <button type="button" onClick={onRetry}
              style={{ background: 'none', border: 'none', color: '#b91c1c', textDecoration: 'underline', cursor: 'pointer', fontSize: 12, padding: 0 }}>
              Retry now
            </button>
          )}
        </div>
      )}
      {bubble && createPortal(bubble, document.body)}
    </>
  )
}
