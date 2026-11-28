import { useState, useEffect, useRef, useCallback } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { PdfPreviewModal } from '../pdf/PdfPreviewModal'
import { SendEmailModal } from '../components/SendEmailModal'
import { supabase } from '../lib/supabase'
import { useAuth } from '../context/AuthContext'
import { useTrialStatus } from '../context/TrialContext'
import { useRecurringNotif } from '../context/RecurringNotifContext'
import { useAppData } from '../context/AppDataContext'
import HelpButton from '../components/HelpButton'
import { generateReminderEmail, generatePaymentConfirmationEmail, fillMessageTemplate } from '../lib/emailTemplates'
import { sendEmail, arrayBufferToBase64 } from '../utils/sendEmail'
import { buildPdfBuffer } from '../lib/pdfBuffer'
import { sendPdfViaWhatsApp, buildInvoiceWhatsAppMessage } from '../lib/whatsapp'
import useIsMobile from '../hooks/useIsMobile'
import whatsappIcon from '../../public/whatsapp icon.png'
import RecordPaymentModal from '../components/RecordPaymentModal'
import { getPayments, getBalanceDue } from '../utils/payments'
import { getBankingDetails, createBankingSnapshot } from '../utils/bankingDetails'
import BankingDetailsSelector from '../components/BankingDetailsSelector'
import { getClientContacts } from '../utils/clientContacts'
import { saveDocument, loadDocument, normalizeItems, draftItems, findUnnamedPricedLines, computeTotals, checkIntegrity } from '../utils/documentSave'
import useAutosave from '../hooks/useAutosave'
import AutosaveIndicator from '../components/AutosaveIndicator'
import IntegrityBanner from '../components/IntegrityBanner'
import LineMoveButtons from '../components/LineMoveButtons'
import LineOrderNotice from '../components/LineOrderNotice'

// iOS/Android render date inputs at their own intrinsic size, ignoring width/height; this pins them to the
// size of the neighbouring fields and left-aligns/clips the formatted date. Mobile only (desktop is fine).
const DATE_FIX = { WebkitAppearance: 'none', appearance: 'none', display: 'block', minWidth: 0, maxWidth: '100%', textAlign: 'left', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', fontFamily: 'inherit', lineHeight: '20px' }
const READONLY_MSG = 'Your trial has ended. Upgrade to continue.'

// ─── Helpers ──────────────────────────────────────────────────────────────────

const fmt = (n) => {
  const num = Number(n) || 0
  return 'R\u00a0' + num.toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

const todayStr = () => new Date().toISOString().slice(0, 10)

const addDays = (dateStr, days) => {
  if (!dateStr) return ''
  const d = new Date(dateStr)
  if (isNaN(d.getTime())) return ''   // guard: invalid input → don't crash
  d.setDate(d.getDate() + days)
  return d.toISOString().slice(0, 10)
}

const calcNextSendDate = (dateStr, interval) => {
  if (!dateStr) return ''
  const d = new Date(dateStr)
  if (isNaN(d.getTime())) return ''
  if      (interval === 'daily')   d.setDate(d.getDate() + 1)
  else if (interval === 'weekly')  d.setDate(d.getDate() + 7)
  else if (interval === 'monthly') d.setMonth(d.getMonth() + 1)
  else if (interval === 'yearly')  d.setFullYear(d.getFullYear() + 1)
  return d.toISOString().slice(0, 10)
}

// ─── Confetti ─────────────────────────────────────────────────────────────────

const CONFETTI_COLORS = ['#0891b2', '#0d9488', '#16a34a', '#f59e0b', '#ec4899', '#8b5cf6', '#f97316']

function ConfettiExplosion({ onDone }) {
  const canvasRef = useRef(null)
  // Mirrors the latest onDone in a ref so the effect below never needs
  // onDone in its dependency array. Parent re-renders while the confetti is
  // showing (e.g. handleSaved's toast/editing/state updates) previously
  // created a new onDone closure each time, which — with onDone in the
  // deps array — cancelled and restarted the whole animation from scratch,
  // making a single burst look like it exploded 2-3 times.
  const onDoneRef = useRef(onDone)
  onDoneRef.current = onDone

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    canvas.width  = window.innerWidth
    canvas.height = window.innerHeight

    const particles = Array.from({ length: 160 }, () => ({
      x:    Math.random() * canvas.width,
      y:    Math.random() * canvas.height * 0.4 - canvas.height * 0.1,
      vx:   (Math.random() - 0.5) * 5,
      vy:   Math.random() * -6 - 2,
      w:    Math.random() * 10 + 5,
      h:    Math.random() * 6 + 3,
      rot:  Math.random() * Math.PI * 2,
      rotV: (Math.random() - 0.5) * 0.125,
      color: CONFETTI_COLORS[Math.floor(Math.random() * CONFETTI_COLORS.length)],
      alpha: 1,
    }))

    let frame
    let elapsed = 0
    const DURATION = 5600

    function tick() {
      elapsed += 16
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      const fade = Math.max(0, 1 - Math.pow(elapsed / DURATION, 2))

      for (const p of particles) {
        p.x  += p.vx
        p.vy += 0.175
        p.y  += p.vy
        p.rot += p.rotV
        p.alpha = fade

        ctx.save()
        ctx.globalAlpha = p.alpha
        ctx.translate(p.x, p.y)
        ctx.rotate(p.rot)
        ctx.fillStyle = p.color
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h)
        ctx.restore()
      }

      if (elapsed < DURATION) {
        frame = requestAnimationFrame(tick)
      } else {
        onDoneRef.current?.()
      }
    }

    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [])

  return (
    <canvas
      ref={canvasRef}
      style={{ position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 9999 }}
    />
  )
}

const STATUS_META = {
  draft:   { label: 'Draft',   bg: '#f1f5f9', color: '#475569' },
  sent:    { label: 'Sent',    bg: '#dbeafe', color: '#1d4ed8' },
  partial: { label: 'Partial', bg: '#fef3c7', color: '#b45309' },
  paid:    { label: 'Paid',    bg: '#dcfce7', color: '#15803d' },
  overdue: { label: 'Overdue', bg: '#fee2e2', color: '#dc2626' },
}

function StatusBadge({ status }) {
  const m = STATUS_META[status] || STATUS_META.draft
  return (
    <span style={{
      display: 'inline-block', padding: '3px 10px', borderRadius: 20,
      fontSize: 12, fontWeight: 600, background: m.bg, color: m.color,
    }}>{m.label}</span>
  )
}

// Two-line pill — a status/label word on top, a date underneath. Used for
// "Sent"/"Auto-Sent" (folds the old separate "Auto" badge into one pill,
// since two side-by-side pills overflowed the Status column) and for the
// Paid Date column, replacing what used to be plain wrapping text there.
function TwoLinePill({ line1, line2, bg, color }) {
  return (
    <span style={{
      display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-start',
      padding: '3px 10px', borderRadius: 10, lineHeight: 1.35,
      background: bg, color, whiteSpace: 'nowrap',
    }}>
      <span style={{ fontSize: 12, fontWeight: 600 }}>{line1}</span>
      <span style={{ fontSize: 10, fontWeight: 500, opacity: 0.85 }}>{line2}</span>
    </span>
  )
}

const isoDateOnly = (v) => v ? String(v).slice(0, 10) : null

// Status-column cell for an invoice row (list + mobile card). 'sent' status
// becomes a two-line "Sent"/date or "Auto-Sent"/date pill (auto_sent_at for
// auto-sent, the new sent_at column for a manual/app send); every other
// status is the plain single-line StatusBadge, unchanged.
function InvoiceStatusPill({ inv }) {
  if (inv.status === 'sent') {
    const isAuto = !!inv.auto_sent
    const dateStr = isoDateOnly(isAuto ? inv.auto_sent_at : inv.sent_at)
    if (dateStr) {
      return isAuto
        ? <TwoLinePill line1="Auto-Sent" line2={dateStr} bg="#e0f2fe" color="#0369a1" />
        : <TwoLinePill line1="Sent" line2={dateStr} bg={STATUS_META.sent.bg} color={STATUS_META.sent.color} />
    }
  }
  return <StatusBadge status={inv.status} />
}

// Paid Date column cell — was plain wrapping text, now a matching two-line pill.
function InvoicePaidDatePill({ inv }) {
  if (inv.status !== 'paid' || !inv.payment_date) return null
  return <TwoLinePill line1="Paid" line2={inv.payment_date} bg="#dcfce7" color="#15803d" />
}

// Small pill shown on list rows to cross-link a converted invoice back to its source quote.
function LinkPill({ label, onClick, title }) {
  return (
    <span
      onClick={e => { e.stopPropagation(); onClick() }}
      title={title}
      style={{
        display: 'inline-block', padding: '2px 8px', borderRadius: 20,
        fontSize: 11, fontWeight: 600, background: '#ede9fe', color: '#7c3aed',
        cursor: 'pointer', whiteSpace: 'nowrap', marginTop: 4,
      }}
      onMouseEnter={e => { e.currentTarget.style.background = '#ddd6fe' }}
      onMouseLeave={e => { e.currentTarget.style.background = '#ede9fe' }}
    >
      {label}
    </span>
  )
}

function UndoButton({ onClick, title }) {
  const isMobile  = useIsMobile()
  const [expanded, setExpanded] = useState(false)

  function handleClick() {
    if (!isMobile || expanded) {
      onClick()
      setExpanded(false)
    } else {
      setExpanded(true)
    }
  }

  return (
    <button
      onClick={handleClick}
      title={title}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: (!isMobile || expanded) ? 4 : 0,
        padding: '3px 9px', borderRadius: 20, fontSize: 12, fontWeight: 600,
        border: '1px solid #cbd5e1', background: expanded ? '#f1f5f9' : '#fff', color: '#64748b',
        cursor: 'pointer', fontFamily: 'inherit', transition: 'all 0.15s',
      }}
    >
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3 7v6h6" /><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13" />
      </svg>
      {(!isMobile || expanded) && 'Undo'}
    </button>
  )
}

function RevertConfirmModal({ message, onConfirm, onCancel, confirming }) {
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 3200 }}>
      <div style={{ background: '#fff', borderRadius: 14, padding: 28, width: 380, maxWidth: '92vw', boxShadow: '0 20px 60px rgba(0,0,0,0.18)' }}>
        <h3 style={{ margin: '0 0 10px', fontSize: 17, fontWeight: 700, color: '#0f172a' }}>Revert Status?</h3>
        <p style={{ color: '#64748b', fontSize: 14, marginBottom: 22 }}>{message}</p>
        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
          <button onClick={onCancel} disabled={confirming} style={{ padding: '9px 18px', borderRadius: 8, border: '1px solid #e2e8f0', background: '#fff', color: '#64748b', fontWeight: 600, fontSize: 14, cursor: confirming ? 'not-allowed' : 'pointer' }}>Cancel</button>
          <button onClick={onConfirm} disabled={confirming} style={{ padding: '9px 18px', borderRadius: 8, border: 'none', background: '#64748b', color: '#fff', fontWeight: 600, fontSize: 14, cursor: confirming ? 'not-allowed' : 'pointer', opacity: confirming ? 0.7 : 1 }}>
            {confirming ? 'Reverting…' : 'Confirm'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── Mobile Invoice Card ──────────────────────────────────────────────────────

function MobileInvoiceCard({ inv, onSelect, onOpenReminder, onRecordPayment, onDelete, isReadOnly, selected, onToggleSelect }) {
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef(null)
  const navigate = useNavigate()
  const isOverdueBell = inv.status !== 'paid' && inv.status !== 'draft' && inv.due_date && inv.due_date < todayStr()

  useEffect(() => {
    const fn = (e) => { if (menuRef.current && !menuRef.current.contains(e.target)) setMenuOpen(false) }
    document.addEventListener('mousedown', fn)
    return () => document.removeEventListener('mousedown', fn)
  }, [])

  const menuItems = [
    { label: 'View / Edit',  fn: () => { setMenuOpen(false); onSelect(inv) } },
    !isReadOnly && inv.status !== 'paid' && { label: 'Record Payment',  fn: () => { setMenuOpen(false); onRecordPayment(inv) } },
    { label: 'Send Invoice',  fn: () => { setMenuOpen(false); onSelect(inv) } },
    { label: 'Download PDF',  fn: () => { setMenuOpen(false); onSelect(inv) } },
    !isReadOnly && { label: 'Delete', fn: () => { setMenuOpen(false); onDelete(inv) }, danger: true },
  ].filter(Boolean)

  return (
    <div
      onClick={() => onSelect(inv)}
      style={{
        background: '#fff', borderRadius: 8,
        boxShadow: '0 1px 4px rgba(0,0,0,0.07)',
        border: '1px solid #f1f5f9',
        padding: 16, marginBottom: 10,
        position: 'relative', cursor: 'pointer',
      }}
    >
      {/* ── Top row: invoice # + bell + three-dot menu ── */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <input
            type="checkbox"
            checked={!!selected}
            onClick={e => e.stopPropagation()}
            onChange={() => onToggleSelect(inv.id)}
            style={{ width: 16, height: 16, accentColor: '#14b8a6', cursor: 'pointer' }}
          />
          <span style={{ fontSize: 14, fontWeight: 700, color: '#0f172a' }}>{inv.invoice_number}</span>
          {isOverdueBell && (
            <span
              onClick={e => { e.stopPropagation(); onOpenReminder(inv) }}
              title="Send payment reminder"
              style={{ fontSize: 14, color: '#d97706', cursor: 'pointer', lineHeight: 1 }}
            >🔔</span>
          )}
        </div>

        {/* Three-dot menu */}
        <div ref={menuRef} style={{ position: 'relative' }} onClick={e => e.stopPropagation()}>
          <button
            onClick={e => { e.stopPropagation(); setMenuOpen(o => !o) }}
            aria-label="More actions"
            style={{
              background: 'none', border: 'none', cursor: 'pointer',
              padding: '4px 8px', borderRadius: 6,
              color: '#94a3b8', fontSize: 20, lineHeight: 1,
              letterSpacing: 2,
            }}
          >···</button>

          {menuOpen && (
            <div style={{
              position: 'absolute', right: 0, top: '100%', zIndex: 200,
              background: '#fff', borderRadius: 10,
              boxShadow: '0 4px 24px rgba(0,0,0,0.14)',
              border: '1px solid #e2e8f0',
              minWidth: 168, overflow: 'hidden', marginTop: 4,
            }}>
              {menuItems.map(item => (
                <button
                  key={item.label}
                  onClick={item.fn}
                  style={{
                    display: 'block', width: '100%',
                    padding: '12px 16px',
                    background: 'none', border: 'none',
                    cursor: 'pointer', textAlign: 'left',
                    fontSize: 14, fontWeight: 500,
                    color: item.danger ? '#dc2626' : '#0f172a',
                    fontFamily: 'inherit',
                  }}
                  onMouseEnter={e => { e.currentTarget.style.background = item.danger ? '#fef2f2' : '#f8fafc' }}
                  onMouseLeave={e => { e.currentTarget.style.background = 'none' }}
                >{item.label}</button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* ── Client name ── */}
      <div style={{ fontSize: 13, color: '#64748b', marginBottom: 8 }}>
        {inv.client_name || inv.client_company || '—'}
      </div>

      {/* ── Amount + due date ── */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
        {inv.status === 'partial' ? (
          <div>
            <span style={{ fontSize: 15, fontWeight: 700, color: '#b45309', display: 'block' }}>{fmt(getBalanceDue(inv))} due</span>
            <span style={{ fontSize: 11, color: '#94a3b8' }}>of {fmt(inv.total)}</span>
          </div>
        ) : (
          <span style={{ fontSize: 15, fontWeight: 700, color: 'var(--primary, #14b8a6)' }}>{fmt(inv.total)}</span>
        )}
        {inv.due_date && (
          <span style={{ fontSize: 12, color: '#94a3b8' }}>Due {inv.due_date}</span>
        )}
      </div>

      {/* ── Status badge + linked quote pill ── */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <InvoiceStatusPill inv={inv} />
          {inv.from_estimate && (
            <LinkPill
              label={`from ${inv.from_estimate.estimate_number}`}
              title={`View quote ${inv.from_estimate.estimate_number}`}
              onClick={() => navigate('/estimates', { state: { openId: inv.from_estimate.id } })}
            />
          )}
        </div>
        <InvoicePaidDatePill inv={inv} />
      </div>
    </div>
  )
}

// ─── Toast ────────────────────────────────────────────────────────────────────

function Toast({ message, type = 'success', onDone }) {
  useEffect(() => {
    const t = setTimeout(onDone, 2800)
    return () => clearTimeout(t)
  }, [onDone])
  const bg = type === 'error' ? '#ef4444' : '#10b981'
  return (
    <div style={{
      position: 'fixed', bottom: 28, left: '50%', transform: 'translateX(-50%)',
      background: bg, color: '#fff', padding: '11px 22px', borderRadius: 10,
      fontWeight: 600, fontSize: 14, boxShadow: '0 4px 20px rgba(0,0,0,0.18)',
      zIndex: 9999, animation: 'fadeSlideUp 0.25s ease',
    }}>{message}</div>
  )
}

// ─── Add Client Modal ─────────────────────────────────────────────────────────

function AddClientModal({ onClose, onCreated }) {
  const { user } = useAuth()
  const [form, setForm] = useState({ company_name: '', email: '', phone: '' })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  async function handleSave() {
    if (!form.company_name.trim()) { setError('Name / Company is required.'); return }
    setSaving(true)
    try {
      const bizName = form.company_name.trim()
      const { data, error: err } = await supabase
        .from('clients')
        .insert({
          name: bizName,
          company_name: bizName,
          email: form.email.trim() || null,
          phone: form.phone.trim() || null,
          user_id: user.id,
        })
        .select()
        .single()
      setSaving(false)
      if (err) setError(err.message)
      else onCreated(data)
    } catch (e) { setSaving(false); setError(e.message) }
  }

  const inp = (field) => ({
    value: form[field],
    onChange: e => setForm(p => ({ ...p, [field]: e.target.value })),
    style: { width: '100%', padding: '9px 12px', borderRadius: 8, fontSize: 14, border: '1px solid #e2e8f0', background: '#f8fafc', color: '#0f172a', outline: 'none', boxSizing: 'border-box' },
  })

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 3000 }}
      onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div style={{ background: '#fff', borderRadius: 14, padding: 28, width: 400, boxShadow: '0 20px 60px rgba(0,0,0,0.18)' }}>
        <h3 style={{ margin: '0 0 18px', fontSize: 17, fontWeight: 700, color: '#0f172a' }}>New Client</h3>
        {error && <p style={{ color: '#dc2626', fontSize: 13, marginBottom: 12 }}>{error}</p>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div><label style={{ fontSize: 12, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 5 }}>Name / Company *</label><input {...inp('company_name')} placeholder="Client or company name" /></div>
          <div><label style={{ fontSize: 12, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 5 }}>Email</label><input {...inp('email')} type="email" placeholder="email@example.com" /></div>
          <div><label style={{ fontSize: 12, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 5 }}>Phone</label><input {...inp('phone')} placeholder="+27 ..." /></div>
        </div>
        <div style={{ display: 'flex', gap: 10, marginTop: 22, justifyContent: 'flex-end' }}>
          <button onClick={onClose} style={{ padding: '9px 18px', borderRadius: 8, border: '1px solid #e2e8f0', background: '#fff', color: '#64748b', fontWeight: 600, fontSize: 14, cursor: 'pointer' }}>Cancel</button>
          <button onClick={handleSave} disabled={saving} style={{ padding: '9px 18px', borderRadius: 8, border: 'none', background: '#14b8a6', color: '#fff', fontWeight: 600, fontSize: 14, cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.7 : 1 }}>{saving ? 'Saving…' : 'Create Client'}</button>
        </div>
      </div>
    </div>
  )
}

// ─── Client Selector ──────────────────────────────────────────────────────────

function ClientSelector({ clients, value, onChange, onAddNewClient }) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const ref = useRef(null)

  const selected = clients.find(c => c.id === value)
  // Archived clients never show up to be newly picked, but if one is
  // already selected (e.g. editing an old invoice created before they were
  // archived), keep them visible so the field doesn't go blank.
  const selectableClients = clients.filter(c => !c.is_archived || c.id === value)
  const filtered = query.trim()
    ? selectableClients.filter(c => (c.name || '').toLowerCase().includes(query.toLowerCase()) || (c.company_name || '').toLowerCase().includes(query.toLowerCase()))
    : selectableClients

  useEffect(() => {
    const fn = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', fn)
    return () => document.removeEventListener('mousedown', fn)
  }, [])

  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <div onClick={() => { setOpen(o => !o); setQuery('') }}
        style={{ padding: '9px 12px', borderRadius: 8, border: '1px solid #e2e8f0', background: '#f8fafc', color: selected ? '#0f172a' : '#94a3b8', fontSize: 14, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'space-between', userSelect: 'none', minHeight: 40 }}>
        <span>{selected ? (selected.company_name || selected.name) : 'Select client…'}</span>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" strokeWidth="2"><path d="M6 9l6 6 6-6"/></svg>
      </div>
      {open && (
        <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 200, background: '#fff', border: '1px solid #e2e8f0', borderRadius: 10, boxShadow: '0 8px 30px rgba(0,0,0,0.12)', marginTop: 4, overflow: 'hidden' }}>
          <div style={{ padding: '8px 10px', borderBottom: '1px solid #f1f5f9' }}>
            <input autoFocus value={query} onChange={e => setQuery(e.target.value)} placeholder="Search clients…"
              style={{ width: '100%', padding: '7px 10px', borderRadius: 7, fontSize: 13, border: '1px solid #e2e8f0', background: '#f8fafc', color: '#0f172a', outline: 'none', boxSizing: 'border-box' }} />
          </div>
          <div style={{ maxHeight: 220, overflowY: 'auto' }}>
            {filtered.map(c => (
              <div key={c.id} onMouseDown={() => { onChange(c.id); setOpen(false) }}
                style={{ padding: '10px 14px', cursor: 'pointer', fontSize: 14, color: '#0f172a', background: value === c.id ? '#f0fdfa' : '#fff' }}
                onMouseEnter={e => e.currentTarget.style.background = '#f8fafc'}
                onMouseLeave={e => e.currentTarget.style.background = value === c.id ? '#f0fdfa' : '#fff'}>
                <div style={{ fontWeight: 600 }}>{c.name}</div>
                {c.company_name && <div style={{ fontSize: 12, color: '#94a3b8' }}>{c.company_name}</div>}
              </div>
            ))}
            {filtered.length === 0 && <div style={{ padding: '10px 14px', fontSize: 13, color: '#94a3b8' }}>No clients found</div>}
          </div>
          <div onMouseDown={() => { setOpen(false); onAddNewClient() }}
            style={{ padding: '10px 14px', borderTop: '1px solid #f1f5f9', cursor: 'pointer', fontSize: 13, fontWeight: 600, color: '#14b8a6' }}
            onMouseEnter={e => e.currentTarget.style.background = '#f0fdfa'}
            onMouseLeave={e => e.currentTarget.style.background = '#fff'}>
            + Add New Client
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Autocomplete Input ───────────────────────────────────────────────────────

function AutocompleteInput({ value, onChange, catalog, placeholder }) {
  const [focused, setFocused] = useState(false)
  const ref = useRef(null)

  // value can be null for a line item whose item_name was never set in the DB
  // (e.g. imported data) — crashed the whole page on render (blank screen)
  // before this guard, since it ran unconditionally on every render.
  const safeValue = value || ''
  const suggestions = safeValue.trim()
    ? catalog.filter(i => i.name.toLowerCase().startsWith(safeValue.toLowerCase())).slice(0, 8)
    : []

  return (
    <div ref={ref} style={{ position: 'relative', flex: 1 }}>
      <input value={safeValue} onChange={e => onChange(e.target.value, null)}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        placeholder={placeholder}
        style={{ width: '100%', padding: '7px 10px', borderRadius: 7, fontSize: 13, border: '1px solid #e2e8f0', background: '#f8fafc', color: '#0f172a', outline: 'none', boxSizing: 'border-box' }} />
      {focused && suggestions.length > 0 && (
        <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 300, background: '#fff', border: '1px solid #e2e8f0', borderRadius: 9, boxShadow: '0 8px 24px rgba(0,0,0,0.1)', marginTop: 3, overflow: 'hidden' }}>
          {suggestions.map(item => (
            <div key={item.id} onMouseDown={() => onChange(item.name, item)}
              style={{ padding: '9px 12px', cursor: 'pointer', fontSize: 13, color: '#0f172a' }}
              onMouseEnter={e => e.currentTarget.style.background = '#f0fdfa'}
              onMouseLeave={e => e.currentTarget.style.background = '#fff'}>
              <div style={{ fontWeight: 600 }}>{item.name}</div>
              {item.description && <div style={{ fontSize: 12, color: '#94a3b8', marginTop: 1 }}>{item.description}</div>}
              <div style={{ fontSize: 12, color: '#14b8a6', marginTop: 1 }}>{fmt(item.unit_price)}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ─── Payment Method Modal ─────────────────────────────────────────────────────

const DEFAULT_METHODS = ['Cash', 'EFT / Bank Transfer', 'Credit Card', 'Debit Card']

function PaymentMethodModal({ methods, defaultMethod, onConfirm, onCancel }) {
  const [selected, setSelected] = useState(defaultMethod || methods[0] || '')
  return (
    <div style={{
      position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.5)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 3000,
    }} onMouseDown={e => e.target === e.currentTarget && onCancel()}>
      <div style={{ background: '#fff', borderRadius: 14, padding: 28, width: 360, boxShadow: '0 20px 60px rgba(0,0,0,0.2)' }}>
        <h3 style={{ margin: '0 0 6px', fontSize: 17, fontWeight: 700, color: '#0f172a' }}>Mark as Paid</h3>
        <p style={{ margin: '0 0 20px', fontSize: 13, color: '#64748b' }}>Select the payment method used.</p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 24 }}>
          {methods.map(m => (
            <label key={m} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', borderRadius: 8, border: `1.5px solid ${selected === m ? '#14b8a6' : '#e2e8f0'}`, background: selected === m ? '#f0fdfa' : '#fff', cursor: 'pointer', fontSize: 14, fontWeight: 500, color: '#0f172a' }}>
              <input type="radio" name="payMethod" value={m} checked={selected === m} onChange={() => setSelected(m)} style={{ accentColor: '#14b8a6' }} />
              {m}
            </label>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
          <button onClick={onCancel} style={{ padding: '9px 18px', borderRadius: 8, border: '1px solid #e2e8f0', background: '#fff', color: '#64748b', fontWeight: 600, fontSize: 14, cursor: 'pointer' }}>Cancel</button>
          <button onClick={() => onConfirm(selected)} style={{ padding: '9px 22px', borderRadius: 8, border: 'none', background: '#15803d', color: '#fff', fontWeight: 600, fontSize: 14, cursor: 'pointer' }}>Confirm Payment</button>
        </div>
      </div>
    </div>
  )
}

// ─── Mark as Paid — Thank You Email Modal ─────────────────────────────────────

function MarkAsPaidEmailModal({ invoiceNumber, amount, clientName, clientEmail, businessName, saving, onConfirm, onCancel }) {
  const hasEmail = !!(clientEmail && clientEmail.trim())

  const buildDefaultMessage = () => [
    `Dear ${clientName || 'Valued Client'},`,
    '',
    `Thank you for your payment of ${fmt(amount)} for invoice ${invoiceNumber}.`,
    '',
    'Your payment has been received and your invoice has been marked as paid.',
    '',
    'Thank you for your business — we look forward to working with you again.',
    '',
    'Kind regards,',
    businessName || '',
  ].join('\n')

  const [sendEmailFlag, setSendEmailFlag] = useState(hasEmail)
  const [to,      setTo]      = useState(clientEmail || '')
  const [subject, setSubject] = useState(`Payment Received - Invoice ${invoiceNumber}`)
  const [message, setMessage] = useState(buildDefaultMessage)
  const [paymentDate, setPaymentDate] = useState(todayStr())

  // Escape key
  useEffect(() => {
    const fn = e => { if (e.key === 'Escape' && !saving) onCancel() }
    window.addEventListener('keydown', fn)
    return () => window.removeEventListener('keydown', fn)
  }, [saving, onCancel])

  const iStyle = {
    width: '100%', padding: '9px 12px', borderRadius: 8, fontSize: 14,
    border: '1px solid #e2e8f0', background: '#f8fafc', color: '#0f172a',
    outline: 'none', boxSizing: 'border-box', fontFamily: 'inherit',
  }

  return (
    <div style={{
      position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.5)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 3100,
    }} onMouseDown={e => e.target === e.currentTarget && !saving && onCancel()}>
      <div style={{
        background: '#fff', borderRadius: 14, width: 520, maxWidth: '92vw',
        boxShadow: '0 20px 60px rgba(0,0,0,0.2)',
        display: 'flex', flexDirection: 'column', maxHeight: '88vh',
      }}>
        {/* Header */}
        <div style={{ padding: '16px 22px', borderBottom: '1px solid #e2e8f0', flexShrink: 0 }}>
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: '#0f172a' }}>Mark Invoice as Paid</h2>
        </div>

        {/* Body */}
        <div style={{ padding: 22, display: 'flex', flexDirection: 'column', gap: 14, overflowY: 'auto', flex: 1 }}>
          <p style={{ margin: 0, fontSize: 14, color: '#334155', lineHeight: 1.6 }}>
            Mark invoice <strong>{invoiceNumber}</strong> for <strong>{clientName || 'this client'}</strong> as paid?
          </p>

          <div style={{ maxWidth: 220 }}>
            <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#64748b', marginBottom: 5 }}>Payment Date</label>
            <input value={paymentDate} onChange={e => setPaymentDate(e.target.value)} type="date" style={iStyle} />
          </div>

          {hasEmail && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 9, fontSize: 13, fontWeight: 500, color: '#0f172a', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={sendEmailFlag}
                onChange={e => setSendEmailFlag(e.target.checked)}
                style={{ accentColor: '#14b8a6', width: 16, height: 16 }}
              />
              Send payment confirmation email to {clientEmail}
            </label>
          )}

          {hasEmail && sendEmailFlag && (
            <>
              <div>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#64748b', marginBottom: 5 }}>To</label>
                <input value={to} onChange={e => setTo(e.target.value)} type="email" placeholder="client@example.com" style={iStyle} />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#64748b', marginBottom: 5 }}>Subject</label>
                <input value={subject} onChange={e => setSubject(e.target.value)} style={iStyle} />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#64748b', marginBottom: 5 }}>Message</label>
                <textarea value={message} onChange={e => setMessage(e.target.value)} rows={9}
                  style={{ ...iStyle, resize: 'vertical', lineHeight: 1.6 }} />
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div style={{ padding: '14px 22px', borderTop: '1px solid #e2e8f0', display: 'flex', gap: 10, justifyContent: 'flex-end', flexShrink: 0 }}>
          <button onClick={onCancel} disabled={saving}
            style={{ padding: '9px 18px', borderRadius: 8, border: '1px solid #e2e8f0', background: '#fff', color: '#64748b', fontWeight: 600, fontSize: 14, cursor: saving ? 'not-allowed' : 'pointer' }}>
            Cancel
          </button>
          <button
            onClick={() => onConfirm({ sendEmail: hasEmail && sendEmailFlag, to: to.trim(), subject: subject.trim(), message: message.trim(), paymentDate })}
            disabled={saving}
            style={{ padding: '9px 22px', borderRadius: 8, border: 'none', background: '#16a34a', color: '#fff', fontWeight: 600, fontSize: 14, cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.7 : 1 }}>
            {saving ? 'Marking…' : 'Mark as Paid'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── Invoice Form ─────────────────────────────────────────────────────────────

const newLine = () => ({ _key: Math.random().toString(36).slice(2), item_name: '', description: '', quantity: 1, unit_price: '', _catalogId: null })

function InvoiceForm({ invoice, clients, catalog, settings, onBack, onSaved, onDeleted, isReadOnly }) {
  const { user } = useAuth()
  const { dismissNotification } = useRecurringNotif()
  const { refreshClients, refreshCatalog } = useAppData()
  const navigate = useNavigate()
  const isNew = !invoice

  const payTermsDays = settings?.payment_terms_days ?? 7

  const [form, setForm] = useState(() => {
    const issueDate    = invoice?.issue_date || todayStr()
    const termsDays    = settings?.payment_terms_days ?? 7
    return {
      invoice_number: invoice?.invoice_number || '',
      client_id:      invoice?.client_id || '',
      issue_date:     issueDate,
      due_date:       invoice?.due_date || addDays(issueDate, termsDays),
      notes:           invoice?.notes || '',
      vat_enabled:     invoice?.vat_enabled ?? false,
      amount_paid:     invoice?.amount_paid ?? 0,
      status:          invoice?.status || 'draft',
      payment_date:    invoice?.payment_date || '',
      previous_status: invoice?.previous_status || null,
      discount_value:  invoice?.discount_value ?? 0,
      discount_type:   invoice?.discount_type || settings?.discount_type || 'percent',
    }
  })

  const [lineItems, setLineItems] = useState(() =>
    invoice?.items?.length
      ? invoice.items.map(i => ({ _key: Math.random().toString(36).slice(2), ...i }))
      : [newLine()]
  )

  const [saving, setSaving]           = useState(false)
  const [markingPaid, setMarkingPaid] = useState(false)
  const [errors, setErrors]           = useState({})
  const [showAddClient, setShowAddClient]   = useState(false)
  const [extraClients, setExtraClients]     = useState([])
  const [confirmDelete, setConfirmDelete]   = useState(false)
  const [deleting, setDeleting]             = useState(false)
  const [showPayModal, setShowPayModal]     = useState(false)
  const [showEmailModal, setShowEmailModal] = useState(false)
  const [pendingPaymentMethod, setPendingPaymentMethod] = useState(null)
  const [showMarkPaidEmailModal, setShowMarkPaidEmailModal] = useState(false)
  const [sendingPaymentEmail, setSendingPaymentEmail] = useState(false)
  // Record Payment (partial payments)
  const [showRecordPaymentModal, setShowRecordPaymentModal] = useState(false)
  const [showThankYouEmailModal, setShowThankYouEmailModal] = useState(false)
  const [sendingThankYouEmail, setSendingThankYouEmail] = useState(false)
  const [invoicePayments, setInvoicePayments] = useState([])
  const [undoTarget, setUndoTarget] = useState(null) // 'paid' | 'sent' | null
  const [undoing, setUndoing] = useState(false)
  const [waLoading, setWaLoading] = useState(false)
  const [waToast, setWaToast] = useState(null)
  const [sourceEstimate,    setSourceEstimate]    = useState(null) // { id, estimate_number, previous_status }
  const [undoConvert,       setUndoConvert]       = useState(false)
  const [undoingConvert,    setUndoingConvert]    = useState(false)
  const [showConfetti,      setShowConfetti]      = useState(false)
  const [showShareDialog,   setShowShareDialog]   = useState(false)
  const shareDialogRef = useRef(null)

  // Tracks the current invoice ID including after an autosave-on-new
  const currentInvoiceIdRef = useRef(invoice?.id)
  // Fresh-from-database copy set only by prepareForSend(); every PDF / email /
  // WhatsApp output is built from this, never from form state.
  const [verifiedDoc, setVerifiedDoc] = useState(null)
  const savedSnapshotRef = useRef(null)

  const integrity = invoice?.id ? checkIntegrity(invoice, invoice.items) : { ok: true }
  const sendBlocked = !integrity.ok

  const selectedClient = [...clients, ...extraClients].find(c => c.id === form.client_id)

  // Generate next invoice number for new invoices.
  // Uses the cached profile from AppDataContext — no extra Supabase call needed.
  useEffect(() => {
    if (!isNew || form.invoice_number) return
    async function genNumber() {
      const { data: existing } = await supabase
        .from('invoices').select('invoice_number').eq('user_id', user.id)
      const prefix = settings?.invoice_prefix || 'INV-'
      const start  = settings?.starting_invoice_number || 1
      const rows   = existing ?? []

      // Build a Set of all numbers already in the database so we can skip them
      const usedSet = new Set(rows.map(inv => inv.invoice_number))

      // Find the highest trailing number across all existing invoices
      const maxNum = rows.reduce((max, inv) => {
        const match = (inv.invoice_number || '').match(/(\d+)$/)
        return match ? Math.max(max, parseInt(match[1], 10)) : max
      }, 0)

      // Walk forward from max+1 until we find a number not yet in the database
      let seq = maxNum > 0 ? maxNum + 1 : start
      let candidate = `${prefix}${String(seq).padStart(4, '0')}`
      while (usedSet.has(candidate)) {
        seq++
        candidate = `${prefix}${String(seq).padStart(4, '0')}`
      }

      setForm(p => ({ ...p, invoice_number: candidate }))
    }
    genNumber()
  }, [])

  // Sync status and amount_paid when the invoice prop updates (e.g. after mark-as-sent/paid)
  useEffect(() => {
    if (invoice) {
      setForm(p => ({
        ...p,
        status:          invoice.status,
        amount_paid:     invoice.amount_paid ?? 0,
        payment_date:    invoice.payment_date || '',
        previous_status: invoice.previous_status || null,
      }))
    }
  }, [invoice?.status, invoice?.amount_paid, invoice?.payment_date, invoice?.previous_status])

  useEffect(() => { currentInvoiceIdRef.current = invoice?.id }, [invoice?.id])

  // Close share dialog when clicking outside
  useEffect(() => {
    if (!showShareDialog) return
    function onMouseDown(e) {
      if (shareDialogRef.current && !shareDialogRef.current.contains(e.target)) {
        setShowShareDialog(false)
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [showShareDialog])

  // Reverse-lookup: find the estimate this invoice was converted from (if any)
  useEffect(() => {
    if (isNew || !invoice?.id) return
    let cancelled = false
    supabase
      .from('estimates')
      .select('id, estimate_number, previous_status')
      .eq('converted_invoice_id', invoice.id)
      .maybeSingle()
      .then(({ data }) => {
        if (!cancelled) setSourceEstimate(data ?? null)
      })
    return () => { cancelled = true }
  }, [isNew, invoice?.id])

  // Payment history (partial payments feature)
  const reloadInvoicePayments = useCallback(async () => {
    if (isNew || !invoice?.id) { setInvoicePayments([]); return }
    try {
      const data = await getPayments(supabase, invoice.id)
      setInvoicePayments(data)
    } catch (_) {
      // Non-fatal — payment history is supplementary display only.
    }
  }, [isNew, invoice?.id])

  useEffect(() => { reloadInvoicePayments() }, [reloadInvoicePayments])

  // Banking details selector (multiple-accounts feature)
  const [bankingList, setBankingList] = useState([])
  const [bankingDetailId, setBankingDetailId] = useState(null)
  const [bankingLoaded, setBankingLoaded] = useState(false)
  const [showBankingDetails, setShowBankingDetails] = useState(invoice?.show_banking_details ?? true)
  function toggleShowBankingDetails(checked) {
    setShowBankingDetails(checked)
    if (checked) {
      const fallback = bankingList.find(b => b.is_default) || bankingList[0]
      setBankingDetailId(fallback?.id || null)
    }
  }
  const bankingSnapshot = showBankingDetails ? createBankingSnapshot(bankingList.find(b => b.id === bankingDetailId)) : null
  useEffect(() => {
    if (!user?.id) return
    let cancelled = false
    getBankingDetails(supabase, user.id).then(list => {
      if (cancelled) return
      setBankingList(list)
      const snap = invoice?.banking_details_snapshot
      const matched = snap && list.find(b => b.account_number === snap.account_number && b.bank_name === snap.bank_name)
      const fallback = list.find(b => b.is_default) || list[0]
      setBankingDetailId((matched || fallback)?.id || null)
      setBankingLoaded(true)
    }).catch(() => { if (!cancelled) setBankingLoaded(true) })
    return () => { cancelled = true }
  }, [user?.id])

  // Baseline for dirty-tracking on an existing invoice, taken once the async
  // form inputs (banking account) have settled so an untouched invoice isn't re-saved.
  useEffect(() => {
    if (invoice?.id && bankingLoaded && savedSnapshotRef.current === null) savedSnapshotRef.current = currentSnapshot()
  }, [bankingLoaded]) // eslint-disable-line react-hooks/exhaustive-deps

  // Additional client contacts — offered as opt-in "Also send to:" choices
  const [clientContacts, setClientContacts] = useState([])
  const selectedClientId = form.client_id
  useEffect(() => {
    if (!selectedClientId) { setClientContacts([]); return }
    let cancelled = false
    getClientContacts(supabase, selectedClientId).then(list => {
      if (cancelled) return
      setClientContacts(list)
    }).catch(() => { if (!cancelled) setClientContacts([]) })
    return () => { cancelled = true }
  }, [selectedClientId])

  // VAT-inclusive: unit_price is the price the client pays (VAT already inside).
  // Totals are computed from exactly the lines that get saved (named lines only).
  const discountsOn   = !!settings?.discounts_enabled
  const discountValue = discountsOn ? (Number(form.discount_value) || 0) : 0
  const { gross: grossTotal, total, subtotal, vatAmount } = computeTotals(draftItems(lineItems), {
    vatEnabled: form.vat_enabled, discountsOn, discountType: form.discount_type, discountValue,
  })
  const discountAmt     = discountsOn
    ? (form.discount_type === 'percent' ? grossTotal * (discountValue / 100) : discountValue)
    : 0
  const discountedTotal = total
  const balanceDue = Math.max(0, total - (Number(form.amount_paid) || 0))

  function setField(k, v) {
    setForm(p => {
      const next = { ...p, [k]: v }
      // Auto-update due_date when issue_date changes (new invoices only).
      // Only apply when addDays returns a valid date — the input may be empty
      // mid-edit (e.g. while the user is navigating the date picker).
      if (k === 'issue_date' && isNew) {
        const newDue = addDays(v, payTermsDays)
        if (newDue) next.due_date = newDue
      }
      return next
    })
  }

  function updateLine(key, field, value) {
    setLineItems(prev => prev.map(li => li._key !== key ? li : { ...li, [field]: value }))
  }

  function selectCatalogItem(key, item) {
    setLineItems(prev => prev.map(li => li._key !== key ? li : {
      ...li, item_name: item.name, description: item.description || '', unit_price: item.unit_price, _catalogId: item.id,
    }))
  }

  async function handleDescriptionBlur(key, value) {
    const li = lineItems.find(l => l._key === key)
    if (!li?._catalogId) return
    await supabase.from('items').update({ description: value || null }).eq('id', li._catalogId).eq('user_id', user.id)
  }

  function addLine()         { setLineItems(p => [...p, newLine()]) }
  function removeLine(key)   { setLineItems(p => p.filter(li => li._key !== key)) }
  function moveLine(key, dir) {
    setLineItems(p => {
      const i = p.findIndex(l => l._key === key)
      const j = i + dir
      if (i < 0 || j < 0 || j >= p.length) return p
      const n = [...p]
      ;[n[i], n[j]] = [n[j], n[i]]
      return n
    })
  }

  function validate() {
    const errs = {}
    if (!form.client_id)  errs.client_id  = 'Select a client.'
    if (!form.issue_date) errs.issue_date  = 'Required.'
    if (!form.due_date)   errs.due_date    = 'Required.'
    if (!lineItems.some(li => (li.item_name || '').trim())) errs.items = 'Add at least one line item.'
    else if (findUnnamedPricedLines(lineItems).length > 0) errs.items = 'Some lines have a price or description but no item name. Name them or remove them — unnamed lines are not saved.'
    return errs
  }

  function currentSnapshot() {
    return JSON.stringify({
      f: [form.invoice_number, form.client_id, form.issue_date, form.due_date, form.notes, form.vat_enabled, form.discount_value, form.discount_type],
      l: draftItems(lineItems),
      b: [bankingDetailId, showBankingDetails],
    })
  }

  // ── Autosave (drafts) ───────────────────────────────────────────────────────
  // Every pause in typing stores the invoice on the server, so it is never lost and is
  // identical on every device. Every status autosaves (draft, sent, paid...); status and payment
  // fields are never written by autosave.
  const busyRef = useRef(false)
  const lastSavedNumberRef = useRef(invoice?.invoice_number || null)
  const autosaveEnabled = !isReadOnly && integrity.ok && bankingLoaded
  const snapshot = currentSnapshot()

  async function autosaveDraft() {
    if (busyRef.current) return { retry: true }
    const items = draftItems(lineItems)
    if (!form.client_id) return { skipped: 'Choose a client and add a line item to start saving this invoice automatically.' }
    if (items.length === 0) return { skipped: 'Add a line item to start saving this invoice automatically.' }
    if (!form.invoice_number || !form.issue_date || !form.due_date) return { skipped: 'Fill in the invoice number and dates to start saving automatically.' }

    const knownId = currentInvoiceIdRef.current || invoice?.id || null
    if (!knownId || form.invoice_number !== lastSavedNumberRef.current) {
      const { data: clash, error: clashErr } = await supabase
        .from('invoices').select('id').eq('user_id', user.id).eq('invoice_number', form.invoice_number).limit(1)
      if (clashErr) throw new Error(clashErr.message)
      if (clash?.[0]?.id && clash[0].id !== knownId) {
        throw new Error(`Invoice number ${form.invoice_number} is already in use. Change the number to keep saving.`)
      }
    }
    const header = buildHeader()
    if (knownId) {
      // Autosave never touches status or payment fields, so a send, payment or approval
      // made on another device is never overwritten by this save.
      delete header.status; delete header.amount_paid; delete header.previous_status
    }
    const saved = await saveDocument(supabase, 'invoice', { id: knownId, userId: user.id, header, items })
    currentInvoiceIdRef.current = saved.id
    lastSavedNumberRef.current = form.invoice_number
  }

  const autosave = useAutosave({ snapshot, baselineRef: savedSnapshotRef, enabled: autosaveEnabled, save: autosaveDraft })

  const manualDirty = !isReadOnly && !autosaveEnabled && !!invoice?.id && savedSnapshotRef.current !== null && savedSnapshotRef.current !== snapshot
  useEffect(() => {
    if (!manualDirty) return
    const warn = e => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [manualDirty])

  async function goBack() {
    await autosave.flush()
    onBack()
  }

  function buildHeader(overrideStatus) {
    // If the invoice was marked overdue but the due date has since been
    // edited to today or later, revert the status back to 'sent' — otherwise
    // it stays stuck on 'overdue' forever since the auto-overdue check only
    // ever sets the status TO overdue, never away from it.
    let nextStatus = overrideStatus || form.status
    if (!overrideStatus && nextStatus === 'overdue' && form.due_date && form.due_date >= todayStr()) {
      nextStatus = 'sent'
    }

    const payload = {
      invoice_number: form.invoice_number,
      client_id:      form.client_id || null,
      issue_date:     form.issue_date,
      due_date:       form.due_date,
      notes:          form.notes || null,
      vat_enabled:    form.vat_enabled,
      vat_rate:       form.vat_enabled ? 15 : 0,
      subtotal,
      vat_amount:     vatAmount,
      total,
      amount_paid:    Number(form.amount_paid) || 0,
      status:         nextStatus,
      discount_value: discountsOn ? (Number(form.discount_value) || 0) : 0,
      discount_type:  discountsOn ? (form.discount_type || 'percent') : null,
      banking_details_snapshot: bankingSnapshot,
      show_banking_details: showBankingDetails,
    }
    if (overrideStatus && overrideStatus !== form.status) {
      payload.previous_status = form.status
    }
    // amount_paid belongs to the payments ledger (src/utils/payments.js); a save never rewrites it for an existing invoice.
    if (currentInvoiceIdRef.current || invoice?.id) delete payload.amount_paid
    return payload
  }

  // Auto-save new catalog items — then refresh the in-memory catalog so
  // autocomplete suggestions update immediately without a page reload.
  // Not run by autosave: half-typed names must not become catalog entries.
  async function syncCatalog(items) {
    const catalogNames = new Set(catalog.map(c => c.name.toLowerCase()))
    let catalogChanged = false
    for (const li of items) {
      if ((li.item_name || '').trim() && !catalogNames.has(li.item_name.toLowerCase())) {
        const { error: itemErr } = await supabase.from('items').insert({
          name: li.item_name, description: li.description || null,
          unit_price: li.unit_price, user_id: user.id,
        })
        if (!itemErr) catalogChanged = true
      }
    }
    if (catalogChanged) refreshCatalog()
  }

  // Explicit saves never overlap an autosave: busyRef makes a running autosave
  // step aside, and settle() waits for one that is already in flight.
  async function handleSave(overrideStatus) {
    if (saving || busyRef.current) return null
    busyRef.current = true
    try {
      await autosave.settle()
      return await handleSaveNow(overrideStatus)
    } finally {
      busyRef.current = false
    }
  }

  async function handleSaveNow(overrideStatus) {
    if (saving) return null // already mid-save — ignore a repeat click/call instead of racing it
    const errs = validate()
    if (Object.keys(errs).length) { setErrors(errs); return null }

    const knownId = currentInvoiceIdRef.current || invoice?.id || null
    const items = normalizeItems(lineItems)

    if (knownId && !integrity.ok) {
      const ok = window.confirm(
        `This invoice's saved lines don't match its saved total (stored ${fmt(integrity.storedTotal)}, saved lines add up to ${fmt(integrity.itemsTotal)}).\n\n` +
        `Saving will replace the stored total with ${fmt(total)}, calculated from the ${items.length} line(s) shown on screen. Continue?`
      )
      if (!ok) return null
    }

    // setSaving(true) before the duplicate-number check (not after) so the Save
    // button is disabled for the whole save, not just the DB write — otherwise a
    // fast double-click can fire two handleSave() calls that both pass the check
    // before either has actually claimed the number, inserting two invoices with
    // the same invoice_number.
    setSaving(true)
    setErrors({})

    // Duplicate-number guard: reject if this number already exists on a DIFFERENT invoice
    const { data: clash, error: clashErr } = await supabase
      .from('invoices')
      .select('id')
      .eq('user_id', user.id)
      .eq('invoice_number', form.invoice_number)
      .limit(1)
    if (clashErr) {
      setSaving(false)
      setErrors({ _global: `Your invoice could not be saved: ${clashErr.message}` })
      return null
    }
    const clashId = clash?.[0]?.id
    if (clashId && clashId !== knownId) {
      setSaving(false)
      setErrors({ _global: `Invoice number ${form.invoice_number} is already in use. Please choose a different number.` })
      return null
    }

    const payload = buildHeader(overrideStatus)

    await syncCatalog(items)

    try {
      const saved = await saveDocument(supabase, 'invoice', {
        id: knownId, userId: user.id, header: payload, items,
      })
      setSaving(false)
      // Auto-dismiss the recurring-invoice notification when the invoice is marked as sent
      if (knownId && payload.status === 'sent' && invoice?.from_recurring) {
        dismissNotification(invoice.id)
      }
      currentInvoiceIdRef.current = saved.id
      lastSavedNumberRef.current = form.invoice_number
      savedSnapshotRef.current = currentSnapshot()
      onSaved({ id: saved.id, ...payload })
      return saved
    } catch (e) {
      setSaving(false)
      setErrors({ _global: e.message })
      return null
    }
  }

  // The only way to reach PDF / email / WhatsApp. Saves the form if it is new or
  // changed, then re-reads the stored document and verifies it before anything
  // is generated or sent. Returns the fresh stored document, or null (and shows
  // an error) — callers must abort on null.
  async function prepareForSend() {
    setErrors({})
    if (sendBlocked) { setErrors({ _global: integrity.message }); return null }
    const errs = validate()
    if (Object.keys(errs).length) { setErrors(errs); return null }

    await syncCatalog(normalizeItems(lineItems))

    let id = currentInvoiceIdRef.current
    if (!id || currentSnapshot() !== savedSnapshotRef.current) {
      const saved = await handleSave()
      if (!saved) return null
      id = saved.id
    }

    try {
      const doc = await loadDocument(supabase, 'invoice', id)
      const check = checkIntegrity(doc.header, doc.items)
      if (!check.ok || doc.items.length === 0) {
        setErrors({ _global: 'Your invoice could not be fully saved — nothing has been sent. ' + (check.message || '') })
        return null
      }
      setVerifiedDoc(doc)
      return doc
    } catch (e) {
      setErrors({ _global: `Could not verify the saved invoice — nothing has been sent. ${e.message}` })
      return null
    }
  }

  function buildPdfData(doc, overrides = {}) {
    const h = doc.header
    const client = [...clients, ...extraClients].find(c => c.id === h.client_id)
    return {
      ...h,
      client_name:    client?.name || '',
      client_company: client?.company_name || '',
      client_email:   client?.email || '',
      client_phone:   client?.phone || '',
      client_address: client?.address || '',
      items:          doc.items,
      payments:       invoicePayments,
      ...overrides,
    }
  }

  async function confirmMarkAsPaid(paymentMethod, paymentDate) {
    setShowPayModal(false)
    setMarkingPaid(true)
    const payDate = paymentDate || todayStr()
    try {
      const { error } = await supabase
        .from('invoices')
        .update({
          status:          'paid',
          payment_method:  paymentMethod,
          paid_at:         new Date().toISOString(),
          amount_paid:     total,
          payment_date:    payDate,
          previous_status: form.status,
        })
        .eq('id', invoice.id)
        .eq('user_id', user.id)
      setMarkingPaid(false)
      if (error) throw new Error(error.message)
      setShowConfetti(true)
      onSaved({ id: invoice.id, status: 'paid', amount_paid: total, payment_date: payDate, previous_status: form.status })
    } catch (e) {
      setMarkingPaid(false)
      setErrors({ _global: e.message })
    }
  }

  // Called from the "Mark Invoice as Paid" thank-you-email modal. Marks the
  // invoice as paid (unchanged logic above), then optionally sends a payment
  // confirmation email via the user's configured SMTP/relay.
  async function handleConfirmMarkPaidWithEmail({ sendEmail: shouldSend, to, subject, message, paymentDate }) {
    setShowMarkPaidEmailModal(false)
    const paymentMethod = pendingPaymentMethod
    setPendingPaymentMethod(null)
    await confirmMarkAsPaid(paymentMethod, paymentDate)

    if (!shouldSend) return

    setSendingPaymentEmail(true)
    try {
      const businessName  = settings?.business_name || ''
      const businessEmail = settings?.email || settings?.smtp_user || ''
      const smtp = {
        host:      settings?.smtp_host      || '',
        port:      settings?.smtp_port      || '587',
        user:      settings?.smtp_user      || '',
        password:  settings?.smtp_password  || '',
        from_name: settings?.smtp_from_name || businessName || '',
      }
      const isGmailProvider = settings?.email_provider === 'gmail'
      if (!to) return
      if (isGmailProvider && !settings?.gmail_access_token) return
      if (!isGmailProvider && (!smtp.host || !smtp.user || !smtp.password)) return

      const html = generatePaymentConfirmationEmail({
        businessName,
        businessEmail,
        businessPhone: settings?.phone    || '',
        logoUrl:       settings?.logo_url || settings?.logo_path || '',
        primaryColor:  settings?.primary_color || '#14b8a6',
        clientName:    selectedClient?.company_name || selectedClient?.name || '',
        invoiceNumber: form.invoice_number,
        amount:        total,
        customMessage: message,
      })

      // Build a PDF of the now-paid invoice (with PAID watermark) to attach.
      // Built from freshly loaded stored data; if that data is inconsistent the
      // email goes without an attachment rather than with a wrong PDF.
      let pdfBuffer
      try {
        const fresh = await loadDocument(supabase, 'invoice', invoice.id)
        if (!checkIntegrity(fresh.header, fresh.items).ok) throw new Error("the invoice's lines don't match its total")
        const pdfData = buildPdfData(fresh, {
          amount_paid:  fresh.header.total,
          status:       'paid',
          payment_date: paymentDate || todayStr(),
        })
        pdfBuffer = await buildPdfBuffer(pdfData, settings, 'INVOICE')
      } catch (pdfErr) {
        pdfBuffer = undefined
        setErrors({ _global: `The payment confirmation email is being sent without the PDF attachment: ${pdfErr.message}` })
      }

      const { data: { user: authUser } } = await supabase.auth.getUser()

      await sendEmail({
        supabase,
        userId:      authUser?.id,
        profile:     settings,
        to,
        subject,
        html,
        pdfBase64:   pdfBuffer ? arrayBufferToBase64(pdfBuffer) : null,
        pdfFilename: `Invoice-${form.invoice_number || 'paid'}.pdf`,
      })
    } catch (e) {
      // Non-fatal to the payment itself (already recorded) but never silent.
      setErrors({ _global: `The invoice was marked as paid, but the confirmation email could not be sent: ${e.message}` })
    } finally {
      setSendingPaymentEmail(false)
    }
  }

  // Called by RecordPaymentModal after each record/delete of a payment.
  // Keeps the detail view's own amount_paid/status/payment_date in sync
  // immediately (rather than waiting on a full onSaved() round trip), and
  // triggers the existing paid-in-full celebration + thank-you email flow
  // once the balance reaches zero.
  function handlePaymentRecorded(updatedInvoice) {
    setForm(prev => ({
      ...prev,
      amount_paid:  updatedInvoice.amount_paid,
      status:       updatedInvoice.status,
      payment_date: updatedInvoice.payment_date ?? prev.payment_date,
    }))
    onSaved(updatedInvoice)
    reloadInvoicePayments()
    if (updatedInvoice.status === 'paid') {
      setShowConfetti(true)
      setShowThankYouEmailModal(true)
    }
  }

  // Thank-you email after a payment (via RecordPaymentModal) brings the
  // invoice to fully paid. Unlike handleConfirmMarkPaidWithEmail above, the
  // DB update already happened inside RecordPaymentModal/payments.js — this
  // only sends the optional payment-confirmation email.
  async function handleThankYouEmailAfterPayment({ sendEmail: shouldSend, to, subject, message }) {
    setShowThankYouEmailModal(false)
    if (!shouldSend) return

    setSendingThankYouEmail(true)
    try {
      const businessName  = settings?.business_name || ''
      const businessEmail = settings?.email || settings?.smtp_user || ''
      const smtp = {
        host:      settings?.smtp_host      || '',
        port:      settings?.smtp_port      || '587',
        user:      settings?.smtp_user      || '',
        password:  settings?.smtp_password  || '',
        from_name: settings?.smtp_from_name || businessName || '',
      }
      const isGmailProvider = settings?.email_provider === 'gmail'
      if (!to) return
      if (isGmailProvider && !settings?.gmail_access_token) return
      if (!isGmailProvider && (!smtp.host || !smtp.user || !smtp.password)) return

      const html = generatePaymentConfirmationEmail({
        businessName,
        businessEmail,
        businessPhone: settings?.phone    || '',
        logoUrl:       settings?.logo_url || settings?.logo_path || '',
        primaryColor:  settings?.primary_color || '#14b8a6',
        clientName:    selectedClient?.company_name || selectedClient?.name || '',
        invoiceNumber: form.invoice_number,
        amount:        total,
        customMessage: message,
      })

      let pdfBuffer
      try {
        const [fresh, invoicePayments] = await Promise.all([
          loadDocument(supabase, 'invoice', invoice.id),
          getPayments(supabase, invoice.id),
        ])
        if (!checkIntegrity(fresh.header, fresh.items).ok) throw new Error("the invoice's lines don't match its total")
        const pdfData = buildPdfData(fresh, { status: 'paid', payments: invoicePayments })
        pdfBuffer = await buildPdfBuffer(pdfData, settings, 'INVOICE')
      } catch (pdfErr) {
        pdfBuffer = undefined
        setErrors({ _global: `The payment confirmation email is being sent without the PDF attachment: ${pdfErr.message}` })
      }

      const { data: { user: authUser } } = await supabase.auth.getUser()

      await sendEmail({
        supabase,
        userId:      authUser?.id,
        profile:     settings,
        to,
        subject,
        html,
        pdfBase64:   pdfBuffer ? arrayBufferToBase64(pdfBuffer) : null,
        pdfFilename: `Invoice-${form.invoice_number || 'paid'}.pdf`,
      })
    } catch (e) {
      setErrors({ _global: `The payment was recorded, but the confirmation email could not be sent: ${e.message}` })
    } finally {
      setSendingThankYouEmail(false)
    }
  }

  async function handleDelete() {
    setDeleting(true)
    try {
      const { error } = await supabase
        .from('invoices')
        .delete()
        .eq('id', invoice.id)
        .eq('user_id', user.id)
      setDeleting(false)
      if (error) setErrors({ _global: error.message })
      else onDeleted()
    } catch (e) { setDeleting(false); setErrors({ _global: e.message }) }
  }

  async function handleUndo() {
    if (!undoTarget) return
    setUndoing(true)
    try {
      const revertPayload = { status: form.previous_status, previous_status: null }
      if (undoTarget === 'paid') {
        revertPayload.payment_date   = null
        revertPayload.payment_method = null
      } else if (undoTarget === 'sent') {
        revertPayload.sent_from_app = false
      }
      const { error } = await supabase
        .from('invoices')
        .update(revertPayload)
        .eq('id', invoice.id)
        .eq('user_id', user.id)
      setUndoing(false)
      setUndoTarget(null)
      if (error) { setErrors({ _global: error.message }); return }
      onSaved({ id: invoice.id, ...revertPayload })
    } catch (e) {
      setUndoing(false)
      setErrors({ _global: e.message })
    }
  }

  async function handleUndoConvert() {
    if (!sourceEstimate) return
    setUndoingConvert(true)
    try {
      // Delete the invoice (cascade removes invoice_items via FK)
      const { error: delErr } = await supabase
        .from('invoices')
        .delete()
        .eq('id', invoice.id)
        .eq('user_id', user.id)
      if (delErr) throw new Error(delErr.message)

      // Revert the estimate back to its pre-conversion status
      const revertStatus = sourceEstimate.previous_status || 'approved'
      const { error: estErr } = await supabase
        .from('estimates')
        .update({ status: revertStatus, converted_invoice_id: null, previous_status: null })
        .eq('id', sourceEstimate.id)
      if (estErr) throw new Error(estErr.message)

      setUndoingConvert(false)
      setUndoConvert(false)
      // Navigate to Estimates and open the reverted estimate
      navigate('/estimates', { state: { openId: sourceEstimate.id } })
    } catch (e) {
      setUndoingConvert(false)
      setErrors({ _global: e.message })
    }
  }

  async function handleSendWhatsApp() {
    if (waLoading || saving) return
    setShowShareDialog(false)
    setWaToast(null)
    const doc = await prepareForSend()
    if (!doc) return
    setWaLoading(true)
    try {
      const pdfData = buildPdfData(doc)
      const h = doc.header
      const client = [...clients, ...extraClients].find(c => c.id === h.client_id)

      let arrayBuffer
      try {
        arrayBuffer = await buildPdfBuffer(pdfData, settings, 'INVOICE')
      } catch {
        setWaToast({ message: 'Could not generate PDF. Please try again.', type: 'error' })
        setWaLoading(false)
        return
      }

      const blob         = new Blob([arrayBuffer], { type: 'application/pdf' })
      const filename     = `Invoice-${h.invoice_number || 'draft'}.pdf`
      const businessName = settings?.business_name || ''
      const clientName   = client?.company_name || client?.name || 'there'
      const message = buildInvoiceWhatsAppMessage({
        clientName,
        invoiceNumber: h.invoice_number,
        amount:        fmt(h.total),
        dueDate:       h.due_date,
        businessName,
        template:      settings?.whatsapp_default_message || undefined,
      })

      const result = await sendPdfViaWhatsApp({
        blob, filename, message,
        phone: client?.phone,
        title: `Invoice ${h.invoice_number} from ${businessName}`,
      })

      if (result.status === 'fallback') {
        setWaToast({ message: 'Your PDF has been downloaded. Attach it to the WhatsApp message.', type: 'success' })
      }
    } catch (e) {
      setWaToast({ message: e.message || 'Could not open WhatsApp. Please check your browser settings.', type: 'error' })
    }
    setWaLoading(false)
  }

  async function handleOpenEmail() {
    setShowShareDialog(false)
    if (saving) return
    const doc = await prepareForSend()
    if (!doc) return
    setShowEmailModal(true)
  }

  async function handleOpenPdf() {
    if (saving) return
    const doc = await prepareForSend()
    if (!doc) return
    setPdfOpen(true)
  }

  const [pdfOpen, setPdfOpen] = useState(false)
  const isMobile = useIsMobile()

  const isPaid    = form.status === 'paid'
  const isOverdue = form.status === 'overdue'

  const btnStyle = (bg, color = '#fff') => ({
    padding: '9px 18px', borderRadius: 8, border: 'none', background: bg,
    color, fontWeight: 600, fontSize: 13, cursor: saving || markingPaid ? 'not-allowed' : 'pointer',
    opacity: saving || markingPaid ? 0.7 : 1,
  })

  const inputStyle = (hasErr) => ({
    width: '100%', padding: '9px 12px', borderRadius: 8, fontSize: 14,
    border: `1px solid ${hasErr ? '#ef4444' : '#e2e8f0'}`, background: '#f8fafc',
    color: '#0f172a', outline: 'none', boxSizing: 'border-box',
  })

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: '#f8fafc' }}>

      {/* ── Header bar ── */}
      <div style={{
        background: '#fff', borderBottom: '1px solid #e2e8f0',
        padding: isMobile ? '10px 16px' : '14px 28px',
        display: 'flex', flexDirection: isMobile ? 'column' : 'row',
        alignItems: isMobile ? 'stretch' : 'center',
        justifyContent: isMobile ? undefined : 'space-between',
        gap: isMobile ? 8 : 0,
        flexShrink: 0,
      }}>

        {/* ── Row 1: Back + (desktop: title & status) + action buttons ── */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: isMobile ? 6 : 14, minWidth: 0, flex: isMobile ? undefined : 1 }}>
            <button onClick={goBack} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#64748b', display: 'flex', alignItems: 'center', gap: 5, fontSize: 14, fontWeight: 600, flexShrink: 0 }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M19 12H5M12 5l-7 7 7 7"/></svg>
              Back
            </button>
            {!isMobile && (
              <>
                <span style={{ color: '#e2e8f0', fontWeight: 300 }}>|</span>
                {isNew ? (
                  <h2 style={{ fontSize: 16, fontWeight: 700, color: '#0f172a', margin: 0 }}>New Invoice</h2>
                ) : (
                  <h2 style={{ fontSize: 16, fontWeight: 700, color: '#0f172a', margin: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    Invoice {form.invoice_number}
                  </h2>
                )}
                {!isNew && (
                  <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                    <StatusBadge status={form.status} />
                    {form.status === 'paid' && form.previous_status && (
                      <UndoButton title="Undo Mark as Paid" onClick={() => setUndoTarget('paid')} />
                    )}
                    {form.status === 'sent' && form.previous_status && (
                      <UndoButton title="Undo Mark as Sent" onClick={() => setUndoTarget('sent')} />
                    )}
                    {isPaid && form.payment_date && (
                      <span style={{ fontSize: 12, fontWeight: 600, color: '#15803d', whiteSpace: 'nowrap' }}>Paid on: {form.payment_date}</span>
                    )}
                    {sourceEstimate && (
                      <>
                        <span
                          onClick={() => navigate('/estimates', { state: { openId: sourceEstimate.id } })}
                          title={`View estimate ${sourceEstimate.estimate_number}`}
                          style={{ fontSize: 12, fontWeight: 600, color: '#7c3aed', cursor: 'pointer', textDecoration: 'underline', textDecorationStyle: 'dotted', whiteSpace: 'nowrap' }}
                        >
                          from approved {sourceEstimate.estimate_number}
                        </span>
                        <UndoButton title="Undo Convert to Invoice" onClick={() => setUndoConvert(true)} />
                      </>
                    )}
                  </div>
                )}
              </>
            )}
          </div>

          {/* Desktop: full action buttons */}
          {!isMobile && (
            <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
              {errors._global && <span style={{ color: '#ef4444', fontSize: 13 }}>{errors._global}</span>}
              {isReadOnly && (
                <span style={{ fontSize: 12, fontWeight: 600, color: '#94a3b8', background: '#f1f5f9', borderRadius: 6, padding: '4px 10px' }}>
                  View only
                </span>
              )}
              <button onClick={handleOpenPdf} disabled={sendBlocked}
                style={{ padding: '9px 14px', borderRadius: 8, border: '1px solid #e2e8f0', background: '#fff', color: '#475569', fontWeight: 600, fontSize: 13, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6 }}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
                Download / View
              </button>
              {!isReadOnly && (
                <div ref={shareDialogRef} style={{ position: 'relative' }}>
                  <button
                    onClick={() => setShowShareDialog(s => !s)}
                    style={{ padding: '9px 14px', borderRadius: 8, border: '1px solid #e2e8f0', background: '#fff', color: '#475569', fontWeight: 600, fontSize: 13, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6 }}>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>
                    Share
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="6 9 12 15 18 9"/></svg>
                  </button>
                  {showShareDialog && (
                    <div style={{ position: 'absolute', top: 'calc(100% + 6px)', right: 0, background: '#fff', border: '1px solid #e2e8f0', borderRadius: 10, boxShadow: '0 8px 24px rgba(15,23,42,0.12)', zIndex: 100, minWidth: 160, padding: '6px 0', overflow: 'hidden' }}>
                      <button onClick={handleSendWhatsApp} disabled={sendBlocked} style={{ width: '100%', padding: '10px 16px', border: 'none', background: 'none', textAlign: 'left', fontSize: 13, fontWeight: 600, color: '#374151', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 9 }}
                        onMouseEnter={e => e.currentTarget.style.background = '#f1f5f9'}
                        onMouseLeave={e => e.currentTarget.style.background = 'none'}>
                        <img src={whatsappIcon} alt="" width={14} height={14} style={{ display: 'block', borderRadius: 3 }} />
                        WhatsApp
                      </button>
                      <button onClick={handleOpenEmail} disabled={sendBlocked} style={{ width: '100%', padding: '10px 16px', border: 'none', background: 'none', textAlign: 'left', fontSize: 13, fontWeight: 600, color: '#374151', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 9 }}
                        onMouseEnter={e => e.currentTarget.style.background = '#f1f5f9'}
                        onMouseLeave={e => e.currentTarget.style.background = 'none'}>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#475569" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></svg>
                        Email
                      </button>
                    </div>
                  )}
                </div>
              )}
              {!isReadOnly && !isNew && ['sent', 'overdue', 'partial'].includes(form.status) && balanceDue > 0 && (
                <button onClick={() => setShowRecordPaymentModal(true)} style={{ ...btnStyle('#15803d'), background: '#16a34a' }}>
                  Record Payment
                </button>
              )}
              {!isReadOnly && !isNew && (form.status === 'sent' || form.status === 'overdue') && (
                <button
                  onClick={() => setShowPayModal(true)}
                  disabled={markingPaid}
                  title="Mark the full amount as paid in one step"
                  style={{
                    padding: '9px 12px', borderRadius: 8, border: '1px solid #bbf7d0',
                    background: '#fff', color: '#15803d', fontWeight: 600, fontSize: 13, cursor: 'pointer',
                  }}
                >
                  {markingPaid ? 'Marking…' : 'Mark as Paid'}
                </button>
              )}
              {!isReadOnly && form.status === 'draft' && !isNew && (
                <button onClick={() => handleSave('sent')} disabled={saving} style={btnStyle('#1d4ed8')}>
                  Mark as Sent
                </button>
              )}
              {!isReadOnly && !isPaid && (
                <button onClick={() => handleSave()} disabled={saving} style={btnStyle('#14b8a6')}>
                  {saving ? 'Saving…' : 'Save Draft'}
                </button>
              )}
              {!isReadOnly && !isNew && (
                <button onClick={() => setConfirmDelete(true)}
                  style={{ padding: '9px 12px', borderRadius: 8, border: '1px solid #fecaca', background: '#fff', color: '#dc2626', cursor: 'pointer', fontWeight: 600, fontSize: 13 }}>
                  Delete
                </button>
              )}
            </div>
          )}

          {/* Mobile: compact icon buttons */}
          {isMobile && (
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexShrink: 0 }}>
              {!isReadOnly && !isNew && (
                <button onClick={() => setConfirmDelete(true)} title="Delete"
                  style={{ padding: '7px', borderRadius: 7, border: '1px solid #fecaca', background: '#fff', color: '#dc2626', cursor: 'pointer', display: 'flex', alignItems: 'center' }}>
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4h6v2"/></svg>
                </button>
              )}
            </div>
          )}
        </div>

        {/* ── Row 2 (mobile only): number pill + status + undo chips ── */}
        {isMobile && !isNew && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span style={{
              display: 'inline-block', padding: '3px 9px', borderRadius: 6,
              fontSize: 12, fontWeight: 700, background: '#f1f5f9', color: '#475569',
              border: '1px solid #e2e8f0',
            }}>
              {form.invoice_number}
            </span>
            <StatusBadge status={form.status} />
            {form.status === 'paid' && form.previous_status && (
              <UndoButton title="Undo Mark as Paid" onClick={() => setUndoTarget('paid')} />
            )}
            {form.status === 'sent' && form.previous_status && (
              <UndoButton title="Undo Mark as Sent" onClick={() => setUndoTarget('sent')} />
            )}
            {isPaid && form.payment_date && (
              <span style={{ fontSize: 12, fontWeight: 600, color: '#15803d', whiteSpace: 'nowrap' }}>Paid: {form.payment_date}</span>
            )}
            {sourceEstimate && (
              <>
                <span
                  onClick={() => navigate('/estimates', { state: { openId: sourceEstimate.id } })}
                  title={`View estimate ${sourceEstimate.estimate_number}`}
                  style={{ fontSize: 12, fontWeight: 600, color: '#7c3aed', cursor: 'pointer', textDecoration: 'underline', textDecorationStyle: 'dotted', whiteSpace: 'nowrap' }}
                >
                  {sourceEstimate.estimate_number}
                </span>
                <UndoButton title="Undo Convert to Invoice" onClick={() => setUndoConvert(true)} />
              </>
            )}
          </div>
        )}
      </div>

      <AutosaveIndicator
        floating={isMobile}
        status={autosave.status}
        message={autosave.message}
        onRetry={autosave.retry}
        manualHint={manualDirty ? 'Unsaved changes. Press Save to keep them.' : null}
      />

      {/* ── Body ── */}
      <div style={{
        flex: 1, overflowY: 'auto',
        padding: isMobile ? 16 : '28px 40px',
        // Extra bottom padding on mobile so content isn't hidden behind the 2-row fixed action bar
        paddingBottom: isMobile ? 160 : undefined,
      }}>
        <div style={{ maxWidth: 860, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: isMobile ? 14 : 20 }}>

          <IntegrityBanner integrity={integrity} />
          {errors._global && !isMobile && (
            <div role="alert" style={{ background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 10, padding: '10px 14px', color: '#991b1b', fontSize: 13 }}>{errors._global}</div>
          )}

          {/* ── Details card ── */}
          <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0', padding: isMobile ? 16 : 24 }}>
            <h3 style={{ margin: `0 0 ${isMobile ? 12 : 16}px`, fontSize: 14, fontWeight: 700, color: '#0f172a' }}>Details</h3>
            {/* Single column on mobile, two columns on desktop */}
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: isMobile ? 14 : 20 }}>
              <div style={{ gridColumn: '1 / -1' }}>
                <label style={{ fontSize: 12, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 6 }}>Client *</label>
                <ClientSelector clients={[...clients, ...extraClients]} value={form.client_id} onChange={v => setField('client_id', v)} onAddNewClient={() => setShowAddClient(true)} />
                {errors.client_id && <p style={{ color: '#ef4444', fontSize: 12, marginTop: 4 }}>{errors.client_id}</p>}
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 6 }}>Invoice #</label>
                <input value={form.invoice_number} onChange={e => setField('invoice_number', e.target.value)} style={inputStyle(false)} />
              </div>
              {/* Empty spacer — desktop only */}
              {!isMobile && <div />}
              {/* Dates: side by side via inner 2-col grid, spans full row */}
              <div style={{ gridColumn: '1 / -1', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: isMobile ? 10 : 20, minWidth: 0, overflow: 'hidden' }}>
                <div style={{ minWidth: 0, overflow: 'hidden' }}>
                  <label style={{ fontSize: 12, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 6 }}>Issue Date *</label>
                  <input type="date" value={form.issue_date} onChange={e => setField('issue_date', e.target.value)} style={{ ...inputStyle(!!errors.issue_date), width: '100%', minWidth: 0, ...(isMobile ? DATE_FIX : {}) }} />
                  {errors.issue_date && <p style={{ color: '#ef4444', fontSize: 12, marginTop: 4 }}>{errors.issue_date}</p>}
                </div>
                <div style={{ minWidth: 0, overflow: 'hidden' }}>
                  <label style={{ fontSize: 12, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 6 }}>Due Date *</label>
                  <input type="date" value={form.due_date} onChange={e => setField('due_date', e.target.value)} style={{ ...inputStyle(!!errors.due_date), width: '100%', minWidth: 0, ...(isMobile ? DATE_FIX : {}) }} />
                  {errors.due_date
                    ? <p style={{ color: '#ef4444', fontSize: 12, marginTop: 4 }}>{errors.due_date}</p>
                    : isNew && <p style={{ color: '#94a3b8', fontSize: 12, marginTop: 4 }}>Based on your {payTermsDays}-day payment terms</p>
                  }
                </div>
              </div>
            </div>
          </div>

          <LineOrderNotice key={invoice?.id || 'new'} items={invoice?.items} />

          {/* ── Line Items ── */}
          <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0', overflow: 'hidden' }}>
            <div style={{ padding: isMobile ? '12px 16px' : '16px 20px', borderBottom: '1px solid #f1f5f9', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <h3 style={{ margin: 0, fontSize: 14, fontWeight: 700, color: '#0f172a' }}>Line Items</h3>
              {errors.items && <span style={{ color: '#ef4444', fontSize: 12 }}>{errors.items}</span>}
            </div>

            {isMobile ? (
              /* Mobile: stacked card per line item */
              <div style={{ padding: '8px 12px' }}>
                {lineItems.map((li, idx) => (
                  <div key={li._key} style={{ border: '1px solid #e2e8f0', borderRadius: 8, padding: 12, marginBottom: 10, background: '#f8fafc', position: 'relative' }}>
                    {/* Remove button */}
                    <button
                      onClick={() => removeLine(li._key)}
                      disabled={lineItems.length === 1}
                      style={{ position: 'absolute', top: 8, right: 8, background: 'none', border: 'none', cursor: lineItems.length === 1 ? 'default' : 'pointer', color: '#94a3b8', padding: 4, display: 'flex' }}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
                    </button>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8, paddingRight: 28 }}>
                      <span style={{ fontSize: 11, fontWeight: 600, color: '#94a3b8', textTransform: 'uppercase' }}>Item {idx + 1}</span>
                      <LineMoveButtons index={idx} count={lineItems.length} onMove={d => moveLine(li._key, d)} />
                    </div>

                    <div style={{ marginBottom: 8 }}>
                      <label style={{ fontSize: 11, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 4 }}>Item Name</label>
                      <AutocompleteInput
                        value={li.item_name}
                        onChange={(val, item) => { if (item) selectCatalogItem(li._key, item); else updateLine(li._key, 'item_name', val) }}
                        catalog={catalog}
                        placeholder="Item name"
                      />
                    </div>

                    <div style={{ marginBottom: 8 }}>
                      <label style={{ fontSize: 11, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 4 }}>Description</label>
                      <textarea
                        value={li.description}
                        onChange={e => updateLine(li._key, 'description', e.target.value)}
                        onBlur={e => handleDescriptionBlur(li._key, e.target.value)}
                        placeholder="Description" rows={2}
                        style={{ padding: '7px 10px', borderRadius: 7, fontSize: 13, border: '1px solid #e2e8f0', background: '#fff', color: '#0f172a', outline: 'none', width: '100%', boxSizing: 'border-box', resize: 'vertical', fontFamily: 'inherit' }}
                      />
                    </div>

                    <div style={{ display: 'flex', gap: 10 }}>
                      <div style={{ flex: 1 }}>
                        <label style={{ fontSize: 11, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 4 }}>Qty</label>
                        <input type="number" min="0" step="1" value={li.quantity} onChange={e => updateLine(li._key, 'quantity', e.target.value)}
                          style={{ padding: '7px 8px', borderRadius: 7, fontSize: 13, border: '1px solid #e2e8f0', background: '#fff', color: '#0f172a', outline: 'none', width: '100%', boxSizing: 'border-box', textAlign: 'right' }} />
                      </div>
                      <div style={{ flex: 1 }}>
                        <label style={{ fontSize: 11, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 4 }}>Unit Price</label>
                        <input type="number" min="0" step="0.01" value={li.unit_price} onChange={e => updateLine(li._key, 'unit_price', e.target.value)} placeholder="0.00"
                          style={{ padding: '7px 8px', borderRadius: 7, fontSize: 13, border: '1px solid #e2e8f0', background: '#fff', color: '#0f172a', outline: 'none', width: '100%', boxSizing: 'border-box', textAlign: 'right' }} />
                      </div>
                      <div style={{ flex: 1 }}>
                        <label style={{ fontSize: 11, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 4 }}>Total</label>
                        <div style={{ padding: '7px 8px', fontSize: 13, fontWeight: 600, color: '#0f172a', textAlign: 'right' }}>
                          {fmt((Number(li.quantity) || 0) * (Number(li.unit_price) || 0))}
                        </div>
                      </div>
                    </div>
                  </div>
                ))}

                {/* Add line item — full width on mobile */}
                <button onClick={addLine}
                  style={{ display: 'block', width: '100%', padding: '11px', border: '1.5px dashed #14b8a6', borderRadius: 8, background: '#f0fdfa', color: '#14b8a6', fontWeight: 600, fontSize: 14, cursor: 'pointer', marginBottom: 4 }}>
                  + Add Line Item
                </button>
              </div>
            ) : (
              /* Desktop: existing grid layout (unchanged) */
              <>
                <div style={{ display: 'grid', gridTemplateColumns: '2fr 2fr 80px 110px 56px 24px', gap: 8, padding: '8px 20px', background: '#f8fafc', borderBottom: '1px solid #f1f5f9' }}>
                  {['Item', 'Description', 'Qty', 'Unit Price', '', ''].map(h => (
                    <span key={h} style={{ fontSize: 11, fontWeight: 600, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{h}</span>
                  ))}
                </div>
                {lineItems.map((li, idx) => (
                  <div key={li._key} style={{ display: 'grid', gridTemplateColumns: '2fr 2fr 80px 110px 56px 24px', gap: 8, padding: '8px 20px', borderBottom: '1px solid #f9fafb', alignItems: 'start' }}>
                    <AutocompleteInput
                      value={li.item_name}
                      onChange={(val, item) => { if (item) selectCatalogItem(li._key, item); else updateLine(li._key, 'item_name', val) }}
                      catalog={catalog}
                      placeholder="Item name"
                    />
                    <textarea value={li.description} onChange={e => updateLine(li._key, 'description', e.target.value)}
                      onBlur={e => handleDescriptionBlur(li._key, e.target.value)}
                      placeholder="Description" rows={2}
                      style={{ padding: '7px 10px', borderRadius: 7, fontSize: 13, border: '1px solid #e2e8f0', background: '#f8fafc', color: '#0f172a', outline: 'none', width: '100%', boxSizing: 'border-box', resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.4 }} />
                    <input type="number" min="0" step="1" value={li.quantity} onChange={e => updateLine(li._key, 'quantity', e.target.value)}
                      style={{ padding: '7px 8px', borderRadius: 7, fontSize: 13, border: '1px solid #e2e8f0', background: '#f8fafc', color: '#0f172a', outline: 'none', width: '100%', boxSizing: 'border-box', textAlign: 'right', marginTop: 1 }} />
                    <input type="number" min="0" step="0.01" value={li.unit_price} onChange={e => updateLine(li._key, 'unit_price', e.target.value)} placeholder="0.00"
                      style={{ padding: '7px 8px', borderRadius: 7, fontSize: 13, border: '1px solid #e2e8f0', background: '#f8fafc', color: '#0f172a', outline: 'none', width: '100%', boxSizing: 'border-box', textAlign: 'right', marginTop: 1 }} />
                    <LineMoveButtons index={idx} count={lineItems.length} onMove={dd => moveLine(li._key, dd)} style={{ marginTop: 2 }} />
                    <button onClick={() => removeLine(li._key)} disabled={lineItems.length === 1}
                      style={{ background: 'none', border: 'none', cursor: lineItems.length === 1 ? 'default' : 'pointer', color: '#94a3b8', padding: 0, display: 'flex', alignItems: 'center', marginTop: 6 }}>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
                    </button>
                  </div>
                ))}
              </>
            )}

            <div style={{ padding: isMobile ? '12px 16px' : '12px 20px', borderTop: '1px solid #f1f5f9', display: 'flex', alignItems: 'flex-start', justifyContent: isMobile ? 'flex-end' : 'space-between' }}>
              {/* Add Line — desktop only (mobile has full-width button above) */}
              {!isMobile && (
                <button onClick={addLine} style={{ background: 'none', border: 'none', color: '#14b8a6', fontWeight: 600, fontSize: 13, cursor: 'pointer', padding: 0 }}>
                  + Add Line
                </button>
              )}
              {/* Totals */}
              <div style={{ minWidth: isMobile ? '100%' : 280 }}>
                {discountsOn && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                    <label style={{ fontSize: 13, color: '#64748b', fontWeight: 600, whiteSpace: 'nowrap', marginRight: 8 }}>
                      Discount {form.discount_type === 'percent' ? '(%)' : '(R)'}
                    </label>
                    <input
                      type="number" min="0" step={form.discount_type === 'percent' ? '0.1' : '0.01'}
                      max={form.discount_type === 'percent' ? 100 : undefined}
                      value={form.discount_value}
                      onChange={e => setField('discount_value', e.target.value)}
                      style={{ width: 90, padding: '5px 8px', borderRadius: 7, fontSize: 13, border: '1px solid #e2e8f0', background: '#fff', color: '#0f172a', outline: 'none', textAlign: 'right' }}
                    />
                  </div>
                )}
                {discountsOn && discountAmt > 0 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6, fontSize: 13, color: '#dc2626' }}>
                    <span>Discount</span><span>- {fmt(discountAmt)}</span>
                  </div>
                )}
                {form.vat_enabled && (
                  <>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6, fontSize: 13, color: '#64748b' }}>
                      <span>Subtotal (ex-VAT)</span><span>{fmt(subtotal)}</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 13, color: '#64748b', cursor: 'pointer' }}>
                        <input type="checkbox" checked={form.vat_enabled} onChange={e => setField('vat_enabled', e.target.checked)} style={{ accentColor: '#14b8a6', width: 14, height: 14 }} />
                        VAT (15%)
                      </label>
                      <span style={{ fontSize: 13, color: '#64748b' }}>{fmt(vatAmount)}</span>
                    </div>
                  </>
                )}
                {!form.vat_enabled && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 13, color: '#64748b', cursor: 'pointer' }}>
                      <input type="checkbox" checked={form.vat_enabled} onChange={e => setField('vat_enabled', e.target.checked)} style={{ accentColor: '#14b8a6', width: 14, height: 14 }} />
                      VAT (15%)
                    </label>
                  </div>
                )}
                <div style={{ display: 'flex', justifyContent: 'space-between', paddingTop: 8, borderTop: '2px solid #e2e8f0', fontSize: 15, fontWeight: 700, color: '#0f172a', marginBottom: 8 }}>
                  <span>Total</span><span>{fmt(total)}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                  <label style={{ fontSize: 13, color: '#64748b', fontWeight: 600 }}>Amount Paid</label>
                  <span title="Changes only when you record or delete a payment" style={{ fontSize: 14, fontWeight: 600, color: '#0f172a' }}>{fmt(Number(form.amount_paid) || 0)}</span>
                </div>
                {Number(form.amount_paid) > 0 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', paddingTop: 6, borderTop: '1px solid #e2e8f0', fontSize: 14, fontWeight: 700, color: balanceDue === 0 ? '#15803d' : '#0f172a' }}>
                    <span>Balance Due</span><span>{fmt(balanceDue)}</span>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* ── Payment History (partial payments) ── */}
          {invoicePayments.length > 0 && (
            <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0', padding: isMobile ? 16 : 24 }}>
              <h3 style={{ margin: `0 0 ${isMobile ? 10 : 12}px`, fontSize: 14, fontWeight: 700, color: '#0f172a' }}>Payment History</h3>
              <div style={{ border: '1px solid #e2e8f0', borderRadius: 8, overflow: 'hidden', marginBottom: 14 }}>
                <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '90px 1fr 90px' : '110px 130px 1fr 100px', padding: '8px 12px', background: '#f8fafc', borderBottom: '1px solid #f1f5f9' }}>
                  {(isMobile ? ['Date', 'Method', 'Amount'] : ['Date', 'Method', 'Note', 'Amount']).map(h => (
                    <span key={h} style={{ fontSize: 11, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{h}</span>
                  ))}
                </div>
                {invoicePayments.map(p => (
                  <div key={p.id} style={{ display: 'grid', gridTemplateColumns: isMobile ? '90px 1fr 90px' : '110px 130px 1fr 100px', padding: '9px 12px', alignItems: 'center', borderBottom: '1px solid #f8fafc', fontSize: 13 }}>
                    <span style={{ color: '#475569' }}>{p.payment_date}</span>
                    <span style={{ color: '#475569' }}>{p.payment_method || '—'}</span>
                    {!isMobile && <span style={{ color: '#94a3b8', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', paddingRight: 8 }}>{p.note || '—'}</span>}
                    <span style={{ fontWeight: 600, color: '#0f172a' }}>{fmt(p.amount)}</span>
                  </div>
                ))}
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: '#64748b', marginBottom: 4 }}>
                <span>Total Paid</span><span style={{ fontWeight: 600, color: '#0f172a' }}>{fmt(form.amount_paid)}</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 14, fontWeight: 700 }}>
                <span style={{ color: '#0f172a' }}>Balance Due</span>
                <span style={{ color: balanceDue > 0 ? '#b45309' : '#15803d' }}>{fmt(balanceDue)}</span>
              </div>
            </div>
          )}

          {/* ── Banking Details ── */}
          <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0', padding: isMobile ? 16 : 24 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: showBankingDetails ? (isMobile ? 10 : 12) : 0 }}>
              <h3 style={{ margin: 0, fontSize: 14, fontWeight: 700, color: '#0f172a' }}>Banking Details</h3>
              <label style={{ display: 'flex', alignItems: 'center', gap: 7, cursor: 'pointer' }}>
                <span style={{ fontSize: 12, color: '#64748b', fontWeight: 500 }}>Show on this invoice</span>
                <input
                  type="checkbox"
                  checked={showBankingDetails}
                  onChange={e => toggleShowBankingDetails(e.target.checked)}
                  style={{ width: 16, height: 16, accentColor: '#14b8a6', cursor: 'pointer' }}
                />
              </label>
            </div>
            {showBankingDetails ? (
              <BankingDetailsSelector bankingDetails={bankingList} value={bankingDetailId} onChange={setBankingDetailId} />
            ) : (
              <p style={{ fontSize: 12, color: '#94a3b8', margin: 0 }}>Banking details will not be included on this invoice.</p>
            )}
          </div>

          {/* ── Notes ── */}
          <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0', padding: isMobile ? 16 : 24 }}>
            <h3 style={{ margin: `0 0 ${isMobile ? 10 : 12}px`, fontSize: 14, fontWeight: 700, color: '#0f172a' }}>Notes</h3>
            <textarea value={form.notes} onChange={e => setField('notes', e.target.value)} placeholder="Any additional notes for the client…" rows={4}
              style={{ width: '100%', padding: '10px 12px', borderRadius: 8, fontSize: 14, border: '1px solid #e2e8f0', background: '#f8fafc', color: '#0f172a', outline: 'none', resize: 'vertical', boxSizing: 'border-box', fontFamily: 'inherit' }} />
          </div>

        </div>
      </div>

      {/* ── Mobile fixed bottom action bar ── */}
      {isMobile && (
        <div style={{
          position:      'fixed',
          bottom:        0,
          left:          0,
          right:         0,
          background:    '#fff',
          borderTop:     '1px solid #e2e8f0',
          padding:       '12px 16px',
          paddingBottom: 'calc(12px + env(safe-area-inset-bottom))',
          boxShadow:     '0 -2px 16px rgba(0,0,0,0.08)',
          zIndex:        110,  /* above BottomNav (100) */
        }}>
          {errors._global && (
            <p style={{ color: '#ef4444', fontSize: 12, margin: '0 0 6px' }}>{errors._global}</p>
          )}
          {/* Row 1: Download / Share — opens a sheet with Download / View, WhatsApp and Email */}
          <div ref={shareDialogRef} style={{ marginBottom: 10 }}>
            <button onClick={() => setShowShareDialog(true)}
              style={{ width: '100%', padding: '12px', borderRadius: 8, border: '1px solid #e2e8f0', background: '#fff', color: '#475569', fontWeight: 600, fontSize: 14, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, fontFamily: 'inherit' }}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>
              Download / Share
            </button>
            {showShareDialog && (
              <div onClick={() => setShowShareDialog(false)}
                style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', zIndex: 2000, display: 'flex', alignItems: 'flex-end' }}>
                <div onClick={e => e.stopPropagation()}
                  style={{ width: '100%', background: '#fff', borderRadius: '16px 16px 0 0', padding: '14px 16px calc(16px + env(safe-area-inset-bottom))', boxShadow: '0 -8px 30px rgba(15,23,42,0.2)' }}>
                  <div style={{ fontSize: 13, fontWeight: 700, color: '#64748b', textAlign: 'center', marginBottom: 10 }}>Download / Share</div>
                  <button onClick={() => { setShowShareDialog(false); handleOpenPdf() }} disabled={sendBlocked}
                    style={{ width: '100%', padding: '15px 16px', border: 'none', borderBottom: '1px solid #f1f5f9', background: 'none', textAlign: 'left', fontSize: 16, fontWeight: 600, color: '#374151', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 12, fontFamily: 'inherit' }}>
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#475569" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
                    Download / View
                  </button>
                  {!isReadOnly && (
                    <>
                      <button onClick={handleSendWhatsApp} disabled={sendBlocked}
                        style={{ width: '100%', padding: '15px 16px', border: 'none', borderBottom: '1px solid #f1f5f9', background: 'none', textAlign: 'left', fontSize: 16, fontWeight: 600, color: '#374151', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 12, fontFamily: 'inherit' }}>
                        <img src={whatsappIcon} alt="" width={18} height={18} style={{ display: 'block', borderRadius: 3 }} />
                        WhatsApp
                      </button>
                      <button onClick={handleOpenEmail} disabled={sendBlocked}
                        style={{ width: '100%', padding: '15px 16px', border: 'none', background: 'none', textAlign: 'left', fontSize: 16, fontWeight: 600, color: '#374151', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 12, fontFamily: 'inherit' }}>
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#475569" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></svg>
                        Email
                      </button>
                    </>
                  )}
                  <button onClick={() => setShowShareDialog(false)}
                    style={{ width: '100%', marginTop: 10, padding: '13px', borderRadius: 10, border: '1px solid #e2e8f0', background: '#f8fafc', color: '#475569', fontWeight: 600, fontSize: 15, cursor: 'pointer', fontFamily: 'inherit' }}>
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            {/* Cancel / Back */}
            <button onClick={goBack}
              style={{ flex: 1, padding: '11px', borderRadius: 8, border: '1px solid #e2e8f0', background: '#fff', color: '#64748b', fontWeight: 600, fontSize: 14, cursor: 'pointer', fontFamily: 'inherit' }}>
              Cancel
            </button>

            {/* Mark as Sent — for existing draft invoices */}
            {!isReadOnly && !isNew && form.status === 'draft' && (
              <button onClick={() => handleSave('sent')} disabled={saving}
                style={{ flex: 1.5, padding: '11px', borderRadius: 8, border: 'none', background: '#1d4ed8', color: '#fff', fontWeight: 600, fontSize: 14, cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.7 : 1, fontFamily: 'inherit' }}>
                Mark as Sent
              </button>
            )}

            {/* Record Payment — for sent/overdue/partial invoices with a balance */}
            {!isReadOnly && !isNew && ['sent', 'overdue', 'partial'].includes(form.status) && balanceDue > 0 && (
              <button onClick={() => setShowRecordPaymentModal(true)}
                style={{ flex: 1.5, padding: '11px', borderRadius: 8, border: 'none', background: '#16a34a', color: '#fff', fontWeight: 600, fontSize: 14, cursor: 'pointer', fontFamily: 'inherit' }}>
                Record Payment
              </button>
            )}

            {/* Save Draft / Save — when not paid and not read-only */}
            {!isReadOnly && !isPaid && (
              <button onClick={() => handleSave()} disabled={saving}
                style={{ flex: 1.5, padding: '11px', borderRadius: 8, border: 'none', background: '#14b8a6', color: '#fff', fontWeight: 600, fontSize: 14, cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.7 : 1, fontFamily: 'inherit' }}>
                {saving ? 'Saving…' : 'Save'}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Delete confirmation */}
      {confirmDelete && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 2000 }}>
          <div style={{ background: '#fff', borderRadius: 14, padding: 28, width: 380, boxShadow: '0 20px 60px rgba(0,0,0,0.18)' }}>
            <h3 style={{ margin: '0 0 10px', fontSize: 17, fontWeight: 700, color: '#0f172a' }}>Delete Invoice?</h3>
            <p style={{ color: '#64748b', fontSize: 14, marginBottom: 22 }}>This cannot be undone.</p>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
              <button onClick={() => setConfirmDelete(false)} style={{ padding: '9px 18px', borderRadius: 8, border: '1px solid #e2e8f0', background: '#fff', color: '#64748b', fontWeight: 600, fontSize: 14, cursor: 'pointer' }}>Cancel</button>
              <button onClick={handleDelete} disabled={deleting} style={{ padding: '9px 18px', borderRadius: 8, border: 'none', background: '#ef4444', color: '#fff', fontWeight: 600, fontSize: 14, cursor: deleting ? 'not-allowed' : 'pointer', opacity: deleting ? 0.7 : 1 }}>
                {deleting ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showAddClient && (
        <AddClientModal onClose={() => setShowAddClient(false)}
          onCreated={client => { setShowAddClient(false); setExtraClients(prev => [...prev, client]); setField('client_id', client.id); refreshClients() }} />
      )}

      {/* PDF Preview modal */}
      {(pdfOpen || showEmailModal) && verifiedDoc && (() => {
        const selectedClient = [...clients, ...extraClients].find(c => c.id === verifiedDoc.header.client_id)
        const pdfData = buildPdfData(verifiedDoc)
        return (
          <>
            <PdfPreviewModal
              isOpen={pdfOpen}
              data={pdfData}
              settings={settings}
              docType="INVOICE"
              onClose={() => setPdfOpen(false)}
            />
            <SendEmailModal
              isOpen={showEmailModal}
              data={pdfData}
              settings={settings}
              docType="INVOICE"
              clientEmail={selectedClient?.email || ''}
              additionalContacts={clientContacts}
              configuredMessage={fillMessageTemplate(settings?.email_invoice_message, {
                clientName:    selectedClient?.company_name || selectedClient?.name || '',
                invoiceNumber: pdfData.invoice_number || '',
                amount:        fmt(pdfData.total),
                dueDate:       pdfData.due_date || '',
                businessName:  settings?.business_name || '',
              })}
              onClose={() => setShowEmailModal(false)}
              onSent={async () => {
                // Mark sent_from_app, advance draft -> sent (so Record Payment
                // becomes available immediately, without a reload), and record
                // when this invoice was first sent from the app (sent_at —
                // parallels auto_sent_at for auto-sent recurring invoices,
                // shown as "Sent [date]" on the invoice list).
                const invId = currentInvoiceIdRef.current
                if (invId) {
                  const patch = { sent_from_app: true }
                  if (form.status === 'draft') patch.status = 'sent'
                  if (!invoice?.sent_at) patch.sent_at = new Date().toISOString()
                  const { error: sentErr } = await supabase
                    .from('invoices')
                    .update(patch)
                    .eq('id', invId)
                    .eq('user_id', user.id)
                  if (sentErr) { setErrors({ _global: `The invoice was sent, but its status could not be updated: ${sentErr.message}` }); return }
                  if (patch.status) setField('status', patch.status)
                  onSaved({ id: invId, ...patch })
                }
                // Dismiss the recurring notification banner if applicable
                if (invoice?.from_recurring) {
                  dismissNotification(invoice.id)
                }
              }}
            />
          </>
        )
      })()}

      {/* WhatsApp send toast */}
      {waToast && (
        <Toast message={waToast.message} type={waToast.type} onDone={() => setWaToast(null)} />
      )}

      {/* Payment method modal */}
      {showPayModal && (
        <PaymentMethodModal
          methods={(() => {
            const raw = settings?.payment_methods
            if (raw) { try { const p = JSON.parse(raw); if (Array.isArray(p) && p.length) return p } catch (_) {} }
            return DEFAULT_METHODS
          })()}
          defaultMethod={settings?.default_payment_method || ''}
          onConfirm={(method) => { setShowPayModal(false); setPendingPaymentMethod(method); setShowMarkPaidEmailModal(true) }}
          onCancel={() => setShowPayModal(false)}
        />
      )}

      {/* Mark as Paid — thank you email modal */}
      {showMarkPaidEmailModal && (
        <MarkAsPaidEmailModal
          invoiceNumber={form.invoice_number}
          amount={total}
          clientName={selectedClient?.company_name || selectedClient?.name || ''}
          clientEmail={selectedClient?.email || ''}
          businessName={settings?.business_name || ''}
          saving={markingPaid || sendingPaymentEmail}
          onConfirm={handleConfirmMarkPaidWithEmail}
          onCancel={() => { setShowMarkPaidEmailModal(false); setPendingPaymentMethod(null) }}
        />
      )}

      {/* Record Payment (partial payments) */}
      {showRecordPaymentModal && (
        <RecordPaymentModal
          invoice={{ ...invoice, ...form, total }}
          supabase={supabase}
          onClose={() => setShowRecordPaymentModal(false)}
          onPaymentRecorded={handlePaymentRecorded}
        />
      )}

      {/* Thank-you email after a payment reaches full amount */}
      {showThankYouEmailModal && (
        <MarkAsPaidEmailModal
          invoiceNumber={form.invoice_number}
          amount={total}
          clientName={selectedClient?.company_name || selectedClient?.name || ''}
          clientEmail={selectedClient?.email || ''}
          businessName={settings?.business_name || ''}
          saving={sendingThankYouEmail}
          onConfirm={handleThankYouEmailAfterPayment}
          onCancel={() => setShowThankYouEmailModal(false)}
        />
      )}

      {/* Revert status confirmation modal */}
      {undoTarget && (
        <RevertConfirmModal
          message={`Revert this invoice back to ${STATUS_META[form.previous_status]?.label || form.previous_status}?`}
          onConfirm={handleUndo}
          onCancel={() => setUndoTarget(null)}
          confirming={undoing}
        />
      )}

      {undoConvert && sourceEstimate && (
        <RevertConfirmModal
          message={`Delete invoice ${form.invoice_number} and revert ${sourceEstimate.estimate_number} back to its previous status? This cannot be undone.`}
          onConfirm={handleUndoConvert}
          onCancel={() => setUndoConvert(false)}
          confirming={undoingConvert}
        />
      )}

      {showConfetti && <ConfettiExplosion onDone={() => setShowConfetti(false)} />}

    </div>
  )
}

// ─── Recurring Invoices ───────────────────────────────────────────────────────

const INTERVALS = ['daily', 'weekly', 'monthly', 'yearly']
const intervalLabel = (v) => v ? v.charAt(0).toUpperCase() + v.slice(1) : '—'

function RecurringForm({ recurringInvoice, clients, catalog, settings, onBack, onSaved, isReadOnly }) {
  const { user } = useAuth()
  const { refresh: refreshNotifications } = useRecurringNotif()
  const { refreshClients } = useAppData()
  const isNew    = !recurringInvoice
  const isMobile = useIsMobile()

  const defaultSubject = `Invoice from ${settings?.business_name || 'us'}`
  const defaultMessage = settings?.email_recurring_message || `Dear [client name], please find your invoice attached. Thank you for your business.`

  const [form, setForm] = useState(() => ({
    client_id:      recurringInvoice?.client_id      || '',
    interval:       recurringInvoice?.interval       || 'monthly',
    next_send_date: recurringInvoice?.next_send_date || todayStr(),
    vat_enabled:    recurringInvoice?.vat_enabled    ?? false,
    notes:          recurringInvoice?.notes          || '',
    email_subject:  recurringInvoice?.email_subject  || defaultSubject,
    email_message:  recurringInvoice?.email_message  || defaultMessage,
    auto_send:          recurringInvoice?.auto_send          ?? false,
    auto_send_cc_user:  recurringInvoice?.auto_send_cc_user  ?? true,
  }))

  const [toast, setToast] = useState(null)

  // Banking details selector — which account this recurring template's
  // invoices (both the first one, created here, and every subsequent one
  // created by the process-recurring-invoices cron job) should snapshot.
  const [bankingList, setBankingList] = useState([])
  const [bankingDetailId, setBankingDetailId] = useState(recurringInvoice?.banking_detail_id || null)
  const [showBankingDetails, setShowBankingDetails] = useState(recurringInvoice?.show_banking_details ?? true)
  function toggleShowBankingDetails(checked) {
    setShowBankingDetails(checked)
    if (checked) {
      const fallback = bankingList.find(b => b.is_default) || bankingList[0]
      setBankingDetailId(fallback?.id || null)
    }
  }
  useEffect(() => {
    if (!user?.id) return
    let cancelled = false
    getBankingDetails(supabase, user.id).then(list => {
      if (cancelled) return
      setBankingList(list)
      if (!recurringInvoice?.banking_detail_id) {
        const def = list.find(b => b.is_default) || list[0]
        setBankingDetailId(def?.id || null)
      }
    }).catch(() => {})
    return () => { cancelled = true }
  }, [user?.id])

  const [lineItems, setLineItems] = useState(() =>
    recurringInvoice?.items?.length
      ? recurringInvoice.items.map(i => ({ _key: Math.random().toString(36).slice(2), ...i }))
      : [newLine()]
  )

  const [saving, setSaving]           = useState(false)
  const [errors, setErrors]           = useState({})
  const [showAddClient, setShowAddClient] = useState(false)
  const [extraClients, setExtraClients]   = useState([])

  const selectedClient = [...clients, ...extraClients].find(c => c.id === form.client_id)

  const { gross: grossTotal, total, subtotal, vatAmount } = computeTotals(normalizeItems(lineItems), {
    vatEnabled: form.vat_enabled, discountsOn: false, discountType: null, discountValue: 0,
  })

  function setField(k, v) { setForm(p => ({ ...p, [k]: v })) }

  function updateLine(key, field, value) {
    setLineItems(prev => prev.map(li => li._key !== key ? li : { ...li, [field]: value }))
  }

  function selectCatalogItem(key, item) {
    setLineItems(prev => prev.map(li => li._key !== key ? li : {
      ...li, item_name: item.name, description: item.description || '', unit_price: item.unit_price, _catalogId: item.id,
    }))
  }

  function addLine()       { setLineItems(p => [...p, newLine()]) }
  function removeLine(key) { setLineItems(p => p.filter(li => li._key !== key)) }
  function moveLine(key, dir) {
    setLineItems(p => {
      const i = p.findIndex(l => l._key === key)
      const j = i + dir
      if (i < 0 || j < 0 || j >= p.length) return p
      const n = [...p]
      ;[n[i], n[j]] = [n[j], n[i]]
      return n
    })
  }

  function validate() {
    const errs = {}
    if (!form.client_id)      errs.client_id      = 'Select a client.'
    if (!form.next_send_date) errs.next_send_date  = 'Required.'
    if (!lineItems.some(li => (li.item_name || '').trim())) errs.items = 'Add at least one line item.'
    else if (findUnnamedPricedLines(lineItems).length > 0) errs.items = 'Some lines have a price or description but no item name. Name them or remove them — unnamed lines are not saved.'
    return errs
  }

  async function handleSave() {
    if (saving) return
    const errs = validate()
    if (Object.keys(errs).length) { setErrors(errs); return }

    // Warn but don't block saving — matches the spec: still allow saving,
    // just tell the user auto-send won't do anything without a client email.
    if (form.auto_send && !selectedClient?.email?.trim()) {
      setToast({ message: 'Auto-send requires the client to have an email address. Please add an email to this client first.', type: 'error' })
    }

    setSaving(true)
    setErrors({})

    const items = normalizeItems(lineItems)

    const payload = {
      client_id:      form.client_id || null,
      interval:       form.interval,
      next_send_date: form.next_send_date,
      vat_enabled:    form.vat_enabled,
      notes:          form.notes || null,
      email_subject:  form.email_subject || null,
      email_message:  form.email_message || null,
      auto_send:          form.auto_send,
      auto_send_cc_user:  form.auto_send_cc_user,
      banking_detail_id:  bankingDetailId,
      show_banking_details: showBankingDetails,
      items,
    }

    try {
      if (isNew) {
        // ── 1. Insert the recurring_invoice row ───────────────────────────
        const { data: recurring, error: recurringErr } = await supabase
          .from('recurring_invoices')
          .insert({ ...payload, user_id: user.id, is_active: true })
          .select()
          .single()
        if (recurringErr) throw new Error(recurringErr.message)

        // Only create an invoice immediately when the chosen first-send date
        // is today or earlier. A future date means the template is due later
        // — process-recurring-invoices (the cron job) picks it up itself once
        // next_send_date <= today, same as it does for every later cycle.
        // Previously this always fired immediately regardless of the date,
        // creating an invoice on save even when the user picked a future date.
        if (form.next_send_date <= todayStr()) {
          // ── 2. Fetch existing invoice numbers (prefix comes from cached settings) ──
          const { data: existingInvs } = await supabase
            .from('invoices').select('invoice_number').eq('user_id', user.id)
          const prefix = settings?.invoice_prefix || 'INV-'
          const start  = settings?.starting_invoice_number || 1
          const maxNum  = (existingInvs ?? []).reduce((max, inv) => {
            const match = (inv.invoice_number || '').match(/(\d+)$/)
            return match ? Math.max(max, parseInt(match[1], 10)) : max
          }, 0)
          const invoiceNumber = `${prefix}${String(maxNum > 0 ? maxNum + 1 : start).padStart(4, '0')}`

          // ── 3. Calculate totals ───────────────────────────────────────────
          const issueDate   = form.next_send_date
          const dueDate     = addDays(issueDate, settings?.payment_terms_days ?? 7)
          const lineTotal   = items.reduce((s, li) => s + li.line_total, 0)
          const subtotalAmt = form.vat_enabled ? lineTotal / 1.15 : lineTotal
          const vatAmt      = form.vat_enabled ? lineTotal - subtotalAmt : 0

          // ── 4. Create the first invoice + its lines in ONE transaction ────
          // If this fails the schedule row inserted above is rolled back too, so
          // a retry can't leave a duplicate schedule behind.
          try {
            await saveDocument(supabase, 'invoice', {
              id: null,
              userId: user.id,
              header: {
                invoice_number:       invoiceNumber,
                client_id:            form.client_id || null,
                issue_date:           issueDate,
                due_date:             dueDate,
                notes:                form.notes || null,
                vat_enabled:          form.vat_enabled,
                vat_rate:             form.vat_enabled ? 15 : 0,
                subtotal:             subtotalAmt,
                vat_amount:           vatAmt,
                total:                lineTotal,
                amount_paid:          0,
                status:               'draft',
                discount_value:       0,
                discount_type:        null,
                from_recurring:       true,
                notification_dismissed: false,
                banking_details_snapshot: showBankingDetails ? createBankingSnapshot(bankingList.find(b => b.id === bankingDetailId)) : null,
                show_banking_details: showBankingDetails,
              },
              items,
            })
          } catch (firstInvErr) {
            const { error: rollbackErr } = await supabase
              .from('recurring_invoices').delete().eq('id', recurring.id).eq('user_id', user.id)
            throw new Error(
              `The first invoice could not be created, so the recurring schedule was not saved. ${firstInvErr.message}` +
              (rollbackErr ? ` (Cleanup of the schedule also failed: ${rollbackErr.message} — check Recurring Invoices for a stray entry.)` : '')
            )
          }

          // ── 6. Advance next_send_date and set last_sent_date ──────────────
          const nextSendDate = calcNextSendDate(issueDate, form.interval)
          const { error: advanceErr } = await supabase
            .from('recurring_invoices')
            .update({ next_send_date: nextSendDate, last_sent_date: issueDate })
            .eq('id', recurring.id)
            .eq('user_id', user.id)
          if (advanceErr) {
            setToast({ message: `The first invoice was created, but the schedule's next date could not be advanced (${advanceErr.message}). Edit the schedule to fix it, otherwise a duplicate invoice may be created.`, type: 'error' })
          }

          // ── 7. Refresh notification banners immediately ───────────────────
          refreshNotifications()

          setSaving(false)
          onSaved({ ...recurring, next_send_date: nextSendDate, last_sent_date: issueDate, _firstInvoiceCreated: true })
        } else {
          setSaving(false)
          onSaved({ ...recurring, _firstInvoiceCreated: false })
        }

      } else {
        const { error } = await supabase
          .from('recurring_invoices')
          .update(payload)
          .eq('id', recurringInvoice.id)
          .eq('user_id', user.id)
        if (error) throw new Error(error.message)
        setSaving(false)
        onSaved({ ...recurringInvoice, ...payload })
      }
    } catch (e) {
      setSaving(false)
      setErrors({ _global: e.message })
    }
  }

  const inputStyle = (hasErr) => ({
    width: '100%', height: 38, padding: '9px 12px', borderRadius: 8, fontSize: 14,
    lineHeight: '20px',
    border: `1px solid ${hasErr ? '#ef4444' : '#e2e8f0'}`, background: '#f8fafc',
    color: '#0f172a', outline: 'none', boxSizing: 'border-box',
  })

  const selectStyle = {
    ...inputStyle(false),
    appearance: 'none',
    backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%2394a3b8' stroke-width='2'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E")`,
    backgroundRepeat: 'no-repeat',
    backgroundPosition: 'right 12px center',
    paddingRight: 36,
    cursor: 'pointer',
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: '#f8fafc' }}>
      {/* ── Header bar ── */}
      <div style={{
        background: '#fff', borderBottom: '1px solid #e2e8f0',
        padding: isMobile ? '10px 16px' : '14px 28px',
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        flexShrink: 0,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: isMobile ? 8 : 14 }}>
          <button onClick={onBack} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#64748b', display: 'flex', alignItems: 'center', gap: 5, fontSize: 14, fontWeight: 600 }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M19 12H5M12 5l-7 7 7 7"/></svg>
            Back
          </button>
          {!isMobile && <span style={{ color: '#e2e8f0', fontWeight: 300 }}>|</span>}
          <h2 style={{ fontSize: isMobile ? 14 : 16, fontWeight: 700, color: '#0f172a', margin: 0 }}>
            {isNew ? 'New Recurring Invoice' : 'Edit Recurring Invoice'}
          </h2>
        </div>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
          {!isMobile && errors._global && <span style={{ color: '#ef4444', fontSize: 13 }}>{errors._global}</span>}
          {!isReadOnly && (
            <button onClick={handleSave} disabled={saving}
              style={{ padding: isMobile ? '8px 14px' : '9px 18px', borderRadius: 8, border: 'none', background: '#14b8a6', color: '#fff', fontWeight: 600, fontSize: 13, cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.7 : 1 }}>
              {saving ? 'Saving…' : 'Save'}
            </button>
          )}
        </div>
      </div>

      {/* ── Body ── */}
      <div style={{
        flex: 1, overflowY: 'auto',
        padding: isMobile ? 16 : '28px 40px',
        paddingBottom: isMobile ? 32 : undefined,
      }}>
        <div style={{ maxWidth: 860, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: isMobile ? 14 : 20 }}>

          {isMobile && errors._global && (
            <p style={{ color: '#ef4444', fontSize: 13, margin: 0 }}>{errors._global}</p>
          )}

          {/* Details */}
          <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0', padding: isMobile ? 16 : 24 }}>
            <h3 style={{ margin: `0 0 ${isMobile ? 12 : 16}px`, fontSize: 14, fontWeight: 700, color: '#0f172a' }}>Details</h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: isMobile ? 14 : 20 }}>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 6 }}>Client *</label>
                <ClientSelector clients={[...clients, ...extraClients]} value={form.client_id} onChange={v => setField('client_id', v)} onAddNewClient={() => setShowAddClient(true)} />
                {errors.client_id && <p style={{ color: '#ef4444', fontSize: 12, marginTop: 4 }}>{errors.client_id}</p>}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: isMobile ? 10 : 20 }}>
                <div style={{ minWidth: 0 }}>
                  <label style={{ fontSize: 12, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 6 }}>Recurrence Interval</label>
                  <select value={form.interval} onChange={e => setField('interval', e.target.value)} style={{ ...selectStyle, maxWidth: '100%' }}>
                    {INTERVALS.map(iv => <option key={iv} value={iv}>{intervalLabel(iv)}</option>)}
                  </select>
                </div>
                <div style={{ minWidth: 0 }}>
                  <label style={{ fontSize: 12, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 6 }}>
                    {isNew ? 'First Send Date *' : 'Next Send Date *'}
                  </label>
                  <input type="date" value={form.next_send_date} onChange={e => setField('next_send_date', e.target.value)} style={{ ...inputStyle(!!errors.next_send_date), maxWidth: '100%', ...(isMobile ? DATE_FIX : {}) }} />
                  {errors.next_send_date && <p style={{ color: '#ef4444', fontSize: 12, marginTop: 4 }}>{errors.next_send_date}</p>}
                </div>
              </div>

              {/* Banking details for this recurring invoice's snapshots */}
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                  <label style={{ fontSize: 12, fontWeight: 600, color: '#64748b' }}>Banking Details</label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 7, cursor: 'pointer' }}>
                    <span style={{ fontSize: 12, color: '#64748b', fontWeight: 500 }}>Show on these invoices</span>
                    <input
                      type="checkbox"
                      checked={showBankingDetails}
                      onChange={e => toggleShowBankingDetails(e.target.checked)}
                      style={{ width: 16, height: 16, accentColor: '#14b8a6', cursor: 'pointer' }}
                    />
                  </label>
                </div>
                {showBankingDetails ? (
                  <BankingDetailsSelector bankingDetails={bankingList} value={bankingDetailId} onChange={setBankingDetailId} />
                ) : (
                  <p style={{ fontSize: 12, color: '#94a3b8', margin: 0 }}>Banking details will not be included on invoices created by this recurring schedule.</p>
                )}
              </div>

              {/* Auto-send toggle */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', userSelect: 'none' }}>
                  <input
                    type="checkbox"
                    checked={!!form.auto_send}
                    onChange={e => setField('auto_send', e.target.checked)}
                    style={{ width: 16, height: 16, accentColor: '#14b8a6', cursor: 'pointer' }}
                  />
                  <span style={{ fontSize: 14, fontWeight: 500, color: '#374151' }}>Automatically send invoice by email</span>
                </label>
                <p style={{ fontSize: 12, color: '#94a3b8', margin: '-4px 0 0 26px' }}>
                  When enabled, the invoice will be automatically emailed to the client when it is created each cycle.
                </p>

                {form.auto_send && (
                  <>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', userSelect: 'none', marginLeft: 26 }}>
                      <input
                        type="checkbox"
                        checked={!!form.auto_send_cc_user}
                        onChange={e => setField('auto_send_cc_user', e.target.checked)}
                        style={{ width: 16, height: 16, accentColor: '#14b8a6', cursor: 'pointer' }}
                      />
                      <span style={{ fontSize: 14, fontWeight: 500, color: '#374151' }}>Send me a confirmation email when sent</span>
                    </label>
                    <p style={{ fontSize: 12, color: '#94a3b8', margin: '-4px 0 0 52px' }}>
                      Receive an email confirmation each time a recurring invoice is automatically sent.
                    </p>
                  </>
                )}
              </div>
            </div>
          </div>

          {/* Line Items */}
          <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0', overflow: 'hidden' }}>
            <div style={{ padding: isMobile ? '12px 16px' : '16px 20px', borderBottom: '1px solid #f1f5f9', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <h3 style={{ margin: 0, fontSize: 14, fontWeight: 700, color: '#0f172a' }}>Line Items</h3>
              {errors.items && <span style={{ color: '#ef4444', fontSize: 12 }}>{errors.items}</span>}
            </div>

            {isMobile ? (
              /* Mobile: stacked card per line item */
              <div style={{ padding: '8px 12px' }}>
                {lineItems.map((li, idx) => (
                  <div key={li._key} style={{ border: '1px solid #e2e8f0', borderRadius: 8, padding: 12, marginBottom: 10, background: '#f8fafc', position: 'relative' }}>
                    <button onClick={() => removeLine(li._key)} disabled={lineItems.length === 1}
                      style={{ position: 'absolute', top: 8, right: 8, background: 'none', border: 'none', cursor: lineItems.length === 1 ? 'default' : 'pointer', color: '#94a3b8', padding: 4, display: 'flex' }}>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
                    </button>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8, paddingRight: 28 }}>
                      <span style={{ fontSize: 11, fontWeight: 600, color: '#94a3b8', textTransform: 'uppercase' }}>Item {idx + 1}</span>
                      <LineMoveButtons index={idx} count={lineItems.length} onMove={d => moveLine(li._key, d)} />
                    </div>
                    <div style={{ marginBottom: 8 }}>
                      <label style={{ fontSize: 11, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 4 }}>Item Name</label>
                      <AutocompleteInput value={li.item_name}
                        onChange={(val, item) => { if (item) selectCatalogItem(li._key, item); else updateLine(li._key, 'item_name', val) }}
                        catalog={catalog} placeholder="Item name" />
                    </div>
                    <div style={{ marginBottom: 8 }}>
                      <label style={{ fontSize: 11, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 4 }}>Description</label>
                      <textarea value={li.description} onChange={e => updateLine(li._key, 'description', e.target.value)}
                        placeholder="Description" rows={2}
                        style={{ padding: '7px 10px', borderRadius: 7, fontSize: 13, border: '1px solid #e2e8f0', background: '#fff', color: '#0f172a', outline: 'none', width: '100%', boxSizing: 'border-box', resize: 'vertical', fontFamily: 'inherit' }} />
                    </div>
                    <div style={{ display: 'flex', gap: 10 }}>
                      <div style={{ flex: 1 }}>
                        <label style={{ fontSize: 11, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 4 }}>Qty</label>
                        <input type="number" min="0" step="1" value={li.quantity} onChange={e => updateLine(li._key, 'quantity', e.target.value)}
                          style={{ padding: '7px 8px', borderRadius: 7, fontSize: 13, border: '1px solid #e2e8f0', background: '#fff', color: '#0f172a', outline: 'none', width: '100%', boxSizing: 'border-box', textAlign: 'right' }} />
                      </div>
                      <div style={{ flex: 1 }}>
                        <label style={{ fontSize: 11, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 4 }}>Unit Price</label>
                        <input type="number" min="0" step="0.01" value={li.unit_price} onChange={e => updateLine(li._key, 'unit_price', e.target.value)} placeholder="0.00"
                          style={{ padding: '7px 8px', borderRadius: 7, fontSize: 13, border: '1px solid #e2e8f0', background: '#fff', color: '#0f172a', outline: 'none', width: '100%', boxSizing: 'border-box', textAlign: 'right' }} />
                      </div>
                      <div style={{ flex: 1 }}>
                        <label style={{ fontSize: 11, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 4 }}>Total</label>
                        <div style={{ padding: '7px 8px', fontSize: 13, fontWeight: 600, color: '#0f172a', textAlign: 'right' }}>
                          {fmt((Number(li.quantity) || 0) * (Number(li.unit_price) || 0))}
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
                <button onClick={addLine}
                  style={{ display: 'block', width: '100%', padding: '11px', border: '1.5px dashed #14b8a6', borderRadius: 8, background: '#f0fdfa', color: '#14b8a6', fontWeight: 600, fontSize: 14, cursor: 'pointer', marginBottom: 4 }}>
                  + Add Line Item
                </button>
              </div>
            ) : (
              /* Desktop: grid table */
              <>
                <div style={{ display: 'grid', gridTemplateColumns: '2fr 2fr 80px 110px 56px 24px', gap: 8, padding: '8px 20px', background: '#f8fafc', borderBottom: '1px solid #f1f5f9' }}>
                  {['Item', 'Description', 'Qty', 'Unit Price', '', ''].map(h => (
                    <span key={h} style={{ fontSize: 11, fontWeight: 600, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{h}</span>
                  ))}
                </div>
                {lineItems.map((li, idx) => (
                  <div key={li._key} style={{ display: 'grid', gridTemplateColumns: '2fr 2fr 80px 110px 56px 24px', gap: 8, padding: '8px 20px', borderBottom: '1px solid #f9fafb', alignItems: 'start' }}>
                    <AutocompleteInput value={li.item_name}
                      onChange={(val, item) => { if (item) selectCatalogItem(li._key, item); else updateLine(li._key, 'item_name', val) }}
                      catalog={catalog} placeholder="Item name" />
                    <textarea value={li.description} onChange={e => updateLine(li._key, 'description', e.target.value)}
                      placeholder="Description" rows={2}
                      style={{ padding: '7px 10px', borderRadius: 7, fontSize: 13, border: '1px solid #e2e8f0', background: '#f8fafc', color: '#0f172a', outline: 'none', width: '100%', boxSizing: 'border-box', resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.4 }} />
                    <input type="number" min="0" step="1" value={li.quantity} onChange={e => updateLine(li._key, 'quantity', e.target.value)}
                      style={{ padding: '7px 8px', borderRadius: 7, fontSize: 13, border: '1px solid #e2e8f0', background: '#f8fafc', color: '#0f172a', outline: 'none', width: '100%', boxSizing: 'border-box', textAlign: 'right', marginTop: 1 }} />
                    <input type="number" min="0" step="0.01" value={li.unit_price} onChange={e => updateLine(li._key, 'unit_price', e.target.value)} placeholder="0.00"
                      style={{ padding: '7px 8px', borderRadius: 7, fontSize: 13, border: '1px solid #e2e8f0', background: '#f8fafc', color: '#0f172a', outline: 'none', width: '100%', boxSizing: 'border-box', textAlign: 'right', marginTop: 1 }} />
                    <LineMoveButtons index={idx} count={lineItems.length} onMove={dd => moveLine(li._key, dd)} style={{ marginTop: 2 }} />
                    <button onClick={() => removeLine(li._key)} disabled={lineItems.length === 1}
                      style={{ background: 'none', border: 'none', cursor: lineItems.length === 1 ? 'default' : 'pointer', color: '#94a3b8', padding: 0, display: 'flex', alignItems: 'center', marginTop: 6 }}>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
                    </button>
                  </div>
                ))}
              </>
            )}

            {/* VAT + Total footer */}
            <div style={{ padding: isMobile ? '12px 16px' : '12px 20px', borderTop: '1px solid #f1f5f9', display: 'flex', alignItems: 'flex-start', justifyContent: isMobile ? 'space-between' : 'space-between' }}>
              {!isMobile && (
                <button onClick={addLine} style={{ background: 'none', border: 'none', color: '#14b8a6', fontWeight: 600, fontSize: 13, cursor: 'pointer', padding: 0 }}>
                  + Add Line
                </button>
              )}
              <div style={{ minWidth: isMobile ? undefined : 280, width: isMobile ? '100%' : undefined }}>
                {form.vat_enabled && (
                  <>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6, fontSize: 13, color: '#64748b' }}>
                      <span>Subtotal (ex-VAT)</span><span>{fmt(subtotal)}</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 13, color: '#64748b', cursor: 'pointer' }}>
                        <input type="checkbox" checked={form.vat_enabled} onChange={e => setField('vat_enabled', e.target.checked)} style={{ accentColor: '#14b8a6', width: 14, height: 14 }} />
                        VAT (15%)
                      </label>
                      <span style={{ fontSize: 13, color: '#64748b' }}>{fmt(vatAmount)}</span>
                    </div>
                  </>
                )}
                {!form.vat_enabled && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 13, color: '#64748b', cursor: 'pointer' }}>
                      <input type="checkbox" checked={form.vat_enabled} onChange={e => setField('vat_enabled', e.target.checked)} style={{ accentColor: '#14b8a6', width: 14, height: 14 }} />
                      VAT (15%)
                    </label>
                  </div>
                )}
                <div style={{ display: 'flex', justifyContent: 'space-between', paddingTop: 8, borderTop: '2px solid #e2e8f0', fontSize: 15, fontWeight: 700, color: '#0f172a' }}>
                  <span>Total</span><span>{fmt(total)}</span>
                </div>
              </div>
            </div>
          </div>

          {/* Email Settings */}
          <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0', padding: isMobile ? 16 : 24 }}>
            <h3 style={{ margin: `0 0 ${isMobile ? 12 : 16}px`, fontSize: 14, fontWeight: 700, color: '#0f172a' }}>Email Settings</h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 6 }}>Subject</label>
                <input value={form.email_subject} onChange={e => setField('email_subject', e.target.value)} style={inputStyle(false)} placeholder="Invoice from [business]" />
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 6 }}>Message</label>
                <textarea value={form.email_message} onChange={e => setField('email_message', e.target.value)} rows={isMobile ? 4 : 5}
                  style={{ width: '100%', padding: '10px 12px', borderRadius: 8, fontSize: 14, border: '1px solid #e2e8f0', background: '#f8fafc', color: '#0f172a', outline: 'none', resize: 'vertical', boxSizing: 'border-box', fontFamily: 'inherit' }}
                  placeholder="Dear [client name], please find your invoice attached…" />
              </div>
            </div>
          </div>

          {/* Notes */}
          <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0', padding: isMobile ? 16 : 24 }}>
            <h3 style={{ margin: `0 0 ${isMobile ? 10 : 12}px`, fontSize: 14, fontWeight: 700, color: '#0f172a' }}>Notes</h3>
            <textarea value={form.notes} onChange={e => setField('notes', e.target.value)} placeholder="Any additional notes…" rows={3}
              style={{ width: '100%', padding: '10px 12px', borderRadius: 8, fontSize: 14, border: '1px solid #e2e8f0', background: '#f8fafc', color: '#0f172a', outline: 'none', resize: 'vertical', boxSizing: 'border-box', fontFamily: 'inherit' }} />
          </div>

        </div>
      </div>

      {showAddClient && (
        <AddClientModal onClose={() => setShowAddClient(false)}
          onCreated={client => { setShowAddClient(false); setExtraClients(prev => [...prev, client]); setField('client_id', client.id); refreshClients() }} />
      )}

      {toast && <Toast message={toast.message} type={toast.type} onDone={() => setToast(null)} />}
    </div>
  )
}

// ─── Recurring List ───────────────────────────────────────────────────────────

// Small badge shown on a recurring invoice row when auto-send is enabled.
function AutoSendBadge() {
  return (
    <span
      title="This recurring invoice will be automatically emailed to the client"
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 4, padding: '3px 8px', borderRadius: 20,
        fontSize: 11, fontWeight: 600, background: '#dcfce7', color: '#15803d', flexShrink: 0,
      }}
    >
      ✉ Auto-send on
    </span>
  )
}

function RecurringList({ recurring, clients, onNew, onEdit, onPauseResume, onDelete, onBack, isReadOnly }) {
  const [confirmDeleteId, setConfirmDeleteId] = useState(null)
  const isMobile = useIsMobile()

  const clientMap = {}
  for (const c of clients) clientMap[c.id] = c

  const emptyState = (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '56px 0', color: '#94a3b8' }}>
      <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#cbd5e1" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ marginBottom: 12 }}>
        <path d="M17 1l4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/>
        <path d="M7 23l-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>
      </svg>
      <p style={{ fontSize: 14, margin: 0 }}>No recurring invoices yet</p>
      <p style={{ fontSize: 12, marginTop: 4 }}>Tap "+ New Recurring Invoice" to set one up.</p>
    </div>
  )

  return (
    <div style={{ padding: isMobile ? 16 : 32, height: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column' }}>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: isMobile ? 16 : 20, flexShrink: 0, gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: isMobile ? 8 : 14 }}>
          <button onClick={onBack} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#64748b', display: 'flex', alignItems: 'center', gap: 5, fontSize: 14, fontWeight: 600 }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M19 12H5M12 5l-7 7 7 7"/></svg>
            {!isMobile && 'Invoices'}
          </button>
          {!isMobile && <span style={{ color: '#e2e8f0', fontWeight: 300 }}>|</span>}
          <h1 style={{ fontSize: isMobile ? 18 : 24, fontWeight: 700, color: '#0f172a', margin: 0 }}>Recurring Invoices</h1>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          <button
            onClick={isReadOnly ? undefined : onNew}
            disabled={isReadOnly}
            title={isReadOnly ? READONLY_MSG : undefined}
            style={{ background: '#14b8a6', color: '#fff', border: 'none', borderRadius: 8, padding: isMobile ? '8px 12px' : '10px 18px', fontSize: isMobile ? 13 : 14, fontWeight: 600, cursor: isReadOnly ? 'not-allowed' : 'pointer', opacity: isReadOnly ? 0.45 : 1, whiteSpace: 'nowrap' }}
          >
            + New{isMobile ? '' : ' Recurring Invoice'}
          </button>
          <HelpButton page="recurring" />
        </div>
      </div>

      {isMobile ? (
        /* ── Mobile: card list ── */
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch', paddingBottom: 'calc(88px + env(safe-area-inset-bottom))' }}>
          {recurring.length === 0 ? emptyState : recurring.map(rec => {
            const client   = clientMap[rec.client_id]
            const isActive = rec.is_active !== false
            return (
              <div key={rec.id} style={{ background: '#fff', borderRadius: 10, border: '1px solid #f1f5f9', boxShadow: '0 1px 3px rgba(0,0,0,0.05)', padding: '14px 16px', marginBottom: 10 }}>
                {/* Client + status */}
                <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 10 }}>
                  <div>
                    <div style={{ fontSize: 14, fontWeight: 700, color: '#0f172a' }}>{client?.company_name || client?.name || '—'}</div>
                    {client?.company_name && client.name && client.company_name !== client.name && (
                      <div style={{ fontSize: 12, color: '#94a3b8' }}>{client.name}</div>
                    )}
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                    {rec.auto_send && <AutoSendBadge />}
                    <span style={{ display: 'inline-block', padding: '3px 10px', borderRadius: 20, fontSize: 12, fontWeight: 600, background: isActive ? '#dcfce7' : '#f1f5f9', color: isActive ? '#15803d' : '#475569' }}>
                      {isActive ? 'Active' : 'Paused'}
                    </span>
                  </div>
                </div>
                {/* Details row */}
                <div style={{ display: 'flex', gap: 16, marginBottom: 12, flexWrap: 'wrap' }}>
                  <div>
                    <div style={{ fontSize: 11, fontWeight: 600, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 2 }}>Interval</div>
                    <div style={{ fontSize: 13, color: '#475569' }}>{intervalLabel(rec.interval)}</div>
                  </div>
                  <div>
                    <div style={{ fontSize: 11, fontWeight: 600, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 2 }}>Next Send</div>
                    <div style={{ fontSize: 13, color: '#475569' }}>{rec.next_send_date || '—'}</div>
                  </div>
                  <div>
                    <div style={{ fontSize: 11, fontWeight: 600, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 2 }}>Last Sent</div>
                    <div style={{ fontSize: 13, color: '#475569' }}>{rec.last_sent_date || '—'}</div>
                  </div>
                </div>
                {/* Action buttons */}
                {!isReadOnly && (
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button onClick={() => onEdit(rec)}
                      style={{ flex: 1, padding: '8px', borderRadius: 7, border: '1px solid #e2e8f0', background: '#fff', color: '#475569', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
                      Edit
                    </button>
                    <button onClick={() => onPauseResume(rec)}
                      style={{ flex: 1, padding: '8px', borderRadius: 7, border: `1px solid ${isActive ? '#fde68a' : '#bbf7d0'}`, background: isActive ? '#fefce8' : '#f0fdf4', color: isActive ? '#92400e' : '#15803d', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
                      {isActive ? 'Pause' : 'Resume'}
                    </button>
                    <button onClick={() => setConfirmDeleteId(rec.id)}
                      style={{ padding: '8px 12px', borderRadius: 7, border: '1px solid #fecaca', background: '#fff', color: '#dc2626', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
                      Delete
                    </button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      ) : (
        /* ── Desktop: table ── */
        <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0', boxShadow: '0 1px 3px rgba(0,0,0,0.04)', overflow: 'hidden', flex: 1, display: 'flex', flexDirection: 'column' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 90px 115px 115px 80px 170px', columnGap: 16, padding: '12px 20px', borderBottom: '1px solid #f1f5f9', background: '#f8fafc', flexShrink: 0 }}>
            {['Client', 'Interval', 'Next Send', 'Last Sent', 'Status', 'Actions'].map(h => (
              <span key={h} style={{ fontSize: 12, fontWeight: 600, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{h}</span>
            ))}
          </div>
          <div style={{ flex: 1, overflowY: 'auto' }}>
            {recurring.length === 0 ? emptyState : recurring.map(rec => {
              const client   = clientMap[rec.client_id]
              const isActive = rec.is_active !== false
              return (
                <div key={rec.id} style={{ display: 'grid', gridTemplateColumns: '1fr 90px 115px 115px 80px 170px', columnGap: 16, padding: '14px 20px', borderBottom: '1px solid #f9fafb', alignItems: 'center' }}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span style={{ fontSize: 13, fontWeight: 600, color: '#0f172a' }}>{client?.name || '—'}</span>
                      {rec.auto_send && <AutoSendBadge />}
                    </div>
                    {client?.company_name && client.company_name !== client.name && (
                      <div style={{ fontSize: 12, color: '#94a3b8' }}>{client.company_name}</div>
                    )}
                  </div>
                  <span style={{ fontSize: 13, color: '#475569' }}>{intervalLabel(rec.interval)}</span>
                  <span style={{ fontSize: 13, color: '#475569' }}>{rec.next_send_date || '—'}</span>
                  <span style={{ fontSize: 13, color: '#475569' }}>{rec.last_sent_date || '—'}</span>
                  <span style={{ display: 'inline-block', padding: '3px 10px', borderRadius: 20, fontSize: 12, fontWeight: 600, background: isActive ? '#dcfce7' : '#f1f5f9', color: isActive ? '#15803d' : '#475569' }}>
                    {isActive ? 'Active' : 'Paused'}
                  </span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {!isReadOnly && (
                      <>
                        <button onClick={() => onEdit(rec)} style={{ padding: '5px 10px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#fff', color: '#475569', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>Edit</button>
                        <button onClick={() => onPauseResume(rec)} style={{ padding: '5px 10px', borderRadius: 6, border: `1px solid ${isActive ? '#fde68a' : '#bbf7d0'}`, background: isActive ? '#fefce8' : '#f0fdf4', color: isActive ? '#92400e' : '#15803d', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>{isActive ? 'Pause' : 'Resume'}</button>
                        <button onClick={() => setConfirmDeleteId(rec.id)} style={{ padding: '5px 10px', borderRadius: 6, border: '1px solid #fecaca', background: '#fff', color: '#dc2626', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>Delete</button>
                      </>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Delete confirmation */}
      {confirmDeleteId && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 2000, padding: 16 }}>
          <div style={{ background: '#fff', borderRadius: 14, padding: 28, width: '100%', maxWidth: 380, boxShadow: '0 20px 60px rgba(0,0,0,0.18)' }}>
            <h3 style={{ margin: '0 0 10px', fontSize: 17, fontWeight: 700, color: '#0f172a' }}>Delete Recurring Invoice?</h3>
            <p style={{ color: '#64748b', fontSize: 14, marginBottom: 22 }}>This cannot be undone. No further invoices will be generated.</p>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
              <button onClick={() => setConfirmDeleteId(null)} style={{ padding: '9px 18px', borderRadius: 8, border: '1px solid #e2e8f0', background: '#fff', color: '#64748b', fontWeight: 600, fontSize: 14, cursor: 'pointer' }}>Cancel</button>
              <button onClick={() => { onDelete(confirmDeleteId); setConfirmDeleteId(null) }} style={{ padding: '9px 18px', borderRadius: 8, border: 'none', background: '#ef4444', color: '#fff', fontWeight: 600, fontSize: 14, cursor: 'pointer' }}>Delete</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Reminder Modal ───────────────────────────────────────────────────────────

function ReminderModal({ invoice, clients, settings, onClose, onReminderSent }) {
  const client       = clients.find(c => c.id === invoice?.client_id)
  const clientName   = client?.company_name || client?.name || 'Valued Client'
  const clientEmail  = client?.email || ''
  const businessName = settings?.business_name || ''
  const businessEmail = settings?.email || settings?.smtp_user || ''

  const smtp = {
    host:      settings?.smtp_host      || '',
    port:      settings?.smtp_port      || '587',
    user:      settings?.smtp_user      || '',
    password:  settings?.smtp_password  || '',
    from_name: settings?.smtp_from_name || businessName || '',
  }

  function buildDefault() {
    const invNum = invoice?.invoice_number || '—'
    const total = invoice?.total ?? 0
    const amountPaid = invoice?.amount_paid ?? 0
    const balanceDue = Math.max(0, total - amountPaid)
    const isPartial = invoice?.status === 'partial'
    // For partial invoices the reminder is about what's still outstanding,
    // not the full invoice amount.
    const amount = fmt(isPartial ? balanceDue : total)
    const issued = invoice?.issue_date || '—'
    const due    = invoice?.due_date   || '—'

    const configured = fillMessageTemplate(settings?.email_overdue_message, {
      clientName:    clientName,
      invoiceNumber: invNum,
      amount:        amount,
      dueDate:       due,
      businessName:  businessName,
    })
    if (configured.trim()) {
      return isPartial
        ? `${configured}\n\nOutstanding balance: ${fmt(balanceDue)} (${fmt(amountPaid)} already paid of ${fmt(total)} total).`
        : configured
    }

    return [
      `This is a friendly reminder that invoice ${invNum} for ${amount}${isPartial ? ' (outstanding balance)' : ''} issued on ${issued} is still outstanding.`,
      '',
      `Due Date: ${due}`,
      isPartial ? `Amount Paid: ${fmt(amountPaid)}` : null,
      `Amount Due: ${amount}`,
      '',
      `If you have already made payment, please disregard this email or send your proof of payment to ${businessEmail}.`,
      '',
      'Thank you for your prompt attention to this matter.',
    ].filter(Boolean).join('\n')
  }

  const [to,      setTo]      = useState(clientEmail)
  const [subject, setSubject] = useState(`Payment Reminder - Invoice ${invoice?.invoice_number || ''} is Outstanding`)
  const [message, setMessage] = useState(buildDefault)
  const [sending, setSending] = useState(false)
  const [sent,    setSent]    = useState(false)
  const [error,   setError]   = useState('')

  // Escape key
  useEffect(() => {
    const fn = e => { if (e.key === 'Escape' && !sending) onClose() }
    window.addEventListener('keydown', fn)
    return () => window.removeEventListener('keydown', fn)
  }, [sending, onClose])

  async function handleSend() {
    if (!to.trim()) { setError('Recipient email is required.'); return }
    const isGmailProvider = settings?.email_provider === 'gmail'
    if (isGmailProvider && !settings?.gmail_access_token) {
      setError('Gmail not connected. Please connect Gmail in Settings.')
      return
    }
    if (!isGmailProvider && (!smtp.host || !smtp.user || !smtp.password)) {
      setError('SMTP not configured. Go to Settings → Email Settings.')
      return
    }
    setSending(true)
    setError('')
    try {
      const html = generateReminderEmail({
        businessName,
        businessEmail,
        businessPhone: settings?.phone  || '',
        logoUrl:       settings?.logo_url || settings?.logo_path || '',
        primaryColor:  settings?.primary_color || '#14b8a6',
        clientName,
        invoiceNumber: invoice?.invoice_number || '',
        amount:        invoice?.total ?? 0,
        issueDate:     invoice?.issue_date || '',
        dueDate:       invoice?.due_date   || '',
        customMessage: message.trim(),
      })

      // Build a PDF of the invoice to attach to the reminder
      // Built from freshly loaded stored data. A reminder is a send action, so an
      // invoice whose lines don't match its total blocks it entirely.
      const [fresh, invoicePayments] = await Promise.all([
        loadDocument(supabase, 'invoice', invoice.id),
        getPayments(supabase, invoice.id),
      ])
      if (!checkIntegrity(fresh.header, fresh.items).ok || fresh.items.length === 0) {
        throw new Error("This invoice's line items don't match its total — some lines may be missing. Open the invoice and check it before sending a reminder.")
      }
      const pdfData = {
        ...fresh.header,
        client_name:    client?.name || '',
        client_company: client?.company_name || '',
        client_email:   client?.email || '',
        client_phone:   client?.phone || '',
        client_address: client?.address || '',
        items:          fresh.items,
        payments:       invoicePayments,
      }
      const pdfBuffer = await buildPdfBuffer(pdfData, settings, 'INVOICE')

      const { data: { user: authUser } } = await supabase.auth.getUser()

      await sendEmail({
        supabase,
        userId:      authUser?.id,
        profile:     settings,
        to:          to.trim(),
        subject:     subject.trim(),
        html,
        pdfBase64:   pdfBuffer ? arrayBufferToBase64(pdfBuffer) : null,
        pdfFilename: `Invoice-${invoice?.invoice_number || 'reminder'}.pdf`,
      })

      setSent(true)
      onReminderSent()
    } catch (e) {
      setError(e.message)
    } finally {
      setSending(false)
    }
  }

  const iStyle = {
    width: '100%', padding: '9px 12px', borderRadius: 8, fontSize: 14,
    border: '1px solid #e2e8f0', background: '#f8fafc', color: '#0f172a',
    outline: 'none', boxSizing: 'border-box', fontFamily: 'inherit',
  }

  return (
    <div style={{
      position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.5)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 2000,
    }} onMouseDown={e => e.target === e.currentTarget && !sending && onClose()}>
      <div style={{
        background: '#fff', borderRadius: 14, width: 520, maxWidth: '92vw',
        boxShadow: '0 20px 60px rgba(0,0,0,0.2)',
        display: 'flex', flexDirection: 'column', maxHeight: '88vh',
      }}>
        {/* Header */}
        <div style={{ padding: '16px 22px', borderBottom: '1px solid #e2e8f0', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexShrink: 0 }}>
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: '#0f172a', display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ color: '#d97706' }}>🔔</span> Send Payment Reminder
          </h2>
          <button onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#94a3b8', fontSize: 22, lineHeight: 1, padding: '2px 4px' }}>×</button>
        </div>

        {sent ? (
          /* ── Success ── */
          <div style={{ padding: '44px 32px', textAlign: 'center' }}>
            <div style={{ fontSize: 44, marginBottom: 12 }}>✓</div>
            <h3 style={{ margin: '0 0 8px', color: '#0f172a', fontSize: 17 }}>Reminder Sent</h3>
            <p style={{ color: '#64748b', fontSize: 14, margin: '0 0 24px' }}>Payment reminder sent to {to}.</p>
            <button onClick={onClose} style={{ padding: '9px 22px', borderRadius: 8, border: 'none', background: '#14b8a6', color: '#fff', fontWeight: 600, fontSize: 14, cursor: 'pointer' }}>Close</button>
          </div>
        ) : (
          <>
            {/* Body */}
            <div style={{ padding: 22, display: 'flex', flexDirection: 'column', gap: 14, overflowY: 'auto', flex: 1 }}>
              {error && (
                <div style={{ background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8, padding: '10px 14px', color: '#dc2626', fontSize: 13 }}>
                  ⚠ {error}
                </div>
              )}
              <div>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#64748b', marginBottom: 5 }}>To</label>
                <input value={to} onChange={e => setTo(e.target.value)} type="email" placeholder="client@example.com" style={iStyle} />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#64748b', marginBottom: 5 }}>Subject</label>
                <input value={subject} onChange={e => setSubject(e.target.value)} style={iStyle} />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#64748b', marginBottom: 5 }}>Message</label>
                <textarea value={message} onChange={e => setMessage(e.target.value)} rows={11}
                  style={{ ...iStyle, resize: 'vertical', lineHeight: 1.6 }} />
              </div>
            </div>

            {/* Footer */}
            <div style={{ padding: '14px 22px', borderTop: '1px solid #e2e8f0', display: 'flex', gap: 10, justifyContent: 'flex-end', flexShrink: 0 }}>
              <button onClick={onClose} disabled={sending}
                style={{ padding: '9px 18px', borderRadius: 8, border: '1px solid #e2e8f0', background: '#fff', color: '#64748b', fontWeight: 600, fontSize: 14, cursor: 'pointer' }}>
                Cancel
              </button>
              <button onClick={handleSend} disabled={sending}
                style={{ padding: '9px 22px', borderRadius: 8, border: 'none', background: '#d97706', color: '#fff', fontWeight: 600, fontSize: 14, cursor: sending ? 'not-allowed' : 'pointer', opacity: sending ? 0.7 : 1 }}
                onMouseEnter={e => { if (!sending) e.currentTarget.style.background = '#b45309' }}
                onMouseLeave={e => { e.currentTarget.style.background = '#d97706' }}>
                {sending ? 'Sending…' : 'Send Reminder'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

// ─── List View ────────────────────────────────────────────────────────────────

const STATUS_TABS = ['all', 'draft', 'sent', 'partial', 'paid', 'overdue']

function ListView({ invoices, onNew, onRecurring, onSelect, onOpenReminder, onRecordPayment, onDelete, onBulkDelete, isReadOnly }) {
  const [tab, setTab]   = useState('all')
  const isMobile        = useIsMobile()
  const navigate        = useNavigate()
  const filtered        = tab === 'all' ? invoices : invoices.filter(inv => inv.status === tab)

  // Bulk selection (Gmail-style) — cleared whenever the visible set changes
  // (tab switch, or the underlying list reloading) so a stale checked id
  // can't linger once it's no longer even shown.
  const [selectedIds, setSelectedIds] = useState(() => new Set())
  useEffect(() => { setSelectedIds(new Set()) }, [tab])
  useEffect(() => {
    setSelectedIds(prev => {
      const validIds = new Set(invoices.map(inv => inv.id))
      const next = new Set([...prev].filter(id => validIds.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [invoices])

  function toggleSelected(id) {
    setSelectedIds(prev => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  function toggleSelectAll() {
    setSelectedIds(prev =>
      prev.size === filtered.length ? new Set() : new Set(filtered.map(inv => inv.id))
    )
  }

  const tabStyle = (active) => ({
    padding:    isMobile ? '5px 12px' : '6px 14px',
    borderRadius: 20,
    fontSize:   isMobile ? 12 : 13,
    fontWeight: 600,
    cursor:     'pointer',
    border:     'none',
    background: active ? '#14b8a6' : 'transparent',
    color:      active ? '#fff' : '#64748b',
    whiteSpace: 'nowrap',
    flexShrink: 0,
  })

  const emptyState = (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '56px 0', color: '#94a3b8' }}>
      <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#cbd5e1" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ marginBottom: 12 }}>
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>
      </svg>
      <p style={{ fontSize: 14, margin: 0 }}>{tab === 'all' ? 'No invoices yet' : `No ${tab} invoices`}</p>
      {tab === 'all' && <p style={{ fontSize: 12, marginTop: 4 }}>
        {isMobile ? 'Tap the + button to create one.' : 'Click "New Invoice" to create one.'}
      </p>}
    </div>
  )

  return (
    <div style={{ padding: isMobile ? 16 : 32, height: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column' }}>

      {/* ── Bulk-selection action bar (Gmail-style) — appears once at least
           one row is checked, sits above the normal page header ── */}
      {selectedIds.size > 0 && (
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          gap: 10, padding: isMobile ? '10px 14px' : '10px 18px',
          marginBottom: isMobile ? 10 : 14, borderRadius: 10,
          background: '#0f172a', color: '#fff', flexShrink: 0,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
            <button
              onClick={() => setSelectedIds(new Set())}
              title="Clear selection"
              style={{ background: 'none', border: 'none', color: '#fff', cursor: 'pointer', display: 'flex', padding: 4, opacity: 0.8 }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
            <span style={{ fontSize: 14, fontWeight: 600, whiteSpace: 'nowrap' }}>{selectedIds.size} selected</span>
          </div>
          {!isReadOnly && (
            <button
              onClick={() => onBulkDelete([...selectedIds])}
              style={{
                display: 'flex', alignItems: 'center', gap: 6, background: '#ef4444', color: '#fff',
                border: 'none', borderRadius: 8, padding: '8px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer', flexShrink: 0,
              }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="3 6 5 6 21 6" /><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6" /><path d="M10 11v6M14 11v6M9 6V4a1 1 0 011-1h4a1 1 0 011 1v2" />
              </svg>
              Delete
            </button>
          )}
        </div>
      )}

      {/* ── Page header ── */}
      <div style={{
        display:        'flex',
        alignItems:     'center',
        justifyContent: 'space-between',
        marginBottom:   isMobile ? 12 : 20,
        flexShrink:     0,
      }}>
        {/* Title — hidden on mobile (MobileHeader shows page name) */}
        {!isMobile && (
          <div>
            <h1 style={{ fontSize: 24, fontWeight: 700, color: '#0f172a', marginBottom: 4 }}>Invoices</h1>
            <p style={{ color: '#64748b', fontSize: 14, margin: 0 }}>Manage and track all your invoices.</p>
          </div>
        )}

        <div style={{
          display:        'flex',
          gap:            isMobile ? 8 : 10,
          alignItems:     'center',
          width:          isMobile ? '100%' : 'auto',
          justifyContent: isMobile ? 'space-between' : 'flex-end',
        }}>
          {/* Recurring — text link on mobile, full button on desktop */}
          {isMobile ? (
            <button
              data-tutorial="recurring"
              onClick={onRecurring}
              style={{ background: 'none', border: 'none', color: '#14b8a6', fontSize: 13, fontWeight: 600, cursor: 'pointer', padding: '4px 0', display: 'flex', alignItems: 'center', gap: 5 }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M17 1l4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/>
                <path d="M7 23l-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>
              </svg>
              Recurring
            </button>
          ) : (
            <button
              data-tutorial="recurring"
              onClick={onRecurring}
              style={{ background: '#fff', color: '#475569', border: '1px solid #e2e8f0', borderRadius: 8, padding: '10px 16px', fontSize: 14, fontWeight: 600, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 7 }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M17 1l4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/>
                <path d="M7 23l-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>
              </svg>
              Recurring
            </button>
          )}

          {/* New Invoice button — desktop only; mobile uses the FAB below */}
          {!isMobile && (
            <button
              data-tutorial="new-invoice"
              onClick={isReadOnly ? undefined : onNew}
              disabled={isReadOnly}
              title={isReadOnly ? READONLY_MSG : undefined}
              style={{ background: '#14b8a6', color: '#fff', border: 'none', borderRadius: 8, padding: '10px 18px', fontSize: 14, fontWeight: 600, cursor: isReadOnly ? 'not-allowed' : 'pointer', opacity: isReadOnly ? 0.45 : 1 }}
            >
              + New Invoice
            </button>
          )}

          <HelpButton page="invoices" />
        </div>
      </div>

      {/* ── Status tabs — scrollable on mobile ── */}
      <div
        className={isMobile ? 'fb-filter-scroll' : undefined}
        style={{
          display:                 'flex',
          gap:                     4,
          marginBottom:            isMobile ? 12 : 16,
          flexShrink:              0,
          overflowX:               isMobile ? 'auto'  : 'visible',
          WebkitOverflowScrolling: isMobile ? 'touch' : undefined,
          scrollbarWidth:          isMobile ? 'none'  : undefined,
          msOverflowStyle:         isMobile ? 'none'  : undefined,
          paddingBottom:           isMobile ? 2 : 0,
        }}
      >
        {STATUS_TABS.map(t => (
          <button key={t} onClick={() => setTab(t)} style={tabStyle(tab === t)}>
            {t === 'all' ? 'All' : STATUS_META[t]?.label || t}
          </button>
        ))}
      </div>

      {/* ── Invoice list ── */}
      {isMobile ? (
        /* Mobile: card list */
        <div style={{ flex: 1, overflowY: 'auto', paddingBottom: 80 }}>
          {filtered.length === 0 ? emptyState : filtered.map(inv => (
            <MobileInvoiceCard
              key={inv.id}
              inv={inv}
              onSelect={onSelect}
              onOpenReminder={onOpenReminder}
              onRecordPayment={onRecordPayment}
              onDelete={onDelete}
              isReadOnly={isReadOnly}
              selected={selectedIds.has(inv.id)}
              onToggleSelect={toggleSelected}
            />
          ))}
        </div>
      ) : (
        /* Desktop: table (unchanged) */
        <div className="invoices-table" style={{ background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0', boxShadow: '0 1px 3px rgba(0,0,0,0.04)', overflow: 'hidden', flex: 1, display: 'flex', flexDirection: 'column' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '28px 140px 1fr 110px 110px 120px 130px 110px 32px', padding: '12px 20px', borderBottom: '1px solid #f1f5f9', background: '#f8fafc', flexShrink: 0, alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={filtered.length > 0 && selectedIds.size === filtered.length}
              onChange={toggleSelectAll}
              style={{ width: 15, height: 15, accentColor: '#14b8a6', cursor: 'pointer' }}
            />
            {['Invoice #', 'Client', 'Issue Date', 'Due Date', 'Total', 'Status', 'Paid Date', ''].map(h => (
              <span key={h} style={{ fontSize: 12, fontWeight: 600, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{h}</span>
            ))}
          </div>
          <div style={{ flex: 1, overflowY: 'auto' }}>
            {filtered.length === 0 ? emptyState : (
              filtered.map(inv => (
                <div key={inv.id} onClick={() => onSelect(inv)}
                  style={{ display: 'grid', gridTemplateColumns: '28px 140px 1fr 110px 110px 120px 130px 110px 32px', padding: '14px 20px', borderBottom: '1px solid #f9fafb', cursor: 'pointer', alignItems: 'center' }}
                  onMouseEnter={e => e.currentTarget.style.background = '#f8fafc'}
                  onMouseLeave={e => e.currentTarget.style.background = '#fff'}>
                  <input
                    type="checkbox"
                    checked={selectedIds.has(inv.id)}
                    onClick={e => e.stopPropagation()}
                    onChange={() => toggleSelected(inv.id)}
                    style={{ width: 15, height: 15, accentColor: '#14b8a6', cursor: 'pointer' }}
                  />
                  <div>
                    <span style={{ fontSize: 13, fontWeight: 600, color: '#0f172a', display: 'block' }}>{inv.invoice_number}</span>
                    {inv.from_estimate && (
                      <LinkPill
                        label={`from ${inv.from_estimate.estimate_number}`}
                        title={`View quote ${inv.from_estimate.estimate_number}`}
                        onClick={() => navigate('/estimates', { state: { openId: inv.from_estimate.id } })}
                      />
                    )}
                  </div>
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 600, color: '#0f172a' }}>{inv.client_name || '—'}</div>
                    {inv.client_company && <div style={{ fontSize: 12, color: '#94a3b8' }}>{inv.client_company}</div>}
                  </div>
                  <span style={{ fontSize: 13, color: '#475569' }}>{inv.issue_date}</span>
                  <span style={{ fontSize: 13, color: inv.status === 'overdue' ? '#dc2626' : '#475569', fontWeight: inv.status === 'overdue' ? 600 : 400 }}>{inv.due_date || '—'}</span>
                  {inv.status === 'partial' ? (
                    <div>
                      <span style={{ fontSize: 12, fontWeight: 600, color: '#b45309', display: 'block' }}>{fmt(getBalanceDue(inv))} due</span>
                      <span style={{ fontSize: 11, color: '#94a3b8' }}>of {fmt(inv.total)}</span>
                    </div>
                  ) : (
                    <span style={{ fontSize: 13, fontWeight: 600, color: '#0f172a' }}>{fmt(inv.total)}</span>
                  )}
                  <InvoiceStatusPill inv={inv} />
                  <InvoicePaidDatePill inv={inv} />
                  {inv.status !== 'paid' && inv.status !== 'draft' && inv.due_date && inv.due_date < todayStr() ? (
                    <span
                      onClick={e => { e.stopPropagation(); onOpenReminder(inv) }}
                      title="Send payment reminder"
                      style={{ fontSize: 16, lineHeight: 1, cursor: 'pointer', display: 'inline-flex', color: '#d97706' }}
                    >🔔</span>
                  ) : <span />}
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* ── FAB — mobile only (New Invoice floating action button) ── */}
      {isMobile && !isReadOnly && (
        <button
          data-tutorial="new-invoice"
          onClick={onNew}
          title="New Invoice"
          style={{
            position:   'fixed',
            bottom:     80,
            right:      16,
            width:      56,
            height:     56,
            borderRadius: '50%',
            background: 'var(--primary, #14b8a6)',
            color:      '#fff',
            border:     'none',
            boxShadow:  '0 4px 20px rgba(0,0,0,0.24)',
            cursor:     'pointer',
            display:    'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex:     50,
          }}
        >
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <line x1="12" y1="5" x2="12" y2="19"/>
            <line x1="5" y1="12" x2="19" y2="12"/>
          </svg>
        </button>
      )}
    </div>
  )
}

// ─── Main Page ────────────────────────────────────────────────────────────────

export default function Invoices() {
  const location    = useLocation()
  const navigate     = useNavigate()
  const { user }    = useAuth()
  const trialStatus = useTrialStatus()
  const isReadOnly  = trialStatus?.isReadOnly ?? false

  // Shared data from the global cache (no per-page fetch needed)
  const { clients, catalog, profile: settings, refreshClients } = useAppData()

  // view: 'list' | 'form' | 'recurring' | 'recurring-form'
  const [view, setView]                     = useState('list')
  const [editing, setEditing]               = useState(null)
  const [invoices, setInvoices]             = useState([])
  const [loading, setLoading]               = useState(true)
  const [toast, setToast]                   = useState(null)
  const [recurring, setRecurring]           = useState([])
  const [editingRecurring, setEditingRecurring] = useState(null)
  const [reminderInvoice,      setReminderInvoice]      = useState(null)
  // Mobile list-view actions: mark-paid and delete without opening the full form
  const [markPaidListInv,      setMarkPaidListInv]      = useState(null)
  const [deleteListConfirmInv, setDeleteListConfirmInv] = useState(null)
  const [deletingFromList,     setDeletingFromList]     = useState(false)
  const [bulkDeleteIds,        setBulkDeleteIds]        = useState(null)
  const [bulkDeleting,         setBulkDeleting]         = useState(false)
  const [pendingMarkPaidMethod, setPendingMarkPaidMethod] = useState(null)
  const [showMarkPaidEmailModalList, setShowMarkPaidEmailModalList] = useState(false)
  const [sendingPaymentEmailList, setSendingPaymentEmailList] = useState(false)
  // Record Payment (partial payments) from the mobile list-view menu
  const [recordPaymentListInv, setRecordPaymentListInv] = useState(null)
  const [thankYouEmailListInv, setThankYouEmailListInv] = useState(null)
  const [sendingThankYouEmailList, setSendingThankYouEmailList] = useState(false)

  // load() only fetches invoices — clients/settings/catalog come from AppDataContext
  const load = useCallback(async () => {
    if (!user) return
    setLoading(true)
    const { data: rawInvData } = await supabase
      .from('invoices')
      .select('*')
      .eq('user_id', user.id)
      .order('issue_date', { ascending: false })

    // Auto-overdue: update any invoice past due_date that isn't already paid/overdue.
    // Excludes 'partial' too — flipping a partially-paid invoice to 'overdue' here would
    // silently wipe its partial status (and drop it out of Dashboard's totalCollected)
    // while leaving amount_paid untouched, since this update only ever touches `status`.
    const todayIso = new Date().toISOString().slice(0, 10)
    const overdueIds = (rawInvData ?? [])
      .filter(inv => inv.due_date && inv.due_date < todayIso && inv.status !== 'paid' && inv.status !== 'overdue' && inv.status !== 'partial')
      .map(inv => inv.id)
    if (overdueIds.length > 0) {
      await supabase.from('invoices').update({ status: 'overdue' }).in('id', overdueIds)
    }

    // Batch-fetch the source estimate (if any) for every invoice, so the list
    // can show a "from QT-XXXX" pill without a per-row query.
    const invoiceIds = (rawInvData ?? []).map(inv => inv.id)
    let sourceEstimateByInvoiceId = {}
    if (invoiceIds.length > 0) {
      const { data: estData } = await supabase
        .from('estimates')
        .select('id, estimate_number, converted_invoice_id')
        .in('converted_invoice_id', invoiceIds)
      sourceEstimateByInvoiceId = Object.fromEntries(
        (estData ?? []).map(e => [e.converted_invoice_id, e])
      )
    }

    // Enrich with client names using the globally cached clients list
    const clientMap = {}
    for (const c of clients) clientMap[c.id] = c
    const enriched = (rawInvData ?? []).map(inv => ({
      ...inv,
      status:          overdueIds.includes(inv.id) ? 'overdue' : inv.status,
      client_name:     clientMap[inv.client_id]?.name || '',
      client_company:  clientMap[inv.client_id]?.company_name || '',
      from_estimate:   sourceEstimateByInvoiceId[inv.id] || null, // { id, estimate_number }
    }))

    setInvoices(enriched)
    setLoading(false)
  }, [user, clients])

  const loadRecurring = useCallback(async () => {
    if (!user) return
    const { data } = await supabase
      .from('recurring_invoices')
      .select('*')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
    setRecurring(data ?? [])
  }, [user])

  useEffect(() => { load() }, [load])

  // Open a specific invoice when navigated here with state.openId (e.g. from estimate conversion)
  useEffect(() => {
    const openId = location.state?.openId
    if (!openId || loading) return
    loadDocument(supabase, 'invoice', openId).then(({ header, items }) => {
      setEditing({ ...header, items }); setView('form')
    }).catch(e => setToast({ message: e.message, type: 'error' }))
  }, [location.state?.openId, loading])

  // ── Regular invoice handlers ──────────────────────────────────────────────

  function openNew() { setEditing(null); setView('form') }

  // Auto-open new invoice form when navigated via the quick-create menu
  useEffect(() => {
    if (location.state?.quickCreate && !isReadOnly) {
      openNew()
      window.history.replaceState({}, '')
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-open the Recurring Invoices view when navigated here via the
  // sidebar's dedicated /invoices/recurring link. Two <Route>s rendering the
  // same element at the same tree position do NOT remount it (React just
  // reuses the existing instance), so this has to react to location.pathname
  // itself rather than assume a fresh mount.
  useEffect(() => {
    if (location.pathname === '/invoices/recurring') {
      openRecurringList()
    } else if (view === 'recurring' || view === 'recurring-form') {
      setView('list')
    }
  }, [location.pathname]) // eslint-disable-line react-hooks/exhaustive-deps

  async function openEdit(inv) {
    try {
      const { header, items } = await loadDocument(supabase, 'invoice', inv.id)
      setEditing({ ...header, items }); setView('form')
    } catch (e) {
      setToast({ message: e.message, type: 'error' })
    }
  }

  function handleBack() { setView('list'); setEditing(null); load() }

  async function handleSaved(savedInv) {
    await load()
    setToast({ message: 'Invoice saved.', type: 'success' })
    try {
      const { header, items } = await loadDocument(supabase, 'invoice', savedInv.id)
      setEditing({ ...header, items })
    } catch (e) {
      setToast({ message: e.message, type: 'error' })
    }
  }

  function handleDeleted() {
    load()
    setToast({ message: 'Invoice deleted.', type: 'success' })
    setView('list')
    setEditing(null)
  }

  function openReminder(inv) { setReminderInvoice(inv) }
  function closeReminder()   { setReminderInvoice(null) }
  function handleReminderSent() { setToast({ message: 'Reminder sent successfully.', type: 'success' }) }

  // ── Mobile list-action: mark as paid ─────────────────────────────────────
  async function confirmMarkPaidFromList(paymentMethod, paymentDate) {
    const inv = markPaidListInv
    setMarkPaidListInv(null)
    if (!inv) return
    const payDate = paymentDate || todayStr()
    const { error } = await supabase
      .from('invoices')
      .update({ status: 'paid', payment_method: paymentMethod, paid_at: new Date().toISOString(), amount_paid: inv.total, payment_date: payDate, previous_status: inv.status })
      .eq('id', inv.id).eq('user_id', user.id)
    if (error) { setToast({ message: error.message, type: 'error' }) }
    else { await load(); setToast({ message: 'Invoice marked as paid.', type: 'success' }) }
  }

  // Called from the "Mark Invoice as Paid" thank-you-email modal (mobile list
  // flow). Marks the invoice as paid (unchanged logic above), then optionally
  // sends a payment confirmation email via the user's configured SMTP/relay.
  async function handleConfirmMarkPaidWithEmailFromList({ sendEmail: shouldSend, to, subject, message, paymentDate }) {
    const inv = markPaidListInv
    const paymentMethod = pendingMarkPaidMethod
    setShowMarkPaidEmailModalList(false)
    setPendingMarkPaidMethod(null)
    await confirmMarkPaidFromList(paymentMethod, paymentDate)

    if (!shouldSend || !inv) return

    setSendingPaymentEmailList(true)
    try {
      const client = clients.find(c => c.id === inv.client_id)
      const businessName  = settings?.business_name || ''
      const businessEmail = settings?.email || settings?.smtp_user || ''
      const smtp = {
        host:      settings?.smtp_host      || '',
        port:      settings?.smtp_port      || '587',
        user:      settings?.smtp_user      || '',
        password:  settings?.smtp_password  || '',
        from_name: settings?.smtp_from_name || businessName || '',
      }
      const isGmailProvider = settings?.email_provider === 'gmail'
      if (!to) return
      if (isGmailProvider && !settings?.gmail_access_token) return
      if (!isGmailProvider && (!smtp.host || !smtp.user || !smtp.password)) return

      const html = generatePaymentConfirmationEmail({
        businessName,
        businessEmail,
        businessPhone: settings?.phone    || '',
        logoUrl:       settings?.logo_url || settings?.logo_path || '',
        primaryColor:  settings?.primary_color || '#14b8a6',
        clientName:    client?.company_name || client?.name || '',
        invoiceNumber: inv.invoice_number,
        amount:        inv.total,
        customMessage: message,
      })

      // Build a PDF of the now-paid invoice (with PAID watermark) to attach
      let pdfBuffer
      try {
        const [fresh, invoicePayments] = await Promise.all([
          loadDocument(supabase, 'invoice', inv.id),
          getPayments(supabase, inv.id),
        ])
        if (!checkIntegrity(fresh.header, fresh.items).ok) throw new Error("the invoice's lines don't match its total")
        const pdfData = {
          ...fresh.header,
          amount_paid:    fresh.header.total,
          status:         'paid',
          payment_date:   paymentDate || todayStr(),
          client_name:    client?.name || '',
          client_company: client?.company_name || '',
          client_email:   client?.email || '',
          client_phone:   client?.phone || '',
          client_address: client?.address || '',
          items:          fresh.items,
          payments:       invoicePayments,
        }
        pdfBuffer = await buildPdfBuffer(pdfData, settings, 'INVOICE')
      } catch (pdfErr) {
        pdfBuffer = undefined
        setToast({ message: `The payment confirmation email is being sent without the PDF attachment: ${pdfErr.message}`, type: 'error' })
      }

      const { data: { user: authUser } } = await supabase.auth.getUser()

      await sendEmail({
        supabase,
        userId:      authUser?.id,
        profile:     settings,
        to,
        subject,
        html,
        pdfBase64:   pdfBuffer ? arrayBufferToBase64(pdfBuffer) : null,
        pdfFilename: `Invoice-${inv.invoice_number || 'paid'}.pdf`,
      })
    } catch (e) {
      setToast({ message: `The invoice was marked as paid, but the confirmation email could not be sent: ${e.message}`, type: 'error' })
    } finally {
      setSendingPaymentEmailList(false)
    }
  }

  // Called from the thank-you-email modal after a Record Payment (mobile list
  // flow) brought an invoice to fully paid. Unlike handleConfirmMarkPaidWithEmailFromList
  // above, the DB update already happened inside RecordPaymentModal/payments.js
  // — this only sends the optional payment-confirmation email.
  async function handleThankYouEmailListConfirm({ sendEmail: shouldSend, to, subject, message }) {
    const inv = thankYouEmailListInv
    setThankYouEmailListInv(null)
    if (!shouldSend || !inv) return

    setSendingThankYouEmailList(true)
    try {
      const client = clients.find(c => c.id === inv.client_id)
      const businessName  = settings?.business_name || ''
      const businessEmail = settings?.email || settings?.smtp_user || ''
      const smtp = {
        host:      settings?.smtp_host      || '',
        port:      settings?.smtp_port      || '587',
        user:      settings?.smtp_user      || '',
        password:  settings?.smtp_password  || '',
        from_name: settings?.smtp_from_name || businessName || '',
      }
      const isGmailProvider = settings?.email_provider === 'gmail'
      if (!to) return
      if (isGmailProvider && !settings?.gmail_access_token) return
      if (!isGmailProvider && (!smtp.host || !smtp.user || !smtp.password)) return

      const html = generatePaymentConfirmationEmail({
        businessName,
        businessEmail,
        businessPhone: settings?.phone    || '',
        logoUrl:       settings?.logo_url || settings?.logo_path || '',
        primaryColor:  settings?.primary_color || '#14b8a6',
        clientName:    client?.company_name || client?.name || '',
        invoiceNumber: inv.invoice_number,
        amount:        inv.total,
        customMessage: message,
      })

      let pdfBuffer
      try {
        const [fresh, invoicePayments] = await Promise.all([
          loadDocument(supabase, 'invoice', inv.id),
          getPayments(supabase, inv.id),
        ])
        if (!checkIntegrity(fresh.header, fresh.items).ok) throw new Error("the invoice's lines don't match its total")
        const pdfData = {
          ...fresh.header,
          client_name:    client?.name || '',
          client_company: client?.company_name || '',
          client_email:   client?.email || '',
          client_phone:   client?.phone || '',
          client_address: client?.address || '',
          items:          fresh.items,
          payments:       invoicePayments,
        }
        pdfBuffer = await buildPdfBuffer(pdfData, settings, 'INVOICE')
      } catch (pdfErr) {
        pdfBuffer = undefined
        setToast({ message: `The payment confirmation email is being sent without the PDF attachment: ${pdfErr.message}`, type: 'error' })
      }

      const { data: { user: authUser } } = await supabase.auth.getUser()

      await sendEmail({
        supabase,
        userId:      authUser?.id,
        profile:     settings,
        to,
        subject,
        html,
        pdfBase64:   pdfBuffer ? arrayBufferToBase64(pdfBuffer) : null,
        pdfFilename: `Invoice-${inv.invoice_number || 'paid'}.pdf`,
      })
    } catch (e) {
      setToast({ message: `The payment was recorded, but the confirmation email could not be sent: ${e.message}`, type: 'error' })
    } finally {
      setSendingThankYouEmailList(false)
    }
  }

  // ── Mobile list-action: delete ────────────────────────────────────────────
  async function handleDeleteFromList() {
    const inv = deleteListConfirmInv
    if (!inv) return
    setDeletingFromList(true)
    const { error } = await supabase.from('invoices').delete().eq('id', inv.id).eq('user_id', user.id)
    setDeletingFromList(false)
    setDeleteListConfirmInv(null)
    if (error) { setToast({ message: error.message, type: 'error' }) }
    else { await load(); setToast({ message: 'Invoice deleted.', type: 'success' }) }
  }

  // ── Bulk delete from list ─────────────────────────────────────────────────
  async function handleBulkDelete() {
    const ids = bulkDeleteIds
    if (!ids || ids.length === 0) return
    setBulkDeleting(true)
    const { error } = await supabase.from('invoices').delete().in('id', ids).eq('user_id', user.id)
    setBulkDeleting(false)
    setBulkDeleteIds(null)
    if (error) { setToast({ message: error.message, type: 'error' }) }
    else { await load(); setToast({ message: `${ids.length} invoice${ids.length === 1 ? '' : 's'} deleted.`, type: 'success' }) }
  }

  // ── Recurring invoice handlers ────────────────────────────────────────────

  function openRecurringList() {
    loadRecurring()
    setView('recurring')
    if (location.pathname !== '/invoices/recurring') {
      navigate('/invoices/recurring', { replace: true })
    }
  }

  function openNewRecurring() {
    setEditingRecurring(null)
    setView('recurring-form')
  }

  function openEditRecurring(rec) {
    setEditingRecurring(rec)
    setView('recurring-form')
  }

  async function handleRecurringSaved(data) {
    await loadRecurring()
    const msg = data?._firstInvoiceCreated
      ? 'Recurring invoice set up. Your first invoice has been created and is ready to send.'
      : 'Recurring invoice saved.'
    setToast({ message: msg, type: 'success' })
    setView('recurring')
    setEditingRecurring(null)
  }

  async function handleRecurringPauseResume(rec) {
    const newActive = !rec.is_active
    const { error } = await supabase
      .from('recurring_invoices')
      .update({ is_active: newActive })
      .eq('id', rec.id)
      .eq('user_id', user.id)
    if (!error) {
      setRecurring(prev => prev.map(r => r.id === rec.id ? { ...r, is_active: newActive } : r))
      setToast({ message: newActive ? 'Recurring invoice resumed.' : 'Recurring invoice paused.', type: 'success' })
    } else {
      setToast({ message: error.message, type: 'error' })
    }
  }

  async function handleRecurringDelete(id) {
    const { error } = await supabase
      .from('recurring_invoices')
      .delete()
      .eq('id', id)
      .eq('user_id', user.id)
    if (!error) {
      setRecurring(prev => prev.filter(r => r.id !== id))
      setToast({ message: 'Recurring invoice deleted.', type: 'success' })
    } else {
      setToast({ message: error.message, type: 'error' })
    }
  }

  if (loading && view === 'list') {
    return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: '#94a3b8', fontSize: 14 }}>Loading…</div>
  }

  return (
    <>
      <style>{`@keyframes fadeSlideUp { from { opacity: 0; transform: translateX(-50%) translateY(12px); } to { opacity: 1; transform: translateX(-50%) translateY(0); } }`}</style>

      {view === 'list' && (
        <ListView
          invoices={invoices}
          onNew={openNew}
          onRecurring={openRecurringList}
          onSelect={openEdit}
          onOpenReminder={openReminder}
          onRecordPayment={inv => setRecordPaymentListInv(inv)}
          onDelete={inv  => setDeleteListConfirmInv(inv)}
          onBulkDelete={ids => setBulkDeleteIds(ids)}
          isReadOnly={isReadOnly}
        />
      )}

      {view === 'form' && (
        <InvoiceForm
          invoice={editing}
          clients={clients}
          catalog={catalog}
          settings={settings}
          onBack={handleBack}
          onSaved={handleSaved}
          onDeleted={handleDeleted}
          isReadOnly={isReadOnly}
        />
      )}

      {view === 'recurring' && (
        <RecurringList
          recurring={recurring}
          clients={clients}
          onNew={openNewRecurring}
          onEdit={openEditRecurring}
          onPauseResume={handleRecurringPauseResume}
          onDelete={handleRecurringDelete}
          onBack={() => { setView('list'); navigate('/invoices', { replace: true }) }}
          isReadOnly={isReadOnly}
        />
      )}

      {view === 'recurring-form' && (
        <RecurringForm
          recurringInvoice={editingRecurring}
          clients={clients}
          catalog={catalog}
          settings={settings}
          onBack={() => { setView('recurring'); setEditingRecurring(null) }}
          onSaved={handleRecurringSaved}
          isReadOnly={isReadOnly}
        />
      )}

      {reminderInvoice && (
        <ReminderModal
          invoice={reminderInvoice}
          clients={clients}
          settings={settings}
          onClose={closeReminder}
          onReminderSent={() => { closeReminder(); handleReminderSent() }}
        />
      )}

      {/* ── Mobile: PaymentMethodModal triggered from list card ── */}
      {markPaidListInv && !showMarkPaidEmailModalList && (
        <PaymentMethodModal
          methods={(() => {
            const raw = settings?.payment_methods
            if (raw) { try { const p = JSON.parse(raw); if (Array.isArray(p) && p.length) return p } catch (_) {} }
            return ['Cash', 'EFT / Bank Transfer', 'Credit Card', 'Debit Card']
          })()}
          defaultMethod={settings?.default_payment_method || ''}
          onConfirm={(method) => { setPendingMarkPaidMethod(method); setShowMarkPaidEmailModalList(true) }}
          onCancel={() => setMarkPaidListInv(null)}
        />
      )}

      {/* ── Mobile: Mark as Paid thank-you-email modal ── */}
      {markPaidListInv && showMarkPaidEmailModalList && (
        <MarkAsPaidEmailModal
          invoiceNumber={markPaidListInv.invoice_number}
          amount={markPaidListInv.total}
          clientName={markPaidListInv.client_company || markPaidListInv.client_name || ''}
          clientEmail={clients.find(c => c.id === markPaidListInv.client_id)?.email || ''}
          businessName={settings?.business_name || ''}
          saving={sendingPaymentEmailList}
          onConfirm={handleConfirmMarkPaidWithEmailFromList}
          onCancel={() => { setShowMarkPaidEmailModalList(false); setPendingMarkPaidMethod(null); setMarkPaidListInv(null) }}
        />
      )}

      {/* ── Mobile: Record Payment (partial payments) ── */}
      {recordPaymentListInv && (
        <RecordPaymentModal
          invoice={recordPaymentListInv}
          supabase={supabase}
          onClose={() => setRecordPaymentListInv(null)}
          onPaymentRecorded={async (updatedInvoice) => {
            await load()
            if (updatedInvoice.status === 'paid') {
              setThankYouEmailListInv(updatedInvoice)
            }
          }}
        />
      )}

      {/* ── Mobile: thank-you-email modal after a payment reaches full amount ── */}
      {thankYouEmailListInv && (
        <MarkAsPaidEmailModal
          invoiceNumber={thankYouEmailListInv.invoice_number}
          amount={thankYouEmailListInv.total}
          clientName={thankYouEmailListInv.client_company || thankYouEmailListInv.client_name || clients.find(c => c.id === thankYouEmailListInv.client_id)?.company_name || ''}
          clientEmail={clients.find(c => c.id === thankYouEmailListInv.client_id)?.email || ''}
          businessName={settings?.business_name || ''}
          saving={sendingThankYouEmailList}
          onConfirm={handleThankYouEmailListConfirm}
          onCancel={() => setThankYouEmailListInv(null)}
        />
      )}

      {/* ── Mobile: Delete confirmation triggered from list card ── */}
      {deleteListConfirmInv && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 2000 }}>
          <div style={{ background: '#fff', borderRadius: 14, padding: 28, width: 340, maxWidth: '92vw', boxShadow: '0 20px 60px rgba(0,0,0,0.18)' }}>
            <h3 style={{ margin: '0 0 10px', fontSize: 17, fontWeight: 700, color: '#0f172a' }}>Delete Invoice?</h3>
            <p style={{ color: '#64748b', fontSize: 14, marginBottom: 22 }}>
              Delete <strong>{deleteListConfirmInv.invoice_number}</strong>? This cannot be undone.
            </p>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
              <button onClick={() => setDeleteListConfirmInv(null)}
                style={{ padding: '9px 18px', borderRadius: 8, border: '1px solid #e2e8f0', background: '#fff', color: '#64748b', fontWeight: 600, fontSize: 14, cursor: 'pointer' }}>
                Cancel
              </button>
              <button onClick={handleDeleteFromList} disabled={deletingFromList}
                style={{ padding: '9px 18px', borderRadius: 8, border: 'none', background: '#ef4444', color: '#fff', fontWeight: 600, fontSize: 14, cursor: deletingFromList ? 'not-allowed' : 'pointer', opacity: deletingFromList ? 0.7 : 1 }}>
                {deletingFromList ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {bulkDeleteIds && bulkDeleteIds.length > 0 && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 2000 }}>
          <div style={{ background: '#fff', borderRadius: 14, padding: 28, width: 340, maxWidth: '92vw', boxShadow: '0 20px 60px rgba(0,0,0,0.18)' }}>
            <h3 style={{ margin: '0 0 10px', fontSize: 17, fontWeight: 700, color: '#0f172a' }}>Delete Invoices?</h3>
            <p style={{ color: '#64748b', fontSize: 14, marginBottom: 22 }}>
              Delete <strong>{bulkDeleteIds.length}</strong> invoice{bulkDeleteIds.length === 1 ? '' : 's'}? This cannot be undone.
            </p>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
              <button onClick={() => setBulkDeleteIds(null)}
                style={{ padding: '9px 18px', borderRadius: 8, border: '1px solid #e2e8f0', background: '#fff', color: '#64748b', fontWeight: 600, fontSize: 14, cursor: 'pointer' }}>
                Cancel
              </button>
              <button onClick={handleBulkDelete} disabled={bulkDeleting}
                style={{ padding: '9px 18px', borderRadius: 8, border: 'none', background: '#ef4444', color: '#fff', fontWeight: 600, fontSize: 14, cursor: bulkDeleting ? 'not-allowed' : 'pointer', opacity: bulkDeleting ? 0.7 : 1 }}>
                {bulkDeleting ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && <Toast message={toast.message} type={toast.type} onDone={() => setToast(null)} />}
    </>
  )
}
