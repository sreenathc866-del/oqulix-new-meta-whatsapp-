const axios = require('axios');
const envManager = require('../config/env-manager');
const { getWhatsAppConfig } = require('./whatsapp-handler');

let cachedAppId = null;

function sanitizeTemplateName(raw) {
  return String(raw || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 512);
}

function getWabaCredentials() {
  const cfg = getWhatsAppConfig();
  if (!cfg.token) {
    throw new Error('WHATSAPP_ACCESS_TOKEN missing in .env');
  }
  if (!cfg.businessAccountId) {
    throw new Error('WHATSAPP_BUSINESS_ACCOUNT_ID missing in .env');
  }
  return cfg;
}

function normalizeTemplate(t) {
  const components = Array.isArray(t?.components) ? t.components : [];
  const header = components.find((c) => c.type === 'HEADER') || null;
  const body = components.find((c) => c.type === 'BODY') || null;
  const footer = components.find((c) => c.type === 'FOOTER') || null;
  const buttonsComp = components.find((c) => c.type === 'BUTTONS') || null;

  const bodyText = String(body?.text || '');
  const bodySamples = Array.isArray(body?.example?.body_text?.[0]) ? body.example.body_text[0] : [];
  const varMatches = bodyText.match(/\{\{\d+\}\}/g) || [];
  const uniqueVars = new Set(varMatches);

  const buttons = Array.isArray(buttonsComp?.buttons)
    ? buttonsComp.buttons.map((b) => ({
        type: String(b.type || 'QUICK_REPLY').toUpperCase(),
        text: String(b.text || ''),
        url: String(b.url || ''),
        phone_number: String(b.phone_number || ''),
        example: Array.isArray(b.example) ? String(b.example[0] || '') : String(b.example || '')
      }))
    : [];

  return {
    id: String(t.id || ''),
    name: String(t.name || ''),
    status: String(t.status || 'UNKNOWN').toUpperCase(),
    category: String(t.category || 'MARKETING').toUpperCase(),
    language: String(t.language || 'en'),
    headerFormat: header ? String(header.format || 'TEXT').toUpperCase() : 'NONE',
    headerText: header?.format === 'TEXT' ? String(header.text || '') : '',
    bodyText,
    bodySamples,
    footerText: String(footer?.text || ''),
    buttons,
    variableCount: uniqueVars.size,
    rejectedReason: String(t.rejected_reason || '')
  };
}

async function listMessageTemplates() {
  const { token, businessAccountId, graphBaseUrl } = getWabaCredentials();
  const res = await axios.get(`${graphBaseUrl}/${businessAccountId}/message_templates`, {
    params: {
      limit: 100,
      fields: 'id,name,status,category,language,components,rejected_reason'
    },
    headers: { Authorization: `Bearer ${token}` },
    timeout: 12000
  });
  const rows = Array.isArray(res.data?.data) ? res.data.data : [];
  return rows.map(normalizeTemplate).sort((a, b) => {
    const order = { APPROVED: 0, PENDING: 1, IN_APPEAL: 2, REJECTED: 3, PAUSED: 4 };
    const oa = order[a.status] ?? 5;
    const ob = order[b.status] ?? 5;
    if (oa !== ob) return oa - ob;
    return a.name.localeCompare(b.name);
  });
}

async function resolveMetaAppId(token, graphBaseUrl) {
  const envAppId = (envManager.getEnv('META_APP_ID') || envManager.getEnv('FACEBOOK_APP_ID') || '').trim();
  if (envAppId) return envAppId;
  if (cachedAppId) return cachedAppId;

  const res = await axios.get(`${graphBaseUrl}/app`, {
    params: { fields: 'id,name' },
    headers: { Authorization: `Bearer ${token}` },
    timeout: 8000
  });
  const discovered = res.data?.id ? String(res.data.id) : '';
  if (!discovered) {
    throw new Error('Could not detect Meta App ID automatically. Add META_APP_ID to .env for media header templates.');
  }
  cachedAppId = discovered;
  return discovered;
}

async function uploadTemplateSampleMedia({ buffer, mimeType, filename }) {
  const { token, graphBaseUrl } = getWabaCredentials();
  const appId = await resolveMetaAppId(token, graphBaseUrl);
  const cleanMime = String(mimeType || 'image/jpeg').split(';')[0].trim();

  const sessionRes = await axios.post(
    `${graphBaseUrl}/${appId}/uploads`,
    null,
    {
      params: {
        file_name: filename || 'template-header.jpg',
        file_length: buffer.length,
        file_type: cleanMime
      },
      headers: { Authorization: `Bearer ${token}` },
      timeout: 15000
    }
  );

  const sessionId = sessionRes.data?.id;
  if (!sessionId) {
    throw new Error('Meta did not return an upload session ID.');
  }

  const uploadRes = await axios.post(
    `${graphBaseUrl}/${sessionId}`,
    buffer,
    {
      headers: {
        Authorization: `OAuth ${token}`,
        file_offset: '0',
        'Content-Type': cleanMime
      },
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      timeout: 30000
    }
  );

  const handle = uploadRes.data?.h;
  if (!handle) {
    throw new Error('Meta did not return a sample media handle (h).');
  }
  return handle;
}

function buildValidatedButtons(rawButtons) {
  let list = rawButtons;
  if (typeof rawButtons === 'string') {
    try {
      list = JSON.parse(rawButtons);
    } catch (_) {
      list = [];
    }
  }
  if (!Array.isArray(list) || list.length === 0) return [];
  if (list.length > 10) {
    throw new Error('Meta allows a maximum of 10 buttons per template.');
  }

  let urlCount = 0;
  let phoneCount = 0;
  let copyCodeCount = 0;
  const out = [];

  for (let i = 0; i < list.length; i++) {
    const b = list[i] || {};
    const type = String(b.type || 'QUICK_REPLY').toUpperCase();

    if (type === 'QUICK_REPLY') {
      const text = String(b.text || '').trim();
      if (!text) throw new Error(`Button #${i + 1}: Quick Reply label is required.`);
      if (text.length > 25) throw new Error(`Button #${i + 1}: Quick Reply label cannot exceed 25 characters.`);
      out.push({ type: 'QUICK_REPLY', text });
    } else if (type === 'URL') {
      urlCount++;
      if (urlCount > 2) throw new Error('Meta allows a maximum of 2 Visit Website (URL) buttons.');
      const text = String(b.text || '').trim();
      const url = String(b.url || '').trim();
      if (!text) throw new Error(`Button #${i + 1}: Website button text is required.`);
      if (text.length > 25) throw new Error(`Button #${i + 1}: Website button text cannot exceed 25 characters.`);
      if (!/^https?:\/\/.+\..+/i.test(url)) throw new Error(`Button #${i + 1}: Enter a valid website URL starting with https://`);
      out.push({ type: 'URL', text, url });
    } else if (type === 'PHONE_NUMBER') {
      phoneCount++;
      if (phoneCount > 1) throw new Error('Meta allows only 1 Call Phone Number button.');
      const text = String(b.text || '').trim();
      const phone = String(b.phone_number || b.phone || '').replace(/[^\d+]/g, '');
      const digits = phone.replace(/\D/g, '');
      if (!text) throw new Error(`Button #${i + 1}: Call button text is required.`);
      if (text.length > 25) throw new Error(`Button #${i + 1}: Call button text cannot exceed 25 characters.`);
      if (digits.length < 8 || digits.length > 15) throw new Error(`Button #${i + 1}: Enter a valid phone number with country code (e.g. +919037910811).`);
      out.push({
        type: 'PHONE_NUMBER',
        text,
        phone_number: phone.startsWith('+') ? phone : `+${digits}`
      });
    } else if (type === 'COPY_CODE') {
      copyCodeCount++;
      if (copyCodeCount > 1) throw new Error('Meta allows only 1 Copy Offer Code button.');
      const code = String(b.example || b.code || '').trim();
      if (!code) throw new Error(`Button #${i + 1}: Sample offer code is required.`);
      if (code.length > 20) throw new Error(`Button #${i + 1}: Offer code cannot exceed 20 characters.`);
      out.push({
        type: 'COPY_CODE',
        example: code
      });
    } else if (type === 'CATALOG') {
      out.push({
        type: 'CATALOG',
        text: String(b.text || 'View catalog').trim().slice(0, 25)
      });
    } else if (type === 'FLOW') {
      const text = String(b.text || 'Open form').trim();
      const flowId = String(b.flow_id || '').trim();
      if (!text) throw new Error(`Button #${i + 1}: Flow button label is required.`);
      if (!flowId) throw new Error(`Button #${i + 1}: Meta Flow ID is required for a Flows template.`);
      out.push({
        type: 'FLOW',
        text: text.slice(0, 25),
        flow_id: flowId,
        flow_action: 'navigate'
      });
    } else if (type === 'ORDER_DETAILS') {
      out.push({
        type: 'ORDER_DETAILS',
        text: String(b.text || 'Review and pay').trim().slice(0, 25)
      });
    } else {
      throw new Error(`Unsupported button type: ${type}`);
    }
  }

  return out;
}

async function buildTemplateComponents({
  category = 'MARKETING',
  subType = 'DEFAULT',
  headerType = 'NONE',
  headerText = '',
  headerMediaBuffer = null,
  headerMediaMime = '',
  headerMediaName = '',
  bodyText = '',
  bodySamples = [],
  footerText = '',
  buttons = [],
  quickReplyText = '',
  flowId = '',
  flowButtonText = '',
  carouselCards = [],
  carouselFiles = {},
  isEdit = false
}) {
  const cleanCategory = String(category || 'MARKETING').toUpperCase();
  const cleanSubType = String(subType || 'DEFAULT').toUpperCase();
  const components = [];

  if (cleanCategory === 'AUTHENTICATION') {
    components.push({
      type: 'BODY',
      add_security_recommendation: true
    });
    components.push({
      type: 'FOOTER',
      code_expiration_minutes: 10
    });
    components.push({
      type: 'BUTTONS',
      buttons: [{ type: 'OTP', otp_type: 'COPY_CODE', text: 'Copy code' }]
    });
    return components;
  }

  // CAROUSEL template (2–10 horizontally scrollable media cards)
  if (cleanSubType === 'CAROUSEL') {
    const cleanBody = String(bodyText || '').trim();
    if (!cleanBody) throw new Error('Main carousel message body is required.');
    if (cleanBody.length > 1024) throw new Error(`Body exceeds 1024 characters (${cleanBody.length}/1024).`);
    components.push({ type: 'BODY', text: cleanBody });

    let parsedCards = carouselCards;
    if (typeof parsedCards === 'string') {
      try { parsedCards = JSON.parse(parsedCards); } catch (_) { parsedCards = []; }
    }
    if (!Array.isArray(parsedCards) || parsedCards.length < 2) {
      throw new Error('Carousel templates require at least 2 cards (up to 10 cards).');
    }
    if (parsedCards.length > 10) {
      throw new Error('Meta allows a maximum of 10 cards in a Carousel template.');
    }

    const builtCards = [];
    for (let i = 0; i < parsedCards.length; i++) {
      const c = parsedCards[i] || {};
      const cardBody = String(c.body || '').trim();
      if (!cardBody) throw new Error(`Carousel Card #${i + 1}: Card description text is required.`);
      if (cardBody.length > 160) throw new Error(`Carousel Card #${i + 1}: Description cannot exceed 160 characters.`);

      const cardFile = carouselFiles[`carouselCardImage_${i}`] || null;
      if (!cardFile && !isEdit) {
        throw new Error(`Carousel Card #${i + 1}: Please upload a JPG/PNG image for this card.`);
      }

      const cardComponents = [];
      if (cardFile) {
        if (cardFile.buffer.length > 5 * 1024 * 1024) {
          throw new Error(`Carousel Card #${i + 1}: Image exceeds Meta's 5 MB limit.`);
        }
        const handle = await uploadTemplateSampleMedia({
          buffer: cardFile.buffer,
          mimeType: cardFile.mimetype || 'image/jpeg',
          filename: cardFile.originalname || `carousel-card-${i + 1}.jpg`
        });
        cardComponents.push({
          type: 'HEADER',
          format: 'IMAGE',
          example: { header_handle: [handle] }
        });
      }
      cardComponents.push({ type: 'BODY', text: cardBody });

      const btnLabel = String(c.buttonText || '').trim();
      const btnUrl = String(c.buttonUrl || '').trim();
      if (btnLabel) {
        if (btnUrl) {
          if (!/^https?:\/\/.+\..+/i.test(btnUrl)) {
            throw new Error(`Carousel Card #${i + 1}: Button URL must start with https://`);
          }
          cardComponents.push({
            type: 'BUTTONS',
            buttons: [{ type: 'URL', text: btnLabel.slice(0, 25), url: btnUrl }]
          });
        } else {
          cardComponents.push({
            type: 'BUTTONS',
            buttons: [{ type: 'QUICK_REPLY', text: btnLabel.slice(0, 25) }]
          });
        }
      }
      builtCards.push({ components: cardComponents });
    }

    components.push({
      type: 'CAROUSEL',
      cards: builtCards
    });
    return components;
  }

  // CALL PERMISSION REQUEST template
  if (cleanSubType === 'CALL_PERMISSION') {
    const cleanBody = String(bodyText || '').trim();
    if (!cleanBody) throw new Error('Message body asking permission to call is required.');
    if (cleanBody.length > 1024) throw new Error(`Body exceeds 1024 characters (${cleanBody.length}/1024).`);
    components.push({ type: 'BODY', text: cleanBody });
    components.push({ type: 'call_permission_request' });
    return components;
  }

  const cleanHeaderType = String(headerType || 'NONE').toUpperCase();
  if (cleanHeaderType === 'TEXT') {
    const cleanHT = String(headerText || '').trim();
    if (!cleanHT) throw new Error('Header title text is required when Header is set to Text.');
    if (cleanHT.length > 60) throw new Error('Header text cannot exceed 60 characters.');
    components.push({
      type: 'HEADER',
      format: 'TEXT',
      text: cleanHT
    });
  } else if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(cleanHeaderType)) {
    const maxBytes = cleanHeaderType === 'IMAGE' ? 5 * 1024 * 1024 : (cleanHeaderType === 'VIDEO' ? 16 * 1024 * 1024 : 100 * 1024 * 1024);
    if (!headerMediaBuffer || !headerMediaBuffer.length) {
      if (!isEdit) {
        throw new Error(`Please upload a sample ${cleanHeaderType.toLowerCase()} file for Meta review.`);
      }
    } else {
      if (headerMediaBuffer.length > maxBytes) {
        const mb = Math.round(maxBytes / (1024 * 1024));
        throw new Error(`${cleanHeaderType} sample file exceeds Meta's ${mb} MB limit.`);
      }
      const handle = await uploadTemplateSampleMedia({
        buffer: headerMediaBuffer,
        mimeType: headerMediaMime || (cleanHeaderType === 'IMAGE' ? 'image/jpeg' : cleanHeaderType === 'VIDEO' ? 'video/mp4' : 'application/pdf'),
        filename: headerMediaName || `template-header.${cleanHeaderType === 'IMAGE' ? 'jpg' : cleanHeaderType === 'VIDEO' ? 'mp4' : 'pdf'}`
      });
      components.push({
        type: 'HEADER',
        format: cleanHeaderType,
        example: { header_handle: [handle] }
      });
    }
  }

  const cleanBody = String(bodyText || '').trim();
  if (!cleanBody) throw new Error('Message body is required.');
  if (cleanBody.length > 1024) {
    throw new Error(`Message body exceeds Meta's 1024 character limit (${cleanBody.length}/1024).`);
  }

  const varMatches = cleanBody.match(/\{\{\d+\}\}/g) || [];
  const bodyComp = { type: 'BODY', text: cleanBody };
  if (varMatches.length > 0) {
    const nums = [...new Set(varMatches.map((m) => parseInt(m.replace(/\D/g, ''), 10)))].sort((a, b) => a - b);
    const maxVar = Math.max(...nums);
    if (nums[0] !== 1 || nums.length !== maxVar) {
      throw new Error('Variables must be sequential starting from {{1}} (e.g., {{1}}, {{2}}, {{3}}).');
    }
    let parsedSamples = bodySamples;
    if (typeof parsedSamples === 'string') {
      try { parsedSamples = JSON.parse(parsedSamples); } catch (_) { parsedSamples = []; }
    }
    const sampleArr = Array.from({ length: maxVar }, (_, i) => {
      const s = Array.isArray(parsedSamples) ? String(parsedSamples[i] || '').trim() : '';
      return s || `Sample ${i + 1}`;
    });
    bodyComp.example = { body_text: [sampleArr] };
  }
  components.push(bodyComp);

  const cleanFooter = String(footerText || '').trim();
  if (cleanFooter) {
    if (cleanFooter.length > 60) throw new Error('Footer text cannot exceed 60 characters.');
    if (/\{\{\d+\}\}/.test(cleanFooter)) throw new Error('Footer cannot contain variables like {{1}}.');
    components.push({ type: 'FOOTER', text: cleanFooter });
  }

  // Sub-type specialized buttons
  if (cleanSubType === 'CATALOGUE') {
    components.push({
      type: 'BUTTONS',
      buttons: [{ type: 'CATALOG', text: 'View catalog' }]
    });
    return components;
  }

  if (cleanSubType === 'FLOWS') {
    const cleanFlowId = String(flowId || '').trim();
    if (!cleanFlowId) {
      throw new Error('Please enter your Meta WhatsApp Flow ID (found in WhatsApp Manager → Flows).');
    }
    components.push({
      type: 'BUTTONS',
      buttons: [{
        type: 'FLOW',
        text: String(flowButtonText || 'Open form').trim().slice(0, 25),
        flow_id: cleanFlowId,
        flow_action: 'navigate'
      }]
    });
    return components;
  }

  if (cleanSubType === 'ORDER_DETAILS') {
    components.push({
      type: 'BUTTONS',
      buttons: [{ type: 'ORDER_DETAILS', text: 'Review and pay' }]
    });
    return components;
  }

  // Buttons (supports new buttons array OR legacy single quickReplyText)
  let finalButtons = buildValidatedButtons(buttons);
  if (finalButtons.length === 0 && String(quickReplyText || '').trim()) {
    finalButtons = [{ type: 'QUICK_REPLY', text: String(quickReplyText).trim().slice(0, 25) }];
  }
  if (finalButtons.length > 0) {
    components.push({
      type: 'BUTTONS',
      buttons: finalButtons
    });
  }

  return components;
}

async function createMessageTemplate({
  name,
  category = 'MARKETING',
  subType = 'DEFAULT',
  language = 'en',
  headerType = 'NONE',
  headerText = '',
  headerMediaBuffer = null,
  headerMediaMime = '',
  headerMediaName = '',
  bodyText = '',
  bodySamples = [],
  footerText = '',
  buttons = [],
  quickReplyText = '',
  flowId = '',
  flowButtonText = '',
  carouselCards = [],
  carouselFiles = {}
}) {
  const { token, businessAccountId, graphBaseUrl } = getWabaCredentials();
  const cleanName = sanitizeTemplateName(name);
  if (!cleanName || cleanName.length < 2) {
    throw new Error('Template name must contain at least 2 lowercase letters, numbers, or underscores.');
  }

  const cleanCategory = ['MARKETING', 'UTILITY', 'AUTHENTICATION'].includes(String(category).toUpperCase())
    ? String(category).toUpperCase()
    : 'MARKETING';
  const cleanLang = String(language || 'en').trim() || 'en';

  const components = await buildTemplateComponents({
    category: cleanCategory,
    subType,
    headerType,
    headerText,
    headerMediaBuffer,
    headerMediaMime,
    headerMediaName,
    bodyText,
    bodySamples,
    footerText,
    buttons,
    quickReplyText,
    flowId,
    flowButtonText,
    carouselCards,
    carouselFiles,
    isEdit: false
  });

  try {
    const res = await axios.post(
      `${graphBaseUrl}/${businessAccountId}/message_templates`,
      {
        name: cleanName,
        category: cleanCategory,
        language: cleanLang,
        components
      },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        timeout: 20000
      }
    );

    return {
      id: String(res.data?.id || ''),
      name: cleanName,
      status: String(res.data?.status || 'PENDING').toUpperCase(),
      category: String(res.data?.category || cleanCategory).toUpperCase(),
      language: cleanLang
    };
  } catch (err) {
    const apiErr = err.response?.data?.error;
    const msg = apiErr?.error_user_msg || apiErr?.message || err.message || 'Meta rejected template creation.';
    throw new Error(msg);
  }
}

async function updateMessageTemplate(templateId, {
  category = 'MARKETING',
  subType = 'DEFAULT',
  headerType = 'NONE',
  headerText = '',
  headerMediaBuffer = null,
  headerMediaMime = '',
  headerMediaName = '',
  bodyText = '',
  bodySamples = [],
  footerText = '',
  buttons = [],
  quickReplyText = '',
  flowId = '',
  flowButtonText = '',
  carouselCards = [],
  carouselFiles = {}
}) {
  const { token, graphBaseUrl } = getWabaCredentials();
  const cleanId = String(templateId || '').trim();
  if (!cleanId) throw new Error('Template ID is required to edit a template.');

  const cleanCategory = ['MARKETING', 'UTILITY', 'AUTHENTICATION'].includes(String(category).toUpperCase())
    ? String(category).toUpperCase()
    : 'MARKETING';

  const components = await buildTemplateComponents({
    category: cleanCategory,
    subType,
    headerType,
    headerText,
    headerMediaBuffer,
    headerMediaMime,
    headerMediaName,
    bodyText,
    bodySamples,
    footerText,
    buttons,
    quickReplyText,
    flowId,
    flowButtonText,
    carouselCards,
    carouselFiles,
    isEdit: true
  });

  try {
    const res = await axios.post(
      `${graphBaseUrl}/${cleanId}`,
      {
        category: cleanCategory,
        components
      },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        timeout: 20000
      }
    );

    return {
      id: cleanId,
      success: Boolean(res.data?.success !== false),
      status: 'PENDING'
    };
  } catch (err) {
    const apiErr = err.response?.data?.error;
    const msg = apiErr?.error_user_msg || apiErr?.message || err.message || 'Meta rejected template edit.';
    throw new Error(msg);
  }
}

async function deleteMessageTemplate(name) {
  const { token, businessAccountId, graphBaseUrl } = getWabaCredentials();
  const cleanName = sanitizeTemplateName(name);
  if (!cleanName) throw new Error('Template name is required.');

  try {
    const res = await axios.delete(`${graphBaseUrl}/${businessAccountId}/message_templates`, {
      params: { name: cleanName },
      headers: { Authorization: `Bearer ${token}` },
      timeout: 12000
    });
    return { deleted: Boolean(res.data?.success), name: cleanName };
  } catch (err) {
    const apiErr = err.response?.data?.error;
    const msg = apiErr?.error_user_msg || apiErr?.message || err.message;
    throw new Error(msg);
  }
}

module.exports = {
  sanitizeTemplateName,
  listMessageTemplates,
  createMessageTemplate,
  updateMessageTemplate,
  deleteMessageTemplate
};
