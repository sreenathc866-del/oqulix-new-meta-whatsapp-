const envManager = require('./src/config/env-manager');
envManager.startEnvWatcher();
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const WebSocket = require('ws');
const { URL } = require('url');
const { transcribeAudio } = require('./src/services/elevenlabs-stt');
const { processUserAudio, processUserText } = require('./src/services/voice-pipeline');
const { processIncomingWhatsApp, getWhatsAppConfig, setDetectedBaseUrl } = require('./src/services/whatsapp-handler');
const { db, bucket, getFirebaseStatus, onFirebaseReinit, reinitializeFirebase } = require('./src/services/firebase');
const { getGeminiStatus } = require('./src/ai/gemini-client');
const axios = require('axios');
const crypto = require('crypto');
const alertNotifier = require('./src/services/alert-notifier');
const aiProfilesService = require('./src/services/ai-profiles');
const bulkBroadcast = require('./src/services/bulk-broadcast');
const metaTemplates = require('./src/services/meta-templates');

// ============================================
// One-Way Cryptographic PIN Authentication (with Firebase Persistence & OTP Reset)
// ============================================
// Default Salt and Hash for initial setup
const DEFAULT_SALT = '23d9340ac214cf89991987abc23d0f91';
const DEFAULT_HASH = '95f1664c534bd9271b39fefb60de18a53cb40f498fb86fb921a46f852c9a6e48';
const EPHEMERAL_FALLBACK_JWT_SECRET = crypto.randomBytes(32).toString('hex');

function getJwtSecret() {
  return envManager.getEnv('JWT_SECRET') || EPHEMERAL_FALLBACK_JWT_SECRET;
}

let dynamicPinSalt = null;
let dynamicPinHash = null;
let pinLoadedFromDb = false;

async function ensurePinLoaded() {
  if (pinLoadedFromDb) return;
  try {
    const doc = await db.collection('ai_settings').doc('security').get();
    if (doc.exists) {
      const data = doc.data();
      if (data.pinSalt && data.pinHash) {
        dynamicPinSalt = String(data.pinSalt);
        dynamicPinHash = String(data.pinHash).toLowerCase().trim();
        console.log('[Security] Loaded custom Admin PIN hash from Firestore.');
      }
    }
    pinLoadedFromDb = true;
  } catch (err) {
    console.warn('[Security] Firestore PIN load skipped:', err.message);
  }
}
ensurePinLoaded().catch(() => {});

onFirebaseReinit(() => {
  pinLoadedFromDb = false;
  dynamicPinSalt = null;
  dynamicPinHash = null;
  activePinResetOtp = null;
  ensurePinLoaded().catch(() => {});
});

envManager.onEnvChange((event) => {
  if (event.hasAny(['ADMIN_PIN_SALT', 'ADMIN_PIN_HASH']) || event.fileExists === false) {
    dynamicPinSalt = null;
    dynamicPinHash = null;
    pinLoadedFromDb = true; // Respect direct .env PIN update immediately
    console.log('[Security] Admin PIN credentials refreshed from .env.');
  }
  if (event.hasAny(['JWT_SECRET']) || event.fileExists === false) {
    activePinResetOtp = null;
    console.log('[Security] JWT_SECRET updated from .env -> previous sessions invalidated.');
  }
});

function getPinSalt() {
  return dynamicPinSalt || envManager.getEnv('ADMIN_PIN_SALT') || DEFAULT_SALT;
}

function getExpectedHash() {
  return (dynamicPinHash || envManager.getEnv('ADMIN_PIN_HASH') || DEFAULT_HASH).toLowerCase().trim();
}

function hashPin(pin, salt) {
  return crypto.createHmac('sha256', salt).update(String(pin)).digest('hex');
}

function verifyPinValue(pin) {
  const inputHash = hashPin(String(pin || '').trim(), getPinSalt());
  const expectedHash = getExpectedHash();
  const inputBuf = Buffer.from(inputHash);
  const expectedBuf = Buffer.from(expectedHash);
  return inputBuf.length === expectedBuf.length && crypto.timingSafeEqual(inputBuf, expectedBuf);
}

async function saveNewAdminPin(newPin) {
  const cleanPin = String(newPin || '').trim();
  if (!/^\d{6}$/.test(cleanPin)) {
    throw new Error('New PIN must be exactly 6 digits.');
  }
  const newSalt = crypto.randomBytes(16).toString('hex');
  const newHash = hashPin(cleanPin, newSalt);
  await db.collection('ai_settings').doc('security').set({
    pinSalt: newSalt,
    pinHash: newHash,
    updatedAt: new Date().toISOString()
  }, { merge: true });
  dynamicPinSalt = newSalt;
  dynamicPinHash = newHash;
  pinLoadedFromDb = true;
}

// Active Forgot-PIN OTP State (10-minute TTL, max 5 tries, 45s resend cooldown)
let activePinResetOtp = null; // { otpHash, expiresAt, attempts, requestedAt }
const otpRequestCooldowns = new Map();

function hashOtp(otp) {
  return crypto.createHash('sha256').update(`${String(otp).trim()}:${getJwtSecret()}`).digest('hex');
}

// In-Memory Brute-Force Rate Limiter (Lockout after 5 wrong attempts for 15 minutes)
const failedAttempts = new Map(); // ip -> { count, lockedUntil }

function checkRateLimit(ip) {
  const record = failedAttempts.get(ip);
  if (!record) return { allowed: true };
  if (record.lockedUntil && Date.now() < record.lockedUntil) {
    const remainingSeconds = Math.ceil((record.lockedUntil - Date.now()) / 1000);
    return { allowed: false, remainingSeconds };
  }
  if (record.lockedUntil && Date.now() >= record.lockedUntil) {
    failedAttempts.delete(ip);
    return { allowed: true };
  }
  return { allowed: true };
}

function recordFailedAttempt(ip) {
  const record = failedAttempts.get(ip) || { count: 0, lockedUntil: null };
  record.count += 1;
  if (record.count >= 5) {
    record.lockedUntil = Date.now() + 15 * 60 * 1000; // 15-minute lockout
  }
  failedAttempts.set(ip, record);
  return record;
}

function clearFailedAttempts(ip) {
  failedAttempts.delete(ip);
}

// Generate signed authentication session token (HMAC-SHA256 based)
function createSessionToken() {
  const expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000; // 30 days session
  const payload = `admin:${expiresAt}`;
  const signature = crypto.createHmac('sha256', getJwtSecret()).update(payload).digest('hex');
  return `${Buffer.from(payload).toString('base64')}.${signature}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  
  try {
    const payload = Buffer.from(parts[0], 'base64').toString('utf8');
    const signature = parts[1];
    const expectedSig = crypto.createHmac('sha256', getJwtSecret()).update(payload).digest('hex');
    
    // Constant-time comparison to prevent timing attacks
    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSig))) {
      return false;
    }
    
    const [user, expiresAtStr] = payload.split(':');
    if (user !== 'admin') return false;
    const expiresAt = Number(expiresAtStr);
    if (!expiresAt || Date.now() > expiresAt) return false;
    
    return true;
  } catch (err) {
    return false;
  }
}

// Admin Authentication Middleware
function requireAdminAuth(req, res, next) {
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : (req.query.token || req.headers['x-admin-token']);
  
  if (verifySessionToken(token)) {
    return next();
  }
  return res.status(401).json({ error: 'Unauthorized: Invalid or expired Admin PIN session.' });
}
// ============================================

// --- In-Memory Cache for WhatsApp Webhook Deduplication ---
const processedMessages = new Set();
setInterval(() => {
  processedMessages.clear();
}, 60 * 60 * 1000); // Clear every hour
// --------------------------------------------------------

// --- In-Memory Queue for Sequential Processing per User ---
const userQueues = new Map();

async function processSequentially(phoneNumber, task) {
  if (!userQueues.has(phoneNumber)) {
    userQueues.set(phoneNumber, Promise.resolve());
  }
  
  const queue = userQueues.get(phoneNumber);
  const nextTask = queue.then(() => task()).catch(err => console.error(err));
  
  userQueues.set(phoneNumber, nextTask);
  
  nextTask.finally(() => {
    if (userQueues.get(phoneNumber) === nextTask) {
      userQueues.delete(phoneNumber);
    }
  });
}
// --------------------------------------------------------

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);

// WebSocket server for browser voice endpoints
const wssBrowser = new WebSocket.Server({ noServer: true });

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' })); // Plivo sends webhook data as URL encoded form data

// Keep .env synced on every request and detect public base URL dynamically (no hardcoded domain)
app.use((req, res, next) => {
  envManager.syncEnvIfChanged();
  const host = req.get('host');
  if (host && !/^localhost(?::|$)|^127\.0\.0\.1(?::|$)/i.test(host)) {
    setDetectedBaseUrl(`${req.protocol}://${host}`);
  }
  next();
});

// Lightweight keep-alive health check endpoint for cron-job.org / Uptime monitors
app.get('/health', (req, res) => {
  const brand = envManager.getEnv('COMPANY_NAME', 'WhatsApp CRM');
  res.status(200).send(`OK - ${brand} Server is Awake`);
});

// Public live branding endpoint (driven by COMPANY_NAME in .env, no secrets)
app.get('/api/branding', (req, res) => {
  envManager.syncEnvIfChanged();
  const activeProfile = aiProfilesService.getActiveProfile();
  const companyName = envManager.getEnv('COMPANY_NAME') || activeProfile?.businessName || 'WhatsApp CRM';
  res.json({
    companyName,
    websiteUrl: envManager.getEnv('COMPANY_WEBSITE_URL', '')
  });
});

// Zero-dependency Gzip compression for text/JSON/JS/CSS responses (> 1 KB)
const COMPRESSIBLE_CT_RE = /^(?:text\/|application\/(?:json|javascript|xml)|image\/svg\+xml)/i;
app.use((req, res, next) => {
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  if (!acceptEncoding.includes('gzip') || req.method === 'HEAD') return next();

  const origSend = res.send.bind(res);
  res.send = function (body) {
    if (res.headersSent || res.getHeader('Content-Encoding')) {
      return origSend(body);
    }
    const contentType = String(res.getHeader('Content-Type') || '');
    let buf = null;
    if (Buffer.isBuffer(body)) {
      buf = body;
    } else if (typeof body === 'string') {
      buf = Buffer.from(body);
    }
    if (!buf || buf.length < 1024 || (contentType && !COMPRESSIBLE_CT_RE.test(contentType))) {
      return origSend(body);
    }
    if (!contentType) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
    }
    zlib.gzip(buf, (err, compressed) => {
      if (err || res.headersSent) return origSend(body);
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', compressed.length);
      res.end(compressed);
    });
  };
  next();
});

// Fast in-memory gzip cache for static text assets (.html, .js, .css, .svg)
const staticGzipCache = new Map();
const GZIP_STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml'
};
const PUBLIC_DIR = path.resolve(__dirname, 'public');

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  if (!acceptEncoding.includes('gzip')) return next();

  const reqPath = req.path === '/' ? '/index.html' : (req.path.endsWith('/') ? `${req.path}index.html` : req.path);
  const ext = path.extname(reqPath).toLowerCase();
  const contentType = GZIP_STATIC_TYPES[ext];
  if (!contentType) return next();

  const fullPath = path.resolve(PUBLIC_DIR, `.${reqPath}`);
  if (!fullPath.startsWith(PUBLIC_DIR + path.sep)) return next();

  fs.stat(fullPath, (statErr, stat) => {
    if (statErr || !stat.isFile()) return next();
    const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
    const isVersioned = (ext === '.js' || ext === '.css') && req.originalUrl.includes('?v=');
    res.setHeader('Content-Type', contentType);
    res.setHeader('ETag', etag);
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Cache-Control', isVersioned ? 'public, max-age=86400' : 'no-cache');

    if (req.headers['if-none-match'] === etag) {
      return res.status(304).end();
    }

    const cached = staticGzipCache.get(fullPath);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', cached.gz.length);
      return req.method === 'HEAD' ? res.end() : res.end(cached.gz);
    }

    fs.readFile(fullPath, (readErr, raw) => {
      if (readErr) return next();
      zlib.gzip(raw, (gzErr, gz) => {
        if (gzErr) return next();
        staticGzipCache.set(fullPath, { mtimeMs: stat.mtimeMs, gz });
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Length', gz.length);
        return req.method === 'HEAD' ? res.end() : res.end(gz);
      });
    });
  });
});

app.use(express.static('public', {
    etag: true,
    lastModified: true,
    setHeaders: (res, filePath) => {
        const ext = path.extname(filePath).toLowerCase();
        const reqUrl = String(res.req?.originalUrl || '');
        if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.ico', '.woff2', '.woff'].includes(ext)) {
            res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
        } else if (['.js', '.css'].includes(ext) && reqUrl.includes('?v=')) {
            res.setHeader('Cache-Control', 'public, max-age=86400');
        } else {
            // Revalidate with ETag (instant 304 Not Modified when unchanged, fresh on deploy)
            res.setHeader('Cache-Control', 'no-cache');
        }
    }
}));
const upload = multer({ storage: multer.memoryStorage() });

// ============================================
// Browser WebSocket Connection Logic (/ws/voice)
// ============================================
wssBrowser.on('connection', (ws) => {
  console.log('New Browser WebSocket connection established.');
  
  // Session object for this browser connection
  const session = { conversationHistory: [] };

  ws.on('message', async (message) => {
    try {
      // Check if message is a JSON text message from the web client
      let textPayload = null;
      try {
        const msgString = message.toString();
        if (msgString.startsWith('{') && msgString.endsWith('}')) {
          const parsed = JSON.parse(msgString);
          if (parsed.type === 'text' && parsed.text) {
            textPayload = parsed.text;
          }
        }
      } catch (e) {}

      if (textPayload) {
        console.log(`\n=== Browser WebSocket: Received text ("${textPayload}") ===`);
        const audioBuffer = await processUserText(
          textPayload,
          session,
          (answer) => {
            ws.send(JSON.stringify({ type: 'answer', text: answer }));
          }
        );

        if (audioBuffer) {
          ws.send(audioBuffer);
          console.log(`[Browser WS] Audio answer sent to client.`);
        }
        console.log(`=====================================================\n`);
        return;
      }

      console.log(`\n=== Browser WebSocket: Received audio (${message.length} bytes) ===`);
      
      const audioBuffer = await processUserAudio(
        message, 
        'audio.webm',
        session,
        (transcription) => {
          ws.send(JSON.stringify({ type: 'transcription', text: transcription }));
        },
        (answer) => {
          ws.send(JSON.stringify({ type: 'answer', text: answer }));
        }
      );

      if (audioBuffer) {
        ws.send(audioBuffer);
        console.log(`[Browser WS] Audio sent to client.`);
      }
      
      console.log(`=====================================================\n`);
    } catch (error) {
      console.error('WebSocket Error processing message:', error);
      ws.send(JSON.stringify({ type: 'error', message: error.message }));
    }
  });

  ws.on('close', () => {
    console.log('Browser WebSocket connection closed.');
  });
});


// ============================================
// WhatsApp Webhook Endpoints
// ============================================

const adsRouter = require('./src/routes/ads');
const metaAdsService = require('./src/services/meta-ads');
const { getLeadDetails } = metaAdsService;

// Mount Meta Ads Integration API
app.use('/api/ads', adsRouter);

// Public Privacy Policy & Terms of Service for Meta Developer App Review
app.get('/privacy', (req, res) => {
  const company = envManager.getEnv('COMPANY_NAME', 'Our Company');
  res.send(`<!DOCTYPE html>
<html>
<head><title>Privacy Policy - ${company}</title><meta name="viewport" content="width=device-width, initial-scale=1.0"><style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:800px;margin:40px auto;padding:0 20px;line-height:1.6;color:#333}h1{color:#111}h2{color:#333;margin-top:30px}</style></head>
<body>
<h1>Privacy Policy</h1>
<p>Last updated: December 2026</p>
<p>At ${company}, we are committed to protecting your privacy. This Privacy Policy explains how our marketing and customer communication systems collect, use, and protect your information.</p>
<h2>1. Information We Collect</h2>
<p>When you contact us via WhatsApp or submit a form through our advertising campaigns, we collect: your name, contact phone number, and any inquiries regarding our products and services.</p>
<h2>2. How We Use Information</h2>
<p>We use the collected information solely to respond to your inquiries, provide customer support, and manage advertising campaigns authorized by you.</p>
<h2>3. Data Protection & Security</h2>
<p>We do not sell, rent, or trade your personal information with third parties. All communication data is stored securely in encrypted cloud infrastructure.</p>
<h2>4. Contact Us</h2>
<p>For any questions regarding this Privacy Policy or your personal data, please contact our administrative team.</p>
</body>
</html>`);
});

app.get('/terms', (req, res) => {
  const company = envManager.getEnv('COMPANY_NAME', 'Our Company');
  res.send(`<!DOCTYPE html>
<html>
<head><title>Terms of Service - ${company}</title><meta name="viewport" content="width=device-width, initial-scale=1.0"><style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:800px;margin:40px auto;padding:0 20px;line-height:1.6;color:#333}h1{color:#111}</style></head>
<body>
<h1>Terms of Service</h1>
<p>By using our services and communicating through our platforms, you agree to comply with and be bound by standard terms of use.</p>
</body>
</html>`);
});

// 1. Webhook Verification (Meta WhatsApp & Leads requirement)
function verifyWebhook(req, res) {
  const verify_token = envManager.getEnv('WHATSAPP_VERIFY_TOKEN') || envManager.getEnv('META_WEBHOOK_VERIFY_TOKEN');

  if (!verify_token) {
    console.warn('[Meta Webhook] Verification rejected: WHATSAPP_VERIFY_TOKEN / META_WEBHOOK_VERIFY_TOKEN not configured in .env.');
    return res.sendStatus(403);
  }

  let mode = req.query["hub.mode"];
  let token = req.query["hub.verify_token"];
  let challenge = req.query["hub.challenge"];

  if (mode && token) {
    if (mode === "subscribe" && token === verify_token) {
      console.log("[Meta Webhook] Webhook verified!");
      res.status(200).send(challenge);
    } else {
      console.warn('[Meta Webhook] Token mismatch.');
      res.sendStatus(403);
    }
  } else {
    res.status(400).send("Invalid verification request");
  }
}

app.get('/webhook', verifyWebhook);
app.get('/api/whatsapp/webhook', verifyWebhook);

// Also alias /api/meta/webhook for Facebook Page / Leadgen subscriptions
app.get('/api/meta/webhook', (req, res) => {
  const verify_token = envManager.getEnv('WHATSAPP_VERIFY_TOKEN') || envManager.getEnv('META_WEBHOOK_VERIFY_TOKEN');
  if (!verify_token) {
    return res.sendStatus(403);
  }
  if (req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === verify_token) {
    return res.status(200).send(req.query["hub.challenge"]);
  }
  return res.sendStatus(403);
});

// 2. Receive Incoming WhatsApp Messages & Meta Leadgen Webhooks
async function handleMetaWebhook(req, res) {
  try {
    const body = req.body;
    console.log("=== INCOMING META WEBHOOK ===");
    console.log(JSON.stringify(body, null, 2));

    // A. Meta Lead Generation (Page leadgen change event)
    if (body.object === 'page') {
      if (body.entry && Array.isArray(body.entry)) {
        for (const entry of body.entry) {
          if (entry.changes && Array.isArray(entry.changes)) {
            for (const change of entry.changes) {
              if (change.field === 'leadgen' && change.value) {
                const { leadgen_id, form_id, page_id, ad_id } = change.value;
                console.log(`[Meta LeadGen] Received new lead notification for lead ID: ${leadgen_id}`);

                // Process lead in background
                (async () => {
                  try {
                    const leadDetails = await getLeadDetails(leadgen_id);
                    if (leadDetails && leadDetails.field_data) {
                      let customerName = 'Lead Ad User';
                      let phoneNumber = '';
                      let email = '';
                      const extraFields = {};

                      leadDetails.field_data.forEach(field => {
                        const name = field.name.toLowerCase();
                        const val = field.values?.[0] || '';
                        if (name.includes('name') || name.includes('full_name')) customerName = val;
                        else if (name.includes('phone') || name.includes('mobile')) phoneNumber = val.replace(/\D/g, '');
                        else if (name.includes('email')) email = val;
                        else extraFields[field.name] = val;
                      });

                      if (phoneNumber) {
                        // Check deduplication
                        const existingSnap = await db.collection('leads')
                          .where('phone_number', '==', phoneNumber)
                          .limit(1)
                          .get();

                        if (existingSnap.empty) {
                          const newLeadRef = await db.collection('leads').add({
                            phone_number: phoneNumber,
                            customer_name: customerName,
                            email: email || null,
                            lead_score: 85,
                            score_tier: 'HIGH',
                            lead_status: 'HIGH', // Lead ads represent direct high-intent leads (75+)
                            source: 'META_LEAD_AD',
                            leadgen_id: leadgen_id,
                            form_id: form_id || leadDetails.form_id || null,
                            campaign_id: leadDetails.campaign_id || null,
                            campaign_name: leadDetails.campaign_name || null,
                            ad_id: ad_id || leadDetails.ad_id || null,
                            ad_name: leadDetails.ad_name || null,
                            requirements: JSON.stringify(extraFields),
                            human_needed: true,
                            created_at: new Date().toISOString(),
                            updated_at: new Date().toISOString()
                          });

                          // Add system conversation entry
                          await db.collection('conversations').add({
                            lead_id: newLeadRef.id,
                            sender: 'system',
                            message: `[Meta Lead Form Received] Ad: "${leadDetails.ad_name || 'Meta Ad'}" | Campaign: "${leadDetails.campaign_name || 'Campaign'}"`,
                            timestamp: new Date().toISOString()
                          });

                          console.log(`[Meta LeadGen] Stored new lead from form in CRM: ${newLeadRef.id}`);
                        } else {
                          console.log(`[Meta LeadGen] Lead with phone ${phoneNumber} already exists in CRM.`);
                        }
                      }
                    }
                  } catch (leadFetchErr) {
                    console.error('[Meta LeadGen] Error retrieving lead data from Graph API:', leadFetchErr.message);
                  }
                })();
              }
            }
          }
        }
      }
      return res.sendStatus(200);
    }

    // B. WhatsApp Cloud API event
    if (body.object === 'whatsapp_business_account' || body.entry) {
      if (Array.isArray(body.entry)) {
        for (const entry of body.entry) {
          if (Array.isArray(entry.changes)) {
            for (const change of entry.changes) {
              const value = change.value;
              if (value && Array.isArray(value.statuses)) {
                for (const st of value.statuses) {
                  const statusWamid = st.id;
                  const statusName = String(st.status || '').toLowerCase();
                  if (!statusWamid || !['sent', 'delivered', 'read', 'failed'].includes(statusName)) continue;

                  let deliveryError = null;
                  if (statusName === 'failed') {
                    const firstErr = Array.isArray(st.errors) && st.errors[0] ? st.errors[0] : null;
                    const errCode = Number(firstErr?.code || 0);
                    if (errCode === 131047) {
                      deliveryError = '24-hour customer service window expired. Customer must message first or send an approved WhatsApp template.';
                    } else {
                      deliveryError = firstErr?.error_data?.details || firstErr?.title || firstErr?.message || 'WhatsApp delivery failed.';
                    }
                  }

                  (async () => {
                    try {
                      const snap = await db.collection('conversations').where('wamid', '==', statusWamid).limit(1).get();
                      if (!snap.empty) {
                        const patch = {
                          delivery_status: statusName,
                          delivery_updated_at: new Date().toISOString()
                        };
                        if (deliveryError) patch.delivery_error = deliveryError;
                        await snap.docs[0].ref.update(patch);
                      }
                    } catch (stErr) {
                      console.warn('[WhatsApp Status Webhook] Update skipped:', stErr.message);
                    }
                  })();
                }
              }
              if (value && Array.isArray(value.messages)) {
                const contact = value.contacts?.[0] || {};
                const phoneNumber = contact.wa_id || value.messages[0].from;
                const customerName = contact.profile?.name || 'WhatsApp Customer';

                for (const msg of value.messages) {
                  if (msg.type === "text" || msg.type === "audio" || msg.type === "button" || msg.type === "interactive") {
                    const messageId = msg.id;

                    if (processedMessages.has(messageId)) {
                      console.log(`[WhatsApp] Ignoring duplicate message ID: ${messageId}`);
                      continue;
                    }
                    processedMessages.add(messageId);

                    console.log(`[WhatsApp Incoming] Message from ${phoneNumber} (${customerName}):`, msg.text?.body || msg.type);

                    // Process message sequentially per user
                    processSequentially(phoneNumber, () => 
                      processIncomingWhatsApp(phoneNumber, customerName, msg, messageId)
                    );
                  }
                }
              }
            }
          }
        }
      }
      return res.sendStatus(200);
    }

    res.sendStatus(404);
  } catch (error) {
    console.error("[Meta Webhook] Error:", error);
    res.sendStatus(500);
  }
}

app.post('/webhook', handleMetaWebhook);
app.post('/api/whatsapp/webhook', handleMetaWebhook);
app.post('/api/meta/webhook', handleMetaWebhook);

// ============================================
// Admin PIN Authentication Endpoints
// ============================================
// Endpoint 1: Verify 6-digit PIN and generate session token
app.post('/api/admin/auth/verify-pin', async (req, res) => {
  await ensurePinLoaded();
  const ip = req.ip || req.connection.remoteAddress || 'unknown';
  const rateLimit = checkRateLimit(ip);
  if (!rateLimit.allowed) {
    return res.status(429).json({
      error: `Too many incorrect attempts. Locked out for ${rateLimit.remainingSeconds} seconds.`
    });
  }

  const { pin } = req.body;
  if (!pin || typeof pin !== 'string' || !/^\d{6}$/.test(pin.trim())) {
    return res.status(400).json({ error: 'Please enter a valid 6-digit PIN.' });
  }

  const isMatch = verifyPinValue(pin.trim());

  if (isMatch) {
    clearFailedAttempts(ip);
    const token = createSessionToken();
    return res.json({ success: true, token });
  } else {
    const record = recordFailedAttempt(ip);
    const remainingAttempts = Math.max(0, 5 - record.count);
    if (record.lockedUntil) {
      return res.status(429).json({
        error: 'Too many incorrect attempts. Locked out for 15 minutes.'
      });
    }
    return res.status(401).json({
      error: `Incorrect PIN. ${remainingAttempts} attempts remaining before lockout.`
    });
  }
});

// Endpoint 2: Validate existing session token on page load
app.get('/api/admin/auth/validate-session', (req, res) => {
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : (req.query.token || req.headers['x-admin-token']);
  if (verifySessionToken(token)) {
    return res.json({ valid: true });
  }
  return res.status(401).json({ valid: false });
});

// Endpoint 3: Masked Recovery Destination Info (Public, no full contacts exposed)
app.get('/api/admin/auth/forgot-pin/info', async (req, res) => {
  try {
    const cfg = await alertNotifier.getAlertConfigSafeAsync();
    res.json({
      success: true,
      hasEmail: Boolean(cfg.email && cfg.hasSmtpPass),
      hasPhone: Boolean(cfg.whatsappNumber),
      maskedEmail: cfg.maskedEmail || '',
      maskedPhone: cfg.maskedPhone || ''
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Endpoint 4: Request 6-digit Forgot-PIN Reset OTP (Sent dynamically to owner Email & WhatsApp)
app.post('/api/admin/auth/forgot-pin/request', async (req, res) => {
  try {
    const ip = req.ip || req.connection.remoteAddress || 'unknown';
    const lastReq = otpRequestCooldowns.get(ip) || 0;
    const waitMs = 45 * 1000 - (Date.now() - lastReq);
    if (waitMs > 0) {
      return res.status(429).json({
        error: `Please wait ${Math.ceil(waitMs / 1000)} seconds before requesting another OTP.`
      });
    }

    const otp = String(crypto.randomInt(100000, 1000000));
    const delivery = await alertNotifier.sendPinResetOtp(otp);

    if (!delivery.sent) {
      return res.status(400).json({
        error: `Could not send OTP. Email: ${delivery.email?.reason || 'failed'}. WhatsApp: ${delivery.whatsapp?.reason || 'failed'}.`
      });
    }

    const record = {
      otpHash: hashOtp(otp),
      expiresAt: Date.now() + 10 * 60 * 1000,
      attempts: 0,
      requestedAt: Date.now()
    };
    activePinResetOtp = record;
    otpRequestCooldowns.set(ip, Date.now());
    db.collection('ai_settings').doc('pin_reset_otp').set(record).catch(() => {});

    res.json({
      success: true,
      maskedEmail: delivery.maskedEmail,
      maskedPhone: delivery.maskedPhone,
      emailSent: Boolean(delivery.email?.sent),
      whatsappSent: Boolean(delivery.whatsapp?.sent),
      expiresInMinutes: 10
    });
  } catch (err) {
    console.error('[Forgot PIN Request Error]:', err);
    res.status(500).json({ error: err.message || 'Failed to send reset OTP.' });
  }
});

// Endpoint 5: Verify OTP and set a brand-new 6-digit Admin PIN
app.post('/api/admin/auth/forgot-pin/verify', async (req, res) => {
  try {
    const { otp, newPin } = req.body || {};
    const cleanOtp = String(otp || '').trim();
    const cleanNewPin = String(newPin || '').trim();

    if (!/^\d{6}$/.test(cleanOtp)) {
      return res.status(400).json({ error: 'Please enter the 6-digit OTP.' });
    }
    if (!/^\d{6}$/.test(cleanNewPin)) {
      return res.status(400).json({ error: 'New PIN must be exactly 6 digits.' });
    }

    // Load OTP from Firestore if server restarted after request
    if (!activePinResetOtp) {
      try {
        const doc = await db.collection('ai_settings').doc('pin_reset_otp').get();
        if (doc.exists) activePinResetOtp = doc.data();
      } catch (e) {}
    }

    if (!activePinResetOtp || !activePinResetOtp.otpHash) {
      return res.status(400).json({ error: 'No active OTP found. Please request a new OTP.' });
    }
    if (Date.now() > Number(activePinResetOtp.expiresAt || 0)) {
      activePinResetOtp = null;
      return res.status(400).json({ error: 'OTP has expired. Please request a new OTP.' });
    }
    if (Number(activePinResetOtp.attempts || 0) >= 5) {
      activePinResetOtp = null;
      return res.status(429).json({ error: 'Too many wrong OTP tries. Please request a new OTP.' });
    }

    const inputHashBuf = Buffer.from(hashOtp(cleanOtp));
    const expectedHashBuf = Buffer.from(String(activePinResetOtp.otpHash));
    const otpValid = inputHashBuf.length === expectedHashBuf.length && crypto.timingSafeEqual(inputHashBuf, expectedHashBuf);

    if (!otpValid) {
      activePinResetOtp.attempts = Number(activePinResetOtp.attempts || 0) + 1;
      const left = Math.max(0, 5 - activePinResetOtp.attempts);
      return res.status(401).json({ error: `Invalid OTP. ${left} attempts remaining.` });
    }

    // OTP verified! Save new salted PIN to Firebase and unlock immediately
    await saveNewAdminPin(cleanNewPin);
    activePinResetOtp = null;
    failedAttempts.clear();
    db.collection('ai_settings').doc('pin_reset_otp').delete().catch(() => {});

    const token = createSessionToken();
    res.json({ success: true, token, message: 'Admin PIN reset successfully!' });
  } catch (err) {
    console.error('[Forgot PIN Verify Error]:', err);
    res.status(500).json({ error: err.message || 'Failed to reset PIN.' });
  }
});

// Mount secure authentication middleware to all /api/admin/* routes
app.use('/api/admin', requireAdminAuth);

// Change 6-Digit PIN (Authenticated — inside Settings -> Security)
app.post('/api/admin/security/change-pin', async (req, res) => {
  try {
    await ensurePinLoaded();
    const { currentPin, newPin } = req.body || {};
    const cleanCurrent = String(currentPin || '').trim();
    const cleanNew = String(newPin || '').trim();

    if (!/^\d{6}$/.test(cleanCurrent)) {
      return res.status(400).json({ error: 'Please enter your current 6-digit PIN.' });
    }
    if (!/^\d{6}$/.test(cleanNew)) {
      return res.status(400).json({ error: 'New PIN must be exactly 6 digits.' });
    }
    if (!verifyPinValue(cleanCurrent)) {
      return res.status(401).json({ error: 'Current PIN is incorrect.' });
    }

    await saveNewAdminPin(cleanNew);
    res.json({ success: true, message: '6-digit PIN updated and saved permanently!' });
  } catch (err) {
    console.error('[Change PIN Error]:', err);
    res.status(500).json({ error: err.message || 'Failed to update PIN.' });
  }
});

// ============================================
// Admin Dashboard API (Protected by PIN Session)
// ============================================
function normalizeLeadRecord(raw) {
  const lead = { ...raw };
  let score;
  if (lead.lead_score !== undefined && lead.lead_score !== null && Number.isFinite(Number(lead.lead_score))) {
    score = Math.max(0, Math.min(100, Math.round(Number(lead.lead_score))));
  } else {
    const legacy = String(lead.lead_status || '').toUpperCase();
    if (legacy === 'HOT' || legacy === 'HIGH') score = 85;
    else if (legacy === 'WARM' || legacy === 'MEDIUM') score = 55;
    else if (legacy === 'COLD') score = 25;
    else score = 15;
  }
  const tier = score >= 75 ? 'HIGH' : (score >= 45 ? 'MEDIUM' : 'LOW');
  lead.lead_score = score;
  lead.score_tier = tier;
  return lead;
}

app.get('/api/admin/leads', async (req, res) => {
  try {
    const snapshot = await db.collection('leads').orderBy('updated_at', 'desc').get();
    const data = snapshot.docs.map(doc => normalizeLeadRecord({ id: doc.id, ...doc.data() }));
    res.json(data);
  } catch (error) {
    console.warn('[Admin] Failed with orderBy updated_at, trying unordered get:', error.message);
    try {
      const snap = await db.collection('leads').get();
      const fallbackData = snap.docs.map(doc => normalizeLeadRecord({ id: doc.id, ...doc.data() }));
      fallbackData.sort((a, b) => new Date(b.updated_at || 0) - new Date(a.updated_at || 0));
      return res.json(fallbackData);
    } catch (e2) {
      console.error('[Admin] Could not read leads from database:', e2.message);
      res.json([]);
    }
  }
});

// Create a new lead manually from the CRM page
app.post('/api/admin/leads', async (req, res) => {
  try {
    const {
      customer_name,
      phone_number,
      email,
      lead_score,
      business_type,
      service_required,
      budget,
      timeline,
      location,
      source,
      lead_type,
      call_status,
      crm_stage,
      followup_at,
      followup_done,
      notes,
      requirements
    } = req.body || {};

    let digits = String(phone_number || '').replace(/\D/g, '');
    if (digits.length === 10) digits = `91${digits}`;
    if (!digits || digits.length < 7 || digits.length > 16) {
      return res.status(400).json({ error: 'Please enter a valid phone number.' });
    }

    const cleanName = String(customer_name || '').trim();
    if (!cleanName) {
      return res.status(400).json({ error: 'Please enter the customer name.' });
    }

    // Prevent duplicate phone number entries
    try {
      const existingSnap = await db.collection('leads')
        .where('phone_number', '==', digits)
        .limit(1)
        .get();
      if (!existingSnap.empty) {
        return res.status(409).json({
          error: 'A lead with this phone number already exists in CRM.',
          existingId: existingSnap.docs[0].id
        });
      }
    } catch (dupErr) {
      console.warn('[Admin CRM Add] Duplicate check skipped:', dupErr.message);
    }

    const rawScore = (lead_score !== undefined && lead_score !== '') ? Number(lead_score) : 50;
    const score = Number.isFinite(rawScore) ? Math.max(0, Math.min(100, Math.round(rawScore))) : 50;
    const tier = score >= 75 ? 'HIGH' : (score >= 45 ? 'MEDIUM' : 'LOW');

    const validCallStatuses = ['NOT_CALLED', 'CALLED', 'NOT_TAKEN'];
    const normalizedCallStatus = validCallStatuses.includes(String(call_status || '').toUpperCase())
      ? String(call_status).toUpperCase()
      : 'NOT_CALLED';

    const validSources = ['MANUAL', 'PHONE_CALL', 'WALK_IN', 'REFERRAL', 'WHATSAPP', 'META_AD', 'WEBSITE'];
    const normalizedSource = validSources.includes(String(source || '').toUpperCase())
      ? String(source).toUpperCase()
      : 'MANUAL';

    const validStages = ['NEW', 'CONTACTED', 'FOLLOW_UP', 'NEGOTIATION', 'CONVERTED', 'LOST'];
    const normalizedStage = validStages.includes(String(crm_stage || '').toUpperCase())
      ? String(crm_stage).toUpperCase()
      : 'NEW';

    const nowIso = new Date().toISOString();
    const newLeadData = {
      customer_name: cleanName.slice(0, 120),
      phone_number: digits,
      email: String(email || '').trim().slice(0, 160) || null,
      lead_score: score,
      score_tier: tier,
      lead_status: tier,
      crm_stage: normalizedStage,
      followup_at: followup_at ? String(followup_at).trim().slice(0, 40) : null,
      followup_done: Boolean(followup_done),
      business_type: String(business_type || '').trim().slice(0, 160),
      service_required: String(service_required || '').trim().slice(0, 160),
      budget: String(budget || '').trim().slice(0, 120),
      timeline: String(timeline || '').trim().slice(0, 120),
      location: String(location || '').trim().slice(0, 140),
      source: normalizedSource,
      lead_type: ['DISTRIBUTOR', 'CLIENT'].includes(String(lead_type || '').toUpperCase()) ? String(lead_type).toUpperCase() : '',
      call_status: normalizedCallStatus,
      called: normalizedCallStatus === 'CALLED',
      called_at: normalizedCallStatus === 'CALLED' ? nowIso : null,
      crm_notes: String(notes || '').trim().slice(0, 500),
      requirements: String(requirements || notes || '').trim().slice(0, 500),
      unread_count: 0,
      human_needed: score >= 75,
      created_at: nowIso,
      updated_at: nowIso
    };

    const docRef = await db.collection('leads').add(newLeadData);
    const createdLead = normalizeLeadRecord({ id: docRef.id, ...newLeadData });
    res.status(201).json({ success: true, id: docRef.id, lead: createdLead });
  } catch (error) {
    console.error('[Admin CRM Add Lead Error]:', error);
    res.status(500).json({ error: error.message || 'Failed to add lead.' });
  }
});

// Update lead CRM details (name, score, contact, business, service, budget, timeline, location, source, call status, notes)
app.patch('/api/admin/leads/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const leadRef = db.collection('leads').doc(id);
    const doc = await leadRef.get();
    if (!doc.exists) return res.status(404).json({ error: 'Lead not found' });

    const existing = doc.data() || {};
    const {
      customer_name,
      email,
      lead_score,
      business_type,
      service_required,
      budget,
      timeline,
      location,
      source,
      lead_type,
      call_status,
      crm_stage,
      followup_at,
      followup_done,
      notes,
      ai_profile_id
    } = req.body || {};
    const updates = {};

    if (customer_name !== undefined) {
      const cleanName = String(customer_name).trim();
      if (cleanName) updates.customer_name = cleanName.slice(0, 120);
    }
    if (email !== undefined) updates.email = String(email).trim().slice(0, 160) || null;
    if (lead_score !== undefined && lead_score !== '') {
      const parsed = Math.max(0, Math.min(100, Math.round(Number(lead_score))));
      if (!Number.isFinite(parsed)) {
        return res.status(400).json({ error: 'Score must be a number between 0 and 100.' });
      }
      const tier = parsed >= 75 ? 'HIGH' : (parsed >= 45 ? 'MEDIUM' : 'LOW');
      updates.lead_score = parsed;
      updates.score_tier = tier;
      if (!existing.is_spam && existing.lead_status !== 'SPAM') {
        updates.lead_status = tier;
      }
    }
    if (business_type !== undefined) updates.business_type = String(business_type).trim().slice(0, 160);
    if (service_required !== undefined) updates.service_required = String(service_required).trim().slice(0, 160);
    if (budget !== undefined) updates.budget = String(budget).trim().slice(0, 120);
    if (timeline !== undefined) updates.timeline = String(timeline).trim().slice(0, 120);
    if (location !== undefined) updates.location = String(location).trim().slice(0, 140);
    if (source !== undefined && String(source).trim() !== '') {
      updates.source = String(source).trim().toUpperCase().slice(0, 40);
    }
    if (lead_type !== undefined) {
      const cleanLt = String(lead_type || '').trim().toUpperCase();
      updates.lead_type = ['DISTRIBUTOR', 'CLIENT'].includes(cleanLt) ? cleanLt : '';
    }
    if (call_status !== undefined && ['NOT_CALLED', 'CALLED', 'NOT_TAKEN'].includes(String(call_status).toUpperCase())) {
      const cs = String(call_status).toUpperCase();
      updates.call_status = cs;
      updates.called = cs === 'CALLED';
      updates.called_at = cs === 'CALLED' ? new Date().toISOString() : null;
    }
    if (crm_stage !== undefined && ['NEW', 'CONTACTED', 'FOLLOW_UP', 'NEGOTIATION', 'CONVERTED', 'LOST'].includes(String(crm_stage).toUpperCase())) {
      updates.crm_stage = String(crm_stage).toUpperCase();
    }
    if (followup_at !== undefined) {
      const cleanFu = String(followup_at || '').trim();
      updates.followup_at = cleanFu ? cleanFu.slice(0, 40) : null;
      if (cleanFu && followup_done === undefined) {
        updates.followup_done = false;
      }
    }
    if (followup_done !== undefined) {
      updates.followup_done = Boolean(followup_done);
    }
    if (notes !== undefined) updates.crm_notes = String(notes).trim().slice(0, 500);
    if (ai_profile_id !== undefined) {
      const cleanProfileId = String(ai_profile_id || '').trim();
      if (cleanProfileId) {
        const prof = aiProfilesService.getProfile(cleanProfileId);
        if (!prof) {
          return res.status(400).json({ error: 'Selected AI training profile does not exist.' });
        }
        updates.ai_profile_id = prof.id;
        updates.ai_profile_name = prof.name;
        updates.ai_profile_manual = true;
      } else {
        updates.ai_profile_id = '';
        updates.ai_profile_name = '';
        updates.ai_profile_manual = false;
      }
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'No valid fields provided to update.' });
    }

    updates.updated_at = new Date().toISOString();
    await leadRef.update(updates);

    const merged = normalizeLeadRecord({ id, ...existing, ...updates });
    res.json({ success: true, lead: merged });
  } catch (error) {
    console.error('[Admin CRM Update Error]:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/admin/leads/:id/conversations', async (req, res) => {
  try {
    const { id } = req.params;
    const snapshot = await db.collection('conversations')
      .where('lead_id', '==', id)
      .get();
      
    const data = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    data.sort((a, b) => new Date(a.timestamp || 0) - new Date(b.timestamp || 0));
    res.json(data);
  } catch (error) {
    console.warn('[Admin] Could not read conversations from Firestore:', error.message);
    res.json([]);
  }
});

app.post('/api/admin/leads/:id/read', async (req, res) => {
  try {
    const { id } = req.params;
    await db.collection('leads').doc(id).update({
      unread_count: 0
    });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Toggle or set call status ('CALLED', 'NOT_TAKEN', 'NOT_CALLED') for a lead
app.post('/api/admin/leads/:id/called', async (req, res) => {
  try {
    const { id } = req.params;
    const { called, call_status } = req.body;
    const leadRef = db.collection('leads').doc(id);
    const doc = await leadRef.get();
    if (!doc.exists) return res.status(404).json({ error: 'Lead not found' });

    let nextCallStatus = call_status;
    let newCalledStatus = false;

    if (nextCallStatus && ['CALLED', 'NOT_TAKEN', 'NOT_CALLED'].includes(nextCallStatus)) {
      newCalledStatus = nextCallStatus === 'CALLED';
    } else {
      newCalledStatus = (typeof called === 'boolean') ? called : !(doc.data().called === true);
      nextCallStatus = newCalledStatus ? 'CALLED' : 'NOT_CALLED';
    }

    await leadRef.update({
      called: newCalledStatus,
      call_status: nextCallStatus,
      called_at: newCalledStatus ? new Date().toISOString() : null
    });
    res.json({ success: true, called: newCalledStatus, call_status: nextCallStatus });
  } catch (error) {
    console.error('Error updating call status:', error);
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/admin/leads/:id/conversations', async (req, res) => {
  try {
    const { id } = req.params;
    
    // 1. Fetch all conversations for this lead
    const snapshot = await db.collection('conversations')
      .where('lead_id', '==', id)
      .get();
      
    const batch = db.batch();
    snapshot.docs.forEach(docSnap => {
      const data = docSnap.data();
      const deletedRef = db.collection('deleted_messages').doc(docSnap.id);
      batch.set(deletedRef, { ...data, deleted_at: new Date().toISOString() });
      batch.delete(docSnap.ref);
    });

    await batch.commit();
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/admin/conversations/:msgId', async (req, res) => {
  try {
    const { msgId } = req.params;
    
    // 1. Fetch the message
    const msgDoc = await db.collection('conversations').doc(msgId).get();
    if (!msgDoc.exists) {
      return res.json({ success: true });
    }

    const msgData = msgDoc.data();

    // 2. Insert into deleted_messages and remove from conversations
    await db.collection('deleted_messages').doc(msgId).set({
      ...msgData,
      deleted_at: new Date().toISOString()
    });

    // Attempt to recall from WhatsApp if it's our own message AND recall was requested
    const shouldRecall = req.query.recall === 'true';
    if (shouldRecall && msgData.wamid && msgData.sender !== 'customer') {
      const { recallWhatsAppMessage } = require('./src/services/whatsapp-handler');
      await recallWhatsAppMessage(msgData.wamid);
    }

    // 3. Delete from conversations
    await db.collection('conversations').doc(msgId).delete();
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/leads/:id/takeover', async (req, res) => {
  try {
    const { id } = req.params;
    await db.collection('leads').doc(id).update({
      human_needed: true,
      updated_at: new Date().toISOString()
    });
      
    // Also insert a system message to mark the exact pause time for the 10-minute logic
    await db.collection('conversations').add({
      lead_id: id,
      sender: 'system',
      message: 'AI_PAUSED',
      timestamp: new Date().toISOString()
    });

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/leads/:id/resume', async (req, res) => {
  try {
    const { id } = req.params;
    await db.collection('leads').doc(id).update({
      human_needed: false,
      updated_at: new Date().toISOString()
    });
      
    await db.collection('conversations').add({
      lead_id: id,
      sender: 'system',
      message: 'AI_RESUMED',
      timestamp: new Date().toISOString()
    });

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

const FormData = require('form-data');

// ============================================
// Meta WhatsApp Message Templates API (List / Create directly in Meta / Delete)
// ============================================
app.get('/api/admin/whatsapp/templates', async (req, res) => {
  try {
    const templates = await metaTemplates.listMessageTemplates();
    res.json({ success: true, templates });
  } catch (error) {
    console.error('[Meta Templates List] Error:', error.message);
    res.status(500).json({ error: error.message || 'Failed to load Meta templates.' });
  }
});

app.post('/api/admin/whatsapp/templates', upload.any(), async (req, res) => {
  try {
    const {
      name,
      category,
      subType,
      language,
      headerType,
      headerText,
      bodyText,
      bodySamples,
      footerText,
      buttons,
      quickReplyText,
      flowId,
      flowButtonText,
      carouselCards
    } = req.body || {};

    const allFiles = Array.isArray(req.files) ? req.files : [];
    const uploadedFile = allFiles.find((f) => f.fieldname === 'headerMedia' || f.fieldname === 'headerImage') || null;
    const carouselFiles = {};
    allFiles.forEach((f) => {
      if (f.fieldname.startsWith('carouselCardImage_')) {
        carouselFiles[f.fieldname] = f;
      }
    });

    const created = await metaTemplates.createMessageTemplate({
      name,
      category,
      subType,
      language,
      headerType,
      headerText,
      headerMediaBuffer: uploadedFile ? uploadedFile.buffer : null,
      headerMediaMime: uploadedFile ? uploadedFile.mimetype : '',
      headerMediaName: uploadedFile ? uploadedFile.originalname : '',
      bodyText,
      bodySamples,
      footerText,
      buttons,
      quickReplyText,
      flowId,
      flowButtonText,
      carouselCards,
      carouselFiles
    });

    res.json({ success: true, template: created });
  } catch (error) {
    console.error('[Meta Templates Create] Error:', error.message);
    res.status(400).json({ error: error.message || 'Failed to create Meta template.' });
  }
});

app.put('/api/admin/whatsapp/templates/:id', upload.any(), async (req, res) => {
  try {
    const {
      category,
      subType,
      headerType,
      headerText,
      bodyText,
      bodySamples,
      footerText,
      buttons,
      quickReplyText,
      flowId,
      flowButtonText,
      carouselCards
    } = req.body || {};

    const allFiles = Array.isArray(req.files) ? req.files : [];
    const uploadedFile = allFiles.find((f) => f.fieldname === 'headerMedia' || f.fieldname === 'headerImage') || null;
    const carouselFiles = {};
    allFiles.forEach((f) => {
      if (f.fieldname.startsWith('carouselCardImage_')) {
        carouselFiles[f.fieldname] = f;
      }
    });

    const updated = await metaTemplates.updateMessageTemplate(req.params.id, {
      category,
      subType,
      headerType,
      headerText,
      headerMediaBuffer: uploadedFile ? uploadedFile.buffer : null,
      headerMediaMime: uploadedFile ? uploadedFile.mimetype : '',
      headerMediaName: uploadedFile ? uploadedFile.originalname : '',
      bodyText,
      bodySamples,
      footerText,
      buttons,
      quickReplyText,
      flowId,
      flowButtonText,
      carouselCards,
      carouselFiles
    });

    res.json({ success: true, template: updated });
  } catch (error) {
    console.error('[Meta Templates Update] Error:', error.message);
    res.status(400).json({ error: error.message || 'Failed to update Meta template.' });
  }
});

app.delete('/api/admin/whatsapp/templates/:name', async (req, res) => {
  try {
    const result = await metaTemplates.deleteMessageTemplate(req.params.name);
    res.json({ success: true, ...result });
  } catch (error) {
    console.error('[Meta Templates Delete] Error:', error.message);
    res.status(400).json({ error: error.message || 'Failed to delete Meta template.' });
  }
});

// AI & File Phone Number Extractor for Bulk Broadcast (PDF, Image/Screenshot, CSV, VCF, TXT, messy text)
app.post('/api/admin/bulk-extract-numbers', upload.single('file'), async (req, res) => {
  try {
    const defaultCountryCode = String(req.body?.defaultCountryCode || '91').replace(/\D/g, '') || '91';
    const text = String(req.body?.text || '');
    const file = req.file || null;

    if (!file && !text.trim()) {
      return res.status(400).json({ error: 'Please upload a file or paste text to extract phone numbers.' });
    }

    const result = await bulkBroadcast.extractPhoneNumbersWithAI({
      text,
      fileBuffer: file ? file.buffer : null,
      mimeType: file ? file.mimetype : '',
      filename: file ? file.originalname : '',
      defaultCountryCode
    });

    res.json({ success: true, ...result });
  } catch (error) {
    console.error('[Bulk Extract] Error:', error.message);
    res.status(500).json({ error: error.message || 'Failed to extract numbers from file/text.' });
  }
});

// Start a non-blocking background batched Bulk Broadcast job (never times out after 50 numbers)
app.post('/api/admin/bulk-send/start', upload.single('imageFile'), async (req, res) => {
  try {
    const {
      templateName,
      language,
      imageUrl,
      numbersRaw,
      variables,
      messageText,
      defaultCountryCode,
      scheduledAt
    } = req.body || {};

    const started = await bulkBroadcast.startBroadcastJob({
      templateName,
      language: language || 'en',
      imageUrl: imageUrl || '',
      imageBuffer: req.file ? req.file.buffer : null,
      imageFilename: req.file ? req.file.originalname : '',
      imageMimeType: req.file ? req.file.mimetype : '',
      variables: variables || '',
      messageText: messageText || '',
      numbersRaw: numbersRaw || '',
      defaultCountryCode: defaultCountryCode || '91',
      scheduledAt: scheduledAt || ''
    });

    res.json({
      success: true,
      jobId: started.jobId,
      job: started.snapshot
    });
  } catch (error) {
    console.error('[Bulk Send Start] Error:', error.message);
    res.status(400).json({ error: error.message || 'Failed to start bulk broadcast.' });
  }
});

// Live status & separate succeeded/failed lists for a Bulk Broadcast job
app.get('/api/admin/bulk-send/status/:jobId', (req, res) => {
  const job = bulkBroadcast.getBroadcastJobStatus(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Broadcast job not found (server may have restarted).' });
  }
  res.json({ success: true, job });
});

// Stop / cancel a running Bulk Broadcast job cleanly
app.post('/api/admin/bulk-send/cancel/:jobId', (req, res) => {
  const job = bulkBroadcast.cancelBroadcastJob(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Broadcast job not found.' });
  }
  res.json({ success: true, job });
});

// Recent Bulk Broadcast jobs (used to reconnect if user refreshes mid-send)
app.get('/api/admin/bulk-send/jobs', (req, res) => {
  res.json({ success: true, jobs: bulkBroadcast.listRecentBroadcastJobs() });
});

// Recover / log already-sent broadcast numbers into Firestore without re-sending WhatsApp messages
app.post('/api/admin/bulk-send/recover', async (req, res) => {
  try {
    const {
      numbersRaw = '',
      templateName = 'newyear',
      variables = '',
      messageText = '',
      defaultCountryCode = '91'
    } = req.body || {};
    const result = await bulkBroadcast.recoverBroadcastLogs({
      numbersRaw,
      templateName,
      variables,
      messageText,
      defaultCountryCode
    });
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(400).json({ error: error.message || 'Failed to recover broadcast logs.' });
  }
});

// Legacy synchronous endpoint preserved for backward compatibility (uses the new fault-tolerant engine)
app.post('/api/admin/bulk-send', upload.single('imageFile'), async (req, res) => {
  try {
    const {
      templateName,
      language,
      imageUrl,
      numbersRaw,
      variables,
      messageText,
      defaultCountryCode,
      scheduledAt
    } = req.body || {};

    const started = await bulkBroadcast.startBroadcastJob({
      templateName,
      language: language || 'en',
      imageUrl: imageUrl || '',
      imageBuffer: req.file ? req.file.buffer : null,
      imageFilename: req.file ? req.file.originalname : '',
      imageMimeType: req.file ? req.file.mimetype : '',
      variables: variables || '',
      messageText: messageText || '',
      numbersRaw: numbersRaw || '',
      defaultCountryCode: defaultCountryCode || '91',
      scheduledAt: scheduledAt || ''
    });

    await started._donePromise;
    const finalJob = bulkBroadcast.getBroadcastJobStatus(started.jobId);

    res.json({
      success: true,
      jobId: started.jobId,
      successCount: finalJob?.successCount || 0,
      failCount: finalJob?.failCount || 0,
      lastError: finalJob?.lastError || '',
      succeeded: finalJob?.succeeded || [],
      failed: finalJob?.failed || []
    });
  } catch (error) {
    res.status(400).json({ error: error.message || 'Failed to send bulk broadcast.' });
  }
});

app.post('/api/admin/leads/:id/message', async (req, res) => {
  try {
    const { id } = req.params;
    const { text } = req.body;
    
    // Get lead phone number
    const leadDoc = await db.collection('leads').doc(id).get();
    if (!leadDoc.exists) throw new Error("Lead not found");
    const lead = leadDoc.data();

    // Send via WhatsApp (detailed result)
    const { sendWhatsAppMessage } = require('./src/services/whatsapp-handler');
    const waRes = await sendWhatsAppMessage(lead.phone_number, text, { detailed: true });
    const sentToWhatsApp = Boolean(waRes && waRes.ok);
    const wamid = waRes?.wamid || null;
    const deliveryStatus = sentToWhatsApp ? 'sent' : 'failed';
    const deliveryError = sentToWhatsApp ? null : (waRes?.error || 'Failed to deliver via WhatsApp Cloud API');

    // Save to conversation history as admin
    const newMsgRef = await db.collection('conversations').add({
      lead_id: id,
      sender: 'admin',
      message: text,
      wamid: wamid,
      delivery_status: deliveryStatus,
      delivery_error: deliveryError,
      timestamp: new Date().toISOString()
    });
    
    // Ensure human_needed is true
    await db.collection('leads').doc(id).update({
      human_needed: true,
      updated_at: new Date().toISOString()
    });

    res.json({
      success: true,
      id: newMsgRef.id,
      wamid,
      sentToWhatsApp,
      delivery_status: deliveryStatus,
      error: deliveryError
    });
  } catch (error) {
    console.error("Admin message error:", error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/leads/:id/media', upload.single('file'), async (req, res) => {
  try {
    const { id } = req.params;
    const { type } = req.body; // 'image', 'video', 'audio', 'document'
    const isVoiceNote = String(req.body.is_voice_note || '').toLowerCase() === 'true';
    const file = req.file;
    
    if (!file) throw new Error("No file provided");

    // Get lead phone number
    const leadDoc = await db.collection('leads').doc(id).get();
    if (!leadDoc.exists) throw new Error("Lead not found");
    const lead = leadDoc.data();

    // Dual audio conversion:
    // 1) 64k mono MP3 for universal iOS Safari / Android / Windows / Web <audio> dashboard playback
    // 2) 16kHz 24k mono libopus OGG uploaded directly to Meta /media with voice: true for voice notes
    let uploadBuffer = file.buffer;
    let uploadMime = file.mimetype;
    let ext = path.extname(file.originalname) || '';
    let metaMediaBuffer = null;
    let metaMediaMime = '';
    let metaMediaFilename = '';

    if (type === 'audio') {
      const os = require('os');
      const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const tmpIn = path.join(os.tmpdir(), `in-${stamp}${ext || '.wav'}`);
      const tmpMp3 = path.join(os.tmpdir(), `out-${stamp}.mp3`);
      const tmpOgg = path.join(os.tmpdir(), `out-${stamp}.ogg`);
      try {
        const ffmpeg = require('fluent-ffmpeg');
        const ffmpegPath = require('@ffmpeg-installer/ffmpeg').path;
        ffmpeg.setFfmpegPath(ffmpegPath);
        fs.writeFileSync(tmpIn, file.buffer);

        // Always produce universal 64k mono MP3 for dashboard playback
        await new Promise((resolve, reject) => {
          ffmpeg(tmpIn)
            .audioChannels(1)
            .audioBitrate('64k')
            .audioCodec('libmp3lame')
            .toFormat('mp3')
            .on('end', resolve)
            .on('error', reject)
            .save(tmpMp3);
        });
        uploadBuffer = fs.readFileSync(tmpMp3);
        uploadMime = 'audio/mpeg';
        ext = '.mp3';

        // For recorded voice notes, also produce 16kHz 24k mono Opus OGG for native WhatsApp PTT voice bubble
        if (isVoiceNote) {
          await new Promise((resolve, reject) => {
            ffmpeg(tmpIn)
              .audioFrequency(16000)
              .audioChannels(1)
              .audioBitrate('24k')
              .audioCodec('libopus')
              .toFormat('ogg')
              .on('end', resolve)
              .on('error', reject)
              .save(tmpOgg);
          });
          metaMediaBuffer = fs.readFileSync(tmpOgg);
          metaMediaMime = 'audio/ogg';
          metaMediaFilename = `voice-${stamp}.ogg`;
        } else {
          metaMediaBuffer = uploadBuffer;
          metaMediaMime = uploadMime;
          metaMediaFilename = `audio-${stamp}.mp3`;
        }
      } catch (convErr) {
        console.warn('[Audio Convert] FFmpeg fallback to original:', convErr.message);
        metaMediaBuffer = uploadBuffer;
        metaMediaMime = uploadMime;
        metaMediaFilename = `audio-${stamp}${ext || '.mp3'}`;
      } finally {
        try { if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn); } catch (_) {}
        try { if (fs.existsSync(tmpMp3)) fs.unlinkSync(tmpMp3); } catch (_) {}
        try { if (fs.existsSync(tmpOgg)) fs.unlinkSync(tmpOgg); } catch (_) {}
      }
    } else {
      metaMediaBuffer = uploadBuffer;
      metaMediaMime = uploadMime;
      metaMediaFilename = file.originalname || `${type}-${Date.now()}${ext}`;
    }

    const baseFileName = `admin-${Date.now()}-${id}${ext}`;
    const filename = `whatsapp_media/${baseFileName}`;
    let publicUrl = '';
    try {
      const fileUpload = bucket.file(filename);
      await fileUpload.save(uploadBuffer, {
        contentType: uploadMime,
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
      console.warn('[Admin Media] Firebase Storage unavailable, saving locally to /uploads/whatsapp_media:', storageErr.message);
      const localDir = path.join(process.cwd(), 'public', 'uploads', 'whatsapp_media');
      fs.mkdirSync(localDir, { recursive: true });
      fs.writeFileSync(path.join(localDir, baseFileName), uploadBuffer);
      publicUrl = `/uploads/whatsapp_media/${baseFileName}`;
    }

    // Send directly via Meta /media buffer upload (with voice: true for Opus .ogg voice notes)
    const { sendWhatsAppMedia } = require('./src/services/whatsapp-handler');
    const waRes = await sendWhatsAppMedia(lead.phone_number, type, publicUrl, {
      mediaBuffer: metaMediaBuffer,
      mediaMimeType: metaMediaMime,
      mediaFilename: metaMediaFilename,
      isVoiceNote,
      detailed: true
    });
    const sentToWhatsApp = Boolean(waRes && waRes.ok);
    const wamid = waRes?.wamid || null;
    const deliveryStatus = sentToWhatsApp ? 'sent' : 'failed';
    const deliveryError = sentToWhatsApp ? null : (waRes?.error || 'Failed to deliver media via WhatsApp Cloud API');

    // Save to conversation history as admin
    const textLabel = `[${type.charAt(0).toUpperCase() + type.slice(1)}] ${publicUrl}`;
    const newMsgRef = await db.collection('conversations').add({
      lead_id: id,
      sender: 'admin',
      message: textLabel,
      wamid: wamid,
      delivery_status: deliveryStatus,
      delivery_error: deliveryError,
      timestamp: new Date().toISOString()
    });
    
    // Ensure human_needed is true
    await db.collection('leads').doc(id).update({
      human_needed: true,
      updated_at: new Date().toISOString()
    });

    res.json({
      success: true,
      url: publicUrl,
      id: newMsgRef.id,
      wamid,
      sentToWhatsApp,
      delivery_status: deliveryStatus,
      error: deliveryError
    });
  } catch (error) {
    console.error("Admin media error:", error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// AI Training Profiles API (Separate File per Profile)
// ============================================
const { generateTrainingProfile } = require('./src/ai/training-generator');

app.get('/api/admin/ai-profiles', (req, res) => {
  try {
    const data = aiProfilesService.listProfiles();
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function saveAiProfilePhotoFile(file) {
  const uploadDir = path.join(__dirname, 'public/uploads/ai_profiles');
  if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
  }
  const safeName = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${(file.originalname || 'photo.jpg').replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  fs.writeFileSync(path.join(uploadDir, safeName), file.buffer);
  let url = `/uploads/ai_profiles/${safeName}`;

  // Also upload to Firebase Storage when connected so WhatsApp Cloud API gets a permanent public HTTPS URL
  if (getFirebaseStatus().connected && bucket && bucket.name) {
    try {
      const fbFilename = `ai_profiles/${safeName}`;
      const fileUpload = bucket.file(fbFilename);
      const token = Date.now();
      await fileUpload.save(file.buffer, {
        contentType: file.mimetype || 'image/jpeg',
        public: true,
        metadata: { firebaseStorageDownloadTokens: token }
      });
      try {
        await fileUpload.makePublic();
        url = `https://storage.googleapis.com/${bucket.name}/${fbFilename}`;
      } catch (e) {
        url = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(fbFilename)}?alt=media`;
      }
    } catch (storageErr) {
      console.warn('[AI Profiles] Firebase Storage photo upload skipped (using local URL):', storageErr.message);
    }
  }
  return url;
}

app.post('/api/admin/ai-profiles/upload-photos', upload.array('photos', 10), async (req, res) => {
  try {
    const files = req.files || [];
    if (files.length === 0) {
      return res.status(400).json({ error: 'Please select at least one photo to upload.' });
    }
    const urls = [];
    for (const file of files) {
      if (!file || !file.buffer) continue;
      const url = await saveAiProfilePhotoFile(file);
      urls.push(url);
    }
    res.json({ success: true, urls });
  } catch (err) {
    console.error('[AI Training Photo Upload Error]:', err);
    res.status(500).json({ error: err.message || 'Failed to upload sample photos.' });
  }
});

app.post('/api/admin/ai-profiles/generate', upload.array('photos', 5), async (req, res) => {
  try {
    const companyDetails = (req.body.companyDetails || '').trim();
    const files = req.files || [];

    if (!companyDetails && files.length === 0) {
      return res.status(400).json({ error: 'Please enter company details or upload at least one photo/brochure.' });
    }

    const uploadedImageUrls = [];
    for (const file of files) {
      const url = await saveAiProfilePhotoFile(file);
      uploadedImageUrls.push(url);
    }

    const generated = await generateTrainingProfile(companyDetails, files);
    res.json({ success: true, generated, uploadedImageUrls });
  } catch (err) {
    console.error('[AI Training Generate Error]:', err);
    res.status(500).json({ error: err.message || 'Failed to generate AI training.' });
  }
});

app.post('/api/admin/ai-profiles', (req, res) => {
  try {
    const { id, name, businessName, description, instructions, sendSamplePhotos, sampleImages, activate } = req.body;
    if (!name || !instructions) {
      return res.status(400).json({ error: 'Profile name and training instructions are required.' });
    }
    const saved = aiProfilesService.saveProfile({
      id,
      name,
      businessName,
      description,
      instructions,
      sendSamplePhotos: Boolean(sendSamplePhotos),
      sampleImages: Array.isArray(sampleImages) ? sampleImages : undefined,
      activate: Boolean(activate)
    });
    res.json({ success: true, profile: saved, ...aiProfilesService.listProfiles() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/ai-profiles/activate', (req, res) => {
  try {
    const { profileId } = req.body; // null or '' pauses all
    const activeId = aiProfilesService.setActiveProfile(profileId || null);
    res.json({ success: true, activeProfileId: activeId, ...aiProfilesService.listProfiles() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/admin/ai-profiles/:id', (req, res) => {
  try {
    aiProfilesService.deleteProfile(req.params.id);
    res.json({ success: true, ...aiProfilesService.listProfiles() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/ai-profiles/chat-train', async (req, res) => {
  try {
    const { profileId, name, businessName, instructions, mode = 'test', message, history = [] } = req.body || {};
    if (!message || !String(message).trim()) {
      return res.status(400).json({ error: 'Message is required.' });
    }

    if (mode === 'teach') {
      const { getGeminiClient, getGeminiModel } = require('./src/ai/gemini-client');
      const ai = getGeminiClient();
      const prompt = `You are updating a WhatsApp Sales AI training prompt for "${businessName || name || 'the company'}".
Existing Training Instructions:
"""
${instructions || '(empty)'}
"""

The business owner just told you this new rule or answer to teach the AI:
"""
${String(message).trim()}
"""

Merge this new rule/information cleanly into the Existing Training Instructions WITHOUT deleting or losing any existing rules, prices, or product details. Keep it clear, well-structured, and concise.
Return STRICT JSON: {"updatedInstructions": "...", "summary": "1 short sentence confirming what the AI learned"}`;

      const response = await ai.models.generateContent({
        model: getGeminiModel(),
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        config: { temperature: 0.2, responseMimeType: 'application/json' }
      });
      const parsed = JSON.parse(response.text || '{}');
      const updatedInstructions = parsed.updatedInstructions || `${instructions || ''}\n\n- ${String(message).trim()}`.trim();
      const summary = parsed.summary || 'Added your new instruction to this training profile.';
      return res.json({ success: true, mode: 'teach', updatedInstructions, summary });
    }

    // Test mode: simulate WhatsApp AI reply using the edited profile instructions
    const { generateWhatsAppResponse } = require('./src/ai/whatsapp-gemini');
    const overrideProfile = {
      id: profileId || 'preview',
      name: name || businessName || 'AI Preview',
      businessName: businessName || name || 'Our Team',
      instructions: instructions || ''
    };
    const aiResult = await generateWhatsAppResponse(String(message).trim(), '', Array.isArray(history) ? history : [], null, null, overrideProfile, null);
    return res.json({
      success: true,
      mode: 'test',
      reply: aiResult.response_text || '',
      lead_data: aiResult.lead_data || {}
    });
  } catch (err) {
    console.error('[AI Chat Train] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ============================================
// Meta WhatsApp Business Profile Settings API (Direct Sync to Meta)
// ============================================

app.get('/api/admin/meta-profile', async (req, res) => {
  try {
    const { token, phoneId, graphBaseUrl } = getWhatsAppConfig();
    if (!token || !phoneId) {
      return res.status(400).json({ error: 'WhatsApp Cloud API credentials missing in .env.' });
    }
    const [profileRes, phoneRes] = await Promise.all([
      axios.get(`${graphBaseUrl}/${phoneId}/whatsapp_business_profile`, {
        params: {
          fields: 'about,address,description,email,profile_picture_url,websites,vertical',
          access_token: token
        }
      }),
      axios.get(`${graphBaseUrl}/${phoneId}`, {
        params: {
          fields: 'verified_name,display_phone_number,quality_rating,status',
          access_token: token
        }
      }).catch(() => ({ data: {} }))
    ]);
    const profile = profileRes.data?.data?.[0] || {};
    const phoneInfo = phoneRes.data || {};
    res.json({ success: true, profile, phoneInfo });
  } catch (err) {
    const msg = err.response?.data?.error?.message || err.message;
    console.error('[Meta Profile GET Error]:', msg);
    alertNotifier.sendSystemAlert({
      category: 'META',
      title: 'Failed to Load Meta WhatsApp Profile',
      message: msg
    }).catch(() => {});
    res.status(500).json({ error: msg });
  }
});

app.post('/api/admin/meta-profile', async (req, res) => {
  try {
    const { token, phoneId, graphBaseUrl } = getWhatsAppConfig();
    if (!token || !phoneId) {
      return res.status(400).json({ error: 'WhatsApp Cloud API credentials missing in .env.' });
    }

    const { about, address, description, email, vertical, websites } = req.body;
    const payload = { messaging_product: 'whatsapp' };
    if (about !== undefined && String(about).trim() !== '') payload.about = String(about).trim().slice(0, 139);
    if (address !== undefined) payload.address = String(address).trim().slice(0, 256);
    if (description !== undefined) payload.description = String(description).trim().slice(0, 512);
    if (email !== undefined && String(email).trim() !== '') payload.email = String(email).trim().slice(0, 128);
    if (vertical && String(vertical).trim() !== '') payload.vertical = String(vertical).trim();
    if (websites !== undefined) {
      const cleanList = (Array.isArray(websites) ? websites : [websites])
        .map(w => String(w || '').trim())
        .filter(Boolean)
        .map(w => (/^https?:\/\//i.test(w) ? w : `https://${w}`))
        .slice(0, 2);
      if (cleanList.length > 0) payload.websites = cleanList;
    }

    const metaRes = await axios.post(
      `${graphBaseUrl}/${phoneId}/whatsapp_business_profile`,
      payload,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        }
      }
    );

    // Re-fetch live profile from Meta to confirm saved values
    let updatedProfile = null;
    try {
      const checkRes = await axios.get(`${graphBaseUrl}/${phoneId}/whatsapp_business_profile`, {
        params: {
          fields: 'about,address,description,email,profile_picture_url,websites,vertical',
          access_token: token
        }
      });
      updatedProfile = checkRes.data?.data?.[0] || null;
    } catch (e) {}

    res.json({ success: true, metaResponse: metaRes.data, profile: updatedProfile });
  } catch (err) {
    const msg = err.response?.data?.error?.error_user_msg || err.response?.data?.error?.message || err.message;
    console.error('[Meta Profile POST Error]:', err.response?.data || err.message);
    alertNotifier.sendSystemAlert({
      category: 'META',
      title: 'Failed to Update Meta WhatsApp Profile',
      message: msg
    }).catch(() => {});
    res.status(500).json({ error: msg });
  }
});

// Upload new WhatsApp Business Profile Picture directly to Meta via Resumable Upload API
app.post('/api/admin/meta-profile/photo', upload.single('photo'), async (req, res) => {
  try {
    const { token, phoneId, graphBaseUrl } = getWhatsAppConfig();
    if (!token || !phoneId) {
      return res.status(400).json({ error: 'WhatsApp Cloud API credentials missing in .env.' });
    }
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ error: 'Please select a JPEG or PNG image file.' });
    }
    const mimeType = req.file.mimetype === 'image/png' ? 'image/png' : 'image/jpeg';

    // Step 1: Discover Meta App ID for this token
    const appRes = await axios.get(`${graphBaseUrl}/app`, {
      params: { access_token: token }
    });
    const appId = appRes.data?.id;
    if (!appId) throw new Error('Could not resolve Meta App ID from WhatsApp token.');

    // Step 2: Start Resumable Upload session
    const sessionRes = await axios.post(
      `${graphBaseUrl}/${appId}/uploads`,
      null,
      {
        params: {
          file_length: req.file.buffer.length,
          file_type: mimeType,
          access_token: token
        }
      }
    );
    const uploadSessionId = sessionRes.data?.id;
    if (!uploadSessionId) throw new Error('Failed to create Meta upload session.');

    // Step 3: Upload image binary bytes to get profile_picture_handle
    const uploadRes = await axios.post(
      `${graphBaseUrl}/${uploadSessionId}`,
      req.file.buffer,
      {
        headers: {
          Authorization: `OAuth ${token}`,
          file_offset: 0,
          'Content-Type': mimeType
        },
        maxBodyLength: Infinity
      }
    );
    const handle = uploadRes.data?.h;
    if (!handle) throw new Error('Meta upload did not return a profile_picture_handle.');

    // Step 4: Apply handle to WhatsApp Business Profile on Meta
    await axios.post(
      `${graphBaseUrl}/${phoneId}/whatsapp_business_profile`,
      {
        messaging_product: 'whatsapp',
        profile_picture_handle: handle
      },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        }
      }
    );

    // Re-fetch new profile picture URL from Meta
    const checkRes = await axios.get(`${graphBaseUrl}/${phoneId}/whatsapp_business_profile`, {
      params: { fields: 'profile_picture_url', access_token: token }
    });
    const newUrl = checkRes.data?.data?.[0]?.profile_picture_url || '';

    res.json({ success: true, profile_picture_url: newUrl });
  } catch (err) {
    const msg = err.response?.data?.error?.error_user_msg || err.response?.data?.error?.message || err.message;
    console.error('[Meta Profile Photo Error]:', err.response?.data || err.message);
    alertNotifier.sendSystemAlert({
      category: 'META',
      title: 'Failed to Update Meta WhatsApp Profile Picture',
      message: msg
    }).catch(() => {});
    res.status(500).json({ error: msg });
  }
});

// ============================================
// Live .env Connection Status & Manual Reload API (Never exposes raw API keys)
// ============================================
function buildConnectionsStatus() {
  const wa = getWhatsAppConfig();
  return {
    envFile: {
      exists: envManager.hasEnvFile(),
      lastLoadedAt: envManager.getLastLoadedAt()
    },
    firebase: getFirebaseStatus(),
    gemini: getGeminiStatus(),
    whatsapp: {
      configured: wa.configured,
      phoneNumberId: wa.phoneId || null,
      businessAccountId: wa.businessAccountId || null,
      graphApiVersion: wa.graphVersion,
      webhookVerifyConfigured: wa.webhookVerifyConfigured
    },
    metaAds: metaAdsService.getMetaAdsStatus(),
    elevenLabs: {
      configured: Boolean(envManager.getEnv('ELEVENLABS_API_KEY'))
    },
    fishAudio: {
      configured: Boolean(envManager.getEnv('FISH_AUDIO_API_KEY') && envManager.getEnv('FISH_AUDIO_VOICE_ID'))
    }
  };
}

app.get('/api/admin/connections/status', (req, res) => {
  envManager.syncEnvIfChanged();
  res.json({ success: true, connections: buildConnectionsStatus() });
});

app.post('/api/admin/connections/reload', (req, res) => {
  const diff = envManager.reloadEnv();
  reinitializeFirebase();
  res.json({
    success: true,
    diff,
    connections: buildConnectionsStatus()
  });
});

// ============================================
// System Alerts Settings & Test API (Email + WhatsApp)
// ============================================
app.get('/api/admin/alerts/config', async (req, res) => {
  try {
    const config = await alertNotifier.getAlertConfigSafeAsync();
    const recent = await alertNotifier.getRecentAlerts(20);
    res.json({ success: true, config, recent });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/alerts/config', async (req, res) => {
  try {
    const config = await alertNotifier.saveAlertConfig(req.body || {});
    res.json({ success: true, config });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/alerts/test', async (req, res) => {
  try {
    const cfg = await alertNotifier.getAlertConfigSafeAsync();
    const isSalesTest = String(req.body?.type || '').toLowerCase() === 'sales';
    const result = isSalesTest
      ? await alertNotifier.sendSystemAlert({
          category: 'SALES',
          subType: 'PAYMENT',
          title: 'Test Payment & Sales Alert from Settings',
          message: `This is a test client alert confirming your Sales Email (${cfg.salesEmail || 'not set'}) and Sales WhatsApp (${cfg.salesWhatsappNumber || 'not set'}) notifications are working.`,
          force: true
        })
      : await alertNotifier.sendSystemAlert({
          category: 'TEST',
          title: 'Test System Alert from Settings',
          message: `This is a test developer alert confirming your System Error Email (${cfg.email || 'not set'}) and WhatsApp (${cfg.whatsappNumber || 'not set'}) monitoring notifications are active.`,
          force: true
        });
    const recent = await alertNotifier.getRecentAlerts(20);
    res.json({ success: true, result, recent });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================
// WebSocket Routing
// ============================================
server.on('upgrade', (request, socket, head) => {
  const pathname = new URL(request.url, `http://${request.headers.host}`).pathname;

  if (pathname === '/ws/voice') {
    wssBrowser.handleUpgrade(request, socket, head, (ws) => {
      wssBrowser.emit('connection', ws, request);
    });
  } else {
    socket.destroy();
  }
});


app.post('/api/test-ai', async (req, res) => {
  const { question } = req.body;

  if (!question) {
    return res.status(400).json({ error: "Missing 'question' in request body." });
  }

  try {
    console.log(`\n--- New Request ---`);
    console.log(`Question: "${question}"`);

    // 1. Search Oqulix Knowledge base
    console.log(`Searching knowledge base...`);
    const context = await searchOqulixKnowledge(question);
    
    if (context) {
      console.log(`Context found (length: ${context.length} chars).`);
    } else {
      console.log(`No relevant context found.`);
    }

    // 2. Generate answer using Gemini
    console.log(`Generating answer with Gemini...`);
    const answer = await generateOqulixAnswer(question, context);

    console.log(`Answer: "${answer}"`);
    console.log(`-------------------\n`);

    res.json({ answer });
  } catch (error) {
    console.error("Error processing request:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
});

app.post('/api/test-stt', upload.single('audio'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No audio file provided. Please upload an 'audio' file." });
  }

  try {
    console.log(`\n--- New STT Request ---`);
    console.log(`File: ${req.file.originalname} (${req.file.size} bytes)`);

    // 1. Transcribe Audio
    console.log(`Transcribing audio with ElevenLabs...`);
    const sttResult = await transcribeAudio(req.file.buffer, req.file.originalname);
    const transcription = sttResult.text;
    console.log(`Transcription: "${transcription}"`);

    if (!transcription || transcription.trim() === '') {
      return res.status(400).json({ error: "Transcription resulted in empty text." });
    }

    // 2. Search RAG
    console.log(`Searching knowledge base...`);
    const context = await searchOqulixKnowledge(transcription);

    // 3. Generate Answer
    console.log(`Generating answer with Gemini...`);
    const answer = await generateOqulixAnswer(transcription, context);

    console.log(`Answer: "${answer}"`);
    console.log(`-----------------------\n`);

    res.json({
      transcription,
      answer
    });
  } catch (error) {
    console.error("Error processing STT request:", error);
    res.status(500).json({ error: error.message || "Internal Server Error" });
  }
});

app.post('/api/test-tts', async (req, res) => {
  const { text } = req.body;
  if (!text) {
    return res.status(400).json({ error: "Missing 'text' in request body." });
  }

  try {
    console.log(`\n--- New TTS Request ---`);
    console.log(`Generating audio for: "${text}"`);
    const audioBuffer = await textToSpeech(text);
    
    // Save locally for testing
    const filePath = path.join(__dirname, 'temp-tts.mp3');
    fs.writeFileSync(filePath, audioBuffer);
    console.log(`Audio saved to ${filePath}`);
    console.log(`-----------------------\n`);

    res.json({ success: true, file: filePath });
  } catch (error) {
    console.error("Error processing TTS request:", error);
    res.status(500).json({ error: error.message || "Internal Server Error" });
  }
});

app.post('/api/test-voice', upload.single('audio'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No audio file provided. Please upload an 'audio' file." });
  }

  try {
    console.log(`\n=== New Complete Voice Pipeline Request ===`);
    console.log(`File: ${req.file.originalname} (${req.file.size} bytes)`);

    // 1. ElevenLabs STT
    console.log(`[1] Transcribing audio with ElevenLabs...`);
    const sttResult = await transcribeAudio(req.file.buffer, req.file.originalname);
    const transcription = sttResult.text;
    console.log(`Transcription: "${transcription}"`);

    if (!transcription || transcription.trim() === '') {
      return res.status(400).json({ error: "Transcription resulted in empty text." });
    }

    // 2. RAG
    console.log(`[2] Searching knowledge base...`);
    const context = await searchOqulixKnowledge(transcription);

    // 3. Gemini
    console.log(`[3] Generating answer with Gemini...`);
    const answer = await generateOqulixAnswer(transcription, context);
    console.log(`Answer: "${answer}"`);

    // 4. Google TTS
    console.log(`[4] Converting answer to speech with Google TTS...`);
    const audioBuffer = await textToSpeech(answer);
    
    const filePath = path.join(__dirname, 'response-voice.mp3');
    fs.writeFileSync(filePath, audioBuffer);
    console.log(`Generated audio saved to ${filePath}`);
    console.log(`===========================================\n`);

    res.json({
      transcription,
      answer,
      contextUsed: !!context, // simple boolean to know if context was found
      audioFile: filePath
    });
  } catch (error) {
    console.error("Error processing complete voice pipeline request:", error);
    res.status(500).json({ error: error.message || "Internal Server Error" });
  }
});

// Express global unhandled route error handler -> auto-alerts Admin (+ 919497694866 for Bulk Broadcast errors)
app.use((err, req, res, next) => {
  console.error('[Server Unhandled Express Error]:', err);
  alertNotifier.sendSystemAlert({
    category: 'SERVER',
    title: `API Error on ${req.method} ${req.originalUrl}`,
    message: err.message || String(err),
    details: err.stack ? String(err.stack).slice(0, 600) : ''
  }).catch(() => {});
  if (String(req.originalUrl || '').includes('/api/admin/bulk')) {
    bulkBroadcast.notifyBulkProblem({
      title: `API Error on ${req.originalUrl}`,
      message: err.message || String(err),
      category: 'SERVER'
    }).catch(() => {});
  }
  res.status(500).json({ error: err.message || 'Internal Server Error' });
});

// Process-level crash / unhandled rejection watchers
process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  console.error('[Process unhandledRejection]:', reason);
  alertNotifier.sendSystemAlert({
    category: 'SERVER',
    title: 'Unhandled Promise Rejection on Server',
    message: msg,
    details: reason instanceof Error && reason.stack ? String(reason.stack).slice(0, 600) : ''
  }).catch(() => {});
  if (bulkBroadcast.listRecentBroadcastJobs().some((j) => j.status === 'running')) {
    bulkBroadcast.notifyBulkProblem({
      title: 'Server Error While Bulk Broadcast Active',
      message: msg,
      category: 'SERVER'
    }).catch(() => {});
  }
});

process.on('uncaughtException', (err) => {
  console.error('[Process uncaughtException]:', err);
  alertNotifier.sendSystemAlert({
    category: 'SERVER',
    title: 'Uncaught Exception on Server',
    message: err.message || String(err),
    details: err.stack ? String(err.stack).slice(0, 600) : ''
  }).catch(() => {});
  if (bulkBroadcast.listRecentBroadcastJobs().some((j) => j.status === 'running')) {
    bulkBroadcast.notifyBulkProblem({
      title: 'Server Crash While Bulk Broadcast Active',
      message: err.message || String(err),
      category: 'SERVER'
    }).catch(() => {});
  }
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
