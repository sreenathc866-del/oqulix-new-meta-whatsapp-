/**
 * Meta Marketing API Service
 * Supports Facebook & Instagram Ads creation, editing, pausing/resuming,
 * insights reporting, Click-to-WhatsApp ads, and Lead Gen forms.
 * Dynamically reads credentials & API version from .env on every call.
 */
const axios = require('axios');
const FormData = require('form-data');
const envManager = require('../config/env-manager');

const META_ADS_ENV_KEYS = [
  'META_ADS_ACCESS_TOKEN',
  'META_AD_ACCOUNT_ID',
  'META_GRAPH_API_VERSION',
  'COMPANY_WEBSITE_URL'
];

envManager.onEnvChange((event) => {
  if (event.hasAny(META_ADS_ENV_KEYS) || event.fileExists === false) {
    if (isMetaAdsConfigured()) {
      console.log(
        `[Meta Ads] Configuration updated from .env -> adAccountId=${getConfiguredAdAccountId() || '(auto)'}, version=${getGraphApiVersion()}`
      );
    } else {
      console.warn('[Meta Ads] META_ADS_ACCESS_TOKEN removed/cleared from .env -> Meta Ads disconnected.');
    }
  }
});

function getGraphApiVersion() {
  return envManager.getEnv('META_GRAPH_API_VERSION', 'v20.0');
}

function getGraphBaseUrl() {
  return `https://graph.facebook.com/${getGraphApiVersion()}`;
}

/**
 * Returns the Meta Ads access token strictly from META_ADS_ACCESS_TOKEN in .env.
 * If removed or cleared, Meta Ads cleanly disconnects.
 */
function getMetaAccessToken() {
  return envManager.getEnv('META_ADS_ACCESS_TOKEN', '');
}

function getConfiguredAdAccountId() {
  return envManager.getEnv('META_AD_ACCOUNT_ID', '');
}

function isMetaAdsConfigured() {
  return Boolean(getMetaAccessToken());
}

function getMetaAdsStatus() {
  return {
    configured: isMetaAdsConfigured(),
    adAccountId: getConfiguredAdAccountId() || null,
    graphApiVersion: getGraphApiVersion()
  };
}

function normalizeAdAccountId(id) {
  const clean = String(id || '').trim();
  if (!clean) return '';
  return clean.startsWith('act_') ? clean : `act_${clean}`;
}

/**
 * Get connected Ad Accounts accessible by the access token.
 * Prioritizes META_AD_ACCOUNT_ID from .env when set.
 */
async function getAdAccounts() {
  const token = getMetaAccessToken();
  if (!token) throw new Error('META_ADS_ACCESS_TOKEN missing in .env');

  const graphBaseUrl = getGraphBaseUrl();
  const configuredId = getConfiguredAdAccountId();
  const normalizedConfigured = normalizeAdAccountId(configuredId);
  const configuredDigits = normalizedConfigured.replace(/^act_/, '');

  let accounts = [];
  try {
    const response = await axios.get(`${graphBaseUrl}/me/adaccounts`, {
      params: {
        fields: 'id,account_id,name,account_status,currency,timezone_name,amount_spent,balance,funding_source_details,min_daily_budget,business{id,name}',
        access_token: token
      }
    });

    accounts = response.data?.data || [];
  } catch (err) {
    console.warn('[Meta Ads] /me/adaccounts call warning:', err.response?.data?.error?.message || err.message);
  }

  // If META_AD_ACCOUNT_ID is specified in .env, prioritize it first (or fetch it directly)
  if (normalizedConfigured) {
    const matchIdx = accounts.findIndex(
      (a) => a.id === normalizedConfigured || String(a.account_id) === configuredDigits
    );
    if (matchIdx !== -1) {
      const [matched] = accounts.splice(matchIdx, 1);
      return [matched, ...accounts];
    }

    try {
      const directRes = await axios.get(`${graphBaseUrl}/${normalizedConfigured}`, {
        params: {
          fields: 'id,account_id,name,account_status,currency,timezone_name,amount_spent,balance,funding_source_details,min_daily_budget,business{id,name}',
          access_token: token
        }
      });
      if (directRes.data && directRes.data.id) {
        return [directRes.data, ...accounts];
      }
    } catch (directErr) {
      console.warn('[Meta Ads] Direct ad account lookup warning:', directErr.response?.data?.error?.message || directErr.message);
    }
  }

  return accounts;
}

/**
 * Get connected Facebook Pages and their linked Instagram Professional Accounts.
 */
async function getPagesAndInstagramAccounts() {
  const token = getMetaAccessToken();
  if (!token) throw new Error('META_ADS_ACCESS_TOKEN missing in .env');
  const graphBaseUrl = getGraphBaseUrl();

  const response = await axios.get(`${graphBaseUrl}/me/accounts`, {
    params: {
      fields: 'id,name,phone,access_token,category,instagram_business_account{id,username,profile_picture_url},connected_instagram_account{id,username,profile_picture_url},whatsapp_business_account{id,name}',
      access_token: token
    }
  });

  const pages = response.data?.data || [];
  const configuredWabaId = envManager.getEnv('WHATSAPP_BUSINESS_ACCOUNT_ID', '');
  const waToken = envManager.getEnv('WHATSAPP_ACCESS_TOKEN', '') || token;
  const configuredAdAccountId = normalizeAdAccountId(getConfiguredAdAccountId());

  // Also inspect existing AdSets in the Ad Account to discover all WhatsApp numbers linked via promoted_object
  let adSetPromotedObjects = [];
  if (configuredAdAccountId) {
    try {
      const adsetsRes = await axios.get(`${graphBaseUrl}/${configuredAdAccountId}/adsets`, {
        params: { fields: 'promoted_object', limit: 30, access_token: token }
      });
      adSetPromotedObjects = (adsetsRes.data?.data || [])
        .map(a => a.promoted_object)
        .filter(Boolean);
    } catch (_) {}
  }

  // Fetch all WhatsApp numbers linked to each Page (WABA Cloud API + Page + AdSet promoted_objects)
  await Promise.all(pages.map(async (page) => {
    const seenDigits = new Set();
    const numbersList = [];
    const addNum = (rawNum, note = '') => {
      const clean = String(rawNum || '').trim();
      const digits = clean.replace(/[^0-9]/g, '');
      if (!digits || seenDigits.has(digits)) return;
      seenDigits.add(digits);
      const formatted = clean.startsWith('+') ? clean : `+${digits}`;
      numbersList.push({
        number: formatted,
        digits,
        note
      });
    };

    const wabaRes = (page.whatsapp_business_account?.id || configuredWabaId)
      ? await axios.get(`${graphBaseUrl}/${page.whatsapp_business_account?.id || configuredWabaId}/phone_numbers`, {
          params: { fields: 'id,display_phone_number,verified_name', access_token: waToken }
        }).catch(() => ({ data: { data: [] } }))
      : { data: { data: [] } };

    for (const item of (wabaRes.data?.data || [])) {
      addNum(item.display_phone_number || item.phone_number, 'Cloud API account');
    }
    if (page.phone) {
      addNum(page.phone, '');
    }
    for (const po of adSetPromotedObjects) {
      if (String(po.page_id || '') === String(page.id) && po.whatsapp_phone_number) {
        addNum(po.whatsapp_phone_number, '');
      }
    }

    page.whatsapp_numbers = numbersList;

    // Resolve Instagram Actor ID & connection type for Advantage+ / Instagram placements
    let resolvedIgId = '';
    let igConnType = 'none';
    if (page.instagram_business_account?.id) {
      resolvedIgId = String(page.instagram_business_account.id);
      igConnType = 'business';
    } else if (page.connected_instagram_account?.id) {
      resolvedIgId = String(page.connected_instagram_account.id);
      igConnType = 'connected';
    } else if (page.access_token) {
      try {
        const igRes = await axios.get(`${graphBaseUrl}/${page.id}`, {
          params: {
            fields: 'instagram_accounts{id,username},page_backed_instagram_accounts{id}',
            access_token: page.access_token
          }
        });
        const igData = igRes.data || {};
        if (igData.instagram_accounts?.data?.[0]?.id) {
          resolvedIgId = String(igData.instagram_accounts.data[0].id);
          igConnType = 'page_instagram';
          page.instagram_account_fallback = igData.instagram_accounts.data[0];
        } else if (igData.page_backed_instagram_accounts?.data?.[0]?.id) {
          resolvedIgId = String(igData.page_backed_instagram_accounts.data[0].id);
          igConnType = 'page_backed';
          page.page_backed_instagram_account = igData.page_backed_instagram_accounts.data[0];
        }
      } catch (_) {}
    }
    page.resolved_instagram_actor_id = resolvedIgId || null;
    page.instagram_connection_type = igConnType;
  }));

  return pages;
}

/**
 * Resolve the best Instagram Actor ID for a given Facebook Page ID.
 */
async function resolvePageInstagramActorId(pageId) {
  if (!pageId) return null;
  const token = getMetaAccessToken();
  if (!token) return null;
  const graphBaseUrl = getGraphBaseUrl();

  try {
    const pages = await getPagesAndInstagramAccounts();
    const match = pages.find((p) => String(p.id) === String(pageId));
    if (match?.resolved_instagram_actor_id) {
      return String(match.resolved_instagram_actor_id);
    }
  } catch (_) {}

  try {
    const res = await axios.get(`${graphBaseUrl}/${pageId}`, {
      params: {
        fields: 'instagram_business_account{id},connected_instagram_account{id},instagram_accounts{id},page_backed_instagram_accounts{id}',
        access_token: token
      }
    });
    const d = res.data || {};
    const id =
      d.instagram_business_account?.id ||
      d.connected_instagram_account?.id ||
      d.instagram_accounts?.data?.[0]?.id ||
      d.page_backed_instagram_accounts?.data?.[0]?.id ||
      null;
    return id ? String(id) : null;
  } catch (_) {
    return null;
  }
}

/**
 * Search interest targeting or location targeting using Meta's search API.
 * When type === 'adgeolocation' and country_code is provided, runs local + global searches
 * in parallel, deduplicates, and ranks results in the user's region & country first.
 */
async function searchTargeting(type = 'adinterest', query, options = {}) {
  const token = getMetaAccessToken();
  if (!token) throw new Error('META_ADS_ACCESS_TOKEN missing in .env');

  const graphBaseUrl = getGraphBaseUrl();
  const countryCode = String(options.country_code || '').trim().toUpperCase();
  const regionName = String(options.region || '').trim().toLowerCase();

  if (type === 'adgeolocation' && countryCode) {
    const [localRes, globalRes] = await Promise.all([
      axios.get(`${graphBaseUrl}/search`, {
        params: {
          type,
          q: query,
          country_code: countryCode,
          limit: 15,
          access_token: token
        }
      }).catch(() => ({ data: { data: [] } })),
      axios.get(`${graphBaseUrl}/search`, {
        params: {
          type,
          q: query,
          limit: 15,
          access_token: token
        }
      }).catch(() => ({ data: { data: [] } }))
    ]);

    const seen = new Set();
    const combined = [];
    for (const item of [...(localRes.data?.data || []), ...(globalRes.data?.data || [])]) {
      const dedupeKey = item.key || `${item.name}|${item.region || ''}|${item.country_code || ''}|${item.type || ''}`.toLowerCase();
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const itemCountry = String(item.country_code || '').toUpperCase();
      const itemRegion = String(item.region || '').toLowerCase();
      const isLocalCountry = Boolean(countryCode && itemCountry === countryCode);
      const isLocalRegion = Boolean(
        isLocalCountry && regionName && itemRegion && (itemRegion.includes(regionName) || regionName.includes(itemRegion))
      );

      combined.push({
        ...item,
        is_local_country: isLocalCountry,
        is_local_region: isLocalRegion
      });
    }

    combined.sort((a, b) => {
      if (a.is_local_region !== b.is_local_region) return a.is_local_region ? -1 : 1;
      if (a.is_local_country !== b.is_local_country) return a.is_local_country ? -1 : 1;
      return 0;
    });
    return combined;
  }

  if (type === 'detailed' || type === 'all') {
    const cleanAccountId = normalizeAdAccountId(options.adAccountId || getConfiguredAdAccountId());
    const [tsRes, intRes] = await Promise.all([
      cleanAccountId
        ? axios.get(`${graphBaseUrl}/${cleanAccountId}/targetingsearch`, {
            params: { q: query, access_token: token }
          }).catch(() => ({ data: { data: [] } }))
        : Promise.resolve({ data: { data: [] } }),
      axios.get(`${graphBaseUrl}/search`, {
        params: { type: 'adinterest', q: query, limit: 15, access_token: token }
      }).catch(() => ({ data: { data: [] } }))
    ]);

    const seen = new Set();
    const combined = [];
    for (const item of [...(tsRes.data?.data || []), ...(intRes.data?.data || [])]) {
      const normType = String(item.type || 'interests').toLowerCase();
      const dedupeKey = `${normType}:${item.id || item.name}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      combined.push({
        ...item,
        type: normType
      });
    }
    return combined;
  }

  const response = await axios.get(`${graphBaseUrl}/search`, {
    params: {
      type,
      q: query,
      limit: 15,
      access_token: token
    }
  });

  return response.data?.data || [];
}

/**
 * Browse Meta's full Detailed Targeting tree (Demographics, Interests, Behaviors).
 */
async function browseTargeting(adAccountId) {
  const token = getMetaAccessToken();
  if (!token) throw new Error('META_ADS_ACCESS_TOKEN missing in .env');
  const cleanAccountId = normalizeAdAccountId(adAccountId || getConfiguredAdAccountId());
  if (!cleanAccountId) throw new Error('META_AD_ACCOUNT_ID missing in .env');

  const response = await axios.get(`${getGraphBaseUrl()}/${cleanAccountId}/targetingbrowse`, {
    params: { access_token: token }
  });
  return response.data?.data || [];
}

/**
 * Extract normalized poster image, copy, headline, description, and CTA from a Meta Ad Creative.
 */
function extractCreativeDetails(creative) {
  if (!creative || typeof creative !== 'object') {
    return {
      posterUrl: '',
      thumbnailUrl: '',
      headline: '',
      primaryText: '',
      description: '',
      callToActionType: '',
      linkUrl: ''
    };
  }
  const oss = creative.object_story_spec || {};
  const linkData = oss.link_data || {};
  const videoData = oss.video_data || {};
  const photoData = oss.photo_data || {};

  const posterUrl =
    creative.image_url ||
    linkData.picture ||
    photoData.url ||
    videoData.image_url ||
    creative.thumbnail_url ||
    '';
  const thumbnailUrl = creative.thumbnail_url || posterUrl || '';
  const headline = creative.title || linkData.name || videoData.title || creative.name || '';
  const primaryText = creative.body || linkData.message || videoData.message || photoData.caption || '';
  const description = linkData.description || videoData.link_description || '';
  const callToActionType =
    creative.call_to_action_type ||
    linkData.call_to_action?.type ||
    videoData.call_to_action?.type ||
    '';
  const linkUrl =
    linkData.link ||
    videoData.call_to_action?.value?.link ||
    '';

  let welcomeMessage = '';
  let prefilledMessage = '';
  const rawPwm =
    linkData.page_welcome_message ||
    videoData.page_welcome_message ||
    oss.page_welcome_message ||
    creative.page_welcome_message ||
    '';
  if (rawPwm) {
    try {
      const pwm = typeof rawPwm === 'string' ? JSON.parse(rawPwm) : rawPwm;
      welcomeMessage = pwm?.text_format?.message?.text || '';
      prefilledMessage =
        pwm?.text_format?.message?.autofill_message?.content ||
        pwm?.autofill_message?.content ||
        pwm?.text_format?.autofill_message?.text ||
        pwm?.text_format?.message?.ice_breakers?.[0]?.title ||
        '';
    } catch (_) {}
  }

  return {
    posterUrl,
    thumbnailUrl,
    headline,
    primaryText,
    description,
    callToActionType,
    linkUrl,
    welcomeMessage,
    prefilledMessage,
    videoId: videoData.video_id || '',
    isVideo: Boolean(videoData.video_id)
  };
}

function summarizeTargeting(targeting) {
  if (!targeting || typeof targeting !== 'object') {
    return { locations: [], ageMin: null, ageMax: null, gender: 'ALL', interests: [] };
  }
  const geo = targeting.geo_locations || {};
  const locations = [];
  if (Array.isArray(geo.cities)) {
    geo.cities.forEach((c) => {
      const r = c.region ? `, ${c.region}` : '';
      const rad = c.radius ? ` (+${c.radius}${c.distance_unit === 'mile' ? 'mi' : 'km'})` : '';
      locations.push(`${c.name || c.key}${r}${rad}`);
    });
  }
  if (Array.isArray(geo.regions)) {
    geo.regions.forEach((r) => locations.push(r.name || r.key));
  }
  if (Array.isArray(geo.countries)) {
    geo.countries.forEach((c) => locations.push(c));
  }
  if (Array.isArray(geo.custom_locations)) {
    geo.custom_locations.forEach((cl) => {
      locations.push(cl.name || `${cl.latitude?.toFixed?.(2)}, ${cl.longitude?.toFixed?.(2)} (+${cl.radius || 10}${cl.distance_unit === 'mile' ? 'mi' : 'km'})`);
    });
  }

  let gender = 'ALL';
  if (Array.isArray(targeting.genders) && targeting.genders.length === 1) {
    if (targeting.genders[0] === 1) gender = 'MEN';
    else if (targeting.genders[0] === 2) gender = 'WOMEN';
  }

  const interests = [];
  if (Array.isArray(targeting.flexible_spec)) {
    targeting.flexible_spec.forEach((spec) => {
      if (Array.isArray(spec.interests)) {
        spec.interests.forEach((i) => {
          if (i.name && !interests.includes(i.name)) interests.push(i.name);
        });
      }
    });
  }
  if (Array.isArray(targeting.interests)) {
    targeting.interests.forEach((i) => {
      if (i.name && !interests.includes(i.name)) interests.push(i.name);
    });
  }

  return {
    locations,
    ageMin: targeting.age_min || null,
    ageMax: targeting.age_max || null,
    gender,
    interests
  };
}

/**
 * Upload an ad image to the Ad Account's image library.
 */
async function uploadAdImage(adAccountId, imageBase64, filename = 'ad-creative.jpg') {
  const token = getMetaAccessToken();
  if (!token) throw new Error('META_ADS_ACCESS_TOKEN missing in .env');
  const cleanAccountId = normalizeAdAccountId(adAccountId || getConfiguredAdAccountId());
  if (!cleanAccountId) throw new Error('META_AD_ACCOUNT_ID missing in .env');

  const response = await axios.post(
    `${getGraphBaseUrl()}/${cleanAccountId}/adimages`,
    {
      filename: filename,
      bytes: imageBase64
    },
    {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      }
    }
  );

  const images = response.data?.images;
  if (!images) throw new Error('Failed to retrieve uploaded image hash from Meta');

  // Format is { [filename]: { hash: '...', url: '...' } }
  const firstKey = Object.keys(images)[0];
  return images[firstKey];
}

/**
 * Upload an ad video (.mp4 / .mov) to the Ad Account's video library.
 */
async function uploadAdVideo(adAccountId, videoBuffer, filename = 'ad-video.mp4', mimeType = 'video/mp4') {
  const token = getMetaAccessToken();
  if (!token) throw new Error('META_ADS_ACCESS_TOKEN missing in .env');
  const cleanAccountId = normalizeAdAccountId(adAccountId || getConfiguredAdAccountId());
  if (!cleanAccountId) throw new Error('META_AD_ACCOUNT_ID missing in .env');

  const form = new FormData();
  form.append('source', videoBuffer, {
    filename: filename || 'ad-video.mp4',
    contentType: mimeType || 'video/mp4'
  });

  const response = await axios.post(
    `${getGraphBaseUrl()}/${cleanAccountId}/advideos`,
    form,
    {
      params: { access_token: token },
      headers: form.getHeaders(),
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      timeout: 120000
    }
  );

  const videoId = response.data?.id;
  if (!videoId) throw new Error('Failed to retrieve uploaded video ID from Meta');
  return { id: videoId };
}

/**
 * Create a Campaign
 */
async function createCampaign(adAccountId, { name, objective, status = 'PAUSED', dailyBudget }) {
  const token = getMetaAccessToken();
  if (!token) throw new Error('META_ADS_ACCESS_TOKEN missing in .env');
  const cleanAccountId = normalizeAdAccountId(adAccountId || getConfiguredAdAccountId());
  if (!cleanAccountId) throw new Error('META_AD_ACCOUNT_ID missing in .env');

  const payload = {
    name: name,
    objective: objective, // e.g. OUTCOME_LEADS, OUTCOME_TRAFFIC, OUTCOME_SALES
    status: status, // Defaults to PAUSED until verified & published
    special_ad_categories: ['NONE'],
    is_adset_budget_sharing_enabled: false
  };

  const response = await axios.post(`${getGraphBaseUrl()}/${cleanAccountId}/campaigns`, payload, {
    params: { access_token: token }
  });

  return response.data; // { id: '...' }
}

/**
 * Create an Ad Set (Targeting, Placements, Budget)
 */
async function createAdSet(adAccountId, {
  campaignId,
  name,
  dailyBudgetInCents,
  billingEvent = 'IMPRESSIONS',
  optimizationGoal = 'LEAD_GENERATION', // or 'LINK_CLICKS', 'CONVERSATIONS'
  targeting,
  startTime,
  endTime,
  destinationType = 'WHATSAPP', // 'WHATSAPP', 'LEAD_GENERATION', 'WEBSITE'
  pageId,
  whatsappPhoneNumber
}) {
  const token = getMetaAccessToken();
  if (!token) throw new Error('META_ADS_ACCESS_TOKEN missing in .env');
  const cleanAccountId = normalizeAdAccountId(adAccountId || getConfiguredAdAccountId());
  if (!cleanAccountId) throw new Error('META_AD_ACCOUNT_ID missing in .env');

  const payload = {
    campaign_id: campaignId,
    name: name,
    daily_budget: dailyBudgetInCents,
    billing_event: billingEvent,
    optimization_goal: optimizationGoal,
    bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
    status: 'PAUSED',
    targeting: targeting || {
      geo_locations: { countries: ['IN'] },
      age_min: 18,
      age_max: 65,
      targeting_automation: { advantage_audience: 1 }
    }
  };

  if (startTime) payload.start_time = startTime;
  if (endTime) payload.end_time = endTime;

  if (destinationType === 'WHATSAPP') {
    payload.destination_type = 'WHATSAPP';
    if (pageId) {
      payload.promoted_object = { page_id: pageId };
      const cleanWaDigits = String(whatsappPhoneNumber || '').replace(/[^0-9]/g, '');
      if (cleanWaDigits) {
        payload.promoted_object.whatsapp_phone_number = cleanWaDigits;
      }
    }
  }

  let response;
  try {
    response = await axios.post(`${getGraphBaseUrl()}/${cleanAccountId}/adsets`, payload, {
      params: { access_token: token }
    });
  } catch (err) {
    const errMsg = String(err.response?.data?.error?.message || '').toLowerCase();
    if (payload.promoted_object?.whatsapp_phone_number && (errMsg.includes('whatsapp_phone_number') || errMsg.includes('promoted_object'))) {
      console.warn('[Meta Ads] promoted_object.whatsapp_phone_number rejected by Meta, retrying with page_id only:', err.response?.data?.error?.message);
      delete payload.promoted_object.whatsapp_phone_number;
      response = await axios.post(`${getGraphBaseUrl()}/${cleanAccountId}/adsets`, payload, {
        params: { access_token: token }
      });
    } else {
      throw err;
    }
  }

  return response.data;
}

/**
 * Create an Ad Creative
 */
async function createAdCreative(adAccountId, {
  name,
  pageId,
  instagramActorId,
  mediaType = 'IMAGE',
  imageHash,
  imageUrl,
  videoId,
  thumbnailHash,
  thumbnailUrl,
  headline,
  primaryText,
  description,
  callToActionType = 'WHATSAPP_MESSAGE', // or 'LEARN_MORE', 'SIGN_UP'
  whatsappPhoneNumber,
  websiteUrl,
  leadGenFormId,
  welcomeMessage,
  prefilledMessage,
  advantageMusic = false
}) {
  const token = getMetaAccessToken();
  if (!token) throw new Error('META_ADS_ACCESS_TOKEN missing in .env');
  const cleanAccountId = normalizeAdAccountId(adAccountId || getConfiguredAdAccountId());
  if (!cleanAccountId) throw new Error('META_AD_ACCOUNT_ID missing in .env');
  const graphBaseUrl = getGraphBaseUrl();

  let targetLink = '';
  if (callToActionType === 'WHATSAPP_MESSAGE') {
    const cleanDigits = (whatsappPhoneNumber || envManager.getEnv('WHATSAPP_PHONE_NUMBER_ID', '')).replace(/[^0-9]/g, '');
    targetLink = `https://wa.me/${cleanDigits}`;
  } else if (!leadGenFormId) {
    targetLink = websiteUrl || envManager.getEnv('COMPANY_WEBSITE_URL', '');
  }

  const cleanWelcome = String(welcomeMessage || '').trim();
  const cleanPrefilled = String(prefilledMessage || '').trim();
  let pageWelcomeJson = '';
  if (callToActionType === 'WHATSAPP_MESSAGE' && (cleanWelcome || cleanPrefilled)) {
    const msgObj = {
      text: cleanWelcome || 'Hi! Please let us know how we can help you.'
    };
    if (cleanPrefilled) {
      msgObj.autofill_message = { content: cleanPrefilled };
    }
    pageWelcomeJson = JSON.stringify({
      type: 'VISUAL_EDITOR',
      version: 2,
      landing_screen_type: 'welcome_message',
      media_type: 'text',
      text_format: {
        customer_action_type: 'autofill_message',
        message: msgObj
      }
    });
  }

  let objectStorySpec;
  if (String(mediaType || '').toUpperCase() === 'VIDEO' || videoId) {
    if (!videoId) throw new Error('videoId is required to publish a video ad creative.');
    const videoData = {
      video_id: videoId,
      message: primaryText,
      title: headline,
      call_to_action: {
        type: callToActionType,
        value: targetLink ? { link: targetLink } : (leadGenFormId ? { lead_gen_form_id: leadGenFormId } : undefined)
      }
    };
    if (!videoData.call_to_action.value) delete videoData.call_to_action.value;
    if (thumbnailHash || imageHash) {
      videoData.image_hash = thumbnailHash || imageHash;
    } else if (thumbnailUrl || imageUrl) {
      videoData.image_url = thumbnailUrl || imageUrl;
    }
    if (pageWelcomeJson) {
      videoData.page_welcome_message = pageWelcomeJson;
    }
    objectStorySpec = {
      page_id: pageId,
      video_data: videoData
    };
    if (instagramActorId) {
      objectStorySpec.instagram_user_id = String(instagramActorId);
    }
  } else {
    const linkData = {
      message: primaryText,
      name: headline,
      description: description,
      call_to_action: {
        type: callToActionType
      }
    };

    if (imageHash) {
      linkData.image_hash = imageHash;
    } else if (imageUrl) {
      linkData.picture = imageUrl;
    }

    if (callToActionType === 'WHATSAPP_MESSAGE') {
      linkData.link = targetLink;
      if (pageWelcomeJson) {
        linkData.page_welcome_message = pageWelcomeJson;
      }
    } else if (leadGenFormId) {
      linkData.lead_gen_form_id = leadGenFormId;
    } else {
      linkData.link = targetLink;
    }

    objectStorySpec = {
      page_id: pageId,
      link_data: linkData
    };
    if (instagramActorId) {
      objectStorySpec.instagram_user_id = String(instagramActorId);
    }
  }

  const payload = {
    name: name,
    object_story_spec: objectStorySpec
  };

  if (advantageMusic) {
    if (!objectStorySpec.video_data) {
      payload.degrees_of_freedom_spec = {
        creative_features_spec: {
          audio: { enroll_status: 'OPT_IN' },
          image_templates: { enroll_status: 'OPT_IN' },
          image_touchups: { enroll_status: 'OPT_IN' },
          text_optimizations: { enroll_status: 'OPT_IN' }
        }
      };
    } else {
      payload.degrees_of_freedom_spec = {
        creative_features_spec: {
          audio: { enroll_status: 'OPT_IN' }
        }
      };
    }
  }

  let response;
  try {
    response = await axios.post(`${graphBaseUrl}/${cleanAccountId}/adcreatives`, payload, {
      params: { access_token: token }
    });
  } catch (err) {
    const errMsgLower = String(err.response?.data?.error?.message || '').toLowerCase();
    // If Meta rejects instagram_user_id / instagram_actor_id, fallback to Page-only creative
    if ((payload.object_story_spec.instagram_user_id || payload.object_story_spec.instagram_actor_id) && (errMsgLower.includes('instagram_user_id') || errMsgLower.includes('instagram_actor_id') || err.response?.data?.error?.error_subcode === 1359000)) {
      console.warn('[Meta Ads] instagram_user_id/actor_id rejected by Meta. Retrying creative with Facebook Page identity...');
      delete payload.object_story_spec.instagram_user_id;
      delete payload.object_story_spec.instagram_actor_id;
      response = await axios.post(`${graphBaseUrl}/${cleanAccountId}/adcreatives`, payload, {
        params: { access_token: token }
      });
    } else if (payload.degrees_of_freedom_spec && (errMsgLower.includes('degrees_of_freedom') || errMsgLower.includes('creative_features') || errMsgLower.includes('audio') || errMsgLower.includes('image_templates'))) {
      console.warn('[Meta Ads] Advantage+ Creative spec rejected by Meta. Retrying creative without degrees_of_freedom_spec...');
      delete payload.degrees_of_freedom_spec;
      response = await axios.post(`${graphBaseUrl}/${cleanAccountId}/adcreatives`, payload, {
        params: { access_token: token }
      });
    } else if (pageWelcomeJson && (errMsgLower.includes('page_welcome_message') || errMsgLower.includes('welcome_message'))) {
      console.warn('[Meta Ads] page_welcome_message rejected by Meta. Retrying creative without custom welcome message...');
      if (payload.object_story_spec.link_data) delete payload.object_story_spec.link_data.page_welcome_message;
      if (payload.object_story_spec.video_data) delete payload.object_story_spec.video_data.page_welcome_message;
      response = await axios.post(`${graphBaseUrl}/${cleanAccountId}/adcreatives`, payload, {
        params: { access_token: token }
      });
    } else {
      throw err;
    }
  }

  return response.data;
}

/**
 * Create an Ad
 */
async function createAd(adAccountId, {
  name,
  adSetId,
  creativeId,
  status = 'PAUSED'
}) {
  const token = getMetaAccessToken();
  if (!token) throw new Error('META_ADS_ACCESS_TOKEN missing in .env');
  const cleanAccountId = normalizeAdAccountId(adAccountId || getConfiguredAdAccountId());
  if (!cleanAccountId) throw new Error('META_AD_ACCOUNT_ID missing in .env');

  const payload = {
    name: name,
    adset_id: adSetId,
    creative: { creative_id: creativeId },
    status: status
  };

  const response = await axios.post(`${getGraphBaseUrl()}/${cleanAccountId}/ads`, payload, {
    params: { access_token: token }
  });

  return response.data;
}

/**
 * Fetch all campaigns directly from Meta Graph API
 */
async function getLiveCampaigns(adAccountId) {
  const token = getMetaAccessToken();
  if (!token) return [];
  const configuredId = adAccountId || getConfiguredAdAccountId();
  if (!configuredId) return [];
  const cleanAccountId = normalizeAdAccountId(configuredId);

  try {
    const res = await axios.get(`${getGraphBaseUrl()}/${cleanAccountId}/campaigns`, {
      params: {
        fields: 'id,name,status,objective,daily_budget,lifetime_budget,created_time,start_time,insights.date_preset(maximum){spend,impressions,reach,clicks},adsets.limit(5){id,name,daily_budget,status,start_time,end_time,targeting},ads.limit(5){id,name,status,creative{id,name,title,body,image_url,thumbnail_url,object_story_spec,call_to_action_type}}',
        access_token: token,
        limit: 50
      }
    });
    return res.data?.data || [];
  } catch (err) {
    console.warn('[Meta Ads] getLiveCampaigns error:', err.response?.data?.error?.message || err.message);
    return [];
  }
}

/**
 * Fetch detailed campaign creative, poster image, and targeting directly from Meta Graph API.
 */
async function getCampaignDetails(campaignId) {
  const token = getMetaAccessToken();
  if (!token || !campaignId) return null;

  const res = await axios.get(`${getGraphBaseUrl()}/${campaignId}`, {
    params: {
      fields: 'id,name,status,objective,daily_budget,lifetime_budget,created_time,start_time,stop_time,adsets.limit(5){id,name,daily_budget,lifetime_budget,status,start_time,end_time,targeting,promoted_object},ads.limit(5){id,name,status,creative{id,name,title,body,image_url,thumbnail_url,object_story_spec,call_to_action_type}}',
      access_token: token
    }
  });

  const mc = res.data || null;
  if (!mc) return null;

  const firstAdSet = mc.adsets?.data?.[0] || null;
  const firstAd = mc.ads?.data?.[0] || null;
  const creativeDetails = extractCreativeDetails(firstAd?.creative);
  const targetingSummary = summarizeTargeting(firstAdSet?.targeting);

  let dailyBudget = 0;
  if (mc.daily_budget) {
    dailyBudget = parseInt(mc.daily_budget, 10) / 100;
  } else if (firstAdSet?.daily_budget) {
    dailyBudget = parseInt(firstAdSet.daily_budget, 10) / 100;
  }

  return {
    id: mc.id,
    meta_campaign_id: mc.id,
    name: mc.name,
    status: mc.status || 'PAUSED',
    objective: mc.objective || '',
    dailyBudget,
    startTime: mc.start_time || firstAdSet?.start_time || mc.created_time || '',
    stopTime: mc.stop_time || firstAdSet?.end_time || '',
    adName: firstAd?.name || '',
    adSetName: firstAdSet?.name || '',
    adSetId: firstAdSet?.id || '',
    adId: firstAd?.id || '',
    pageId: firstAd?.creative?.object_story_spec?.page_id || firstAdSet?.promoted_object?.page_id || '',
    whatsappPhoneNumber: firstAdSet?.promoted_object?.whatsapp_phone_number
      ? (String(firstAdSet.promoted_object.whatsapp_phone_number).startsWith('+')
          ? String(firstAdSet.promoted_object.whatsapp_phone_number)
          : `+${firstAdSet.promoted_object.whatsapp_phone_number}`)
      : '',
    rawTargeting: firstAdSet?.targeting || null,
    ...creativeDetails,
    ...targetingSummary,
    source: 'META_LIVE'
  };
}

/**
 * Update an already-published Meta Campaign (Name, AdSet Budget/Targeting/EndTime, and Ad Creative).
 * Note: Meta locks Campaign Objective and Destination Type after creation.
 */
async function updateLiveCampaign(campaignId, updates = {}) {
  const token = getMetaAccessToken();
  if (!token) throw new Error('META_ADS_ACCESS_TOKEN missing in .env');
  if (!campaignId) throw new Error('campaignId is required');
  const graphBaseUrl = getGraphBaseUrl();

  const inspectRes = await axios.get(`${graphBaseUrl}/${campaignId}`, {
    params: {
      fields: 'id,name,objective,adsets.limit(5){id,name,daily_budget,destination_type,promoted_object},ads.limit(5){id,name,creative{id,object_story_spec}}',
      access_token: token
    }
  });
  const mc = inspectRes.data || {};
  const firstAdSet = mc.adsets?.data?.[0] || null;
  const firstAd = mc.ads?.data?.[0] || null;

  if (updates.name && String(updates.name).trim()) {
    await axios.post(
      `${graphBaseUrl}/${campaignId}`,
      { name: String(updates.name).trim() },
      { params: { access_token: token } }
    );
  }

  if (firstAdSet?.id) {
    const adSetPayload = {};
    if (updates.dailyBudget && Number(updates.dailyBudget) > 0) {
      adSetPayload.daily_budget = Math.round(Number(updates.dailyBudget) * 100);
    }
    if (updates.targeting && typeof updates.targeting === 'object') {
      adSetPayload.targeting = updates.targeting;
    }
    if (updates.endTime) {
      adSetPayload.end_time = updates.endTime;
    }
    // Note: Meta locks promoted_object (conversion location / WhatsApp number) once an Ad Set is published.
    if (Object.keys(adSetPayload).length > 0) {
      await axios.post(`${graphBaseUrl}/${firstAdSet.id}`, adSetPayload, {
        params: { access_token: token }
      });
    }
  }

  let newCreativeId = null;
  if (firstAd?.id && (updates.primaryText !== undefined || updates.headline !== undefined || updates.imageUrl || updates.videoId || updates.welcomeMessage !== undefined)) {
    const existingOss = firstAd.creative?.object_story_spec || {};
    const pageId = updates.pageId || existingOss.page_id;
    const adAccountId = updates.adAccountId || getConfiguredAdAccountId();

    if (pageId && adAccountId) {
      const destType = updates.destinationType || firstAdSet?.destination_type || 'WHATSAPP';
      const ctaType = destType === 'WHATSAPP' ? 'WHATSAPP_MESSAGE' : (destType === 'WEBSITE' ? 'LEARN_MORE' : 'WHATSAPP_MESSAGE');

      const existingHash = existingOss.link_data?.image_hash || existingOss.video_data?.image_hash || undefined;
      const lockedWaNum = firstAdSet?.promoted_object?.whatsapp_phone_number || updates.whatsappPhoneNumber || '';

      const resolvedIgActorId =
        updates.instagramActorId ||
        existingOss.instagram_user_id ||
        existingOss.instagram_actor_id ||
        await resolvePageInstagramActorId(pageId);

      const creative = await createAdCreative(adAccountId, {
        name: `${updates.name || mc.name || 'Campaign'} - Creative (Updated)`,
        pageId,
        instagramActorId: resolvedIgActorId || null,
        mediaType: updates.mediaType || (updates.videoId ? 'VIDEO' : 'IMAGE'),
        imageHash: updates.imageHash || existingHash,
        imageUrl: (updates.imageHash || existingHash) ? undefined : (updates.imageUrl || undefined),
        videoId: updates.videoId || existingOss.video_data?.video_id || undefined,
        thumbnailHash: updates.thumbnailHash || existingOss.video_data?.image_hash || undefined,
        thumbnailUrl: updates.thumbnailUrl || undefined,
        headline: updates.headline || '',
        primaryText: updates.primaryText || '',
        description: updates.description || '',
        callToActionType: ctaType,
        whatsappPhoneNumber: lockedWaNum,
        websiteUrl: updates.websiteUrl || '',
        welcomeMessage: updates.welcomeMessage || '',
        prefilledMessage: updates.prefilledMessage || '',
        advantageMusic: Boolean(updates.advantageMusic)
      });
      newCreativeId = creative.id;

      await axios.post(
        `${graphBaseUrl}/${firstAd.id}`,
        { creative: { creative_id: newCreativeId } },
        { params: { access_token: token } }
      );
    }
  }

  return {
    campaignId,
    adSetId: firstAdSet?.id || null,
    adId: firstAd?.id || null,
    newCreativeId
  };
}

/**
 * Update Campaign Status (ACTIVE, PAUSED) along with its Ad Sets and Ads
 */
async function updateCampaignStatus(campaignId, status) {
  const token = getMetaAccessToken();
  if (!token) throw new Error('META_ADS_ACCESS_TOKEN missing in .env');
  const graphBaseUrl = getGraphBaseUrl();

  const response = await axios.post(
    `${graphBaseUrl}/${campaignId}`,
    { status: status },
    { params: { access_token: token } }
  );

  // Also update all child Ad Sets and Ads so Meta actually delivers when resumed
  try {
    const childrenRes = await axios.get(`${graphBaseUrl}/${campaignId}`, {
      params: {
        fields: 'adsets{id},ads{id}',
        access_token: token
      }
    });
    const adsets = childrenRes.data?.adsets?.data || [];
    const ads = childrenRes.data?.ads?.data || [];

    await Promise.all([
      ...adsets.map(as =>
        axios.post(`${graphBaseUrl}/${as.id}`, { status }, { params: { access_token: token } }).catch(() => {})
      ),
      ...ads.map(ad =>
        axios.post(`${graphBaseUrl}/${ad.id}`, { status }, { params: { access_token: token } }).catch(() => {})
      )
    ]);
  } catch (childErr) {
    console.warn('[Meta Ads] Warning updating child adsets/ads status:', childErr.message);
  }

  return response.data;
}

/**
 * Fetch Campaign Insights / Performance
 */
async function getCampaignInsights(campaignId, datePreset = 'maximum') {
  const token = getMetaAccessToken();
  if (!token) throw new Error('META_ADS_ACCESS_TOKEN missing in .env');

  const preset = ['today', 'last_30d', 'maximum'].includes(datePreset) ? datePreset : 'maximum';
  const baseUrl = `${getGraphBaseUrl()}/${campaignId}/insights`;

  const [summaryRes, dailyRes] = await Promise.all([
    axios.get(baseUrl, {
      params: {
        fields: 'impressions,reach,spend,clicks,cpc,cpm,frequency,actions,cost_per_action_type',
        date_preset: preset,
        access_token: token
      }
    }),
    axios.get(baseUrl, {
      params: {
        fields: 'date_start,impressions,reach,spend,clicks,actions',
        date_preset: preset,
        time_increment: 1,
        access_token: token
      }
    }).catch(() => ({ data: { data: [] } }))
  ]);

  const summary = summaryRes.data?.data?.[0] || null;
  const dailySeries = dailyRes.data?.data || [];
  if (!summary && dailySeries.length === 0) return null;

  return {
    ...(summary || {}),
    daily_series: dailySeries
  };
}

/**
 * Fetch Lead Details from Meta Lead Gen Webhook ID
 */
async function getLeadDetails(leadgenId) {
  const token = getMetaAccessToken();
  if (!token) throw new Error('META_ADS_ACCESS_TOKEN missing in .env');

  const response = await axios.get(`${getGraphBaseUrl()}/${leadgenId}`, {
    params: {
      fields: 'id,created_time,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,form_id,field_data',
      access_token: token
    }
  });

  return response.data;
}

/**
 * Delete a Campaign directly on Meta Graph API
 */
async function deleteCampaignOnMeta(campaignId) {
  const token = getMetaAccessToken();
  if (!token) throw new Error('META_ADS_ACCESS_TOKEN missing in .env');
  if (!campaignId) throw new Error('campaignId is required');

  const response = await axios.delete(`${getGraphBaseUrl()}/${campaignId}`, {
    params: { access_token: token }
  });
  return response.data;
}

module.exports = {
  getGraphApiVersion,
  getGraphBaseUrl,
  getMetaAccessToken,
  getConfiguredAdAccountId,
  isMetaAdsConfigured,
  getMetaAdsStatus,
  getAdAccounts,
  getPagesAndInstagramAccounts,
  resolvePageInstagramActorId,
  searchTargeting,
  browseTargeting,
  extractCreativeDetails,
  getCampaignDetails,
  uploadAdImage,
  uploadAdVideo,
  createCampaign,
  createAdSet,
  createAdCreative,
  createAd,
  updateLiveCampaign,
  deleteCampaignOnMeta,
  updateCampaignStatus,
  getCampaignInsights,
  getLeadDetails,
  getLiveCampaigns
};
