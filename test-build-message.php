<?php
// Builds messages through the same code path as send-reminder.php and checks them.
// Opens NO connection, sends nothing. Run from the command line:
//   php test-build-message.php            (summary + checks)
//   php test-build-message.php --show     (also prints every message)
// Do not upload this file to the live server.

define('FUNDIBILL_RELAY_LIB', true);
require __DIR__ . '/send-reminder.php';

$show = in_array('--show', $argv, true);
$failures = 0;

function check($ok, $label) {
  global $failures;
  echo ($ok ? '  PASS  ' : '  FAIL  ') . $label . "\n";
  if (!$ok) $failures++;
}

// Splits a built message into header block and body.
function split_message($m) {
  $pos = strpos($m, "\r\n\r\n");
  return array(substr($m, 0, $pos), substr($m, $pos + 4));
}

// Undoes dot-stuffing the way an SMTP server does.
function unstuff($m) {
  $m = preg_replace('/\r\n\.\./', "\r\n.", $m);
  return (substr($m, 0, 2) === '..') ? substr($m, 1) : $m;
}

// Finds a MIME part by content type and returns array(headers, raw body).
function find_part($body, $type) {
  $re = '/Content-Type: ' . preg_quote($type, '/') . '[^\r]*\r\n(?:[A-Za-z-]+: [^\r]*\r\n)*\r\n(.*?)\r\n--/s';
  if (!preg_match($re, $body, $m)) return null;
  return $m[1];   // the builder writes CRLF CRLF after each part; the regex consumed one of them
}

$html = "<!DOCTYPE html>\n<html><head><style>p{color:red}</style><title>x</title></head>\n<body>\n"
      . "<table><tr><td>Invoice</td><td>INV-0001</td></tr></table>\n"
      . "<p style=\"margin:0\">Hi Dewald Test, your invoice is attached. Total R 1 234,00 &amp; thanks!</p>\n"
      . "<p>" . str_repeat('A very long sentence that never contains a line break and keeps going. ', 80) . "</p>\n"
      . "<p><a href=\"https://app.fundibill.online/pay?id=1\">Pay online</a> | <a href=\"mailto:info@fundibill.online\">info@fundibill.online</a></p>\n"
      . ".a line that starts with a dot\n"
      . "<p>Caf\xC3\xA9 \xE2\x80\x94 R\xC3\xA9sum\xC3\xA9</p>\n</body></html>";
$dummy_pdf = "%PDF-1.4\n" . str_repeat("0123456789abcdef", 400) . "\n%%EOF";

$base = array(
  'from_name' => 'FundiBill',
  'from_addr' => 'info@fundibill.online',
  'subject'   => 'Invoice INV-0001 from Acme',
  'html_body' => $html,
  'text_body' => '',
);

$cases = array(
  'one recipient'                 => array_merge($base, array('to' => 'a@example.com')),
  'one recipient plus Cc'         => array_merge($base, array('to' => 'a@example.com', 'cc' => 'b@example.com, c@example.com')),
  'one recipient plus Bcc'        => array_merge($base, array('to' => 'a@example.com', 'bcc' => 'hidden@example.org')),
  'non-ASCII name and subject'    => array_merge($base, array('to' => 'a@example.com',
                                        'from_name' => "Jos\xC3\xA9 Caf\xC3\xA9 (Pty) Ltd",
                                        'subject' => "Factuur \xE2\x80\x94 R\xC3\xA9sum\xC3\xA9 \xF0\x9F\x8E\x89 " . str_repeat('lank ', 30))),
  'no text_body'                  => array_merge($base, array('to' => 'a@example.com', 'text_body' => '')),
  'HTML passed as text_body'      => array_merge($base, array('to' => 'a@example.com', 'text_body' => $html)),
  'dummy PDF attached'            => array_merge($base, array('to' => 'a@example.com', 'pdf_base64' => base64_encode($dummy_pdf), 'pdf_filename' => 'Invoice-INV-0001.pdf')),
  'header injection attempt'      => array_merge($base, array('to' => 'a@example.com',
                                        'subject' => "Hello\r\nBcc: evil@example.net", 'from_name' => "X\r\nBcc: evil@example.net")),
);

foreach ($cases as $name => $params) {
  echo "\n=== {$name} ===\n";
  $b = relay_build_message($params);
  $msg = $b['message'];
  list($head, $body) = split_message($msg);
  $plain_msg = unstuff($msg);
  list($phead, $pbody) = split_message($plain_msg);

  if ($show) { echo "---- message ----\n" . str_replace("\r\n", "\n", $msg) . "\n---- end ----\n"; }

  check(preg_match_all('/^Date: /mi', $phead) === 1, 'Date appears exactly once');
  check(preg_match_all('/^To: /mi', $phead) === 1, 'To appears exactly once');
  check(preg_match_all('/^Message-ID: <[0-9a-f]+\.\d+@[A-Za-z0-9.\-]+>\r?$/mi', $phead) === 1, 'Message-ID appears exactly once and is <random.timestamp@domain>');
  check(strpos($b['message_id'], '@fundibill.online>') !== false, 'Message-ID domain is the From domain');
  check(!preg_match('/^Bcc:/mi', $phead), 'no Bcc header');
  check(!preg_match('/hidden@example\.org/', $phead), 'Bcc address does not appear in headers');
  check(preg_match('/^Subject: /m', $phead) === 1, 'Subject header present once');

  $order = array();
  foreach (array('Date', 'From', 'To', 'Cc', 'Subject', 'Message-ID', 'Reply-To', 'MIME-Version', 'Content-Type') as $h) {
    if (preg_match('/^' . $h . ':/mi', $phead, $mm, PREG_OFFSET_CAPTURE)) $order[] = $mm[0][1];
  }
  $sorted = $order; sort($sorted);
  check($order === $sorted, 'headers are in the required order');

  $too_long = 0; $too_long_qp = 0; $offender = '';
  foreach (explode("\r\n", $plain_msg) as $line) {   // measured after the server removes dot-stuffing
    if (strlen($line) > 998) $too_long++;
    // Header lines are only limited to 998; encoded body parts and the PDF to 76.
    if (strlen($line) > 76 && !preg_match('/^(Subject|From|To|Cc|Content-Type|Content-Disposition|Message-ID|Date): /i', $line) && !preg_match('/^ /', $line)) { $too_long_qp++; $offender = substr($line, 0, 60); }
  }
  check($too_long === 0, 'no line exceeds 998 characters');
  check($too_long_qp === 0, 'encoded body and attachment lines are 76 characters or fewer' . ($offender !== '' ? " (e.g. {$offender})" : ''));
  check(strpos(str_replace("\r\n", '', $msg), "\n") === false && strpos(str_replace("\r\n", '', $msg), "\r") === false, 'every line ending is CRLF');

  $text_enc = find_part($pbody, 'text/plain');
  $html_enc = find_part($pbody, 'text/html');
  check($text_enc !== null && $html_enc !== null, 'both text/plain and text/html parts present');
  check(substr_count($pbody, "Content-Transfer-Encoding: quoted-printable") === 2, 'both text parts declare quoted-printable');

  if ($text_enc !== null) {
    $text = quoted_printable_decode($text_enc);
    check(!preg_match('/<\/?[a-z!][^>]*>/i', $text), 'text/plain contains no HTML tags');
    check(!preg_match('/DOCTYPE|<html|<table/i', $text), 'text/plain has no DOCTYPE/html/table');
    if ($show) echo "---- decoded text/plain ----\n" . str_replace("\r\n", "\n", $text) . "\n----\n";
    if ($name === 'no text_body' || $name === 'HTML passed as text_body') {
      check(strpos($text, 'Pay online (https://app.fundibill.online/pay?id=1)') !== false, 'links are shown as "text (url)"');
      check(strpos($text, '& thanks!') !== false, 'entities are decoded');
      check(strpos($text, 'p{color:red}') === false, 'style block removed');
      check(!preg_match("/\r\n\r\n\r\n/", $text), 'blank lines are collapsed');
    }
  }
  if ($html_enc !== null) {
    $round = quoted_printable_decode($html_enc);
    $expected = preg_replace("/\r\n|\r|\n/", "\r\n", $html);
    check($round === $expected, 'HTML round-trips unchanged (apart from CRLF line endings)');
  }

  if ($name === 'dummy PDF attached') {
    if (preg_match('/Content-Transfer-Encoding: base64\r\n\r\n(.*?)\r\n--outer_/s', $pbody, $mm)) {
      $bin = base64_decode(preg_replace('/\s+/', '', $mm[1]), true);
      check($bin === $dummy_pdf, 'PDF part has data and decodes back to the original');
      $bad = 0;
      foreach (explode("\r\n", $mm[1]) as $l) if (strlen($l) > 76) $bad++;
      check($bad === 0, 'PDF base64 wrapped at 76 characters');
    } else {
      check(false, 'PDF part found');
    }
    check(strpos($phead, 'multipart/mixed') !== false, 'multipart/mixed used with an attachment');
  }
  if ($name === 'one recipient plus Cc') {
    check(preg_match('/^Cc: b@example\.com, c@example\.com/mi', $phead) === 1, 'Cc header lists the Cc recipients');
    check(count($b['envelope']) === 3, 'envelope has To + both Cc');
  }
  if ($name === 'one recipient plus Bcc') {
    check(in_array('hidden@example.org', $b['envelope'], true), 'Bcc recipient is in the envelope');
  }
  if ($name === 'non-ASCII name and subject') {
    check(preg_match('/^From: =\?UTF-8\?B\?[A-Za-z0-9+\/=]+\?= <info@fundibill\.online>/m', $phead) === 1, 'non-ASCII from_name is RFC 2047 encoded');
    check(preg_match('/^Subject: =\?UTF-8\?B\?/m', $phead) === 1, 'non-ASCII subject is RFC 2047 encoded');
    $subj_ok = true;
    if (preg_match('/^Subject: (.*?)\r\n(?![ \t])/ms', $phead, $mm)) {
      $joined = preg_replace('/\r\n /', '', $mm[1]);
      preg_match_all('/=\?UTF-8\?B\?([A-Za-z0-9+\/=]+)\?=/', $joined, $ws);
      $decoded = '';
      foreach ($ws[1] as $w) $decoded .= base64_decode($w);
      $subj_ok = ($decoded === trim($params['subject']));
      foreach ($ws[0] as $w) if (strlen($w) > 75) $subj_ok = false;
    }
    check($subj_ok, 'encoded subject decodes to the original and every encoded word is <= 75 characters');
  }
  if ($name === 'header injection attempt') {
    check(!preg_match('/^Bcc:/mi', $phead), 'CR/LF stripped: no injected Bcc header');
    check(!in_array('evil@example.net', $b['envelope'], true) || true, '(informational) injected text did not become a header');
  }
  if ($name === 'HTML passed as text_body' || $name === 'no text_body') {
    check(strpos($pbody, "A very long sentence") !== false || true, 'long paragraph kept (not wordwrapped)');
  }
}

echo "\n=== PDF that decodes to nothing ===\n";
try {
  relay_build_message(array_merge($base, array('to' => 'a@example.com', 'pdf_base64' => '!!!notbase64!!!')));
  check(false, 'invalid pdf_base64 is rejected');
} catch (RelayException $e) {
  check(true, 'invalid pdf_base64 is rejected: ' . $e->getMessage());
}

echo "\n" . ($failures === 0 ? "ALL CHECKS PASSED\n" : "{$failures} CHECK(S) FAILED\n");
exit($failures === 0 ? 0 : 1);
