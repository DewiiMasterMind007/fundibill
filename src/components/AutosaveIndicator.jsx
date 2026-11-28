import { useEffect, useState } from 'react'

export default function AutosaveIndicator({ status, message, onRetry, manualHint, floating }) {
  const [showSaved, setShowSaved] = useState(false)
  useEffect(() => {
    if (status !== 'saved') { setShowSaved(false); return }
    setShowSaved(true)
    const t = setTimeout(() => setShowSaved(false), 2500)
    return () => clearTimeout(t)
  }, [status])

  let text = null
  let color = '#64748b'
  if (manualHint) text = manualHint
  else if (status === 'saving') text = 'Saving…'
  else if (status === 'pending') text = 'Unsaved changes — saving shortly…'
  else if (status === 'saved') { text = 'All changes saved'; color = '#15803d' }
  else if (status === 'error') { text = `Not saved: ${message}`; color = '#b91c1c' }
  else if (message) text = message

  let pill = null
  if (floating) {
    if (status === 'saving' || status === 'pending') pill = { t: 'Saving…', bg: '#334155' }
    else if (status === 'saved' && showSaved) pill = { t: '✓ Saved to your account', bg: '#15803d' }
    else if (status === 'error') pill = { t: 'Not saved. Tap Retry in the bar below the header.', bg: '#b91c1c' }
  }

  if (!text && !pill) return null
  return (
    <>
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
      {pill && (
        <div aria-hidden="true" style={{
          position: 'fixed', top: 64, left: '50%', transform: 'translateX(-50%)', zIndex: 60,
          padding: '8px 16px', borderRadius: 999, fontSize: 13, fontWeight: 600, color: '#fff',
          background: pill.bg, boxShadow: '0 4px 14px rgba(0,0,0,0.25)', pointerEvents: 'none', maxWidth: '90vw', textAlign: 'center',
        }}>{pill.t}</div>
      )}
    </>
  )
}
