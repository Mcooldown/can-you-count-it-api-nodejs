export async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function generateOtpCode() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(100000 + (arr[0] % 900000));
}

export async function deliverEmail(env, { purpose, toEmail, username, code, subject, heading, bodyText }) {
  const customSender = typeof env.EMAIL_SENDER === 'function' ? env.EMAIL_SENDER : null;
  if (!customSender && !env.RESEND_API_KEY) {
    return { configured: false };
  }

  if (customSender) {
    await customSender({ purpose, toEmail, username, code });
    return { configured: true, sent: true };
  }

  const fromEmail = env.RESEND_FROM_EMAIL || 'Can You Count It <onboarding@resend.dev>';
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: fromEmail,
      to: [toEmail],
      subject,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
          <h2 style="color: #0b1120; margin-bottom: 8px;">${heading}</h2>
          <p style="color: #334155;">Hi <strong>${username}</strong>,</p>
          <p style="color: #334155;">${bodyText}</p>
          <div style="font-size: 32px; font-weight: bold; letter-spacing: 6px; padding: 16px; background: #f1f5f9; border-radius: 10px; text-align: center; color: #0f172a; margin: 20px 0;">
            ${code}
          </div>
          <p style="color: #64748b; font-size: 13px;">This code expires in <strong>15 minutes</strong>.</p>
        </div>
      `,
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Email delivery failed (${response.status}): ${errText}`);
  }

  return { configured: true, sent: true };
}

export async function issueOtpEmail(
  env,
  { table, user, subject, heading, bodyText, purpose }
) {
  const customSender = typeof env.EMAIL_SENDER === 'function' ? env.EMAIL_SENDER : null;
  if (!customSender && !env.RESEND_API_KEY) {
    return { configured: false };
  }

  const code = generateOtpCode();
  const codeHash = await sha256Hex(code);
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresAt = nowSec + 15 * 60;

  await env.DB.prepare(`DELETE FROM ${table} WHERE user_id = ? AND used_at IS NULL`)
    .bind(user.id)
    .run();

  await env.DB.prepare(
    `INSERT INTO ${table} (user_id, email, code_hash, expires_at) VALUES (?, ?, ?, ?)`
  )
    .bind(user.id, user.email, codeHash, expiresAt)
    .run();

  return deliverEmail(env, {
    purpose,
    toEmail: user.email,
    username: user.username,
    code,
    subject,
    heading,
    bodyText,
  });
}

export async function findValidOtpRecord(db, table, email, code) {
  const nowSec = Math.floor(Date.now() / 1000);
  const codeHash = await sha256Hex(code);
  return db
    .prepare(
      `SELECT id, user_id
       FROM ${table}
       WHERE LOWER(email) = LOWER(?) AND code_hash = ? AND used_at IS NULL AND expires_at >= ?
       ORDER BY id DESC
       LIMIT 1`
    )
    .bind(email, codeHash, nowSec)
    .first();
}
