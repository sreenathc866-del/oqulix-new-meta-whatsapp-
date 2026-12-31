const axios = require('axios');
const nodemailer = require('nodemailer');
const envManager = require('../config/env-manager');
const { db, onFirebaseReinit } = require('./firebase');

const ALERT_ENV_KEYS = [
  'ALERT_EMAIL',
  'ALERT_WHATSAPP_NUMBER',
  'SALES_ALERT_EMAIL',
  'SALES_ALERT_WHATSAPP_NUMBER',
  'ALERT_SMTP_USER',
  'GMAIL_USER',
  'ALERT_SMTP_PASS',
  'GMAIL_APP_PASSWORD',
  'RESEND_API_KEY',
  'RESEND_FROM',
  'WHATSAPP_ACCESS_TOKEN',
  'WHATSAPP_TOKEN',
  'WHATSAPP_PHONE_NUMBER_ID',
  'WHATSAPP_PHONE_ID',
  'META_GRAPH_API_VERSION',
  'COMPANY_NAME',
  'BASE_URL',
  'RENDER_EXTERNAL_URL'
];

const COOLDOWN_MS = 5 * 60 * 1000; // 5-minute cooldown per unique alert key to prevent spam

const recentAlertTimestamps = new Map();
let isSendingSystemAlert = false;
let isSendingSalesAlert = false;
let firestoreLoaded = false;

function getSystemIdentity() {
  const companyName = (envManager.getEnv('COMPANY_NAME', '') || '').trim();
  const baseUrl = (envManager.getEnv('RENDER_EXTERNAL_URL') || envManager.getEnv('BASE_URL') || '').trim().replace(/\/+$/, '');
  const projectId = (envManager.getEnv('FIREBASE_PROJECT_ID', '') || '').trim();
  const systemName = companyName || projectId || 'WhatsApp CRM';
  const lines = [`System: ${systemName}`];
  if (baseUrl) lines.push(`URL: ${baseUrl}`);
  if (projectId && projectId !== systemName) lines.push(`Firebase: ${projectId}`);
  return {
    systemName,
    baseUrl,
    projectId,
    textBlock: lines.join('\n')
  };
}

function normalizePhone(num) {
  const digits = String(num || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return `91${digits}`;
  return digits;
}

function maskEmail(email) {
  const clean = String(email || '').trim();
  const at = clean.indexOf('@');
  if (at <= 0) return '';
  const user = clean.slice(0, at);
  const domain = clean.slice(at);
  const visible = user.length <= 2 ? user[0] : user.slice(0, 2);
  return `${visible}***${domain}`;
}

function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 4) return '';
  return `${'*'.repeat(Math.max(4, digits.length - 4))}${digits.slice(-4)}`;
}

function buildEnvDefaults() {
  const email = envManager.getEnv('ALERT_EMAIL', '');
  const phone = envManager.getEnv('ALERT_WHATSAPP_NUMBER', '');
  const salesEmail = envManager.getEnv('SALES_ALERT_EMAIL', '');
  const salesPhone = envManager.getEnv('SALES_ALERT_WHATSAPP_NUMBER', '');
  const smtpUser = envManager.getEnv('ALERT_SMTP_USER') || envManager.getEnv('GMAIL_USER') || email;
  const smtpPass = (envManager.getEnv('ALERT_SMTP_PASS') || envManager.getEnv('GMAIL_APP_PASSWORD') || '').replace(/\s+/g, '');
  return {
    email,
    whatsappNumber: normalizePhone(phone),
    salesEmail: String(salesEmail || '').trim(),
    salesWhatsappNumber: normalizePhone(salesPhone),
    smtpUser,
    smtpPass,
    enabled: true,
    salesEnabled: true,
    urgentLeadAlertEnabled: true
  };
}

let cachedConfig = buildEnvDefaults();

function resetAlertConfig() {
  firestoreLoaded = false;
  cachedConfig = buildEnvDefaults();
}

envManager.onEnvChange((event) => {
  if (event.hasAny(ALERT_ENV_KEYS) || event.fileExists === false) {
    resetAlertConfig();
    console.log('[Alerts] Configuration refreshed from updated .env.');
  }
});

onFirebaseReinit(() => {
  resetAlertConfig();
  ensureConfigLoaded().catch(() => {});
});

// Auto-discover business email directly from connected Meta WhatsApp Business Profile when not configured
async function fetchMetaProfileEmailFallback() {
  const token = envManager.getEnv('WHATSAPP_ACCESS_TOKEN') || envManager.getEnv('WHATSAPP_TOKEN');
  const phoneId = envManager.getEnv('WHATSAPP_PHONE_NUMBER_ID') || envManager.getEnv('WHATSAPP_PHONE_ID');
  const graphVersion = envManager.getEnv('META_GRAPH_API_VERSION', 'v20.0');
  if (!token || !phoneId) return '';
  try {
    const res = await axios.get(`https://graph.facebook.com/${graphVersion}/${phoneId}/whatsapp_business_profile`, {
      params: { fields: 'email', access_token: token },
      timeout: 8000
    });
    return (res.data?.data?.[0]?.email || '').trim();
  } catch (e) {
    return '';
  }
}

async function ensureConfigLoaded() {
  if (!firestoreLoaded) {
    try {
      const doc = await db.collection('ai_settings').doc('alerts').get();
      if (doc.exists) {
        const data = doc.data();
        cachedConfig = {
          email: (data.email !== undefined ? String(data.email || '') : cachedConfig.email).trim(),
          whatsappNumber: normalizePhone(data.whatsappNumber !== undefined ? data.whatsappNumber : cachedConfig.whatsappNumber),
          salesEmail: (data.salesEmail !== undefined ? String(data.salesEmail || '') : cachedConfig.salesEmail).trim(),
          salesWhatsappNumber: normalizePhone(data.salesWhatsappNumber !== undefined ? data.salesWhatsappNumber : cachedConfig.salesWhatsappNumber),
          smtpUser: (data.smtpUser || data.email || cachedConfig.smtpUser || '').trim(),
          smtpPass: (data.smtpPass || cachedConfig.smtpPass || '').replace(/\s+/g, ''),
          enabled: data.enabled !== false,
          salesEnabled: data.salesEnabled !== false,
          urgentLeadAlertEnabled: data.urgentLeadAlertEnabled !== false
        };
        firestoreLoaded = true;
        console.log(`[Alerts] Loaded alert config from Firestore -> Dev Email: ${cachedConfig.email || '(auto)'}, Dev WA: ${cachedConfig.whatsappNumber || '(not set)'} | Sales Email: ${cachedConfig.salesEmail || '(not set)'}, Sales WA: ${cachedConfig.salesWhatsappNumber || '(not set)'}`);
      } else {
        firestoreLoaded = true;
      }
    } catch (err) {
      console.warn('[Alerts] Firestore config load skipped:', err.message);
    }
  }

  // Zero-code fallback: if no email set in Settings or .env, auto-read Business Email from Meta Cloud API
  if (!cachedConfig.email) {
    const metaEmail = await fetchMetaProfileEmailFallback();
    if (metaEmail) {
      cachedConfig.email = metaEmail;
      if (!cachedConfig.smtpUser) cachedConfig.smtpUser = metaEmail;
      console.log(`[Alerts] Auto-discovered Business Email from Meta Cloud API: ${metaEmail}`);
    }
  }
  return cachedConfig;
}

// Kick off background load on startup
ensureConfigLoaded().catch(() => {});

function getAlertConfigSafe() {
  envManager.syncEnvIfChanged();
  return {
    email: cachedConfig.email,
    whatsappNumber: cachedConfig.whatsappNumber,
    salesEmail: cachedConfig.salesEmail,
    salesWhatsappNumber: cachedConfig.salesWhatsappNumber,
    smtpUser: cachedConfig.smtpUser,
    hasSmtpPass: Boolean(cachedConfig.smtpPass || envManager.getEnv('RESEND_API_KEY')),
    enabled: cachedConfig.enabled,
    salesEnabled: cachedConfig.salesEnabled,
    urgentLeadAlertEnabled: cachedConfig.urgentLeadAlertEnabled,
    maskedEmail: maskEmail(cachedConfig.email),
    maskedPhone: maskPhone(cachedConfig.whatsappNumber),
    maskedSalesEmail: maskEmail(cachedConfig.salesEmail),
    maskedSalesPhone: maskPhone(cachedConfig.salesWhatsappNumber)
  };
}

async function getAlertConfigSafeAsync() {
  await ensureConfigLoaded();
  return getAlertConfigSafe();
}

async function saveAlertConfig({
  email,
  whatsappNumber,
  salesEmail,
  salesWhatsappNumber,
  smtpUser,
  smtpPass,
  enabled,
  salesEnabled,
  urgentLeadAlertEnabled
}) {
  await ensureConfigLoaded();
  const nextEmail = email !== undefined ? String(email).trim() : cachedConfig.email;
  const nextPhone = whatsappNumber !== undefined ? normalizePhone(whatsappNumber) : cachedConfig.whatsappNumber;
  const nextSalesEmail = salesEmail !== undefined ? String(salesEmail).trim() : cachedConfig.salesEmail;
  const nextSalesPhone = salesWhatsappNumber !== undefined ? normalizePhone(salesWhatsappNumber) : cachedConfig.salesWhatsappNumber;
  const nextSmtpUser = (smtpUser !== undefined && String(smtpUser).trim() !== '')
    ? String(smtpUser).trim()
    : (nextEmail || cachedConfig.smtpUser);
  const nextSmtpPass = (smtpPass && String(smtpPass).trim() !== '')
    ? String(smtpPass).replace(/\s+/g, '')
    : cachedConfig.smtpPass;

  const updated = {
    email: nextEmail,
    whatsappNumber: nextPhone,
    salesEmail: nextSalesEmail,
    salesWhatsappNumber: nextSalesPhone,
    smtpUser: nextSmtpUser,
    smtpPass: nextSmtpPass,
    enabled: enabled !== undefined ? Boolean(enabled) : cachedConfig.enabled,
    salesEnabled: salesEnabled !== undefined ? Boolean(salesEnabled) : cachedConfig.salesEnabled,
    urgentLeadAlertEnabled: urgentLeadAlertEnabled !== undefined ? Boolean(urgentLeadAlertEnabled) : cachedConfig.urgentLeadAlertEnabled,
    updatedAt: new Date().toISOString()
  };

  cachedConfig = {
    email: updated.email,
    whatsappNumber: updated.whatsappNumber,
    salesEmail: updated.salesEmail,
    salesWhatsappNumber: updated.salesWhatsappNumber,
    smtpUser: updated.smtpUser,
    smtpPass: updated.smtpPass,
    enabled: updated.enabled,
    salesEnabled: updated.salesEnabled,
    urgentLeadAlertEnabled: updated.urgentLeadAlertEnabled
  };
  firestoreLoaded = true;

  await db.collection('ai_settings').doc('alerts').set(updated, { merge: true });
  return getAlertConfigSafe();
}

async function getRecentAlerts(limit = 20) {
  try {
    const snap = await db.collection('system_alerts').orderBy('timestamp', 'desc').limit(limit).get();
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch (err) {
    try {
      const snap = await db.collection('system_alerts').limit(limit).get();
      return snap.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));
    } catch (e2) {
      return [];
    }
  }
}

async function deliverEmail({ to, subject, text, html, emptyReason, fromName }) {
  if (!to) {
    return {
      sent: false,
      reason: emptyReason || 'No alert/recovery email configured (set in Settings -> Alerts)'
    };
  }

  // Option A: Resend API if RESEND_API_KEY is set
  const resendApiKey = envManager.getEnv('RESEND_API_KEY');
  if (resendApiKey) {
    try {
      await axios.post(
        'https://api.resend.com/emails',
        {
          from: envManager.getEnv('RESEND_FROM', `${fromName || 'CRM Alerts'} <onboarding@resend.dev>`),
          to: [to],
          subject,
          html
        },
        {
          headers: {
            Authorization: `Bearer ${resendApiKey}`,
            'Content-Type': 'application/json'
          },
          timeout: 10000
        }
      );
      return { sent: true, via: 'Resend API' };
    } catch (err) {
      console.error('[Alerts] Resend email error:', err.response?.data || err.message);
    }
  }

  // Option B: Gmail SMTP via Nodemailer
  const smtpUser = cachedConfig.smtpUser || envManager.getEnv('GMAIL_USER') || cachedConfig.email || to;
  const smtpPass = cachedConfig.smtpPass;

  if (!smtpPass) {
    return {
      sent: false,
      reason: 'Gmail App Password not configured yet (add it in Settings -> Alerts or set GMAIL_APP_PASSWORD in .env/Render)'
    };
  }

  try {
    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: smtpUser,
        pass: smtpPass
      }
    });

    await transporter.sendMail({
      from: `"${fromName || 'CRM System Alerts'}" <${smtpUser}>`,
      to,
      subject,
      text,
      html
    });

    return { sent: true, via: 'Gmail SMTP' };
  } catch (err) {
    console.error('[Alerts] Gmail SMTP error:', err.message);
    return { sent: false, reason: err.message };
  }
}

async function deliverWhatsAppText(targetPhone, bodyText, { emptyReason } = {}) {
  const WHATSAPP_TOKEN = envManager.getEnv('WHATSAPP_ACCESS_TOKEN') || envManager.getEnv('WHATSAPP_TOKEN');
  const WHATSAPP_PHONE_ID = envManager.getEnv('WHATSAPP_PHONE_NUMBER_ID') || envManager.getEnv('WHATSAPP_PHONE_ID');
  const graphVersion = envManager.getEnv('META_GRAPH_API_VERSION', 'v20.0');
  const cleanPhone = normalizePhone(targetPhone);

  if (!cleanPhone) {
    return {
      sent: false,
      reason: emptyReason || 'No WhatsApp alert number configured in Settings -> Alerts'
    };
  }
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_ID) {
    return { sent: false, reason: 'WhatsApp API credentials missing in .env' };
  }

  try {
    const res = await axios.post(
      `https://graph.facebook.com/${graphVersion}/${WHATSAPP_PHONE_ID}/messages`,
      {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: cleanPhone,
        type: 'text',
        text: { body: bodyText }
      },
      {
        headers: {
          Authorization: `Bearer ${WHATSAPP_TOKEN}`,
          'Content-Type': 'application/json'
        },
        timeout: 10000
      }
    );
    return { sent: true, messageId: res.data?.messages?.[0]?.id || null };
  } catch (err) {
    const apiErr = err.response?.data?.error;
    const reason = apiErr ? `${apiErr.message} (code ${apiErr.code})` : err.message;
    console.error('[Alerts] WhatsApp send error:', reason);
    return { sent: false, reason };
  }
}

function buildSalesNotificationEmailHtml({ subType, title, message, details, timestampStr, systemName }) {
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const badgeText = subType === 'LEAD' ? 'IMMEDIATE CONTACT' : (subType === 'PAYMENT' ? 'PAYMENT UPDATE' : 'SALES NOTIFICATION');
  const headerSub = systemName ? `${systemName} • Client Sales & Lead Notifications` : 'Client Sales & Payment Notifications';
  return `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #a7f3d0; border-radius: 10px; overflow: hidden;">
      <div style="background: #059669; color: #ffffff; padding: 16px 20px;">
        <h2 style="margin: 0; font-size: 18px;">${esc(title)}</h2>
        <div style="font-size: 13px; opacity: 0.92; margin-top: 4px;">${esc(headerSub)}</div>
      </div>
      <div style="padding: 20px; background: #ffffff; color: #111827;">
        <p style="margin: 0 0 12px 0; font-size: 13px;">
          <span style="background: #d1fae5; color: #065f46; padding: 3px 10px; border-radius: 999px; font-weight: 700; letter-spacing: 0.02em;">${esc(badgeText)}</span>
          <span style="color: #6b7280; margin-left: 8px;">${esc(timestampStr)}</span>
        </p>
        <div style="background: #ecfdf5; border-left: 4px solid #10b981; padding: 12px 14px; border-radius: 6px; font-size: 14px; color: #065f46; white-space: pre-wrap;">${esc(message)}</div>
        ${details ? `<div style="margin-top: 14px; background: #f8fafc; border: 1px solid #e2e8f0; padding: 12px 14px; border-radius: 6px; font-size: 13px; line-height: 1.55; color: #1f2937; white-space: pre-wrap;">${esc(details)}</div>` : ''}
      </div>
      <div style="background: #f9fafb; padding: 12px 20px; font-size: 12px; color: #6b7280; border-top: 1px solid #e5e7eb;">
        Sent automatically by ${esc(systemName || 'your WhatsApp CRM')} Sales Alert Center.
      </div>
    </div>
  `;
}

function buildAlertEmailHtml({ category, title, message, details, timestampStr, identity }) {
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const sysText = identity?.textBlock || '';
  return `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #fecaca; border-radius: 10px; overflow: hidden;">
      <div style="background: #dc2626; color: #ffffff; padding: 16px 20px;">
        <h2 style="margin: 0; font-size: 18px;">🚨 VERY IMPORTANT SYSTEM ALERT</h2>
        <div style="font-size: 13px; opacity: 0.9; margin-top: 4px;">${esc(identity?.systemName || 'WhatsApp Automation & CRM')} • System Monitor</div>
      </div>
      <div style="padding: 20px; background: #ffffff; color: #111827;">
        <p style="margin: 0 0 12px 0; font-size: 14px;"><strong>Category:</strong> <span style="background: #fee2e2; color: #b91c1c; padding: 2px 8px; border-radius: 999px; font-weight: 700;">${esc(category)}</span></p>
        <p style="margin: 0 0 12px 0; font-size: 15px;"><strong>Issue:</strong> ${esc(title)}</p>
        <p style="margin: 0 0 12px 0; font-size: 13px; color: #6b7280;"><strong>Time (IST):</strong> ${esc(timestampStr)}</p>
        ${sysText ? `<div style="margin-bottom: 12px; background: #f8fafc; border: 1px solid #e2e8f0; padding: 8px 12px; border-radius: 6px; font-size: 12px; color: #475569; white-space: pre-wrap;">${esc(sysText)}</div>` : ''}
        <div style="background: #fef2f2; border-left: 4px solid #ef4444; padding: 12px 14px; border-radius: 6px; font-size: 13.5px; color: #991b1b; white-space: pre-wrap;">${esc(message)}</div>
        ${details ? `<div style="margin-top: 14px; background: #f8fafc; border: 1px solid #e2e8f0; padding: 12px; border-radius: 6px; font-family: monospace; font-size: 12px; color: #334155; white-space: pre-wrap;">${esc(details)}</div>` : ''}
      </div>
      <div style="background: #f9fafb; padding: 12px 20px; font-size: 12px; color: #6b7280; border-top: 1px solid #e5e7eb;">
        Sent automatically by your WhatsApp CRM Health &amp; Error Monitor.
      </div>
    </div>
  `;
}

/**
 * Send a notification routed strictly either to Client Sales contacts (category === 'SALES')
 * or Developer/Admin contacts (SERVER / AI / META / TEST). Never falls back across channels.
 */
async function sendSystemAlert({
  category = 'SERVER',
  subType = '',
  title = 'System Error',
  message = 'Unknown error',
  details = '',
  force = false,
  dedupeKeyOverride = ''
}) {
  await ensureConfigLoaded();

  const upperCat = String(category || 'SERVER').toUpperCase();
  const cleanSubType = String(subType || '').toUpperCase();
  const isSalesAlert = upperCat === 'SALES';

  if (!force) {
    if (isSalesAlert) {
      if (cleanSubType === 'LEAD' && !cachedConfig.urgentLeadAlertEnabled) {
        return { skipped: true, routedTo: 'sales', reason: 'Immediate contact lead alerts disabled' };
      }
      if (cleanSubType !== 'LEAD' && !cachedConfig.salesEnabled) {
        return { skipped: true, routedTo: 'sales', reason: 'Client sales/payment alerts disabled' };
      }
    } else if (!cachedConfig.enabled) {
      return { skipped: true, routedTo: 'system', reason: 'Developer system error alerts disabled' };
    }
  }

  if (isSalesAlert) {
    if (isSendingSalesAlert && !force) {
      return { skipped: true, routedTo: 'sales', reason: 'Sales alert already in progress' };
    }
  } else if (isSendingSystemAlert && !force) {
    return { skipped: true, routedTo: 'system', reason: 'System alert already in progress' };
  }

  const dedupeKey = dedupeKeyOverride ? String(dedupeKeyOverride) : `${upperCat}:${title}`;
  const lastSent = recentAlertTimestamps.get(dedupeKey) || 0;
  if (!force && Date.now() - lastSent < COOLDOWN_MS) {
    return { skipped: true, routedTo: isSalesAlert ? 'sales' : 'system', reason: 'Cooldown active (already alerted within 5 mins)' };
  }

  recentAlertTimestamps.set(dedupeKey, Date.now());
  if (isSalesAlert) isSendingSalesAlert = true;
  else isSendingSystemAlert = true;

  const identity = getSystemIdentity();
  const timestampIso = new Date().toISOString();
  const timestampStr = new Date().toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'medium'
  });

  // Strict channel separation — never fall back between Client Sales and Developer Admin contacts
  const targetEmail = isSalesAlert ? cachedConfig.salesEmail : cachedConfig.email;
  const targetWhatsapp = isSalesAlert ? cachedConfig.salesWhatsappNumber : cachedConfig.whatsappNumber;

  let emailPayload;
  let waBody;
  let emptyEmailReason;
  let emptyWaReason;

  if (isSalesAlert) {
    emptyEmailReason = 'No client/sales alert email configured (set in Settings -> Alerts)';
    emptyWaReason = 'No client/sales WhatsApp number configured (set in Settings -> Alerts)';
    const subjIcon = cleanSubType === 'LEAD' ? '📞' : '💰';
    emailPayload = {
      to: targetEmail,
      subject: `${subjIcon} [${identity.systemName}] ${title}`,
      text: `${title}\n${identity.systemName} • ${timestampStr}\n\n${message}${details ? `\n\n${details}` : ''}`,
      html: buildSalesNotificationEmailHtml({
        subType: cleanSubType,
        title,
        message,
        details,
        timestampStr,
        systemName: identity.systemName
      }),
      emptyReason: emptyEmailReason,
      fromName: `${identity.systemName} Sales Alerts`
    };
    waBody =
      `*${title}*\n` +
      `_${identity.systemName} • ${timestampStr}_\n\n` +
      `${String(message || '').slice(0, 600)}` +
      (details ? `\n\n${String(details).slice(0, 600)}` : '');
  } else {
    emptyEmailReason = 'No developer/admin alert email configured (set in Settings -> Alerts)';
    emptyWaReason = 'No developer/admin WhatsApp number configured (set in Settings -> Alerts)';
    emailPayload = {
      to: targetEmail,
      subject: `🚨 [URGENT ALERT] [${identity.systemName}] ${upperCat}: ${title}`,
      text: `VERY IMPORTANT SYSTEM ALERT\n\n${identity.textBlock}\nCategory: ${upperCat}\nIssue: ${title}\nTime: ${timestampStr}\nError: ${message}\n${details ? `\nDetails:\n${details}` : ''}`,
      html: buildAlertEmailHtml({
        category: upperCat,
        title,
        message,
        details,
        timestampStr,
        identity
      }),
      emptyReason: emptyEmailReason,
      fromName: `${identity.systemName} System Monitor`
    };
    waBody =
      `🚨 VERY IMPORTANT SYSTEM ALERT 🚨\n\n` +
      `${identity.textBlock}\n` +
      `Type: ${upperCat}\n` +
      `Issue: ${title}\n` +
      `Error: ${String(message || '').slice(0, 400)}\n` +
      `Time: ${timestampStr}\n\n` +
      `Please check your Server / Meta / AI dashboard immediately.`;
  }

  try {
    const [emailResult, whatsappResult] = await Promise.all([
      deliverEmail(emailPayload),
      deliverWhatsAppText(targetWhatsapp, waBody, { emptyReason: emptyWaReason })
    ]);

    const emailStatus = emailResult.sent
      ? `Sent (${emailResult.via})`
      : `Not sent: ${emailResult.reason}`;
    const whatsappStatus = whatsappResult.sent
      ? 'Sent'
      : `Not sent: ${whatsappResult.reason}`;

    if (!emailResult.sent && !targetEmail) {
      console.log(`[Alerts] (${isSalesAlert ? 'SALES' : upperCat}) Email skipped: ${emailResult.reason}`);
    }
    if (!whatsappResult.sent && !targetWhatsapp) {
      console.log(`[Alerts] (${isSalesAlert ? 'SALES' : upperCat}) WhatsApp skipped: ${whatsappResult.reason}`);
    }

    db.collection('system_alerts').add({
      category: upperCat,
      subType: cleanSubType || null,
      routedTo: isSalesAlert ? 'sales' : 'system',
      systemName: identity.systemName,
      title,
      message: String(message || '').slice(0, 1000),
      details: String(details || '').slice(0, 1500),
      emailTo: targetEmail || '',
      whatsappTo: targetWhatsapp || '',
      emailStatus,
      whatsappStatus,
      timestamp: timestampIso
    }).catch(() => {});

    return {
      success: true,
      routedTo: isSalesAlert ? 'sales' : 'system',
      email: emailResult,
      whatsapp: whatsappResult
    };
  } finally {
    if (isSalesAlert) isSendingSalesAlert = false;
    else isSendingSystemAlert = false;
  }
}

/**
 * Send a 6-digit Forgot-PIN Reset OTP to the active client's Email and WhatsApp.
 */
async function sendPinResetOtp(otpCode) {
  await ensureConfigLoaded();

  const timestampStr = new Date().toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'short'
  });

  const emailHtml = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; max-width: 520px; margin: 0 auto; border: 1px solid #d1fae5; border-radius: 12px; overflow: hidden;">
      <div style="background: #00a884; color: #ffffff; padding: 18px 20px;">
        <h2 style="margin: 0; font-size: 18px;">🔐 Admin PIN Reset OTP</h2>
        <div style="font-size: 13px; opacity: 0.92; margin-top: 4px;">WhatsApp CRM Security Verification</div>
      </div>
      <div style="padding: 24px 20px; background: #ffffff; color: #111827; text-align: center;">
        <p style="margin: 0 0 14px 0; font-size: 14px; color: #374151;">Use this one-time verification code to reset your 6-digit dashboard passcode:</p>
        <div style="display: inline-block; font-size: 32px; font-weight: 800; letter-spacing: 8px; padding: 14px 26px; border-radius: 10px; background: #f0fdf4; border: 2px dashed #00a884; color: #065f46; margin: 6px 0 16px 0;">${otpCode}</div>
        <p style="margin: 0; font-size: 12.5px; color: #6b7280;">Valid for <strong>10 minutes</strong> (${timestampStr}). If you did not request a PIN reset, you can safely ignore this message.</p>
      </div>
    </div>
  `;

  const waBody =
    `🔐 *Admin PIN Reset OTP*\n\n` +
    `Your 6-digit verification code is: *${otpCode}*\n\n` +
    `Valid for 10 minutes. Do not share this code with anyone.`;

  const [emailResult, whatsappResult] = await Promise.all([
    deliverEmail({
      to: cachedConfig.email,
      subject: `🔐 Your Admin PIN Reset OTP: ${otpCode}`,
      text: `Your 6-digit Admin PIN Reset OTP is: ${otpCode}\nValid for 10 minutes.`,
      html: emailHtml
    }),
    deliverWhatsAppText(cachedConfig.whatsappNumber, waBody)
  ]);

  return {
    sent: Boolean(emailResult.sent || whatsappResult.sent),
    email: emailResult,
    whatsapp: whatsappResult,
    maskedEmail: maskEmail(cachedConfig.email),
    maskedPhone: maskPhone(cachedConfig.whatsappNumber)
  };
}

module.exports = {
  sendSystemAlert,
  sendPinResetOtp,
  deliverWhatsAppText,
  getAlertConfigSafe,
  getAlertConfigSafeAsync,
  saveAlertConfig,
  getRecentAlerts,
  normalizePhone,
  maskEmail,
  maskPhone
};
