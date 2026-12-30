const { db, bucket } = require('./firebase');
const { searchOqulixKnowledge } = require('../rag/search');
const { generateWhatsAppResponse } = require('../ai/whatsapp-gemini');
const { getActiveProfile, getProfile, listProfiles } = require('./ai-profiles');
const { sendSystemAlert } = require('./alert-notifier');
const envManager = require('../config/env-manager');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const FormData = require('form-data');

const WHATSAPP_ENV_KEYS = [
  'WHATSAPP_ACCESS_TOKEN',
  'WHATSAPP_TOKEN',
  'WHATSAPP_PHONE_NUMBER_ID',
  'WHATSAPP_PHONE_ID',
  'WHATSAPP_BUSINESS_ACCOUNT_ID',
  'WHATSAPP_VERIFY_TOKEN',
  'META_GRAPH_API_VERSION',
  'BASE_URL',
  'RENDER_EXTERNAL_URL'
];

let detectedBaseUrl = '';

function setDetectedBaseUrl(url) {
  if (url && typeof url === 'string') {
    detectedBaseUrl = url.replace(/\/+$/, '');
  }
}

function getWhatsAppConfig() {
  const token = envManager.getEnv('WHATSAPP_ACCESS_TOKEN') || envManager.getEnv('WHATSAPP_TOKEN');
  const phoneId = envManager.getEnv('WHATSAPP_PHONE_NUMBER_ID') || envManager.getEnv('WHATSAPP_PHONE_ID');
  const businessAccountId = envManager.getEnv('WHATSAPP_BUSINESS_ACCOUNT_ID');
  const graphVersion = envManager.getEnv('META_GRAPH_API_VERSION', 'v20.0');
  const verifyToken = envManager.getEnv('WHATSAPP_VERIFY_TOKEN') || envManager.getEnv('META_WEBHOOK_VERIFY_TOKEN');
  return {
    token,
    phoneId,
    businessAccountId,
    graphVersion,
    graphBaseUrl: `https://graph.facebook.com/${graphVersion}`,
    configured: Boolean(token && phoneId),
    webhookVerifyConfigured: Boolean(verifyToken)
  };
}

// In-memory set to guarantee photos are ONLY sent ONCE per phone number across the session
const photosSentNumbers = new Set();

// In-memory 1-minute flood tracker (10+ messages in 60s -> mark SPAM & pause AI)
const incomingTimestampsByPhone = new Map();
const SPAM_WINDOW_MS = 60 * 1000;
const SPAM_THRESHOLD = 10;

// In-memory 15-minute greeting cooldown tracker per phone number
const recentGreetingStateByPhone = new Map();
const GREETING_COOLDOWN_MS = 15 * 60 * 1000;

function normalizeLeadScore(rawScore, fallback = 15) {
  const num = Number(rawScore);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function getScoreTier(score) {
  const s = normalizeLeadScore(score, 0);
  if (s >= 75) return 'HIGH';
  if (s >= 45) return 'MEDIUM';
  return 'LOW';
}

function isGenericLeadName(name) {
  const clean = String(name || '').trim();
  if (!clean) return true;
  return /^(unknown|unknown user|whatsapp customer|broadcast recipient|lead ad user|customer|user)$/i.test(clean);
}

function resolveLegacyScore(lead) {
  if (lead && lead.lead_score !== undefined && lead.lead_score !== null && Number.isFinite(Number(lead.lead_score))) {
    return normalizeLeadScore(lead.lead_score, 15);
  }
  const st = String(lead?.lead_status || '').toUpperCase();
  if (st === 'HOT' || st === 'HIGH') return 85;
  if (st === 'WARM' || st === 'MEDIUM') return 55;
  if (st === 'COLD') return 25;
  return 15;
}

envManager.onEnvChange((event) => {
  if (event.hasAny(WHATSAPP_ENV_KEYS) || event.fileExists === false) {
    photosSentNumbers.clear();
    incomingTimestampsByPhone.clear();
    recentGreetingStateByPhone.clear();
    const cfg = getWhatsAppConfig();
    if (cfg.configured) {
      console.log(`[WhatsApp] Configuration updated from .env -> phoneId=${cfg.phoneId}, version=${cfg.graphVersion}`);
    } else {
      console.warn('[WhatsApp] Credentials removed/cleared from .env -> WhatsApp Cloud API disconnected.');
    }
  }
});

/**
 * Resolves a local public file path for /images/... or /uploads/... URLs.
 */
function resolveLocalPublicFile(mediaUrl) {
  if (!mediaUrl || typeof mediaUrl !== 'string') return null;
  let pathname = mediaUrl.trim();
  try {
    if (/^https?:\/\//i.test(pathname)) {
      pathname = new URL(pathname).pathname;
    }
  } catch (_) {}
  pathname = decodeURIComponent(pathname.split('?')[0]);
  if (!pathname.startsWith('/images/') && !pathname.startsWith('/uploads/')) {
    return null;
  }
  const publicRoot = path.resolve(process.cwd(), 'public');
  const fullPath = path.resolve(publicRoot, pathname.replace(/^\/+/, ''));
  if (!fullPath.startsWith(publicRoot) || !fs.existsSync(fullPath)) {
    return null;
  }
  return fullPath;
}

/**
 * Uploads an in-memory Buffer directly to Meta WhatsApp Cloud API /{phoneId}/media.
 */
async function uploadBufferMediaToMeta(buffer, mimeType, filename = 'media.bin') {
  const { token: WHATSAPP_TOKEN, phoneId: WHATSAPP_PHONE_ID, graphBaseUrl } = getWhatsAppConfig();
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_ID) {
    return { ok: false, mediaId: null, error: 'WHATSAPP_ACCESS_TOKEN or WHATSAPP_PHONE_NUMBER_ID missing in .env' };
  }
  try {
    const cleanMime = String(mimeType || 'application/octet-stream').split(';')[0].trim();
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', cleanMime);
    form.append('file', buffer, { filename: filename || 'media.bin', contentType: cleanMime });

    const response = await axios.post(
      `${graphBaseUrl}/${WHATSAPP_PHONE_ID}/media`,
      form,
      {
        headers: {
          Authorization: `Bearer ${WHATSAPP_TOKEN}`,
          ...form.getHeaders()
        },
        maxBodyLength: Infinity,
        maxContentLength: Infinity
      }
    );
    const mediaId = response.data?.id || null;
    if (!mediaId) {
      return { ok: false, mediaId: null, error: 'Meta media upload did not return a media ID' };
    }
    return { ok: true, mediaId, error: null };
  } catch (error) {
    const errObj = error.response?.data?.error;
    const errMsg = errObj?.error_user_msg || errObj?.message || error.message;
    console.error('[WhatsApp] Direct buffer media upload failed:', error.response?.data || error.message);
    return { ok: false, mediaId: null, error: errMsg };
  }
}

/**
 * Sends a message back to the customer via WhatsApp Cloud API
 */
async function sendWhatsAppMessage(to, text, options = {}) {
  const detailed = Boolean(options && options.detailed);
  const { token: WHATSAPP_TOKEN, phoneId: WHATSAPP_PHONE_ID, graphBaseUrl } = getWhatsAppConfig();

  console.log(`[WhatsApp] Sending message to ${to}: "${text}"`);
  
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_ID) {
    const missingMsg = 'WHATSAPP_ACCESS_TOKEN or WHATSAPP_PHONE_NUMBER_ID missing in .env';
    console.warn(`[WhatsApp] Warning: ${missingMsg}. Add them to send live outbound messages to WhatsApp customers.`);
    return detailed ? { ok: false, wamid: null, error: missingMsg } : null;
  }

  try {
    const response = await axios.post(
      `${graphBaseUrl}/${WHATSAPP_PHONE_ID}/messages`,
      {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: to,
        type: "text",
        text: { body: text }
      },
      {
        headers: {
          'Authorization': `Bearer ${WHATSAPP_TOKEN}`,
          'Content-Type': 'application/json'
        }
      }
    );
    const wamid = response.data?.messages?.[0]?.id || null;
    console.log('[WhatsApp] Outbound message sent successfully! Response ID:', wamid);
    return detailed ? { ok: true, wamid, error: null } : wamid;
  } catch (error) {
    const errObj = error.response?.data?.error;
    const errMsg = errObj?.error_user_msg || errObj?.message || error.message;
    console.error('[WhatsApp] Failed to send message:', error.response?.data || error.message);
    sendSystemAlert({
      category: 'META',
      title: 'WhatsApp Cloud API Message Failed',
      message: errMsg,
      details: `Recipient: ${to}\nCode: ${errObj?.code || 'N/A'}`
    }).catch(() => {});
    return detailed ? { ok: false, wamid: null, error: errMsg } : null;
  }
}

/**
 * Sends media back to the customer via WhatsApp Cloud API
 * type can be 'image', 'video', 'audio', 'document'
 */
async function sendWhatsAppMedia(to, type, mediaUrl, options = {}) {
  const {
    mediaBuffer = null,
    mediaMimeType = '',
    mediaFilename = '',
    isVoiceNote = false,
    detailed = false
  } = (options && typeof options === 'object') ? options : {};
  const { token: WHATSAPP_TOKEN, phoneId: WHATSAPP_PHONE_ID, graphBaseUrl } = getWhatsAppConfig();

  console.log(`[WhatsApp] Sending ${type} to ${to}: ${mediaUrl || mediaFilename}`);
  
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_ID) {
    const missingMsg = 'WHATSAPP_ACCESS_TOKEN or WHATSAPP_PHONE_NUMBER_ID missing in .env';
    console.warn(`[WhatsApp] Warning: ${missingMsg}.`);
    return detailed ? { ok: false, wamid: null, error: missingMsg } : null;
  }

  try {
    let bufferToUpload = mediaBuffer;
    let uploadMime = mediaMimeType;
    let uploadName = mediaFilename;

    if (!bufferToUpload && mediaUrl) {
      const localPath = resolveLocalPublicFile(mediaUrl);
      if (localPath) {
        bufferToUpload = fs.readFileSync(localPath);
        uploadName = uploadName || path.basename(localPath);
        const ext = path.extname(localPath).toLowerCase();
        const mimeMap = {
          '.ogg': 'audio/ogg',
          '.opus': 'audio/ogg',
          '.mp3': 'audio/mpeg',
          '.m4a': 'audio/mp4',
          '.mp4': 'video/mp4',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.png': 'image/png',
          '.webp': 'image/webp',
          '.pdf': 'application/pdf'
        };
        uploadMime = uploadMime || mimeMap[ext] || 'application/octet-stream';
      }
    }

    const payload = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: to,
      type: type
    };

    if (bufferToUpload) {
      const uploaded = await uploadBufferMediaToMeta(bufferToUpload, uploadMime, uploadName || `${type}.bin`);
      if (!uploaded.ok || !uploaded.mediaId) {
        return detailed ? { ok: false, wamid: null, error: uploaded.error || 'Media upload to Meta failed' } : null;
      }
      payload[type] = { id: uploaded.mediaId };
    } else {
      payload[type] = { link: mediaUrl };
    }

    const isOggOpus = type === 'audio' && (
      /audio\/ogg/i.test(uploadMime || '') ||
      /\.ogg$/i.test(uploadName || '') ||
      /\.ogg(\?|$)/i.test(mediaUrl || '')
    );
    if (type === 'audio' && isVoiceNote && isOggOpus) {
      payload.audio.voice = true;
    }

    const response = await axios.post(
      `${graphBaseUrl}/${WHATSAPP_PHONE_ID}/messages`,
      payload,
      {
        headers: {
          'Authorization': `Bearer ${WHATSAPP_TOKEN}`,
          'Content-Type': 'application/json'
        }
      }
    );
    const wamid = response.data?.messages?.[0]?.id || null;
    console.log(`[WhatsApp] Outbound ${type} sent successfully! Response ID:`, wamid);
    return detailed ? { ok: true, wamid, error: null } : wamid;
  } catch (error) {
    const errObj = error.response?.data?.error;
    const errMsg = errObj?.error_user_msg || errObj?.message || error.message;
    console.error(`[WhatsApp] Failed to send ${type}:`, error.response?.data || error.message);
    sendSystemAlert({
      category: 'META',
      title: `WhatsApp Cloud API ${type} Delivery Failed`,
      message: errMsg,
      details: `Recipient: ${to}\nURL: ${mediaUrl || mediaFilename}`
    }).catch(() => {});
    return detailed ? { ok: false, wamid: null, error: errMsg } : null;
  }
}

/**
 * Recalls (deletes for everyone) a message sent by the business.
 */
async function recallWhatsAppMessage(wamid) {
  const { token: WHATSAPP_TOKEN, phoneId: WHATSAPP_PHONE_ID, graphBaseUrl } = getWhatsAppConfig();
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_ID || !wamid) return false;

  try {
    console.log(`[WhatsApp] Recalling message ID: ${wamid}`);
    await axios.post(
      `${graphBaseUrl}/${WHATSAPP_PHONE_ID}/messages`,
      {
        messaging_product: "whatsapp",
        status: "inactive",
        message_id: wamid
      },
      {
        headers: {
          'Authorization': `Bearer ${WHATSAPP_TOKEN}`,
          'Content-Type': 'application/json'
        }
      }
    );
    console.log(`[WhatsApp] Successfully recalled message ID: ${wamid}`);
    return true;
  } catch (error) {
    console.error(`[WhatsApp] Failed to recall message:`, error.response?.data || error.message);
    return false;
  }
}

/**
 * Sends a read receipt (blue ticks) back to WhatsApp Cloud API
 */
async function markMessageAsRead(messageId) {
  const { token: WHATSAPP_TOKEN, phoneId: WHATSAPP_PHONE_ID, graphBaseUrl } = getWhatsAppConfig();
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_ID || !messageId) return;

  try {
    await axios.post(
      `${graphBaseUrl}/${WHATSAPP_PHONE_ID}/messages`,
      {
        messaging_product: "whatsapp",
        status: "read",
        message_id: messageId
      },
      {
        headers: {
          'Authorization': `Bearer ${WHATSAPP_TOKEN}`,
          'Content-Type': 'application/json'
        }
      }
    );
  } catch (error) {
    console.error('[WhatsApp] Failed to mark as read:', error.response?.data || error.message);
  }
}

/**
 * Download WhatsApp Media and upload to Firebase Storage
 */
async function downloadWhatsAppMedia(mediaId) {
  const { token: WHATSAPP_TOKEN, graphBaseUrl } = getWhatsAppConfig();
  if (!WHATSAPP_TOKEN) {
    console.warn('[WhatsApp] Cannot download media: WHATSAPP_ACCESS_TOKEN missing in .env.');
    return null;
  }
  try {
    const res = await axios.get(`${graphBaseUrl}/${mediaId}`, {
      headers: { 'Authorization': `Bearer ${WHATSAPP_TOKEN}` }
    });
    const mediaUrl = res.data.url;
    let mimeType = res.data.mime_type || 'audio/ogg';
    // Clean mimeType for AI model (strip codecs parameter if present, e.g. "audio/ogg; codecs=opus" -> "audio/ogg")
    const cleanMimeType = mimeType.split(';')[0].trim();
    
    const mediaRes = await axios.get(mediaUrl, {
      responseType: 'arraybuffer',
      headers: { 'Authorization': `Bearer ${WHATSAPP_TOKEN}` }
    });
    
    const audioBuffer = Buffer.from(mediaRes.data);
    const base64Audio = audioBuffer.toString('base64');

    // Attempt Firebase Storage upload in background or try/catch so storage failure never breaks AI understanding
    let publicUrl = null;
    try {
      const ext = cleanMimeType.split('/')[1] || 'ogg';
      const filename = `whatsapp_media/${Date.now()}-${mediaId}.${ext}`;
      const fileUpload = bucket.file(filename);

      await fileUpload.save(audioBuffer, {
        contentType: cleanMimeType,
        public: true,
        metadata: {
          firebaseStorageDownloadTokens: Date.now()
        }
      });

      try {
        await fileUpload.makePublic();
        publicUrl = `https://storage.googleapis.com/${bucket.name}/${filename}`;
      } catch (e) {
        publicUrl = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(filename)}?alt=media`;
      }
    } catch (storageErr) {
      console.warn("[WhatsApp] Firebase storage upload skipped or failed (audio buffer preserved for AI):", storageErr.message);
    }
    
    return { 
      publicUrl: publicUrl || "", 
      mimeType: cleanMimeType, 
      base64: base64Audio 
    };
  } catch (error) {
    console.error("[WhatsApp] Failed to download media from Meta:", error.message);
    return null;
  }
}

/**
 * Process an incoming WhatsApp message.
 */
async function resolveCampaignAndProfileForIncoming({ referralData, incomingMessage, lead }) {
  let matchedCampaign = null;
  try {
    const campsSnap = await db.collection('ad_campaigns').get();
    const campaigns = campsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    const adId = referralData?.source_id ? String(referralData.source_id) : '';
    const refHeadline = String(referralData?.headline || '').trim().toLowerCase();
    const refBody = String(referralData?.body || '').trim().toLowerCase();
    const msgLower = String(incomingMessage || '').trim().toLowerCase();

    if (adId) {
      matchedCampaign = campaigns.find(c => String(c.meta_ad_id || '') === adId) || null;
    }
    if (!matchedCampaign && lead?.campaign_id) {
      matchedCampaign = campaigns.find(c => c.id === lead.campaign_id || String(c.meta_campaign_id || '') === String(lead.campaign_id)) || null;
    }
    if (!matchedCampaign && msgLower) {
      matchedCampaign = campaigns.find(c => {
        const pre = String(c.prefilledMessage || '').trim().toLowerCase();
        return pre && pre.length >= 10 && (msgLower === pre || msgLower.includes(pre) || pre.includes(msgLower));
      }) || null;
    }
    if (!matchedCampaign && (refHeadline || refBody)) {
      matchedCampaign = campaigns.find(c => {
        const h = String(c.headline || '').trim().toLowerCase();
        const n = String(c.name || '').trim().toLowerCase();
        return (h && refHeadline && (refHeadline.includes(h) || h.includes(refHeadline))) ||
               (n && refHeadline && refHeadline.includes(n));
      }) || null;
    }
  } catch (e) {
    console.warn('[WhatsApp] Campaign match lookup skipped:', e.message);
  }

  const combinedText = [
    matchedCampaign?.leadType && matchedCampaign.leadType !== 'AUTO' ? matchedCampaign.leadType : '',
    matchedCampaign?.name || '',
    matchedCampaign?.headline || '',
    matchedCampaign?.welcomeMessage || '',
    referralData?.headline || '',
    referralData?.body || '',
    incomingMessage || '',
    lead?.ad_headline || ''
  ].join(' ').toLowerCase();

  let leadType = (lead?.lead_type && ['DISTRIBUTOR', 'CLIENT'].includes(String(lead.lead_type).toUpperCase()))
    ? String(lead.lead_type).toUpperCase()
    : '';
  if (matchedCampaign?.leadType && ['DISTRIBUTOR', 'CLIENT'].includes(String(matchedCampaign.leadType).toUpperCase())) {
    leadType = String(matchedCampaign.leadType).toUpperCase();
  } else if (!leadType) {
    if (/\b(distributor|distributorship|dealer|dealership|franchise|reseller)\b/i.test(combinedText)) {
      leadType = 'DISTRIBUTOR';
    } else if (referralData || matchedCampaign || /\b(clinic|hospital|patient|therapy|offer|price|demo|client)\b/i.test(combinedText)) {
      leadType = 'CLIENT';
    }
  }

  const hasManualOverride = Boolean(lead && lead.ai_profile_manual === true && lead.ai_profile_id);
  let targetProfile = null;
  if (hasManualOverride) {
    targetProfile = getProfile(lead.ai_profile_id) || null;
  }
  if (!targetProfile && matchedCampaign?.aiProfileId) {
    targetProfile = getProfile(matchedCampaign.aiProfileId);
  }
  if (!targetProfile && lead?.ai_profile_id) {
    targetProfile = getProfile(lead.ai_profile_id);
  }
  if (!targetProfile && leadType === 'DISTRIBUTOR') {
    const allProfs = listProfiles();
    const distProf = allProfs.find(p => /distributor|dealer|b2b/i.test(`${p.id} ${p.name} ${p.description || ''}`));
    if (distProf) targetProfile = getProfile(distProf.id);
  }
  if (!targetProfile) {
    targetProfile = getActiveProfile();
  }
  const profile = targetProfile;

  const campaignContext = (matchedCampaign || referralData || leadType)
    ? {
        campaignName: matchedCampaign?.name || '',
        leadType: leadType || '',
        welcomeMessage: matchedCampaign?.welcomeMessage || lead?.campaign_welcome_message || '',
        adHeadline: referralData?.headline || matchedCampaign?.headline || lead?.ad_headline || ''
      }
    : null;

  return { profile, leadType, matchedCampaign, campaignContext };
}

async function processIncomingWhatsApp(phoneNumber, customerName, msgObject, messageId) {
  let incomingMessage = "";
  let audioData = null;
  
  if (msgObject.type === 'text') {
    incomingMessage = msgObject.text.body;
  } else if (msgObject.type === 'button') {
    incomingMessage = msgObject.button.text;
  } else if (msgObject.type === 'interactive') {
    if (msgObject.interactive.type === 'button_reply') {
        incomingMessage = msgObject.interactive.button_reply.title;
    } else if (msgObject.interactive.type === 'list_reply') {
        incomingMessage = msgObject.interactive.list_reply.title;
    } else {
        incomingMessage = "[Interactive Message]";
    }
  } else if (msgObject.type === 'audio') {
    console.log(`[WhatsApp] Downloading audio message...`);
    const media = await downloadWhatsAppMedia(msgObject.audio.id);
    if (media) {
      incomingMessage = `[Voice Message] ${media.publicUrl}`;
      audioData = media;
    } else {
      incomingMessage = "[Voice Message - Failed to download]";
    }
  }

  let referralData = null;
  if (msgObject.referral) {
    // Click-to-WhatsApp Ads attribution payload from Meta
    referralData = {
      source_type: msgObject.referral.source_type, // 'ad'
      source_id: msgObject.referral.source_id,     // Meta Ad ID
      source_url: msgObject.referral.source_url,   // Ad URL
      headline: msgObject.referral.headline,       // Ad Headline
      body: msgObject.referral.body,               // Ad Body
      media_type: msgObject.referral.media_type
    };
    console.log(`[WhatsApp CTWA] Incoming message initiated from Meta Ad:`, referralData);
  }

  let lead = null;
  let formattedHistory = [];

  // 1. Try finding or creating lead in Firestore (with fallback if database is offline)
  try {
    const leadsRef = db.collection('leads');
    const existingLeadSnap = await leadsRef.where('phone_number', '==', phoneNumber).limit(1).get();

    if (existingLeadSnap.empty) {
      const initialScore = referralData ? 55 : 15;
      const initialTier = getScoreTier(initialScore);
      const newLeadData = {
        phone_number: phoneNumber,
        customer_name: !isGenericLeadName(customerName) ? String(customerName).trim() : 'Unknown User',
        lead_score: initialScore,
        score_tier: initialTier,
        lead_status: initialTier,
        source: referralData ? 'META_CTWA_AD' : 'ORGANIC_WHATSAPP',
        ad_id: referralData ? referralData.source_id : null,
        ad_headline: referralData ? referralData.headline : null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      const newLeadRef = await leadsRef.add(newLeadData);
      lead = { id: newLeadRef.id, ...newLeadData };
      console.log(`[WhatsApp] Created new lead: ${lead.id} (score=${initialScore}, tier=${initialTier})`);
    } else {
      const leadDoc = existingLeadSnap.docs[0];
      lead = { id: leadDoc.id, ...leadDoc.data() };
      console.log(`[WhatsApp] Found existing lead: ${lead.id} (score=${resolveLegacyScore(lead)})`);

      if (referralData && !lead.ad_id) {
        await leadDoc.ref.update({
          ad_id: referralData.source_id,
          ad_headline: referralData.headline,
          source: 'META_CTWA_AD',
          updated_at: new Date().toISOString()
        });
      }
    }

    // Check permanent SPAM status or human handoff
    if (lead && (lead.is_spam || lead.lead_status === 'SPAM')) {
      console.log(`[WhatsApp] Lead ${phoneNumber} is marked as SPAM. AI auto-reply paused.`);
      await db.collection('conversations').add({
        lead_id: lead.id,
        sender: 'customer',
        message: incomingMessage,
        timestamp: new Date().toISOString()
      }).catch(() => {});
      return;
    }

    // 1-Minute Flood / Spam Detection (10+ messages in 60 seconds)
    const nowMs = Date.now();
    const recentTs = (incomingTimestampsByPhone.get(phoneNumber) || []).filter(t => nowMs - t < SPAM_WINDOW_MS);
    recentTs.push(nowMs);
    incomingTimestampsByPhone.set(phoneNumber, recentTs);

    if (recentTs.length >= SPAM_THRESHOLD) {
      console.warn(`[WhatsApp SPAM] ${phoneNumber} sent ${recentTs.length} messages in 1 minute. Marking as SPAM & pausing AI.`);
      if (lead) {
        await db.collection('leads').doc(lead.id).update({
          lead_status: 'SPAM',
          is_spam: true,
          human_needed: true,
          spam_detected_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }).catch(() => {});
        await db.collection('conversations').add({
          lead_id: lead.id,
          sender: 'system',
          message: 'AI_PAUSED',
          timestamp: new Date().toISOString()
        }).catch(() => {});
      }
      return;
    }

    // Check human handoff and pause logic
    if (lead && lead.human_needed && lead.assigned_agent) {
      console.log(`[WhatsApp] Human agent is explicitly assigned. AI skipping automatic response.`);
      await db.collection('conversations').add({
        lead_id: lead.id,
        sender: 'customer',
        message: incomingMessage,
        timestamp: new Date().toISOString()
      }).catch(() => {});
      return;
    }

    // Save incoming message, update lead metadata, and fetch conversation history in parallel (saves 2 Firestore RTTs)
    if (lead) {
      const msgTimestamp = new Date().toISOString();
      const customerMsgDoc = {
        lead_id: lead.id,
        sender: 'customer',
        message: incomingMessage,
        timestamp: msgTimestamp
      };

      const leadDocRef = db.collection('leads').doc(lead.id);
      const currentUnread = Number(lead.unread_count || 0);
      const baselineScore = resolveLegacyScore(lead);
      const baselineTier = getScoreTier(baselineScore);
      const routing = await resolveCampaignAndProfileForIncoming({ referralData, incomingMessage, lead });
      const leadUpdates = {
        unread_count: currentUnread + 1,
        last_message: incomingMessage.startsWith('[Voice Message]') ? '🎤 Voice Note' : (incomingMessage.length > 50 ? incomingMessage.substring(0, 50) + '...' : incomingMessage),
        last_message_sender: 'customer',
        updated_at: msgTimestamp
      };
      if (routing.leadType) {
        leadUpdates.lead_type = routing.leadType;
        lead.lead_type = routing.leadType;
      }
      if (routing.profile?.id) {
        leadUpdates.ai_profile_id = routing.profile.id;
        lead.ai_profile_id = routing.profile.id;
      }
      if (routing.matchedCampaign?.id) {
        leadUpdates.campaign_id = routing.matchedCampaign.meta_campaign_id || routing.matchedCampaign.id;
        lead.campaign_id = leadUpdates.campaign_id;
        if (routing.matchedCampaign.welcomeMessage) {
          leadUpdates.campaign_welcome_message = routing.matchedCampaign.welcomeMessage;
          lead.campaign_welcome_message = routing.matchedCampaign.welcomeMessage;
        }
      }
      if (isGenericLeadName(lead.customer_name) && !isGenericLeadName(customerName)) {
        leadUpdates.customer_name = String(customerName).trim();
        lead.customer_name = leadUpdates.customer_name;
      }
      if (lead.lead_score === undefined || lead.lead_score === null || !Number.isFinite(Number(lead.lead_score))) {
        leadUpdates.lead_score = baselineScore;
        lead.lead_score = baselineScore;
      }
      if (!lead.score_tier || lead.lead_status === 'BROADCAST' || ['HOT', 'WARM', 'COLD', 'UNQUALIFIED'].includes(String(lead.lead_status || '').toUpperCase())) {
        leadUpdates.score_tier = baselineTier;
        leadUpdates.lead_status = baselineTier;
        lead.score_tier = baselineTier;
        lead.lead_status = baselineTier;
      }

      let chronologicalHistory = [];
      const [, , historySnap] = await Promise.all([
        db.collection('conversations').add(customerMsgDoc).catch((insertErr) => {
          console.error('[WhatsApp] Failed to save customer message:', insertErr);
        }),
        leadDocRef.update(leadUpdates).then(() => {
          lead.unread_count = currentUnread + 1;
        }).catch((leadUpErr) => {
          console.error('[WhatsApp] Failed to update lead unread status:', leadUpErr);
        }),
        db.collection('conversations').where('lead_id', '==', lead.id).get().catch((convErr) => {
          console.warn('[WhatsApp] Failed to fetch conversation history:', convErr.message);
          return null;
        })
      ]);

      if (historySnap && !historySnap.empty) {
        const allMsgs = historySnap.docs.map(doc => doc.data());
        allMsgs.sort((a, b) => new Date(a.timestamp || 0) - new Date(b.timestamp || 0));
        // Ensure current incoming message is at the end even if concurrent read ran before add committed
        const last = allMsgs[allMsgs.length - 1];
        if (!last || last.sender !== 'customer' || last.message !== incomingMessage || Math.abs(new Date(last.timestamp || 0) - new Date(msgTimestamp)) > 2000) {
          allMsgs.push(customerMsgDoc);
        }
        chronologicalHistory = allMsgs.slice(-20);
      } else {
        chronologicalHistory = [customerMsgDoc];
      }

      if (chronologicalHistory.length > 0) {
        
        // Anti-spam / deduplication: if the user sends the exact same message back-to-back within 5 minutes, ignore it.
        const userMessagesOnly = chronologicalHistory.filter(r => r.sender === 'customer');
        if (userMessagesOnly.length >= 2) {
          const currentMsgObj = userMessagesOnly[userMessagesOnly.length - 1];
          const prevMsgObj = userMessagesOnly[userMessagesOnly.length - 2];
          
          const currentMsg = currentMsgObj.message.trim().toLowerCase();
          const prevMsg = prevMsgObj.message.trim().toLowerCase();
          
          if (currentMsg === prevMsg) {
            const timeDiff = new Date(currentMsgObj.timestamp) - new Date(prevMsgObj.timestamp);
            const fiveMinutes = 5 * 60 * 1000;
            
            if (timeDiff < fiveMinutes) {
              console.log(`[WhatsApp] Ignoring consecutive duplicate message from user within 5 mins: "${currentMsg}"`);
              return; // Skip generating an AI response to prevent repeating the bot
            }
          }
        }

        // --- NEW: 10-Minute AI Pause Logic ---
        // Find the last admin interaction (admin message, 'AI_PAUSED', or 'AI_RESUMED')
        const humanInterventions = chronologicalHistory.filter(r => 
          r.sender === 'admin' || (r.sender === 'system' && (r.message === 'AI_PAUSED' || r.message === 'AI_RESUMED'))
        );
        let aiIsPaused = false;
        
        if (humanInterventions.length > 0) {
          const lastIntervention = humanInterventions[humanInterventions.length - 1];
          if (lastIntervention.message !== 'AI_RESUMED') {
            const timeSinceIntervention = new Date() - new Date(lastIntervention.timestamp);
            const tenMinutes = 10 * 60 * 1000;
            
            if (timeSinceIntervention < tenMinutes) {
              aiIsPaused = true;
              console.log(`[WhatsApp] AI is PAUSED. Human agent was active ${Math.round(timeSinceIntervention/1000)} seconds ago. Skipping response.`);
            }
          } else {
            console.log(`[WhatsApp] AI was manually RESUMED. Responding normally.`);
          }
        }
        
        if (aiIsPaused) {
           return; // Stop here, do not generate AI response
        }

        formattedHistory = chronologicalHistory.slice(0, -1).map(row => ({
          role: row.sender === 'customer' ? 'user' : 'model',
          text: row.message
        }));
      }
    }
  } catch (dbErr) {
    console.error('[WhatsApp] Firebase DB Error:', dbErr);
    console.warn('[WhatsApp] Proceeding with AI response using local knowledge base.');
  }

  if (messageId) {
    // Non-blocking read receipt so AI reply starts immediately
    markMessageAsRead(messageId).catch(() => {});
  }

  // Resolve campaign-specific AI training profile (falls back to active AI profile)
  const resolvedRouting = await resolveCampaignAndProfileForIncoming({ referralData, incomingMessage, lead });
  const activeProfile = resolvedRouting.profile || getActiveProfile();
  if (!activeProfile) {
    console.log(`[WhatsApp] All AI training profiles are currently PAUSED. Skipping AI auto-reply for ${phoneNumber}.`);
    return;
  }

  // Instant personalized greeting for simple greetings (hi, hello, hey, hlo, good morning, etc.)
  const cleanGreetingMsg = incomingMessage.trim().toLowerCase().replace(/[!.,?]+$/g, '').trim();
  const timeGreetingMatch = cleanGreetingMsg.match(/^(good morning|good afternoon|good evening|good night|gm)$/i);
  const simpleGreetingMatch = /^(hi+|hello+|hey+|hlo+|hai+|helo+|hellow+)$/i.test(cleanGreetingMsg);

  if (timeGreetingMatch || simpleGreetingMatch) {
    const strippedName = (customerName || '')
      .replace(/[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{2300}-\u{23FF}]/gu, '')
      .trim();

    const isActualName = strippedName &&
      !/^(unknown|customer|user|whatsapp customer)$/i.test(strippedName) &&
      !/^\+?\d{6,15}$/.test(strippedName);

    const displayName = isActualName ? strippedName : 'there';
    const brandName = activeProfile.businessName || envManager.getEnv('COMPANY_NAME') || activeProfile.name || 'our team';

    let greetingPrefix = 'Hi';
    if (timeGreetingMatch) {
      const raw = timeGreetingMatch[1].toLowerCase();
      if (raw === 'gm' || raw === 'good morning') greetingPrefix = 'Good morning';
      else if (raw === 'good afternoon') greetingPrefix = 'Good afternoon';
      else if (raw === 'good evening') greetingPrefix = 'Good evening';
      else if (raw === 'good night') greetingPrefix = 'Good night';
    }

    // 15-minute greeting cooldown check
    const nowMs = Date.now();
    const prevGreeting = recentGreetingStateByPhone.get(phoneNumber);
    const withinCooldown = prevGreeting && (nowMs - prevGreeting.lastGreetingAt < GREETING_COOLDOWN_MS);

    let instantReply = '';
    if (withinCooldown) {
      if (timeGreetingMatch && !prevGreeting.sentTimeGreeting) {
        // Customer sent hi/hello earlier, now sent Good morning/etc. -> reply ONLY the time greeting
        instantReply = `${greetingPrefix} ${displayName}!`;
        prevGreeting.sentTimeGreeting = true;
      } else {
        console.log(`[WhatsApp] Ignoring extra greeting from ${phoneNumber} (15-min cooldown active).`);
        return;
      }
    } else {
      instantReply = `${greetingPrefix} ${displayName}! Welcome to ${brandName}.`;
      recentGreetingStateByPhone.set(phoneNumber, {
        lastGreetingAt: nowMs,
        sentTimeGreeting: Boolean(timeGreetingMatch)
      });
    }

    const wamid = await sendWhatsAppMessage(phoneNumber, instantReply);

    if (lead) {
      await db.collection('conversations').add({
        lead_id: lead.id,
        sender: 'ai',
        message: instantReply,
        wamid: wamid || null,
        timestamp: new Date().toISOString()
      }).catch(() => {});
    }
    return;
  }

  // 2. RAG Search (only use autorickshaw knowledge.md if autorickshaw profile is active)
  let context = '';
  if (activeProfile.id === 'autorickshaw_ads') {
    console.log(`[WhatsApp] Searching company knowledge base...`);
    context = await searchOqulixKnowledge(incomingMessage);
  }

  // 3. Gemini AI Response & Lead Qualification (with full conversation memory & campaign-specific AI profile)
  console.log(`[WhatsApp] Generating AI response using profile "${activeProfile.name}" (leadType=${resolvedRouting.leadType || 'AUTO'})...`);
  const aiResult = await generateWhatsAppResponse(
    incomingMessage,
    context,
    formattedHistory,
    audioData,
    lead,
    activeProfile,
    resolvedRouting.campaignContext
  );
  
  const responseText = aiResult.response_text;
  const leadData = aiResult.lead_data || {};

  console.log(`[WhatsApp] AI Response: "${responseText}"`);
  console.log(`[WhatsApp] Extracted Lead Data:`, leadData);

  // 4. Send response back to customer on WhatsApp
  let wamid = null;
  if (responseText && responseText.trim().length > 0) {
    wamid = await sendWhatsAppMessage(phoneNumber, responseText);
  } else {
    console.log(`[WhatsApp] AI Response was empty. Skipping sending to WhatsApp.`);
  }

  // 4b. Automatically send sample photos ONLY if active profile enables sample photos (ONLY ONCE per customer)
  const effectiveScore = leadData.lead_score !== undefined
    ? normalizeLeadScore(leadData.lead_score, resolveLegacyScore(lead))
    : resolveLegacyScore(lead);
  const alreadySent = photosSentNumbers.has(phoneNumber) || (lead && lead.samples_sent);
  const wantsPhotos = activeProfile.sendSamplePhotos && (leadData.send_sample_photos || effectiveScore >= 75) && !alreadySent;

  if (wantsPhotos) {
    // Mark immediately to prevent duplicate runs
    photosSentNumbers.add(phoneNumber);
    if (lead) {
      lead.samples_sent = true;
      db.collection('leads').doc(lead.id).update({ samples_sent: true }).catch(() => {});
    }

    try {
      const baseUrl = envManager.getEnv('RENDER_EXTERNAL_URL') || envManager.getEnv('BASE_URL') || detectedBaseUrl;
      let sampleImages = [];
      if (Array.isArray(activeProfile.sampleImages) && activeProfile.sampleImages.length > 0) {
        sampleImages = activeProfile.sampleImages
          .map(img => img.startsWith('http') ? img : (baseUrl ? `${baseUrl}${img}` : ''))
          .filter(Boolean);
      } else if (!baseUrl) {
        console.warn('[WhatsApp] Skipping relative sample photos: set BASE_URL in .env to enable public image links.');
      }

      if (sampleImages.length > 0) {
        console.log(`[WhatsApp] Automatically sending ${sampleImages.length} sample photo(s) to ${phoneNumber} (first and only time)...`);
        for (const imgUrl of sampleImages) {
          await sendWhatsAppMedia(phoneNumber, 'image', imgUrl);
          await new Promise(res => setTimeout(res, 800)); // slight pause between photos
        }
      }
    } catch (mediaErr) {
      console.warn('[WhatsApp] Error auto-sending sample images:', mediaErr.message);
    }
  }

  // 5. Save AI response and update lead in DB (if DB available)
  if (lead && responseText && responseText.trim().length > 0) {
    try {
      await db.collection('conversations').add({
        lead_id: lead.id,
        sender: 'ai',
        message: responseText,
        wamid: wamid || null,
        timestamp: new Date().toISOString()
      });

      const updates = {
        ai_profile_id: activeProfile.id,
        ai_profile_name: activeProfile.name
      };
      if (leadData.customer_name && !isGenericLeadName(leadData.customer_name) && isGenericLeadName(lead.customer_name)) {
        updates.customer_name = String(leadData.customer_name).trim();
      }
      if (leadData.business_type) updates.business_type = leadData.business_type;
      if (leadData.service_required) updates.service_required = leadData.service_required;
      if (leadData.requirements) updates.requirements = leadData.requirements;
      if (leadData.budget) updates.budget = leadData.budget;
      if (leadData.timeline) updates.timeline = leadData.timeline;
      if (leadData.urgency) updates.urgency = leadData.urgency;

      const computedScore = leadData.lead_score !== undefined
        ? normalizeLeadScore(leadData.lead_score, resolveLegacyScore(lead))
        : resolveLegacyScore(lead);
      const computedTier = getScoreTier(computedScore);
      updates.lead_score = computedScore;
      updates.score_tier = computedTier;
      updates.lead_status = computedTier;
      
      let newlyHigh = false;
      if (leadData.human_needed || computedScore >= 75) {
        updates.human_needed = true;
        if (!lead.sales_team_notified) {
          updates.sales_team_notified = true;
          newlyHigh = true;
        }
      }

      if (Object.keys(updates).length > 0) {
        updates.updated_at = new Date().toISOString();
        await db.collection('leads').doc(lead.id).update(updates);
      }

      if (newlyHigh) {
        notifySalesTeam({ ...lead, ...updates }, incomingMessage);
      }
    } catch (err) {
      console.warn('[WhatsApp] Could not log interaction to Firebase:', err.message);
    }
  }
}

/**
 * Notifies the sales team about a High Score (75+) or immediate-contact lead.
 */
function notifySalesTeam(leadData, lastMessage) {
  console.log(`\n=========================================`);
  console.log(`⭐ HIGH SCORE LEAD (${leadData.lead_score || 0}/100) ⭐`);
  console.log(`=========================================`);
  console.log(`Name: ${leadData.customer_name || 'Unknown'}`);
  console.log(`Phone: ${leadData.phone_number}`);
  console.log(`Business: ${leadData.business_type || 'Unknown'}`);
  console.log(`Service: ${leadData.service_required || 'Unknown'}`);
  console.log(`Timeline: ${leadData.timeline || 'Unknown'}`);
  console.log(`Urgency: ${leadData.urgency || 'UNKNOWN'}`);
  console.log(`Lead Score: ${leadData.lead_score || 0}/100`);
  console.log(`\nCustomer message:`);
  console.log(`"${lastMessage}"`);
  console.log(`\n⚡ Recommended action: Contact immediately.`);
  console.log(`=========================================\n`);

  // Skip dispatching if a verified payment alert already triggered on this message
  if (leadData.payment_verified === true) {
    return;
  }

  const scoreVal = normalizeLeadScore(leadData.lead_score, 0);
  const scoreTier = leadData.score_tier || getScoreTier(scoreVal);
  const customerName = leadData.customer_name || 'Unknown Customer';
  const detailsLines = [
    `Phone: ${leadData.phone_number || 'N/A'}`,
    `Score: ${scoreVal}/100 (${scoreTier})`,
    leadData.business_type ? `Business: ${leadData.business_type}` : '',
    leadData.service_required ? `Interest: ${leadData.service_required}` : '',
    leadData.budget ? `Budget: ${leadData.budget}` : '',
    leadData.timeline ? `Timeline: ${leadData.timeline}` : '',
    lastMessage ? `Message: "${String(lastMessage).slice(0, 300)}"` : ''
  ].filter(Boolean).join('\n');

  sendSystemAlert({
    category: 'SALES',
    subType: 'LEAD',
    title: '📞 Customer Needs Immediate Contact!',
    message: `${customerName} (${leadData.phone_number || 'No phone'}) is ready for immediate follow-up (${scoreVal}/100 · ${scoreTier}).`,
    details: detailsLines,
    dedupeKeyOverride: 'SALES:LEAD:' + (leadData.id || leadData.phone_number)
  }).catch((err) => {
    console.warn('[WhatsApp] Sales immediate-contact alert failed:', err.message);
  });
}

module.exports = {
  processIncomingWhatsApp,
  sendWhatsAppMessage,
  sendWhatsAppMedia,
  uploadBufferMediaToMeta,
  resolveLocalPublicFile,
  recallWhatsAppMessage,
  getWhatsAppConfig,
  setDetectedBaseUrl
};
