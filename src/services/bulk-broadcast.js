const axios = require('axios');
const crypto = require('crypto');
const FormData = require('form-data');
const envManager = require('../config/env-manager');
const { db } = require('./firebase');
const { getWhatsAppConfig } = require('./whatsapp-handler');
const { sendSystemAlert, deliverWhatsAppText } = require('./alert-notifier');
const { getGeminiClient, getGeminiModel, isGeminiConfigured } = require('../ai/gemini-client');

const DEFAULT_BULK_ALERT_PHONE = '919497694866';
const DEFAULT_CONCURRENCY = 5;
const DEFAULT_BATCH_DELAY_MS = 150;
const META_REQUEST_TIMEOUT_MS = 15000;
const MAX_RETRIES_PER_NUMBER = 2;
const MAX_JOBS_RETAINED = 30;

// In-memory store for active & recent background broadcast jobs
const broadcastJobs = new Map();

// Known international calling codes (longest prefixes checked first)
const KNOWN_COUNTRY_CODES = [
  '971', '974', '966', '968', '965', '973', '977', '975', '880', '94',
  '91', '92', '44', '61', '64', '65', '60', '49', '33', '39', '34',
  '31', '41', '46', '47', '45', '81', '82', '86', '62', '63', '66',
  '84', '27', '20', '234', '254', '1'
];

// Meta Graph API error codes that warrant automatic retry with backoff
const RETRYABLE_META_CODES = new Set([4, 17, 32, 613, 80007, 130429, 131016, 131056]);

// Meta Graph API error codes indicating a system/account/billing/token outage
const ACCOUNT_CRITICAL_META_CODES = new Set([190, 368, 131031, 131042, 131048, 133010, 135000]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getBulkProblemAlertPhone() {
  const configured = envManager.getEnv('BULK_ALERT_WHATSAPP_NUMBER', '').replace(/\D/g, '');
  if (configured) {
    return configured.length === 10 ? `91${configured}` : configured;
  }
  return DEFAULT_BULK_ALERT_PHONE;
}

/**
 * Normalize a single phone number string into WhatsApp-ready international digits (no '+').
 * Handles spaces, dashes, brackets, Unicode directional marks, leading '0'/'00',
 * missing country codes (adds defaultCountryCode), and preserves valid international numbers.
 */
function normalizeBulkPhone(rawInput, defaultCountryCode = '91') {
  const raw = String(rawInput ?? '').trim();
  if (!raw) {
    return { ok: false, phone: '', raw, reason: 'Empty value' };
  }

  // Strip invisible Unicode formatting characters (LTR/RTL marks, zero-width spaces, NBSP)
  const stripped = raw.replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u00A0]/g, '').trim();
  const cleanDefaultCC = String(defaultCountryCode || '91').replace(/\D/g, '') || '91';
  const hadExplicitPlus = stripped.startsWith('+');
  const hadDoubleZero = /^00\d/.test(stripped.replace(/[\s\-().]/g, ''));

  let digits = stripped.replace(/\D/g, '');
  if (!digits) {
    return { ok: false, phone: '', raw, reason: 'No digits found' };
  }

  // Reject all-identical digits like 0000000000
  if (/^(\d)\1+$/.test(digits)) {
    return { ok: false, phone: '', raw, reason: 'Invalid placeholder number' };
  }

  // Strip international exit prefix '00' (e.g., 00919497694866 -> 919497694866)
  if (hadDoubleZero && digits.startsWith('00')) {
    digits = digits.slice(2);
  }

  if (hadExplicitPlus || hadDoubleZero) {
    // Explicit international format — handle accidental 0 after country code (e.g. +91 09497694866)
    if (digits.startsWith(`${cleanDefaultCC}0`) && digits.length === cleanDefaultCC.length + 11) {
      digits = cleanDefaultCC + digits.slice(cleanDefaultCC.length + 1);
    }
  } else {
    // Strip leading trunk '0's (e.g., 09497694866 -> 9497694866)
    if (digits.startsWith('0')) {
      const noZero = digits.replace(/^0+/, '');
      if (noZero.length >= 7 && noZero.length <= 12) {
        digits = noZero;
      }
    }

    // Handle accidental country code + trunk zero without '+' (e.g. 9109497694866)
    if (digits.startsWith(`${cleanDefaultCC}0`) && digits.length === cleanDefaultCC.length + 11) {
      digits = cleanDefaultCC + digits.slice(cleanDefaultCC.length + 1);
    }

    // Determine whether digits already include a valid country code or need defaultCountryCode
    if (cleanDefaultCC === '91') {
      if (digits.length === 10 && /^[6-9]\d{9}$/.test(digits)) {
        digits = `91${digits}`;
      } else if (digits.length === 10) {
        // 10-digit local number without country code -> prepend default CC
        digits = `${cleanDefaultCC}${digits}`;
      } else if (digits.length === 12 && digits.startsWith('91')) {
        // Already Indian E.164 digits
      } else if (digits.length >= 11 && digits.length <= 15) {
        // Check if it already starts with a recognized international country code
        const matchesKnownCC = KNOWN_COUNTRY_CODES.some((cc) => digits.startsWith(cc) && (digits.length - cc.length) >= 7);
        if (!matchesKnownCC && digits.length <= 10) {
          digits = `${cleanDefaultCC}${digits}`;
        }
      }
    } else {
      // Non-India default country code
      const alreadyHasDefaultCC = digits.startsWith(cleanDefaultCC) && digits.length >= cleanDefaultCC.length + 7;
      const matchesOtherCC = KNOWN_COUNTRY_CODES.some((cc) => digits.startsWith(cc) && digits.length >= cc.length + 8);
      if (!alreadyHasDefaultCC && !matchesOtherCC && digits.length >= 7 && digits.length <= 10) {
        digits = `${cleanDefaultCC}${digits}`;
      }
    }
  }

  if (digits.length < 10) {
    return { ok: false, phone: '', raw, reason: `Too short (${digits.length} digits)` };
  }
  if (digits.length > 15) {
    return { ok: false, phone: '', raw, reason: `Too long (${digits.length} digits)` };
  }

  return { ok: true, phone: digits, raw };
}

/**
 * Extract, clean, format, and deduplicate phone numbers from free-form text,
 * CSV, TSV, VCF (vCard), or mixed pasted lists.
 */
function extractAndCleanPhoneNumbers(rawInput, defaultCountryCode = '91') {
  const valid = [];
  const seen = new Set();
  const invalid = [];
  let duplicatesRemoved = 0;

  if (!rawInput) {
    return { valid, duplicatesRemoved, invalid, totalFound: 0 };
  }

  // If already an array of entries
  if (Array.isArray(rawInput)) {
    for (const item of rawInput) {
      const str = String(item ?? '').trim();
      if (!str) continue;
      const res = normalizeBulkPhone(str, defaultCountryCode);
      if (res.ok) {
        if (seen.has(res.phone)) duplicatesRemoved++;
        else {
          seen.add(res.phone);
          valid.push(res.phone);
        }
      } else {
        invalid.push({ raw: str.slice(0, 60), reason: res.reason });
      }
    }
    return { valid, duplicatesRemoved, invalid, totalFound: valid.length + duplicatesRemoved };
  }

  let text = String(rawInput);
  // Strip invisible Unicode characters
  text = text.replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u00A0]/g, ' ');

  // Special handling for vCard (.vcf) files — prioritize TEL lines so UIDs/timestamps aren't confused with phones
  const isVcard = /BEGIN:VCARD/i.test(text) && /TEL[;:]/i.test(text);
  const candidates = [];

  if (isVcard) {
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^TEL[^:]*:(.+)$/i);
      if (m && m[1]) {
        candidates.push(m[1].trim());
      }
    }
  } else {
    // Mask common date patterns (YYYY-MM-DD, DD/MM/YYYY, DD-MM-YYYY) and decimal prices so they aren't misread as phone numbers
    const cleanedText = text
      .replace(/\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b/g, ' ')
      .replace(/\b\d{1,2}[-/]\d{1,2}[-/]\d{2,4}\b/g, ' ')
      .replace(/(?:₹|Rs\.?|INR|\$)\s*\d[\d,]*(?:\.\d+)?/gi, ' ');

    // First split by clear delimiters (newlines, commas, semicolons, tabs, pipes)
    const segments = cleanedText.split(/[\r\n,;\t|]+/);
    const phoneRegex = /(?:\+|00)?\d[\d\s().\-]{6,20}\d/g;

    for (const seg of segments) {
      const trimmed = seg.trim();
      if (!trimmed) continue;

      // If segment itself is purely a phone-like token (digits + spaces/dashes/parens/plus)
      if (/^[+\d\s().\-]+$/.test(trimmed)) {
        // Split if multiple '+' prefixes appear on the same line (e.g. "+91 94976 94866 +91 98765 43210")
        const plusCount = (trimmed.match(/\+/g) || []).length;
        if (plusCount > 1) {
          trimmed.split(/(?=\+)/).map((p) => p.trim()).filter(Boolean).forEach((p) => candidates.push(p));
          continue;
        }
        // Check if multiple space-separated phone numbers are on the same line (e.g. "9497694866  9876543210")
        const multiSpaceParts = trimmed.split(/\s{2,}/).filter(Boolean);
        if (multiSpaceParts.length > 1) {
          multiSpaceParts.forEach((p) => candidates.push(p.trim()));
        } else {
          // Check if two 10+ digit tokens are separated by single space
          const spaceTokens = trimmed.split(/\s+/).filter(Boolean);
          if (spaceTokens.length > 1 && spaceTokens.every((t) => t.replace(/\D/g, '').length >= 10)) {
            spaceTokens.forEach((t) => candidates.push(t));
          } else {
            candidates.push(trimmed);
          }
        }
        continue;
      }

      // Otherwise extract all phone-like sequences from mixed prose (e.g. "Dr. Arun - +91 94976 94866 (Kochi)")
      const matches = trimmed.match(phoneRegex);
      if (matches && matches.length > 0) {
        for (const match of matches) {
          candidates.push(match.trim());
        }
      }
    }
  }

  for (const cand of candidates) {
    const res = normalizeBulkPhone(cand, defaultCountryCode);
    if (res.ok) {
      if (seen.has(res.phone)) {
        duplicatesRemoved++;
      } else {
        seen.add(res.phone);
        valid.push(res.phone);
      }
    } else {
      // Only log as invalid if it actually looks like an attempted phone number (at least 5 digits)
      const digitCount = cand.replace(/\D/g, '').length;
      if (digitCount >= 5) {
        invalid.push({ raw: cand.slice(0, 60), reason: res.reason });
      }
    }
  }

  return {
    valid,
    duplicatesRemoved,
    invalid,
    totalFound: valid.length + duplicatesRemoved
  };
}

/**
 * Use Gemini AI to extract real phone numbers from PDFs, photos/screenshots, or messy text,
 * then strictly normalize & deduplicate every extracted number with normalizeBulkPhone().
 */
async function extractPhoneNumbersWithAI({
  text = '',
  fileBuffer = null,
  mimeType = '',
  filename = '',
  defaultCountryCode = '91'
}) {
  const cleanCC = String(defaultCountryCode || '91').replace(/\D/g, '') || '91';

  // If a plain text / CSV / VCF / TSV file was uploaded, extract deterministically first (instant, zero hallucination)
  const lowerName = String(filename || '').toLowerCase();
  const isPlainTextFile = Boolean(
    fileBuffer && (
      /^text\//i.test(mimeType) ||
      mimeType === 'application/csv' ||
      /\.(csv|tsv|txt|vcf)$/i.test(lowerName)
    )
  );

  if (isPlainTextFile) {
    const fileText = fileBuffer.toString('utf8');
    const parsed = extractAndCleanPhoneNumbers(fileText, cleanCC);
    return {
      ...parsed,
      method: 'local-parser'
    };
  }

  // Binary file (PDF, image screenshot, etc.) or explicit messy-text AI request -> use Gemini AI
  if (!isGeminiConfigured()) {
    if (text) {
      const fallback = extractAndCleanPhoneNumbers(text, cleanCC);
      return { ...fallback, method: 'local-fallback', note: 'Gemini API key not configured; used local smart parser.' };
    }
    throw new Error('GEMINI_API_KEY is not configured in .env. Please upload Excel/CSV/VCF/TXT or configure Gemini API key for PDF/Image extraction.');
  }

  const ai = getGeminiClient();
  const primaryModel = getGeminiModel();
  const candidateModels = [...new Set([primaryModel, 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'].filter(Boolean))];

  const prompt =
    `You are a precise contact-number extractor for WhatsApp Business bulk messaging.\n` +
    `Extract EVERY real mobile/WhatsApp phone number from the provided ${fileBuffer ? 'file/image' : 'text'}.\n` +
    `Rules:\n` +
    `1. Ignore prices, amounts, dates, invoice/order IDs, PIN/postal codes (6 digits), GST numbers, years, and counts.\n` +
    `2. Keep country codes if present; if a 10-digit number has no country code, default country code is +${cleanCC}.\n` +
    `3. Strip spaces, hyphens, and parentheses.\n` +
    `4. Return ONLY a strict JSON object with this exact shape: {"numbers": ["919497694866", ...]}\n` +
    `5. If no phone numbers are found, return {"numbers": []}.`;

  const contents = [];
  if (fileBuffer && mimeType) {
    contents.push({
      inlineData: {
        mimeType: String(mimeType).split(';')[0].trim(),
        data: fileBuffer.toString('base64')
      }
    });
  }
  contents.push({
    text: text ? `${prompt}\n\nSOURCE TEXT:\n${String(text).slice(0, 60000)}` : prompt
  });

  let response = null;
  let usedModel = primaryModel;
  let lastAiErr = null;
  for (const modelName of candidateModels) {
    try {
      response = await ai.models.generateContent({
        model: modelName,
        contents,
        config: {
          temperature: 0.0,
          responseMimeType: 'application/json'
        }
      });
      usedModel = modelName;
      break;
    } catch (err) {
      lastAiErr = err;
      const errStr = String(err?.message || '');
      const isRetryableModelErr = /503|429|404|UNAVAILABLE|RESOURCE_EXHAUSTED|NOT_FOUND|high demand/i.test(errStr);
      console.warn(`[Bulk Extract] Model ${modelName} unavailable (${errStr.slice(0, 120)}), trying fallback...`);
      if (!isRetryableModelErr) break;
    }
  }

  if (!response) {
    if (text && !fileBuffer) {
      const fallback = extractAndCleanPhoneNumbers(text, cleanCC);
      return {
        ...fallback,
        method: 'local-fallback',
        note: 'Gemini AI temporarily busy; extracted cleanly using smart local parser.'
      };
    }
    throw lastAiErr || new Error('Gemini AI extraction failed.');
  }

  const rawOut = (response && response.text ? String(response.text) : '').trim();
  let aiNumbers = [];
  try {
    const parsedJson = JSON.parse(rawOut);
    if (Array.isArray(parsedJson)) aiNumbers = parsedJson;
    else if (Array.isArray(parsedJson?.numbers)) aiNumbers = parsedJson.numbers;
    else if (Array.isArray(parsedJson?.phone_numbers)) aiNumbers = parsedJson.phone_numbers;
  } catch (_) {
    // Fallback regex extraction on AI's response text
    const fallbackParsed = extractAndCleanPhoneNumbers(rawOut, cleanCC);
    aiNumbers = fallbackParsed.valid;
  }

  const aiNormalized = extractAndCleanPhoneNumbers(aiNumbers, cleanCC);
  const mergedValid = [...aiNormalized.valid];
  const seenMerged = new Set(mergedValid);
  let dupCount = aiNormalized.duplicatesRemoved;
  if (text) {
    const localParsed = extractAndCleanPhoneNumbers(text, cleanCC);
    dupCount = Math.max(dupCount, localParsed.duplicatesRemoved);
    for (const num of localParsed.valid) {
      if (!seenMerged.has(num)) {
        seenMerged.add(num);
        mergedValid.push(num);
      }
    }
  }

  return {
    valid: mergedValid,
    duplicatesRemoved: dupCount,
    invalid: aiNormalized.invalid,
    totalFound: mergedValid.length + dupCount,
    method: `gemini-ai (${usedModel})`
  };
}

/**
 * Notify 919497694866 (WhatsApp) + System Alert center whenever a server/account/broadcast problem occurs.
 */
async function notifyBulkProblem({
  title,
  message,
  details = '',
  category = 'SERVER',
  jobId = '',
  customAlertFn = null
}) {
  const alertPhone = getBulkProblemAlertPhone();
  const timestampStr = new Date().toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'short'
  });

  if (typeof customAlertFn === 'function') {
    await customAlertFn({ alertPhone, title, message, details, category, jobId });
    return;
  }

  const waText =
    `⚠️ *Bulk Broadcast Server Alert*\n` +
    `_${timestampStr}_\n\n` +
    `*Issue:* ${title}\n` +
    `${String(message || '').slice(0, 600)}` +
    (details ? `\n\n${String(details).slice(0, 500)}` : '');

  try {
    await Promise.allSettled([
      deliverWhatsAppText(alertPhone, waText),
      sendSystemAlert({
        category,
        title: `Bulk Broadcast: ${title}`,
        message,
        details: `${details}${jobId ? `\nJob ID: ${jobId}` : ''}\nNotified WhatsApp: ${alertPhone}`,
        dedupeKeyOverride: jobId ? `BULK:${jobId}:${title}` : `BULK:${title}`
      })
    ]);
  } catch (err) {
    console.warn('[Bulk Broadcast] Problem alert dispatch error:', err.message);
  }
}

/**
 * Upload a header image buffer ONCE to Meta /{phoneId}/media so it is reused for all recipients.
 */
async function uploadHeaderImageOnce(fileBuffer, filename, mimeType) {
  const { token: WHATSAPP_TOKEN, phoneId: WHATSAPP_PHONE_ID, graphBaseUrl } = getWhatsAppConfig();
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_ID) {
    throw new Error('WhatsApp Cloud API credentials missing in .env.');
  }

  const form = new FormData();
  form.append('file', fileBuffer, {
    filename: filename || 'broadcast-header.jpg',
    contentType: mimeType || 'image/jpeg'
  });
  form.append('messaging_product', 'whatsapp');
  form.append('type', mimeType || 'image/jpeg');

  const mediaRes = await axios.post(
    `${graphBaseUrl}/${WHATSAPP_PHONE_ID}/media`,
    form,
    {
      headers: {
        ...form.getHeaders(),
        Authorization: `Bearer ${WHATSAPP_TOKEN}`
      },
      timeout: META_REQUEST_TIMEOUT_MS,
      maxBodyLength: Infinity,
      maxContentLength: Infinity
    }
  );

  const mediaId = mediaRes.data?.id;
  if (!mediaId) {
    throw new Error('Meta did not return a media ID for the header image.');
  }
  return mediaId;
}

/**
 * Build Meta WhatsApp Cloud API template payload for one recipient.
 */
function buildTemplatePayload({ to, templateName, language, mediaId, imageUrl, variables }) {
  const payload = {
    messaging_product: 'whatsapp',
    to,
    type: 'template',
    template: {
      name: templateName,
      language: { code: language || 'en' }
    }
  };

  if (mediaId) {
    payload.template.components = [
      {
        type: 'header',
        parameters: [{ type: 'image', image: { id: mediaId } }]
      }
    ];
  } else if (imageUrl) {
    payload.template.components = [
      {
        type: 'header',
        parameters: [{ type: 'image', image: { link: imageUrl } }]
      }
    ];
  }

  if (variables && String(variables).trim()) {
    if (!payload.template.components) {
      payload.template.components = [];
    }
    const bodyParams = String(variables)
      .split(',')
      .map((v) => ({ type: 'text', text: v.trim() }));
    payload.template.components.push({
      type: 'body',
      parameters: bodyParams
    });
  }

  return payload;
}

/**
 * Default live Meta Cloud API single-recipient sender with strict timeout & retry on rate-limit/transient network errors.
 */
async function sendSingleTemplateToMeta({ to, templateName, language, mediaId, imageUrl, variables }) {
  const { token: WHATSAPP_TOKEN, phoneId: WHATSAPP_PHONE_ID, graphBaseUrl } = getWhatsAppConfig();
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_ID) {
    const err = new Error('WhatsApp Cloud API credentials missing in .env.');
    err.metaCode = 190;
    err.retryable = false;
    throw err;
  }

  const payload = buildTemplatePayload({ to, templateName, language, mediaId, imageUrl, variables });

  const response = await axios.post(
    `${graphBaseUrl}/${WHATSAPP_PHONE_ID}/messages`,
    payload,
    {
      headers: {
        Authorization: `Bearer ${WHATSAPP_TOKEN}`,
        'Content-Type': 'application/json'
      },
      timeout: META_REQUEST_TIMEOUT_MS
    }
  );
  return { wamid: response.data?.messages?.[0]?.id || null };
}

/**
 * Default non-blocking Firestore persistence for a successfully sent broadcast recipient.
 */
async function persistBroadcastLogToFirestore({ phone, wamid, templateName, variables, messageText }) {
  try {
    const nowIso = new Date().toISOString();
    const leadQuery = await db.collection('leads').where('phone_number', '==', phone).limit(1).get();

    let msgText = messageText || `[Broadcast] Template: ${templateName}`;
    if (!messageText && variables) msgText += ` | Variables: ${variables}`;
    const shortPreview = msgText.length > 60 ? `${msgText.slice(0, 60)}...` : msgText;

    let leadId;
    if (leadQuery.empty) {
      const newLeadRef = await db.collection('leads').add({
        phone_number: phone,
        customer_name: 'Broadcast Recipient',
        lead_status: 'BROADCAST',
        has_received_broadcast: true,
        last_message: shortPreview,
        last_message_sender: 'ai',
        created_at: nowIso,
        updated_at: nowIso
      });
      leadId = newLeadRef.id;
    } else {
      const leadDoc = leadQuery.docs[0];
      leadId = leadDoc.id;
      const existing = leadDoc.data() || {};
      const leadUpdate = {
        has_received_broadcast: true,
        updated_at: nowIso
      };
      if (!existing.last_message) {
        leadUpdate.last_message = shortPreview;
        leadUpdate.last_message_sender = 'ai';
      }
      await leadDoc.ref.update(leadUpdate);
    }

    if (leadId) {
      await db.collection('conversations').add({
        lead_id: leadId,
        sender: 'ai',
        message: msgText,
        wamid: wamid || null,
        delivery_status: 'sent',
        timestamp: nowIso
      });
    }
  } catch (dbErr) {
    console.warn(`[Bulk Broadcast] Firestore log skipped for ${phone}:`, dbErr.message);
  }
}

function classifyError(err) {
  const httpStatus = err?.response?.status || err?.httpStatus || 0;
  const metaErr = err?.response?.data?.error || {};
  const metaCode = Number(metaErr.code || err?.metaCode || 0) || null;
  const message = metaErr.error_user_msg || metaErr.message || err?.message || 'Unknown error';
  const netCode = String(err?.code || '').toUpperCase();

  const isTransientNet = ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE'].includes(netCode);
  const retryable =
    err?.retryable === true ||
    httpStatus === 429 ||
    (httpStatus >= 500 && httpStatus < 600) ||
    (metaCode !== null && RETRYABLE_META_CODES.has(metaCode)) ||
    isTransientNet;

  const isAccountCritical =
    httpStatus === 401 ||
    (metaCode !== null && ACCOUNT_CRITICAL_META_CODES.has(metaCode));

  return { message, metaCode, httpStatus, retryable, isAccountCritical };
}

function pruneOldJobs() {
  if (broadcastJobs.size <= MAX_JOBS_RETAINED) return;
  const keys = Array.from(broadcastJobs.keys());
  while (keys.length > MAX_JOBS_RETAINED) {
    const oldestKey = keys.shift();
    const job = broadcastJobs.get(oldestKey);
    if (job && job.status !== 'running') {
      broadcastJobs.delete(oldestKey);
    }
  }
}

function formatJobSnapshot(job) {
  if (!job) return null;
  const processed = job.succeeded.length + job.failed.length;
  const remaining = Math.max(0, job.total - processed);
  const percent = job.total > 0 ? Math.min(100, Math.round((processed / job.total) * 100)) : 100;
  return {
    jobId: job.jobId,
    templateName: job.templateName,
    language: job.language,
    status: job.status, // 'scheduled' | 'running' | 'completed' | 'cancelled' | 'error'
    scheduledAt: job.scheduledAt || null,
    total: job.total,
    processed,
    remaining,
    percent,
    successCount: job.succeeded.length,
    failCount: job.failed.length,
    duplicatesRemoved: job.duplicatesRemoved,
    invalidSkipped: job.invalidSkipped,
    succeeded: job.succeeded,
    failed: job.failed,
    lastError: job.lastError,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    finishedAt: job.finishedAt,
    alertNotified: job.alertNotified
  };
}

/**
 * Start an asynchronous batched bulk broadcast job.
 * - Never blocks the HTTP request (eliminates 50-number timeout).
 * - Isolates every single number so one failure NEVER stops remaining numbers.
 * - Retries transient rate limits / network timeouts automatically.
 * - Sends an alert to 919497694866 if server/Meta/account problems occur.
 */
async function startBroadcastJob({
  templateName,
  language = 'en',
  imageUrl = '',
  imageBuffer = null,
  imageFilename = '',
  imageMimeType = '',
  variables = '',
  messageText = '',
  numbersRaw = '',
  defaultCountryCode = '91',
  scheduledAt = '',
  concurrency = DEFAULT_CONCURRENCY,
  batchDelayMs = DEFAULT_BATCH_DELAY_MS,
  // Injectable hooks for automated unit/load testing without touching live Meta API
  _sendFn = null,
  _persistFn = null,
  _alertFn = null,
  _retryDelaysMs = null
}) {
  const cleanTemplate = String(templateName || '').trim();
  if (!cleanTemplate) {
    throw new Error('Template name is required.');
  }

  let parsedInput = numbersRaw;
  if (typeof numbersRaw === 'string') {
    const trimmed = numbersRaw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const arr = JSON.parse(trimmed);
        if (Array.isArray(arr)) parsedInput = arr;
      } catch (_) {}
    }
  }

  const cleaned = extractAndCleanPhoneNumbers(parsedInput, defaultCountryCode);
  if (cleaned.valid.length === 0) {
    throw new Error('No valid phone numbers found after cleaning. Check country code and number format.');
  }

  // Upload header image ONCE before spawning background loop (if provided and not mocked)
  let mediaId = null;
  if (imageBuffer && !_sendFn) {
    try {
      mediaId = await uploadHeaderImageOnce(imageBuffer, imageFilename, imageMimeType);
    } catch (uploadErr) {
      const info = classifyError(uploadErr);
      notifyBulkProblem({
        title: 'Header Image Upload Failed',
        message: `Failed to upload header image for template "${cleanTemplate}" (${cleaned.valid.length} recipients): ${info.message}`,
        category: 'META',
        customAlertFn: _alertFn
      }).catch(() => {});
      throw new Error('Failed to upload header image to Meta: ' + info.message);
    }
  }

  const jobId = `bulk_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const nowIso = new Date().toISOString();

  let scheduledIso = null;
  let scheduleDelayMs = 0;
  if (scheduledAt && String(scheduledAt).trim()) {
    const parsedTime = new Date(scheduledAt);
    if (isNaN(parsedTime.getTime())) {
      throw new Error('Invalid schedule date/time.');
    }
    scheduleDelayMs = parsedTime.getTime() - Date.now();
    if (scheduleDelayMs <= 5000) {
      throw new Error('Scheduled time must be in the future.');
    }
    scheduledIso = parsedTime.toISOString();
  }

  const job = {
    jobId,
    templateName: cleanTemplate,
    language: String(language || 'en').trim() || 'en',
    status: scheduledIso ? 'scheduled' : 'running',
    scheduledAt: scheduledIso,
    scheduleTimer: null,
    cancelRequested: false,
    total: cleaned.valid.length,
    numbers: cleaned.valid,
    duplicatesRemoved: cleaned.duplicatesRemoved,
    invalidSkipped: cleaned.invalid.slice(0, 100),
    succeeded: [],
    failed: [],
    lastError: '',
    startedAt: nowIso,
    updatedAt: nowIso,
    finishedAt: null,
    alertNotified: false,
    criticalAlertSent: false,
    streakAlertSent: false,
    consecutiveFailures: 0,
    donePromise: null
  };

  broadcastJobs.set(jobId, job);
  pruneOldJobs();

  const sendFn = _sendFn || sendSingleTemplateToMeta;
  const persistFn = typeof _persistFn === 'function' ? _persistFn : persistBroadcastLogToFirestore;
  const retryDelays = Array.isArray(_retryDelaysMs) ? _retryDelaysMs : [1500, 3500];
  const safeConcurrency = Math.max(1, Math.min(10, Number(concurrency) || DEFAULT_CONCURRENCY));
  const safeBatchDelay = Math.max(0, Number(batchDelayMs) || 0);

  const sendOneWithRetry = async (phone) => {
    let attempts = 0;
    let lastInfo = null;

    while (attempts <= MAX_RETRIES_PER_NUMBER) {
      attempts++;
      try {
        const res = await sendFn({
          to: phone,
          templateName: job.templateName,
          language: job.language,
          mediaId,
          imageUrl,
          variables
        });
        return { ok: true, wamid: res?.wamid || null, attempts };
      } catch (err) {
        lastInfo = classifyError(err);
        if (lastInfo.retryable && attempts <= MAX_RETRIES_PER_NUMBER && !job.cancelRequested) {
          const waitMs = retryDelays[attempts - 1] ?? 2000;
          await sleep(waitMs);
          continue;
        }
        return { ok: false, info: lastInfo, attempts };
      }
    }
    return { ok: false, info: lastInfo || { message: 'Unknown error', metaCode: null, isAccountCritical: false }, attempts };
  };

  const runWorker = async () => {
    const persistQueue = [];
    try {
      for (let i = 0; i < job.numbers.length; i += safeConcurrency) {
        if (job.cancelRequested) {
          job.status = 'cancelled';
          break;
        }

        const batch = job.numbers.slice(i, i + safeConcurrency);
        // Promise.allSettled guarantees ONE failed recipient NEVER interrupts or stops the rest of the batch!
        const results = await Promise.allSettled(
          batch.map(async (phone) => {
            const outcome = await sendOneWithRetry(phone);
            return { phone, outcome };
          })
        );

        for (const settled of results) {
          if (settled.status === 'fulfilled') {
            const { phone, outcome } = settled.value;
            if (outcome.ok) {
              job.consecutiveFailures = 0;
              job.succeeded.push({
                phone,
                wamid: outcome.wamid,
                sentAt: new Date().toISOString()
              });
              if (typeof persistFn === 'function') {
                // Non-blocking background persistence so Firestore never stalls WhatsApp sending
                const p = Promise.resolve()
                  .then(() => persistFn({
                    phone,
                    wamid: outcome.wamid,
                    templateName: job.templateName,
                    variables,
                    messageText
                  }))
                  .catch(() => {});
                persistQueue.push(p);
              }
            } else {
              const info = outcome.info || { message: 'Unknown error', metaCode: null, isAccountCritical: false };
              job.consecutiveFailures++;
              job.lastError = info.message;
              job.failed.push({
                phone,
                error: info.message,
                code: info.metaCode,
                attempts: outcome.attempts,
                failedAt: new Date().toISOString()
              });

              // Immediate alert to 919497694866 if Meta reports an account/token/billing critical issue
              if (info.isAccountCritical && !job.criticalAlertSent) {
                job.criticalAlertSent = true;
                job.alertNotified = true;
                notifyBulkProblem({
                  title: `Meta Account/Billing Error (#${info.metaCode || info.httpStatus || 'API'})`,
                  message: `Bulk broadcast "${job.templateName}" hit a critical error while sending (Processed ${job.succeeded.length + job.failed.length}/${job.total}). Error: ${info.message}`,
                  details: `Sent so far: ${job.succeeded.length}\nFailed so far: ${job.failed.length}\nLast failed number: ${phone}\nNote: Broadcast continues attempting remaining numbers.`,
                  category: 'META',
                  jobId: job.jobId,
                  customAlertFn: _alertFn
                }).catch(() => {});
              } else if (job.consecutiveFailures >= 5 && !job.streakAlertSent && !job.criticalAlertSent) {
                job.streakAlertSent = true;
                job.alertNotified = true;
                notifyBulkProblem({
                  title: 'Multiple Consecutive Broadcast Failures Detected',
                  message: `Bulk broadcast "${job.templateName}" failed for ${job.consecutiveFailures} numbers in a row. Last error: ${info.message}`,
                  details: `Sent so far: ${job.succeeded.length}\nFailed so far: ${job.failed.length}\nRemaining: ${job.total - (job.succeeded.length + job.failed.length)}`,
                  category: 'SERVER',
                  jobId: job.jobId,
                  customAlertFn: _alertFn
                }).catch(() => {});
              }
            }
          } else {
            // Unexpected per-item rejection — still never stop the loop
            const errMsg = settled.reason?.message || 'Unexpected worker error';
            job.consecutiveFailures++;
            job.lastError = errMsg;
            job.failed.push({
              phone: 'unknown',
              error: errMsg,
              code: null,
              attempts: 1,
              failedAt: new Date().toISOString()
            });
          }
        }

        job.updatedAt = new Date().toISOString();

        if (i + safeConcurrency < job.numbers.length && !job.cancelRequested && safeBatchDelay > 0) {
          await sleep(safeBatchDelay);
        }
      }

      if (job.status === 'running') {
        job.status = 'completed';
      }
      job.finishedAt = new Date().toISOString();
      job.updatedAt = job.finishedAt;

      // Wait briefly for background Firestore writes to settle (never block indefinitely)
      if (persistQueue.length > 0) {
        await Promise.race([
          Promise.allSettled(persistQueue),
          sleep(5000)
        ]);
      }

      // If broadcast finished with significant server/API failures and no alert was sent yet, notify 919497694866
      const failRate = job.total > 0 ? job.failed.length / job.total : 0;
      if (job.failed.length > 0 && !job.alertNotified && (job.failed.length >= 5 || (job.total >= 5 && failRate >= 0.3))) {
        job.alertNotified = true;
        await notifyBulkProblem({
          title: `Broadcast Finished With ${job.failed.length} Failures`,
          message: `Template "${job.templateName}" completed: ${job.succeeded.length} sent, ${job.failed.length} failed out of ${job.total}.`,
          details: `Last error: ${job.lastError || 'See dashboard failed list'}`,
          category: 'SERVER',
          jobId: job.jobId,
          customAlertFn: _alertFn
        }).catch(() => {});
      }
    } catch (fatalErr) {
      job.status = 'error';
      job.lastError = fatalErr.message || 'Fatal bulk worker error';
      job.finishedAt = new Date().toISOString();
      job.updatedAt = job.finishedAt;
      job.alertNotified = true;
      console.error(`[Bulk Broadcast] Fatal error in job ${job.jobId}:`, fatalErr);
      await notifyBulkProblem({
        title: 'Server Crash During Bulk Broadcast',
        message: `Broadcast "${job.templateName}" encountered an unexpected server error: ${job.lastError}`,
        details: `Sent before error: ${job.succeeded.length}/${job.total}\nFailed: ${job.failed.length}`,
        category: 'SERVER',
        jobId: job.jobId,
        customAlertFn: _alertFn
      }).catch(() => {});
    }
  };

  // Spawn background worker immediately OR schedule for future time
  if (scheduledIso && scheduleDelayMs > 0) {
    let resolveDone;
    job.donePromise = new Promise((res) => { resolveDone = res; });
    job.scheduleTimer = setTimeout(() => {
      job.scheduleTimer = null;
      if (job.cancelRequested) {
        job.status = 'cancelled';
        job.finishedAt = new Date().toISOString();
        job.updatedAt = job.finishedAt;
        resolveDone();
        return;
      }
      job.status = 'running';
      job.updatedAt = new Date().toISOString();
      runWorker().then(resolveDone, resolveDone);
    }, scheduleDelayMs);
  } else {
    job.donePromise = runWorker();
  }

  return {
    jobId: job.jobId,
    snapshot: formatJobSnapshot(job),
    _donePromise: job.donePromise
  };
}

function getBroadcastJobStatus(jobId) {
  const job = broadcastJobs.get(String(jobId || ''));
  return formatJobSnapshot(job);
}

function cancelBroadcastJob(jobId) {
  const job = broadcastJobs.get(String(jobId || ''));
  if (!job) return null;
  if (job.status === 'scheduled') {
    job.cancelRequested = true;
    if (job.scheduleTimer) {
      clearTimeout(job.scheduleTimer);
      job.scheduleTimer = null;
    }
    job.status = 'cancelled';
    job.finishedAt = new Date().toISOString();
    job.updatedAt = job.finishedAt;
  } else if (job.status === 'running') {
    job.cancelRequested = true;
    job.updatedAt = new Date().toISOString();
  }
  return formatJobSnapshot(job);
}

function listRecentBroadcastJobs() {
  return Array.from(broadcastJobs.values())
    .sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt))
    .slice(0, 10)
    .map((j) => ({
      jobId: j.jobId,
      templateName: j.templateName,
      status: j.status,
      total: j.total,
      successCount: j.succeeded.length,
      failCount: j.failed.length,
      startedAt: j.startedAt,
      finishedAt: j.finishedAt
    }));
}

async function recoverBroadcastLogs({
  numbersRaw = '',
  templateName = 'newyear',
  variables = '',
  messageText = '',
  defaultCountryCode = '91'
}) {
  const cleaned = extractAndCleanPhoneNumbers(numbersRaw, defaultCountryCode);
  if (cleaned.valid.length === 0) {
    throw new Error('No valid phone numbers found to recover.');
  }
  const cleanTemplate = String(templateName || 'newyear').trim() || 'newyear';
  const results = await Promise.allSettled(
    cleaned.valid.map((phone) =>
      persistBroadcastLogToFirestore({
        phone,
        wamid: null,
        templateName: cleanTemplate,
        variables,
        messageText
      })
    )
  );
  const loggedCount = results.filter((r) => r.status === 'fulfilled').length;
  return {
    total: cleaned.valid.length,
    loggedCount,
    duplicatesRemoved: cleaned.duplicatesRemoved
  };
}

module.exports = {
  normalizeBulkPhone,
  extractAndCleanPhoneNumbers,
  extractPhoneNumbersWithAI,
  startBroadcastJob,
  getBroadcastJobStatus,
  cancelBroadcastJob,
  listRecentBroadcastJobs,
  recoverBroadcastLogs,
  notifyBulkProblem,
  getBulkProblemAlertPhone
};
