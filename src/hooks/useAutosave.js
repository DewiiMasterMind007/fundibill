import { useCallback, useEffect, useRef, useState } from 'react'

const DEBOUNCE_MS = 1200
const RETRY_MS = 8000

// Debounced, serialised autosave for a form.
//
//   snapshot     string that changes whenever anything saveable changes
//   baselineRef  ref holding the snapshot that is already stored (null = nothing stored yet)
//   enabled      false while autosave must not run (read-only, non-draft, damaged document, still loading)
//   save()       performs ONE save and resolves to
//                  undefined            -> saved
//                  { skipped: 'why' }   -> nothing could be saved yet (shown as a hint, not an error)
//                  { retry: true }      -> try again shortly (an explicit save is running)
//                or throws (shown as an error, retried automatically)
//
// Only one save runs at a time. A change made while a save is running is saved right after it.
// Pending changes are flushed when the form unmounts and when the tab is hidden or closed.
export default function useAutosave({ snapshot, baselineRef, enabled, save }) {
  const [status, setStatus] = useState('idle') // idle | pending | saving | saved | error
  const [message, setMessage] = useState('')

  const saveRef = useRef(save)
  saveRef.current = save
  const snapRef = useRef(snapshot)
  snapRef.current = snapshot
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const timer = useRef(null)
  const inFlight = useRef(null)
  const mounted = useRef(true)

  const setSafe = (s, m = '') => {
    if (!mounted.current) return
    setStatus(s)
    setMessage(m)
  }

  const isDirty = () => baselineRef.current !== snapRef.current

  const run = useCallback(async () => {
    clearTimeout(timer.current)
    while (inFlight.current) await inFlight.current
    if (!enabledRef.current || !isDirty()) return

    const snap = snapRef.current
    let saved = false
    const attempt = (async () => {
      setSafe('saving')
      try {
        const result = await saveRef.current()
        if (result?.skipped) { setSafe('idle', result.skipped); return }
        if (result?.retry) { timer.current = setTimeout(run, 600); return }
        baselineRef.current = snap
        saved = true
        setSafe(isDirty() ? 'pending' : 'saved')
      } catch (e) {
        setSafe('error', e?.message || 'Could not save')
        timer.current = setTimeout(run, RETRY_MS)
      }
    })()
    inFlight.current = attempt
    await attempt
    inFlight.current = null
    // Edits made while this save was running are saved right after it (not after a skip or error).
    if (saved && enabledRef.current && isDirty()) {
      clearTimeout(timer.current)
      timer.current = setTimeout(run, DEBOUNCE_MS)
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // A change was made: (re)start the debounce.
  useEffect(() => {
    if (!enabled || !isDirty()) return
    clearTimeout(timer.current)
    timer.current = null
    setSafe('pending')
    timer.current = setTimeout(() => { timer.current = null; run() }, DEBOUNCE_MS)
    return () => clearTimeout(timer.current)
  }, [snapshot, enabled]) // eslint-disable-line react-hooks/exhaustive-deps

  // Save immediately when the tab is hidden (switching apps on a phone) or closing.
  useEffect(() => {
    const flushNow = () => { if (enabledRef.current && isDirty()) run() }
    const onVis = () => { if (document.visibilityState === 'hidden') flushNow() }
    document.addEventListener('visibilitychange', onVis)
    window.addEventListener('pagehide', flushNow)
    return () => {
      document.removeEventListener('visibilitychange', onVis)
      window.removeEventListener('pagehide', flushNow)
    }
  }, [run])

  // Leaving the page (navigating to Quotes/Settings/etc.): flush what is pending.
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      clearTimeout(timer.current)
      if (enabledRef.current && isDirty()) run()
    }
  }, [run])

  // For explicit saves: stop the timer and wait for any save already running.
  const settle = useCallback(async () => {
    clearTimeout(timer.current)
    timer.current = null
    while (inFlight.current) await inFlight.current
  }, [])

  // Save now and wait (used by Back).
  const flush = useCallback(async () => { await run() }, [run])

  return { status, message, settle, flush, retry: run }
}
