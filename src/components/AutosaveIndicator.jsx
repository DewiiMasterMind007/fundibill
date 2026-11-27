export default function AutosaveIndicator({ status, message, onRetry, manualHint }) {
  let text = null
  let color = '#64748b'
  if (manualHint) text = manualHint
  else if (status === 'saving') text = 'Saving…'
  else if (status === 'pending') text = 'Unsaved changes — saving shortly…'
  else if (status === 'saved') { text = 'All changes saved'; color = '#15803d' }
  else if (status === 'error') { text = `Not saved: ${message}`; color = '#b91c1c' }
  else if (message) text = message
  if (!text) return null
  return (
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
  )
}
