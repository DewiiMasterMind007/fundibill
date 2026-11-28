import { useState, useEffect, useRef, useCallback } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { PdfPreviewModal } from '../pdf/PdfPreviewModal'
import { SendEmailModal } from '../components/SendEmailModal'
import { supabase } from '../lib/supabase'
import { useAuth } from '../context/AuthContext'
import { useTrialStatus } from '../context/TrialContext'
import { useAppData } from '../context/AppDataContext'
import HelpButton from '../components/HelpButton'
import { buildPdfBuffer } from '../lib/pdfBuffer'
import { fillMessageTemplate } from '../lib/emailTemplates'
import { sendPdfViaWhatsApp, buildEstimateWhatsAppMessage } from '../lib/whatsapp'
import useIsMobile from '../hooks/useIsMobile'
import whatsappIcon from '../../public/whatsapp icon.png'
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

const today = () => new Date().toISOString().slice(0, 10)
const addDays = (dateStr, days) => {
  if (!dateStr) return ''
  const d = new Date(dateStr)
  if (isNaN(d.getTime())) return ''
  d.setDate(d.getDate() + days)
  return d.toISOString().slice(0, 10)
}

const STATUS_META = {
  draft:     { label: 'Draft',     bg: '#f1f5f9', color: '#475569' },
  sent:      { label: 'Sent',      bg: '#dbeafe', color: '#1d4ed8' },
  approved:  { label: 'Approved',  bg: '#dcfce7', color: '#15803d' },
  rejected:  { label: 'Rejected',  bg: '#fee2e2', color: '#dc2626' },
  converted: { label: 'Approved', bg: '#dcfce7', color: '#15803d' },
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

// Small pill shown on list rows to cross-link a converted estimate to its invoice.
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

function RevertConfirmModal({ title = 'Revert Status?', message, confirmLabel = 'Confirm', confirmingLabel = 'Reverting…', danger = false, onConfirm, onCancel, confirming }) {
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 3200 }}>
      <div style={{ background: '#fff', borderRadius: 14, padding: 28, width: 380, maxWidth: '92vw', boxShadow: '0 20px 60px rgba(0,0,0,0.18)' }}>
        <h3 style={{ margin: '0 0 10px', fontSize: 17, fontWeight: 700, color: '#0f172a' }}>{title}</h3>
        <p style={{ color: '#64748b', fontSize: 14, marginBottom: 22 }}>{message}</p>
        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
          <button onClick={onCancel} disabled={confirming} style={{ padding: '9px 18px', borderRadius: 8, border: '1px solid #e2e8f0', background: '#fff', color: '#64748b', fontWeight: 600, fontSize: 14, cursor: confirming ? 'not-allowed' : 'pointer' }}>Cancel</button>
          <button onClick={onConfirm} disabled={confirming} style={{ padding: '9px 18px', borderRadius: 8, border: 'none', background: danger ? '#ef4444' : '#64748b', color: '#fff', fontWeight: 600, fontSize: 14, cursor: confirming ? 'not-allowed' : 'pointer', opacity: confirming ? 0.7 : 1 }}>
            {confirming ? confirmingLabel : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── Mobile Estimate Card ─────────────────────────────────────────────────────

function MobileEstimateCard({ est, onSelect, onApprove, onDelete, isReadOnly }) {
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef(null)
  const navigate = useNavigate()

  useEffect(() => {
    const fn = (e) => { if (menuRef.current && !menuRef.current.contains(e.target)) setMenuOpen(false) }
    document.addEventListener('mousedown', fn)
    return () => document.removeEventListener('mousedown', fn)
  }, [])

  const canApprove  = !['approved', 'converted', 'rejected'].includes(est.status)
  const canConvert  = est.status !== 'converted'

  const menuItems = [
    { label: 'View / Edit',        fn: () => { setMenuOpen(false); onSelect(est) } },
    {
      label:    'Approve Quote',
      fn:       canApprove && !isReadOnly ? () => { setMenuOpen(false); onApprove(est) } : null,
      disabled: !canApprove || isReadOnly,
    },
    {
      label:    'Approve Quote',
      fn:       canConvert && !isReadOnly ? () => { setMenuOpen(false); onSelect(est) } : null,
      disabled: !canConvert || isReadOnly,
      note:     'Opens form',
    },
    { label: 'Send Quote',   fn: () => { setMenuOpen(false); onSelect(est) } },
    { label: 'Download PDF',    fn: () => { setMenuOpen(false); onSelect(est) } },
    !isReadOnly && { label: 'Delete', fn: () => { setMenuOpen(false); onDelete(est) }, danger: true },
  ].filter(Boolean)

  return (
    <div
      onClick={() => onSelect(est)}
      style={{
        background:   '#fff',
        borderRadius: 8,
        boxShadow:    '0 1px 4px rgba(0,0,0,0.07)',
        border:       '1px solid #f1f5f9',
        padding:      16,
        marginBottom: 10,
        position:     'relative',
        cursor:       'pointer',
      }}
    >
      {/* ── Top row: estimate # + three-dot menu ── */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
        <span style={{ fontSize: 14, fontWeight: 700, color: '#0f172a' }}>{est.estimate_number}</span>

        <div ref={menuRef} style={{ position: 'relative' }} onClick={e => e.stopPropagation()}>
          <button
            onClick={e => { e.stopPropagation(); setMenuOpen(o => !o) }}
            aria-label="More actions"
            style={{
              background:    'none', border: 'none', cursor: 'pointer',
              padding:       '4px 8px', borderRadius: 6,
              color:         '#94a3b8', fontSize: 20, lineHeight: 1, letterSpacing: 2,
            }}
          >···</button>

          {menuOpen && (
            <div style={{
              position:  'absolute', right: 0, top: '100%', zIndex: 200,
              background: '#fff', borderRadius: 10,
              boxShadow: '0 4px 24px rgba(0,0,0,0.14)',
              border:    '1px solid #e2e8f0',
              minWidth:  180, overflow: 'hidden', marginTop: 4,
            }}>
              {menuItems.map(item => (
                <button
                  key={item.label}
                  onClick={item.disabled ? undefined : item.fn}
                  style={{
                    display:    'block', width: '100%',
                    padding:    '12px 16px',
                    background: 'none', border: 'none',
                    cursor:     item.disabled ? 'default' : 'pointer',
                    textAlign:  'left',
                    fontSize:   14, fontWeight: 500,
                    color:      item.danger ? '#dc2626' : item.disabled ? '#cbd5e1' : '#0f172a',
                    fontFamily: 'inherit',
                    opacity:    item.disabled ? 0.5 : 1,
                  }}
                  onMouseEnter={e => { if (!item.disabled) e.currentTarget.style.background = item.danger ? '#fef2f2' : '#f8fafc' }}
                  onMouseLeave={e => { e.currentTarget.style.background = 'none' }}
                >{item.label}</button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* ── Client name ── */}
      <div style={{ fontSize: 13, color: '#64748b', marginBottom: 8 }}>
        {est.client_name || est.client_company || '—'}
      </div>

      {/* ── Amount + expiry date ── */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
        <span style={{ fontSize: 15, fontWeight: 700, color: 'var(--primary, #14b8a6)' }}>{fmt(est.total)}</span>
        {est.expiry_date && (
          <span style={{ fontSize: 12, color: '#94a3b8' }}>Exp {est.expiry_date}</span>
        )}
      </div>

      {/* ── Status badge + linked invoice pill ── */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <StatusBadge status={est.status} />
        {est.converted_invoice_id && (
          <LinkPill
            label={`→ ${est.converted_invoice_number || 'Invoice'}`}
            title={`View invoice ${est.converted_invoice_number || ''}`}
            onClick={() => navigate('/invoices', { state: { openId: est.converted_invoice_id } })}
          />
        )}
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
    } catch (e) {
      setSaving(false)
      setError(e.message)
    }
  }

  const inp = (field) => ({
    value: form[field],
    onChange: e => setForm(p => ({ ...p, [field]: e.target.value })),
    style: {
      width: '100%', padding: '9px 12px', borderRadius: 8, fontSize: 14,
      border: '1px solid #e2e8f0', background: '#f8fafc', color: '#0f172a',
      outline: 'none', boxSizing: 'border-box',
    },
  })

  return (
    <div style={{
      position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 3000,
    }} onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div style={{
        background: '#fff', borderRadius: 14, padding: 28, width: 400,
        boxShadow: '0 20px 60px rgba(0,0,0,0.18)',
      }}>
        <h3 style={{ margin: '0 0 18px', fontSize: 17, fontWeight: 700, color: '#0f172a' }}>New Client</h3>
        {error && <p style={{ color: '#dc2626', fontSize: 13, marginBottom: 12 }}>{error}</p>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 5 }}>Name / Company *</label>
            <input {...inp('company_name')} placeholder="Client or company name" />
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 5 }}>Email</label>
            <input {...inp('email')} placeholder="email@example.com" type="email" />
          </div>
          <div>
            <label style={{ fontSize: 12, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 5 }}>Phone</label>
            <input {...inp('phone')} placeholder="+27 ..." />
          </div>
        </div>
        <div style={{ display: 'flex', gap: 10, marginTop: 22, justifyContent: 'flex-end' }}>
          <button onClick={onClose} style={{
            padding: '9px 18px', borderRadius: 8, border: '1px solid #e2e8f0',
            background: '#fff', color: '#64748b', fontWeight: 600, fontSize: 14, cursor: 'pointer',
          }}>Cancel</button>
          <button onClick={handleSave} disabled={saving} style={{
            padding: '9px 18px', borderRadius: 8, border: 'none',
            background: '#14b8a6', color: '#fff', fontWeight: 600, fontSize: 14,
            cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.7 : 1,
          }}>{saving ? 'Saving…' : 'Create Client'}</button>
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
  // already selected (e.g. editing an old quote created before they were
  // archived), keep them visible so the field doesn't go blank.
  const selectableClients = clients.filter(c => !c.is_archived || c.id === value)
  const filtered = query.trim()
    ? selectableClients.filter(c =>
        (c.name || '').toLowerCase().includes(query.toLowerCase()) ||
        (c.company_name || '').toLowerCase().includes(query.toLowerCase())
      )
    : selectableClients

  useEffect(() => {
    function handleClick(e) { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [])

  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <div
        onClick={() => { setOpen(o => !o); setQuery('') }}
        style={{
          padding: '9px 12px', borderRadius: 8, border: '1px solid #e2e8f0',
          background: '#f8fafc', color: selected ? '#0f172a' : '#94a3b8',
          fontSize: 14, cursor: 'pointer', display: 'flex', alignItems: 'center',
          justifyContent: 'space-between', userSelect: 'none', minHeight: 40,
        }}
      >
        <span>{selected ? (selected.company_name || selected.name) : 'Select client…'}</span>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" strokeWidth="2"><path d="M6 9l6 6 6-6"/></svg>
      </div>
      {open && (
        <div style={{
          position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 200,
          background: '#fff', border: '1px solid #e2e8f0', borderRadius: 10,
          boxShadow: '0 8px 30px rgba(0,0,0,0.12)', marginTop: 4, overflow: 'hidden',
        }}>
          <div style={{ padding: '8px 10px', borderBottom: '1px solid #f1f5f9' }}>
            <input
              autoFocus
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Search clients…"
              style={{
                width: '100%', padding: '7px 10px', borderRadius: 7, fontSize: 13,
                border: '1px solid #e2e8f0', background: '#f8fafc', color: '#0f172a',
                outline: 'none', boxSizing: 'border-box',
              }}
            />
          </div>
          <div style={{ maxHeight: 220, overflowY: 'auto' }}>
            {filtered.map(c => (
              <div
                key={c.id}
                onMouseDown={() => { onChange(c.id); setOpen(false) }}
                style={{
                  padding: '10px 14px', cursor: 'pointer', fontSize: 14,
                  color: '#0f172a', background: value === c.id ? '#f0fdfa' : '#fff',
                }}
                onMouseEnter={e => e.currentTarget.style.background = value === c.id ? '#f0fdfa' : '#f8fafc'}
                onMouseLeave={e => e.currentTarget.style.background = value === c.id ? '#f0fdfa' : '#fff'}
              >
                <div style={{ fontWeight: 600 }}>{c.name}</div>
                {c.company_name && <div style={{ fontSize: 12, color: '#94a3b8' }}>{c.company_name}</div>}
              </div>
            ))}
            {filtered.length === 0 && (
              <div style={{ padding: '10px 14px', fontSize: 13, color: '#94a3b8' }}>No clients found</div>
            )}
          </div>
          <div
            onMouseDown={() => { setOpen(false); onAddNewClient() }}
            style={{
              padding: '10px 14px', borderTop: '1px solid #f1f5f9', cursor: 'pointer',
              fontSize: 13, fontWeight: 600, color: '#14b8a6',
            }}
            onMouseEnter={e => e.currentTarget.style.background = '#f0fdfa'}
            onMouseLeave={e => e.currentTarget.style.background = '#fff'}
          >
            + Add New Client
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Autocomplete Input ───────────────────────────────────────────────────────

function AutocompleteInput({ value, onChange, catalog, placeholder }) {
  const [open, setOpen] = useState(false)
  const [focused, setFocused] = useState(false)
  const ref = useRef(null)

  // value can be null for a line item whose item_name was never set in the DB
  // (e.g. imported data) — crashed the whole page on render (blank screen)
  // before this guard, since it ran unconditionally on every render.
  const safeValue = value || ''
  const suggestions = safeValue.trim()
    ? catalog.filter(i => i.name.toLowerCase().startsWith(safeValue.toLowerCase())).slice(0, 8)
    : []

  const showDropdown = focused && suggestions.length > 0

  useEffect(() => {
    function handleClick(e) { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [])

  return (
    <div ref={ref} style={{ position: 'relative', flex: 1 }}>
      <input
        value={safeValue}
        onChange={e => onChange(e.target.value, null)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        placeholder={placeholder}
        style={{
          width: '100%', padding: '7px 10px', borderRadius: 7, fontSize: 13,
          border: '1px solid #e2e8f0', background: '#f8fafc', color: '#0f172a',
          outline: 'none', boxSizing: 'border-box',
        }}
      />
      {showDropdown && (
        <div style={{
          position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 300,
          background: '#fff', border: '1px solid #e2e8f0', borderRadius: 9,
          boxShadow: '0 8px 24px rgba(0,0,0,0.1)', marginTop: 3, overflow: 'hidden',
        }}>
          {suggestions.map(item => (
            <div
              key={item.id}
              onMouseDown={() => onChange(item.name, item)}
              style={{ padding: '9px 12px', cursor: 'pointer', fontSize: 13, color: '#0f172a' }}
              onMouseEnter={e => e.currentTarget.style.background = '#f0fdfa'}
              onMouseLeave={e => e.currentTarget.style.background = '#fff'}
            >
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

// ─── Estimate Form ────────────────────────────────────────────────────────────

const newLineItem = () => ({ _key: Math.random().toString(36).slice(2), item_name: '', description: '', quantity: 1, unit_price: '', _catalogId: null })

function EstimateForm({ estimate, clients, catalog, settings, onBack, onSaved, onDeleted, isReadOnly }) {
  const navigate = useNavigate()
  const { user } = useAuth()
  const { refreshClients, refreshCatalog } = useAppData()
  const isNew = !estimate

  const [form, setForm] = useState(() => {
    const issueDate = estimate?.issue_date || today()
    return {
      estimate_number: estimate?.estimate_number || '',
      client_id: estimate?.client_id || '',
      issue_date: issueDate,
      expiry_date: estimate?.expiry_date || addDays(issueDate, 7),
      notes: estimate?.notes || '',
      vat_enabled: estimate?.vat_enabled ?? false,
      status: estimate?.status || 'draft',
      previous_status: estimate?.previous_status || null,
      discount_value: estimate?.discount_value ?? 0,
      discount_type:  estimate?.discount_type || settings?.discount_type || 'percent',
    }
  })

  const [lineItems, setLineItems] = useState(() =>
    estimate?.items?.length
      ? estimate.items.map(i => ({ _key: Math.random().toString(36).slice(2), ...i }))
      : [newLineItem()]
  )

  const [saving, setSaving] = useState(false)
  const [errors, setErrors] = useState({})
  const [showAddClient, setShowAddClient] = useState(false)
  const [extraClients, setExtraClients]   = useState([])
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [pdfOpen, setPdfOpen] = useState(false)
  const [showEmailModal, setShowEmailModal] = useState(false)
  const [undoTarget, setUndoTarget] = useState(null) // 'approve' | 'convert' | null
  const [undoing, setUndoing] = useState(false)
  const [showShareDialog, setShowShareDialog] = useState(false)
  const [convertedInvoiceNumber, setConvertedInvoiceNumber] = useState(null)
  const shareDialogRef = useRef(null)
  const currentEstimateIdRef = useRef(estimate?.id)
  // Fresh-from-database copy of the document, set only by prepareForSend(); every
  // PDF / email / WhatsApp output is built from this, never from form state.
  const [verifiedDoc, setVerifiedDoc] = useState(null)
  const savedSnapshotRef = useRef(null)

  useEffect(() => { currentEstimateIdRef.current = estimate?.id }, [estimate?.id])

  const integrity = estimate?.id ? checkIntegrity(estimate, estimate.items) : { ok: true }
  const sendBlocked = !integrity.ok

  useEffect(() => {
    if (!estimate?.converted_invoice_id) { setConvertedInvoiceNumber(null); return }
    supabase.from('invoices').select('invoice_number').eq('id', estimate.converted_invoice_id).single()
      .then(({ data }) => setConvertedInvoiceNumber(data?.invoice_number ?? null))
  }, [estimate?.converted_invoice_id])

  // Banking details selector (multiple-accounts feature)
  const [bankingList, setBankingList] = useState([])
  const [bankingDetailId, setBankingDetailId] = useState(null)
  const [bankingLoaded, setBankingLoaded] = useState(false)
  const [showBankingDetails, setShowBankingDetails] = useState(estimate?.show_banking_details ?? true)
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
      const snap = estimate?.banking_details_snapshot
      const matched = snap && list.find(b => b.account_number === snap.account_number && b.bank_name === snap.bank_name)
      const fallback = list.find(b => b.is_default) || list[0]
      setBankingDetailId((matched || fallback)?.id || null)
      setBankingLoaded(true)
    }).catch(() => { if (!cancelled) setBankingLoaded(true) })
    return () => { cancelled = true }
  }, [user?.id])

  // Baseline for dirty-tracking on an existing quote: taken once the async form
  // inputs (banking account) have settled, so an untouched quote isn't re-saved.
  useEffect(() => {
    if (estimate?.id && bankingLoaded && savedSnapshotRef.current === null) savedSnapshotRef.current = currentSnapshot()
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

  // Generate estimate number for new estimates
  useEffect(() => {
    if (!isNew || form.estimate_number) return
    async function genNumber() {
      const { data: existing } = await supabase
        .from('estimates').select('estimate_number').eq('user_id', user.id)
      const prefix = settings?.estimate_prefix || 'QT-'
      const start  = settings?.starting_estimate_number || 1
      const rows   = existing ?? []

      // Build a Set of all numbers already in the database so we can skip them
      const usedSet = new Set(rows.map(e => e.estimate_number))

      // Find the highest trailing number across all existing estimates
      const maxNum = rows.reduce((max, est) => {
        const match = (est.estimate_number || '').match(/(\d+)$/)
        return match ? Math.max(max, parseInt(match[1], 10)) : max
      }, 0)

      // Walk forward from max+1 until we find a number not yet in the database
      let seq = maxNum > 0 ? maxNum + 1 : start
      let candidate = `${prefix}${String(seq).padStart(4, '0')}`
      while (usedSet.has(candidate)) {
        seq++
        candidate = `${prefix}${String(seq).padStart(4, '0')}`
      }

      setForm(p => ({ ...p, estimate_number: candidate }))
    }
    genNumber()
  }, [])

  // Sync status from prop when it changes (e.g. after save refreshes parent)
  useEffect(() => {
    if (estimate) setForm(p => ({ ...p, status: estimate.status, previous_status: estimate.previous_status || null }))
  }, [estimate?.status, estimate?.previous_status])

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

  const selectedClient = [...clients, ...extraClients].find(c => c.id === form.client_id)

  function setField(k, v) {
    setForm(p => {
      const next = { ...p, [k]: v }
      // Auto-update due date when issue date changes on new estimates
      if (k === 'issue_date' && isNew) {
        const newExpiry = addDays(v, 7)
        if (newExpiry) next.expiry_date = newExpiry
      }
      return next
    })
  }

  function updateLine(key, field, value) {
    setLineItems(prev => prev.map(li => {
      if (li._key !== key) return li
      const updated = { ...li, [field]: value }
      return updated
    }))
  }

  function selectCatalogItem(key, item) {
    setLineItems(prev => prev.map(li => {
      if (li._key !== key) return li
      return { ...li, item_name: item.name, description: item.description || '', unit_price: item.unit_price, _catalogId: item.id }
    }))
  }

  async function handleDescriptionBlur(key, value) {
    const li = lineItems.find(l => l._key === key)
    if (!li?._catalogId) return
    await supabase.from('items').update({ description: value || null }).eq('id', li._catalogId).eq('user_id', user.id)
  }

  function addLine() { setLineItems(p => [...p, newLineItem()]) }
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
    if (!form.client_id) errs.client_id = 'Select a client.'
    if (!form.issue_date) errs.issue_date = 'Required.'
    if (!form.expiry_date) errs.expiry_date = 'Required.'
    const validLines = lineItems.filter(li => (li.item_name || '').trim())
    if (validLines.length === 0) errs.items = 'Add at least one line item.'
    else if (findUnnamedPricedLines(lineItems).length > 0) errs.items = 'Some lines have a price or description but no item name. Name them or remove them — unnamed lines are not saved.'
    return errs
  }

  function currentSnapshot() {
    return JSON.stringify({
      f: [form.estimate_number, form.client_id, form.issue_date, form.expiry_date, form.notes, form.vat_enabled, form.discount_value, form.discount_type],
      l: draftItems(lineItems),
      b: [bankingDetailId, showBankingDetails],
    })
  }

  // ── Autosave (drafts) ───────────────────────────────────────────────────────
  // Every pause in typing stores the quote on the server, so it is never lost and is
  // identical on every device. Every status autosaves (draft, sent, approved...); status
  // is never written by autosave.
  const busyRef = useRef(false)
  const lastSavedNumberRef = useRef(estimate?.estimate_number || null)
  const autosaveEnabled = !isReadOnly && integrity.ok && bankingLoaded
  const snapshot = currentSnapshot()

  async function autosaveDraft() {
    if (busyRef.current) return { retry: true }
    const items = draftItems(lineItems)
    if (!form.client_id) return { skipped: 'Choose a client and add a line item to start saving this quote automatically.' }
    if (items.length === 0) return { skipped: 'Add a line item to start saving this quote automatically.' }
    if (!form.estimate_number || !form.issue_date || !form.expiry_date) return { skipped: 'Fill in the quote number and dates to start saving automatically.' }

    const knownId = currentEstimateIdRef.current || estimate?.id || null
    if (!knownId || form.estimate_number !== lastSavedNumberRef.current) {
      const { data: clash, error: clashErr } = await supabase
        .from('estimates').select('id').eq('user_id', user.id).eq('estimate_number', form.estimate_number).limit(1)
      if (clashErr) throw new Error(clashErr.message)
      if (clash?.[0]?.id && clash[0].id !== knownId) {
        throw new Error(`Quote number ${form.estimate_number} is already in use. Change the number to keep saving.`)
      }
    }
    const header = buildHeader()
    if (knownId) {
      // Autosave never touches status or payment fields, so a send, payment or approval
      // made on another device is never overwritten by this save.
      delete header.status
    }
    const saved = await saveDocument(supabase, 'estimate', { id: knownId, userId: user.id, header, items })
    currentEstimateIdRef.current = saved.id
    lastSavedNumberRef.current = form.estimate_number
  }

  const autosave = useAutosave({ snapshot, baselineRef: savedSnapshotRef, enabled: autosaveEnabled, save: autosaveDraft })

  const manualDirty = !isReadOnly && !autosaveEnabled && !!estimate?.id && savedSnapshotRef.current !== null && savedSnapshotRef.current !== snapshot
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
    return {
      estimate_number: form.estimate_number,
      client_id: form.client_id || null,
      issue_date: form.issue_date,
      expiry_date: form.expiry_date,
      notes: form.notes || null,
      vat_enabled: form.vat_enabled,
      vat_rate: form.vat_enabled ? 15 : 0,
      subtotal,
      vat_amount: vatAmount,
      total,
      status: overrideStatus || form.status,
      discount_value: discountsOn ? (Number(form.discount_value) || 0) : 0,
      discount_type:  discountsOn ? (form.discount_type || 'percent') : null,
      banking_details_snapshot: bankingSnapshot,
      show_banking_details: showBankingDetails,
    }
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

    const knownId = currentEstimateIdRef.current || estimate?.id || null
    const items = normalizeItems(lineItems)

    if (knownId && !integrity.ok) {
      const ok = window.confirm(
        `This quote's saved lines don't match its saved total (stored ${fmt(integrity.storedTotal)}, saved lines add up to ${fmt(integrity.itemsTotal)}).\n\n` +
        `Saving will replace the stored total with ${fmt(total)}, calculated from the ${items.length} line(s) shown on screen. Continue?`
      )
      if (!ok) return null
    }

    // setSaving(true) before the duplicate-number check (not after) so the Save
    // button is disabled for the whole save, not just the DB write — otherwise a
    // fast double-click can fire two handleSave() calls that both pass the check
    // before either has actually claimed the number, inserting two estimates with
    // the same estimate_number.
    setSaving(true)
    setErrors({})

    // Duplicate-number guard: reject if this number already exists on a DIFFERENT estimate
    const { data: clash, error: clashErr } = await supabase
      .from('estimates')
      .select('id')
      .eq('user_id', user.id)
      .eq('estimate_number', form.estimate_number)
      .limit(1)
    if (clashErr) {
      setSaving(false)
      setErrors({ _global: `Your quote could not be saved: ${clashErr.message}` })
      return null
    }
    const clashId = clash?.[0]?.id
    if (clashId && clashId !== knownId) {
      setSaving(false)
      setErrors({ _global: `Quote number ${form.estimate_number} is already in use. Please choose a different number.` })
      return null
    }

    const payload = buildHeader(overrideStatus)

    await syncCatalog(items)

    try {
      const saved = await saveDocument(supabase, 'estimate', {
        id: knownId, userId: user.id, header: payload, items,
      })
      currentEstimateIdRef.current = saved.id
      lastSavedNumberRef.current = form.estimate_number
      savedSnapshotRef.current = currentSnapshot()
      setSaving(false)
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

    let id = currentEstimateIdRef.current
    if (!id || currentSnapshot() !== savedSnapshotRef.current) {
      const saved = await handleSave()
      if (!saved) return null
      id = saved.id
    }

    try {
      const doc = await loadDocument(supabase, 'estimate', id)
      const check = checkIntegrity(doc.header, doc.items)
      if (!check.ok || doc.items.length === 0) {
        setErrors({ _global: 'Your quote could not be fully saved — nothing has been sent. ' + (check.message || '') })
        return null
      }
      setVerifiedDoc(doc)
      return doc
    } catch (e) {
      setErrors({ _global: `Could not verify the saved quote — nothing has been sent. ${e.message}` })
      return null
    }
  }

  function buildPdfData(doc) {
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
    }
  }

  async function handleConvert() {
    if (saving) return
    const errs = validate()
    if (Object.keys(errs).length) { setErrors(errs); return }

    // Quote first: atomic save + verification. Nothing is converted unless this succeeds.
    const savedQuote = await handleSave()
    if (!savedQuote) return

    setSaving(true)
    setErrors({})
    try {
      const [{ data: profile, error: profErr }, { data: existingInvoices, error: numErr }] = await Promise.all([
        supabase.from('profiles').select('invoice_prefix').eq('id', user.id).maybeSingle(),
        supabase.from('invoices').select('invoice_number').eq('user_id', user.id),
      ])
      if (profErr) throw new Error(profErr.message)
      if (numErr) throw new Error(numErr.message)
      const invPrefix = profile?.invoice_prefix || settings?.invoice_prefix || 'INV-'
      const invStart  = settings?.starting_invoice_number || 1
      const maxNum    = (existingInvoices ?? []).reduce((max, inv) => {
        const match = (inv.invoice_number || '').match(/(\d+)$/)
        return match ? Math.max(max, parseInt(match[1], 10)) : max
      }, 0)
      const invoiceNumber = `${invPrefix}${String(maxNum > 0 ? maxNum + 1 : invStart).padStart(4, '0')}`

      const h = savedQuote.header
      const invItems = savedQuote.items.map(i => ({
        item_name: i.item_name,
        description: i.description || null,
        quantity: Number(i.quantity) || 1,
        unit_price: Number(i.unit_price) || 0,
        line_total: (Number(i.quantity) || 1) * (Number(i.unit_price) || 0),
      }))

      const invoice = await saveDocument(supabase, 'invoice', {
        id: null,
        userId: user.id,
        header: {
          invoice_number: invoiceNumber,
          client_id: h.client_id || null,
          issue_date: h.issue_date,
          due_date: h.expiry_date,
          notes: h.notes || null,
          vat_enabled: h.vat_enabled,
          vat_rate: h.vat_rate,
          subtotal: h.subtotal,
          vat_amount: h.vat_amount,
          total: h.total,
          discount_value: h.discount_value ?? 0,
          discount_type: h.discount_type ?? null,
          banking_details_snapshot: h.banking_details_snapshot ?? null,
          show_banking_details: h.show_banking_details,
          status: 'draft',
        },
        items: invItems,
      })

      const { error: markErr } = await supabase
        .from('estimates')
        .update({ status: 'converted', converted_invoice_id: invoice.id, previous_status: form.status })
        .eq('id', savedQuote.id)
        .eq('user_id', user.id)
      if (markErr) {
        throw new Error(`Invoice ${invoiceNumber} was created, but the quote could not be marked as converted: ${markErr.message}. Open Invoices to check it before converting again.`)
      }

      setSaving(false)
      navigate('/invoices')
    } catch (e) {
      setSaving(false)
      setErrors({ _global: e.message })
    }
  }

  async function handleDelete() {
    setDeleting(true)
    try {
      const { error } = await supabase
        .from('estimates')
        .delete()
        .eq('id', estimate.id)
        .eq('user_id', user.id)
      setDeleting(false)
      if (error) setErrors({ _global: error.message })
      else onDeleted()
    } catch (e) {
      setDeleting(false)
      setErrors({ _global: e.message })
    }
  }

  async function handleUndo() {
    if (!undoTarget) return
    setUndoing(true)
    try {
      if (undoTarget === 'convert') {
        const invoiceId = estimate.converted_invoice_id
        if (invoiceId) {
          const { error: itemsDelErr } = await supabase.from('invoice_items').delete().eq('invoice_id', invoiceId)
          if (itemsDelErr) throw new Error(itemsDelErr.message)
          const { error: invDelErr } = await supabase.from('invoices').delete().eq('id', invoiceId).eq('user_id', user.id)
          if (invDelErr) throw new Error(invDelErr.message)
        }
        const revertStatus = form.previous_status || 'draft'
        const { error } = await supabase
          .from('estimates')
          .update({ status: revertStatus, previous_status: null, converted_invoice_id: null })
          .eq('id', estimate.id)
          .eq('user_id', user.id)
        setUndoing(false)
        setUndoTarget(null)
        if (error) { setErrors({ _global: error.message }); return }
        onSaved({ id: estimate.id, status: revertStatus, previous_status: null, converted_invoice_id: null })
      } else {
        const { error } = await supabase
          .from('estimates')
          .update({ status: form.previous_status, previous_status: null })
          .eq('id', estimate.id)
          .eq('user_id', user.id)
        setUndoing(false)
        setUndoTarget(null)
        if (error) { setErrors({ _global: error.message }); return }
        onSaved({ id: estimate.id, status: form.previous_status, previous_status: null })
      }
    } catch (e) {
      setUndoing(false)
      setErrors({ _global: e.message })
    }
  }

  const [waLoading, setWaLoading] = useState(false)
  const [waToast, setWaToast] = useState(null)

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
        arrayBuffer = await buildPdfBuffer(pdfData, settings, 'ESTIMATE')
      } catch {
        setWaToast({ message: 'Could not generate PDF. Please try again.', type: 'error' })
        setWaLoading(false)
        return
      }

      const blob         = new Blob([arrayBuffer], { type: 'application/pdf' })
      const filename     = `Quote-${h.estimate_number || 'draft'}.pdf`
      const businessName = settings?.business_name || ''
      const clientName   = client?.company_name || client?.name || 'there'
      const message = buildEstimateWhatsAppMessage({
        clientName,
        estimateNumber: h.estimate_number,
        amount:         fmt(h.total),
        expiryDate:     h.expiry_date,
        businessName,
        template:       settings?.whatsapp_estimate_message || settings?.whatsapp_default_message || undefined,
      })

      const result = await sendPdfViaWhatsApp({
        blob, filename, message,
        phone: client?.phone,
        title: `Quote ${h.estimate_number} from ${businessName}`,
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

  const isMobile = useIsMobile()

  const btnStyle = (bg, color = '#fff') => ({
    padding: '9px 18px', borderRadius: 8, border: 'none', background: bg,
    color, fontWeight: 600, fontSize: 13, cursor: saving ? 'not-allowed' : 'pointer',
    opacity: saving ? 0.7 : 1,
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
            <button
              onClick={goBack}
              style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#64748b', display: 'flex', alignItems: 'center', gap: 5, fontSize: 14, fontWeight: 600, flexShrink: 0 }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M19 12H5M12 5l-7 7 7 7"/></svg>
              Back
            </button>
            {!isMobile && (
              <>
                <span style={{ color: '#e2e8f0', fontWeight: 300 }}>|</span>
                {isNew ? (
                  <h2 style={{ fontSize: 16, fontWeight: 700, color: '#0f172a', margin: 0 }}>New Quote</h2>
                ) : (
                  <h2 style={{ fontSize: 16, fontWeight: 700, color: '#0f172a', margin: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    Quote {form.estimate_number}
                  </h2>
                )}
                {!isNew && (
                  <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                    <StatusBadge status={form.status} />
                    {form.status === 'approved' && form.previous_status && (
                      <UndoButton title="Undo Approve" onClick={() => setUndoTarget('approve')} />
                    )}
                    {form.status === 'converted' && (
                      <>
                        <button
                          onClick={() => estimate?.converted_invoice_id && navigate('/invoices', { state: { openId: estimate.converted_invoice_id } })}
                          disabled={!estimate?.converted_invoice_id}
                          style={{ background: 'none', border: 'none', padding: 0, fontSize: 12, fontWeight: 600, color: '#15803d', textDecoration: 'underline', cursor: estimate?.converted_invoice_id ? 'pointer' : 'default', fontFamily: 'inherit' }}
                        >
                          {convertedInvoiceNumber ? `View ${convertedInvoiceNumber}` : 'View invoice'}
                        </button>
                        {!isReadOnly && (
                          <UndoButton title="Undo Approve Quote" onClick={() => setUndoTarget('convert')} />
                        )}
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
              {!isReadOnly && (
                <button onClick={() => handleSave()} disabled={saving} style={btnStyle('#14b8a6')}>
                  {saving ? 'Saving…' : 'Save Draft'}
                </button>
              )}
              {!isReadOnly && !isNew && form.status !== 'converted' && (
                <button onClick={handleConvert} disabled={saving} style={btnStyle('#15803d')}>
                  {saving ? 'Approving…' : 'Approve Quote'}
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
              {form.estimate_number}
            </span>
            <StatusBadge status={form.status} />
            {form.status === 'approved' && form.previous_status && (
              <UndoButton title="Undo Approve" onClick={() => setUndoTarget('approve')} />
            )}
            {form.status === 'converted' && (
              <>
                <button
                  onClick={() => estimate?.converted_invoice_id && navigate('/invoices', { state: { openId: estimate.converted_invoice_id } })}
                  disabled={!estimate?.converted_invoice_id}
                  style={{ background: 'none', border: 'none', padding: 0, fontSize: 12, fontWeight: 600, color: '#15803d', textDecoration: 'underline', cursor: estimate?.converted_invoice_id ? 'pointer' : 'default', fontFamily: 'inherit', whiteSpace: 'nowrap' }}
                >
                  {convertedInvoiceNumber ? `View ${convertedInvoiceNumber}` : 'View invoice'}
                </button>
                {!isReadOnly && (
                  <UndoButton title="Undo Approve Quote" onClick={() => setUndoTarget('convert')} />
                )}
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
        /* Two-row action bar (Convert + Cancel/Save) needs more clearance than Invoices */
        paddingBottom: isMobile ? 'calc(148px + env(safe-area-inset-bottom))' : undefined,
      }}>
        <div style={{ maxWidth: 860, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: isMobile ? 14 : 20 }}>

          <IntegrityBanner integrity={integrity} />
          {errors._global && !isMobile && (
            <div role="alert" style={{ background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 10, padding: '10px 14px', color: '#991b1b', fontSize: 13 }}>{errors._global}</div>
          )}

          {/* ── Details card ── */}
          <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0', padding: isMobile ? 16 : 24 }}>
            <h3 style={{ margin: `0 0 ${isMobile ? 12 : 16}px`, fontSize: 14, fontWeight: 700, color: '#0f172a' }}>Details</h3>
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: isMobile ? 14 : 20 }}>
              <div style={{ gridColumn: '1 / -1' }}>
                <label style={{ fontSize: 12, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 6 }}>Client *</label>
                <ClientSelector
                  clients={[...clients, ...extraClients]}
                  value={form.client_id}
                  onChange={v => setField('client_id', v)}
                  onAddNewClient={() => setShowAddClient(true)}
                />
                {errors.client_id && <p style={{ color: '#ef4444', fontSize: 12, marginTop: 4 }}>{errors.client_id}</p>}
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 6 }}>Estimate #</label>
                <input value={form.estimate_number} onChange={e => setField('estimate_number', e.target.value)} style={inputStyle(false)} />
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
                  <label style={{ fontSize: 12, fontWeight: 600, color: '#64748b', display: 'block', marginBottom: 6 }}>Expiry Date *</label>
                  <input type="date" value={form.expiry_date} onChange={e => setField('expiry_date', e.target.value)} style={{ ...inputStyle(!!errors.expiry_date), width: '100%', minWidth: 0, ...(isMobile ? DATE_FIX : {}) }} />
                  {errors.expiry_date && <p style={{ color: '#ef4444', fontSize: 12, marginTop: 4 }}>{errors.expiry_date}</p>}
                </div>
              </div>
            </div>
          </div>

          <LineOrderNotice key={estimate?.id || 'new'} items={estimate?.items} />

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

            <div style={{ padding: isMobile ? '12px 16px' : '12px 20px', borderTop: '1px solid #f1f5f9', display: 'flex', alignItems: 'center', justifyContent: isMobile ? 'flex-end' : 'space-between' }}>
              {!isMobile && (
                <button onClick={addLine} style={{ background: 'none', border: 'none', color: '#14b8a6', fontWeight: 600, fontSize: 13, cursor: 'pointer', padding: 0 }}>
                  + Add Line
                </button>
              )}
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
                <div style={{ display: 'flex', justifyContent: 'space-between', paddingTop: 8, borderTop: '2px solid #e2e8f0', fontSize: 15, fontWeight: 700, color: '#0f172a' }}>
                  <span>Total</span><span>{fmt(total)}</span>
                </div>
              </div>
            </div>
          </div>

          {/* ── Banking Details ── */}
          <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0', padding: isMobile ? 16 : 24 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: showBankingDetails ? (isMobile ? 10 : 12) : 0 }}>
              <h3 style={{ margin: 0, fontSize: 14, fontWeight: 700, color: '#0f172a' }}>Banking Details</h3>
              <label style={{ display: 'flex', alignItems: 'center', gap: 7, cursor: 'pointer' }}>
                <span style={{ fontSize: 12, color: '#64748b', fontWeight: 500 }}>Show on this quote</span>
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
              <p style={{ fontSize: 12, color: '#94a3b8', margin: 0 }}>Banking details will not be included on this quote.</p>
            )}
          </div>

          {/* ── Notes ── */}
          <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0', padding: isMobile ? 16 : 24 }}>
            <h3 style={{ margin: `0 0 ${isMobile ? 10 : 12}px`, fontSize: 14, fontWeight: 700, color: '#0f172a' }}>Notes</h3>
            <textarea
              value={form.notes}
              onChange={e => setField('notes', e.target.value)}
              placeholder="Any additional notes for the client…"
              rows={4}
              style={{ width: '100%', padding: '10px 12px', borderRadius: 8, fontSize: 14, border: '1px solid #e2e8f0', background: '#f8fafc', color: '#0f172a', outline: 'none', resize: 'vertical', boxSizing: 'border-box', fontFamily: 'inherit' }}
            />
          </div>

        </div>
      </div>

      {/* ── Mobile fixed bottom action bar ── */}
      {isMobile && (
        <div style={{
          position:      'fixed',
          bottom:        0, left: 0, right: 0,
          background:    '#fff',
          borderTop:     '1px solid #e2e8f0',
          padding:       '12px 16px',
          paddingBottom: 'calc(12px + env(safe-area-inset-bottom))',
          boxShadow:     '0 -2px 16px rgba(0,0,0,0.08)',
          zIndex:        110,  /* above BottomNav (100) */
        }}>
          {errors._global && <p style={{ color: '#ef4444', fontSize: 12, margin: '0 0 6px' }}>{errors._global}</p>}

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

          {/* Approve Quote — full-width button above the main row */}
          {!isReadOnly && !isNew && form.status !== 'converted' && (
            <button
              onClick={handleConvert}
              disabled={saving}
              style={{ display: 'block', width: '100%', padding: '11px', borderRadius: 8, border: 'none', background: '#15803d', color: '#fff', fontWeight: 600, fontSize: 14, cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.7 : 1, fontFamily: 'inherit', marginBottom: 8 }}>
              {saving ? 'Approving…' : 'Approve Quote'}
            </button>
          )}

          <div style={{ display: 'flex', gap: 10 }}>
            <button onClick={goBack}
              style={{ flex: 1, padding: '11px', borderRadius: 8, border: '1px solid #e2e8f0', background: '#fff', color: '#64748b', fontWeight: 600, fontSize: 14, cursor: 'pointer', fontFamily: 'inherit' }}>
              Cancel
            </button>
            {!isReadOnly && (
              <button onClick={() => handleSave()} disabled={saving}
                style={{ flex: 2, padding: '11px', borderRadius: 8, border: 'none', background: '#14b8a6', color: '#fff', fontWeight: 600, fontSize: 14, cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.7 : 1, fontFamily: 'inherit' }}>
                {saving ? 'Saving…' : 'Save'}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Delete confirmation */}
      {confirmDelete && (
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 2000,
        }}>
          <div style={{ background: '#fff', borderRadius: 14, padding: 28, width: 380, boxShadow: '0 20px 60px rgba(0,0,0,0.18)' }}>
            <h3 style={{ margin: '0 0 10px', fontSize: 17, fontWeight: 700, color: '#0f172a' }}>Delete Estimate?</h3>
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

      {/* Revert status confirmation modal */}
      {undoTarget === 'approve' && (
        <RevertConfirmModal
          message={`Revert this estimate back to ${STATUS_META[form.previous_status]?.label || form.previous_status}?`}
          onConfirm={handleUndo}
          onCancel={() => setUndoTarget(null)}
          confirming={undoing}
        />
      )}

      {/* Undo convert-to-invoice confirmation modal */}
      {undoTarget === 'convert' && (
        <RevertConfirmModal
          title="Delete Generated Invoice?"
          message={`This will permanently delete the invoice that was created from this estimate and revert this estimate back to ${STATUS_META[form.previous_status || 'draft']?.label || 'Draft'}. This cannot be undone.`}
          confirmLabel="Delete & Revert"
          confirmingLabel="Deleting…"
          danger
          onConfirm={handleUndo}
          onCancel={() => setUndoTarget(null)}
          confirming={undoing}
        />
      )}

      {/* WhatsApp send toast */}
      {waToast && (
        <Toast message={waToast.message} type={waToast.type} onDone={() => setWaToast(null)} />
      )}

      {/* Add Client modal */}
      {showAddClient && (
        <AddClientModal
          onClose={() => setShowAddClient(false)}
          onCreated={client => {
            setShowAddClient(false)
            setExtraClients(prev => [...prev, client])
            setField('client_id', client.id)
            refreshClients()
          }}
        />
      )}

      {/* PDF Preview + Email modals */}
      {(pdfOpen || showEmailModal) && verifiedDoc && (() => {
        const selectedClient = [...clients, ...extraClients].find(c => c.id === verifiedDoc.header.client_id)
        const pdfData = buildPdfData(verifiedDoc)
        return (
          <>
            <PdfPreviewModal
              isOpen={pdfOpen}
              data={pdfData}
              settings={settings}
              docType="ESTIMATE"
              onClose={() => setPdfOpen(false)}
            />
            <SendEmailModal
              isOpen={showEmailModal}
              data={pdfData}
              settings={settings}
              docType="ESTIMATE"
              clientEmail={selectedClient?.email || ''}
              additionalContacts={clientContacts}
              configuredMessage={fillMessageTemplate(settings?.email_quote_message, {
                clientName:   selectedClient?.company_name || selectedClient?.name || '',
                quoteNumber:  pdfData.estimate_number || '',
                amount:       fmt(pdfData.total),
                expiryDate:   pdfData.expiry_date || '',
                businessName: settings?.business_name || '',
              })}
              onClose={() => setShowEmailModal(false)}
              onSent={async () => {
                // Advance draft -> sent on a successful send, same fix as the
                // invoice side — previously this did nothing and the user had
                // to separately click "Mark as Sent" for status to update.
                const estId = currentEstimateIdRef.current
                if (estId && form.status === 'draft') {
                  const { error: sentErr } = await supabase
                    .from('estimates')
                    .update({ status: 'sent' })
                    .eq('id', estId)
                    .eq('user_id', user.id)
                  if (sentErr) { setErrors({ _global: `The quote was sent, but its status could not be updated: ${sentErr.message}` }); return }
                  setField('status', 'sent')
                  onSaved({ id: estId, status: 'sent' })
                }
              }}
            />
          </>
        )
      })()}
    </div>
  )
}

// ─── List View ────────────────────────────────────────────────────────────────

const STATUS_TABS = ['all', 'draft', 'sent', 'approved', 'expired']

// A quote is "expired" when its expiry date has passed and it's still
// pending — approved/converted/rejected quotes are never shown as expired.
function isExpiredEstimate(e) {
  return !!e.expiry_date && e.expiry_date < today() && !['approved', 'converted', 'rejected'].includes(e.status)
}

function ListView({ estimates, onNew, onSelect, onApprove, onDelete, isReadOnly }) {
  const [tab, setTab] = useState('all')
  const isMobile      = useIsMobile()
  const navigate      = useNavigate()

  // 'approved' tab shows both approved and converted estimates
  const filtered = tab === 'all'
    ? estimates
    : tab === 'approved'
      ? estimates.filter(e => e.status === 'approved' || e.status === 'converted')
      : tab === 'expired'
        ? estimates.filter(isExpiredEstimate)
        : estimates.filter(e => e.status === tab)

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
        <path d="M9 11l3 3L22 4" />
        <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
      </svg>
      <p style={{ fontSize: 14, margin: 0 }}>{tab === 'all' ? 'No quotes yet' : `No ${tab} quotes`}</p>
      {tab === 'all' && <p style={{ fontSize: 12, marginTop: 4 }}>
        {isMobile ? 'Tap the + button to create one.' : 'Click "New Quote" to create one.'}
      </p>}
    </div>
  )

  return (
    <div style={{ padding: isMobile ? 16 : 32, height: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column' }}>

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
            <h1 style={{ fontSize: 24, fontWeight: 700, color: '#0f172a', marginBottom: 4 }}>Quotes</h1>
            <p style={{ color: '#64748b', fontSize: 14, margin: 0 }}>Create and send estimates to your clients.</p>
          </div>
        )}

        <div style={{
          display:        'flex',
          alignItems:     'center',
          gap:            10,
          width:          isMobile ? '100%' : 'auto',
          justifyContent: isMobile ? 'flex-end' : 'flex-end',
        }}>
          {/* New Estimate button — desktop only; mobile uses FAB */}
          {!isMobile && (
            <button
              onClick={isReadOnly ? undefined : onNew}
              disabled={isReadOnly}
              title={isReadOnly ? READONLY_MSG : undefined}
              style={{ background: '#14b8a6', color: '#fff', border: 'none', borderRadius: 8, padding: '10px 18px', fontSize: 14, fontWeight: 600, cursor: isReadOnly ? 'not-allowed' : 'pointer', opacity: isReadOnly ? 0.45 : 1 }}
            >
              + New Quote
            </button>
          )}
          <HelpButton page="estimates" />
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
            {t === 'all' ? 'All' : t === 'expired' ? 'Expired' : STATUS_META[t]?.label || t}
          </button>
        ))}
      </div>

      {/* ── Estimate list ── */}
      {isMobile ? (
        /* Mobile: card list */
        <div style={{ flex: 1, overflowY: 'auto', paddingBottom: 80 }}>
          {filtered.length === 0 ? emptyState : filtered.map(est => (
            <MobileEstimateCard
              key={est.id}
              est={est}
              onSelect={onSelect}
              onApprove={onApprove}
              onDelete={onDelete}
              isReadOnly={isReadOnly}
            />
          ))}
        </div>
      ) : (
        /* Desktop: table (unchanged) */
        <div className="estimates-table" style={{
          background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0',
          boxShadow: '0 1px 3px rgba(0,0,0,0.04)', overflow: 'hidden', flex: 1, display: 'flex', flexDirection: 'column',
        }}>
          <div style={{
            display: 'grid', gridTemplateColumns: '140px 1fr 120px 120px 120px 110px',
            padding: '12px 20px', borderBottom: '1px solid #f1f5f9', background: '#f8fafc', flexShrink: 0,
          }}>
            {['Estimate #', 'Client', 'Issue Date', 'Expiry Date', 'Total', 'Status'].map(h => (
              <span key={h} style={{ fontSize: 12, fontWeight: 600, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{h}</span>
            ))}
          </div>
          <div style={{ flex: 1, overflowY: 'auto' }}>
            {filtered.length === 0 ? emptyState : (
              filtered.map(est => (
                <div
                  key={est.id}
                  onClick={() => onSelect(est)}
                  style={{
                    display: 'grid', gridTemplateColumns: '140px 1fr 120px 120px 120px 110px',
                    padding: '14px 20px', borderBottom: '1px solid #f9fafb',
                    cursor: 'pointer', alignItems: 'center',
                  }}
                  onMouseEnter={e => e.currentTarget.style.background = '#f8fafc'}
                  onMouseLeave={e => e.currentTarget.style.background = '#fff'}
                >
                  <div>
                    <span style={{ fontSize: 13, fontWeight: 600, color: '#0f172a', display: 'block' }}>{est.estimate_number}</span>
                    {est.converted_invoice_id && (
                      <LinkPill
                        label={`→ ${est.converted_invoice_number || 'Invoice'}`}
                        title={`View invoice ${est.converted_invoice_number || ''}`}
                        onClick={() => navigate('/invoices', { state: { openId: est.converted_invoice_id } })}
                      />
                    )}
                  </div>
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 600, color: '#0f172a' }}>{est.client_name || '—'}</div>
                    {est.client_company && <div style={{ fontSize: 12, color: '#94a3b8' }}>{est.client_company}</div>}
                  </div>
                  <span style={{ fontSize: 13, color: '#475569' }}>{est.issue_date}</span>
                  <span style={{ fontSize: 13, color: '#475569' }}>{est.expiry_date}</span>
                  <span style={{ fontSize: 13, fontWeight: 600, color: '#0f172a' }}>{fmt(est.total)}</span>
                  <StatusBadge status={est.status} />
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* ── FAB — mobile only ── */}
      {isMobile && !isReadOnly && (
        <button
          onClick={onNew}
          title="New Quote"
          style={{
            position:       'fixed',
            bottom:         80,
            right:          16,
            width:          56,
            height:         56,
            borderRadius:   '50%',
            background:     'var(--primary, #14b8a6)',
            color:          '#fff',
            border:         'none',
            boxShadow:      '0 4px 20px rgba(0,0,0,0.24)',
            cursor:         'pointer',
            display:        'flex',
            alignItems:     'center',
            justifyContent: 'center',
            zIndex:         50,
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

export default function Estimates() {
  const trialStatus = useTrialStatus()
  const isReadOnly  = trialStatus?.isReadOnly ?? false
  const { user } = useAuth()
  const location = useLocation()

  // Shared data from global cache
  const { clients, catalog, profile: settings, refreshClients } = useAppData()

  const [view, setView] = useState('list')
  const [editing, setEditing] = useState(null)
  const [estimates, setEstimates] = useState([])
  const [loading, setLoading] = useState(true)
  const [toast, setToast] = useState(null)
  // Mobile list-view actions
  const [approveListEst,       setApproveListEst]       = useState(null)
  const [deleteListConfirmEst, setDeleteListConfirmEst] = useState(null)
  const [deletingFromList,     setDeletingFromList]     = useState(false)

  const load = useCallback(async () => {
    if (!user) return
    setLoading(true)
    const { data: estData } = await supabase
      .from('estimates').select('*').eq('user_id', user.id).order('created_at', { ascending: false })

    // Batch-fetch invoice numbers for any estimates already converted to an
    // invoice, so the list can show a "→ INV-XXXX" pill without a per-row query.
    const convertedIds = [...new Set((estData ?? []).map(e => e.converted_invoice_id).filter(Boolean))]
    let invoiceNumberById = {}
    if (convertedIds.length > 0) {
      const { data: invData } = await supabase
        .from('invoices').select('id, invoice_number').in('id', convertedIds)
      invoiceNumberById = Object.fromEntries((invData ?? []).map(i => [i.id, i.invoice_number]))
    }

    const clientMap = {}
    for (const c of clients) clientMap[c.id] = c
    const enriched = (estData ?? []).map(e => ({
      ...e,
      client_name:    clientMap[e.client_id]?.name    || '',
      client_company: clientMap[e.client_id]?.company_name || '',
      converted_invoice_number: e.converted_invoice_id ? (invoiceNumberById[e.converted_invoice_id] || null) : null,
    }))

    setEstimates(enriched)
    setLoading(false)
  }, [user, clients])

  useEffect(() => { load() }, [load])

  // Open a specific estimate when navigated here with state.openId
  // (e.g. from the "Undo Convert" action on an invoice)
  useEffect(() => {
    const openId = location.state?.openId
    if (!openId || loading) return
    loadDocument(supabase, 'estimate', openId).then(({ header, items }) => {
      setEditing({ ...header, items })
      setView('form')
    }).catch(e => setToast({ message: e.message, type: 'error' }))
  }, [location.state?.openId, loading])

  function openNew() { setEditing(null); setView('form') }

  // Auto-open new quote form when navigated via the quick-create menu
  useEffect(() => {
    if (location.state?.quickCreate && !isReadOnly) {
      openNew()
      window.history.replaceState({}, '')
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  async function openEdit(est) {
    try {
      const { header, items } = await loadDocument(supabase, 'estimate', est.id)
      setEditing({ ...header, items })
      setView('form')
    } catch (e) {
      setToast({ message: e.message, type: 'error' })
    }
  }

  function handleBack() { setView('list'); setEditing(null); load() }

  async function handleSaved(savedEst) {
    await load()
    setToast({ message: 'Estimate saved.', type: 'success' })
    // Re-open with full data (includes items array)
    try {
      const { header, items } = await loadDocument(supabase, 'estimate', savedEst.id)
      setEditing({ ...header, items })
    } catch (e) {
      setToast({ message: e.message, type: 'error' })
    }
  }

  function handleDeleted() {
    load()
    setToast({ message: 'Estimate deleted.', type: 'success' })
    setView('list')
    setEditing(null)
  }

  // ── Mobile list-action: approve ───────────────────────────────────────────
  async function handleApproveFromList(est) {
    setApproveListEst(null)
    const { error } = await supabase
      .from('estimates')
      .update({ status: 'approved', previous_status: est.status })
      .eq('id', est.id)
      .eq('user_id', user.id)
    if (error) { setToast({ message: error.message, type: 'error' }) }
    else { await load(); setToast({ message: 'Estimate approved.', type: 'success' }) }
  }

  // ── Mobile list-action: delete ────────────────────────────────────────────
  async function handleDeleteFromList() {
    const est = deleteListConfirmEst
    if (!est) return
    setDeletingFromList(true)
    const { error } = await supabase.from('estimates').delete().eq('id', est.id).eq('user_id', user.id)
    setDeletingFromList(false)
    setDeleteListConfirmEst(null)
    if (error) { setToast({ message: error.message, type: 'error' }) }
    else { await load(); setToast({ message: 'Estimate deleted.', type: 'success' }) }
  }

  if (loading && view === 'list') {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: '#94a3b8', fontSize: 14 }}>
        Loading…
      </div>
    )
  }

  return (
    <>
      <style>{`@keyframes fadeSlideUp { from { opacity: 0; transform: translateX(-50%) translateY(12px); } to { opacity: 1; transform: translateX(-50%) translateY(0); } }`}</style>
      {view === 'list'
        ? <ListView
            estimates={estimates}
            onNew={openNew}
            onSelect={openEdit}
            onApprove={est => handleApproveFromList(est)}
            onDelete={est => setDeleteListConfirmEst(est)}
            isReadOnly={isReadOnly}
          />
        : <EstimateForm
            estimate={editing}
            clients={clients}
            catalog={catalog}
            settings={settings}
            onBack={handleBack}
            onSaved={handleSaved}
            onDeleted={handleDeleted}
            isReadOnly={isReadOnly}
          />
      }
      {/* ── Mobile: Delete confirmation from list card ── */}
      {deleteListConfirmEst && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 2000 }}>
          <div style={{ background: '#fff', borderRadius: 14, padding: 28, width: 340, maxWidth: '92vw', boxShadow: '0 20px 60px rgba(0,0,0,0.18)' }}>
            <h3 style={{ margin: '0 0 10px', fontSize: 17, fontWeight: 700, color: '#0f172a' }}>Delete Estimate?</h3>
            <p style={{ color: '#64748b', fontSize: 14, marginBottom: 22 }}>
              Delete <strong>{deleteListConfirmEst.estimate_number}</strong>? This cannot be undone.
            </p>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
              <button onClick={() => setDeleteListConfirmEst(null)}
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

      {toast && <Toast message={toast.message} type={toast.type} onDone={() => setToast(null)} />}
    </>
  )
}
