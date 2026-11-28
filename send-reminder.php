<?php
// ─────────────────────────────────────────────────────────────────────────────
// FundiBill SMTP relay (api.fundibill.online/send-reminder.php)
//
// Input fields and the JSON returned are unchanged (see the request handler at
// the bottom). The message-building helpers live at the top of the file so that
// test-build-message.php can load them without connecting to anything: it
// defines FUNDIBILL_RELAY_LIB first, which makes this file stop right after the
// helper functions.
// ─────────────────────────────────────────────────────────────────────────────

class RelayException extends Exception {}

function relay_random_hex($bytes) {
  if (function_exists('random_bytes')) {
    try { return bin2hex(random_bytes($bytes)); } catch (Exception $e) { /* fall through */ }
  }
  if (function_exists('openssl_random_pseudo_bytes')) {
    return bin2hex(openssl_random_pseudo_bytes($bytes));
  }
  $out = '';
  for ($i = 0; $i < $bytes; $i++) $out .= sprintf('%02x', mt_rand(0, 255));
  return $out;
}

// Remove everything that could end or extend a header line.
function relay_clean_header($s) {
  $s = (string) $s;
  $s = preg_replace('/[\r\n\0]+/', ' ', $s);
  return trim($s);
}

function relay_is_ascii($s) {
  return !preg_match('/[^\x20-\x7E]/', $s);
}

// RFC 2047 encoded-words, folded onto continuation lines. Each word stays within
// 75 characters and never splits a UTF-8 character.
function relay_encode_words($s) {
  $chars = preg_split('//u', $s, -1, PREG_SPLIT_NO_EMPTY);
  if ($chars === false) $chars = str_split($s);
  $words = array();
  $cur = '';
  foreach ($chars as $ch) {
    if (strlen($cur) + strlen($ch) > 42) {
      $words[] = $cur;
      $cur = '';
    }
    $cur .= $ch;
  }
  if ($cur !== '') $words[] = $cur;
  $encoded = array();
  foreach ($words as $w) $encoded[] = '=?UTF-8?B?' . base64_encode($w) . '?=';
  return implode("\r\n ", $encoded);
}

function relay_encode_subject($subject) {
  $subject = relay_clean_header($subject);
  if ($subject === '') return '';
  if (relay_is_ascii($subject)) return substr($subject, 0, 900);
  return relay_encode_words($subject);
}

function relay_format_from($name, $addr) {
  $name = relay_clean_header($name);
  if ($name === '') return '<' . $addr . '>';
  if (!relay_is_ascii($name)) return relay_encode_words($name) . ' <' . $addr . '>';
  if (preg_match('/^[A-Za-z0-9 !#$%&\'*+\-\/=?^_`{|}~]+$/', $name)) return $name . ' <' . $addr . '>';
  return '"' . addcslashes($name, '"\\') . '" <' . $addr . '>';
}

// One address, cleaned of anything that could break a header. Accepts
// "Name <a@b.c>" and returns just "a@b.c". Returns '' if it is not a usable address.
function relay_clean_address($raw) {
  $a = relay_clean_header($raw);
  if (preg_match('/<([^<>]+)>\s*$/', $a, $m)) $a = trim($m[1]);
  $a = str_replace(array('<', '>', '"', ' ', ',', ';'), '', $a);
  return filter_var($a, FILTER_VALIDATE_EMAIL) ? $a : '';
}

// Splits a comma/semicolon separated list. Returns array('ok' => [...], 'invalid' => [...]).
function relay_parse_addresses($raw) {
  $res = array('ok' => array(), 'invalid' => array());
  if (is_array($raw)) $raw = implode(',', $raw);
  $raw = (string) $raw;
  if (trim($raw) === '') return $res;
  foreach (preg_split('/[,;]+/', $raw) as $part) {
    $part = trim($part);
    if ($part === '') continue;
    $clean = relay_clean_address($part);
    if ($clean === '') $res['invalid'][] = relay_clean_header($part);
    else $res['ok'][] = $clean;
  }
  return $res;
}

function relay_unique_addresses($list) {
  $seen = array();
  $out = array();
  foreach ($list as $a) {
    $k = strtolower($a);
    if (isset($seen[$k])) continue;
    $seen[$k] = true;
    $out[] = $a;
  }
  return $out;
}

function relay_crlf($s) {
  return preg_replace("/\r\n|\r|\n/", "\r\n", (string) $s);
}

function relay_looks_like_html($s) {
  $t = ltrim((string) $s);
  if ($t === '') return false;
  return $t[0] === '<' || preg_match('/<(html|table|!doctype)/i', $t) === 1;
}

// A real plain-text rendering of an HTML email.
function relay_html_to_text($html) {
  $t = (string) $html;
  $t = preg_replace('~<(head|style|script|title)\b[^>]*>.*?</\1\s*>~is', '', $t);
  $t = preg_replace('~<!--.*?-->~s', '', $t);
  $t = preg_replace_callback(
    '~<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|\'([^\']*)\')[^>]*>(.*?)</a\s*>~is',
    function ($m) {
      $url = html_entity_decode(trim($m[1] !== '' ? $m[1] : $m[2]), ENT_QUOTES | ENT_HTML5, 'UTF-8');
      $txt = trim(preg_replace('/\s+/', ' ', html_entity_decode(strip_tags($m[3]), ENT_QUOTES | ENT_HTML5, 'UTF-8')));
      if ($url === '' || $url[0] === '#') return $txt;
      if (stripos($url, 'mailto:') === 0) {
        $addr = substr($url, 7);
        return ($txt === '' || $txt === $addr) ? $addr : $txt . ' (' . $addr . ')';
      }
      if ($txt === '' || $txt === $url) return $url;
      return $txt . ' (' . $url . ')';
    },
    $t
  );
  $t = preg_replace('~<\s*br\s*/?>~i', "\n", $t);
  $t = preg_replace('~<\s*hr\b[^>]*>~i', "\n----\n", $t);
  $t = preg_replace('~<\s*li\b[^>]*>~i', "\n- ", $t);
  $t = preg_replace('~</\s*(p|div|tr|h[1-6]|li|table|ul|ol|blockquote)\s*>~i', "\n", $t);
  $t = preg_replace('~</\s*(td|th)\s*>~i', ' ', $t);
  $t = strip_tags($t);
  $t = html_entity_decode($t, ENT_QUOTES | ENT_HTML5, 'UTF-8');
  $t = str_replace("\xC2\xA0", ' ', $t);
  $t = relay_crlf($t);
  $lines = array();
  foreach (explode("\r\n", $t) as $line) {
    $lines[] = trim(preg_replace('/[ \t]+/', ' ', $line));
  }
  $t = implode("\n", $lines);
  $t = preg_replace("/\n{3,}/", "\n\n", $t);
  return trim($t);
}

function relay_text_alternative($text_body, $html_body) {
  $text = (string) $text_body;
  if (trim($text) === '' || relay_looks_like_html($text)) {
    $source = trim((string) $html_body) !== '' ? $html_body : $text;
    return relay_html_to_text($source);
  }
  return $text;
}

function relay_safe_filename($name) {
  $name = relay_clean_header($name);
  $name = preg_replace('/[^A-Za-z0-9._ \-()]/', '_', $name);
  return $name !== '' ? $name : 'document.pdf';
}

// Builds the complete message (headers + body) exactly as it will be sent, plus
// the envelope. Opens no connection. $p keys:
//   from_name, from_addr, to, cc, bcc (raw strings), subject, html_body,
//   text_body, pdf_base64, pdf_filename
function relay_build_message($p) {
  $from_addr = relay_clean_address(isset($p['from_addr']) ? $p['from_addr'] : '');
  if ($from_addr === '') throw new RelayException('Invalid sender address');

  $to  = relay_parse_addresses(isset($p['to'])  ? $p['to']  : '');
  $cc  = relay_parse_addresses(isset($p['cc'])  ? $p['cc']  : '');
  $bcc = relay_parse_addresses(isset($p['bcc']) ? $p['bcc'] : '');
  $to_list  = relay_unique_addresses($to['ok']);
  $cc_list  = relay_unique_addresses($cc['ok']);
  $bcc_list = relay_unique_addresses($bcc['ok']);
  if (empty($to_list)) throw new RelayException('No valid recipient address');
  $invalid = array_merge($to['invalid'], $cc['invalid'], $bcc['invalid']);

  // Envelope: To + Cc + Bcc, each address once.
  $envelope = relay_unique_addresses(array_merge($to_list, $cc_list, $bcc_list));

  $domain = substr(strrchr($from_addr, '@'), 1);
  if ($domain === false || $domain === '') $domain = 'localhost';
  $message_id = '<' . relay_random_hex(10) . '.' . time() . '@' . $domain . '>';

  $subject = relay_encode_subject(isset($p['subject']) ? $p['subject'] : '');
  $html = relay_crlf(isset($p['html_body']) ? $p['html_body'] : '');
  $text = relay_crlf(relay_text_alternative(
    isset($p['text_body']) ? $p['text_body'] : '',
    isset($p['html_body']) ? $p['html_body'] : ''
  ));

  $pdf_b64 = '';
  $pdf_in = isset($p['pdf_base64']) ? (string) $p['pdf_base64'] : '';
  if ($pdf_in !== '') {
    $pdf_in = preg_replace('/^data:[^,]*,/', '', $pdf_in);
    $bin = base64_decode(preg_replace('/\s+/', '', $pdf_in), true);
    if ($bin === false || $bin === '') {
      throw new RelayException('pdf_base64 was provided but could not be decoded into any data');
    }
    $pdf_b64 = chunk_split(base64_encode($bin), 76, "\r\n");
  }
  $pdf_name = relay_safe_filename(isset($p['pdf_filename']) ? $p['pdf_filename'] : 'document.pdf');

  $outer = 'outer_' . relay_random_hex(12);
  $inner = 'inner_' . relay_random_hex(12);

  $h  = 'Date: ' . date('r') . "\r\n";
  $h .= 'From: ' . relay_format_from(isset($p['from_name']) ? $p['from_name'] : '', $from_addr) . "\r\n";
  $h .= 'To: ' . implode(', ', $to_list) . "\r\n";
  // Cc is a real header. Bcc is deliberately NEVER written as a header: those
  // recipients only get a RCPT TO, which is the whole point of a blind copy.
  if (!empty($cc_list)) $h .= 'Cc: ' . implode(', ', $cc_list) . "\r\n";
  $h .= 'Subject: ' . $subject . "\r\n";
  $h .= 'Message-ID: ' . $message_id . "\r\n";
  $h .= 'Reply-To: ' . $from_addr . "\r\n";
  $h .= "MIME-Version: 1.0\r\n";

  $alt  = "--{$inner}\r\n";
  $alt .= "Content-Type: text/plain; charset=utf-8\r\n";
  $alt .= "Content-Transfer-Encoding: quoted-printable\r\n\r\n";
  $alt .= quoted_printable_encode($text) . "\r\n";
  $alt .= "--{$inner}\r\n";
  $alt .= "Content-Type: text/html; charset=utf-8\r\n";
  $alt .= "Content-Transfer-Encoding: quoted-printable\r\n\r\n";
  $alt .= quoted_printable_encode($html) . "\r\n";
  $alt .= "--{$inner}--\r\n";

  if ($pdf_b64 !== '') {
    $h .= "Content-Type: multipart/mixed; boundary=\"{$outer}\"\r\n";
    $body  = "--{$outer}\r\n";
    $body .= "Content-Type: multipart/alternative; boundary=\"{$inner}\"\r\n\r\n";
    $body .= $alt . "\r\n";
    $body .= "--{$outer}\r\n";
    $body .= "Content-Type: application/pdf; name=\"{$pdf_name}\"\r\n";
    $body .= "Content-Disposition: attachment; filename=\"{$pdf_name}\"\r\n";
    $body .= "Content-Transfer-Encoding: base64\r\n\r\n";
    $body .= $pdf_b64 . "\r\n";
    $body .= "--{$outer}--\r\n";
  } else {
    $h .= "Content-Type: multipart/alternative; boundary=\"{$inner}\"\r\n";
    $body = $alt;
  }

  $message = $h . "\r\n" . $body;
  // Every line ending is a real CRLF, whatever the payload arrived with.
  $message = relay_crlf($message);

  // RFC 5321 dot-stuffing: a line that begins with "." would end the DATA phase.
  $message = preg_replace('/\r\n\./', "\r\n..", $message);
  if (substr($message, 0, 1) === '.') $message = '.' . $message;

  return array(
    'message'    => $message,
    'message_id' => $message_id,
    'to'         => $to_list,
    'cc'         => $cc_list,
    'bcc'        => $bcc_list,
    'envelope'   => $envelope,
    'invalid'    => $invalid,
    'from_addr'  => $from_addr,
  );
}

// ── send.log ────────────────────────────────────────────────────────────────
// One line per send. Never logs passwords, bodies, attachments or full
// recipient addresses (domains only; addresses inside server replies are masked).
function relay_mask_addresses($s) {
  return preg_replace('/[A-Za-z0-9._%+\-]+@([A-Za-z0-9.\-]+)/', '***@$1', (string) $s);
}

function relay_log($ctx, $final_reply) {
  try {
    $dir = __DIR__;
    $file = $dir . '/send.log';
    $htaccess = $dir . '/.htaccess';
    $rule = "\n# Added by send-reminder.php: keep the send log private\n"
          . "<Files \"send.log\">\n"
          . "  <IfModule mod_authz_core.c>\n    Require all denied\n  </IfModule>\n"
          . "  <IfModule !mod_authz_core.c>\n    Order allow,deny\n    Deny from all\n  </IfModule>\n"
          . "</Files>\n";
    if (!file_exists($htaccess)) {
      @file_put_contents($htaccess, ltrim($rule), LOCK_EX);
    } elseif (strpos((string) @file_get_contents($htaccess), 'send.log') === false) {
      @file_put_contents($htaccess, $rule, FILE_APPEND | LOCK_EX);
    }

    if (file_exists($file) && @filesize($file) > 1048576) {
      $data = (string) @file_get_contents($file);
      $half = (int) (strlen($data) / 2);
      $nl = strpos($data, "\n", $half);
      $data = ($nl === false) ? '' : substr($data, $nl + 1);
      @file_put_contents($file, $data, LOCK_EX);
    }

    $reply = relay_mask_addresses(trim(preg_replace('/\s+/', ' ', (string) $final_reply)));
    $line = date('c')
      . ' | host=' . (isset($ctx['host']) ? $ctx['host'] : '')
      . ' | from=' . (isset($ctx['from']) ? $ctx['from'] : '')
      . ' | rcpt=' . (isset($ctx['rcpt']) ? $ctx['rcpt'] : 0)
      . ' | domains=' . (isset($ctx['domains']) ? $ctx['domains'] : '')
      . ' | msgid=' . (isset($ctx['msgid']) ? $ctx['msgid'] : '')
      . ' | size=' . (isset($ctx['size']) ? $ctx['size'] : 0)
      . ' | reply=' . substr($reply, 0, 300) . "\n";
    @file_put_contents($file, $line, FILE_APPEND | LOCK_EX);
  } catch (Exception $e) {
    // Logging must never break sending.
  }
}

function relay_domains($addresses) {
  $d = array();
  foreach ($addresses as $a) {
    $pos = strrpos($a, '@');
    if ($pos !== false) $d[strtolower(substr($a, $pos + 1))] = true;
  }
  return implode(',', array_keys($d));
}

// Used by test-build-message.php: stop here, define nothing else, open nothing.
if (defined('FUNDIBILL_RELAY_LIB')) {
  return;
}

// ─────────────────────────────────────────────────────────────────────────────
// Request handling
// ─────────────────────────────────────────────────────────────────────────────

ini_set('display_errors', 0);
ini_set('log_errors', 1);
error_reporting(E_ALL);

register_shutdown_function(function() {
  $error = error_get_last();
  if ($error && in_array($error['type'], [E_ERROR, E_PARSE, E_CORE_ERROR, E_COMPILE_ERROR])) {
    if (!headers_sent()) {
      http_response_code(500);
      header('Content-Type: application/json');
      header('Access-Control-Allow-Origin: *');
    }
    echo json_encode([
      'error' => 'PHP Fatal Error',
      'message' => $error['message'],
      'file' => basename($error['file']),
      'line' => $error['line']
    ]);
  }
});

header('Access-Control-Allow-Origin: *');
header('Access-Control-Allow-Methods: POST, OPTIONS');
header('Access-Control-Allow-Headers: Content-Type');
header('Content-Type: application/json');

if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
  http_response_code(200);
  exit();
}

$raw_body = file_get_contents('php://input');
$body = json_decode($raw_body, true);

if (!is_array($body)) {
  http_response_code(400);
  echo json_encode([
    'error' => 'Invalid or oversized request body',
    'raw_length' => strlen($raw_body)
  ]);
  exit();
}

$smtp_host     = isset($body['smtp_host']) ? $body['smtp_host'] : '';
$smtp_port     = intval(isset($body['smtp_port']) ? $body['smtp_port'] : 587);
$smtp_user     = isset($body['smtp_user']) ? $body['smtp_user'] : '';
$smtp_password = isset($body['smtp_password']) ? $body['smtp_password'] : '';
$from_name     = isset($body['from_name']) ? $body['from_name'] : '';
$to_email      = isset($body['to_email']) ? $body['to_email'] : '';
$cc_email      = isset($body['cc_email']) ? $body['cc_email'] : '';
$bcc_email     = isset($body['bcc_email']) ? $body['bcc_email'] : '';
$subject       = isset($body['subject']) ? $body['subject'] : '';
$html_body     = isset($body['html_body']) ? $body['html_body'] : '';
$text_body     = isset($body['text_body']) ? $body['text_body'] : '';
$pdf_base64    = isset($body['pdf_base64']) ? $body['pdf_base64'] : '';
$pdf_filename  = isset($body['pdf_filename']) ? $body['pdf_filename'] : 'document.pdf';

if (!$smtp_host || !$smtp_user || !$smtp_password || !$to_email) {
  http_response_code(400);
  echo json_encode([
    'error' => 'Missing required fields',
    'smtp_host' => $smtp_host ? 'set' : 'missing',
    'smtp_user' => $smtp_user ? 'set' : 'missing',
    'smtp_password' => $smtp_password ? 'set' : 'missing',
    'to_email' => $to_email ? 'set' : 'missing',
  ]);
  exit();
}

try {
  $built = relay_build_message([
    'from_name'    => $from_name,
    'from_addr'    => $smtp_user,
    'to'           => $to_email,
    'cc'           => $cc_email,
    'bcc'          => $bcc_email,
    'subject'      => $subject,
    'html_body'    => $html_body,
    'text_body'    => $text_body,
    'pdf_base64'   => $pdf_base64,
    'pdf_filename' => $pdf_filename,
  ]);
} catch (RelayException $e) {
  http_response_code(400);
  echo json_encode(['error' => $e->getMessage()]);
  exit();
}

$raw_message = $built['message'];
$log_ctx = [
  'host'    => preg_replace('/[^A-Za-z0-9.\-]/', '', $smtp_host),
  'from'    => $built['from_addr'],
  'rcpt'    => count($built['envelope']),
  'domains' => relay_domains($built['envelope']),
  'msgid'   => $built['message_id'],
  'size'    => strlen($raw_message),
];

$context = stream_context_create([
  'ssl' => [
    'verify_peer'      => false,
    'verify_peer_name' => false,
  ]
]);

$protocol = ($smtp_port === 465) ? 'ssl' : 'tcp';

$socket = @stream_socket_client(
  "{$protocol}://{$smtp_host}:{$smtp_port}",
  $errno, $errstr, 30,
  STREAM_CLIENT_CONNECT,
  $context
);

if (!$socket) {
  relay_log($log_ctx, "connection failed: {$errstr}");
  http_response_code(500);
  echo json_encode(['error' => "SMTP connection failed: {$errstr}"]);
  exit();
}

stream_set_timeout($socket, 60);

function read_smtp($socket) {
  $data = '';
  $attempts = 0;
  while ($attempts < 200) {
    $line = fgets($socket, 515);
    if ($line === false) break;
    $data .= $line;
    if (substr($line, 3, 1) == ' ') break;
    $info = stream_get_meta_data($socket);
    if ($info['timed_out']) break;
    $attempts++;
  }
  return $data;
}

function write_smtp($socket, $cmd) {
  fwrite($socket, $cmd . "\r\n");
  return read_smtp($socket);
}

// Numeric code of the LAST line of a (possibly multi-line) SMTP reply.
function smtp_code($reply) {
  $lines = preg_split('/\r?\n/', trim((string) $reply));
  $last = end($lines);
  return (int) substr((string) $last, 0, 3);
}

// Ends the session with a JSON error. The reply text is passed through exactly as the server gave it.
function relay_abort($socket, $status, $payload, $log_ctx, $reply) {
  @fwrite($socket, "QUIT\r\n");
  @fclose($socket);
  relay_log($log_ctx, $reply);
  http_response_code($status);
  echo json_encode($payload);
  exit();
}

// EHLO name: this server's own fully qualified hostname; the old fixed name only
// if the server doesn't have one.
$ehlo_host = gethostname();
if (!$ehlo_host || strpos($ehlo_host, '.') === false) {
  $ehlo_host = 'fundiai.co.za';
}

$greeting = read_smtp($socket);
if (smtp_code($greeting) !== 220) {
  relay_abort($socket, 500, ['error' => 'SMTP server did not accept the connection: ' . trim($greeting)], $log_ctx, $greeting);
}

$ehlo = write_smtp($socket, "EHLO {$ehlo_host}");
if (smtp_code($ehlo) !== 250) {
  relay_abort($socket, 500, ['error' => 'SMTP EHLO failed: ' . trim($ehlo)], $log_ctx, $ehlo);
}

if ($smtp_port !== 465) {
  $tls = write_smtp($socket, "STARTTLS");
  if (smtp_code($tls) === 220) {
    $crypto = stream_socket_enable_crypto($socket, true, STREAM_CRYPTO_METHOD_TLS_CLIENT);
    if ($crypto !== true) {
      relay_abort($socket, 500, ['error' => 'SMTP STARTTLS negotiation failed'], $log_ctx, 'STARTTLS negotiation failed');
    }
    $ehlo = write_smtp($socket, "EHLO {$ehlo_host}");
    if (smtp_code($ehlo) !== 250) {
      relay_abort($socket, 500, ['error' => 'SMTP EHLO after STARTTLS failed: ' . trim($ehlo)], $log_ctx, $ehlo);
    }
  } elseif (stripos($ehlo, 'STARTTLS') !== false) {
    // The server offered STARTTLS but refused it: do not fall back to sending credentials in clear text.
    relay_abort($socket, 500, ['error' => 'SMTP STARTTLS was refused: ' . trim($tls)], $log_ctx, $tls);
  }
}

$auth_start = write_smtp($socket, "AUTH LOGIN");
if (smtp_code($auth_start) !== 334) {
  relay_abort($socket, 500, ['error' => 'SMTP auth not accepted: ' . trim($auth_start)], $log_ctx, $auth_start);
}
$auth_user = write_smtp($socket, base64_encode($smtp_user));
if (smtp_code($auth_user) !== 334) {
  relay_abort($socket, 500, ['error' => 'SMTP auth failed: ' . trim($auth_user)], $log_ctx, $auth_user);
}
$auth = write_smtp($socket, base64_encode($smtp_password));
if (smtp_code($auth) !== 235) {
  relay_abort($socket, 500, ['error' => 'SMTP auth failed: ' . trim($auth)], $log_ctx, $auth);
}

$mail_from = write_smtp($socket, "MAIL FROM:<{$built['from_addr']}>");
if (smtp_code($mail_from) !== 250) {
  relay_abort($socket, 500, ['error' => 'SMTP MAIL FROM rejected: ' . trim($mail_from)], $log_ctx, $mail_from);
}

// Every actual recipient (To, Cc AND Bcc) needs its own RCPT TO. Only 250/251
// counts as accepted; anything else is recorded with the server's exact reply.
$rejected = [];
$accepted = 0;
foreach ($built['invalid'] as $bad) {
  $rejected[] = ['address' => $bad, 'reply' => 'Invalid address (not sent)'];
}
foreach ($built['envelope'] as $addr) {
  $rcpt = write_smtp($socket, "RCPT TO:<{$addr}>");
  $code = smtp_code($rcpt);
  if ($code === 250 || $code === 251) {
    $accepted++;
  } else {
    $rejected[] = ['address' => $addr, 'reply' => trim($rcpt)];
  }
}

if ($accepted === 0) {
  relay_abort($socket, 500, [
    'error' => 'All recipients were rejected by the mail server',
    'rejected' => $rejected,
  ], $log_ctx, 'all recipients rejected: ' . (isset($rejected[0]) ? $rejected[0]['reply'] : ''));
}

$data_reply = write_smtp($socket, "DATA");
if (smtp_code($data_reply) !== 354) {
  relay_abort($socket, 500, ['error' => 'SMTP DATA rejected: ' . trim($data_reply)], $log_ctx, $data_reply);
}

// Write message in chunks to avoid memory issues with large PDFs
$chunk_size = 65536;
$message_length = strlen($raw_message);
$offset = 0;
while ($offset < $message_length) {
  fwrite($socket, substr($raw_message, $offset, $chunk_size));
  $offset += $chunk_size;
}

$send = write_smtp($socket, ".");
write_smtp($socket, "QUIT");
fclose($socket);

relay_log($log_ctx, $send);

if (smtp_code($send) === 250) {
  http_response_code(200);
  echo json_encode([
    'success' => true,
    'message' => 'Email sent successfully',
    'rejected' => $rejected,
  ]);
} else {
  http_response_code(500);
  echo json_encode([
    'error' => 'Send failed: ' . trim($send),
    'send_response' => $send,
    'rejected' => $rejected,
  ]);
}
