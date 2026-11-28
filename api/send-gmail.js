// Vercel Serverless Function — sends an email via the Gmail API using a
// user's stored OAuth tokens, refreshing the access token first if needed.
// POST /api/send-gmail

import { createClient } from '@supabase/supabase-js';

function base64UrlEncode(str) {
  return Buffer.from(str)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

// RFC 2047 encoded-word encoding for non-ASCII Subject headers (em dashes,
// smart quotes, accented characters) — raw UTF-8 bytes in a header break
// most mail clients, so non-ASCII subjects must be base64-encoded words.
function encodeEmailSubject(subject) {
  const hasNonAscii = /[^\x00-\x7F]/.test(subject);
  if (!hasNonAscii) return subject; // ASCII only — no encoding needed

  const encoded = Buffer.from(subject, 'utf8').toString('base64');
  return `=?UTF-8?B?${encoded}?=`;
}

// ── Message building ─────────────────────────────────────────────────────────
// Kept in this file (not a shared module) because Vercel only transpiles each
// function's entry file. Exported so the message can be inspected offline.

function cleanHeader(value) {
  return String(value ?? '').replace(/[\r\n\0]+/g, ' ').trim();
}

// "Name <addr>" with the name made safe: RFC 2047 when non-ASCII, quoted when it
// has specials, never containing a line break.
function formatFromHeader(name, address) {
  const n = cleanHeader(name);
  if (!n) return `<${address}>`;
  if (/[^\x20-\x7E]/.test(n)) return `=?UTF-8?B?${Buffer.from(n, 'utf8').toString('base64')}?= <${address}>`;
  if (/^[A-Za-z0-9 !#$%&'*+\-/=?^_`{|}~]+$/.test(n)) return `${n} <${address}>`;
  return `"${n.replace(/["\\]/g, '\\$&')}" <${address}>`;
}

// Base64 wrapped at 76 characters with CRLF (RFC 2045) — one unbroken line of
// base64 breaks the 998-character line limit and is a spam signal.
function wrapBase64(b64) {
  return String(b64).replace(/\s+/g, '').replace(/(.{76})/g, '$1\r\n').replace(/\r\n$/, '');
}

function decodeEntities(str) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', rsquo: '\u2019', lsquo: '\u2018', rdquo: '\u201D', ldquo: '\u201C', copy: '\u00A9' };
  return str
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, n) => (named[n.toLowerCase()] !== undefined ? named[n.toLowerCase()] : m));
}

// A real plain-text rendering of an HTML email (same rules as send-reminder.php).
function htmlToText(html) {
  let t = String(html || '');
  t = t.replace(/<(head|style|script|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  t = t.replace(/<!--[\s\S]*?-->/g, '');
  t = t.replace(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a\s*>/gi, (m, d, sq, inner) => {
    const url = decodeEntities((d !== undefined && d !== '' ? d : sq || '').trim());
    const txt = decodeEntities(inner.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
    if (!url || url[0] === '#') return txt;
    if (/^mailto:/i.test(url)) {
      const addr = url.slice(7);
      return !txt || txt === addr ? addr : `${txt} (${addr})`;
    }
    if (!txt || txt === url) return url;
    return `${txt} (${url})`;
  });
  t = t.replace(/<\s*br\s*\/?>/gi, '\n');
  t = t.replace(/<\s*hr\b[^>]*>/gi, '\n----\n');
  t = t.replace(/<\s*li\b[^>]*>/gi, '\n- ');
  t = t.replace(/<\/\s*(p|div|tr|h[1-6]|li|table|ul|ol|blockquote)\s*>/gi, '\n');
  t = t.replace(/<\/\s*(td|th)\s*>/gi, ' ');
  t = t.replace(/<[^>]*>/g, '');
  t = decodeEntities(t).replace(/\u00A0/g, ' ');
  t = t.split(/\r\n|\r|\n/).map(l => l.replace(/[ \t]+/g, ' ').trim()).join('\n');
  return t.replace(/\n{3,}/g, '\n\n').trim();
}

// Quoted-printable for the text parts (CRLF line endings, lines <= 76 chars).
function encodeQuotedPrintable(str) {
  const bytes = Buffer.from(String(str).replace(/\r\n|\r|\n/g, '\r\n'), 'utf8');
  let out = '';
  let line = '';
  const push = (chunk) => {
    if (line.length + chunk.length > 75) { out += line + '=\r\n'; line = ''; }
    line += chunk;
  };
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 13 && bytes[i + 1] === 10) { out += line + '\r\n'; line = ''; i++; continue; }
    const nextIsEol = i + 1 >= bytes.length || (bytes[i + 1] === 13 && bytes[i + 2] === 10);
    const printable = (b >= 33 && b <= 126 && b !== 61) || ((b === 32 || b === 9) && !nextIsEol);
    push(printable ? String.fromCharCode(b) : '=' + b.toString(16).toUpperCase().padStart(2, '0'));
  }
  return out + line;
}

export function buildRawEmail({ fromHeader, to, cc, bcc, subject, html, pdfBase64, pdfFilename }) {
  const stamp = Date.now();
  const rand = Math.random().toString(16).slice(2, 12);
  const inner = `alt_${rand}${stamp}`;
  const outer = `mixed_${rand}${stamp}`;
  const filename = cleanHeader(pdfFilename || 'document.pdf').replace(/[^A-Za-z0-9._ ()\-]/g, '_') || 'document.pdf';

  const headers =
    `From: ${fromHeader}\r\n` +
    `To: ${cleanHeader(to)}\r\n` +
    (cc ? `Cc: ${cleanHeader(cc)}\r\n` : '') +
    // Gmail's send API delivers to Bcc recipients and strips the header from the delivered copy.
    (bcc ? `Bcc: ${cleanHeader(bcc)}\r\n` : '') +
    `Subject: ${encodeEmailSubject(cleanHeader(subject))}\r\n` +
    `MIME-Version: 1.0\r\n`;

  const alternative =
    `--${inner}\r\n` +
    `Content-Type: text/plain; charset="UTF-8"\r\n` +
    `Content-Transfer-Encoding: quoted-printable\r\n\r\n` +
    `${encodeQuotedPrintable(htmlToText(html))}\r\n` +
    `--${inner}\r\n` +
    `Content-Type: text/html; charset="UTF-8"\r\n` +
    `Content-Transfer-Encoding: quoted-printable\r\n\r\n` +
    `${encodeQuotedPrintable(html)}\r\n` +
    `--${inner}--\r\n`;

  if (pdfBase64) {
    return headers +
      `Content-Type: multipart/mixed; boundary="${outer}"\r\n\r\n` +
      `--${outer}\r\n` +
      `Content-Type: multipart/alternative; boundary="${inner}"\r\n\r\n` +
      alternative + `\r\n` +
      `--${outer}\r\n` +
      `Content-Type: application/pdf; name="${filename}"\r\n` +
      `Content-Transfer-Encoding: base64\r\n` +
      `Content-Disposition: attachment; filename="${filename}"\r\n\r\n` +
      `${wrapBase64(pdfBase64)}\r\n` +
      `--${outer}--\r\n`;
  }
  return headers +
    `Content-Type: multipart/alternative; boundary="${inner}"\r\n\r\n` +
    alternative;
}

// Refresh an expired/near-expiry Gmail access token and persist the new
// token + expiry onto the user's profile row.
async function refreshGmailToken(supabase, userId, refreshToken) {
  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GMAIL_CLIENT_ID,
      client_secret: process.env.GMAIL_CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });

  const tokenData = await tokenResponse.json();

  if (!tokenResponse.ok || !tokenData.access_token) {
    throw new Error('refresh_failed');
  }

  const newExpiry = new Date(Date.now() + tokenData.expires_in * 1000).toISOString();

  const { error: updateError } = await supabase
    .from('profiles')
    .update({
      gmail_access_token: tokenData.access_token,
      gmail_token_expiry: newExpiry,
    })
    .eq('id', userId);

  if (updateError) {
    throw new Error('refresh_failed');
  }

  return tokenData.access_token;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const supabase = createClient(
    process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY
  );

  try {
    const {
      user_id,
      to,
      subject,
      html,
      pdf_base64,
      pdf_filename,
      from_name,
      cc,
      bcc,
    } = req.body || {};

    if (!user_id || !to || !subject || !html) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    // Step 1: Fetch the user's stored Gmail tokens.
    const { data: rows, error: fetchError } = await supabase
      .from('profiles')
      .select('gmail_access_token, gmail_refresh_token, gmail_token_expiry, gmail_connected_email')
      .eq('id', user_id)
      .limit(1);

    const profile = fetchError ? null : rows?.[0] ?? null;

    if (!profile || !profile.gmail_access_token || !profile.gmail_refresh_token) {
      return res.status(401).json({ error: 'Gmail not connected' });
    }

    // Step 2: Refresh the access token if it's expired or about to expire.
    let accessToken = profile.gmail_access_token;
    const expiry = profile.gmail_token_expiry ? new Date(profile.gmail_token_expiry) : null;
    const fiveMinutesFromNow = new Date(Date.now() + 5 * 60 * 1000);
    const needsRefresh = !expiry || isNaN(expiry.getTime()) || expiry <= fiveMinutesFromNow;

    if (needsRefresh) {
      try {
        accessToken = await refreshGmailToken(supabase, user_id, profile.gmail_refresh_token);
      } catch (_) {
        return res.status(401).json({ error: 'Gmail token expired. Please reconnect Gmail in Settings.' });
      }
    }

    // Step 3: Build the RFC 2822 email message (multipart/alternative: real
    // plain text + HTML, wrapped base64 attachment). Gmail adds Date and
    // Message-ID itself and signs the message with the connected account's DKIM.
    const rawEmail = buildRawEmail({
      fromHeader: formatFromHeader(from_name || 'FundiBill', profile.gmail_connected_email),
      to, cc, bcc, subject, html,
      pdfBase64: pdf_base64,
      pdfFilename: pdf_filename,
    });

    const encodedMessage = base64UrlEncode(rawEmail);

    // Step 4: Send via the Gmail API.
    const sendResponse = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ raw: encodedMessage }),
    });

    const sendData = await sendResponse.json().catch(() => ({}));

    if (!sendResponse.ok) {
      console.error('send-gmail: Gmail API send failed', sendResponse.status, sendData);
      return res.status(500).json({ error: 'Failed to send email', details: sendData });
    }

    return res.status(200).json({ success: true, messageId: sendData.id });
  } catch (error) {
    console.error('send-gmail error:', error.message);
    return res.status(500).json({ error: 'Failed to send email' });
  }
}
