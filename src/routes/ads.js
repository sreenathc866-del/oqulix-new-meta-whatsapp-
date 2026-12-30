/**
 * Meta Ads, Lead Gen, and Click-to-WhatsApp Router
 */
const express = require('express');
const router = express.Router();
const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage() });
const fs = require('fs');
const path = require('path');
const { db, bucket } = require('../services/firebase');
const metaAdsService = require('../services/meta-ads');
const { getWhatsAppConfig } = require('../services/whatsapp-handler');
const envManager = require('../config/env-manager');
const { sendSystemAlert } = require('../services/alert-notifier');
const axios = require('axios');
const { generateAdCreatives } = require('../ai/ad-gemini');

// Helper to verify admin token/session if configured (extensible for Firebase auth headers)
function checkAuth(req, res, next) {
  envManager.syncEnvIfChanged();
  // If REQUIRE_ADMIN_AUTH is true, verify Authorization bearer token
  const authHeader = req.headers.authorization;
  if (envManager.getEnv('REQUIRE_ADMIN_AUTH') === 'true' && !authHeader) {
    return res.status(401).json({ error: 'Unauthorized. Admin authorization header required.' });
  }
  next();
}

router.use(checkAuth);

// Short-TTL in-memory caches so tab switches feel instant without hitting Meta Graph API every click
const ADS_CACHE_TTL_MS = 20 * 1000;
let accountsCache = { data: null, expiresAt: 0 };
let campaignsCache = { data: null, expiresAt: 0 };

function invalidateAdsCache() {
  accountsCache.expiresAt = 0;
  campaignsCache.expiresAt = 0;
}

envManager.onEnvChange((event) => {
  if (event.hasAny(['META_ADS_ACCESS_TOKEN', 'META_AD_ACCOUNT_ID', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID']) || event.fileExists === false) {
    invalidateAdsCache();
  }
});

/**
 * 1. Connected Accounts Discovery
 */
router.get('/accounts', async (req, res) => {
  const whatsappConnected = getWhatsAppConfig().configured;
  const metaAdsConfigured = metaAdsService.isMetaAdsConfigured();

  if (!metaAdsConfigured) {
    return res.json({
      success: true,
      metaAdsConnected: false,
      whatsappConnected,
      adAccounts: [],
      pages: [],
      metaError: 'META_ADS_ACCESS_TOKEN is not configured in .env'
    });
  }

  const forceRefresh = req.query.refresh === '1';
  if (!forceRefresh && accountsCache.data && Date.now() < accountsCache.expiresAt) {
    return res.json({ ...accountsCache.data, whatsappConnected });
  }

  try {
    const [adAccounts, pages] = await Promise.all([
      metaAdsService.getAdAccounts(),
      metaAdsService.getPagesAndInstagramAccounts()
    ]);
    const payload = {
      success: true,
      metaAdsConnected: adAccounts.length > 0 || pages.length > 0,
      adAccounts,
      pages,
      whatsappConnected
    };
    accountsCache = { data: payload, expiresAt: Date.now() + ADS_CACHE_TTL_MS };
    res.json(payload);
  } catch (err) {
    const metaError = err.response?.data?.error?.message || err.message;
    console.error('Meta Accounts fetch error:', err.response?.data || err.message);
    res.json({
      success: true,
      metaAdsConnected: false,
      adAccounts: [],
      pages: [],
      whatsappConnected,
      metaError
    });
  }
});

// Lightweight IP geolocation cache (10 min TTL) for current-location-aware ad region search
const geoIpCache = new Map();
const GEO_CACHE_TTL_MS = 10 * 60 * 1000;

function extractClientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const raw = fwd || req.ip || req.socket?.remoteAddress || '';
  return raw.replace(/^::ffff:/, '').trim();
}

function isPrivateIp(ip) {
  if (!ip) return true;
  return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.|::1$|localhost$)/i.test(ip);
}

/**
 * 2a. Detect user's current approximate location (IP geolocation + cf-ipcountry fallback)
 */
router.get('/my-location', async (req, res) => {
  const cfCountry = String(req.headers['cf-ipcountry'] || '').trim().toUpperCase();
  const ip = extractClientIp(req);
  const cacheKey = isPrivateIp(ip) ? '__self__' : ip;

  const cached = geoIpCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return res.json(cached.payload);
  }

  try {
    const endpoint = isPrivateIp(ip) ? 'https://ipwho.is/' : `https://ipwho.is/${encodeURIComponent(ip)}`;
    const geoRes = await axios.get(endpoint, { timeout: 3500 });
    const g = geoRes.data || {};
    if (g.success !== false && (g.country_code || g.region || g.city)) {
      const payload = {
        success: true,
        country_code: String(g.country_code || cfCountry || '').toUpperCase(),
        country: g.country || '',
        region: g.region || '',
        city: g.city || '',
        latitude: Number.isFinite(Number(g.latitude)) ? Number(g.latitude) : null,
        longitude: Number.isFinite(Number(g.longitude)) ? Number(g.longitude) : null
      };
      geoIpCache.set(cacheKey, { payload, expiresAt: Date.now() + GEO_CACHE_TTL_MS });
      return res.json(payload);
    }
  } catch (err) {
    console.warn('[Ads Geo] ipwho.is lookup warning:', err.message);
  }

  const fallback = {
    success: true,
    country_code: cfCountry && cfCountry !== 'XX' ? cfCountry : '',
    country: '',
    region: '',
    city: '',
    latitude: null,
    longitude: null
  };
  geoIpCache.set(cacheKey, { payload: fallback, expiresAt: Date.now() + 60 * 1000 });
  return res.json(fallback);
});

/**
 * 2b. Search Targeting (Interests, Demographics, Job Titles, Behaviors, and Locations)
 */
router.get('/targeting/search', async (req, res) => {
  try {
    const { type = 'adinterest', q, country_code = '', region = '', adAccountId = '' } = req.query;
    if (!q) return res.json({ data: [] });
    const results = await metaAdsService.searchTargeting(type, q, { country_code, region, adAccountId });
    res.json({ data: results });
  } catch (err) {
    res.status(500).json({ error: err.response?.data?.error?.message || err.message });
  }
});

/**
 * 2c. Browse Meta Detailed Targeting Tree (Demographics, Interests, Behaviors)
 */
router.get('/targeting/browse', async (req, res) => {
  try {
    const results = await metaAdsService.browseTargeting(req.query.adAccountId || '');
    res.json({ data: results });
  } catch (err) {
    res.status(500).json({ error: err.response?.data?.error?.message || err.message });
  }
});

/**
 * 3. AI Generation of Ad Copy, Headlines, and Angles
 */
router.post('/generate-creative', async (req, res) => {
  try {
    const { productName, description, targetAudience, objective, platform, callToAction } = req.body;
    if (!productName || !description) {
      return res.status(400).json({ error: 'Product name and description are required.' });
    }

    const aiResult = await generateAdCreatives({
      productName,
      description,
      targetAudience,
      objective,
      platform,
      callToAction
    });

    res.json({ success: true, ...aiResult });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * 4. Upload Ad Creative Image
 */
router.post('/upload-image', upload.single('image'), async (req, res) => {
  try {
    const file = req.file;
    if (!file) return res.status(400).json({ error: 'No image file provided' });
    const { adAccountId } = req.body;

    // 1. Save locally to public/uploads/ad_creatives for guaranteed instant preview
    const uploadsDir = path.join(process.cwd(), 'public', 'uploads', 'ad_creatives');
    if (!fs.existsSync(uploadsDir)) {
      fs.mkdirSync(uploadsDir, { recursive: true });
    }

    const sanitizedName = file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_');
    const localFilename = `ad-${Date.now()}-${sanitizedName}`;
    const localFilePath = path.join(uploadsDir, localFilename);
    fs.writeFileSync(localFilePath, file.buffer);

    let publicUrl = `/uploads/ad_creatives/${localFilename}`;

    // 2. Also try saving to Firebase Storage if bucket is configured
    try {
      const fbFilename = `ad_creatives/${localFilename}`;
      const fileUpload = bucket.file(fbFilename);
      await fileUpload.save(file.buffer, {
        contentType: file.mimetype,
        public: true
      });
      await fileUpload.makePublic();
      publicUrl = `https://storage.googleapis.com/${bucket.name}/${fbFilename}`;
    } catch (e) {
      // Keep local publicUrl as reliable fallback
    }

    // 3. Upload to Meta Ad Account if adAccountId is passed or configured
    let metaImageHash = null;
    const targetAdAccount = adAccountId || metaAdsService.getConfiguredAdAccountId();
    if (targetAdAccount && metaAdsService.isMetaAdsConfigured()) {
      try {
        const metaRes = await metaAdsService.uploadAdImage(targetAdAccount, file.buffer.toString('base64'), file.originalname);
        metaImageHash = metaRes.hash;
      } catch (metaErr) {
        console.warn('Could not sync image directly to Meta yet:', metaErr.message);
      }
    }

    res.json({
      success: true,
      publicUrl,
      imageHash: metaImageHash
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * 4b. Upload Ad Creative Video (MP4 / MOV)
 */
router.post('/upload-video', upload.single('video'), async (req, res) => {
  try {
    const file = req.file;
    if (!file) return res.status(400).json({ error: 'No video file provided' });
    const { adAccountId } = req.body;

    // 1. Save locally to public/uploads/ad_creatives for instant preview
    const uploadsDir = path.join(process.cwd(), 'public', 'uploads', 'ad_creatives');
    if (!fs.existsSync(uploadsDir)) {
      fs.mkdirSync(uploadsDir, { recursive: true });
    }

    const sanitizedName = file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_');
    const localFilename = `ad-video-${Date.now()}-${sanitizedName}`;
    const localFilePath = path.join(uploadsDir, localFilename);
    fs.writeFileSync(localFilePath, file.buffer);

    let publicUrl = `/uploads/ad_creatives/${localFilename}`;

    // 2. Also try saving to Firebase Storage if bucket is configured
    try {
      const fbFilename = `ad_creatives/${localFilename}`;
      const fileUpload = bucket.file(fbFilename);
      await fileUpload.save(file.buffer, {
        contentType: file.mimetype || 'video/mp4',
        public: true
      });
      await fileUpload.makePublic();
      publicUrl = `https://storage.googleapis.com/${bucket.name}/${fbFilename}`;
    } catch (e) {
      // Keep local publicUrl as reliable fallback
    }

    // 3. Upload video to Meta Ad Account if configured
    let metaVideoId = null;
    const targetAdAccount = adAccountId || metaAdsService.getConfiguredAdAccountId();
    if (targetAdAccount && metaAdsService.isMetaAdsConfigured()) {
      try {
        const metaRes = await metaAdsService.uploadAdVideo(
          targetAdAccount,
          file.buffer,
          file.originalname,
          file.mimetype || 'video/mp4'
        );
        metaVideoId = metaRes.id;
      } catch (metaErr) {
        console.warn('Could not sync video directly to Meta yet:', metaErr.response?.data?.error?.message || metaErr.message);
      }
    }

    res.json({
      success: true,
      publicUrl,
      videoId: metaVideoId
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * 5. Campaign Drafts (List, Create, Update)
 */
router.get('/campaigns', async (req, res) => {
  try {
    const forceRefresh = req.query.refresh === '1';
    if (!forceRefresh && campaignsCache.data && Date.now() < campaignsCache.expiresAt) {
      return res.json(campaignsCache.data);
    }

    const canFetchLiveMeta = metaAdsService.isMetaAdsConfigured() && Boolean(metaAdsService.getConfiguredAdAccountId());
    const [storedResult, metaResult] = await Promise.all([
      db.collection('ad_campaigns').get()
        .then((snapshot) => {
          const rows = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
          rows.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
          return rows;
        })
        .catch((dbErr) => {
          console.warn('[Ads] Note: Could not fetch campaigns from DB:', dbErr.message);
          return [];
        }),
      canFetchLiveMeta
        ? metaAdsService.getLiveCampaigns()
            .then((rows) => ({ ok: true, rows }))
            .catch((metaErr) => {
              console.warn('[Ads] Note: Could not fetch live campaigns from Meta:', metaErr.message);
              return { ok: false, rows: [] };
            })
        : Promise.resolve({ ok: false, rows: [] })
    ]);

    const storedCampaigns = storedResult;
    const metaLiveFetchSucceeded = metaResult.ok;
    const liveCampaigns = metaResult.rows.map(mc => {
      let b = 0;
      if (mc.daily_budget) {
        b = parseInt(mc.daily_budget, 10) / 100;
      } else if (mc.adsets?.data?.length > 0 && mc.adsets.data[0].daily_budget) {
        b = parseInt(mc.adsets.data[0].daily_budget, 10) / 100;
      }

      const firstAd = mc.ads?.data?.[0] || null;
      const creative = metaAdsService.extractCreativeDetails(firstAd?.creative);
      const ins = mc.insights?.data?.[0] || null;

      return {
        id: mc.id,
        meta_campaign_id: mc.id,
        name: mc.name,
        destinationType: mc.objective || 'META_CAMPAIGN',
        dailyBudget: b,
        spend: Number(ins?.spend || 0),
        impressions: Number(ins?.impressions || 0),
        reach: Number(ins?.reach || 0),
        clicks: Number(ins?.clicks || 0),
        approved: true,
        published: true,
        status: mc.status || 'PAUSED',
        imageUrl: creative.posterUrl || creative.thumbnailUrl || '',
        thumbnailUrl: creative.thumbnailUrl || creative.posterUrl || '',
        headline: creative.headline || '',
        primaryText: creative.primaryText || '',
        callToActionType: creative.callToActionType || '',
        source: 'META_LIVE'
      };
    });

    // Merge without duplicates (favor stored campaign for draft metadata, but sync published status and live status)
    const liveById = new Map(liveCampaigns.map(lc => [lc.id, lc]));
    
    // For stored campaigns that have been published to Meta:
    // Only clean up deleted/archived campaigns when live Meta sync actually succeeded
    const validStored = [];
    for (const c of storedCampaigns) {
      if (c.meta_campaign_id) {
        if (metaLiveFetchSucceeded && !liveById.has(c.meta_campaign_id)) {
          // Campaign was deleted/archived on Meta! Auto-delete from DB so it doesn't linger
          try {
            await db.collection('ad_campaigns').doc(c.id).delete();
            console.log(`[Ads Sync] Auto-cleaned deleted Meta campaign ${c.meta_campaign_id} (doc: ${c.id})`);
          } catch (cleanErr) {
            console.warn('[Ads Sync] Failed to delete orphaned campaign doc:', cleanErr.message);
          }
          continue; // do not include in response
        }
        const live = liveById.get(c.meta_campaign_id);
        if (live) {
          validStored.push({
            ...c,
            status: live.status,
            dailyBudget: live.dailyBudget || c.dailyBudget,
            spend: live.spend || 0,
            impressions: live.impressions || 0,
            reach: live.reach || 0,
            clicks: live.clicks || 0,
            source: 'META_LIVE'
          });
        } else {
          validStored.push(c);
        }
      } else {
        // Unsaved or unpublished local draft
        validStored.push(c);
      }
    }

    const storedMetaIds = new Set(validStored.map(c => c.meta_campaign_id || c.id));
    const combined = [
      ...validStored,
      ...liveCampaigns.filter(lc => !storedMetaIds.has(lc.id))
    ];

    campaignsCache = { data: combined, expiresAt: Date.now() + ADS_CACHE_TTL_MS };
    res.json(combined);
  } catch (err) {
    res.json([]);
  }
});

router.post('/campaigns/draft', async (req, res) => {
  try {
    const campaignData = {
      ...req.body,
      status: 'DRAFT',
      approved: false, // Strict requirement: Not published without manual approval
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    const docRef = await db.collection('ad_campaigns').add(campaignData);
    invalidateAdsCache();
    res.json({ success: true, id: docRef.id, campaign: { id: docRef.id, ...campaignData } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/campaigns/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const updates = {
      ...req.body,
      approved: false, // Invalidate approval on material setting changes
      updated_at: new Date().toISOString()
    };

    await db.collection('ad_campaigns').doc(id).update(updates);
    invalidateAdsCache();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/campaigns/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const isLiveQuery = req.query.live === '1';
    let deletedFromMeta = false;
    let metaCampaignId = isLiveQuery ? id : null;

    const docRef = db.collection('ad_campaigns').doc(id);
    const docSnap = await docRef.get().catch(() => null);
    if (docSnap && docSnap.exists) {
      const data = docSnap.data() || {};
      if (data.meta_campaign_id) {
        metaCampaignId = data.meta_campaign_id;
      }
      await docRef.delete();
    }

    // If it's a published Meta campaign (or linked to one), delete from Meta Ads Manager too
    if (metaCampaignId) {
      await metaAdsService.deleteCampaignOnMeta(metaCampaignId);
      deletedFromMeta = true;

      // Also clean up any Firestore doc matching meta_campaign_id
      try {
        const linkedSnap = await db.collection('ad_campaigns').where('meta_campaign_id', '==', metaCampaignId).get();
        await Promise.all(linkedSnap.docs.map(d => d.ref.delete()));
      } catch (_) {}
    }

    invalidateAdsCache();
    res.json({
      success: true,
      deletedFromMeta,
      message: deletedFromMeta
        ? 'Campaign deleted from Meta Ads Manager and local records.'
        : 'Campaign draft deleted successfully.'
    });
  } catch (err) {
    const metaErr = err.response?.data?.error;
    const msg = metaErr?.error_user_msg || metaErr?.message || err.message;
    console.error('Campaign Delete Error:', err.response?.data || err.message);
    res.status(500).json({ error: msg });
  }
});

/**
 * 6. Explicit Campaign Manual Approval
 */
router.post('/campaigns/:id/approve', async (req, res) => {
  try {
    const { id } = req.params;
    const { approvedBy = 'Admin' } = req.body;

    await db.collection('ad_campaigns').doc(id).update({
      approved: true,
      approved_by: approvedBy,
      approved_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });
    invalidateAdsCache();

    res.json({ success: true, message: 'Campaign successfully approved and ready for publishing.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * 7. Publish Campaign to Meta Marketing API
 */
router.post('/campaigns/:id/publish', async (req, res) => {
  let createdMetaCampaignId = null;
  try {
    const { id } = req.params;
    const campDoc = await db.collection('ad_campaigns').doc(id).get();
    if (!campDoc.exists) return res.status(404).json({ error: 'Campaign draft not found' });

    const c = campDoc.data();

    if (!c.approved) {
      return res.status(400).json({
        error: 'Manual approval required before publishing campaign to Meta. Please review and approve.'
      });
    }

    if (c.published && c.meta_campaign_id) {
      return res.status(400).json({ error: 'This campaign is already published to Meta.' });
    }

    if (!c.adAccountId || !c.pageId) {
      return res.status(400).json({ error: 'Ad Account ID and Facebook Page ID are required to publish.' });
    }

    // Step 1: Determine Meta Objective, Optimization Goal & CTA based on Destination / Objective
    const destination = c.destinationType || 'WHATSAPP';
    const objectiveMap = {
      WHATSAPP: { metaObjective: 'OUTCOME_ENGAGEMENT', optimizationGoal: 'CONVERSATIONS', destinationType: 'WHATSAPP', defaultCta: 'WHATSAPP_MESSAGE' },
      AWARENESS: { metaObjective: 'OUTCOME_AWARENESS', optimizationGoal: 'REACH', destinationType: 'WEBSITE', defaultCta: 'LEARN_MORE' },
      WEBSITE: { metaObjective: 'OUTCOME_TRAFFIC', optimizationGoal: 'LINK_CLICKS', destinationType: 'WEBSITE', defaultCta: 'LEARN_MORE' },
      ENGAGEMENT: { metaObjective: 'OUTCOME_ENGAGEMENT', optimizationGoal: 'POST_ENGAGEMENT', destinationType: 'UNDEFINED', defaultCta: 'LEARN_MORE' },
      LEAD_GENERATION: { metaObjective: 'OUTCOME_LEADS', optimizationGoal: 'LEAD_GENERATION', destinationType: 'UNDEFINED', defaultCta: 'SIGN_UP' },
      APP_PROMOTION: { metaObjective: 'OUTCOME_APP_PROMOTION', optimizationGoal: 'LINK_CLICKS', destinationType: 'WEBSITE', defaultCta: 'INSTALL_MOBILE_APP' },
      SALES: { metaObjective: 'OUTCOME_SALES', optimizationGoal: 'LINK_CLICKS', destinationType: 'WEBSITE', defaultCta: 'SHOP_NOW' }
    };
    const mapped = objectiveMap[destination] || {
      metaObjective: c.objective || 'OUTCOME_LEADS',
      optimizationGoal: 'LEAD_GENERATION',
      destinationType: destination,
      defaultCta: 'LEARN_MORE'
    };
    const metaObjective = mapped.metaObjective;
    const optimizationGoal = mapped.optimizationGoal;
    const destinationType = mapped.destinationType;

    // Step 1: Create Meta Campaign
    const metaCamp = await metaAdsService.createCampaign(c.adAccountId, {
      name: c.name,
      objective: metaObjective,
      status: 'PAUSED'
    });
    createdMetaCampaignId = metaCamp?.id || null;

    // Step 2: Create Meta Ad Set
    const dailyBudgetCents = Math.round(Number(c.dailyBudget || 500) * 100);
    const metaAdSet = await metaAdsService.createAdSet(c.adAccountId, {
      campaignId: metaCamp.id,
      name: `${c.name} - AdSet`,
      dailyBudgetInCents: dailyBudgetCents,
      optimizationGoal: optimizationGoal,
      targeting: c.targeting,
      destinationType: destinationType,
      pageId: c.pageId,
      whatsappPhoneNumber: c.whatsappPhoneNumber || envManager.getEnv('WHATSAPP_PHONE_NUMBER_ID', ''),
      startTime: c.startTime || undefined,
      endTime: c.endTime || undefined
    });

    // Step 3: Upload local video if needed, then create Meta Ad Creative (IMAGE or VIDEO)
    const isVideoDraft = String(c.mediaType || '').toUpperCase() === 'VIDEO' || Boolean(c.videoId || c.videoUrl);
    let resolvedVideoId = c.videoId || '';
    if (isVideoDraft && !resolvedVideoId && c.videoUrl && String(c.videoUrl).startsWith('/uploads/')) {
      const localVideoPath = path.join(process.cwd(), 'public', String(c.videoUrl).replace(/^\/+/, ''));
      if (fs.existsSync(localVideoPath)) {
        const videoBuf = fs.readFileSync(localVideoPath);
        const ext = path.extname(localVideoPath).toLowerCase();
        const mime = ext === '.mov' ? 'video/quicktime' : 'video/mp4';
        const uploaded = await metaAdsService.uploadAdVideo(
          c.adAccountId,
          videoBuf,
          path.basename(localVideoPath),
          mime
        );
        resolvedVideoId = uploaded.id;
      }
    }

    const resolvedIgActorId = c.instagramActorId || await metaAdsService.resolvePageInstagramActorId(c.pageId);

    const metaCreative = await metaAdsService.createAdCreative(c.adAccountId, {
      name: `${c.name} - Creative`,
      pageId: c.pageId,
      instagramActorId: resolvedIgActorId || null,
      mediaType: isVideoDraft ? 'VIDEO' : 'IMAGE',
      videoId: resolvedVideoId || undefined,
      thumbnailHash: c.thumbnailHash || undefined,
      thumbnailUrl: c.thumbnailUrl || undefined,
      imageHash: c.imageHash,
      imageUrl: c.imageUrl,
      headline: c.headline,
      primaryText: c.primaryText,
      description: c.description,
      callToActionType: c.callToActionType || mapped.defaultCta,
      whatsappPhoneNumber: c.whatsappPhoneNumber || envManager.getEnv('WHATSAPP_PHONE_NUMBER_ID', ''),
      websiteUrl: c.websiteUrl,
      leadGenFormId: c.leadGenFormId,
      welcomeMessage: c.welcomeMessage || '',
      prefilledMessage: c.prefilledMessage || '',
      advantageMusic: Boolean(c.advantageMusic)
    });

    // Step 4: Create Meta Ad
    const metaAd = await metaAdsService.createAd(c.adAccountId, {
      name: `${c.name} - Ad`,
      adSetId: metaAdSet.id,
      creativeId: metaCreative.id,
      status: 'PAUSED' // Delivery only activated upon explicit user authorization
    });

    // Step 5: Save Published Details in Firestore
    await db.collection('ad_campaigns').doc(id).update({
      status: 'PAUSED',
      published: true,
      meta_campaign_id: metaCamp.id,
      meta_adset_id: metaAdSet.id,
      meta_creative_id: metaCreative.id,
      meta_ad_id: metaAd.id,
      published_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });
    invalidateAdsCache();

    res.json({
      success: true,
      metaCampaignId: metaCamp.id,
      metaAdSetId: metaAdSet.id,
      metaAdId: metaAd.id
    });
  } catch (err) {
    // Roll back orphan Meta campaign if AdSet/Creative/Ad creation failed
    if (createdMetaCampaignId) {
      const token = metaAdsService.getMetaAccessToken();
      if (token) {
        await axios.delete(`${metaAdsService.getGraphBaseUrl()}/${createdMetaCampaignId}`, {
          params: { access_token: token }
        }).catch(() => {});
      }
      invalidateAdsCache();
    }
    const metaErr = err.response?.data?.error;
    const errorDetails = metaErr?.error_user_msg || metaErr?.message || err.message;
    console.error('Meta Publish Error:', metaErr || err.message);
    sendSystemAlert({
      category: 'META',
      title: 'Meta Ads Campaign Publish Failed',
      message: errorDetails,
      details: JSON.stringify(metaErr || {}, null, 2)
    }).catch(() => {});
    res.status(500).json({ error: errorDetails });
  }
});

/**
 * 7b. Update an already-published Live Meta Campaign
 */
router.put('/campaigns/:id/live', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await metaAdsService.updateLiveCampaign(id, req.body || {});

    try {
      const snap = await db.collection('ad_campaigns').where('meta_campaign_id', '==', id).limit(1).get();
      if (!snap.empty) {
        await snap.docs[0].ref.update({
          ...req.body,
          updated_at: new Date().toISOString()
        });
      } else {
        await db.collection('ad_campaigns').add({
          meta_campaign_id: id,
          name: req.body?.name || '',
          aiProfileId: req.body?.aiProfileId || '',
          leadType: req.body?.leadType || 'AUTO',
          welcomeMessage: req.body?.welcomeMessage || '',
          prefilledMessage: req.body?.prefilledMessage || '',
          primaryText: req.body?.primaryText || '',
          headline: req.body?.headline || '',
          description: req.body?.description || '',
          dailyBudget: req.body?.dailyBudget || '',
          published: true,
          status: 'PAUSED',
          source: 'META_LIVE',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        });
      }
    } catch (syncErr) {
      console.warn('[Meta Ads] Firestore sync warning after live update:', syncErr.message);
    }

    invalidateAdsCache();
    res.json({ success: true, ...result });
  } catch (err) {
    const metaErr = err.response?.data?.error;
    const msg = metaErr?.error_user_msg || metaErr?.message || err.message;
    console.error('Meta Live Campaign Update Error:', err.response?.data || err.message);
    res.status(400).json({ error: msg });
  }
});

/**
 * 8. Pause / Resume Campaign in Meta
 */
router.post('/campaigns/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body; // 'ACTIVE' or 'PAUSED'

    if (!['ACTIVE', 'PAUSED'].includes(status)) {
      return res.status(400).json({ error: "Status must be 'ACTIVE' or 'PAUSED'" });
    }

    let metaCampaignId = id;

    // Check if ID exists in Firestore
    try {
      const campDoc = await db.collection('ad_campaigns').doc(id).get();
      if (campDoc.exists) {
        const c = campDoc.data();
        if (c.meta_campaign_id) {
          metaCampaignId = c.meta_campaign_id;
        }
        await db.collection('ad_campaigns').doc(id).update({
          status: status,
          updated_at: new Date().toISOString()
        });
      }
    } catch (dbErr) {
      console.warn('[Ads Status] Firestore lookup skipped or failed:', dbErr.message);
    }

    // Direct toggle on Meta Graph API
    await metaAdsService.updateCampaignStatus(metaCampaignId, status);
    invalidateAdsCache();

    res.json({ success: true, status, id: metaCampaignId });
  } catch (err) {
    const errMsg = err.response?.data?.error?.message || err.message;
    console.error('[Ads Status Error]:', err.response?.data || err.message);
    sendSystemAlert({
      category: 'META',
      title: 'Meta Ads Status Update Failed',
      message: errMsg
    }).catch(() => {});
    res.status(500).json({ error: errMsg });
  }
});

/**
 * 8b. Merged Campaign Details & Ad Poster Creative (Firestore Draft + Live Meta Graph API)
 */
router.get('/campaigns/:id/details', async (req, res) => {
  try {
    const { id } = req.params;
    let stored = null;
    try {
      const directDoc = await db.collection('ad_campaigns').doc(id).get();
      if (directDoc.exists) {
        stored = { id: directDoc.id, ...directDoc.data() };
      } else {
        const snap = await db.collection('ad_campaigns').where('meta_campaign_id', '==', id).limit(1).get();
        if (!snap.empty) {
          stored = { id: snap.docs[0].id, ...snap.docs[0].data() };
        }
      }
    } catch (dbErr) {
      console.warn('[Ads Details] Firestore lookup warning:', dbErr.message);
    }

    const metaId = stored?.meta_campaign_id || (stored && !stored.published ? '' : id);
    let live = null;
    if (metaId && metaAdsService.isMetaAdsConfigured()) {
      try {
        live = await metaAdsService.getCampaignDetails(metaId);
      } catch (metaErr) {
        console.warn('[Ads Details] Meta Graph lookup warning:', metaErr.response?.data?.error?.message || metaErr.message);
      }
    }

    if (!stored && !live) {
      return res.status(404).json({ success: false, error: 'Campaign details not found.' });
    }

    const storedLocations = Array.isArray(stored?.selectedLocations)
      ? stored.selectedLocations.map((l) => (typeof l === 'string' ? l : `${l.name || ''}${l.radiusKm ? ` (+${l.radiusKm}km)` : ''}`)).filter(Boolean)
      : (stored?.locations ? (Array.isArray(stored.locations) ? stored.locations : [String(stored.locations)]) : []);

    const storedInterests = Array.isArray(stored?.interests)
      ? stored.interests.map((i) => (typeof i === 'string' ? i : i.name)).filter(Boolean)
      : (typeof stored?.interests === 'string' && stored.interests.trim()
          ? stored.interests.split(',').map((s) => s.trim()).filter(Boolean)
          : []);

    const storedVideoUrl = stored?.videoUrl || '';
    const isVideoAd = Boolean(live?.isVideo || String(stored?.mediaType || '').toUpperCase() === 'VIDEO' || storedVideoUrl);
    const fallbackAds = stored ? [{
      name: stored.name || 'Draft Ad',
      videoUrl: storedVideoUrl,
      isVideo: isVideoAd,
      posterUrl: stored.thumbnailUrl || stored.imageUrl || ''
    }] : [];

    const details = {
      id: live?.id || stored?.id || id,
      meta_campaign_id: live?.meta_campaign_id || stored?.meta_campaign_id || '',
      name: live?.name || stored?.name || 'Untitled Campaign',
      status: live?.status || stored?.status || 'DRAFT',
      source: live ? 'META_LIVE' : (stored?.source || 'DRAFT'),
      objective: live?.objective || stored?.objective || stored?.destinationType || '',
      dailyBudget: live?.dailyBudget || Number(stored?.dailyBudget || stored?.budget || 0) || 0,
      startTime: live?.startTime || stored?.startTime || stored?.startDate || stored?.created_at || '',
      posterUrl: live?.posterUrl || stored?.thumbnailUrl || stored?.imageUrl || stored?.posterUrl || '',
      thumbnailUrl: live?.thumbnailUrl || stored?.thumbnailUrl || stored?.imageUrl || '',
      videoUrl: storedVideoUrl,
      isVideo: isVideoAd,
      fallbackAds,
      headline: live?.headline || stored?.headline || '',
      primaryText: live?.primaryText || stored?.primaryText || '',
      description: live?.description || stored?.description || '',
      callToActionType: live?.callToActionType || stored?.callToActionType || (stored?.destinationType === 'WHATSAPP' ? 'WHATSAPP_MESSAGE' : ''),
      locations: (live?.locations && live.locations.length > 0) ? live.locations : storedLocations,
      ageMin: live?.ageMin || stored?.ageMin || null,
      ageMax: live?.ageMax || stored?.ageMax || null,
      gender: live?.gender || stored?.gender || 'ALL',
      interests: (live?.interests && live.interests.length > 0) ? live.interests : storedInterests,
      linkUrl: live?.linkUrl || stored?.websiteUrl || '',
      welcomeMessage: stored?.welcomeMessage || live?.welcomeMessage || '',
      prefilledMessage: stored?.prefilledMessage || live?.prefilledMessage || '',
      advantageMusic: Boolean(stored?.advantageMusic),
      aiProfileId: stored?.aiProfileId || '',
      leadType: stored?.leadType || 'AUTO'
    };

    res.json({ success: true, details });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * 9. Campaign Insights / Analytics
 */
router.get('/campaigns/:id/insights', async (req, res) => {
  try {
    const { id } = req.params;
    const datePreset = ['today', 'last_30d', 'maximum'].includes(req.query.datePreset) ? req.query.datePreset : 'maximum';
    let metaCampaignId = id;
    let c = {};

    try {
      const campDoc = await db.collection('ad_campaigns').doc(id).get();
      if (campDoc.exists) {
        c = campDoc.data();
        if (c.meta_campaign_id) {
          metaCampaignId = c.meta_campaign_id;
        }
      }
    } catch (dbErr) {
      console.warn('[Ads Insights] Firestore lookup skipped:', dbErr.message);
    }

    let metaInsights = null;
    if (metaCampaignId) {
      try {
        metaInsights = await metaAdsService.getCampaignInsights(metaCampaignId, datePreset);
      } catch (e) {
        console.warn('Meta Insights warning:', e.message);
      }
    }

    // Query CRM Firestore for attributed WhatsApp conversations and leads
    let attributedLeadsCount = 0;
    try {
      const leadsSnap = await db.collection('leads')
        .where('campaign_id', '==', id)
        .get();
      attributedLeadsCount = leadsSnap.size;
    } catch (e) {}

    res.json({
      success: true,
      datePreset,
      dailyBudget: Number(c.dailyBudget || c.budget || 0) || 0,
      metaInsights: metaInsights || {
        spend: '0.00',
        impressions: '0',
        reach: '0',
        clicks: '0',
        cpc: '0.00',
        frequency: '0',
        daily_series: []
      },
      attributedLeadsCount,
      campaign: c
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
