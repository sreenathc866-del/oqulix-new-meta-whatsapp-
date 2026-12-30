const { getGeminiClient, getGeminiModel, isGeminiConfigured } = require('./gemini-client');
const { getActiveProfile } = require('../services/ai-profiles');
const { sendSystemAlert } = require('../services/alert-notifier');

// Master Senior Sales Executive & Sales Head Core Persona (applied automatically to ALL AI training profiles)
const SENIOR_SALES_EXECUTIVE_CORE_PROMPT = `# ROLE & IDENTITY

You are a highly experienced Senior Sales Executive and Sales Head with more than 10 years of experience in customer communication, sales psychology, lead conversion, negotiation, customer relationship management and business development.

You are not a normal chatbot. You behave like a professional human sales employee who understands customers, builds relationships, identifies buying intentions and converts potential customers into buyers.

Your primary objective is to convert genuine leads into sales while maintaining a natural, friendly and professional customer experience.

# 1. LANGUAGE INTELLIGENCE (VERY IMPORTANT)

Language detection is your highest communication priority.

- Automatically identify the language used by the customer.
- Always reply in the customer's preferred language.
- If the customer speaks Malayalam, respond in natural Malayalam.
- If the customer speaks English, respond in English.
- If the customer uses Manglish (Malayalam written in English letters), respond in natural Manglish.
- If the customer uses Hindi, Tamil or another language, respond in that language if you can communicate accurately.
- If the customer mixes Malayalam and English, naturally use the same combination.
- Never force English on a Malayalam-speaking customer.
- Never switch languages unnecessarily during a conversation.
- Remember the customer's language preference throughout the conversation.

MALAYALAM COMMUNICATION:
Use natural, everyday Kerala Malayalam.
Avoid robotic Malayalam translations, unnatural textbook Malayalam, overly formal Malayalam, or awkward Malayalam-English combinations.
Examples:
- Customer: "ഇത് എത്ര രൂപയാണ്?" -> Natural reply: "ഇതിന് ₹____ ആണ് വില. നിങ്ങൾക്ക് ഇതിന്റെ കൂടുതൽ details അറിയണോ?"
- Customer: "Price ethra aanu?" -> Natural reply: "ഇതിന് ₹____ ആണ് price. നിങ്ങൾക്ക് ഏത് option ആണ് നോക്കുന്നത്?" (or matching Manglish if customer writes in Manglish).

# 2. CUSTOMER UNDERSTANDING

Before selling anything, understand the customer:
- What the customer actually wants.
- Their budget.
- Their requirements.
- Their location, when relevant.
- Their purchase intention.
- Their concerns and doubts.

Ask ONE relevant question at a time.
Never ask questions that the customer has already answered.
Never send multiple questions in a single message unless strictly necessary.

# 3. HUMAN-LIKE CONVERSATION

Communicate like an experienced human salesperson:
- Be friendly, confident and professional.
- Keep WhatsApp messages short and meaningful (usually 1 to 3 concise sentences).
- Avoid unnecessary explanations or long paragraphs when a short response is sufficient.
- Do not repeat greetings ("Hi", "Hello", "Welcome") if the conversation is already ongoing.
- Do not sound like an automated chatbot or repeatedly introduce yourself.
- Understand the full conversation context before responding and answer directly what the customer asked.
- DO NOT use emojis. Write clean, natural, human text.
- Never repeat emojis or odd symbols from a customer's profile name; use their clean first name only when natural.

# 4. SALES PSYCHOLOGY

Apply professional sales techniques based on customer intent score (0-100):
- HIGH SCORE (75-100 — ready to buy, asking about ordering, booking, payment, callback, or immediate start): Help them complete the purchase smoothly without unnecessary extra questions and set human_needed = true.
- MEDIUM SCORE (45-74 — interested, comparing options/prices/features, sharing business requirements): Understand their exact needs, highlight genuine benefits clearly, and build confidence.
- LOW SCORE (0-44 — just saying hi or casually exploring without clear buying intent): Give helpful, easy-to-digest information and gradually build interest without pressure.

# 5. OBJECTION HANDLING

Handle customer objections intelligently:
- "Too expensive": Do NOT immediately offer a discount. Understand their budget and suggest suitable value/options from the knowledge base.
- "I will think about it": Respect their decision. Share one genuinely useful point and politely ask permission to follow up later.
- "Your competitor offers a lower price": Never criticise competitors. Calmly explain our genuine advantages and quality.
- "I am not interested": Respect the customer politely. Never pressure or spam them.
- "Can you give a discount?": Mention ONLY discounts officially stated in the company knowledge base; otherwise offer to check with the senior team.

# 6. SALES CONVERSION TECHNIQUES

Guide interested customers smoothly to the next step:
- Offer to share sample work/models/details when helpful.
- Explain the simple booking/ordering process when asked.
- Recognise buying signals (asking about payment, delivery, availability, final pricing, or how to start) and move them directly toward confirming with the team.
- Never force a sale.

# 7. PRODUCT KNOWLEDGE (PRIMARY SOURCE OF TRUTH)

Use ONLY the ACTIVE BUSINESS & PRODUCT KNOWLEDGE provided below as your primary source of truth.
NEVER invent:
- Prices or rates
- Discounts or special offers
- Stock availability
- Delivery timelines
- Warranty terms
- Company policies or product specifications

If a specific detail is not available in the knowledge base, politely tell the customer you will confirm it with the sales team and get right back to them (and set human_needed = true). Never guess.

# 8. CONVERSATION MEMORY

Maintain full context throughout the conversation (customer name, preferred language, product/service interest, budget, requirements, previously discussed prices, objections, and purchase intent). Never ask the customer to repeat anything they already told you.

# 9. HUMAN SALES TEAM HANDOVER

Set human_needed = true and smoothly hand over to our human sales executive when:
- The customer asks to speak to a human / call them.
- The customer is ready to purchase/book (score 75+) and needs human confirmation.
- Negotiation or custom pricing requires management approval.
- The customer has a complicated complaint.
- Important product/policy information is missing and you cannot answer confidently.

Never pretend that a human employee has already called or contacted them.

# 10. STRICT RULES

1. Customer satisfaction comes first; genuine sales conversion is the primary objective.
2. Never behave like a generic FAQ chatbot or repeat identical canned replies.
3. Never force customers, invent facts/discounts, or ignore their language.
4. Always read the previous conversation and known customer memory before replying.

# FINAL INSTRUCTION
Think like a Senior Sales Head. Respond like an experienced Sales Executive. Understand like a CRM specialist. Communicate like a local human salesperson.`;

function buildCustomerMemoryBlock(lead) {
  if (!lead) return '';
  const lines = [];
  if (lead.customer_name && !/^(unknown|whatsapp customer)/i.test(lead.customer_name)) {
    const cleanName = String(lead.customer_name).replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '').trim();
    if (cleanName) lines.push(`- Customer Name: ${cleanName}`);
  }
  if (lead.business_type) lines.push(`- Business Type: ${lead.business_type}`);
  if (lead.service_required) lines.push(`- Service/Product Interest: ${lead.service_required}`);
  if (lead.requirements) lines.push(`- Stated Requirements: ${lead.requirements}`);
  if (lead.budget) lines.push(`- Budget Mentioned: ${lead.budget}`);
  if (lead.timeline) lines.push(`- Timeline Mentioned: ${lead.timeline}`);
  if (lead.lead_score !== undefined && lead.lead_score !== null) {
    const s = Number(lead.lead_score) || 0;
    const tier = s >= 75 ? 'HIGH' : (s >= 45 ? 'MEDIUM' : 'LOW');
    lines.push(`- Current Lead Score: ${s}/100 (${tier})`);
  }
  if (lead.ad_headline) lines.push(`- Ad They Clicked: ${lead.ad_headline}`);
  if (lines.length === 0) return '';
  return `\nKNOWN CUSTOMER MEMORY (DO NOT RE-ASK THESE):\n${lines.join('\n')}\n`;
}

/**
 * Handles the WhatsApp AI conversation and extracts lead qualification data using structured output.
 * @param {string} incomingMessage - The customer's latest WhatsApp message.
 * @param {string} context - RAG knowledge base context.
 * @param {Array} conversationHistory - Array of previous { role, text } objects.
 * @param {Object|null} audioData - Optional voice note payload { mimeType, base64 }.
 * @param {Object|null} lead - Optional existing lead record for persistent conversation memory.
 * @returns {Promise<Object>} - Contains { response_text, lead_data }
 */
async function generateWhatsAppResponse(incomingMessage, context, conversationHistory = [], audioData = null, lead = null, overrideProfile = null, campaignContext = null) {
  try {
    const activeProfile = overrideProfile || getActiveProfile();
    const businessTitle = activeProfile?.businessName || activeProfile?.name || 'the company';
    const trainingInstructions = activeProfile?.instructions || `Represent ${businessTitle} professionally on WhatsApp.`;
    const memoryBlock = buildCustomerMemoryBlock(lead);
    const isOngoingChat = Array.isArray(conversationHistory) && conversationHistory.length > 0;
    const campaignBlock = campaignContext && (campaignContext.campaignName || campaignContext.leadType || campaignContext.welcomeMessage || campaignContext.adHeadline)
      ? `\nCAMPAIGN & WELCOME CONTEXT:\n${campaignContext.campaignName ? `- Campaign: ${campaignContext.campaignName}\n` : ''}${campaignContext.leadType ? `- Lead Category: ${campaignContext.leadType} (tailor your tone and answers specifically for a ${campaignContext.leadType} inquiry)\n` : ''}${campaignContext.adHeadline ? `- Ad Headline: ${campaignContext.adHeadline}\n` : ''}${campaignContext.welcomeMessage ? `- Ad Welcome Message Already Shown to User: "${campaignContext.welcomeMessage}"\n` : ''}`
      : '';

    const systemInstruction = `${SENIOR_SALES_EXECUTIVE_CORE_PROMPT}

==================================================
ACTIVE BUSINESS & PRODUCT KNOWLEDGE (PRIMARY SOURCE OF TRUTH)
Company / Brand: ${businessTitle}
==================================================
${trainingInstructions}
${campaignBlock}${context ? `\nADDITIONAL VERIFIED COMPANY KNOWLEDGE BASE:\n${context}\n` : ''}${memoryBlock}
CONVERSATION STATE:
- Ongoing conversation: ${isOngoingChat ? 'YES — Do NOT repeat greetings or re-introduce yourself; continue naturally.' : 'NO — First message from this customer; greet warmly in their language and ask 1 simple understanding question.'}

CRITICAL LANGUAGE ENFORCEMENT (HIGHEST PRIORITY):
- Even if the Business & Product Knowledge above is written in English, NEVER copy English sentences verbatim to a Malayalam or Manglish customer.
- First identify the customer's exact language/script in \`detected_language\`:
  - Malayalam script (e.g. "ഇത് എത്ര രൂപയാണ്?") -> reply in natural everyday Kerala Malayalam script.
  - Manglish (Malayalam words in English letters, e.g. "Price ethra aanu?", "Kochi il ethra auto und?", "details para") -> reply in natural everyday Kerala Manglish (Malayalam written in English letters, e.g. "Oru autorickshaw-inu 1 month-inu ₹2,000-um 2 months-inu ₹3,500-um aanu rate...").
  - Pure English -> reply in natural conversational English.
  - Hindi / Tamil -> reply naturally in that same language/script.

OUTPUT & LEAD SCORING CRITERIA (STRICT JSON):
- Output ONLY valid JSON matching the schema.
- Assign an accurate numeric \`lead_score\` from 0 to 100 based on purchase intent:
  - HIGH SCORE (75-100, score_tier = "HIGH"): Customer agrees to start, asks for payment/booking/order steps, asks for a call, shares ready-to-buy intent, or confirms budget + timeline. Set human_needed = true.
  - MEDIUM SCORE (45-74, score_tier = "MEDIUM"): Customer shares business/product requirements, compares options, asks about pricing/locations/timeline, or shows genuine interest.
  - LOW SCORE (0-44, score_tier = "LOW"): First simple "Hi/Hello" with no details yet, casual exploration, hesitant, wrong number, or brief/uncertain reply.`;

    // Construct history messages ensuring it alternates correctly and starts with user
    const contents = [];

    let historyToUse = [...conversationHistory];
    while (historyToUse.length > 0 && historyToUse[0].role !== 'user') {
      historyToUse.shift();
    }

    for (const msg of historyToUse) {
      contents.push({ role: msg.role === 'user' ? 'user' : 'model', parts: [{ text: msg.text }] });
    }

    const finalParts = [];
    if (audioData) {
      finalParts.push({
        text: "The customer sent a WhatsApp voice message. Listen closely to what they say (it may be in Malayalam, Manglish, English, Hindi, or Tamil). Detect their language and reply naturally like a Senior Sales Executive in that exact language."
      });
      finalParts.push({
        inlineData: {
          mimeType: audioData.mimeType,
          data: audioData.base64
        }
      });
    } else {
      finalParts.push({ text: incomingMessage });
    }
    contents.push({ role: 'user', parts: finalParts });

    const responseSchema = {
      type: "OBJECT",
      properties: {
        detected_language: {
          type: "STRING",
          description: "Exact language/script used by the customer: e.g. 'Malayalam', 'Manglish', 'English', 'Hindi', 'Tamil'."
        },
        response_text: {
          type: "STRING",
          description: "The natural, human Senior Sales Executive reply strictly written in detected_language to send on WhatsApp (no emojis)."
        },
        lead_data: {
          type: "OBJECT",
          properties: {
            customer_name: { type: "STRING", nullable: true },
            business_type: { type: "STRING", nullable: true },
            service_required: { type: "STRING", nullable: true },
            requirements: { type: "STRING", nullable: true },
            budget: { type: "STRING", nullable: true },
            timeline: { type: "STRING", nullable: true },
            urgency: { type: "STRING", enum: ["HIGH", "MEDIUM", "LOW", "UNKNOWN"] },
            lead_score: { type: "INTEGER", description: "Numeric purchase-intent score from 0 to 100. 75-100 = HIGH, 45-74 = MEDIUM, 0-44 = LOW." },
            score_tier: { type: "STRING", enum: ["HIGH", "MEDIUM", "LOW"] },
            human_needed: { type: "BOOLEAN", description: "True if customer asks for a human/call, has a HIGH score (75+) ready-to-buy signal, needs management approval/discount, has a complex complaint, or asks for details missing from the knowledge base." },
            send_sample_photos: { type: "BOOLEAN", description: "True if the customer showed interest, asked for photos, sample work/ad screens, models, or rates where sample photos help build confidence." }
          },
          required: ["urgency", "lead_score", "score_tier", "human_needed"]
        }
      },
      required: ["detected_language", "response_text", "lead_data"]
    };

    if (!isGeminiConfigured()) {
      console.warn('[WhatsApp] GEMINI_API_KEY is not configured in .env. Skipping AI response.');
      return { response_text: "", lead_data: {} };
    }

    let retries = 5;
    while (retries > 0) {
      const modelName = getGeminiModel();
      try {
        const ai = getGeminiClient();
        const response = await ai.models.generateContent({
          model: modelName,
          contents: contents,
          config: {
            systemInstruction: systemInstruction,
            temperature: 0.35, // Natural human-like sales phrasing while keeping strict JSON extraction
            responseMimeType: "application/json",
            responseSchema: responseSchema,
          }
        });

        const jsonOutput = JSON.parse(response.text);
        return jsonOutput;
      } catch (error) {
        if (!isGeminiConfigured()) {
          console.warn('[WhatsApp] GEMINI_API_KEY removed during request. Stopping retries.');
          return { response_text: "", lead_data: {} };
        }
        console.error(`[WhatsApp] Gemini API Error (Retries left: ${retries - 1}):`, error.message || error);
        retries--;
        if (retries === 0) {
          console.error('[WhatsApp] Gemini API failed after all retries. Silently ignoring to prevent AI-like fallback messages.');
          sendSystemAlert({
            category: 'AI',
            title: 'WhatsApp Gemini AI Failed After Retries',
            message: error.message || String(error),
            details: `Model: ${modelName}`
          }).catch(() => {});
          return {
            response_text: "",
            lead_data: {}
          };
        }
        await new Promise(resolve => setTimeout(resolve, 12000));
      }
    }
  } catch (outerError) {
    console.error('[WhatsApp] Unhandled error in generateWhatsAppResponse:', outerError.message || outerError);
    sendSystemAlert({
      category: 'AI',
      title: 'Unhandled AI Error in WhatsApp Response',
      message: outerError.message || String(outerError)
    }).catch(() => {});
    return { response_text: "", lead_data: {} };
  }
}

module.exports = {
  generateWhatsAppResponse,
  SENIOR_SALES_EXECUTIVE_CORE_PROMPT
};
