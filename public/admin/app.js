// --- Security & PIN Authentication State ---
// Safe storage helpers (Edge Tracking Prevention / iOS Private Mode can block storage)
function safeSessionGet(key) {
    try { return sessionStorage.getItem(key); } catch (e) { return null; }
}
function safeSessionSet(key, val) {
    try { sessionStorage.setItem(key, val); } catch (e) {}
}
function safeSessionRemove(key) {
    try { sessionStorage.removeItem(key); } catch (e) {}
}
function safeLocalRemove(key) {
    try { localStorage.removeItem(key); } catch (e) {}
}

// Using sessionStorage so the session is automatically cleared when the browser or tab is closed
let adminToken = safeSessionGet('street_talks_admin_token') || null;
let enteredPin = '';
let isSubmittingPin = false;
let keypadInitialized = false;

// Attach authorization token to all fetch calls automatically
const originalFetch = window.fetch;
window.fetch = function(url, options = {}) {
    options = options || {};
    options.headers = options.headers || {};
    
    // Normalize headers object
    if (adminToken) {
        if (options.headers instanceof Headers) {
            options.headers.set('Authorization', `Bearer ${adminToken}`);
        } else if (Array.isArray(options.headers)) {
            options.headers.push(['Authorization', `Bearer ${adminToken}`]);
        } else {
            options.headers['Authorization'] = `Bearer ${adminToken}`;
        }
    }
    
    return originalFetch(url, options).then(res => {
        if (res.status === 401 && !String(url).includes('/auth/')) {
            // Unauthorized / expired session -> show PIN lock
            showPinOverlay();
        }
        return res;
    });
};

function showPinOverlay() {
    if (isSubmittingPin) return;
    enteredPin = '';
    updatePinDots();
    const overlay = document.getElementById('pin-lock-overlay');
    if (overlay) overlay.style.display = 'flex';
    closeForgotPinView();
}

function hidePinOverlay() {
    const overlay = document.getElementById('pin-lock-overlay');
    if (overlay) overlay.style.display = 'none';
}

function setPinStatusMessage(msg, isError = true) {
    const errorEl = document.getElementById('pin-error-msg');
    if (!errorEl) return;
    errorEl.style.color = isError ? '#f87171' : '#94a3b8';
    errorEl.innerText = msg || '';
}

function updatePinDots() {
    for (let i = 0; i < 6; i++) {
        const dot = document.getElementById(`dot-${i}`);
        if (!dot) continue;
        if (i < enteredPin.length) {
            dot.classList.add('filled');
        } else {
            dot.classList.remove('filled', 'success');
        }
    }
}

async function handlePinInput(digit) {
    if (isSubmittingPin || enteredPin.length >= 6) return;
    enteredPin += String(digit);
    updatePinDots();
    setPinStatusMessage('');

    if (enteredPin.length === 6) {
        await submitPin();
    }
}

function handlePinBackspace() {
    if (isSubmittingPin) return;
    if (enteredPin.length > 0) {
        enteredPin = enteredPin.slice(0, -1);
        updatePinDots();
        setPinStatusMessage('');
    }
}

function clearPin(keepMessage = false) {
    if (isSubmittingPin) return;
    enteredPin = '';
    updatePinDots();
    if (!keepMessage) {
        setPinStatusMessage('');
    }
}

async function submitPin() {
    if (isSubmittingPin) return;
    isSubmittingPin = true;

    const dotsContainer = document.getElementById('pin-dots-container');
    setPinStatusMessage('Verifying PIN...', false);

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 15000) : null;

    try {
        const res = await originalFetch('/api/admin/auth/verify-pin', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pin: enteredPin }),
            signal: controller ? controller.signal : undefined
        });

        let data = {};
        try {
            data = await res.json();
        } catch (parseErr) {
            data = { error: `Server returned invalid response (HTTP ${res.status}). Make sure the backend server is running.` };
        }

        if (res.ok && data.success && data.token) {
            adminToken = data.token;
            // Store only in sessionStorage so it clears on browser close (wrapped safely)
            safeSessionSet('street_talks_admin_token', adminToken);
            safeLocalRemove('street_talks_admin_token'); // clean legacy localStorage
            setPinStatusMessage('');

            // Success animation: glow green
            for (let i = 0; i < 6; i++) {
                const dot = document.getElementById(`dot-${i}`);
                if (dot) dot.classList.add('success');
            }

            setTimeout(() => {
                isSubmittingPin = false;
                enteredPin = '';
                updatePinDots();
                hidePinOverlay();
                fetchLeads();
                fetchConnectedAccounts().catch(() => {});
                fetchAdCampaigns().catch(() => {});
            }, 250);
        } else {
            // Error shake animation — keep error message visible!
            if (dotsContainer) dotsContainer.classList.add('shake-animation');
            setPinStatusMessage(data.error || 'Incorrect PIN. Please try again.', true);
            setTimeout(() => {
                if (dotsContainer) dotsContainer.classList.remove('shake-animation');
                isSubmittingPin = false;
                enteredPin = '';
                updatePinDots();
            }, 450);
        }
    } catch (err) {
        isSubmittingPin = false;
        enteredPin = '';
        updatePinDots();
        if (dotsContainer) {
            dotsContainer.classList.add('shake-animation');
            setTimeout(() => dotsContainer.classList.remove('shake-animation'), 450);
        }
        const msg = (err && err.name === 'AbortError')
            ? 'Server took too long to respond (waking up). Please enter PIN again.'
            : 'Cannot connect to server. Check internet or run node server.js.';
        setPinStatusMessage(msg, true);
    } finally {
        if (timeoutId) clearTimeout(timeoutId);
    }
}

function logoutAdmin() {
    safeSessionRemove('street_talks_admin_token');
    safeLocalRemove('street_talks_admin_token');
    adminToken = null;
    isSubmittingPin = false;
    showPinOverlay();
}

// Support instant zero-latency touch and pointer events on mobile keypad
function initKeypadListeners() {
    if (keypadInitialized) return;
    const keypadGrid = document.getElementById('pin-keypad-grid');
    if (!keypadGrid) return;
    keypadInitialized = true;

    let lastPointerDownTs = 0;

    function triggerKeypadButton(btn) {
        if (!btn) return;
        if (btn.hasAttribute('data-pin')) {
            const digit = btn.getAttribute('data-pin');
            handlePinInput(digit);
        } else if (btn.id === 'pin-btn-backspace') {
            handlePinBackspace();
        } else if (btn.id === 'pin-btn-clear') {
            clearPin(false);
        }
    }

    // Use pointerdown to eliminate 300ms mobile touch delay
    keypadGrid.addEventListener('pointerdown', (e) => {
        const btn = e.target.closest('button');
        if (!btn) return;
        lastPointerDownTs = Date.now();
        e.preventDefault(); // Prevent virtual click synthesis & double-tap delay
        triggerKeypadButton(btn);
    }, { passive: false });

    // Fallback click listener for keyboard/accessibility/browsers without pointerdown
    keypadGrid.addEventListener('click', (e) => {
        if (Date.now() - lastPointerDownTs < 450) return;
        const btn = e.target.closest('button');
        if (!btn) return;
        triggerKeypadButton(btn);
    });
}

// Attach listeners once DOM is ready
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initKeypadListeners);
} else {
    initKeypadListeners();
}

// Support physical keyboard digit input for desktop users (only when keypad is active)
document.addEventListener('keydown', (e) => {
    const overlay = document.getElementById('pin-lock-overlay');
    if (!overlay || overlay.style.display === 'none') return;
    const forgotView = document.getElementById('forgot-pin-view');
    if (forgotView && forgotView.style.display !== 'none') return;
    const tag = (e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;

    if (e.key >= '0' && e.key <= '9') {
        handlePinInput(e.key);
    } else if (e.key === 'Backspace') {
        handlePinBackspace();
    } else if (e.key === 'Escape') {
        clearPin(false);
    }
});

// ============================================
// Lock Screen: Forgot PIN OTP Reset Flow (Zero-Code Dynamic Recovery)
// ============================================
async function openForgotPinView() {
    const keypadView = document.getElementById('pin-keypad-view');
    const forgotView = document.getElementById('forgot-pin-view');
    const step1 = document.getElementById('forgot-pin-step1');
    const step2 = document.getElementById('forgot-pin-step2');
    const statusEl = document.getElementById('forgot-pin-status');
    const hintEl = document.getElementById('forgot-pin-hint');

    if (keypadView) keypadView.style.display = 'none';
    if (forgotView) forgotView.style.display = 'block';
    if (step1) step1.style.display = 'block';
    if (step2) step2.style.display = 'none';
    if (statusEl) statusEl.innerText = '';
    ['forgot-otp-input', 'forgot-new-pin-input', 'forgot-confirm-pin-input'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
    });

    if (hintEl) hintEl.innerText = 'Checking configured recovery channels...';
    try {
        const res = await originalFetch('/api/admin/auth/forgot-pin/info');
        const data = await res.json();
        if (data.success && hintEl) {
            const parts = [];
            if (data.maskedEmail) parts.push(`Email (${data.maskedEmail})`);
            if (data.maskedPhone) parts.push(`WhatsApp (${data.maskedPhone})`);
            hintEl.innerText = parts.length > 0
                ? `We will send a 6-digit OTP to your ${parts.join(' and ')}.`
                : 'No recovery Email or WhatsApp configured yet. Configure them in Settings -> Alerts or Render env vars.';
        }
    } catch (e) {
        if (hintEl) hintEl.innerText = 'We will send a 6-digit OTP to your configured owner Email & WhatsApp.';
    }
}

function closeForgotPinView() {
    const keypadView = document.getElementById('pin-keypad-view');
    const forgotView = document.getElementById('forgot-pin-view');
    if (keypadView) keypadView.style.display = 'flex';
    if (forgotView) forgotView.style.display = 'none';
}

async function requestForgotPinOtp() {
    const btn = document.getElementById('forgot-send-otp-btn');
    const statusEl = document.getElementById('forgot-pin-status');
    const step1 = document.getElementById('forgot-pin-step1');
    const step2 = document.getElementById('forgot-pin-step2');

    if (btn) { btn.disabled = true; btn.innerText = 'Sending OTP...'; }
    if (statusEl) { statusEl.style.color = '#94a3b8'; statusEl.innerText = 'Sending 6-digit OTP...'; }

    try {
        const res = await originalFetch('/api/admin/auth/forgot-pin/request', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
            throw new Error(data.error || 'Failed to send reset OTP.');
        }

        const sentVia = [];
        if (data.emailSent && data.maskedEmail) sentVia.push(`Email (${data.maskedEmail})`);
        if (data.whatsappSent && data.maskedPhone) sentVia.push(`WhatsApp (${data.maskedPhone})`);
        if (statusEl) {
            statusEl.style.color = '#34d399';
            statusEl.innerText = `✅ OTP sent to ${sentVia.join(' & ') || 'your recovery contact'}! Valid for 10 mins.`;
        }
        if (step1) step1.style.display = 'none';
        if (step2) step2.style.display = 'flex';
        const otpInput = document.getElementById('forgot-otp-input');
        if (otpInput) otpInput.focus();
    } catch (err) {
        if (statusEl) {
            statusEl.style.color = '#f87171';
            statusEl.innerText = err.message || 'Could not send OTP.';
        }
    } finally {
        if (btn) { btn.disabled = false; btn.innerText = '📩 Send 6-Digit Reset OTP'; }
    }
}

async function submitForgotPinReset() {
    const otp = (document.getElementById('forgot-otp-input')?.value || '').trim();
    const newPin = (document.getElementById('forgot-new-pin-input')?.value || '').trim();
    const confirmPin = (document.getElementById('forgot-confirm-pin-input')?.value || '').trim();
    const statusEl = document.getElementById('forgot-pin-status');
    const btn = document.getElementById('forgot-verify-btn');

    if (!/^\d{6}$/.test(otp)) {
        if (statusEl) { statusEl.style.color = '#f87171'; statusEl.innerText = 'Please enter the 6-digit OTP code.'; }
        return;
    }
    if (!/^\d{6}$/.test(newPin)) {
        if (statusEl) { statusEl.style.color = '#f87171'; statusEl.innerText = 'New PIN must be exactly 6 digits.'; }
        return;
    }
    if (newPin !== confirmPin) {
        if (statusEl) { statusEl.style.color = '#f87171'; statusEl.innerText = 'New PIN and Confirm PIN do not match.'; }
        return;
    }

    if (btn) { btn.disabled = true; btn.innerText = 'Verifying...'; }
    if (statusEl) { statusEl.style.color = '#94a3b8'; statusEl.innerText = 'Verifying OTP & saving new PIN...'; }

    try {
        const res = await originalFetch('/api/admin/auth/forgot-pin/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ otp, newPin })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success || !data.token) {
            throw new Error(data.error || 'OTP verification failed.');
        }

        adminToken = data.token;
        safeSessionSet('street_talks_admin_token', adminToken);
        safeLocalRemove('street_talks_admin_token');

        if (statusEl) { statusEl.style.color = '#34d399'; statusEl.innerText = '✅ PIN reset! Unlocking dashboard...'; }
        setTimeout(() => {
            closeForgotPinView();
            hidePinOverlay();
            fetchLeads();
            fetchConnectedAccounts().catch(() => {});
            fetchAdCampaigns().catch(() => {});
        }, 450);
    } catch (err) {
        if (statusEl) { statusEl.style.color = '#f87171'; statusEl.innerText = err.message || 'Reset failed.'; }
    } finally {
        if (btn) { btn.disabled = false; btn.innerText = '🔓 Reset PIN & Unlock'; }
    }
}

// Check existing session token on startup
async function checkAuthOnStartup() {
    if (!adminToken) {
        if (enteredPin.length === 0 && !isSubmittingPin) showPinOverlay();
        return;
    }
    
    try {
        const res = await originalFetch('/api/admin/auth/validate-session', {
            headers: { 'Authorization': `Bearer ${adminToken}` }
        });
        if (res.ok) {
            hidePinOverlay();
            fetchLeads();
            fetchConnectedAccounts().catch(() => {});
            fetchAdCampaigns().catch(() => {});
        } else {
            if (enteredPin.length === 0 && !isSubmittingPin) showPinOverlay();
        }
    } catch (e) {
        if (enteredPin.length === 0 && !isSubmittingPin) showPinOverlay();
    }
}

window.handlePinInput = handlePinInput;
window.handlePinBackspace = handlePinBackspace;
window.clearPin = clearPin;
window.logoutAdmin = logoutAdmin;

// --- Dark Mode Logic + Dynamic iOS Theme Color Sync ---
function syncIosThemeColor(isDark) {
    const inChat = document.body.classList.contains('in-chat-view');
    const color = isDark
        ? (inChat ? '#202c33' : '#111b21')
        : (inChat ? '#f0f2f5' : '#ffffff');
    document.documentElement.classList.toggle('dark-mode-root', isDark);
    document.documentElement.style.backgroundColor = color;
    const shield = document.getElementById('ios-status-bar-shield');
    if (shield) shield.style.backgroundColor = color;
    let metaTheme = document.getElementById('meta-theme-color') || document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute('content', color);
    let appleStatus = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
    if (appleStatus) appleStatus.setAttribute('content', isDark ? 'black' : 'default');
}

function toggleDarkMode() {
    document.body.classList.toggle('dark-mode');
    const isDark = document.body.classList.contains('dark-mode');
    try { localStorage.setItem('theme', isDark ? 'dark' : 'light'); } catch (e) {}
    syncIosThemeColor(isDark);
    if (typeof applyWallpaperToChat === 'function') applyWallpaperToChat(draftWallpaper);
    
    // Update icon
    const iconPath = isDark 
        ? '<path stroke-linecap="round" stroke-linejoin="round" d="M12 3v2.25m6.364.386l-1.591 1.591M21 12h-2.25m-.386 6.364l-1.591-1.591M12 18.75V21m-4.773-4.227l-1.591 1.591M5.25 12H3m4.227-4.773L5.636 5.636M15.75 12a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0z" />' 
        : '<path stroke-linecap="round" stroke-linejoin="round" d="M21.752 15.002A9.718 9.718 0 0118 15.75c-5.385 0-9.75-4.365-9.75-9.75 0-1.33.266-2.597.748-3.752A9.753 9.753 0 003 11.25C3 16.635 7.365 21 12.75 21a9.753 9.753 0 009.002-5.998z" />';
    
    document.getElementById('theme-icon').innerHTML = iconPath;
}

// Initialize theme on load
document.addEventListener('DOMContentLoaded', () => {
    let isDark = false;
    try { isDark = localStorage.getItem('theme') === 'dark'; } catch (e) {}
    if (isDark) {
        document.body.classList.add('dark-mode');
        const iconEl = document.getElementById('theme-icon');
        if (iconEl) iconEl.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" d="M12 3v2.25m6.364.386l-1.591 1.591M21 12h-2.25m-.386 6.364l-1.591-1.591M12 18.75V21m-4.773-4.227l-1.591 1.591M5.25 12H3m4.227-4.773L5.636 5.636M15.75 12a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0z" />';
    }
    syncIosThemeColor(isDark);
    if (typeof loadSavedWallpaper === 'function') loadSavedWallpaper();
});

let currentLeadId = null;
let isAiPaused = false;
let currentFilter = 'INBOX'; // 'INBOX', 'UNREAD', 'HIGH', 'NOT_CALLED', 'NOT_TAKEN', 'SPAM', 'BROADCASTS'
let currentSearchQuery = '';
let allLeadsCache = [];

// CRM Page State
let crmFilter = 'ALL'; // legacy alias
let crmSourceTab = 'ALL'; // 'ALL', 'WHATSAPP', 'META_AD', 'MANUAL'
let crmStageFilter = 'ALL'; // 'ALL', 'NEW', 'NOT_CALLED', 'NOT_TAKEN', 'CALLED', 'FOLLOW_UP', 'CONVERTED', 'LOST', 'SPAM'
let crmPriorityFilter = 'ALL'; // 'ALL', 'HIGH', 'MEDIUM', 'LOW'
let crmMonthFilter = 'ALL'; // 'ALL' or 'YYYY-MM'
let crmSearchQuery = '';
let crmSortMode = 'RECENT'; // 'RECENT', 'NEWEST', 'SCORE_DESC', 'NAME_ASC'

// Pipeline Stage & Deal Won Helpers
function getLeadCrmStage(lead) {
    if (!lead) return 'NEW';
    if (isLeadSpam(lead)) return 'SPAM';
    const explicit = String(lead.crm_stage || '').toUpperCase().trim();
    if (['NEW', 'CONTACTED', 'FOLLOW_UP', 'NEGOTIATION', 'CONVERTED', 'LOST'].includes(explicit)) {
        return explicit;
    }
    if (lead.followup_at && !lead.followup_done) return 'FOLLOW_UP';
    if (lead.call_status === 'CALLED' || lead.called === true) return 'CONTACTED';
    return 'NEW';
}

function isLeadDealWon(lead) {
    return getLeadCrmStage(lead) === 'CONVERTED';
}

function getLeadPriorityTier(lead) {
    if (isLeadSpam(lead)) return 'SPAM';
    const score = getLeadScore(lead);
    if (score >= 75) return 'HIGH';
    if (score >= 45) return 'MEDIUM';
    return 'LOW';
}

function formatPriorityBadgeOnly(lead) {
    const tier = getLeadPriorityTier(lead);
    if (tier === 'SPAM') return `<span class="crm-prio-badge is-spam">SPAM</span>`;
    if (tier === 'HIGH') return `<span class="crm-prio-badge is-high">HIGH</span>`;
    if (tier === 'MEDIUM') return `<span class="crm-prio-badge is-medium">MEDIUM</span>`;
    return `<span class="crm-prio-badge is-low">LOW</span>`;
}

function getEffectiveLeadType(lead) {
    if (!lead) return '';
    const explicit = String(lead.lead_type || '').toUpperCase();
    if (explicit === 'DISTRIBUTOR' || explicit === 'CLIENT') return explicit;
    const text = `${lead.ad_headline || ''} ${lead.business_type || ''} ${lead.service_required || ''} ${lead.campaign_welcome_message || ''} ${lead.last_message || ''}`.toLowerCase();
    if (/\b(distributor|distributorship|dealer|dealership|franchise|reseller)\b/i.test(text)) return 'DISTRIBUTOR';
    if (lead.source === 'META_CTWA_AD' || lead.source === 'META_AD' || lead.source === 'META_LEAD_AD') return 'CLIENT';
    return '';
}

function getLeadCategoryBadgeHtml(lead) {
    const t = getEffectiveLeadType(lead);
    if (t === 'DISTRIBUTOR') {
        return `<span style="background: rgba(124, 58, 237, 0.14); color: #6d28d9; border: 1px solid rgba(124, 58, 237, 0.3); font-size: 0.66rem; font-weight: 700; border-radius: 999px; padding: 1px 7px; white-space: nowrap;">🤝 Distributor</span>`;
    }
    if (t === 'CLIENT') {
        return `<span style="background: rgba(2, 132, 199, 0.12); color: #0369a1; border: 1px solid rgba(2, 132, 199, 0.28); font-size: 0.66rem; font-weight: 700; border-radius: 999px; padding: 1px 7px; white-space: nowrap;">🏥 Client</span>`;
    }
    return '';
}

function formatDetailHeaderBadges(lead) {
    if (!lead) return '';
    const leadType = getEffectiveLeadType(lead);
    const catBadge = leadType === 'DISTRIBUTOR'
        ? `<span class="detail-badge-pill is-distributor">🤝 Distributor</span>`
        : (leadType === 'CLIENT'
            ? `<span class="detail-badge-pill is-client">🏥 Client</span>`
            : '');
    if (isLeadDealWon(lead)) {
        return `${catBadge ? catBadge + ' ' : ''}<span class="detail-badge-pill deal-won-header-badge">🏆 DEAL WON</span> ${formatLeadScoreBadge(lead)}`;
    }
    const cs = lead.call_status || (lead.called === true ? 'CALLED' : 'NOT_CALLED');
    const calledHeaderBadge = cs === 'CALLED'
        ? `<span class="detail-badge-pill is-called">📞 CALLED</span>`
        : (cs === 'NOT_TAKEN'
            ? `<span class="detail-badge-pill is-not-taken">📵 NOT TAKEN</span>`
            : `<span class="detail-badge-pill is-not-called">NOT CALLED</span>`);
    return `${catBadge ? catBadge + ' ' : ''}${calledHeaderBadge} ${formatLeadScoreBadge(lead)}`;
}

// Unified datetime-local helpers
function toDatetimeLocalValue(raw) {
    if (!raw) return '';
    const s = String(raw).trim();
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s) && !/[zZ]|[+-]\d{2}:\d{2}$/.test(s)) {
        return s.slice(0, 16);
    }
    const d = new Date(s);
    if (isNaN(d.getTime())) return '';
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}T${hh}:${mi}`;
}

function parseFollowupDate(raw) {
    if (!raw) return null;
    const d = new Date(raw);
    return isNaN(d.getTime()) ? null : d;
}

// Score System Helpers (75-100 = High, 45-74 = Medium, 0-44 = Low)
function getLeadScore(lead) {
    if (!lead) return 0;
    if (lead.lead_score !== undefined && lead.lead_score !== null && Number.isFinite(Number(lead.lead_score))) {
        return Math.max(0, Math.min(100, Math.round(Number(lead.lead_score))));
    }
    const legacy = String(lead.lead_status || '').toUpperCase();
    if (legacy === 'HOT' || legacy === 'HIGH') return 85;
    if (legacy === 'WARM' || legacy === 'MEDIUM') return 55;
    if (legacy === 'COLD') return 25;
    return 15;
}

function getScoreMeta(score) {
    const s = Math.max(0, Math.min(100, Math.round(Number(score) || 0)));
    if (s >= 75) {
        return { score: s, tier: 'HIGH', label: 'High', fullLabel: 'High Score (75+)', badgeClass: 'score-high', isHigh: true };
    }
    if (s >= 45) {
        return { score: s, tier: 'MEDIUM', label: 'Medium', fullLabel: 'Medium (45–74)', badgeClass: 'score-medium', isHigh: false };
    }
    return { score: s, tier: 'LOW', label: 'Low', fullLabel: 'Low (0–44)', badgeClass: 'score-low', isHigh: false };
}

function isLeadSpam(lead) {
    return Boolean(lead && (lead.is_spam === true || String(lead.lead_status || '').toUpperCase() === 'SPAM'));
}

function formatLeadScoreBadge(lead) {
    if (!lead) return '';
    if (isLeadSpam(lead)) {
        return `<span class="status-badge SPAM">🚫 SPAM</span>`;
    }
    if (lead.lead_status === 'BROADCAST' && !lead.last_message_sender) {
        return `<span class="status-badge BROADCAST">📣 Broadcast</span>`;
    }
    const meta = getScoreMeta(getLeadScore(lead));
    return `<span class="status-badge ${meta.badgeClass}">${meta.isHigh ? '⭐ ' : ''}${meta.score} · ${meta.label}</span>`;
}

function escapeHtmlSafe(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatDisplayPhone(raw) {
    if (!raw) return '-';
    const digits = String(raw).replace(/\D/g, '');
    if (digits.length === 12 && digits.startsWith('91')) {
        return `+91 ${digits.slice(2, 7)} ${digits.slice(7)}`;
    }
    if (digits.length === 10) {
        return `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
    }
    return digits ? `+${digits}` : String(raw);
}

const WA_AVATAR_COLORS = ['#00a884', '#0284c7', '#7c3aed', '#d97706', '#db2777', '#059669', '#4f46e5', '#0d9488'];

function getWhatsAppAvatar(name, phone) {
    const clean = String(name || '').replace(/[^\p{L}\p{N}\s]/gu, '').trim();
    let initials = '';
    if (clean) {
        const parts = clean.split(/\s+/).filter(Boolean);
        initials = parts.length >= 2 ? (parts[0][0] + parts[1][0]).toUpperCase() : clean.slice(0, 2).toUpperCase();
    } else {
        const digits = String(phone || '').replace(/\D/g, '');
        initials = digits.slice(-2) || '?';
    }
    const seed = String(phone || name || '0');
    let hash = 0;
    for (let i = 0; i < seed.length; i++) hash = seed.charCodeAt(i) + ((hash << 5) - hash);
    const color = WA_AVATAR_COLORS[Math.abs(hash) % WA_AVATAR_COLORS.length];
    return { initials, color };
}

function setFilter(filterType) {
    currentFilter = filterType;
    const btnMap = {
        INBOX: 'filter-inbox-btn',
        UNREAD: 'filter-unread-btn',
        HIGH: 'filter-high-btn',
        ADS: 'filter-ads-btn',
        NOT_CALLED: 'filter-not-called-btn',
        NOT_TAKEN: 'filter-not-taken-btn',
        SPAM: 'filter-spam-btn',
        BROADCASTS: 'filter-broadcasts-btn'
    };
    Object.entries(btnMap).forEach(([key, id]) => {
        const el = document.getElementById(id);
        if (el) el.classList.toggle('active', key === filterType);
    });
    renderLeads();
}

let isFetchingLeads = false;
let lastKnownMessagesCount = 0;
let lastKnownMessagesSignature = '';
let lastLeadsSignature = '';

function computeMessagesSignature(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return '0';
    return messages.map(m => `${m.id || ''}|${m.timestamp || ''}|${m.delivery_status || ''}|${m.delivery_error || ''}`).join(';;');
}

function computeLeadsSignature(leads) {
    if (!Array.isArray(leads) || leads.length === 0) return '0';
    return leads.map(l => `${l.id}|${l.updated_at || ''}|${l.unread_count || 0}|${l.lead_score ?? ''}|${l.lead_status || ''}|${l.crm_stage || ''}|${l.followup_at || ''}|${l.followup_done ? 1 : 0}|${l.call_status || ''}|${l.customer_name || ''}|${l.last_message || ''}|${l.ai_profile_id || ''}|${l.ai_profile_manual ? 1 : 0}`).join(';;');
}

async function fetchLeads(silent = false) {
    if (isFetchingLeads) return;
    isFetchingLeads = true;
    try {
        const response = await fetch('/api/admin/leads');
        if (!response.ok) throw new Error('Failed to fetch leads');
        const nextLeads = await response.json();
        const nextSignature = computeLeadsSignature(nextLeads);
        const didChange = nextSignature !== lastLeadsSignature;

        allLeadsCache = nextLeads;
        if (!silent || didChange) {
            lastLeadsSignature = nextSignature;
            renderLeads();
            renderCrmPanel();
        }
        
        // If a lead is currently selected, refresh its conversation and live score/name header
        if (currentLeadId) {
            if (!silent || didChange) {
                const activeLead = allLeadsCache.find(l => l.id === currentLeadId);
                if (activeLead) {
                    const detailName = document.getElementById('detail-name');
                    if (detailName) detailName.innerText = activeLead.customer_name || 'Unknown User';
                    const drawerScore = document.getElementById('drawer-score');
                    if (drawerScore) {
                        const meta = getScoreMeta(getLeadScore(activeLead));
                        drawerScore.innerText = `${meta.score}/100 (${meta.fullLabel})`;
                    }
                    const detailBadges = document.getElementById('detail-badges');
                    if (detailBadges) {
                        detailBadges.innerHTML = formatDetailHeaderBadges(activeLead);
                    }
                    if (typeof syncChatAiProfileSelector === 'function') {
                        syncChatAiProfileSelector(activeLead);
                    }
                }
            }
            refreshActiveConversation();
        }
    } catch (error) {
        if (!silent) {
            console.error('Error fetching leads:', error);
            document.getElementById('leads-list').innerHTML = '<div class="loading">Error loading leads.</div>';
        }
    } finally {
        isFetchingLeads = false;
    }
}

async function refreshActiveConversation() {
    if (!currentLeadId) return;
    try {
        const response = await fetch(`/api/admin/leads/${currentLeadId}/conversations`);
        if (!response.ok) return;
        let messages = await response.json();
        messages.sort((a, b) => new Date(a.timestamp || 0) - new Date(b.timestamp || 0));

        const nextSig = computeMessagesSignature(messages);
        if (messages.length !== lastKnownMessagesCount || nextSig !== lastKnownMessagesSignature) {
            // Avoid interrupting active audio/video playback during background status refresh
            const chatWindow = document.getElementById('chat-window');
            const activeMedia = chatWindow && Array.from(chatWindow.querySelectorAll('audio, video')).some(el => !el.paused && !el.ended);
            if (activeMedia && messages.length === lastKnownMessagesCount) return;

            lastKnownMessagesCount = messages.length;
            lastKnownMessagesSignature = nextSig;
            renderConversationMessages(messages);
        }
    } catch (e) {
        // Silent fail for polling
    }
}

// Authentic WhatsApp Date & Time Formatting Helpers
function getCalendarDayDiff(dateObj) {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const targetStart = new Date(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate());
    return Math.round((todayStart - targetStart) / 86400000);
}

function getLocalDateKey(ts) {
    const d = new Date(ts || Date.now());
    if (isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function formatWhatsAppTime(ts) {
    const d = new Date(ts || Date.now());
    if (isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true });
}

function formatWhatsAppListDate(ts) {
    const d = new Date(ts || Date.now());
    if (isNaN(d.getTime())) return '';
    const diff = getCalendarDayDiff(d);
    if (diff === 0) return formatWhatsAppTime(d);
    if (diff === 1) return 'Yesterday';
    if (diff >= 2 && diff <= 6) {
        return d.toLocaleDateString([], { weekday: 'long' });
    }
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    return `${dd}/${mm}/${yyyy}`;
}

function formatWhatsAppChatDatePill(ts) {
    const d = new Date(ts || Date.now());
    if (isNaN(d.getTime())) return '';
    const diff = getCalendarDayDiff(d);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Yesterday';
    const now = new Date();
    if (d.getFullYear() === now.getFullYear()) {
        // Exact iPhone WhatsApp style: "Fri, 4 Dec"
        const wk = d.toLocaleDateString('en-GB', { weekday: 'short' });
        const dm = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
        return `${wk}, ${dm}`;
    }
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

function appendTodayDividerIfNeeded(chatWindow) {
    if (!chatWindow) return chatWindow;
    const todayKey = getLocalDateKey(Date.now());
    const groups = chatWindow.querySelectorAll('.wa-day-group');
    const lastGroup = groups.length ? groups[groups.length - 1] : null;
    if (lastGroup && lastGroup.getAttribute('data-date-key') === todayKey) {
        return lastGroup;
    }
    const group = document.createElement('div');
    group.className = 'wa-day-group';
    group.setAttribute('data-date-key', todayKey);
    group.innerHTML = `<div class="wa-date-divider"><span class="wa-date-pill">Today</span></div>`;
    chatWindow.appendChild(group);
    return group;
}

function renderLeads() {
    const listEl = document.getElementById('leads-list');
    listEl.innerHTML = '';
    
    let highScoreCount = 0;
    let adsChatsCount = 0;
    let broadcastCount = 0;
    let totalInboxUnread = 0;
    let unreadChatsCount = 0;

    const isAdLeadChat = (lead) => Boolean(
        lead && (
            ['META_CTWA_AD', 'META_AD', 'META_LEAD_AD'].includes(String(lead.source || '').toUpperCase()) ||
            lead.ad_id ||
            lead.campaign_id ||
            lead.ad_headline
        )
    );
    
    allLeadsCache.forEach(lead => {
        const score = getLeadScore(lead);
        if (score >= 75 && !isLeadSpam(lead) && lead.lead_status !== 'BROADCAST') highScoreCount++;
        if (isAdLeadChat(lead) && !isLeadSpam(lead) && lead.lead_status !== 'BROADCAST') adsChatsCount++;
        if (lead.has_received_broadcast === true || lead.lead_status === 'BROADCAST') broadcastCount++;
        if (lead.lead_status !== 'BROADCAST') {
            const u = Number(lead.unread_count || 0);
            totalInboxUnread += u;
            if (u > 0) unreadChatsCount++;
        }
    });

    // Update PWA Home Screen / Dock App Icon Red Badge Count (1 per unread chat, like WhatsApp)
    if ('setAppBadge' in navigator) {
        if (unreadChatsCount > 0) {
            navigator.setAppBadge(unreadChatsCount).catch(() => {});
        } else if ('clearAppBadge' in navigator) {
            navigator.clearAppBadge().catch(() => {});
        }
    }
    
    let leadsToRender = allLeadsCache;
    if (currentFilter === 'BROADCASTS') {
        leadsToRender = allLeadsCache.filter(l => l.has_received_broadcast === true || l.lead_status === 'BROADCAST');
    } else {
        // Non-broadcast inbox filters
        leadsToRender = allLeadsCache.filter(l => l.lead_status !== 'BROADCAST');
        if (currentFilter === 'UNREAD') {
            leadsToRender = leadsToRender.filter(l => Number(l.unread_count || 0) > 0);
        } else if (currentFilter === 'HIGH') {
            leadsToRender = leadsToRender.filter(l => getLeadScore(l) >= 75 && !isLeadSpam(l));
        } else if (currentFilter === 'ADS') {
            leadsToRender = leadsToRender.filter(l => isAdLeadChat(l) && !isLeadSpam(l));
        } else if (currentFilter === 'NOT_CALLED') {
            leadsToRender = leadsToRender.filter(l => {
                const cs = l.call_status || (l.called === true ? 'CALLED' : 'NOT_CALLED');
                return cs === 'NOT_CALLED';
            });
        } else if (currentFilter === 'NOT_TAKEN') {
            leadsToRender = leadsToRender.filter(l => l.call_status === 'NOT_TAKEN');
        } else if (currentFilter === 'SPAM') {
            leadsToRender = leadsToRender.filter(l => isLeadSpam(l));
        }
    }

    if (currentSearchQuery) {
        const q = currentSearchQuery.toLowerCase();
        leadsToRender = leadsToRender.filter(l => {
            const haystack = `${l.customer_name || ''} ${l.phone_number || ''} ${l.business_type || ''} ${l.service_required || ''} ${l.last_message || ''}`.toLowerCase();
            return haystack.includes(q);
        });
    }

    if (leadsToRender.length === 0) {
        listEl.innerHTML = `<div style="padding: 2.5rem 1rem; text-align: center; color: var(--text-secondary); font-size: 0.9rem;">No chats match this filter.</div>`;
    }
    
    leadsToRender.forEach(lead => {
        const card = document.createElement('div');
        const isActive = (currentLeadId === lead.id);
        const unreadCount = Number(lead.unread_count || 0);
        const avatar = getWhatsAppAvatar(lead.customer_name, lead.phone_number);
        
        card.className = `lead-card ${isActive ? 'active' : ''} ${unreadCount > 0 ? 'unread-lead' : ''}`;
        card.onclick = () => loadLeadDetail(lead);
        
        const timeStr = formatWhatsAppListDate(lead.updated_at || lead.created_at || Date.now());
        
        // Unread badge circle (WhatsApp green)
        const unreadBadgeHtml = unreadCount > 0
            ? `<span style="background: #25d366; color: #ffffff; font-size: 0.72rem; font-weight: 700; border-radius: 999px; min-width: 20px; height: 20px; padding: 0 6px; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;">${unreadCount}</span>`
            : '';

        // Outgoing double-tick or incoming message preview
        const previewTick = lead.last_message && lead.last_message_sender !== 'customer'
            ? `<span style="color: #53bdeb; font-size: 0.78rem; margin-right: 3px;">✓✓</span>`
            : '';
        const msgText = escapeHtmlSafe(lead.last_message || '');
        
        // Show Deal Won pill on converted leads so team doesn't accidentally call again
        const callStatus = lead.call_status || (lead.called === true ? 'CALLED' : 'NOT_CALLED');
        const dealWonBadgeHtml = isLeadDealWon(lead)
            ? `<span class="deal-won-pill">🏆 Deal Won</span>`
            : '';
        const calledBadgeHtml = isLeadDealWon(lead)
            ? dealWonBadgeHtml
            : (callStatus === 'CALLED'
                ? `<span style="background: rgba(0, 168, 132, 0.14); color: #00a884; font-size: 0.66rem; font-weight: 700; border-radius: 999px; padding: 1px 7px; white-space: nowrap;">✓ Called</span>`
                : (callStatus === 'NOT_TAKEN'
                    ? `<span style="background: rgba(245, 158, 11, 0.16); color: #d97706; font-size: 0.66rem; font-weight: 700; border-radius: 999px; padding: 1px 7px; white-space: nowrap;">📵 Not Taken</span>`
                    : `<span style="background: rgba(239, 68, 68, 0.14); color: #dc2626; font-size: 0.66rem; font-weight: 700; border-radius: 999px; padding: 1px 7px; white-space: nowrap;">Not Called</span>`));

        const isGenericBroadcastName = String(lead.customer_name || '').trim().toLowerCase() === 'broadcast recipient';
        const displayChatTitle = isGenericBroadcastName && lead.phone_number
            ? formatDisplayPhone(lead.phone_number)
            : (lead.customer_name || formatDisplayPhone(lead.phone_number) || 'Unknown User');

        card.innerHTML = `
            <div class="wa-avatar" style="background: ${avatar.color};">${avatar.initials}</div>
            <div style="flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px;">
                <div style="display: flex; justify-content: space-between; align-items: baseline; gap: 8px;">
                    <span class="lead-name" style="font-weight: ${unreadCount > 0 ? '700' : '600'}; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                        ${escapeHtmlSafe(displayChatTitle)}
                    </span>
                    <span style="font-size: 0.72rem; color: ${unreadCount > 0 ? '#00a884' : 'var(--text-secondary)'}; font-weight: ${unreadCount > 0 ? '600' : '400'}; white-space: nowrap; flex-shrink: 0;">${timeStr}</span>
                </div>
                <div style="display: flex; justify-content: space-between; align-items: center; gap: 8px;">
                    <div style="font-size: 0.82rem; color: var(--text-secondary); font-weight: 400; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1; min-width: 0;">
                        ${previewTick}${msgText}
                    </div>
                    ${unreadBadgeHtml}
                </div>
                <div style="display: flex; align-items: center; justify-content: flex-end; gap: 4px; margin-top: 1px; flex-wrap: wrap;">
                    ${getLeadCategoryBadgeHtml(lead)}
                    ${calledBadgeHtml}
                    ${formatLeadScoreBadge(lead)}
                </div>
            </div>
        `;
        listEl.appendChild(card);
    });

    const totalEl = document.getElementById('total-count');
    if (totalEl) totalEl.innerText = allLeadsCache.length;
    const highEl = document.getElementById('high-score-count');
    if (highEl) highEl.innerText = highScoreCount;
    
    // Update Inbox Unread Badge
    const inboxBadge = document.getElementById('unread-inbox-badge');
    if (inboxBadge) {
        if (totalInboxUnread > 0) {
            inboxBadge.style.display = 'block';
            inboxBadge.innerText = totalInboxUnread > 99 ? '99+' : totalInboxUnread;
        } else {
            inboxBadge.style.display = 'none';
        }
    }
    
    // Update Ads Chats Badge
    const adsBadge = document.getElementById('ads-chats-badge');
    if (adsBadge) {
        if (adsChatsCount > 0) {
            adsBadge.style.display = 'block';
            adsBadge.innerText = adsChatsCount;
        } else {
            adsBadge.style.display = 'none';
        }
    }

    // Update Broadcasts Badge
    const badge = document.getElementById('unread-broadcasts-badge');
    if (badge) {
        if (broadcastCount > 0) {
            badge.style.display = 'block';
            badge.innerText = broadcastCount;
        } else {
            badge.style.display = 'none';
        }
    }
}

// Manages which main panel is active so panels always take 100% full width
function switchMainPanel(panelName) {
    const detailPanel = document.getElementById('detail-panel');
    const emptyState = document.getElementById('empty-state');
    const bulkPanel = document.getElementById('bulk-panel');
    const adsPanel = document.getElementById('ads-panel');
    const aiTrainingPanel = document.getElementById('ai-training-panel');
    const crmPanel = document.getElementById('crm-panel');

    const isMobile = window.innerWidth <= 768;

    if (detailPanel) detailPanel.style.setProperty('display', panelName === 'detail' ? 'flex' : 'none', 'important');
    // On mobile screens, emptyState is ALWAYS hidden (never displayed) so it never bleeds or overlaps
    if (emptyState) emptyState.style.setProperty('display', (!isMobile && panelName === 'empty') ? 'flex' : 'none', 'important');
    if (bulkPanel) bulkPanel.style.setProperty('display', panelName === 'bulk' ? 'flex' : 'none', 'important');
    if (adsPanel) adsPanel.style.setProperty('display', panelName === 'ads' ? 'flex' : 'none', 'important');
    if (aiTrainingPanel) aiTrainingPanel.style.setProperty('display', panelName === 'ai-training' ? 'flex' : 'none', 'important');
    if (crmPanel) crmPanel.style.setProperty('display', panelName === 'crm' ? 'flex' : 'none', 'important');

    // Toggle full-screen mode (hides left Chats sidebar completely when viewing CRM, Meta Ads, AI Training, or Bulk Send)
    const isFullScreenPanel = (panelName === 'crm' || panelName === 'ads' || panelName === 'ai-training' || panelName === 'bulk');
    document.body.classList.toggle('crm-full-view', isFullScreenPanel);

    // Toggle body class so mobile hides the top navbar when viewing a chat, bulk, ads, crm, or ai-training panel
    if (panelName === 'detail' || panelName === 'bulk' || panelName === 'ads' || panelName === 'ai-training' || panelName === 'crm') {
        document.body.classList.add('in-chat-view');
    } else {
        document.body.classList.remove('in-chat-view');
    }
    syncIosThemeColor(document.body.classList.contains('dark-mode'));
}

function renderConversationMessages(messages) {
    const chatWindow = document.getElementById('chat-window');
    if (!chatWindow) return;
    chatWindow.innerHTML = '';

    // Check WhatsApp 24-hour customer service window based on last customer message
    const waWindowWarn = document.getElementById('wa-window-warning');
    if (waWindowWarn) {
        const customerMessages = (messages || []).filter(m => m.sender === 'customer' && m.timestamp);
        if (customerMessages.length > 0) {
            const lastCustomerMsg = customerMessages[customerMessages.length - 1];
            const lastCustomerMs = new Date(lastCustomerMsg.timestamp).getTime();
            const isExpired24h = !isNaN(lastCustomerMs) && (Date.now() - lastCustomerMs > 24 * 60 * 60 * 1000);
            waWindowWarn.style.display = isExpired24h ? 'block' : 'none';
        } else {
            waWindowWarn.style.display = 'none';
        }
    }
    
    // Calculate current AI state
    const humanInterventions = messages.filter(msg => 
        msg.sender === 'admin' || (msg.sender === 'system' && (msg.message === 'AI_PAUSED' || msg.message === 'AI_RESUMED'))
    );
    
    isAiPaused = false;
    if (humanInterventions.length > 0) {
        const lastIntervention = humanInterventions[humanInterventions.length - 1];
        if (lastIntervention.message !== 'AI_RESUMED') {
            const timeDiff = new Date() - new Date(lastIntervention.timestamp);
            if (timeDiff < 10 * 60 * 1000) {
                isAiPaused = true;
            }
        }
    }
    updateToggleBtn();
    
    let lastDateKey = '';
    let currentDayGroup = null;

    messages.forEach(msg => {
        // Group messages by calendar day so iPhone WhatsApp date pills stick smoothly at top while scrolling
        const msgTs = msg.timestamp || Date.now();
        const msgDateKey = getLocalDateKey(msgTs);
        if (!currentDayGroup || (msgDateKey && msgDateKey !== lastDateKey)) {
            lastDateKey = msgDateKey;
            currentDayGroup = document.createElement('div');
            currentDayGroup.className = 'wa-day-group';
            currentDayGroup.setAttribute('data-date-key', msgDateKey);
            currentDayGroup.innerHTML = `<div class="wa-date-divider"><span class="wa-date-pill">${formatWhatsAppChatDatePill(msgTs)}</span></div>`;
            chatWindow.appendChild(currentDayGroup);
        }

        const bubble = document.createElement('div');
        
        let bubbleClass = 'ai';
        if (msg.sender === 'customer') bubbleClass = 'customer';
        else if (msg.sender === 'admin') bubbleClass = 'admin';
        else if (msg.sender === 'system') bubbleClass = 'system';
        
        bubble.className = `bubble ${bubbleClass}`;
        
        let timeStr = "";
        if (msg.timestamp) {
           timeStr = formatWhatsAppTime(msg.timestamp);
        }
        
        // Delivery status tick mark & failure notice for admin/ai messages
        let tickHtml = "";
        let deliveryErrHtml = "";
        if (msg.sender === 'admin' || msg.sender === 'ai') {
            const dStatus = String(msg.delivery_status || '').toLowerCase();
            if (dStatus === 'failed') {
                const errText = msg.delivery_error || 'Failed to deliver via WhatsApp';
                tickHtml = `<span title="${escapeHtmlSafe(errText)}">❌</span>`;
                deliveryErrHtml = `<div class="msg-delivery-error">⚠️ ${escapeHtmlSafe(errText)}</div>`;
            } else if (dStatus === 'read') {
                tickHtml = `<span title="Read" style="color: #53bdeb; font-weight: 700;">✓✓</span>`;
            } else if (dStatus === 'delivered') {
                tickHtml = `<span title="Delivered" style="opacity: 0.85; font-weight: 700;">✓✓</span>`;
            } else if (dStatus === 'sent') {
                tickHtml = `<span title="Sent" style="opacity: 0.75;">✓</span>`;
            } else {
                tickHtml = `<span style="opacity: 0.75;">✅</span>`;
            }
        }
        
        const deleteSvg = `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" style="width: 14px; height: 14px; color: #ef4444;"><path stroke-linecap="round" stroke-linejoin="round" d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0" /></svg>`;
        const deleteHtml = msg.id ? `<button onclick="deleteMessage('${msg.id}', this)" style="background:none; border:none; cursor:pointer; padding: 0; opacity: 1; margin-right: 4px; display: flex; align-items: center;" title="Delete message">${deleteSvg}</button>` : '';
        
        const timeHtml = `<div style="font-size: 0.7rem; text-align: right; margin-top: 4px; display: flex; justify-content: flex-end; align-items: center; gap: 4px;">
            ${deleteHtml}
            <span style="display: flex; align-items: center; gap: 4px;">
                <span style="opacity: 0.6;">${timeStr}</span>
                ${tickHtml}
            </span>
        </div>`;
        
        let contentHtml = "";
        if (msg.message && msg.message.startsWith('[Voice Message] ')) {
            const url = msg.message.replace('[Voice Message] ', '');
            contentHtml = `🎤 Voice Note<br><audio controls preload="metadata" src="${url}" style="margin-top:5px;"></audio>`;
        } else if (msg.message && msg.message.startsWith('[Audio] ')) {
            const url = msg.message.replace('[Audio] ', '');
            contentHtml = `👨‍💻 Admin: 🎤 Audio<br><audio controls preload="metadata" src="${url}" style="margin-top:5px;"></audio>`;
        } else if (msg.message && msg.message.startsWith('[Image] ')) {
            const url = msg.message.replace('[Image] ', '');
            contentHtml = `👨‍💻 Admin: 🖼️ Image<br><img src="${url}" style="margin-top:5px; max-width: 220px; border-radius: 6px;" />`;
        } else if (msg.message && msg.message.startsWith('[Video] ')) {
            const url = msg.message.replace('[Video] ', '');
            contentHtml = `👨‍💻 Admin: 🎥 Video<br><video controls src="${url}" style="margin-top:5px; max-width: 220px; border-radius: 6px;"></video>`;
        } else {
            const rawMsg = msg.message || '';
            const escapedText = rawMsg.replace(/</g, "&lt;").replace(/>/g, "&gt;");
            contentHtml = msg.sender === 'admin' ? `👨‍💻 Admin: ${escapedText}` : escapedText;
        }
        
        bubble.innerHTML = contentHtml + deliveryErrHtml + timeHtml;
        (currentDayGroup || chatWindow).appendChild(bubble);
    });
    
    chatWindow.scrollTop = chatWindow.scrollHeight;
}

async function loadLeadDetail(lead) {
    currentLeadId = lead.id;
    lastKnownMessagesCount = 0;
    lastKnownMessagesSignature = '';
    const waWarn = document.getElementById('wa-window-warning');
    if (waWarn) waWarn.style.display = 'none';
    
    // Clear unread count locally and inform server
    if (lead.unread_count > 0) {
        lead.unread_count = 0;
        fetch(`/api/admin/leads/${lead.id}/read`, { method: 'POST' }).catch(() => {});
    }
    
    renderLeads(); // update active card highlight and badge counts
    switchMainPanel('detail');
    
    // Populate header details + WhatsApp circular avatar
    document.getElementById('detail-name').innerText = lead.customer_name || 'Unknown User';
    document.getElementById('detail-phone').innerText = lead.phone_number;
    const detailAvatarEl = document.getElementById('detail-avatar');
    if (detailAvatarEl) {
        const av = getWhatsAppAvatar(lead.customer_name, lead.phone_number);
        detailAvatarEl.innerText = av.initials;
        detailAvatarEl.style.background = av.color;
    }
    const callStatus = lead.call_status || (lead.called === true ? 'CALLED' : 'NOT_CALLED');
    const isLeadCalled = callStatus === 'CALLED';
    document.getElementById('detail-badges').innerHTML = formatDetailHeaderBadges(lead);
    if (typeof syncChatAiProfileSelector === 'function') {
        syncChatAiProfileSelector(lead);
    }
    
    // Update menu text & icon for called status
    updateMenuCalledState(isLeadCalled);
    
    // Populate drawer details
    document.getElementById('drawer-name').innerText = lead.customer_name || 'Unknown User';
    const drawerPhoneEl = document.getElementById('drawer-phone');
    if (drawerPhoneEl) {
        drawerPhoneEl.innerText = lead.phone_number || '';
        drawerPhoneEl.setAttribute('data-phone', lead.phone_number || '');
    }
    const drawerCallBtn = document.getElementById('drawer-call-btn');
    if (drawerCallBtn) {
        const cleanDigits = String(lead.phone_number || '').replace(/[^\d+]/g, '');
        drawerCallBtn.href = cleanDigits ? `tel:${cleanDigits}` : '#';
    }
    document.getElementById('drawer-service').innerText = lead.service_required || '-';
    document.getElementById('drawer-timeline').innerText = lead.timeline || '-';
    document.getElementById('drawer-budget').innerText = lead.budget || '-';
    const leadScoreMeta = getScoreMeta(getLeadScore(lead));
    document.getElementById('drawer-score').innerText = `${leadScoreMeta.score}/100 (${leadScoreMeta.fullLabel})`;
    document.getElementById('drawer-requirements').innerText = lead.requirements || 'No specific requirements extracted yet.';

    // Fetch conversation
    try {
        const response = await fetch(`/api/admin/leads/${lead.id}/conversations`);
        let messages = await response.json();
        messages.sort((a, b) => new Date(a.timestamp || 0) - new Date(b.timestamp || 0));
        lastKnownMessagesCount = messages.length;
        lastKnownMessagesSignature = computeMessagesSignature(messages);
        renderConversationMessages(messages);
    } catch (error) {
        console.error('Error fetching conversations:', error);
    }
}

async function syncChatAiProfileSelector(lead) {
    const topBar = document.getElementById('action-top-bar');
    const badgeEl = document.getElementById('chat-lead-ai-badge');
    const sel = document.getElementById('chat-lead-ai-profile');
    if (badgeEl) badgeEl.style.display = 'none';
    if (!sel) {
        if (topBar) topBar.classList.remove('has-meta-pill');
        return;
    }
    if (!lead) {
        sel.style.display = 'none';
        if (topBar) topBar.classList.remove('has-meta-pill');
        return;
    }

    const targetLeadId = lead.id;
    if (!Array.isArray(aiProfilesCache) || aiProfilesCache.length === 0) {
        try {
            const res = await fetch('/api/admin/ai-profiles');
            const data = await res.json();
            if (data && data.success) {
                aiProfilesCache = data.profiles || [];
                currentActiveAiProfileId = data.activeProfileId || null;
            }
        } catch (_) {}
        if (currentLeadId && targetLeadId && currentLeadId !== targetLeadId) return;
    }

    const isAdLead = Boolean(
        ['META_CTWA_AD', 'META_AD', 'META_LEAD_AD'].includes(String(lead.source || '').toUpperCase()) ||
        lead.ad_id ||
        lead.campaign_id ||
        lead.ad_headline
    );
    const isManualOverride = Boolean(lead.ai_profile_manual === true && lead.ai_profile_id);
    const rawCampLabel = String(lead.ad_headline || lead.campaign_name || '').trim();
    const shortCampLabel = rawCampLabel.length > 22 ? rawCampLabel.slice(0, 21) + '…' : rawCampLabel;

    sel.innerHTML = '';

    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    if (isAdLead) {
        defaultOpt.textContent = shortCampLabel ? `📣 Ad Default (${shortCampLabel})` : '📣 Ad Default';
    } else {
        const activeProf = (aiProfilesCache || []).find(p => p.id === currentActiveAiProfileId);
        defaultOpt.textContent = activeProf ? `🤖 Default (${activeProf.name})` : '🤖 Default Active AI';
    }
    sel.appendChild(defaultOpt);

    const seenIds = new Set();
    (aiProfilesCache || []).forEach(p => {
        if (!p || !p.id) return;
        seenIds.add(p.id);
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = isAdLead
            ? `📣 Ad · ${p.name}`
            : `🧠 ${p.name}${p.id === currentActiveAiProfileId ? ' (Active)' : ''}`;
        sel.appendChild(opt);
    });

    const leadProfileId = String(lead.ai_profile_id || '').trim();
    if (leadProfileId && !seenIds.has(leadProfileId)) {
        const fallbackOpt = document.createElement('option');
        fallbackOpt.value = leadProfileId;
        const fallbackName = lead.ai_profile_name || leadProfileId;
        fallbackOpt.textContent = isAdLead ? `📣 Ad · ${fallbackName}` : `🧠 ${fallbackName}`;
        sel.appendChild(fallbackOpt);
    }

    sel.value = leadProfileId || '';
    sel.style.display = 'inline-block';
    sel.classList.toggle('is-ad-lead', isAdLead);
    sel.classList.toggle('is-manual-override', isManualOverride);

    const selectedLabel = sel.options[sel.selectedIndex]?.textContent || '';
    if (isManualOverride) {
        sel.title = `Manual AI Profile Override: ${selectedLabel} (locked against ad campaign default)`;
    } else if (isAdLead) {
        sel.title = `Ad Lead AI Profile: ${selectedLabel} — change to manually override`;
    } else {
        sel.title = `Chat AI Profile: ${selectedLabel}`;
    }

    if (topBar) {
        const hasVisibleMeta = sel.style.display !== 'none' || (badgeEl && badgeEl.style.display !== 'none');
        topBar.classList.toggle('has-meta-pill', Boolean(hasVisibleMeta));
    }
}

async function changeCurrentLeadAiProfile(profileId) {
    if (!currentLeadId) return;
    const sel = document.getElementById('chat-lead-ai-profile');
    const idx = allLeadsCache.findIndex(l => l.id === currentLeadId);
    const prevLead = idx >= 0 ? { ...allLeadsCache[idx] } : null;
    const prevVal = prevLead ? String(prevLead.ai_profile_id || '') : '';

    if (sel) sel.disabled = true;
    try {
        const res = await fetch(`/api/admin/leads/${currentLeadId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ai_profile_id: profileId || '' })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
            throw new Error(data.error || 'Failed to update AI profile for this lead.');
        }
        if (idx >= 0) {
            allLeadsCache[idx] = data.lead || {
                ...allLeadsCache[idx],
                ai_profile_id: profileId || '',
                ai_profile_manual: Boolean(profileId)
            };
            await syncChatAiProfileSelector(allLeadsCache[idx]);
        }
    } catch (err) {
        alert('Could not switch AI training profile: ' + err.message);
        if (sel) sel.value = prevVal;
        if (prevLead) await syncChatAiProfileSelector(prevLead);
    } finally {
        if (sel) sel.disabled = false;
    }
}

function updateToggleBtn() {
    const btn = document.getElementById('ai-toggle-btn');
    const hint = document.getElementById('ai-status-hint');
    if (!btn) return;
    if (isAiPaused) {
        btn.innerHTML = "▶️ Resume AI";
        btn.classList.add('paused');
        if (hint) {
            hint.innerText = "⏸ Bot paused (Human active)";
            hint.style.color = "#f59e0b";
        }
    } else {
        btn.innerHTML = "⏸ Pause AI (10m)";
        btn.classList.remove('paused');
        if (hint) {
            hint.innerText = "⚡ Bot active (Auto-replying)";
            hint.style.color = "#10b981";
        }
    }
}

async function toggleAi() {
    if (!currentLeadId) return;
    const btn = document.getElementById('ai-toggle-btn');
    btn.disabled = true;
    
    try {
        if (isAiPaused) {
            btn.innerText = "Resuming...";
            await fetch(`/api/admin/leads/${currentLeadId}/resume`, { method: 'POST' });
        } else {
            btn.innerText = "Pausing...";
            await fetch(`/api/admin/leads/${currentLeadId}/takeover`, { method: 'POST' });
        }
        
        fetchLeads(); 
        const lead = {id: currentLeadId, phone_number: document.getElementById('detail-phone').innerText};
        loadLeadDetail(lead);
    } catch (err) {
        console.error(err);
        alert('Error toggling AI state');
    } finally {
        btn.disabled = false;
    }
}

function goBack() {
    currentLeadId = null;
    const detailPanel = document.getElementById('detail-panel');
    if (detailPanel) {
        detailPanel.style.transform = '';
        detailPanel.style.transition = '';
    }
    switchMainPanel('empty');
    const contactPanel = document.getElementById('contact-info-panel');
    if (contactPanel) contactPanel.style.display = 'none';
}

// --- WhatsApp iOS Native Left-Edge Swipe to Go Back Gesture ---
(function initIosSwipeToGoBack() {
    let startX = 0;
    let startY = 0;
    let currentX = 0;
    let isSwiping = false;
    let isHorizontalGesture = null;

    // Generous threshold so it easily catches edge swipes on iPhone / Android
    const EDGE_THRESHOLD = 70; // within 70px of left edge
    const MIN_DISMISS_DISTANCE = 70; // drag at least 70px to trigger back

    window.addEventListener('touchstart', (e) => {
        // STRICT CHECK: ONLY active when specifically inside a chat conversation!
        const detailPanel = document.getElementById('detail-panel');
        const isDetailVisible = detailPanel && detailPanel.style.display === 'flex' && document.body.classList.contains('in-chat-view');
        
        // If not in a chat (e.g. on Recent Leads list), block browser history navigation from edge swipe!
        if (!isDetailVisible || !currentLeadId) {
            isSwiping = false;
            // Prevent Safari/Chrome edge swipe from navigating back off the site
            if (e.touches && e.touches[0] && e.touches[0].clientX <= 30) {
                e.preventDefault();
            }
            return;
        }
        if (!e.touches || e.touches.length !== 1) return;

        const touch = e.touches[0];
        if (touch.clientX <= EDGE_THRESHOLD) {
            startX = touch.clientX;
            startY = touch.clientY;
            currentX = startX;
            isSwiping = true;
            isHorizontalGesture = null;
        }
    }, { passive: false, capture: true });

    window.addEventListener('touchmove', (e) => {
        if (!isSwiping || !e.touches || e.touches.length !== 1) return;

        const touch = e.touches[0];
        const deltaX = touch.clientX - startX;
        const deltaY = touch.clientY - startY;

        // Determine if horizontal on the first 5px of movement
        if (isHorizontalGesture === null) {
            if (Math.abs(deltaX) > 5 || Math.abs(deltaY) > 5) {
                isHorizontalGesture = Math.abs(deltaX) > Math.abs(deltaY) && deltaX > 0;
                if (!isHorizontalGesture) {
                    isSwiping = false;
                    return;
                }
            } else {
                return;
            }
        }

        if (!isHorizontalGesture) return;

        currentX = touch.clientX;
        const detailPanel = document.getElementById('detail-panel');
        if (detailPanel && deltaX > 0) {
            detailPanel.style.transition = 'none';
            detailPanel.style.transform = `translateX(${deltaX}px)`;
            detailPanel.style.boxShadow = '-5px 0 25px rgba(0,0,0,0.3)';
        }
    }, { passive: true, capture: true });

    const handleTouchEnd = () => {
        if (!isSwiping) return;
        isSwiping = false;

        const detailPanel = document.getElementById('detail-panel');
        if (!detailPanel) return;

        const deltaX = currentX - startX;
        if (isHorizontalGesture && deltaX >= MIN_DISMISS_DISTANCE) {
            // Animate out to the right and return to inbox list
            detailPanel.style.transition = 'transform 0.22s cubic-bezier(0.2, 0.9, 0.3, 1)';
            detailPanel.style.transform = 'translateX(100%)';
            setTimeout(() => {
                detailPanel.style.transform = '';
                detailPanel.style.transition = '';
                detailPanel.style.boxShadow = '';
                goBack();
            }, 220);
        } else {
            // Animate back to original position
            detailPanel.style.transition = 'transform 0.18s ease-out';
            detailPanel.style.transform = 'translateX(0)';
            setTimeout(() => {
                detailPanel.style.transform = '';
                detailPanel.style.transition = '';
                detailPanel.style.boxShadow = '';
            }, 180);
        }

        isHorizontalGesture = null;
    };

    window.addEventListener('touchend', handleTouchEnd, { passive: true, capture: true });
    window.addEventListener('touchcancel', handleTouchEnd, { passive: true, capture: true });
})();

function toggleContactInfo() {
    const panel = document.getElementById('contact-info-panel');
    if (panel.style.display === 'none' || panel.style.display === '') {
        panel.style.display = 'flex';
    } else {
        panel.style.display = 'none';
    }
}

// --- Three Dots Menu & Profile / Call Actions ---
function toggleThreeDotMenu(event) {
    if (event) event.stopPropagation();
    const dropdown = document.getElementById('three-dot-dropdown');
    if (!dropdown) return;
    dropdown.style.display = dropdown.style.display === 'block' ? 'none' : 'block';
}

// Close three dot dropdown when clicking anywhere outside
document.addEventListener('click', (e) => {
    const dropdown = document.getElementById('three-dot-dropdown');
    const btn = document.getElementById('three-dot-menu-btn');
    if (dropdown && dropdown.style.display === 'block') {
        if (!dropdown.contains(e.target) && (!btn || !btn.contains(e.target))) {
            dropdown.style.display = 'none';
        }
    }
});

function openContactProfileModal() {
    const dropdown = document.getElementById('three-dot-dropdown');
    if (dropdown) dropdown.style.display = 'none';
    toggleContactInfo();
}

function updateMenuCalledState(isCalled) {
    const iconEl = document.getElementById('menu-called-icon');
    const textEl = document.getElementById('menu-called-text');
    if (!iconEl || !textEl) return;
    if (isCalled) {
        iconEl.innerText = '🔄';
        textEl.innerText = 'Unmark as Called';
    } else {
        iconEl.innerText = '✅';
        textEl.innerText = 'Mark as Called';
    }
}

async function toggleCurrentLeadCalled() {
    if (!currentLeadId) return;
    const dropdown = document.getElementById('three-dot-dropdown');
    if (dropdown) dropdown.style.display = 'none';

    const currentLead = allLeadsCache.find(l => l.id === currentLeadId);
    const targetState = !(currentLead && currentLead.called === true);

    try {
        const response = await fetch(`/api/admin/leads/${currentLeadId}/called`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ called: targetState })
        });
        const resData = await response.json();
        if (resData.success) {
            if (currentLead) {
                currentLead.called = resData.called;
                currentLead.call_status = resData.call_status || (resData.called ? 'CALLED' : 'NOT_CALLED');
                currentLead.called_at = resData.called ? new Date().toISOString() : null;
            }
            renderLeads();
            renderCrmPanel();
            document.getElementById('detail-badges').innerHTML = formatDetailHeaderBadges(currentLead);
            updateMenuCalledState(resData.called);
        }
    } catch (e) {
        console.error('Failed to toggle called status:', e);
        alert('Error updating called status.');
    }
}

function callCustomerDirect() {
    const dropdown = document.getElementById('three-dot-dropdown');
    if (dropdown) dropdown.style.display = 'none';
    const phoneEl = document.getElementById('detail-phone');
    if (!phoneEl) return;
    const rawPhone = phoneEl.innerText || '';
    const cleanDigits = rawPhone.replace(/[^\d+]/g, '');
    if (cleanDigits) {
        if (currentLeadId) {
            schedulePostCallPrompt(currentLeadId);
        }
        window.location.href = `tel:${cleanDigits}`;
    } else {
        alert('Phone number not available to call.');
    }
}

function copyDrawerPhone(event) {
    if (event) event.stopPropagation();
    const phoneEl = document.getElementById('drawer-phone');
    if (!phoneEl) return;
    const phone = phoneEl.innerText || phoneEl.getAttribute('data-phone') || '';
    if (!phone) return;

    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(phone).then(showToast).catch(() => fallbackCopy(phone));
    } else {
        fallbackCopy(phone);
    }

    function showToast() {
        const toast = document.getElementById('copy-toast');
        if (toast) {
            toast.style.display = 'block';
            setTimeout(() => { toast.style.display = 'none'; }, 2000);
        }
    }

    function fallbackCopy(text) {
        const temp = document.createElement('textarea');
        temp.value = text;
        document.body.appendChild(temp);
        temp.select();
        try {
            document.execCommand('copy');
            showToast();
        } catch (e) {
            console.error('Copy failed:', e);
        }
        document.body.removeChild(temp);
    }
}

window.toggleThreeDotMenu = toggleThreeDotMenu;
window.openContactProfileModal = openContactProfileModal;
window.callCustomerDirect = callCustomerDirect;
window.copyDrawerPhone = copyDrawerPhone;
window.toggleCurrentLeadCalled = toggleCurrentLeadCalled;

async function clearCurrentChat() {
    if (!currentLeadId) return;
    if (!confirm("Are you sure you want to clear this entire conversation? This cannot be undone.")) return;
    
    try {
        const response = await fetch(`/api/admin/leads/${currentLeadId}/conversations`, {
            method: 'DELETE'
        });
        if (response.ok) {
            document.getElementById('chat-window').innerHTML = '';
            toggleContactInfo(); // close drawer
        } else {
            alert('Failed to clear chat.');
        }
    } catch (err) {
        console.error(err);
        alert('Error clearing chat.');
    }
}

let currentDeleteMsgId = null;
let currentDeleteBtnElement = null;

function deleteMessage(msgId, btnElement) {
    currentDeleteMsgId = msgId;
    currentDeleteBtnElement = btnElement;
    document.getElementById('delete-modal').style.display = 'flex';
    
    document.getElementById('btn-delete-everyone').onclick = () => confirmDeleteMessage(true);
    document.getElementById('btn-delete-me').onclick = () => confirmDeleteMessage(false);
}

async function confirmDeleteMessage(forEveryone) {
    document.getElementById('delete-modal').style.display = 'none';
    if (!currentDeleteMsgId) return;
    
    try {
        const query = forEveryone ? '?recall=true' : '';
        const response = await fetch(`/api/admin/conversations/${currentDeleteMsgId}${query}`, { method: 'DELETE' });
        if (response.ok) {
            const bubble = currentDeleteBtnElement.closest('.bubble');
            if (bubble) bubble.remove();
        } else {
            alert('Failed to delete message.');
        }
    } catch (err) {
        console.error(err);
        alert('Error deleting message.');
    }
    
    currentDeleteMsgId = null;
    currentDeleteBtnElement = null;
}

// Bulk Send Feature (Batched Background Queue + Smart Formatter + AI File Extractor)
let activeBulkJobId = null;
let bulkPollTimer = null;
let lastBulkJobSnapshot = null;
let activeBulkResultTab = 'succeeded';
let lastBulkParsedStats = { valid: [], duplicatesRemoved: 0, invalid: [] };
let bulkHeaderObjectUrl = null;
let bulkSendMode = 'now';

const BULK_KNOWN_COUNTRY_CODES = [
    '971', '974', '966', '968', '965', '973', '977', '975', '880', '94',
    '91', '92', '44', '61', '64', '65', '60', '49', '33', '39', '34',
    '31', '41', '46', '47', '45', '81', '82', '86', '62', '63', '66',
    '84', '27', '20', '234', '254', '1'
];

function getSelectedBulkCountryCode() {
    const sel = document.getElementById('bulk-default-cc');
    if (!sel) return '91';
    if (sel.value === 'CUSTOM') {
        const custom = (document.getElementById('bulk-custom-cc')?.value || '').replace(/\D/g, '');
        return custom || '91';
    }
    return sel.value.replace(/\D/g, '') || '91';
}

function onBulkCountryCodeChange() {
    const sel = document.getElementById('bulk-default-cc');
    const customInput = document.getElementById('bulk-custom-cc');
    if (customInput && sel) {
        customInput.style.display = sel.value === 'CUSTOM' ? 'inline-block' : 'none';
        if (sel.value === 'CUSTOM') customInput.focus();
    }
    refreshBulkNumbersPreview();
}

function normalizeBulkPhoneClient(rawInput, defaultCountryCode = '91') {
    const raw = String(rawInput ?? '').trim();
    if (!raw) return { ok: false, phone: '', raw, reason: 'Empty' };

    const stripped = raw.replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u00A0]/g, '').trim();
    const cleanDefaultCC = String(defaultCountryCode || '91').replace(/\D/g, '') || '91';
    const hadExplicitPlus = stripped.startsWith('+');
    const hadDoubleZero = /^00\d/.test(stripped.replace(/[\s\-().]/g, ''));

    let digits = stripped.replace(/\D/g, '');
    if (!digits) return { ok: false, phone: '', raw, reason: 'No digits' };
    if (/^(\d)\1+$/.test(digits)) return { ok: false, phone: '', raw, reason: 'Invalid placeholder' };

    if (hadDoubleZero && digits.startsWith('00')) {
        digits = digits.slice(2);
    }

    if (hadExplicitPlus || hadDoubleZero) {
        if (digits.startsWith(`${cleanDefaultCC}0`) && digits.length === cleanDefaultCC.length + 11) {
            digits = cleanDefaultCC + digits.slice(cleanDefaultCC.length + 1);
        }
    } else {
        if (digits.startsWith('0')) {
            const noZero = digits.replace(/^0+/, '');
            if (noZero.length >= 7 && noZero.length <= 12) digits = noZero;
        }
        if (digits.startsWith(`${cleanDefaultCC}0`) && digits.length === cleanDefaultCC.length + 11) {
            digits = cleanDefaultCC + digits.slice(cleanDefaultCC.length + 1);
        }
        if (cleanDefaultCC === '91') {
            if (digits.length === 10) {
                digits = `91${digits}`;
            } else if (digits.length >= 11 && digits.length <= 15 && !digits.startsWith('91')) {
                const matchesKnown = BULK_KNOWN_COUNTRY_CODES.some(cc => digits.startsWith(cc) && (digits.length - cc.length) >= 7);
                if (!matchesKnown && digits.length <= 10) digits = `91${digits}`;
            }
        } else {
            const hasDefault = digits.startsWith(cleanDefaultCC) && digits.length >= cleanDefaultCC.length + 7;
            const hasOther = BULK_KNOWN_COUNTRY_CODES.some(cc => digits.startsWith(cc) && digits.length >= cc.length + 8);
            if (!hasDefault && !hasOther && digits.length >= 7 && digits.length <= 10) {
                digits = `${cleanDefaultCC}${digits}`;
            }
        }
    }

    if (digits.length < 10) return { ok: false, phone: '', raw, reason: `Too short (${digits.length} digits)` };
    if (digits.length > 15) return { ok: false, phone: '', raw, reason: `Too long (${digits.length} digits)` };
    return { ok: true, phone: digits, raw };
}

function extractAndCleanBulkNumbersClient(rawText, defaultCountryCode = '91') {
    const valid = [];
    const seen = new Set();
    const invalid = [];
    let duplicatesRemoved = 0;

    if (!rawText || !String(rawText).trim()) {
        return { valid, duplicatesRemoved, invalid };
    }

    const text = String(rawText).replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u00A0]/g, ' ');
    const isVcard = /BEGIN:VCARD/i.test(text) && /TEL[;:]/i.test(text);
    const candidates = [];

    if (isVcard) {
        text.split(/\r?\n/).forEach(line => {
            const m = line.match(/^TEL[^:]*:(.+)$/i);
            if (m && m[1]) candidates.push(m[1].trim());
        });
    } else {
        const masked = text
            .replace(/\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b/g, ' ')
            .replace(/\b\d{1,2}[-/]\d{1,2}[-/]\d{2,4}\b/g, ' ')
            .replace(/(?:₹|Rs\.?|INR|\$)\s*\d[\d,]*(?:\.\d+)?/gi, ' ');

        const segments = masked.split(/[\r\n,;\t|]+/);
        const phoneRegex = /(?:\+|00)?\d[\d\s().\-]{6,20}\d/g;

        for (const seg of segments) {
            const trimmed = seg.trim();
            if (!trimmed) continue;

            if (/^[+\d\s().\-]+$/.test(trimmed)) {
                const plusCount = (trimmed.match(/\+/g) || []).length;
                if (plusCount > 1) {
                    trimmed.split(/(?=\+)/).map(p => p.trim()).filter(Boolean).forEach(p => candidates.push(p));
                    continue;
                }
                const multiSpaceParts = trimmed.split(/\s{2,}/).filter(Boolean);
                if (multiSpaceParts.length > 1) {
                    multiSpaceParts.forEach(p => candidates.push(p.trim()));
                } else {
                    const spaceTokens = trimmed.split(/\s+/).filter(Boolean);
                    if (spaceTokens.length > 1 && spaceTokens.every(t => t.replace(/\D/g, '').length >= 10)) {
                        spaceTokens.forEach(t => candidates.push(t));
                    } else {
                        candidates.push(trimmed);
                    }
                }
                continue;
            }

            const matches = trimmed.match(phoneRegex);
            if (matches) matches.forEach(m => candidates.push(m.trim()));
        }
    }

    for (const cand of candidates) {
        const res = normalizeBulkPhoneClient(cand, defaultCountryCode);
        if (res.ok) {
            if (seen.has(res.phone)) duplicatesRemoved++;
            else {
                seen.add(res.phone);
                valid.push(res.phone);
            }
        } else if (cand.replace(/\D/g, '').length >= 5) {
            invalid.push({ raw: cand.slice(0, 60), reason: res.reason });
        }
    }

    return { valid, duplicatesRemoved, invalid };
}

function refreshBulkNumbersPreview() {
    const box = document.getElementById('bulk-numbers');
    if (!box) return;
    const cc = getSelectedBulkCountryCode();
    const parsed = extractAndCleanBulkNumbersClient(box.value, cc);
    lastBulkParsedStats = parsed;

    const validEl = document.getElementById('bulk-count-valid');
    const dupEl = document.getElementById('bulk-count-dup');
    const dupPill = document.getElementById('bulk-pill-dup');
    const invEl = document.getElementById('bulk-count-invalid');
    const invPill = document.getElementById('bulk-pill-invalid');
    const invBox = document.getElementById('bulk-invalid-preview');
    const sendBtn = document.getElementById('bulk-send-btn');
    const headerChip = document.getElementById('bulk-header-ready-chip');
    const prevCount = document.getElementById('bulk-prev-count');

    if (validEl) validEl.innerText = String(parsed.valid.length);
    if (headerChip) headerChip.innerText = `${parsed.valid.length} ready`;
    if (prevCount) prevCount.innerText = String(parsed.valid.length);
    if (dupEl) dupEl.innerText = String(parsed.duplicatesRemoved);
    if (dupPill) dupPill.style.display = parsed.duplicatesRemoved > 0 ? 'inline-flex' : 'none';
    if (invEl) invEl.innerText = String(parsed.invalid.length);
    if (invPill) invPill.style.display = parsed.invalid.length > 0 ? 'inline-flex' : 'none';
    if (invBox && parsed.invalid.length === 0) invBox.style.display = 'none';
    if (invBox && parsed.invalid.length > 0) {
        invBox.innerHTML = `<div style="font-weight:700;margin-bottom:4px;">Skipped invalid entries (${parsed.invalid.length}):</div>` +
            parsed.invalid.slice(0, 30).map(it => `<div>• <code>${escapeHtmlSafe(it.raw)}</code> — ${escapeHtmlSafe(it.reason)}</div>`).join('') +
            (parsed.invalid.length > 30 ? `<div style="opacity:0.75;margin-top:3px;">...and ${parsed.invalid.length - 30} more</div>` : '');
    }

    if (sendBtn && !activeBulkJobId) {
        const isSched = bulkSendMode === 'schedule' && Boolean((document.getElementById('bulk-schedule-datetime')?.value || '').trim());
        const baseLabel = isSched ? 'Schedule Broadcast' : 'Send Broadcast';
        sendBtn.innerText = parsed.valid.length > 0
            ? `${baseLabel} (${parsed.valid.length})`
            : baseLabel;
    }
}

function handleBulkHeaderImageChange(event) {
    const file = event?.target?.files?.[0];
    if (!file) return;
    if (bulkHeaderObjectUrl) URL.revokeObjectURL(bulkHeaderObjectUrl);
    bulkHeaderObjectUrl = URL.createObjectURL(file);

    const emptyEl = document.getElementById('bulk-media-empty');
    const rowEl = document.getElementById('bulk-media-preview-row');
    const thumbEl = document.getElementById('bulk-media-thumb');
    const nameEl = document.getElementById('bulk-media-filename');
    if (thumbEl) thumbEl.src = bulkHeaderObjectUrl;
    if (nameEl) nameEl.innerText = file.name || 'Header image';
    if (emptyEl) emptyEl.style.display = 'none';
    if (rowEl) rowEl.style.display = 'flex';
    updateBulkLivePreview();
}

function handleBulkHeaderUrlInput(val) {
    const url = String(val || '').trim();
    const fileInput = document.getElementById('bulk-image-file');
    if (!fileInput?.files?.[0]) {
        const emptyEl = document.getElementById('bulk-media-empty');
        const rowEl = document.getElementById('bulk-media-preview-row');
        const thumbEl = document.getElementById('bulk-media-thumb');
        const nameEl = document.getElementById('bulk-media-filename');
        if (url) {
            if (thumbEl) thumbEl.src = url;
            if (nameEl) nameEl.innerText = 'Image from URL';
            if (emptyEl) emptyEl.style.display = 'none';
            if (rowEl) rowEl.style.display = 'flex';
        } else {
            if (emptyEl) emptyEl.style.display = 'flex';
            if (rowEl) rowEl.style.display = 'none';
        }
    }
    updateBulkLivePreview();
}

function clearBulkHeaderImage() {
    const fileInput = document.getElementById('bulk-image-file');
    const urlInput = document.getElementById('bulk-image-url');
    if (fileInput) fileInput.value = '';
    if (urlInput) urlInput.value = '';
    if (bulkHeaderObjectUrl) {
        URL.revokeObjectURL(bulkHeaderObjectUrl);
        bulkHeaderObjectUrl = null;
    }
    const emptyEl = document.getElementById('bulk-media-empty');
    const rowEl = document.getElementById('bulk-media-preview-row');
    if (emptyEl) emptyEl.style.display = 'flex';
    if (rowEl) rowEl.style.display = 'none';
    updateBulkLivePreview();
}

function setBulkSendMode(mode) {
    bulkSendMode = mode === 'schedule' ? 'schedule' : 'now';
    document.getElementById('bulk-mode-now')?.classList.toggle('active', bulkSendMode === 'now');
    document.getElementById('bulk-mode-schedule')?.classList.toggle('active', bulkSendMode === 'schedule');
    const wrap = document.getElementById('bulk-schedule-wrap');
    if (wrap) wrap.style.display = bulkSendMode === 'schedule' ? 'block' : 'none';
    if (bulkSendMode === 'now') {
        const dt = document.getElementById('bulk-schedule-datetime');
        if (dt) dt.value = '';
    }
    updateBulkScheduleLabel();
    refreshBulkNumbersPreview();
}

function applyBulkSchedulePreset(preset) {
    const now = new Date();
    let target = new Date(now.getTime());
    if (preset === '15m') target.setMinutes(target.getMinutes() + 15);
    else if (preset === '1h') target.setHours(target.getHours() + 1);
    else if (preset === '3h') target.setHours(target.getHours() + 3);
    else if (preset === 'tomorrow9') {
        target.setDate(target.getDate() + 1);
        target.setHours(9, 0, 0, 0);
    }
    const dt = document.getElementById('bulk-schedule-datetime');
    if (dt) dt.value = toDatetimeLocalValue(target.toISOString());
    updateBulkScheduleLabel();
    refreshBulkNumbersPreview();
}

function updateBulkScheduleLabel() {
    const timingEl = document.getElementById('bulk-prev-timing');
    const timeTextEl = document.getElementById('bulk-wa-prev-time-text');
    const val = (document.getElementById('bulk-schedule-datetime')?.value || '').trim();
    if (bulkSendMode === 'schedule' && val) {
        const d = new Date(val);
        if (!isNaN(d.getTime())) {
            const label = d.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
            if (timingEl) timingEl.innerText = `Scheduled: ${label}`;
            if (timeTextEl) timeTextEl.innerText = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            return;
        }
    }
    if (timingEl) timingEl.innerText = bulkSendMode === 'schedule' ? 'Pick a schedule time' : 'Sending immediately';
    if (timeTextEl) timeTextEl.innerText = 'Now';
}

function updateBulkLivePreview() {
    const tpl = (document.getElementById('bulk-template')?.value || '').trim();
    const body = (document.getElementById('bulk-message-text')?.value || '').trim();
    const vars = (document.getElementById('bulk-variables')?.value || '').trim();
    const url = (document.getElementById('bulk-image-url')?.value || '').trim();
    const file = document.getElementById('bulk-image-file')?.files?.[0];

    const tplTag = document.getElementById('bulk-preview-tpl-tag');
    if (tplTag) tplTag.innerText = tpl || 'template';

    const imgWrap = document.getElementById('bulk-wa-prev-img-wrap');
    const imgEl = document.getElementById('bulk-wa-prev-img');
    const previewSrc = file && bulkHeaderObjectUrl ? bulkHeaderObjectUrl : url;
    if (imgWrap && imgEl) {
        if (previewSrc) {
            imgEl.src = previewSrc;
            imgWrap.style.display = 'block';
        } else {
            imgWrap.style.display = 'none';
        }
    }

    const bodyEl = document.getElementById('bulk-wa-prev-body');
    if (bodyEl) {
        if (body) {
            bodyEl.innerText = body;
        } else if (tpl) {
            bodyEl.innerText = `[Template: ${tpl}]${vars ? `\nVariables: ${vars}` : ''}`;
        } else {
            bodyEl.innerText = 'Paste your message text to preview it here, or send directly using your approved Meta template.';
        }
    }
}

function toggleBulkInvalidList() {
    const invBox = document.getElementById('bulk-invalid-preview');
    if (!invBox) return;
    invBox.style.display = invBox.style.display === 'none' ? 'block' : 'none';
}

function showBulkImportFeedback(msg, isError = false) {
    const el = document.getElementById('bulk-import-feedback');
    if (!el) return;
    el.innerText = msg;
    el.style.display = 'block';
    el.style.background = isError ? 'rgba(239, 68, 68, 0.12)' : 'rgba(16, 185, 129, 0.12)';
    el.style.color = isError ? '#dc2626' : '#047857';
    el.style.borderColor = isError ? 'rgba(239, 68, 68, 0.35)' : 'rgba(16, 185, 129, 0.3)';
}

function setBulkNumbersFromList(numbersList, sourceLabel = '') {
    const box = document.getElementById('bulk-numbers');
    if (!box) return;
    const append = document.getElementById('bulk-import-append')?.checked !== false;
    const cc = getSelectedBulkCountryCode();
    const existing = append ? extractAndCleanBulkNumbersClient(box.value, cc).valid : [];
    const merged = [...existing, ...numbersList];
    const finalParsed = extractAndCleanBulkNumbersClient(merged.join('\n'), cc);
    box.value = finalParsed.valid.join('\n');
    refreshBulkNumbersPreview();
    if (sourceLabel) {
        showBulkImportFeedback(
            `✅ ${sourceLabel}: ${finalParsed.valid.length} ready number(s)` +
            (finalParsed.duplicatesRemoved > 0 ? ` (${finalParsed.duplicatesRemoved} duplicates removed)` : '')
        );
    }
}

function applyBulkNumbersClean() {
    const box = document.getElementById('bulk-numbers');
    if (!box) return;
    const cc = getSelectedBulkCountryCode();
    const parsed = extractAndCleanBulkNumbersClient(box.value, cc);
    if (parsed.valid.length === 0) {
        showBulkImportFeedback('⚠️ No valid phone numbers found to format.', true);
        return;
    }
    box.value = parsed.valid.join('\n');
    refreshBulkNumbersPreview();
    showBulkImportFeedback(
        `✅ Formatted ${parsed.valid.length} clean number(s) (+${cc} default)` +
        (parsed.duplicatesRemoved > 0 ? `, removed ${parsed.duplicatesRemoved} duplicate(s)` : '') +
        (parsed.invalid.length > 0 ? `, skipped ${parsed.invalid.length} invalid` : '') + '.'
    );
}

function clearBulkNumbersBox() {
    const box = document.getElementById('bulk-numbers');
    if (box) box.value = '';
    const fb = document.getElementById('bulk-import-feedback');
    if (fb) fb.style.display = 'none';
    refreshBulkNumbersPreview();
}

function loadCrmLeadsIntoBulk(filterType) {
    if (!filterType) return;
    const leads = Array.isArray(allLeadsCache) ? allLeadsCache : [];
    let filtered = leads.filter(l => !isLeadSpam(l) && l.phone_number);
    if (filterType === 'HIGH') {
        filtered = filtered.filter(l => getLeadScore(l) >= 75);
    } else if (filterType === 'DISTRIBUTOR') {
        filtered = filtered.filter(l => getEffectiveLeadType(l) === 'DISTRIBUTOR');
    } else if (filterType === 'CLIENT') {
        filtered = filtered.filter(l => getEffectiveLeadType(l) === 'CLIENT');
    }
    const phones = filtered.map(l => l.phone_number).filter(Boolean);
    if (phones.length === 0) {
        showBulkImportFeedback(`⚠️ No CRM leads found matching "${filterType}".`, true);
        return;
    }
    setBulkNumbersFromList(phones, `Loaded ${phones.length} CRM lead(s)`);
}

async function handleBulkContactsFileImport(event) {
    const file = event?.target?.files?.[0];
    if (!file) return;
    event.target.value = '';

    const cc = getSelectedBulkCountryCode();
    const nameLower = String(file.name || '').toLowerCase();
    const btn = document.getElementById('bulk-file-import-btn');
    const origBtnText = btn ? btn.innerText : '';
    if (btn) { btn.disabled = true; btn.innerText = '⏳ Reading file...'; }

    try {
        // 1. Excel files (.xlsx / .xls) — instant local parsing via SheetJS (supports thousands of rows!)
        if (/\.(xlsx|xls)$/i.test(nameLower) && typeof XLSX !== 'undefined') {
            const buf = await file.arrayBuffer();
            const wb = XLSX.read(new Uint8Array(buf), { type: 'array' });
            const rawValues = [];
            wb.SheetNames.forEach(sheetName => {
                const sheet = wb.Sheets[sheetName];
                const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false });
                rows.forEach(row => {
                    if (Array.isArray(row)) {
                        row.forEach(cell => {
                            if (cell !== null && cell !== undefined && String(cell).trim()) {
                                rawValues.push(String(cell).trim());
                            }
                        });
                    }
                });
            });
            const parsed = extractAndCleanBulkNumbersClient(rawValues.join('\n'), cc);
            if (parsed.valid.length === 0) {
                showBulkImportFeedback(`⚠️ No phone numbers found in ${file.name}.`, true);
            } else {
                setBulkNumbersFromList(parsed.valid, `Imported from ${file.name}`);
            }
            return;
        }

        // 2. Plain text / CSV / TSV / VCF — instant local parsing
        if (/\.(csv|tsv|txt|vcf)$/i.test(nameLower)) {
            const txt = await file.text();
            const parsed = extractAndCleanBulkNumbersClient(txt, cc);
            if (parsed.valid.length === 0) {
                showBulkImportFeedback(`⚠️ No valid phone numbers found in ${file.name}.`, true);
            } else {
                setBulkNumbersFromList(parsed.valid, `Imported from ${file.name}`);
            }
            return;
        }

        // 3. PDF / Photos / Screenshots / Other docs -> Gemini AI Extractor endpoint
        if (btn) btn.innerText = '✨ AI Extracting...';
        showBulkImportFeedback(`✨ Analyzing "${file.name}" with Gemini AI to extract phone numbers...`);
        const formData = new FormData();
        formData.append('file', file);
        formData.append('defaultCountryCode', cc);

        const res = await fetch('/api/admin/bulk-extract-numbers', {
            method: 'POST',
            body: formData
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
            throw new Error(data.error || 'AI extraction failed.');
        }
        if (!Array.isArray(data.valid) || data.valid.length === 0) {
            showBulkImportFeedback(`⚠️ AI could not find any phone numbers inside ${file.name}.`, true);
        } else {
            setBulkNumbersFromList(data.valid, `✨ AI extracted from ${file.name}`);
        }
    } catch (err) {
        console.error('File import error:', err);
        showBulkImportFeedback(`❌ Failed to import ${file.name}: ${err.message}`, true);
    } finally {
        if (btn) { btn.disabled = false; btn.innerText = origBtnText || '📂 Upload File (Excel / CSV / PDF / Photo)'; }
    }
}

async function extractBulkNumbersWithAI() {
    const box = document.getElementById('bulk-numbers');
    const rawText = (box?.value || '').trim();
    if (!rawText) {
        showBulkImportFeedback('⚠️ Paste messy text or contact notes in the box first, then click AI Extract.', true);
        return;
    }

    const cc = getSelectedBulkCountryCode();
    const btn = document.getElementById('bulk-ai-extract-btn');
    const origText = btn ? btn.innerText : '✨ AI Extract Text';
    if (btn) { btn.disabled = true; btn.innerText = '⏳ Extracting...'; }
    showBulkImportFeedback('✨ Using Gemini AI to extract only valid phone numbers from your text...');

    try {
        const res = await fetch('/api/admin/bulk-extract-numbers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: rawText, defaultCountryCode: cc })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
            throw new Error(data.error || 'AI extraction failed.');
        }
        if (!Array.isArray(data.valid) || data.valid.length === 0) {
            showBulkImportFeedback('⚠️ AI did not find any valid phone numbers in that text.', true);
            return;
        }
        if (box) box.value = data.valid.join('\n');
        refreshBulkNumbersPreview();
        showBulkImportFeedback(
            `✨ AI extracted ${data.valid.length} clean phone number(s)` +
            (data.duplicatesRemoved > 0 ? ` (${data.duplicatesRemoved} duplicate(s) removed)` : '') +
            (data.note ? ` — ${data.note}` : '.')
        );
    } catch (err) {
        showBulkImportFeedback(`❌ AI extract error: ${err.message}`, true);
    } finally {
        if (btn) { btn.disabled = false; btn.innerText = origText; }
    }
}

function toggleBulkPanel() {
    const bulkPanel = document.getElementById('bulk-panel');
    if (bulkPanel && bulkPanel.style.display === 'flex') {
        hideBulkPanel();
    } else {
        showBulkPanel();
    }
}

function showBulkPanel() {
    switchMainPanel('bulk');
    refreshBulkNumbersPreview();
    updateBulkLivePreview();
    updateBulkScheduleLabel();
    loadBulkTemplates(false);
    restoreActiveBulkJobIfAny();
}

// Meta WhatsApp Templates Picker & Direct-to-Meta Creator
let waTemplatesCache = [];

async function loadBulkTemplates(forceRefresh = false) {
    const sel = document.getElementById('bulk-template-select');
    const listEl = document.getElementById('watpl-existing-list');
    if (!forceRefresh && waTemplatesCache.length > 0 && sel && sel.options.length > 1) {
        renderWaTemplatesModalList();
        return;
    }
    if (listEl) listEl.innerHTML = '<div class="wa-tpl-hint">Syncing templates from Meta…</div>';
    try {
        const res = await fetch('/api/admin/whatsapp/templates');
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.error || 'Could not load templates.');
        waTemplatesCache = Array.isArray(data.templates) ? data.templates : [];

        if (sel) {
            const currentVal = sel.value || (document.getElementById('bulk-template')?.value || '').trim();
            sel.innerHTML = '<option value="">Choose an approved Meta template…</option>';
            waTemplatesCache.forEach(t => {
                const opt = document.createElement('option');
                opt.value = t.name;
                const statusIcon = t.status === 'APPROVED' ? '✓' : (t.status === 'PENDING' ? '⏳' : '!');
                const mediaTag = t.headerFormat === 'IMAGE' ? ' · Image' : '';
                opt.textContent = `${statusIcon} ${t.name} (${t.language}${mediaTag}) — ${t.status}`;
                sel.appendChild(opt);
            });
            if (currentVal && waTemplatesCache.some(t => t.name === currentVal)) {
                sel.value = currentVal;
            }
        }
        renderWaTemplatesModalList();
    } catch (err) {
        if (listEl) {
            listEl.innerHTML = `<div class="wa-tpl-hint" style="color:#dc2626;">${escapeHtmlSafe(err.message)}</div>`;
        }
    }
}

function onBulkTemplateSelect(templateName) {
    const infoEl = document.getElementById('bulk-tpl-selected-info');
    if (!templateName) {
        if (infoEl) infoEl.style.display = 'none';
        return;
    }
    const tpl = waTemplatesCache.find(t => t.name === templateName);
    if (!tpl) return;

    const nameEl = document.getElementById('bulk-template');
    const langEl = document.getElementById('bulk-language');
    const msgEl = document.getElementById('bulk-message-text');
    if (nameEl) nameEl.value = tpl.name;
    if (langEl) langEl.value = tpl.language || 'en';
    if (msgEl && tpl.bodyText) msgEl.value = tpl.bodyText;

    if (infoEl) {
        const parts = [`<strong>${escapeHtmlSafe(tpl.status)}</strong>`];
        if (tpl.headerFormat === 'IMAGE') parts.push('Image header required (upload JPG/PNG below)');
        if (tpl.variableCount > 0) parts.push(`${tpl.variableCount} variable(s) required`);
        else parts.push('No variables needed');
        infoEl.innerHTML = parts.join(' · ');
        infoEl.style.display = 'flex';
        infoEl.style.borderColor = tpl.status === 'APPROVED' ? 'rgba(0,168,132,0.3)' : 'rgba(245,158,11,0.4)';
        infoEl.style.background = tpl.status === 'APPROVED' ? 'rgba(0,168,132,0.08)' : 'rgba(245,158,11,0.1)';
    }
    updateBulkLivePreview();
}

function renderWaTemplatesModalList() {
    const listEl = document.getElementById('watpl-existing-list');
    if (!listEl) return;
    if (!waTemplatesCache.length) {
        listEl.innerHTML = '<div class="wa-tpl-hint">No templates found on your WhatsApp Business Account yet.</div>';
        return;
    }
    listEl.innerHTML = waTemplatesCache.map(t => {
        const statusCls = `is-${String(t.status || '').toLowerCase()}`;
        const btnBadge = Array.isArray(t.buttons) && t.buttons.length > 0 ? ` · ${t.buttons.length} btn` : '';
        return `
            <div class="wa-tpl-item">
                <div class="wa-tpl-item-main">
                    <div class="wa-tpl-item-name">${escapeHtmlSafe(t.name)}</div>
                    <div class="wa-tpl-item-meta">${escapeHtmlSafe(t.category)} · ${escapeHtmlSafe(t.language)}${t.headerFormat && t.headerFormat !== 'NONE' ? ` · ${escapeHtmlSafe(t.headerFormat)}` : ''}${btnBadge}</div>
                    ${t.rejectedReason && t.rejectedReason !== 'NONE' ? `<div class="wa-tpl-item-meta" style="color:#dc2626;">Reason: ${escapeHtmlSafe(t.rejectedReason)}</div>` : ''}
                </div>
                <div class="wa-tpl-item-actions">
                    <span class="wa-tpl-status ${statusCls}">${escapeHtmlSafe(t.status)}</span>
                    ${t.status === 'APPROVED' ? `<button type="button" class="bulk-mini-btn" onclick="useMetaTemplateFromModal('${escapeHtmlSafe(t.name)}')">Use</button>` : ''}
                    <button type="button" class="bulk-mini-btn" onclick="editMetaTemplate('${escapeHtmlSafe(t.name)}')" title="Edit template in wizard">Edit</button>
                    <button type="button" class="bulk-clear-link" onclick="deleteMetaTemplate('${escapeHtmlSafe(t.name)}')" title="Delete from Meta">Del</button>
                </div>
            </div>
        `;
    }).join('');
}

// ============================================
// Meta-Style 2-Step Template Wizard State & Live Validation
// ============================================
let waTplStep = 1;
let waTplCategory = 'MARKETING';
let waTplSubType = 'DEFAULT';
let waTplEditingId = null;
let waTplEditingName = '';
let waTplButtons = []; // [{ type, text, url, phone_number, example }]
let waTplCarouselCards = []; // [{ body, buttonText, buttonUrl, file, previewUrl, error }]
let waTplVarSamples = {}; // { 1: 'Sreenath', 2: 'Happy Moves' }
let waTplPreviewObjectUrl = null;
let waTplMediaError = '';

const WA_TPL_CATEGORY_INFO = {
    MARKETING: {
        goodFor: 'Welcome messages, promotions, offers, coupons, newsletters, announcements',
        areas: 'Media, header, body, footer, button',
        types: [
            {
                id: 'DEFAULT',
                name: 'Default',
                desc: 'Send messages with media and customised buttons to engage your customers.',
                goodFor: 'Welcome messages, promotions, offers, coupons, newsletters, announcements',
                areas: 'Media, header, body, footer, button',
                sampleBody: 'Hey there! Check out our latest offer now!\n\nUse code *HEALTH* to get an additional 10% off on your entire purchase.',
                sampleButtons: [
                    { icon: '↗', text: 'Shop now' },
                    { icon: '⧉', text: 'Copy code' }
                ],
                sampleImage: '/images/tpl-preview-offer.jpg',
                sampleBanner: '🎁 Offer Banner Image'
            },
            {
                id: 'CATALOGUE',
                name: 'Catalogue',
                desc: 'Send messages that drive sales by connecting your product catalogue.',
                goodFor: 'Product showcases, store promotions, browsing your WhatsApp catalogue',
                areas: 'Body, footer, View catalog button',
                sampleBody: 'Hi! Explore our latest product collection right inside WhatsApp and place your order effortlessly.',
                sampleButtons: [{ icon: '🛍', text: 'View catalog' }],
                sampleImage: '/images/tpl-preview-catalogue.jpg',
                sampleBanner: '🛍 Product Catalogue'
            },
            {
                id: 'FLOWS',
                name: 'Flows',
                desc: 'Send a form to capture customer interests, appointment requests or run surveys.',
                goodFor: 'Demo bookings, lead capture forms, customer feedback surveys',
                areas: 'Header, body, footer, Open form button',
                sampleBody: 'Book your live product demo in under 30 seconds by tapping the form button below.',
                sampleButtons: [{ icon: '📋', text: 'Open form' }],
                sampleBanner: ''
            },
            {
                id: 'ORDER_DETAILS',
                name: 'Order details',
                desc: 'Send messages through which customers can pay you.',
                goodFor: 'Order invoices, payment links, instant checkout inside WhatsApp',
                areas: 'Header, body, footer, Review and pay button',
                sampleBody: 'Thank you for your order! Tap below to review your items and complete your payment securely.',
                sampleButtons: [{ icon: '💳', text: 'Review and pay' }],
                sampleBanner: ''
            },
            {
                id: 'CALL_PERMISSION',
                name: 'Calling permissions request',
                desc: 'Ask customers if you can call them on WhatsApp.',
                goodFor: 'Getting customer consent before making WhatsApp Business voice calls',
                areas: 'Body (Meta automatically adds Allow / Decline call prompt)',
                sampleBody: 'Would you like our team to give you a quick WhatsApp call to explain pricing and schedule a demo?',
                sampleButtons: [
                    { icon: '📞', text: 'Allow calls' },
                    { icon: '✕', text: 'Decline' }
                ],
                sampleBanner: ''
            },
            {
                id: 'CAROUSEL',
                name: 'Carousel',
                desc: 'Send a single text message accompanied by a set of up to 10 media cards in a horizontally scrollable view.',
                goodFor: 'Highlighting multiple products, clinic packages, offers, or features side-by-side',
                areas: 'Main body + 2 to 10 media cards (image, description, button)',
                sampleBody: 'Swipe through our top solutions for your clinic!',
                sampleButtons: [],
                sampleBanner: ''
            }
        ]
    },
    UTILITY: {
        goodFor: 'Order confirmations, appointment reminders, account updates, payment receipts',
        areas: 'Header, body, footer, button',
        types: [
            {
                id: 'DEFAULT',
                name: 'Default',
                desc: 'Send transactional alerts and important updates to existing customers.',
                goodFor: 'Appointment reminders, confirmations, status updates',
                areas: 'Header, body, footer, buttons',
                sampleBody: 'Hi! This is a quick update confirming your appointment scheduled for tomorrow at 10:30 AM.',
                sampleButtons: [{ icon: '↩', text: 'Confirm' }],
                sampleBanner: ''
            },
            {
                id: 'ORDER_DETAILS',
                name: 'Order details',
                desc: 'Send payment summary and invoice messages for completed orders.',
                goodFor: 'Order receipts, invoice payment requests',
                areas: 'Header, body, footer, Review and pay button',
                sampleBody: 'Your order invoice is ready. Tap below to review the breakdown and complete payment.',
                sampleButtons: [{ icon: '💳', text: 'Review and pay' }],
                sampleBanner: ''
            },
            {
                id: 'FLOWS',
                name: 'Flows',
                desc: 'Send an interactive form to collect booking details or feedback.',
                goodFor: 'Rescheduling appointments, intake forms, service surveys',
                areas: 'Header, body, footer, Flow button',
                sampleBody: 'Please tap below to fill out your quick confirmation form.',
                sampleButtons: [{ icon: '📋', text: 'Open form' }],
                sampleBanner: ''
            },
            {
                id: 'CALL_PERMISSION',
                name: 'Calling permissions request',
                desc: 'Request customer permission to call them regarding their active request.',
                goodFor: 'Support callbacks, delivery coordination',
                areas: 'Body (Meta adds Allow / Decline call controls)',
                sampleBody: 'May our team call you on WhatsApp regarding your active inquiry?',
                sampleButtons: [
                    { icon: '📞', text: 'Allow calls' },
                    { icon: '✕', text: 'Decline' }
                ],
                sampleBanner: ''
            }
        ]
    },
    AUTHENTICATION: {
        goodFor: 'One-time passcodes (OTP), login codes, verification pins',
        areas: 'Meta fixed secure verification body + 10-min expiry + Copy code button',
        types: [
            {
                id: 'OTP',
                name: 'One-time passcode',
                desc: 'Send a secure 6-digit code with a one-tap Copy code button.',
                goodFor: 'Login verification, PIN reset OTPs, account security codes',
                areas: 'Meta fixed verification message + Copy code button',
                sampleBody: '*123456* is your verification code. For your security, do not share this code.',
                sampleButtons: [{ icon: '⧉', text: 'Copy code' }],
                sampleBanner: ''
            }
        ]
    }
};

function getCurrentWaTplSubTypeObj() {
    const info = WA_TPL_CATEGORY_INFO[waTplCategory] || WA_TPL_CATEGORY_INFO.MARKETING;
    return info.types.find(t => t.id === waTplSubType) || info.types[0];
}

function openWaTemplateModal() {
    waTplEditingId = null;
    waTplEditingName = '';
    waTplButtons = [];
    waTplCarouselCards.forEach(c => { if (c.previewUrl) URL.revokeObjectURL(c.previewUrl); });
    waTplCarouselCards = [
        { body: '', buttonText: 'Learn More', buttonUrl: '', file: null, previewUrl: '', error: '' },
        { body: '', buttonText: 'Learn More', buttonUrl: '', file: null, previewUrl: '', error: '' }
    ];
    waTplVarSamples = {};
    waTplMediaError = '';
    clearWaTplPreviewMedia();
    resetWaTplFormFields();
    const flowIdEl = document.getElementById('watpl-flow-id');
    if (flowIdEl) flowIdEl.value = '';
    const flowBtnEl = document.getElementById('watpl-flow-btn-text');
    if (flowBtnEl) flowBtnEl.value = 'Open form';
    const modal = document.getElementById('wa-template-modal');
    if (modal) modal.style.display = 'flex';
    const titleEl = document.getElementById('watpl-modal-title');
    if (titleEl) titleEl.innerText = 'Create Meta WhatsApp Template';
    const editBanner = document.getElementById('watpl-edit-banner');
    if (editBanner) editBanner.style.display = 'none';
    const nameEl = document.getElementById('watpl-name');
    if (nameEl) nameEl.disabled = false;
    const langEl = document.getElementById('watpl-language');
    if (langEl) langEl.disabled = false;
    const statusEl = document.getElementById('watpl-submit-status');
    if (statusEl) statusEl.style.display = 'none';

    selectWaTplCategory('MARKETING');
    goWaTplStep(1);
    renderWaTplButtons();
    renderWaTplCarouselCards();
    renderWaTplVariableSamples();
    updateWaTplCharCounts();
    updateWaTplLivePreview();
    loadBulkTemplates(true);
}

function editMetaTemplate(name) {
    const tpl = waTemplatesCache.find(t => t.name === name);
    if (!tpl) return;
    waTplEditingId = tpl.id || '';
    waTplEditingName = tpl.name || '';
    waTplMediaError = '';
    clearWaTplPreviewMedia();

    const titleEl = document.getElementById('watpl-modal-title');
    if (titleEl) titleEl.innerText = 'Edit Meta WhatsApp Template';
    const editBanner = document.getElementById('watpl-edit-banner');
    const editLabel = document.getElementById('watpl-edit-name-label');
    if (editLabel) editLabel.innerText = tpl.name;
    if (editBanner) editBanner.style.display = 'block';

    selectWaTplCategory(tpl.category || 'MARKETING');

    const nameEl = document.getElementById('watpl-name');
    if (nameEl) { nameEl.value = tpl.name; nameEl.disabled = true; }
    const langEl = document.getElementById('watpl-language');
    if (langEl) { langEl.value = tpl.language || 'en'; langEl.disabled = true; }
    const hTypeEl = document.getElementById('watpl-header-type');
    if (hTypeEl) hTypeEl.value = tpl.headerFormat || 'NONE';
    onWaTplHeaderTypeChange(tpl.headerFormat || 'NONE');
    const hTextEl = document.getElementById('watpl-header-text');
    if (hTextEl) hTextEl.value = tpl.headerText || '';
    const bodyEl = document.getElementById('watpl-body');
    if (bodyEl) bodyEl.value = tpl.bodyText || '';
    const footEl = document.getElementById('watpl-footer');
    if (footEl) footEl.value = tpl.footerText || '';

    waTplVarSamples = {};
    (tpl.bodySamples || []).forEach((s, idx) => { waTplVarSamples[idx + 1] = String(s || ''); });
    waTplButtons = (tpl.buttons || []).map(b => ({
        type: String(b.type || 'QUICK_REPLY').toUpperCase(),
        text: String(b.text || ''),
        url: String(b.url || ''),
        phone_number: String(b.phone_number || ''),
        example: String(b.example || '')
    }));

    const statusEl = document.getElementById('watpl-submit-status');
    if (statusEl) statusEl.style.display = 'none';

    goWaTplStep(2);
    renderWaTplButtons();
    renderWaTplVariableSamples();
    updateWaTplCharCounts();
    validateWaTplAll(false);
    updateWaTplLivePreview();
}

function resetWaTplFormFields() {
    ['watpl-name', 'watpl-header-text', 'watpl-body', 'watpl-footer'].forEach(id => {
        const el = document.getElementById(id);
        if (el) { el.value = ''; el.classList.remove('is-invalid'); }
    });
    const hType = document.getElementById('watpl-header-type');
    if (hType) hType.value = 'NONE';
    const hFile = document.getElementById('watpl-header-image');
    if (hFile) hFile.value = '';
    ['watpl-err-name', 'watpl-err-header', 'watpl-err-media', 'watpl-err-body', 'watpl-err-footer', 'watpl-err-buttons'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    });
    onWaTplHeaderTypeChange('NONE');
}

function clearWaTplPreviewMedia() {
    if (waTplPreviewObjectUrl) {
        URL.revokeObjectURL(waTplPreviewObjectUrl);
        waTplPreviewObjectUrl = null;
    }
    const f = document.getElementById('watpl-header-image');
    if (f) f.value = '';
}

function closeWaTemplateModal() {
    const modal = document.getElementById('wa-template-modal');
    if (modal) modal.style.display = 'none';
    const menu = document.getElementById('watpl-addbtn-menu');
    if (menu) menu.style.display = 'none';
}

function selectWaTplCategory(cat) {
    waTplCategory = ['MARKETING', 'UTILITY', 'AUTHENTICATION'].includes(cat) ? cat : 'MARKETING';
    ['MARKETING', 'UTILITY', 'AUTHENTICATION'].forEach(c => {
        document.getElementById(`watpl-cat-${c}`)?.classList.toggle('active', c === waTplCategory);
    });
    const info = WA_TPL_CATEGORY_INFO[waTplCategory];
    waTplSubType = info.types[0].id;
    const listEl = document.getElementById('watpl-type-list');
    if (listEl) {
        listEl.innerHTML = info.types.map(tp => `
            <button type="button" class="wa-tpl-type-row ${tp.id === waTplSubType ? 'active' : ''}" onclick="selectWaTplSubType('${tp.id}', this)">
                <span class="wa-tpl-type-radio"></span>
                <span><strong>${escapeHtmlSafe(tp.name)}</strong><small>${escapeHtmlSafe(tp.desc)}</small></span>
            </button>
        `).join('');
    }
    syncWaTplSubTypeUI();
}

function selectWaTplSubType(typeId, btnEl) {
    waTplSubType = typeId;
    document.querySelectorAll('.wa-tpl-type-row').forEach(el => el.classList.remove('active'));
    btnEl?.classList.add('active');
    syncWaTplSubTypeUI();
}

function syncWaTplSubTypeUI() {
    const subObj = getCurrentWaTplSubTypeObj();
    const gf = document.getElementById('watpl-good-for');
    const ca = document.getElementById('watpl-custom-areas');
    if (gf) gf.innerText = subObj.goodFor || '';
    if (ca) ca.innerText = subObj.areas || '';

    const isAuth = waTplCategory === 'AUTHENTICATION';
    const isCarousel = !isAuth && waTplSubType === 'CAROUSEL';
    const isFlow = !isAuth && waTplSubType === 'FLOWS';
    const isCatalogue = !isAuth && waTplSubType === 'CATALOGUE';
    const isOrder = !isAuth && waTplSubType === 'ORDER_DETAILS';
    const isCall = !isAuth && waTplSubType === 'CALL_PERMISSION';

    const authCard = document.getElementById('watpl-auth-notice');
    const contentCard = document.getElementById('watpl-content-card');
    const btnCard = document.getElementById('watpl-buttons-card');
    const flowCard = document.getElementById('watpl-flow-card');
    const carouselCard = document.getElementById('watpl-carousel-card');
    const bannerEl = document.getElementById('watpl-subtype-banner');

    if (authCard) authCard.style.display = isAuth ? 'block' : 'none';
    if (contentCard) contentCard.style.display = isAuth ? 'none' : 'block';
    if (btnCard) btnCard.style.display = (!isAuth && waTplSubType === 'DEFAULT') ? 'block' : 'none';
    if (flowCard) flowCard.style.display = isFlow ? 'block' : 'none';
    if (carouselCard) carouselCard.style.display = isCarousel ? 'block' : 'none';

    const headerSel = document.getElementById('watpl-header-type');
    const headerWrap = headerSel?.closest('.bulk-field');
    const footerWrap = document.getElementById('watpl-footer')?.closest('.bulk-field');
    if (headerWrap) headerWrap.style.display = (isCarousel || isCall || isCatalogue) ? 'none' : 'block';
    if (footerWrap) footerWrap.style.display = (isCarousel || isCall) ? 'none' : 'block';

    if (bannerEl) {
        if (isCatalogue) {
            bannerEl.innerText = '🛍 Catalogue template: Automatically attaches Meta’s "View catalog" button linked to your connected WhatsApp product catalogue.';
            bannerEl.style.display = 'block';
        } else if (isOrder) {
            bannerEl.innerText = '💳 Order details template: Automatically attaches Meta’s "Review and pay" button so customers can pay inside WhatsApp.';
            bannerEl.style.display = 'block';
        } else if (isCall) {
            bannerEl.innerText = '📞 Calling permissions request: Meta automatically adds the "Allow calls" / "Decline" permission prompt below your message.';
            bannerEl.style.display = 'block';
        } else if (isFlow) {
            bannerEl.innerText = '📋 Flows template: Connects to your interactive form created in WhatsApp Manager → Flows.';
            bannerEl.style.display = 'block';
        } else if (isCarousel) {
            bannerEl.innerText = '🎠 Carousel template: Add 2 to 10 horizontally scrollable image cards below.';
            bannerEl.style.display = 'block';
        } else {
            bannerEl.style.display = 'none';
        }
    }

    updateWaTplLivePreview();
}

function addWaTplCarouselCard() {
    if (waTplCarouselCards.length >= 10) {
        return setWaTplFieldError('watpl-err-carousel', null, 'Meta allows a maximum of 10 cards in a Carousel template.');
    }
    waTplCarouselCards.push({ body: '', buttonText: 'Learn More', buttonUrl: '', file: null, previewUrl: '', error: '' });
    renderWaTplCarouselCards();
    updateWaTplLivePreview();
}

function removeWaTplCarouselCard(idx) {
    if (waTplCarouselCards.length <= 2) {
        return setWaTplFieldError('watpl-err-carousel', null, 'Carousel templates require at least 2 cards.');
    }
    const removed = waTplCarouselCards.splice(idx, 1)[0];
    if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
    renderWaTplCarouselCards();
    updateWaTplLivePreview();
}

function updateWaTplCarouselField(idx, field, val) {
    if (!waTplCarouselCards[idx]) return;
    waTplCarouselCards[idx][field] = val;
    validateWaTplField('carousel');
    updateWaTplLivePreview();
}

function handleWaTplCarouselImage(idx, event) {
    const file = event?.target?.files?.[0] || null;
    const card = waTplCarouselCards[idx];
    if (!card) return;
    if (card.previewUrl) URL.revokeObjectURL(card.previewUrl);
    card.previewUrl = '';
    card.file = null;
    card.error = '';

    if (file) {
        const mime = String(file.type || '').toLowerCase();
        const nameL = String(file.name || '').toLowerCase();
        if (!/^image\/(jpeg|png)$/.test(mime) && !/\.(jpe?g|png)$/i.test(nameL)) {
            card.error = 'Only JPG or PNG images are allowed.';
        } else if (file.size > 5 * 1024 * 1024) {
            card.error = `Image is ${(file.size / 1024 / 1024).toFixed(1)} MB (max 5 MB).`;
        } else {
            card.file = file;
            card.previewUrl = URL.createObjectURL(file);
        }
    }
    renderWaTplCarouselCards();
    validateWaTplField('carousel');
    updateWaTplLivePreview();
}

function renderWaTplCarouselCards() {
    const listEl = document.getElementById('watpl-carousel-list');
    if (!listEl) return;
    listEl.innerHTML = waTplCarouselCards.map((c, i) => `
        <div class="wa-tpl-btn-row">
            <div class="wa-tpl-btn-row-head">
                <span>Card #${i + 1}</span>
                <button type="button" class="bulk-clear-link" onclick="removeWaTplCarouselCard(${i})">Remove</button>
            </div>
            <div class="wa-tpl-card-img-row">
                ${c.previewUrl ? `<img class="wa-tpl-card-thumb" src="${c.previewUrl}" alt="Card ${i + 1}">` : ''}
                <input type="file" class="bulk-input" style="padding: 6px 8px; font-size: 0.78rem;" accept="image/jpeg,image/png" onchange="handleWaTplCarouselImage(${i}, event)">
            </div>
            ${c.error ? `<div class="wa-tpl-field-err" style="margin-bottom: 6px;">⚠️ ${escapeHtmlSafe(c.error)}</div>` : ''}
            <textarea class="bulk-textarea" rows="2" maxlength="160" style="font-size: 0.82rem; margin-bottom: 6px;" placeholder="Card #${i + 1} description (max 160 chars)" oninput="updateWaTplCarouselField(${i}, 'body', this.value)">${escapeHtmlSafe(c.body)}</textarea>
            <div class="wa-tpl-btn-fields">
                <input type="text" class="bulk-input" maxlength="25" placeholder="Button label (e.g. Learn More)" value="${escapeHtmlSafe(c.buttonText)}" oninput="updateWaTplCarouselField(${i}, 'buttonText', this.value)">
                <input type="url" class="bulk-input" placeholder="Optional URL (https://...)" value="${escapeHtmlSafe(c.buttonUrl)}" oninput="updateWaTplCarouselField(${i}, 'buttonUrl', this.value)">
            </div>
        </div>
    `).join('');
}

function goWaTplStep(step) {
    waTplStep = step === 2 ? 2 : 1;
    const s1 = document.getElementById('watpl-step-1');
    const s2 = document.getElementById('watpl-step-2');
    const i1 = document.getElementById('watpl-step-ind-1');
    const i2 = document.getElementById('watpl-step-ind-2');
    const leftBtn = document.getElementById('watpl-foot-left-btn');
    const nextBtn = document.getElementById('watpl-next-btn');
    const subBtn = document.getElementById('watpl-submit-btn');
    const hints = document.getElementById('watpl-setup-hints');

    if (s1) s1.style.display = waTplStep === 1 ? 'block' : 'none';
    if (s2) s2.style.display = waTplStep === 2 ? 'block' : 'none';
    if (i1) {
        i1.classList.toggle('active', waTplStep === 1);
        i1.classList.toggle('done', waTplStep === 2);
    }
    if (i2) i2.classList.toggle('active', waTplStep === 2);
    if (leftBtn) leftBtn.innerText = waTplStep === 1 ? 'Discard' : '← Previous';
    if (nextBtn) nextBtn.style.display = waTplStep === 1 ? 'inline-block' : 'none';
    if (subBtn) {
        subBtn.style.display = waTplStep === 2 ? 'inline-block' : 'none';
        subBtn.innerText = waTplEditingId ? 'Save Changes to Meta' : 'Submit for Review';
    }
    if (hints) hints.style.display = waTplStep === 1 ? 'block' : 'none';
    updateWaTplLivePreview();
}

function onWaTplFooterLeft() {
    if (waTplStep === 2 && !waTplEditingId) goWaTplStep(1);
    else closeWaTemplateModal();
}

function formatWhatsAppPreviewHtml(text) {
    let html = escapeHtmlSafe(text || '');
    html = html.replace(/\*([^*\n]+)\*/g, '<strong>$1</strong>');
    html = html.replace(/_([^_\n]+)_/g, '<em>$1</em>');
    html = html.replace(/~([^~\n]+)~/g, '<del>$1</del>');
    return html;
}

function setWaTplFieldError(errId, inputEl, msg) {
    const errEl = document.getElementById(errId);
    if (errEl) {
        errEl.innerText = msg ? `⚠️ ${msg}` : '';
        errEl.style.display = msg ? 'block' : 'none';
    }
    if (inputEl) inputEl.classList.toggle('is-invalid', Boolean(msg));
    return !msg;
}

function handleWaTplHeaderImageChange(event) {
    const file = event?.target?.files?.[0] || null;
    const hType = String(document.getElementById('watpl-header-type')?.value || 'NONE').toUpperCase();
    const inputEl = document.getElementById('watpl-header-image');

    if (waTplPreviewObjectUrl) {
        URL.revokeObjectURL(waTplPreviewObjectUrl);
        waTplPreviewObjectUrl = null;
    }
    waTplMediaError = '';

    if (!file) {
        setWaTplFieldError('watpl-err-media', inputEl, '');
        updateWaTplLivePreview();
        return;
    }

    const mime = String(file.type || '').toLowerCase();
    const nameL = String(file.name || '').toLowerCase();
    if (hType === 'IMAGE') {
        if (!/^image\/(jpeg|png)$/.test(mime) && !/\.(jpe?g|png)$/i.test(nameL)) {
            waTplMediaError = 'Only JPG or PNG images are allowed by Meta for WhatsApp template headers.';
        } else if (file.size > 5 * 1024 * 1024) {
            waTplMediaError = `Image is ${(file.size / 1024 / 1024).toFixed(1)} MB. Meta maximum for images is 5 MB.`;
        }
    } else if (hType === 'VIDEO') {
        if (!/^video\/mp4$/.test(mime) && !/\.mp4$/i.test(nameL)) {
            waTplMediaError = 'Only MP4 videos are allowed by Meta for template headers.';
        } else if (file.size > 16 * 1024 * 1024) {
            waTplMediaError = `Video is ${(file.size / 1024 / 1024).toFixed(1)} MB. Meta maximum for videos is 16 MB.`;
        }
    } else if (hType === 'DOCUMENT') {
        if (mime !== 'application/pdf' && !/\.pdf$/i.test(nameL)) {
            waTplMediaError = 'Only PDF documents are allowed by Meta for template headers.';
        } else if (file.size > 100 * 1024 * 1024) {
            waTplMediaError = `PDF is ${(file.size / 1024 / 1024).toFixed(1)} MB. Meta maximum for documents is 100 MB.`;
        }
    }

    setWaTplFieldError('watpl-err-media', inputEl, waTplMediaError);
    if (!waTplMediaError && hType === 'IMAGE') {
        waTplPreviewObjectUrl = URL.createObjectURL(file);
    }
    updateWaTplLivePreview();
}

function validateWaTplField(field) {
    if (waTplCategory === 'AUTHENTICATION' && field !== 'name') return true;

    if (field === 'name') {
        const el = document.getElementById('watpl-name');
        const val = String(el?.value || '').trim();
        const cnt = document.getElementById('watpl-name-count');
        if (cnt) cnt.innerText = `${val.length} / 512`;
        if (!val) return setWaTplFieldError('watpl-err-name', el, 'Template name is required.');
        if (val.length < 2) return setWaTplFieldError('watpl-err-name', el, 'Template name must be at least 2 characters.');
        if (!/^[a-z0-9_]+$/.test(val)) return setWaTplFieldError('watpl-err-name', el, 'Only lowercase letters, numbers, and underscores (_) are allowed.');
        return setWaTplFieldError('watpl-err-name', el, '');
    }

    if (field === 'headerText') {
        const hType = String(document.getElementById('watpl-header-type')?.value || 'NONE').toUpperCase();
        const el = document.getElementById('watpl-header-text');
        const val = String(el?.value || '');
        const cnt = document.getElementById('watpl-header-count');
        if (cnt) cnt.innerText = `${val.length} / 60`;
        if (hType !== 'TEXT') return setWaTplFieldError('watpl-err-header', el, '');
        if (!val.trim()) return setWaTplFieldError('watpl-err-header', el, 'Header text is required when Header is set to Text.');
        if (val.length > 60) return setWaTplFieldError('watpl-err-header', el, `Header text cannot exceed 60 characters (${val.length}/60).`);
        if (/\{\{\d+\}\}/.test(val)) return setWaTplFieldError('watpl-err-header', el, 'Header variables are not supported here. Keep it plain text.');
        return setWaTplFieldError('watpl-err-header', el, '');
    }

    if (field === 'body') {
        const el = document.getElementById('watpl-body');
        const val = String(el?.value || '');
        const trimmed = val.trim();
        if (!trimmed) return setWaTplFieldError('watpl-err-body', el, 'Message body cannot be empty.');
        if (val.length > 1024) return setWaTplFieldError('watpl-err-body', el, `Body exceeds Meta limit (${val.length}/1024 characters).`);
        if (/\{\{[^0-9}]*\}\}|\{\{\s*\}\}/.test(val)) return setWaTplFieldError('watpl-err-body', el, 'Invalid variable format. Use {{1}}, {{2}}, etc.');
        const matches = val.match(/\{\{\d+\}\}/g) || [];
        if (matches.length > 0) {
            const nums = [...new Set(matches.map(m => parseInt(m.replace(/\D/g, ''), 10)))].sort((a, b) => a - b);
            if (nums[0] !== 1 || nums.length !== Math.max(...nums)) {
                return setWaTplFieldError('watpl-err-body', el, 'Variables must be in order starting from {{1}} (e.g. {{1}}, {{2}}).');
            }
            if (/^\{\{\d+\}\}/.test(trimmed) || /\{\{\d+\}\}$/.test(trimmed)) {
                return setWaTplFieldError('watpl-err-body', el, 'Meta rejects variables at the very start or end of the body — add text before and after.');
            }
        }
        return setWaTplFieldError('watpl-err-body', el, '');
    }

    if (field === 'footer') {
        const el = document.getElementById('watpl-footer');
        const val = String(el?.value || '');
        const cnt = document.getElementById('watpl-footer-count');
        if (cnt) cnt.innerText = `${val.length} / 60`;
        if (val.length > 60) return setWaTplFieldError('watpl-err-footer', el, `Footer cannot exceed 60 characters (${val.length}/60).`);
        if (/\{\{\d+\}\}/.test(val)) return setWaTplFieldError('watpl-err-footer', el, 'Footer cannot contain variables like {{1}}.');
        return setWaTplFieldError('watpl-err-footer', el, '');
    }

    if (field === 'buttons') {
        let msg = '';
        let urlCount = 0;
        let phoneCount = 0;
        let copyCount = 0;
        for (let i = 0; i < waTplButtons.length; i++) {
            const b = waTplButtons[i];
            if (b.type === 'QUICK_REPLY') {
                if (!b.text.trim()) { msg = `Button #${i + 1}: Quick Reply label is required.`; break; }
                if (b.text.length > 25) { msg = `Button #${i + 1}: Quick Reply label max 25 chars.`; break; }
            } else if (b.type === 'URL') {
                urlCount++;
                if (urlCount > 2) { msg = 'Meta allows maximum 2 Visit Website buttons.'; break; }
                if (!b.text.trim()) { msg = `Button #${i + 1}: Website button text is required.`; break; }
                if (b.text.length > 25) { msg = `Button #${i + 1}: Website button text max 25 chars.`; break; }
                if (!/^https?:\/\/.+\..+/i.test(b.url.trim())) { msg = `Button #${i + 1}: Enter a valid URL starting with https://`; break; }
            } else if (b.type === 'PHONE_NUMBER') {
                phoneCount++;
                if (phoneCount > 1) { msg = 'Meta allows only 1 Call Phone Number button.'; break; }
                if (!b.text.trim()) { msg = `Button #${i + 1}: Call button text is required.`; break; }
                const digits = String(b.phone_number || '').replace(/\D/g, '');
                if (digits.length < 8 || digits.length > 15) { msg = `Button #${i + 1}: Enter valid phone with country code (e.g. +919037910811).`; break; }
            } else if (b.type === 'COPY_CODE') {
                copyCount++;
                if (copyCount > 1) { msg = 'Meta allows only 1 Copy Offer Code button.'; break; }
                if (!b.example.trim()) { msg = `Button #${i + 1}: Sample offer code is required.`; break; }
                if (b.example.length > 20) { msg = `Button #${i + 1}: Offer code max 20 chars.`; break; }
            }
        }
        return setWaTplFieldError('watpl-err-buttons', null, msg);
    }

    if (field === 'flow') {
        const el = document.getElementById('watpl-flow-id');
        const val = String(el?.value || '').trim();
        if (waTplSubType !== 'FLOWS') return setWaTplFieldError('watpl-err-flow', el, '');
        if (!val) return setWaTplFieldError('watpl-err-flow', el, 'Enter your Meta Flow ID (from WhatsApp Manager → Flows).');
        return setWaTplFieldError('watpl-err-flow', el, '');
    }

    if (field === 'carousel') {
        if (waTplSubType !== 'CAROUSEL') return setWaTplFieldError('watpl-err-carousel', null, '');
        if (waTplCarouselCards.length < 2) return setWaTplFieldError('watpl-err-carousel', null, 'Add at least 2 Carousel cards.');
        for (let i = 0; i < waTplCarouselCards.length; i++) {
            const c = waTplCarouselCards[i];
            if (c.error) return setWaTplFieldError('watpl-err-carousel', null, `Card #${i + 1}: ${c.error}`);
            if (!waTplEditingId && !c.file) return setWaTplFieldError('watpl-err-carousel', null, `Card #${i + 1}: Upload a JPG/PNG image.`);
            if (!String(c.body || '').trim()) return setWaTplFieldError('watpl-err-carousel', null, `Card #${i + 1}: Description text is required.`);
            if (String(c.buttonUrl || '').trim() && !/^https?:\/\/.+\..+/i.test(c.buttonUrl.trim())) {
                return setWaTplFieldError('watpl-err-carousel', null, `Card #${i + 1}: Button URL must start with https://`);
            }
        }
        return setWaTplFieldError('watpl-err-carousel', null, '');
    }

    return true;
}

function validateWaTplAll(requireMediaFile = true) {
    let ok = validateWaTplField('name');
    if (waTplCategory === 'AUTHENTICATION') return ok;

    if (waTplSubType === 'CAROUSEL') {
        ok = validateWaTplField('body') && ok;
        ok = validateWaTplField('carousel') && ok;
        return ok;
    }

    if (waTplSubType === 'FLOWS') {
        ok = validateWaTplField('flow') && ok;
    }

    const hType = String(document.getElementById('watpl-header-type')?.value || 'NONE').toUpperCase();
    if (!['CAROUSEL', 'CALL_PERMISSION', 'CATALOGUE'].includes(waTplSubType)) {
        if (hType === 'TEXT') ok = validateWaTplField('headerText') && ok;
        if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(hType)) {
            const f = document.getElementById('watpl-header-image')?.files?.[0] || null;
            if (waTplMediaError) {
                setWaTplFieldError('watpl-err-media', document.getElementById('watpl-header-image'), waTplMediaError);
                ok = false;
            } else if (requireMediaFile && !waTplEditingId && !f) {
                setWaTplFieldError('watpl-err-media', document.getElementById('watpl-header-image'), `Please upload a sample ${hType.toLowerCase()} file required by Meta.`);
                ok = false;
            }
        }
    }
    ok = validateWaTplField('body') && ok;
    if (!['CAROUSEL', 'CALL_PERMISSION'].includes(waTplSubType)) {
        ok = validateWaTplField('footer') && ok;
    }
    if (waTplSubType === 'DEFAULT') {
        ok = validateWaTplField('buttons') && ok;
    }
    return ok;
}

function wrapWaTplBodySelection(openTag, closeTag) {
    const el = document.getElementById('watpl-body');
    if (!el) return;
    const s = el.selectionStart || 0;
    const e = el.selectionEnd || 0;
    const before = el.value.slice(0, s);
    const mid = el.value.slice(s, e) || 'text';
    const after = el.value.slice(e);
    el.value = `${before}${openTag}${mid}${closeTag}${after}`;
    el.focus();
    updateWaTplCharCounts();
    validateWaTplField('body');
    updateWaTplLivePreview();
}

function insertWaTplVariable() {
    const el = document.getElementById('watpl-body');
    if (!el) return;
    const existing = el.value.match(/\{\{\d+\}\}/g) || [];
    const nextNum = existing.length === 0 ? 1 : (Math.max(...existing.map(m => parseInt(m.replace(/\D/g, ''), 10) || 0)) + 1);
    const s = el.selectionStart ?? el.value.length;
    const e = el.selectionEnd ?? el.value.length;
    el.value = `${el.value.slice(0, s)}{{${nextNum}}}${el.value.slice(e)}`;
    el.focus();
    updateWaTplCharCounts();
    renderWaTplVariableSamples();
    validateWaTplField('body');
    updateWaTplLivePreview();
}

function renderWaTplVariableSamples() {
    const wrap = document.getElementById('watpl-vars-wrap');
    const listEl = document.getElementById('watpl-vars-list');
    if (!wrap || !listEl) return;
    const bodyVal = document.getElementById('watpl-body')?.value || '';
    const matches = bodyVal.match(/\{\{\d+\}\}/g) || [];
    const nums = [...new Set(matches.map(m => parseInt(m.replace(/\D/g, ''), 10)))].sort((a, b) => a - b);
    if (nums.length === 0) {
        wrap.style.display = 'none';
        return;
    }
    wrap.style.display = 'block';
    listEl.innerHTML = nums.map(n => `
        <div class="wa-tpl-var-row">
            <span class="wa-tpl-var-badge">{{${n}}}</span>
            <input type="text" class="bulk-input" style="padding: 6px 9px; font-size: 0.82rem;" placeholder="Sample value for {{${n}}}" value="${escapeHtmlSafe(waTplVarSamples[n] || '')}" oninput="waTplVarSamples[${n}] = this.value; updateWaTplLivePreview();">
        </div>
    `).join('');
}

function toggleWaTplAddBtnMenu(ev) {
    if (ev) ev.stopPropagation();
    const menu = document.getElementById('watpl-addbtn-menu');
    if (!menu) return;
    menu.style.display = menu.style.display === 'none' ? 'flex' : 'none';
}

function addWaTplButton(type) {
    const menu = document.getElementById('watpl-addbtn-menu');
    if (menu) menu.style.display = 'none';
    if (waTplButtons.length >= 10) {
        return setWaTplFieldError('watpl-err-buttons', null, 'Meta allows maximum 10 buttons per template.');
    }
    if (type === 'URL' && waTplButtons.filter(b => b.type === 'URL').length >= 2) {
        return setWaTplFieldError('watpl-err-buttons', null, 'Meta allows maximum 2 Visit Website buttons.');
    }
    if (type === 'PHONE_NUMBER' && waTplButtons.some(b => b.type === 'PHONE_NUMBER')) {
        return setWaTplFieldError('watpl-err-buttons', null, 'Meta allows only 1 Call Phone Number button.');
    }
    if (type === 'COPY_CODE' && waTplButtons.some(b => b.type === 'COPY_CODE')) {
        return setWaTplFieldError('watpl-err-buttons', null, 'Meta allows only 1 Copy Offer Code button.');
    }
    const defaults = {
        QUICK_REPLY: { type: 'QUICK_REPLY', text: 'Know More', url: '', phone_number: '', example: '' },
        URL: { type: 'URL', text: 'Visit Website', url: 'https://happymovesrehab.com', phone_number: '', example: '' },
        PHONE_NUMBER: { type: 'PHONE_NUMBER', text: 'Call Us', url: '', phone_number: '+919037910811', example: '' },
        COPY_CODE: { type: 'COPY_CODE', text: 'Copy code', url: '', phone_number: '', example: 'NEWYEAR2027' }
    };
    waTplButtons.push(defaults[type] || defaults.QUICK_REPLY);
    renderWaTplButtons();
    validateWaTplField('buttons');
    updateWaTplLivePreview();
}

function updateWaTplButtonField(idx, field, val) {
    if (!waTplButtons[idx]) return;
    waTplButtons[idx][field] = val;
    validateWaTplField('buttons');
    updateWaTplLivePreview();
}

function removeWaTplButton(idx) {
    waTplButtons.splice(idx, 1);
    renderWaTplButtons();
    validateWaTplField('buttons');
    updateWaTplLivePreview();
}

function renderWaTplButtons() {
    const listEl = document.getElementById('watpl-buttons-list');
    if (!listEl) return;
    if (waTplButtons.length === 0) {
        listEl.innerHTML = '';
        return;
    }
    const labelMap = {
        QUICK_REPLY: 'Quick Reply',
        URL: 'Visit Website',
        PHONE_NUMBER: 'Call Phone Number',
        COPY_CODE: 'Copy Offer Code'
    };
    listEl.innerHTML = waTplButtons.map((b, i) => {
        if (b.type === 'URL') {
            return `
                <div class="wa-tpl-btn-row">
                    <div class="wa-tpl-btn-row-head"><span>↗ ${labelMap[b.type]}</span><button type="button" class="bulk-clear-link" onclick="removeWaTplButton(${i})">Remove</button></div>
                    <div class="wa-tpl-btn-fields">
                        <input type="text" class="bulk-input" maxlength="25" placeholder="Button label (max 25)" value="${escapeHtmlSafe(b.text)}" oninput="updateWaTplButtonField(${i}, 'text', this.value)">
                        <input type="url" class="bulk-input" placeholder="https://example.com" value="${escapeHtmlSafe(b.url)}" oninput="updateWaTplButtonField(${i}, 'url', this.value)">
                    </div>
                </div>`;
        }
        if (b.type === 'PHONE_NUMBER') {
            return `
                <div class="wa-tpl-btn-row">
                    <div class="wa-tpl-btn-row-head"><span>📞 ${labelMap[b.type]}</span><button type="button" class="bulk-clear-link" onclick="removeWaTplButton(${i})">Remove</button></div>
                    <div class="wa-tpl-btn-fields">
                        <input type="text" class="bulk-input" maxlength="25" placeholder="Button label (max 25)" value="${escapeHtmlSafe(b.text)}" oninput="updateWaTplButtonField(${i}, 'text', this.value)">
                        <input type="text" class="bulk-input" placeholder="+919037910811" value="${escapeHtmlSafe(b.phone_number)}" oninput="updateWaTplButtonField(${i}, 'phone_number', this.value)">
                    </div>
                </div>`;
        }
        if (b.type === 'COPY_CODE') {
            return `
                <div class="wa-tpl-btn-row">
                    <div class="wa-tpl-btn-row-head"><span>⧉ ${labelMap[b.type]}</span><button type="button" class="bulk-clear-link" onclick="removeWaTplButton(${i})">Remove</button></div>
                    <div class="wa-tpl-btn-fields is-single">
                        <input type="text" class="bulk-input" maxlength="20" placeholder="Sample code (e.g. NEWYEAR2027)" value="${escapeHtmlSafe(b.example)}" oninput="updateWaTplButtonField(${i}, 'example', this.value)">
                    </div>
                </div>`;
        }
        return `
            <div class="wa-tpl-btn-row">
                <div class="wa-tpl-btn-row-head"><span>↩ ${labelMap[b.type]}</span><button type="button" class="bulk-clear-link" onclick="removeWaTplButton(${i})">Remove</button></div>
                <div class="wa-tpl-btn-fields is-single">
                    <input type="text" class="bulk-input" maxlength="25" placeholder="Quick reply text (max 25)" value="${escapeHtmlSafe(b.text)}" oninput="updateWaTplButtonField(${i}, 'text', this.value)">
                </div>
            </div>`;
    }).join('');
}

function updateWaTplLivePreview() {
    const subObj = getCurrentWaTplSubTypeObj();
    const headerType = String(document.getElementById('watpl-header-type')?.value || 'NONE').toUpperCase();
    const headerText = (document.getElementById('watpl-header-text')?.value || '').trim();
    const rawBody = document.getElementById('watpl-body')?.value || '';
    const footerText = (document.getElementById('watpl-footer')?.value || '').trim();
    const headerFile = document.getElementById('watpl-header-image')?.files?.[0] || null;
    const flowBtnText = (document.getElementById('watpl-flow-btn-text')?.value || 'Open form').trim();

    const imgWrap = document.getElementById('watpl-prev-img-wrap');
    const imgEl = document.getElementById('watpl-prev-img');
    const mediaBadge = document.getElementById('watpl-prev-media-badge');
    const hTextEl = document.getElementById('watpl-prev-header-text');
    const bodyEl = document.getElementById('watpl-prev-body');
    const footerEl = document.getElementById('watpl-prev-footer');
    const timeEl = document.getElementById('watpl-prev-time');
    const btnsWrap = document.getElementById('watpl-prev-buttons-wrap');
    const carouselStrip = document.getElementById('watpl-prev-carousel-strip');

    const isStep1Sample = waTplStep === 1 && !rawBody.trim() && !waTplEditingId;

    // Header Image / Video / Document / Sample Banner
    if (imgWrap && imgEl && mediaBadge) {
        if (waTplCategory !== 'AUTHENTICATION' && headerType === 'IMAGE' && waTplPreviewObjectUrl && !isStep1Sample) {
            imgEl.src = waTplPreviewObjectUrl;
            imgEl.style.display = 'block';
            mediaBadge.style.display = 'none';
            imgWrap.style.display = 'block';
        } else if (waTplCategory !== 'AUTHENTICATION' && !isStep1Sample && ['VIDEO', 'DOCUMENT'].includes(headerType)) {
            imgEl.style.display = 'none';
            mediaBadge.innerText = headerType === 'VIDEO'
                ? `🎬 ${headerFile ? headerFile.name : 'Video Header (MP4)'}`
                : `📄 ${headerFile ? headerFile.name : 'Document Header (PDF)'}`;
            mediaBadge.style.display = 'block';
            imgWrap.style.display = 'block';
        } else if (isStep1Sample && subObj.sampleImage) {
            imgEl.src = subObj.sampleImage;
            imgEl.alt = `${subObj.name || 'Template'} sample preview`;
            imgEl.style.display = 'block';
            mediaBadge.style.display = 'none';
            mediaBadge.style.padding = '';
            imgWrap.style.display = 'block';
        } else if (isStep1Sample && subObj.sampleBanner) {
            imgEl.style.display = 'none';
            mediaBadge.innerHTML = `<div class="wa-meta-prev-placeholder"><span>${escapeHtmlSafe(subObj.sampleBanner)}</span></div>`;
            mediaBadge.style.padding = '0';
            mediaBadge.style.display = 'block';
            imgWrap.style.display = 'block';
        } else {
            mediaBadge.style.padding = '';
            imgWrap.style.display = 'none';
        }
    }

    // Header Title Text
    if (hTextEl) {
        if (!isStep1Sample && waTplCategory !== 'AUTHENTICATION' && headerType === 'TEXT' && headerText) {
            hTextEl.innerText = headerText;
            hTextEl.style.display = 'block';
        } else {
            hTextEl.style.display = 'none';
        }
    }

    // Body Text (uses exact Meta sample preview on Step 1!)
    if (bodyEl) {
        if (waTplCategory === 'AUTHENTICATION') {
            bodyEl.innerHTML = formatWhatsAppPreviewHtml('*123456* is your verification code. For your security, do not share this code.');
            bodyEl.style.opacity = '1';
        } else if (rawBody.trim()) {
            const withSamples = rawBody.replace(/\{\{(\d+)\}\}/g, (_, n) => waTplVarSamples[n] || `{{${n}}}`);
            bodyEl.innerHTML = formatWhatsAppPreviewHtml(withSamples);
            bodyEl.style.opacity = '1';
        } else if (isStep1Sample && subObj.sampleBody) {
            bodyEl.innerHTML = formatWhatsAppPreviewHtml(subObj.sampleBody);
            bodyEl.style.opacity = '1';
        } else {
            bodyEl.innerText = 'Hey there! Enter your message text to preview it here.';
            bodyEl.style.opacity = '0.6';
        }
    }

    // Footer + Time
    if (footerEl) {
        if (waTplCategory === 'AUTHENTICATION') {
            footerEl.innerText = 'This code expires in 10 minutes.';
            footerEl.style.display = 'inline';
        } else if (footerText && !isStep1Sample) {
            footerEl.innerText = footerText;
            footerEl.style.display = 'inline';
        } else {
            footerEl.style.display = 'none';
        }
    }
    if (timeEl) {
        timeEl.innerText = isStep1Sample ? '11:59' : formatWhatsAppTime(Date.now());
    }

    // Integrated Meta-Style Action Buttons inside the same white card
    if (btnsWrap) {
        let previewBtns = [];
        if (waTplCategory === 'AUTHENTICATION') {
            previewBtns = [{ icon: '⧉', text: 'Copy code' }];
        } else if (waTplSubType === 'CATALOGUE') {
            previewBtns = [{ icon: '🛍', text: 'View catalog' }];
        } else if (waTplSubType === 'FLOWS') {
            previewBtns = [{ icon: '📋', text: flowBtnText || 'Open form' }];
        } else if (waTplSubType === 'ORDER_DETAILS') {
            previewBtns = [{ icon: '💳', text: 'Review and pay' }];
        } else if (waTplSubType === 'CALL_PERMISSION') {
            previewBtns = [{ icon: '📞', text: 'Allow calls' }, { icon: '✕', text: 'Decline' }];
        } else if (waTplSubType === 'CAROUSEL') {
            previewBtns = [];
        } else if (waTplButtons.length > 0) {
            previewBtns = waTplButtons.map(b => ({
                icon: b.type === 'URL' ? '↗' : (b.type === 'PHONE_NUMBER' ? '📞' : (b.type === 'COPY_CODE' ? '⧉' : '↩')),
                text: b.type === 'COPY_CODE' ? 'Copy code' : (b.text || 'Button')
            }));
        } else if (isStep1Sample && Array.isArray(subObj.sampleButtons)) {
            previewBtns = subObj.sampleButtons;
        }

        if (previewBtns.length > 0) {
            btnsWrap.innerHTML = previewBtns.map(b => `
                <div class="wa-meta-prev-action-btn">
                    <span>${b.icon}</span>
                    <span>${escapeHtmlSafe(b.text)}</span>
                </div>
            `).join('');
            btnsWrap.style.display = 'flex';
        } else {
            btnsWrap.style.display = 'none';
        }
    }

    // Horizontally Scrollable Carousel Strip Preview
    if (carouselStrip) {
        if (waTplCategory !== 'AUTHENTICATION' && waTplSubType === 'CAROUSEL') {
            const cardsToRender = (waTplStep === 2 && waTplCarouselCards.length > 0 && waTplCarouselCards.some(c => c.body || c.previewUrl))
                ? waTplCarouselCards
                : [
                    { body: 'Package 1 · Modern Rehab Clinic Suite', buttonText: 'View Offer', previewUrl: '/images/tpl-preview-carousel-1.jpg' },
                    { body: 'Package 2 · VR Therapy Bundle', buttonText: 'Contact Sales', previewUrl: '/images/tpl-preview-carousel-2.jpg' }
                ];
            carouselStrip.innerHTML = cardsToRender.map((c, idx) => `
                <div class="wa-meta-carousel-item">
                    ${c.previewUrl
                        ? `<img src="${c.previewUrl}" alt="Card ${idx + 1}">`
                        : `<div class="wa-meta-prev-placeholder" style="height:82px;">Card ${idx + 1}</div>`}
                    <div class="wa-meta-carousel-body">${escapeHtmlSafe(c.body || `Card #${idx + 1} description`)}</div>
                    ${c.buttonText ? `<div class="wa-meta-prev-action-btn" style="padding:6px; font-size:0.75rem;">${c.buttonUrl ? '↗' : '↩'} ${escapeHtmlSafe(c.buttonText)}</div>` : ''}
                </div>
            `).join('');
            carouselStrip.style.display = 'flex';
        } else {
            carouselStrip.style.display = 'none';
        }
    }
}

function sanitizeWaTplNameInput(el) {
    if (!el) return;
    el.value = String(el.value || '').toLowerCase().replace(/[^a-z0-9_]+/g, '_');
}

function onWaTplHeaderTypeChange(val) {
    const t = String(val || 'NONE').toUpperCase();
    const textWrap = document.getElementById('watpl-header-text-wrap');
    const imgWrap = document.getElementById('watpl-header-image-wrap');
    const fileEl = document.getElementById('watpl-header-image');
    const hintEl = document.getElementById('watpl-media-hint');
    const lblEl = document.getElementById('watpl-media-label');

    if (textWrap) textWrap.style.display = t === 'TEXT' ? 'block' : 'none';
    if (imgWrap) imgWrap.style.display = ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(t) ? 'block' : 'none';

    waTplMediaError = '';
    setWaTplFieldError('watpl-err-media', fileEl, '');
    if (fileEl) {
        fileEl.value = '';
        fileEl.accept = t === 'VIDEO' ? 'video/mp4' : (t === 'DOCUMENT' ? 'application/pdf' : 'image/jpeg,image/png');
    }
    if (lblEl) {
        lblEl.innerHTML = t === 'VIDEO'
            ? 'Sample Header Video <span class="bulk-opt">(MP4 · max 16 MB)</span>'
            : (t === 'DOCUMENT' ? 'Sample Header Document <span class="bulk-opt">(PDF · max 100 MB)</span>' : 'Sample Header Image <span class="bulk-opt">(JPG/PNG · max 5 MB)</span>');
    }
    if (hintEl) {
        hintEl.innerText = t === 'VIDEO'
            ? 'MP4 video, maximum 16 MB.'
            : (t === 'DOCUMENT' ? 'PDF document, maximum 100 MB.' : 'JPG or PNG image, maximum 5 MB.');
    }
    clearWaTplPreviewMedia();
    updateWaTplLivePreview();
}

function updateWaTplCharCounts() {
    const bodyEl = document.getElementById('watpl-body');
    const countEl = document.getElementById('watpl-body-count');
    if (bodyEl && countEl) {
        const len = (bodyEl.value || '').length;
        countEl.innerText = `${len} / 1024`;
        countEl.style.color = len > 1024 ? '#dc2626' : 'var(--text-secondary)';
    }
}

document.addEventListener('click', (e) => {
    if (!e.target.closest?.('.wa-tpl-addbtn-wrap')) {
        const menu = document.getElementById('watpl-addbtn-menu');
        if (menu) menu.style.display = 'none';
    }
});

async function submitNewMetaTemplate() {
    const statusEl = document.getElementById('watpl-submit-status');
    const btn = document.getElementById('watpl-submit-btn');

    const showStatus = (msg, isErr = false) => {
        if (!statusEl) return;
        statusEl.innerText = msg;
        statusEl.style.display = 'block';
        statusEl.style.background = isErr ? 'rgba(239, 68, 68, 0.12)' : 'rgba(16, 185, 129, 0.12)';
        statusEl.style.color = isErr ? '#dc2626' : '#047857';
        statusEl.style.borderColor = isErr ? 'rgba(239, 68, 68, 0.35)' : 'rgba(16, 185, 129, 0.3)';
    };

    if (!validateWaTplAll(!waTplEditingId)) {
        return showStatus('Please fix the highlighted red error(s) above before submitting to Meta.', true);
    }

    const name = (document.getElementById('watpl-name')?.value || '').trim();
    const language = document.getElementById('watpl-language')?.value || 'en';
    const headerType = document.getElementById('watpl-header-type')?.value || 'NONE';
    const headerText = (document.getElementById('watpl-header-text')?.value || '').trim();
    const headerMediaFile = document.getElementById('watpl-header-image')?.files?.[0] || null;
    const bodyText = (document.getElementById('watpl-body')?.value || '').trim();
    const footerText = (document.getElementById('watpl-footer')?.value || '').trim();

    const varMatches = bodyText.match(/\{\{\d+\}\}/g) || [];
    const maxVar = varMatches.length ? Math.max(...varMatches.map(m => parseInt(m.replace(/\D/g, ''), 10) || 1)) : 0;
    const samplesArr = Array.from({ length: maxVar }, (_, i) => String(waTplVarSamples[i + 1] || `Sample ${i + 1}`).trim());

    if (btn) { btn.disabled = true; btn.innerText = waTplEditingId ? 'Saving to Meta…' : 'Submitting to Meta…'; }
    showStatus(waTplEditingId ? 'Updating template on Meta WhatsApp Manager…' : 'Sending template directly to Meta WhatsApp Manager…');

    try {
        const fd = new FormData();
        fd.append('name', name);
        fd.append('category', waTplCategory);
        fd.append('subType', waTplSubType);
        fd.append('language', language);
        fd.append('headerType', headerType);
        if (headerText) fd.append('headerText', headerText);
        if (headerMediaFile) fd.append('headerMedia', headerMediaFile);
        fd.append('bodyText', bodyText);
        if (samplesArr.length) fd.append('bodySamples', JSON.stringify(samplesArr));
        if (footerText) fd.append('footerText', footerText);
        if (waTplSubType === 'DEFAULT' && waTplButtons.length) {
            fd.append('buttons', JSON.stringify(waTplButtons));
        }
        if (waTplSubType === 'FLOWS') {
            fd.append('flowId', (document.getElementById('watpl-flow-id')?.value || '').trim());
            fd.append('flowButtonText', (document.getElementById('watpl-flow-btn-text')?.value || 'Open form').trim());
        }
        if (waTplSubType === 'CAROUSEL') {
            const cardPayload = waTplCarouselCards.map(c => ({
                body: c.body,
                buttonText: c.buttonText,
                buttonUrl: c.buttonUrl
            }));
            fd.append('carouselCards', JSON.stringify(cardPayload));
            waTplCarouselCards.forEach((c, idx) => {
                if (c.file) fd.append(`carouselCardImage_${idx}`, c.file);
            });
        }

        const endpoint = waTplEditingId
            ? `/api/admin/whatsapp/templates/${encodeURIComponent(waTplEditingId)}`
            : '/api/admin/whatsapp/templates';
        const res = await fetch(endpoint, { method: waTplEditingId ? 'PUT' : 'POST', body: fd });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.error || 'Meta rejected template.');

        showStatus(
            waTplEditingId
                ? `✅ Updated "${waTplEditingName}" on Meta! Status: ${data.template.status}. Meta will re-review your edit (usually 1–10 mins).`
                : `✅ Submitted "${data.template.name}" directly to Meta! Status: ${data.template.status}. Usually approved in 1–10 minutes.`
        );
        await loadBulkTemplates(true);
    } catch (err) {
        showStatus(`❌ ${err.message}`, true);
    } finally {
        if (btn) { btn.disabled = false; btn.innerText = waTplEditingId ? 'Save Changes to Meta' : 'Submit for Review'; }
    }
}

async function deleteMetaTemplate(name) {
    if (!name) return;
    if (!confirm(`Delete template "${name}" from Meta WhatsApp Manager?`)) return;
    try {
        const res = await fetch(`/api/admin/whatsapp/templates/${encodeURIComponent(name)}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.error || 'Delete failed.');
        await loadBulkTemplates(true);
    } catch (err) {
        alert('Could not delete template: ' + err.message);
    }
}

function hideBulkPanel() {
    if (currentLeadId) {
        switchMainPanel('detail');
    } else {
        switchMainPanel('empty');
    }
}

function switchBulkResultTab(tab) {
    activeBulkResultTab = tab === 'failed' ? 'failed' : 'succeeded';
    document.getElementById('bulk-tab-succeeded')?.classList.toggle('active', activeBulkResultTab === 'succeeded');
    document.getElementById('bulk-tab-failed')?.classList.toggle('active', activeBulkResultTab === 'failed');
    renderBulkResultList(lastBulkJobSnapshot);
}

function renderBulkResultList(job) {
    const listEl = document.getElementById('bulk-result-list');
    const retryBtn = document.getElementById('bulk-retry-failed-btn');
    if (!listEl || !job) return;

    const succeeded = Array.isArray(job.succeeded) ? job.succeeded : [];
    const failed = Array.isArray(job.failed) ? job.failed : [];

    if (retryBtn) {
        retryBtn.style.display = (failed.length > 0 && job.status !== 'running') ? 'inline-block' : 'none';
    }

    if (activeBulkResultTab === 'failed') {
        if (failed.length === 0) {
            listEl.innerHTML = `<div style="text-align:center; padding: 14px; font-size: 0.8rem; color: var(--text-secondary);">🎉 No failed numbers!</div>`;
            return;
        }
        listEl.innerHTML = failed.map((item, idx) => `
            <div class="bulk-result-row is-fail">
                <div style="display:flex; justify-content:space-between; width:100%; align-items:center;">
                    <span class="bulk-result-phone">${idx + 1}. +${escapeHtmlSafe(item.phone)}</span>
                    <span style="font-size:0.7rem; color:#dc2626; font-weight:700;">❌ Failed${item.attempts > 1 ? ` (${item.attempts} tries)` : ''}</span>
                </div>
                <div class="bulk-result-err">${escapeHtmlSafe(item.error || 'Unknown Meta error')}</div>
            </div>
        `).join('');
    } else {
        if (succeeded.length === 0) {
            listEl.innerHTML = `<div style="text-align:center; padding: 14px; font-size: 0.8rem; color: var(--text-secondary);">${job.status === 'running' ? 'Sending first batch...' : 'No successful deliveries in this run.'}</div>`;
            return;
        }
        listEl.innerHTML = succeeded.map((item, idx) => {
            const tStr = item.sentAt ? new Date(item.sentAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
            return `
                <div class="bulk-result-row is-ok">
                    <span class="bulk-result-phone">${idx + 1}. +${escapeHtmlSafe(item.phone)}</span>
                    <span style="font-size:0.72rem; color:#059669; font-weight:700;">✅ Sent ${escapeHtmlSafe(tStr)}</span>
                </div>
            `;
        }).join('');
    }
}

function renderBulkJobProgress(job) {
    if (!job) return;
    lastBulkJobSnapshot = job;

    const card = document.getElementById('bulk-progress-card');
    const titleEl = document.getElementById('bulk-progress-title');
    const pctEl = document.getElementById('bulk-progress-pct');
    const barEl = document.getElementById('bulk-progress-bar');
    const metaEl = document.getElementById('bulk-progress-meta');
    const okStat = document.getElementById('bulk-stat-ok');
    const failStat = document.getElementById('bulk-stat-fail');
    const remStat = document.getElementById('bulk-stat-rem');
    const okTabCount = document.getElementById('bulk-tab-ok-count');
    const failTabCount = document.getElementById('bulk-tab-fail-count');
    const sendBtn = document.getElementById('bulk-send-btn');
    const cancelBtn = document.getElementById('bulk-cancel-btn');

    if (card) card.style.display = 'block';
    if (pctEl) pctEl.innerText = `${job.percent || 0}%`;
    if (barEl) barEl.style.width = `${job.percent || 0}%`;
    if (okStat) okStat.innerText = String(job.successCount || 0);
    if (failStat) failStat.innerText = String(job.failCount || 0);
    if (remStat) remStat.innerText = String(job.remaining || 0);
    if (okTabCount) okTabCount.innerText = String(job.successCount || 0);
    if (failTabCount) failTabCount.innerText = String(job.failCount || 0);

    if (titleEl) {
        if (job.status === 'scheduled') {
            const schedStr = job.scheduledAt ? new Date(job.scheduledAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
            titleEl.innerText = `⏰ Scheduled for ${schedStr} (${job.total} numbers)`;
            titleEl.style.color = '#0284c7';
        } else if (job.status === 'running') {
            titleEl.innerText = `🚀 Sending "${job.templateName}" (${job.processed} / ${job.total})...`;
            titleEl.style.color = 'var(--text-primary)';
        } else if (job.status === 'completed') {
            titleEl.innerText = job.failCount === 0
                ? `✅ Broadcast Completed — All ${job.successCount} Sent!`
                : `✅ Broadcast Completed — ${job.successCount} Sent, ${job.failCount} Failed`;
            titleEl.style.color = job.failCount === 0 ? '#059669' : '#d97706';
        } else if (job.status === 'cancelled') {
            titleEl.innerText = `⏹ Broadcast Stopped — ${job.successCount} Sent, ${job.failCount} Failed`;
            titleEl.style.color = '#d97706';
        } else {
            titleEl.innerText = `❌ Broadcast Error: ${job.lastError || 'Server error'}`;
            titleEl.style.color = '#dc2626';
        }
    }

    if (metaEl) {
        const extras = [];
        extras.push(`Processed ${job.processed} of ${job.total}`);
        if (job.duplicatesRemoved > 0) extras.push(`${job.duplicatesRemoved} duplicate(s) skipped`);
        if (job.alertNotified) extras.push('Alert sent to +91 94976 94866');
        metaEl.innerText = extras.join(' • ');
    }

    const isActive = job.status === 'running' || job.status === 'scheduled';
    if (sendBtn) {
        sendBtn.disabled = isActive;
        sendBtn.innerText = job.status === 'scheduled'
            ? `⏰ Scheduled (${job.total} numbers)`
            : (job.status === 'running'
                ? `Sending (${job.processed}/${job.total})...`
                : `🚀 Send Broadcast (${lastBulkParsedStats.valid.length || job.total} numbers)`);
    }
    if (cancelBtn) {
        cancelBtn.style.display = isActive ? 'inline-block' : 'none';
    }

    // Auto-switch to Failed tab if completed with failures and 0 successes so error reason is immediately visible
    if (!isRunning && job.successCount === 0 && job.failCount > 0) {
        activeBulkResultTab = 'failed';
        document.getElementById('bulk-tab-succeeded')?.classList.remove('active');
        document.getElementById('bulk-tab-failed')?.classList.add('active');
    }

    renderBulkResultList(job);
}

async function pollBulkBroadcastJob(jobId) {
    if (!jobId) return;
    if (bulkPollTimer) {
        clearTimeout(bulkPollTimer);
        bulkPollTimer = null;
    }

    try {
        const res = await fetch(`/api/admin/bulk-send/status/${encodeURIComponent(jobId)}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success || !data.job) {
            if (res.status === 404) {
                activeBulkJobId = null;
                try { sessionStorage.removeItem('activeBulkJobId'); } catch (_) {}
                const sendBtn = document.getElementById('bulk-send-btn');
                const cancelBtn = document.getElementById('bulk-cancel-btn');
                if (sendBtn) sendBtn.disabled = false;
                if (cancelBtn) cancelBtn.style.display = 'none';
            }
            return;
        }

        renderBulkJobProgress(data.job);

        if (data.job.status === 'running' || data.job.status === 'scheduled') {
            const pollInterval = data.job.status === 'scheduled' ? 3000 : 1000;
            bulkPollTimer = setTimeout(() => pollBulkBroadcastJob(jobId), pollInterval);
        } else {
            activeBulkJobId = null;
            try { sessionStorage.removeItem('activeBulkJobId'); } catch (_) {}
            refreshBulkNumbersPreview();
            fetchLeads(true);
        }
    } catch (err) {
        // Temporary network hiccup during polling — keep retrying without losing job state
        if (activeBulkJobId === jobId) {
            bulkPollTimer = setTimeout(() => pollBulkBroadcastJob(jobId), 2000);
        }
    }
}

async function restoreActiveBulkJobIfAny() {
    if (activeBulkJobId) return;
    let savedJobId = '';
    try { savedJobId = sessionStorage.getItem('activeBulkJobId') || ''; } catch (_) {}
    if (savedJobId) {
        activeBulkJobId = savedJobId;
        pollBulkBroadcastJob(savedJobId);
    }
}

async function cancelActiveBulkBroadcast() {
    if (!activeBulkJobId) return;
    const cancelBtn = document.getElementById('bulk-cancel-btn');
    if (cancelBtn) { cancelBtn.disabled = true; cancelBtn.innerText = 'Stopping...'; }
    try {
        await fetch(`/api/admin/bulk-send/cancel/${encodeURIComponent(activeBulkJobId)}`, { method: 'POST' });
    } catch (_) {} finally {
        if (cancelBtn) { cancelBtn.disabled = false; cancelBtn.innerText = '⏹ Stop'; }
    }
}

function retryFailedBulkNumbers() {
    if (!lastBulkJobSnapshot || !Array.isArray(lastBulkJobSnapshot.failed) || lastBulkJobSnapshot.failed.length === 0) return;
    const failedPhones = lastBulkJobSnapshot.failed.map(f => f.phone).filter(p => p && p !== 'unknown');
    if (failedPhones.length === 0) return;
    const box = document.getElementById('bulk-numbers');
    if (box) box.value = failedPhones.join('\n');
    refreshBulkNumbersPreview();
    showBulkImportFeedback(`🔁 Loaded ${failedPhones.length} failed number(s) into the box. Click Send Broadcast to retry them.`);
    box?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function copyBulkResultNumbers() {
    if (!lastBulkJobSnapshot) return;
    const arr = activeBulkResultTab === 'failed'
        ? (lastBulkJobSnapshot.failed || []).map(f => `${f.phone}\t${f.error || ''}`)
        : (lastBulkJobSnapshot.succeeded || []).map(s => s.phone);
    if (arr.length === 0) return alert('Nothing to copy in this tab.');
    try {
        await navigator.clipboard.writeText(arr.join('\n'));
        alert(`Copied ${arr.length} ${activeBulkResultTab === 'failed' ? 'failed' : 'successful'} number(s)!`);
    } catch (_) {
        alert('Could not copy to clipboard automatically.');
    }
}

function downloadBulkCsvReport() {
    if (!lastBulkJobSnapshot) return;
    const rows = [['Phone Number', 'Status', 'Details / Error', 'Time']];
    (lastBulkJobSnapshot.succeeded || []).forEach(s => {
        rows.push([`+${s.phone}`, 'SUCCESS', s.wamid || 'Sent', s.sentAt || '']);
    });
    (lastBulkJobSnapshot.failed || []).forEach(f => {
        rows.push([`+${f.phone}`, 'FAILED', f.error || 'Error', f.failedAt || '']);
    });
    const csv = rows.map(r => r.map(v => `"${String(v || '').replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `broadcast-${lastBulkJobSnapshot.templateName || 'report'}-${Date.now()}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function recoverAlreadySentBroadcast() {
    const numbersRaw = (document.getElementById('bulk-numbers')?.value || '').trim();
    const templateName = (document.getElementById('bulk-template')?.value || '').trim() || 'newyear';
    const variables = (document.getElementById('bulk-variables')?.value || '').trim();
    const messageText = (document.getElementById('bulk-message-text')?.value || '').trim();
    const defaultCountryCode = getSelectedBulkCountryCode();

    if (!numbersRaw) {
        return alert('Paste the already-sent phone numbers into the box first.');
    }

    const parsed = extractAndCleanBulkNumbersClient(numbersRaw, defaultCountryCode);
    if (parsed.valid.length === 0) {
        return alert('No valid phone numbers found.');
    }

    if (!confirm(`Log ${parsed.valid.length} number(s) into Broadcasts tab without sending any WhatsApp message?`)) {
        return;
    }

    const btn = document.getElementById('bulk-recover-btn');
    const origText = btn ? btn.innerText : '📥 Log as Sent (No Send)';
    if (btn) { btn.disabled = true; btn.innerText = 'Saving...'; }

    try {
        const res = await fetch('/api/admin/bulk-send/recover', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                numbersRaw: parsed.valid,
                templateName,
                variables,
                messageText,
                defaultCountryCode
            })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
            throw new Error(data.error || 'Failed to log numbers.');
        }
        showBulkImportFeedback(`✅ Logged ${data.loggedCount} number(s) into the Broadcasts tab (no WhatsApp message sent).`);
        fetchLeads(true);
    } catch (err) {
        showBulkImportFeedback(`❌ Recover failed: ${err.message}`, true);
    } finally {
        if (btn) { btn.disabled = false; btn.innerText = origText; }
    }
}

async function sendBulkBroadcast() {
    const templateName = document.getElementById('bulk-template').value.trim();
    const language = document.getElementById('bulk-language').value.trim() || 'en';
    const imageUrl = document.getElementById('bulk-image-url')?.value.trim();
    const imageFile = document.getElementById('bulk-image-file')?.files[0];
    const variables = document.getElementById('bulk-variables')?.value.trim();
    const messageText = document.getElementById('bulk-message-text')?.value.trim();
    const numbersRaw = document.getElementById('bulk-numbers').value;
    const defaultCountryCode = getSelectedBulkCountryCode();
    const scheduleVal = (document.getElementById('bulk-schedule-datetime')?.value || '').trim();

    if (!templateName) return alert('Please enter the template name.');
    if (!numbersRaw.trim()) return alert('Please enter or import at least one phone number.');

    let scheduledAtIso = '';
    if (scheduleVal) {
        const d = new Date(scheduleVal);
        if (isNaN(d.getTime()) || d.getTime() <= Date.now() + 5000) {
            return alert('Please choose a future date & time for scheduling, or clear the schedule field to send immediately.');
        }
        scheduledAtIso = d.toISOString();
    }

    const parsed = extractAndCleanBulkNumbersClient(numbersRaw, defaultCountryCode);
    if (parsed.valid.length === 0) {
        return alert('No valid phone numbers found after cleaning. Check the country code and phone numbers.');
    }

    // Auto-update box with clean formatted numbers so user sees the exact numbers being sent
    document.getElementById('bulk-numbers').value = parsed.valid.join('\n');
    refreshBulkNumbersPreview();

    const btn = document.getElementById('bulk-send-btn');
    const statusDiv = document.getElementById('bulk-status');
    btn.disabled = true;
    btn.innerText = 'Starting background queue...';
    if (statusDiv) statusDiv.style.display = 'none';

    try {
        const formData = new FormData();
        formData.append('templateName', templateName);
        formData.append('language', language);
        formData.append('defaultCountryCode', defaultCountryCode);
        formData.append('numbersRaw', JSON.stringify(parsed.valid));
        if (imageUrl) formData.append('imageUrl', imageUrl);
        if (imageFile) formData.append('imageFile', imageFile);
        if (variables) formData.append('variables', variables);
        if (messageText) formData.append('messageText', messageText);
        if (scheduledAtIso) formData.append('scheduledAt', scheduledAtIso);

        const res = await fetch('/api/admin/bulk-send/start', {
            method: 'POST',
            body: formData
        });
        const data = await res.json().catch(() => ({}));

        if (!res.ok || !data.success || !data.jobId) {
            throw new Error(data.error || 'Failed to start bulk broadcast.');
        }

        activeBulkJobId = data.jobId;
        activeBulkResultTab = 'succeeded';
        document.getElementById('bulk-tab-succeeded')?.classList.add('active');
        document.getElementById('bulk-tab-failed')?.classList.remove('active');
        try { sessionStorage.setItem('activeBulkJobId', data.jobId); } catch (_) {}

        renderBulkJobProgress(data.job);
        pollBulkBroadcastJob(data.jobId);
    } catch (err) {
        btn.disabled = false;
        refreshBulkNumbersPreview();
        if (statusDiv) {
            statusDiv.style.display = 'block';
            statusDiv.innerHTML = `❌ Error: ${escapeHtmlSafe(err.message || 'Could not start broadcast.')}`;
            statusDiv.style.backgroundColor = '#fee2e2';
            statusDiv.style.color = '#991b1b';
        }
    }
}

async function sendAdminReply() {
    if (!currentLeadId) return;
    const input = document.getElementById('admin-reply-input');
    const text = input.value.trim();
    if (!text) return;

    // Optimistic UI Update: Instantly show the message on the screen
    input.value = '';
    
    const chatWindow = document.getElementById('chat-window');
    const bubble = document.createElement('div');
    bubble.className = `bubble admin`;
    
    const timeStr = formatWhatsAppTime(Date.now());
    const tempId = 'tick-' + Date.now();
    const timeHtml = `<div style="font-size: 0.7rem; opacity: 0.6; text-align: right; margin-top: 4px; display: flex; justify-content: flex-end; align-items: center; gap: 4px;">
        <span>${timeStr}</span>
        <span id="${tempId}">🕓</span>
    </div>`;
    const escapedText = text.replace(/</g, "&lt;").replace(/>/g, "&gt;");
    
    bubble.innerHTML = `👨‍💻 Admin: ${escapedText}` + timeHtml;
    const targetGroup = appendTodayDividerIfNeeded(chatWindow);
    targetGroup.appendChild(bubble);
    chatWindow.scrollTop = chatWindow.scrollHeight;
    
    try {
        const response = await fetch(`/api/admin/leads/${currentLeadId}/message`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text })
        });
        
        const tickSpan = document.getElementById(tempId);
        if (response.ok) {
            const data = await response.json();
            const sentOk = data.sentToWhatsApp !== false;
            if (tickSpan) {
                tickSpan.innerText = sentOk ? (data.delivery_status === 'sent' ? '✓' : '✅') : '❌';
            }
            if (!sentOk) {
                const errNotice = document.createElement('div');
                errNotice.className = 'msg-delivery-error';
                errNotice.innerText = `⚠️ ${data.error || 'Message saved in dashboard, but WhatsApp delivery failed.'}`;
                bubble.insertBefore(errNotice, bubble.lastElementChild);
                alert(`WhatsApp delivery failed: ${data.error || 'Unknown error'}`);
            }
            
            // Add delete button dynamically if we got the ID
            if (data.id && tickSpan) {
                const deleteSvg = `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" style="width: 14px; height: 14px; color: #ef4444;"><path stroke-linecap="round" stroke-linejoin="round" d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0" /></svg>`;
                const deleteBtn = document.createElement('button');
                deleteBtn.innerHTML = deleteSvg;
                deleteBtn.title = "Delete message";
                deleteBtn.style = "background:none; border:none; cursor:pointer; padding: 0; opacity: 1; margin-right: 4px; display: flex; align-items: center;";
                deleteBtn.onclick = function() { deleteMessage(data.id, this); };
                tickSpan.parentNode.insertBefore(deleteBtn, tickSpan.previousSibling);
            }
            
            // Automatically pause AI locally since admin sent a message
            if (!isAiPaused) {
                isAiPaused = true;
                updateToggleBtn();
            }
        } else {
            if (tickSpan) tickSpan.innerText = '❌';
            const errData = await response.json().catch(() => ({}));
            alert(errData.error || 'Failed to send message to WhatsApp');
        }
    } catch (err) {
        console.error(err);
        const tickSpan = document.getElementById(tempId);
        if (tickSpan) tickSpan.innerText = '❌';
        alert('Error sending message');
    }
    
    input.focus();
}

let mediaRecorder = null;
let audioChunks = [];
let isRecording = false;
let voiceRecTimerInterval = null;
let voiceRecSeconds = 0;
let pendingVoiceFile = null;
let pendingVoiceUrl = null;
let voiceCancelRequested = false;
let voiceAudioCtx = null;
let voiceSourceNode = null;
let voiceProcessorNode = null;
let voiceZeroGainNode = null;
let voiceStream = null;
let voicePcmChunks = [];
let voiceInputSampleRate = 48000;
let voiceUsePcmCapture = false;
let voiceSendInFlight = false;

function formatRecTime(sec) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
}

function downsampleFloat32Buffer(buffer, inputRate, targetRate = 16000) {
    if (!buffer || buffer.length === 0) return new Float32Array(0);
    if (!inputRate || inputRate <= targetRate) return buffer;
    const ratio = inputRate / targetRate;
    const newLength = Math.max(1, Math.round(buffer.length / ratio));
    const result = new Float32Array(newLength);
    let offsetResult = 0;
    let offsetBuffer = 0;
    while (offsetResult < result.length) {
        const nextOffsetBuffer = Math.min(buffer.length, Math.round((offsetResult + 1) * ratio));
        let accum = 0;
        let count = 0;
        for (let i = offsetBuffer; i < nextOffsetBuffer; i++) {
            accum += buffer[i];
            count++;
        }
        result[offsetResult] = count > 0 ? (accum / count) : 0;
        offsetResult++;
        offsetBuffer = nextOffsetBuffer;
    }
    return result;
}

function encodeWavFromFloat32(samples, sampleRate = 16000) {
    const numSamples = samples.length;
    const buffer = new ArrayBuffer(44 + numSamples * 2);
    const view = new DataView(buffer);
    const writeString = (offset, str) => {
        for (let i = 0; i < str.length; i++) {
            view.setUint8(offset + i, str.charCodeAt(i));
        }
    };

    writeString(0, 'RIFF');
    view.setUint32(4, 36 + numSamples * 2, true);
    writeString(8, 'WAVE');
    writeString(12, 'fmt ');
    view.setUint32(16, 16, true); // PCM chunk size
    view.setUint16(20, 1, true);  // PCM format
    view.setUint16(22, 1, true);  // Mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true); // Byte rate (16-bit mono)
    view.setUint16(32, 2, true);  // Block align
    view.setUint16(34, 16, true); // Bits per sample
    writeString(36, 'data');
    view.setUint32(40, numSamples * 2, true);

    let offset = 44;
    for (let i = 0; i < numSamples; i++) {
        const s = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
        offset += 2;
    }
    return new Blob([view], { type: 'audio/wav' });
}

function cleanupVoiceCaptureNodes() {
    try {
        if (voiceProcessorNode) {
            voiceProcessorNode.onaudioprocess = null;
            voiceProcessorNode.disconnect();
        }
    } catch (_) {}
    try {
        if (voiceZeroGainNode) voiceZeroGainNode.disconnect();
    } catch (_) {}
    try {
        if (voiceSourceNode) voiceSourceNode.disconnect();
    } catch (_) {}
    try {
        if (voiceStream) {
            voiceStream.getTracks().forEach(track => track.stop());
        }
    } catch (_) {}
    try {
        if (voiceAudioCtx && voiceAudioCtx.state !== 'closed') {
            voiceAudioCtx.close().catch(() => {});
        }
    } catch (_) {}
    voiceProcessorNode = null;
    voiceZeroGainNode = null;
    voiceSourceNode = null;
    voiceStream = null;
    voiceAudioCtx = null;
}

function showVoiceNotePreview(audioBlob, fileObj) {
    pendingVoiceFile = fileObj;
    if (pendingVoiceUrl) URL.revokeObjectURL(pendingVoiceUrl);
    pendingVoiceUrl = URL.createObjectURL(audioBlob);

    const player = document.getElementById('voice-preview-player');
    const liveBox = document.getElementById('voice-rec-live');
    const previewBox = document.getElementById('voice-rec-preview');
    const sendBtn = document.getElementById('voice-send-btn');
    if (sendBtn) {
        sendBtn.disabled = false;
        sendBtn.innerText = 'Send ➤';
    }
    if (player) {
        player.src = pendingVoiceUrl;
        try { player.load(); } catch (_) {}
    }
    if (liveBox) liveBox.style.display = 'none';
    if (previewBox) previewBox.style.display = 'flex';
}

async function toggleVoiceRecording() {
    if (isRecording) {
        stopAndPreviewRecording();
    } else {
        await startRecording();
    }
}

async function startRecording() {
    if (!currentLeadId || isRecording) return;

    // Create and resume AudioContext synchronously inside the user tap gesture for iOS Safari
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    let preCtx = null;
    if (AudioCtx) {
        try {
            preCtx = new AudioCtx();
            if (preCtx.state === 'suspended') {
                preCtx.resume().catch(() => {});
            }
        } catch (_) {
            preCtx = null;
        }
    }

    try {
        let stream;
        try {
            stream = await navigator.mediaDevices.getUserMedia({
                audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
            });
        } catch (_) {
            stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        }

        voiceCancelRequested = false;
        pendingVoiceFile = null;
        voicePcmChunks = [];
        audioChunks = [];
        voiceStream = stream;

        if (preCtx && typeof preCtx.createScriptProcessor === 'function') {
            if (preCtx.state === 'suspended') {
                await preCtx.resume().catch(() => {});
            }
            voiceUsePcmCapture = true;
            voiceAudioCtx = preCtx;
            voiceInputSampleRate = preCtx.sampleRate || 48000;
            voiceSourceNode = preCtx.createMediaStreamSource(stream);
            voiceProcessorNode = preCtx.createScriptProcessor(4096, 1, 1);
            voiceZeroGainNode = preCtx.createGain();
            voiceZeroGainNode.gain.value = 0;

            voiceProcessorNode.onaudioprocess = (event) => {
                if (!isRecording || voiceCancelRequested) return;
                const channel = event.inputBuffer.getChannelData(0);
                voicePcmChunks.push(new Float32Array(channel));
            };

            voiceSourceNode.connect(voiceProcessorNode);
            voiceProcessorNode.connect(voiceZeroGainNode);
            voiceZeroGainNode.connect(preCtx.destination);
        } else {
            // Fallback to MediaRecorder if Web Audio ScriptProcessor is unavailable
            if (preCtx && preCtx.state !== 'closed') {
                preCtx.close().catch(() => {});
            }
            voiceUsePcmCapture = false;
            mediaRecorder = new MediaRecorder(stream);

            mediaRecorder.ondataavailable = (event) => {
                if (event.data && event.data.size > 0) audioChunks.push(event.data);
            };

            mediaRecorder.onstop = () => {
                clearInterval(voiceRecTimerInterval);
                cleanupVoiceCaptureNodes();

                if (voiceCancelRequested) {
                    voiceCancelRequested = false;
                    return;
                }

                const detectedMime = mediaRecorder.mimeType || (audioChunks[0] && audioChunks[0].type) || 'audio/webm';
                const ext = detectedMime.includes('mp4') ? 'm4a' : (detectedMime.includes('ogg') ? 'ogg' : 'webm');
                const audioBlob = new Blob(audioChunks, { type: detectedMime });
                const fileObj = new File([audioBlob], `voice-note-${Date.now()}.${ext}`, { type: detectedMime });
                showVoiceNotePreview(audioBlob, fileObj);
            };

            mediaRecorder.start(250);
        }

        isRecording = true;
        voiceRecSeconds = 0;

        const bar = document.getElementById('voice-recorder-bar');
        const liveBox = document.getElementById('voice-rec-live');
        const previewBox = document.getElementById('voice-rec-preview');
        const timerEl = document.getElementById('voice-rec-timer');
        if (timerEl) timerEl.innerText = '0:00';
        if (liveBox) liveBox.style.display = 'flex';
        if (previewBox) previewBox.style.display = 'none';
        if (bar) bar.style.display = 'flex';

        document.getElementById('voice-record-btn')?.classList.add('recording');

        clearInterval(voiceRecTimerInterval);
        voiceRecTimerInterval = setInterval(() => {
            voiceRecSeconds++;
            if (timerEl) timerEl.innerText = formatRecTime(voiceRecSeconds);
        }, 1000);
    } catch (err) {
        if (preCtx && preCtx.state !== 'closed') {
            preCtx.close().catch(() => {});
        }
        cleanupVoiceCaptureNodes();
        console.error('Microphone access denied or error:', err);
        alert('Could not access microphone. Please allow microphone permission and try again.');
    }
}

function stopAndPreviewRecording() {
    if (!isRecording) return;
    isRecording = false;
    clearInterval(voiceRecTimerInterval);
    document.getElementById('voice-record-btn')?.classList.remove('recording');

    if (voiceUsePcmCapture) {
        const chunks = voicePcmChunks;
        const inputRate = voiceInputSampleRate || 48000;
        voicePcmChunks = [];
        voiceUsePcmCapture = false;
        cleanupVoiceCaptureNodes();

        const totalLength = chunks.reduce((sum, arr) => sum + arr.length, 0);
        if (totalLength === 0) {
            cancelVoiceRecording();
            alert('No audio was captured. Please try speaking again.');
            return;
        }
        const merged = new Float32Array(totalLength);
        let offset = 0;
        for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.length;
        }
        const downsampled = downsampleFloat32Buffer(merged, inputRate, 16000);
        const wavBlob = encodeWavFromFloat32(downsampled, 16000);
        const wavFile = new File([wavBlob], `voice-note-${Date.now()}.wav`, { type: 'audio/wav' });
        showVoiceNotePreview(wavBlob, wavFile);
    } else if (mediaRecorder && mediaRecorder.state !== 'inactive') {
        mediaRecorder.stop();
    } else {
        cleanupVoiceCaptureNodes();
    }
}

function cancelVoiceRecording() {
    clearInterval(voiceRecTimerInterval);
    if (isRecording) {
        voiceCancelRequested = true;
        isRecording = false;
        if (voiceUsePcmCapture) {
            voicePcmChunks = [];
            voiceUsePcmCapture = false;
            cleanupVoiceCaptureNodes();
            voiceCancelRequested = false;
        } else if (mediaRecorder && mediaRecorder.state !== 'inactive') {
            mediaRecorder.stop();
        } else {
            cleanupVoiceCaptureNodes();
            voiceCancelRequested = false;
        }
    } else {
        cleanupVoiceCaptureNodes();
    }

    document.getElementById('voice-record-btn')?.classList.remove('recording');
    const bar = document.getElementById('voice-recorder-bar');
    if (bar) bar.style.display = 'none';
    const player = document.getElementById('voice-preview-player');
    if (player) {
        player.pause();
        player.removeAttribute('src');
        try { player.load(); } catch (_) {}
    }
    if (pendingVoiceUrl) {
        URL.revokeObjectURL(pendingVoiceUrl);
        pendingVoiceUrl = null;
    }
    pendingVoiceFile = null;
}

async function confirmSendVoiceRecording() {
    if (!pendingVoiceFile || voiceSendInFlight) return;
    voiceSendInFlight = true;
    const sendBtn = document.getElementById('voice-send-btn');
    if (sendBtn) {
        sendBtn.disabled = true;
        sendBtn.innerText = 'Sending...';
    }
    const fileToSend = pendingVoiceFile;
    pendingVoiceFile = null;
    cancelVoiceRecording();
    try {
        await uploadFileToWhatsApp(fileToSend, 'audio', { isVoiceNote: true });
    } finally {
        voiceSendInFlight = false;
        if (sendBtn) {
            sendBtn.disabled = false;
            sendBtn.innerText = 'Send ➤';
        }
    }
}

async function uploadFileToWhatsApp(file, type, options = {}) {
    if (!currentLeadId || !file) return;

    // Determine type if not provided
    if (!type) {
        type = 'document';
        if (file.type.startsWith('image/')) type = 'image';
        else if (file.type.startsWith('video/')) type = 'video';
        else if (file.type.startsWith('audio/')) type = 'audio';
    }

    const formData = new FormData();
    formData.append('file', file);
    formData.append('type', type);
    if (options && options.isVoiceNote) {
        formData.append('is_voice_note', 'true');
    }

    const chatWindow = document.getElementById('chat-window');
    const bubble = document.createElement('div');
    bubble.className = `bubble admin`;
    
    const timeStr = formatWhatsAppTime(Date.now());
    const tempId = 'tick-' + Date.now();
    const timeHtml = `<div style="font-size: 0.7rem; text-align: right; margin-top: 4px; display: flex; justify-content: flex-end; align-items: center; gap: 4px;">
        <span style="opacity: 0.6;">${timeStr}</span>
        <span id="${tempId}">🕓</span>
    </div>`;
    
    const sendingLabel = options?.isVoiceNote ? '🎤 Voice Note' : `[${type}]`;
    bubble.innerHTML = `👨‍💻 Admin: Sending ${sendingLabel}...` + timeHtml;
    const targetGroup = appendTodayDividerIfNeeded(chatWindow);
    targetGroup.appendChild(bubble);
    chatWindow.scrollTop = chatWindow.scrollHeight;

    try {
        const response = await fetch(`/api/admin/leads/${currentLeadId}/media`, {
            method: 'POST',
            body: formData
        });
        
        if (response.ok) {
            const data = await response.json();
            const sentOk = data.sentToWhatsApp !== false;
            
            // Automatically pause AI locally since admin sent media
            if (!isAiPaused) {
                isAiPaused = true;
                updateToggleBtn();
            }
            
            // Update bubble content first so tick & delete controls persist
            let mediaHtml = `<a href="${data.url}" target="_blank">View File</a>`;
            if (type === 'audio') mediaHtml = `<br><audio controls preload="metadata" src="${data.url}" style="margin-top:5px;"></audio>`;
            else if (type === 'image') mediaHtml = `<br><img src="${data.url}" style="margin-top:5px; max-width: 220px; border-radius: 6px;" />`;
            else if (type === 'video') mediaHtml = `<br><video controls src="${data.url}" style="margin-top:5px; max-width: 220px; border-radius: 6px;"></video>`;

            const deliveryErrHtml = !sentOk
                ? `<div class="msg-delivery-error">⚠️ ${escapeHtmlSafe(data.error || 'Media saved in dashboard, but WhatsApp delivery failed.')}</div>`
                : '';

            const labelHtml = options?.isVoiceNote ? '🎤 Voice Note' : `[${type.toUpperCase()}]`;
            bubble.innerHTML = `👨‍💻 Admin: ${labelHtml} ${mediaHtml}` + deliveryErrHtml + timeHtml;

            const updatedTickSpan = document.getElementById(tempId);
            if (updatedTickSpan) {
                updatedTickSpan.innerText = sentOk ? (data.delivery_status === 'sent' ? '✓' : '✅') : '❌';
                if (data.id) {
                    const deleteSvg = `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" style="width: 14px; height: 14px; color: #ef4444;"><path stroke-linecap="round" stroke-linejoin="round" d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0" /></svg>`;
                    const deleteBtn = document.createElement('button');
                    deleteBtn.innerHTML = deleteSvg;
                    deleteBtn.title = "Delete message";
                    deleteBtn.style = "background:none; border:none; cursor:pointer; padding: 0; opacity: 1; margin-right: 4px; display: flex; align-items: center;";
                    deleteBtn.onclick = function() { deleteMessage(data.id, this); };
                    updatedTickSpan.parentNode.insertBefore(deleteBtn, updatedTickSpan.previousSibling);
                }
            }

            if (!sentOk) {
                alert(`WhatsApp media delivery failed: ${data.error || 'Unknown error'}`);
            }
        } else {
            const tickSpan = document.getElementById(tempId);
            if (tickSpan) tickSpan.innerText = '❌';
            const errData = await response.json().catch(() => ({}));
            alert(errData.error || 'Failed to send media to WhatsApp');
        }
    } catch (err) {
        console.error(err);
        const tickSpan = document.getElementById(tempId);
        if (tickSpan) tickSpan.innerText = '❌';
        alert('Error sending media');
    }
}

let pendingMediaFile = null;

function handleMediaUpload(event) {
    const file = event.target.files[0];
    if (!file) return;
    
    pendingMediaFile = file;
    const container = document.getElementById('media-preview-container');
    container.innerHTML = ''; // clear old

    const objectUrl = URL.createObjectURL(file);
    
    if (file.type.startsWith('image/')) {
        container.innerHTML = `<img src="${objectUrl}" style="max-width: 100%; max-height: 300px; border-radius: 4px;" />`;
    } else if (file.type.startsWith('video/')) {
        container.innerHTML = `<video controls src="${objectUrl}" style="max-width: 100%; max-height: 300px; border-radius: 4px;"></video>`;
    } else if (file.type.startsWith('audio/')) {
        container.innerHTML = `<audio controls preload="metadata" src="${objectUrl}" style="max-width: 100%;"></audio>`;
    } else {
        container.innerHTML = `<div style="padding: 40px; font-weight: bold;">📄 Document selected</div>`;
    }

    document.getElementById('media-preview-modal').style.display = 'flex';
    event.target.value = ''; // reset so we can select the same file again if needed
}

function cancelMediaSend() {
    pendingMediaFile = null;
    document.getElementById('media-preview-modal').style.display = 'none';
}

async function confirmMediaSend() {
    if (!pendingMediaFile) return;
    const btn = document.getElementById('confirm-media-btn');
    btn.disabled = true;
    btn.innerText = 'Sending...';

    await uploadFileToWhatsApp(pendingMediaFile);

    btn.disabled = false;
    btn.innerText = 'Send';
    document.getElementById('media-preview-modal').style.display = 'none';
    pendingMediaFile = null;
}

// ============================================
// Meta Ads Manager Frontend Logic
// ============================================

let connectedAdAccounts = [];
let connectedPages = [];
let allCampaignsCache = [];
let uploadedAdImagePublicUrl = '';
let uploadedAdImageHash = '';
let uploadedAdMediaType = 'IMAGE';
let uploadedAdVideoId = '';
let uploadedAdVideoUrl = '';

function isVideoMediaUrl(url) {
    return /\.(mp4|mov|m4v|webm)(?:[?#].*)?$/i.test(String(url || '').trim()) || /^data:video\//i.test(String(url || '').trim());
}

function toggleAdsPanel() {
    const adsPanel = document.getElementById('ads-panel');
    if (!adsPanel) return;
    const isVisible = adsPanel.style.display === 'flex' || 
                      (window.getComputedStyle(adsPanel).display !== 'none' && adsPanel.style.display !== 'none');
    if (isVisible) {
        hideAdsPanel();
    } else {
        showAdsPanel();
    }
}

function showAdsPanel() {
    switchMainPanel('ads');
    fetchConnectedAccounts();
    fetchAdCampaigns();
}

function hideAdsPanel() {
    if (currentLeadId) {
        switchMainPanel('detail');
    } else {
        switchMainPanel('empty');
    }
}

async function fetchConnectedAccounts() {
    const adAccountEl = document.getElementById('connected-ad-account');
    const pageEl = document.getElementById('connected-page');
    const igEl = document.getElementById('connected-instagram');
    const waBadge = document.getElementById('whatsapp-status-badge');
    const topUpBtn = document.getElementById('top-up-billing-btn');
    const balanceEl = document.getElementById('metric-account-balance');
    const spendEl = document.getElementById('metric-total-spend');

    try {
        const res = await fetch('/api/ads/accounts');
        const data = await res.json();
        if (data.success) {
            connectedAdAccounts = data.adAccounts || [];
            connectedPages = data.pages || [];

            // Update UI bar
            if (connectedAdAccounts.length > 0) {
                const acc = connectedAdAccounts[0];
                if (adAccountEl) adAccountEl.innerText = `${acc.name} (${acc.account_id})`;
                if (acc.min_daily_budget) {
                    applyMetaMinBudget(acc.min_daily_budget);
                }

                // Dynamically update Top Up link ONLY from live connected ad account data
                if (topUpBtn && acc.account_id) {
                    const bizParam = acc.business?.id ? `business_id=${encodeURIComponent(acc.business.id)}&` : '';
                    topUpBtn.href = `https://business.facebook.com/latest/billing_hub/accounts?${bizParam}payment_account_id=${encodeURIComponent(acc.account_id)}&asset_id=${encodeURIComponent(acc.account_id)}`;
                    topUpBtn.style.display = 'inline';
                } else if (topUpBtn) {
                    topUpBtn.style.display = 'none';
                }

                // Render Available Balance & Total Spend from Meta Account
                if (balanceEl) {
                    const currency = acc.currency === 'INR' ? '₹' : (acc.currency === 'USD' ? '$' : `${acc.currency} `);
                    
                    // 1. Check funding_source_details.display_string (e.g. "Available balance (₹39.99 INR)")
                    let displayedBalance = null;
                    if (acc.funding_source_details && acc.funding_source_details.display_string) {
                        const match = acc.funding_source_details.display_string.match(/[\d,.]+/);
                        if (match) {
                            displayedBalance = `${currency}${match[0]}`;
                        }
                    }

                    // 2. Fallback to acc.balance if funding_source_details is not present
                    if (!displayedBalance) {
                        if (acc.balance !== undefined && acc.balance !== null && parseFloat(acc.balance) > 0) {
                            const balNum = (parseFloat(acc.balance) / 100).toFixed(2);
                            displayedBalance = `${currency}${balNum}`;
                        } else {
                            displayedBalance = `${currency}0.00`;
                        }
                    }

                    balanceEl.innerText = displayedBalance;

                    if (acc.amount_spent !== undefined && acc.amount_spent !== null) {
                        const spentNum = (parseFloat(acc.amount_spent) / 100).toFixed(2);
                        if (spendEl) spendEl.innerText = `${currency}${spentNum}`;
                    }
                }
            } else {
                if (adAccountEl) {
                    adAccountEl.innerText = data.metaError
                        ? `Meta Error: ${data.metaError}`
                        : 'Not Connected (Set META_ADS_ACCESS_TOKEN in .env)';
                }
                if (topUpBtn) topUpBtn.style.display = 'none';
                if (balanceEl) balanceEl.innerText = '—';
                if (spendEl) spendEl.innerText = '—';
            }

            if (connectedPages.length > 0) {
                const p = connectedPages[0];
                if (pageEl) pageEl.innerText = p.name;
                const previewPageName = document.querySelector('#preview-image-box')?.parentElement?.querySelector('div[style*="font-weight: 600"]');
                if (previewPageName) previewPageName.innerText = p.name;

                if (p.instagram_business_account) {
                    if (igEl) igEl.innerText = `@${p.instagram_business_account.username || 'Connected'}`;
                } else if (p.connected_instagram_account) {
                    if (igEl) igEl.innerText = `@${p.connected_instagram_account.username || 'Connected'}`;
                } else if (p.resolved_instagram_actor_id) {
                    if (igEl) igEl.innerText = p.instagram_connection_type === 'page_backed' ? 'Page-Backed IG' : 'Connected via Page';
                } else {
                    if (igEl) igEl.innerText = 'Linked via Page';
                }
            } else {
                if (pageEl) pageEl.innerText = 'Not Connected';
                if (igEl) igEl.innerText = 'Not Connected';
            }

            // WhatsApp status check based on live .env credentials
            if (waBadge) {
                if (data.whatsappConnected) {
                    waBadge.innerText = 'WhatsApp Connected: Active';
                    waBadge.style.background = '#dcfce7';
                    waBadge.style.color = '#15803d';
                    waBadge.style.borderColor = '#86efac';
                } else {
                    waBadge.innerText = 'WhatsApp: Disconnected (.env)';
                    waBadge.style.background = '#fee2e2';
                    waBadge.style.color = '#b91c1c';
                    waBadge.style.borderColor = '#fca5a5';
                }
            }
            populateWhatsAppNumbers();
            if (typeof updatePlacementIgStatus === 'function') updatePlacementIgStatus();
        } else {
            connectedAdAccounts = [];
            connectedPages = [];
            if (adAccountEl) adAccountEl.innerText = 'Not Connected (.env)';
            if (pageEl) pageEl.innerText = 'Not Connected';
            if (igEl) igEl.innerText = 'Not Connected';
            if (topUpBtn) topUpBtn.style.display = 'none';
            if (waBadge) {
                waBadge.innerText = 'WhatsApp: Disconnected (.env)';
                waBadge.style.background = '#fee2e2';
                waBadge.style.color = '#b91c1c';
                waBadge.style.borderColor = '#fca5a5';
            }
        }
    } catch (err) {
        console.warn('Could not fetch accounts:', err);
        connectedAdAccounts = [];
        connectedPages = [];
        if (adAccountEl) adAccountEl.innerText = 'Not Connected (.env)';
        if (pageEl) pageEl.innerText = 'Not Connected';
        if (igEl) igEl.innerText = 'Not Connected';
        if (topUpBtn) topUpBtn.style.display = 'none';
        if (waBadge) {
            waBadge.innerText = 'WhatsApp: Unavailable';
            waBadge.style.background = '#fee2e2';
            waBadge.style.color = '#b91c1c';
            waBadge.style.borderColor = '#fca5a5';
        }
    }
}

let currentCampaignTab = 'all';

function switchCampaignTab(tab) {
    currentCampaignTab = tab;
    document.querySelectorAll('.campaigns-tab-btn').forEach(btn => btn.classList.remove('active'));
    const activeBtn = document.getElementById(`tab-camp-${tab}`);
    if (activeBtn) activeBtn.classList.add('active');
    renderCampaignsTable();
}

async function fetchAdCampaigns() {
    const tbody = document.getElementById('campaigns-table-body');
    const badge = document.getElementById('campaigns-count-badge');
    if (badge) badge.innerText = 'Syncing...';
    try {
        const res = await fetch('/api/ads/campaigns');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const campaigns = await res.json();
        allCampaignsCache = Array.isArray(campaigns) ? campaigns : [];
        renderCampaignsTable();
    } catch (err) {
        console.error('Error fetching campaigns:', err);
        allCampaignsCache = [];
        if (badge) {
            badge.innerText = 'Error';
            badge.style.background = '#fee2e2';
            badge.style.color = '#b91c1c';
        }
        if (tbody) {
            tbody.innerHTML = `<tr><td colspan="6" style="padding: 2.5rem; text-align: center; color: #ef4444; font-weight: 500;">Failed to load campaigns: ${err.message}. <button onclick="fetchAdCampaigns()" style="margin-left: 8px; text-decoration: underline; background: none; border: none; color: #3b82f6; cursor: pointer; font-weight: 600;">Click to Retry</button></td></tr>`;
        }
    }
}

function renderCampaignsTable() {
    const tbody = document.getElementById('campaigns-table-body');
    const mobileList = document.getElementById('campaigns-mobile-list');
    const badge = document.getElementById('campaigns-count-badge');
    if (!tbody) return;
    tbody.innerHTML = '';
    if (mobileList) mobileList.innerHTML = '';

    if (!Array.isArray(allCampaignsCache) || allCampaignsCache.length === 0) {
        if (badge) {
            badge.innerText = '0 Campaigns';
            badge.style.background = '#f3f4f6';
            badge.style.color = '#6b7280';
        }
        tbody.innerHTML = `<tr><td colspan="6" style="padding: 2.5rem; text-align: center; color: var(--text-secondary);">No campaigns yet. Click <strong>✨ Create Campaign</strong> to build one with AI!</td></tr>`;
        if (mobileList) {
            mobileList.innerHTML = `<div style="padding: 2rem 1rem; text-align: center; color: var(--text-secondary); font-size: 0.86rem;">No campaigns yet. Click <strong>✨ Create Campaign</strong> to build one with AI!</div>`;
        }
        const activeMetric = document.getElementById('metric-active-campaigns');
        if (activeMetric) activeMetric.innerText = '0';
        return;
    }

    // Sort: Drafts ALWAYS come first (unapproved drafts top priority, then approved drafts, then live campaigns)
    const sortedCampaigns = [...allCampaignsCache].sort((a, b) => {
        const isDraftA = String(a.status || '').toUpperCase() === 'DRAFT' || !a.published || a.source !== 'META_LIVE';
        const isDraftB = String(b.status || '').toUpperCase() === 'DRAFT' || !b.published || b.source !== 'META_LIVE';
        if (isDraftA && !isDraftB) return -1;
        if (!isDraftA && isDraftB) return 1;
        // Among drafts: unapproved first
        if (isDraftA && isDraftB) {
            if (!a.approved && b.approved) return -1;
            if (a.approved && !b.approved) return 1;
        }
        return 0;
    });

    const draftCampaigns = sortedCampaigns.filter(c => String(c.status || '').toUpperCase() === 'DRAFT' || !c.published || c.source !== 'META_LIVE');
    const liveCampaigns = sortedCampaigns.filter(c => c.source === 'META_LIVE' || (c.published && String(c.status || '').toUpperCase() !== 'DRAFT'));

    // Update tab badges
    const badgeTabAll = document.getElementById('badge-tab-all');
    if (badgeTabAll) badgeTabAll.innerText = sortedCampaigns.length;
    const badgeTabDrafts = document.getElementById('badge-tab-drafts');
    if (badgeTabDrafts) badgeTabDrafts.innerText = draftCampaigns.length;
    const badgeTabLive = document.getElementById('badge-tab-live');
    if (badgeTabLive) badgeTabLive.innerText = liveCampaigns.length;

    if (badge) {
        badge.innerText = `${sortedCampaigns.length} Campaign${sortedCampaigns.length === 1 ? '' : 's'}`;
        badge.style.background = '#dbeafe';
        badge.style.color = '#1e40af';
    }

    let campaignsToRender = sortedCampaigns;
    if (currentCampaignTab === 'drafts') {
        campaignsToRender = draftCampaigns;
    } else if (currentCampaignTab === 'live') {
        campaignsToRender = liveCampaigns;
    }

    if (campaignsToRender.length === 0) {
        const emptyMsg = currentCampaignTab === 'drafts'
            ? 'No draft campaigns right now. Click <strong>✨ Create Campaign</strong> to create a new draft!'
            : 'No live Meta campaigns found for this account.';
        tbody.innerHTML = `<tr><td colspan="6" style="padding: 2.5rem; text-align: center; color: var(--text-secondary);">${emptyMsg}</td></tr>`;
        if (mobileList) {
            mobileList.innerHTML = `<div style="padding: 2rem 1rem; text-align: center; color: var(--text-secondary); font-size: 0.86rem;">${emptyMsg}</div>`;
        }
        return;
    }

    let activeCount = 0;
    campaignsToRender.forEach((c, idx) => {
        try {
            if (!c) return;
            const statusUpper = String(c.status || 'DRAFT').toUpperCase();
            if (statusUpper === 'ACTIVE') activeCount++;

            const isDraft = statusUpper === 'DRAFT' || (!c.published && !c.meta_campaign_id) || (c.source !== 'META_LIVE' && !c.published && !c.meta_campaign_id);
            const isApproved = !!c.approved;

            const tr = document.createElement('tr');
            tr.style.borderBottom = '1px solid var(--border-color)';
            tr.style.display = 'table-row';
            if (isDraft) {
                tr.className = 'campaign-row-draft';
            }

            const statusColor = statusUpper === 'ACTIVE' ? '#10b981' : (statusUpper === 'PAUSED' ? '#f59e0b' : '#d97706');
            
            let approvedBadge = '';
            if (isDraft) {
                approvedBadge = isApproved
                    ? `<span style="background: #dcfce7; color: #15803d; font-size: 0.72rem; font-weight: 700; padding: 4px 8px; border-radius: 12px; white-space: nowrap; display: inline-flex; align-items: center; gap: 4px;">✅ Approved</span>`
                    : `<span style="background: #fee2e2; color: #b91c1c; font-size: 0.72rem; font-weight: 700; padding: 4px 8px; border-radius: 12px; white-space: nowrap; display: inline-flex; align-items: center; gap: 4px;">⏳ Needs Approval</span>`;
            } else {
                approvedBadge = `<span style="background: #f1f5f9; color: #475569; font-size: 0.72rem; font-weight: 600; padding: 4px 8px; border-radius: 12px; white-space: nowrap;">Live Meta</span>`;
            }

            const campId = String(c.meta_campaign_id || c.id || idx);
            const safeCampId = campId.replace(/'/g, "\\'");
            let actionBtns = `<button type="button" onclick="openAdPreviewModal('${safeCampId}')" style="background: rgba(99,102,241,0.12); color: #4f46e5; border: 1px solid rgba(99,102,241,0.35); padding: 5px 10px; border-radius: 5px; cursor: pointer; font-size: 0.78rem; font-weight: 700; white-space: nowrap;" title="View Ad Poster &amp; Targeting">🖼️ View Ad</button>`;

            if (isDraft) {
                actionBtns += `<button type="button" onclick="editCampaignDraft('${safeCampId}')" style="background: rgba(59,130,246,0.12); color: #2563eb; border: 1px solid rgba(59,130,246,0.35); padding: 5px 10px; border-radius: 5px; cursor: pointer; font-size: 0.78rem; font-weight: 700; white-space: nowrap;" title="Edit this draft">✏️ Edit</button>`;
                if (!isApproved) {
                    actionBtns += `<button onclick="approveCampaign('${safeCampId}', this)" style="background: #10b981; color: white; border: none; padding: 5px 12px; border-radius: 5px; cursor: pointer; font-size: 0.8rem; font-weight: 700; white-space: nowrap; box-shadow: 0 1px 2px rgba(0,0,0,0.1);">✅ Approve</button>`;
                } else if (!c.published && !c.meta_campaign_id) {
                    actionBtns += `<button onclick="publishCampaign('${safeCampId}', this)" style="background: #2563eb; color: white; border: none; padding: 5px 12px; border-radius: 5px; cursor: pointer; font-size: 0.8rem; font-weight: 700; white-space: nowrap; box-shadow: 0 1px 2px rgba(0,0,0,0.1);">🚀 Publish to Meta</button>`;
                }
                actionBtns += `<button onclick="deleteCampaignDraft('${safeCampId}', this)" style="background: transparent; color: #ef4444; border: 1px solid #fca5a5; padding: 5px 10px; border-radius: 5px; cursor: pointer; font-size: 0.78rem; font-weight: 600; white-space: nowrap;" title="Delete this draft">🗑️ Delete</button>`;
            } else {
                actionBtns += `<button type="button" onclick="editLiveCampaign('${safeCampId}')" style="background: rgba(59,130,246,0.12); color: #2563eb; border: 1px solid rgba(59,130,246,0.35); padding: 5px 10px; border-radius: 5px; cursor: pointer; font-size: 0.78rem; font-weight: 700; white-space: nowrap;" title="Edit this live campaign on Meta">✏️ Edit</button>`;
                if (statusUpper === 'ACTIVE') {
                    actionBtns += `<button onclick="toggleCampaignStatus('${safeCampId}', 'PAUSED', this)" style="background: #f59e0b; color: white; border: none; padding: 5px 12px; border-radius: 5px; cursor: pointer; font-size: 0.8rem; font-weight: 600; white-space: nowrap;">Pause</button>`;
                } else {
                    actionBtns += `<button onclick="toggleCampaignStatus('${safeCampId}', 'ACTIVE', this)" style="background: #10b981; color: white; border: none; padding: 5px 12px; border-radius: 5px; cursor: pointer; font-size: 0.8rem; font-weight: 600; white-space: nowrap;">Resume</button>`;
                }
                actionBtns += `<button onclick="viewCampaignInsights('${safeCampId}')" style="background: transparent; color: #3b82f6; border: 1px solid #3b82f6; padding: 5px 10px; border-radius: 5px; cursor: pointer; font-size: 0.78rem; font-weight: 600; white-space: nowrap;">Insights</button>`;
                actionBtns += `<button type="button" onclick="deleteLiveCampaign('${safeCampId}', this)" style="background: transparent; color: #ef4444; border: 1px solid #fca5a5; padding: 5px 10px; border-radius: 5px; cursor: pointer; font-size: 0.78rem; font-weight: 600; white-space: nowrap;" title="Delete this campaign from Meta Ads Manager">🗑️ Delete</button>`;
            }

            const rawBudget = c.dailyBudget !== undefined && c.dailyBudget !== null && c.dailyBudget !== '' ? c.dailyBudget : (c.budget || '500');
            const displayBudget = Number(rawBudget) > 0 ? `₹${rawBudget}/day` : (rawBudget === 0 || rawBudget === '0' ? 'Account Budget' : `₹${rawBudget}/day`);
            const spendNum = Number(c.spend || 0);
            const displaySpend = `₹${spendNum.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
            const spendHtml = !isDraft
                ? `<div style="font-size: 0.72rem; font-weight: 700; margin-top: 2px; color: ${spendNum > 0 ? '#059669' : 'var(--text-secondary)'};">Spent: ${displaySpend}</div>`
                : '';
            const displayName = c.name || 'Untitled Campaign';
            const displayId = c.meta_campaign_id || c.id || 'N/A';
            const displayDest = c.destinationType || c.objective || 'WHATSAPP';
            const destLabelMap = {
                WHATSAPP: 'WhatsApp Direct',
                AWARENESS: 'Awareness',
                OUTCOME_AWARENESS: 'Awareness',
                WEBSITE: 'Traffic',
                OUTCOME_TRAFFIC: 'Traffic',
                ENGAGEMENT: 'Engagement',
                OUTCOME_ENGAGEMENT: 'Meta Engagement',
                LEAD_GENERATION: 'Leads',
                OUTCOME_LEADS: 'Meta Leads',
                APP_PROMOTION: 'App Promotion',
                OUTCOME_APP_PROMOTION: 'App Promotion',
                SALES: 'Sales',
                OUTCOME_SALES: 'Sales'
            };
            const friendlyDest = destLabelMap[displayDest] || displayDest;

            const typeBadge = isDraft
                ? `<span class="campaign-draft-badge">📝 LOCAL DRAFT</span>`
                : (statusUpper === 'ACTIVE'
                    ? `<span class="campaign-live-badge" style="background: #dcfce7; color: #15803d; border-color: #86efac;">🟢 LIVE META</span>`
                    : `<span class="campaign-live-badge" style="background: #f1f5f9; color: #475569; border-color: #cbd5e1;">⏸️ META PAUSED</span>`);

            let creativeSnippet = '';
            if (c.headline || c.primaryText) {
                const textPreview = (c.headline || c.primaryText || '').slice(0, 50);
                creativeSnippet = `<div style="font-size: 0.74rem; color: var(--text-secondary); margin-top: 2px; font-style: italic; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 280px;">“${textPreview}”</div>`;
            }

            let imageThumb = '';
            const posterSrc = c.imageUrl || c.thumbnailUrl || '';
            if (posterSrc) {
                imageThumb = `<img src="${escapeHtmlSafe(posterSrc)}" alt="Ad Poster" onclick="openAdPreviewModal('${safeCampId}')" title="Click to view full ad poster &amp; details" style="width: 40px; height: 40px; border-radius: 6px; object-fit: cover; border: 1px solid var(--border-color); flex-shrink: 0; cursor: pointer;" onerror="this.style.display='none'">`;
            }

            tr.innerHTML = `
                <td style="padding: 8px 12px; font-weight: 600; border-right: 1px solid var(--border-color); vertical-align: middle;">
                    <div style="display: flex; align-items: center; gap: 8px;">
                        ${imageThumb}
                        <div style="min-width: 0;">
                            <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                                <span onclick="openAdPreviewModal('${safeCampId}')" title="Click to view ad poster &amp; details" style="color: var(--text-primary); font-size: 0.9rem; line-height: 1.25; font-weight: 700; cursor: pointer;">${displayName}</span>
                                ${typeBadge}
                            </div>
                            ${creativeSnippet}
                            <div style="font-size: 0.7rem; color: var(--text-secondary); font-weight: normal; margin-top: 2px;">ID: ${displayId}</div>
                        </div>
                    </div>
                </td>
                <td style="padding: 8px 12px; border-right: 1px solid var(--border-color); vertical-align: middle;">
                    <span style="font-size: 0.75rem; background: var(--table-header-bg); padding: 3px 8px; border-radius: 4px; border: 1px solid var(--border-color); display: inline-block; font-weight: 600;">${friendlyDest}</span>
                </td>
                <td style="padding: 8px 12px; font-weight: 700; border-right: 1px solid var(--border-color); color: var(--text-primary); vertical-align: middle; white-space: nowrap; font-size: 0.85rem;">${displayBudget}${spendHtml}</td>
                <td style="padding: 8px 12px; border-right: 1px solid var(--border-color); vertical-align: middle; text-align: center; white-space: nowrap;">${approvedBadge}</td>
                <td style="padding: 8px 12px; border-right: 1px solid var(--border-color); vertical-align: middle; text-align: center; white-space: nowrap;">
                    <span style="color: ${statusColor}; font-weight: 700; font-size: 0.8rem;">● ${statusUpper}</span>
                </td>
                <td style="padding: 8px 12px; text-align: right; vertical-align: middle; white-space: nowrap;">
                    <div style="display: inline-flex; gap: 6px; align-items: center; justify-content: flex-end;">${actionBtns}</div>
                </td>
            `;
            tbody.appendChild(tr);

            if (mobileList) {
                const statusBg = statusUpper === 'ACTIVE'
                    ? 'rgba(16, 185, 129, 0.14)'
                    : (statusUpper === 'PAUSED' ? 'rgba(245, 158, 11, 0.16)' : 'rgba(99, 102, 241, 0.14)');
                const statusLabel = isDraft
                    ? '📝 Draft'
                    : (statusUpper === 'ACTIVE' ? '● Active' : '⏸ Paused');
                const statusTextColor = isDraft ? '#4f46e5' : statusColor;
                const stageText = isDraft
                    ? (isApproved ? '✅ Ready to Publish' : '⏳ Needs Approval')
                    : '📡 Live on Meta';

                const card = document.createElement('div');
                card.className = 'campaign-mobile-card';
                card.innerHTML = `
                    <div class="campaign-card-top">
                        ${imageThumb}
                        <div style="flex: 1; min-width: 0;">
                            <div class="campaign-card-title" onclick="openAdPreviewModal('${safeCampId}')" style="cursor: pointer;">${displayName}</div>
                            ${creativeSnippet}
                        </div>
                        <span class="campaign-status-pill" style="background: ${statusBg}; color: ${statusTextColor};">${statusLabel}</span>
                    </div>
                    <div class="campaign-info-grid">
                        <div class="campaign-info-cell">
                            <span class="campaign-info-label">Goal</span>
                            <span class="campaign-info-value">${friendlyDest}</span>
                        </div>
                        <div class="campaign-info-cell">
                            <span class="campaign-info-label">Budget &amp; Spent</span>
                            <span class="campaign-info-value">${displayBudget}${!isDraft ? ` · <span style="color:${spendNum > 0 ? '#059669' : 'var(--text-secondary)'};">Spent ${displaySpend}</span>` : ''}</span>
                        </div>
                        <div class="campaign-info-cell">
                            <span class="campaign-info-label">Stage</span>
                            <span class="campaign-info-value">${stageText}</span>
                        </div>
                        <div class="campaign-info-cell">
                            <span class="campaign-info-label">Campaign ID</span>
                            <span class="campaign-info-value campaign-id-val">${displayId}</span>
                        </div>
                    </div>
                    <div class="campaign-card-actions">
                        ${actionBtns}
                    </div>
                `;
                mobileList.appendChild(card);
            }
        } catch (rowErr) {
            console.error('Error rendering row for campaign:', c, rowErr);
        }
    });

    const activeMetric = document.getElementById('metric-active-campaigns');
    if (activeMetric) activeMetric.innerText = activeCount;
}

let audienceMap = null;
let audienceMarker = null;
let audienceCircle = null;
let selectedLocationData = null; // Currently focused location on map
let selectedLocations = []; // Multiple selected locations
let locationSearchTimeout = null;
let userGeoInfo = null; // { country_code, country, region, city, latitude, longitude }
let geoPrioritizeLocal = true;

async function fetchUserGeoLocation() {
    if (userGeoInfo) {
        updateGeoRegionToggleUI();
        return userGeoInfo;
    }
    try {
        const res = await fetch('/api/ads/my-location');
        const data = await res.json();
        if (data && data.success) {
            userGeoInfo = data;
        }
    } catch (err) {
        console.warn('Geo detection skipped:', err.message);
    }
    updateGeoRegionToggleUI();
    return userGeoInfo;
}

function updateGeoRegionToggleUI() {
    const btn = document.getElementById('loc-region-toggle');
    if (!btn) return;
    if (!geoPrioritizeLocal || !userGeoInfo || !userGeoInfo.country_code) {
        btn.classList.add('is-global');
        btn.innerText = '🌐 Worldwide';
    } else {
        btn.classList.remove('is-global');
        const label = userGeoInfo.region
            ? `${userGeoInfo.region}, ${userGeoInfo.country_code}`
            : (userGeoInfo.city ? `${userGeoInfo.city}, ${userGeoInfo.country_code}` : userGeoInfo.country_code);
        btn.innerText = `📍 Priority: ${label}`;
    }
}

function toggleGeoRegionPriority() {
    geoPrioritizeLocal = !geoPrioritizeLocal;
    updateGeoRegionToggleUI();
    const input = document.getElementById('camp-location-search');
    if (input && input.value.trim().length >= 2) {
        handleLocationInput(input.value);
    }
}

async function pinCurrentLocation() {
    const btn = document.getElementById('loc-pin-current-btn');
    if (btn) { btn.disabled = true; btn.innerText = '📍 Locating...'; }
    try {
        const geo = await fetchUserGeoLocation();
        if (!geo || (!geo.city && !geo.region && !geo.country)) {
            alert('Could not detect your current location automatically. Please type your city in the search box.');
            return;
        }
        const parts = [geo.city, geo.region, geo.country].filter(Boolean);
        const fullName = [...new Set(parts)].join(', ');
        await selectLocation(fullName, {
            name: geo.city || geo.region || geo.country,
            region: geo.region || '',
            country_name: geo.country || '',
            country_code: geo.country_code || '',
            latitude: geo.latitude,
            longitude: geo.longitude
        });
    } finally {
        if (btn) { btn.disabled = false; btn.innerText = '🎯 Pin Current Location'; }
    }
}

// View Ad Poster & Campaign Details Modal
async function openAdPreviewModal(campaignId) {
    const modal = document.getElementById('ad-preview-modal');
    const titleEl = document.getElementById('ad-preview-title');
    const subtitleEl = document.getElementById('ad-preview-subtitle');
    const bodyEl = document.getElementById('ad-preview-body');
    if (!modal || !bodyEl) return;

    const cached = (Array.isArray(allCampaignsCache) ? allCampaignsCache : []).find(
        (c) => String(c.meta_campaign_id || c.id) === String(campaignId)
    );
    if (titleEl) titleEl.innerText = cached?.name || 'Ad Poster & Campaign Details';
    if (subtitleEl) subtitleEl.innerText = `ID: ${campaignId}`;
    bodyEl.innerHTML = `<div style="text-align: center; padding: 2rem; color: var(--text-secondary);">Loading ad poster &amp; targeting details...</div>`;
    modal.style.display = 'flex';

    try {
        const res = await fetch(`/api/ads/campaigns/${encodeURIComponent(campaignId)}/details`);
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.error || 'Could not load campaign details');
        const d = data.details || {};

        if (titleEl) titleEl.innerText = d.name || 'Ad Poster & Campaign Details';
        if (subtitleEl) {
            const srcLabel = d.source === 'META_LIVE' ? 'Live Meta' : 'Local Draft';
            subtitleEl.innerText = `${srcLabel} • Status: ${String(d.status || 'PAUSED').toUpperCase()} • ID: ${d.meta_campaign_id || d.id || campaignId}`;
        }

        const videoPlayUrl = d.videoUrl || (d.fallbackAds && d.fallbackAds[0]?.videoUrl) || '';
        const isVideo = Boolean(d.isVideo || (d.fallbackAds && d.fallbackAds[0]?.isVideo) || isVideoMediaUrl(videoPlayUrl));
        const ctaLabel = d.callToActionType ? String(d.callToActionType).replace(/_/g, ' ') : '';
        modalAdPreviewState = {
            brandName: (typeof appBrandName !== 'undefined' && appBrandName) ? appBrandName : 'Your Brand',
            primaryText: d.primaryText || '',
            headline: d.headline || d.name || '',
            description: d.description || '',
            mediaUrl: isVideo && videoPlayUrl ? videoPlayUrl : (d.posterUrl || ''),
            posterUrl: d.posterUrl || '',
            isVideo: isVideo && Boolean(videoPlayUrl),
            ctaLabel: ctaLabel || 'Learn More',
            advantageMusic: Boolean(d.advantageMusic)
        };
        activeModalPlacement = 'fb_feed';

        const modalPlacementBar = `
            <div id="modal-placement-bar" style="display:flex;gap:4px;flex-wrap:wrap;margin-bottom:8px;">
                <button type="button" class="modal-place-pill" data-place="fb_feed" onclick="switchModalAdPlacement('fb_feed')" style="border:1px solid #2563eb;background:#eff6ff;color:#2563eb;font-size:0.72rem;font-weight:700;padding:4px 9px;border-radius:999px;cursor:pointer;">FB Feed</button>
                <button type="button" class="modal-place-pill" data-place="ig_feed" onclick="switchModalAdPlacement('ig_feed')" style="border:1px solid var(--border-color);background:var(--bg-surface);color:var(--text-secondary);font-size:0.72rem;font-weight:700;padding:4px 9px;border-radius:999px;cursor:pointer;">IG Feed</button>
                <button type="button" class="modal-place-pill" data-place="stories" onclick="switchModalAdPlacement('stories')" style="border:1px solid var(--border-color);background:var(--bg-surface);color:var(--text-secondary);font-size:0.72rem;font-weight:700;padding:4px 9px;border-radius:999px;cursor:pointer;">Stories</button>
                <button type="button" class="modal-place-pill" data-place="reels" onclick="switchModalAdPlacement('reels')" style="border:1px solid var(--border-color);background:var(--bg-surface);color:var(--text-secondary);font-size:0.72rem;font-weight:700;padding:4px 9px;border-radius:999px;cursor:pointer;">Reels</button>
            </div>
        `;
        const posterHtml = buildPlacementPreviewCardHtml({ ...modalAdPreviewState, placement: 'fb_feed' });
        const copyBlock = '';

        const objectiveLabel = d.objective ? String(d.objective).replace(/^OUTCOME_/, '').replace(/_/g, ' ') : '—';
        const budgetLabel = Number(d.dailyBudget) > 0 ? `₹${d.dailyBudget}/day` : 'Account / Not Set';
        const locationsLabel = Array.isArray(d.locations) && d.locations.length > 0 ? d.locations.join(', ') : 'All / Not Specified';
        const ageRange = (d.ageMin || d.ageMax) ? `${d.ageMin || 18}–${d.ageMax === 65 ? '65+' : (d.ageMax || '65+')}` : '18–65+';
        const genderLabel = d.gender === 'MEN' ? 'Men' : (d.gender === 'WOMEN' ? 'Women' : 'All');
        const startLabel = d.startTime ? new Date(d.startTime).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
        const interestsLabel = Array.isArray(d.interests) && d.interests.length > 0 ? d.interests.join(', ') : 'Broad / Advantage+';
        const welcomeHtml = (d.welcomeMessage || d.prefilledMessage)
            ? `<div class="ad-detail-cell" style="grid-column: span 2;">
                    <div class="ad-detail-label">WhatsApp Welcome &amp; Pre-filled Message</div>
                    <div class="ad-detail-value" style="font-weight: 500; line-height: 1.4;">
                        ${d.welcomeMessage ? `<div><strong>Welcome:</strong> ${escapeHtmlSafe(d.welcomeMessage)}</div>` : ''}
                        ${d.prefilledMessage ? `<div style="margin-top:3px;"><strong>Pre-filled:</strong> ${escapeHtmlSafe(d.prefilledMessage)}</div>` : ''}
                    </div>
               </div>`
            : '';

        bodyEl.innerHTML = `
            <div class="ad-preview-layout">
                <div>
                    ${modalPlacementBar}
                    <div id="modal-placement-preview-slot">${posterHtml}</div>
                    ${copyBlock}
                </div>
                <div>
                    <div style="font-size: 0.78rem; font-weight: 800; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-secondary); margin-bottom: 8px;">What You Are Running</div>
                    <div class="ad-details-grid">
                        <div class="ad-detail-cell">
                            <div class="ad-detail-label">Objective</div>
                            <div class="ad-detail-value">${escapeHtmlSafe(objectiveLabel)}</div>
                        </div>
                        <div class="ad-detail-cell">
                            <div class="ad-detail-label">Daily Budget</div>
                            <div class="ad-detail-value">${escapeHtmlSafe(budgetLabel)}</div>
                        </div>
                        <div class="ad-detail-cell" style="grid-column: span 2;">
                            <div class="ad-detail-label">Locations</div>
                            <div class="ad-detail-value">${escapeHtmlSafe(locationsLabel)}</div>
                        </div>
                        <div class="ad-detail-cell">
                            <div class="ad-detail-label">Age &amp; Gender</div>
                            <div class="ad-detail-value">${escapeHtmlSafe(`${ageRange} • ${genderLabel}`)}</div>
                        </div>
                        <div class="ad-detail-cell">
                            <div class="ad-detail-label">Start Date</div>
                            <div class="ad-detail-value">${escapeHtmlSafe(startLabel)}</div>
                        </div>
                        <div class="ad-detail-cell" style="grid-column: span 2;">
                            <div class="ad-detail-label">Interests</div>
                            <div class="ad-detail-value">${escapeHtmlSafe(interestsLabel)}</div>
                        </div>
                        ${welcomeHtml}
                    </div>
                </div>
            </div>
        `;
    } catch (err) {
        bodyEl.innerHTML = `<div style="text-align: center; padding: 2rem; color: #ef4444; font-weight: 600;">Could not load ad details: ${escapeHtmlSafe(err.message)}</div>`;
    }
}

function closeAdPreviewModal() {
    const modal = document.getElementById('ad-preview-modal');
    if (modal) modal.style.display = 'none';
}

let editingCampaignDraftId = null;
let editingLiveCampaignId = null;

function validateWelcomeMessage() {
    const welcomeEl = document.getElementById('camp-welcome-message');
    const countEl = document.getElementById('camp-welcome-count');
    const errorEl = document.getElementById('camp-welcome-error');
    let ok = true;
    if (welcomeEl) {
        const len = (welcomeEl.value || '').length;
        const isOver = len > 300;
        if (countEl) {
            countEl.innerText = `${len} / 300`;
            countEl.style.color = isOver ? '#dc2626' : 'var(--text-secondary)';
        }
        welcomeEl.style.borderColor = isOver ? '#dc2626' : 'var(--border-color)';
        if (errorEl) errorEl.style.display = isOver ? 'block' : 'none';
        if (isOver) ok = false;
    }

    const prefillEl = document.getElementById('camp-prefilled-message');
    const prefillCountEl = document.getElementById('camp-prefilled-count');
    const prefillErrorEl = document.getElementById('camp-prefilled-error');
    if (prefillEl) {
        const plen = (prefillEl.value || '').length;
        const pOver = plen > 80;
        if (prefillCountEl) {
            prefillCountEl.innerText = `${plen} / 80`;
            prefillCountEl.style.color = pOver ? '#dc2626' : 'var(--text-secondary)';
        }
        prefillEl.style.borderColor = pOver ? '#dc2626' : 'var(--border-color)';
        if (prefillErrorEl) {
            if (pOver) {
                prefillErrorEl.innerText = `⚠️ Pre-filled message cannot exceed 80 characters (Meta limit). Currently ${plen} / 80.`;
                prefillErrorEl.style.display = 'block';
            } else {
                prefillErrorEl.style.display = 'none';
            }
        }
        if (pOver) ok = false;
    }
    return ok;
}

function validateCampaignCreativeFields() {
    let ok = true;
    const primaryEl = document.getElementById('camp-primary-text');
    const primaryCount = document.getElementById('camp-primary-count');
    const primaryErr = document.getElementById('camp-primary-error');
    if (primaryEl) {
        const val = primaryEl.value || '';
        const len = val.length;
        const overMax = len > 2200;
        const hasMarkdownBold = /\*\*[^*]+\*\*/.test(val);
        if (primaryCount) {
            primaryCount.innerText = `${len} / 2200`;
            primaryCount.style.color = overMax ? '#dc2626' : 'var(--text-secondary)';
        }
        primaryEl.style.borderColor = overMax ? '#dc2626' : 'var(--border-color)';
        if (primaryErr) {
            if (overMax) {
                primaryErr.style.color = '#dc2626';
                primaryErr.innerText = '⚠️ Primary text exceeds 2200 characters.';
                primaryErr.style.display = 'block';
                ok = false;
            } else if (hasMarkdownBold) {
                primaryErr.style.color = '#d97706';
                primaryErr.innerText = 'ℹ️ Note: **text** will show with literal ** on Meta Ads (Meta does not bold markdown).';
                primaryErr.style.display = 'block';
            } else {
                primaryErr.style.display = 'none';
            }
        }
    }

    const headEl = document.getElementById('camp-headline');
    const headCount = document.getElementById('camp-headline-count');
    const headErr = document.getElementById('camp-headline-error');
    if (headEl) {
        const len = (headEl.value || '').length;
        const overMax = len > 255;
        const overRec = len > 40;
        if (headCount) {
            headCount.innerText = `${len} / 40`;
            headCount.style.color = overMax ? '#dc2626' : (overRec ? '#d97706' : 'var(--text-secondary)');
        }
        headEl.style.borderColor = overMax ? '#dc2626' : 'var(--border-color)';
        if (headErr) {
            if (overMax) {
                headErr.style.color = '#dc2626';
                headErr.innerText = '⚠️ Headline cannot exceed 255 characters.';
                headErr.style.display = 'block';
                ok = false;
            } else if (overRec) {
                headErr.style.color = '#d97706';
                headErr.innerText = 'ℹ️ Meta recommends keeping headlines within 40 characters so they do not get cut off.';
                headErr.style.display = 'block';
            } else {
                headErr.style.display = 'none';
            }
        }
    }

    const descEl = document.getElementById('camp-description');
    const descCount = document.getElementById('camp-description-count');
    const descErr = document.getElementById('camp-description-error');
    if (descEl) {
        const len = (descEl.value || '').length;
        const overMax = len > 255;
        const overRec = len > 30;
        if (descCount) {
            descCount.innerText = `${len} / 30`;
            descCount.style.color = overMax ? '#dc2626' : (overRec ? '#d97706' : 'var(--text-secondary)');
        }
        descEl.style.borderColor = overMax ? '#dc2626' : 'var(--border-color)';
        if (descErr) {
            if (overMax) {
                descErr.style.color = '#dc2626';
                descErr.innerText = '⚠️ Description cannot exceed 255 characters.';
                descErr.style.display = 'block';
                ok = false;
            } else if (overRec) {
                descErr.style.color = '#d97706';
                descErr.innerText = 'ℹ️ Meta recommends keeping descriptions within 30 characters.';
                descErr.style.display = 'block';
            } else {
                descErr.style.display = 'none';
            }
        }
    }

    const dest = document.getElementById('camp-destination')?.value || 'WHATSAPP';
    const prefillEl = document.getElementById('camp-prefilled-message');
    const prefillCountEl = document.getElementById('camp-prefilled-count');
    const prefillErrorEl = document.getElementById('camp-prefilled-error');
    if (prefillEl) {
        const len = (prefillEl.value || '').length;
        const pOver = len > 80;
        if (prefillCountEl) {
            prefillCountEl.innerText = `${len} / 80`;
            prefillCountEl.style.color = pOver ? '#dc2626' : 'var(--text-secondary)';
        }
        prefillEl.style.borderColor = pOver ? '#dc2626' : 'var(--border-color)';
        if (prefillErrorEl) {
            if (pOver) {
                prefillErrorEl.innerText = `⚠️ Pre-filled message cannot exceed 80 characters (Meta limit). Currently ${len} / 80.`;
                prefillErrorEl.style.display = 'block';
            } else {
                prefillErrorEl.style.display = 'none';
            }
        }
        if (dest === 'WHATSAPP' && pOver) ok = false;
    }

    return ok;
}

function validateAgeRange() {
    const minEl = document.getElementById('camp-age-min');
    const maxEl = document.getElementById('camp-age-max');
    const errEl = document.getElementById('camp-age-error');
    if (!minEl || !maxEl) return true;
    const minVal = parseInt(minEl.value, 10);
    const maxVal = parseInt(maxEl.value, 10);
    let msg = '';
    if (isNaN(minVal) || isNaN(maxVal) || minVal < 18 || maxVal > 65) {
        msg = '⚠️ Age must be between 18 and 65.';
    } else if (minVal > maxVal) {
        msg = '⚠️ Min Age cannot be greater than Max Age.';
    }
    minEl.style.borderColor = msg ? '#dc2626' : 'var(--border-color)';
    maxEl.style.borderColor = msg ? '#dc2626' : 'var(--border-color)';
    if (errEl) {
        errEl.innerText = msg;
        errEl.style.display = msg ? 'block' : 'none';
    }
    return !msg;
}

function validateBudgetField() {
    const budgetEl = document.getElementById('camp-budget');
    const errEl = document.getElementById('camp-budget-error');
    if (!budgetEl) return true;
    const val = Number(budgetEl.value || 0);
    const minReq = Number(metaMinDailyBudget || 94);
    const isLow = val < minReq;
    budgetEl.style.borderColor = isLow ? '#dc2626' : 'var(--border-color)';
    if (errEl) {
        errEl.innerText = isLow ? `⚠️ Daily budget must be at least ₹${minReq} (Meta minimum).` : '';
        errEl.style.display = isLow ? 'block' : 'none';
    }
    return !isLow;
}

function validateLocationConflicts() {
    const errEl = document.getElementById('camp-location-error');
    if (!Array.isArray(selectedLocations) || selectedLocations.length <= 1) {
        if (errEl) errEl.style.display = 'none';
        return true;
    }
    const hasCountry = selectedLocations.some(l => l.type === 'country');
    const hasRegion = selectedLocations.some(l => l.type === 'region');
    const hasPins = selectedLocations.some(l => l.type !== 'country' && l.type !== 'region');

    let msg = '';
    if (hasCountry && (hasRegion || hasPins)) {
        msg = '⚠️ Conflicting locations: Remove the Country or remove the States/City pins inside it (Meta does not allow both together).';
    } else if (hasRegion && hasPins) {
        msg = '⚠️ Conflicting locations: You have an Entire State selected together with City radius pins. Remove the Entire State chip OR remove the city pins.';
    }

    if (errEl) {
        errEl.innerText = msg;
        errEl.style.display = msg ? 'block' : 'none';
    }
    return !msg;
}

function validateCampaignForm() {
    const errors = [];
    const dest = document.getElementById('camp-destination')?.value || 'WHATSAPP';
    if (dest === 'WHATSAPP' && !validateWelcomeMessage()) {
        const prefillLen = (document.getElementById('camp-prefilled-message')?.value || '').length;
        const welcomeLen = (document.getElementById('camp-welcome-message')?.value || '').length;
        if (prefillLen > 80) {
            errors.push(`Pre-filled message cannot exceed 80 characters (Meta limit). Currently ${prefillLen} / 80.`);
        }
        if (welcomeLen > 300) {
            errors.push('Welcome message cannot exceed 300 characters.');
        }
    }
    if (!validateCampaignCreativeFields()) {
        errors.push('Ad copy or pre-filled message exceeds Meta maximum character limits.');
    }
    if (!validateBudgetField()) {
        errors.push(`Daily budget must be at least ₹${metaMinDailyBudget || 94}.`);
    }
    if (!validateAgeRange()) {
        errors.push('Age range must be between 18 and 65 (Min <= Max).');
    }
    if (!validateLocationConflicts()) {
        errors.push('Remove conflicting locations (cannot mix Country/Entire State with City radius pins).');
    }
    const banner = document.getElementById('camp-form-error-banner');
    if (banner) {
        if (errors.length > 0) {
            banner.innerText = '⚠️ Fix before saving: ' + errors[0];
            banner.style.display = 'block';
            banner.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } else {
            banner.style.display = 'none';
        }
    }
    return errors.length === 0;
}

async function populateCampaignAiProfiles(selectedId = '', selectedLeadType = 'AUTO') {
    const profSel = document.getElementById('camp-ai-profile');
    const typeSel = document.getElementById('camp-lead-type');
    if (typeSel) typeSel.value = selectedLeadType || 'AUTO';
    if (!profSel) return;

    if (!Array.isArray(aiProfilesCache) || aiProfilesCache.length === 0) {
        try {
            const res = await fetch('/api/admin/ai-profiles');
            const data = await res.json();
            if (data.success) {
                aiProfilesCache = data.profiles || [];
                currentActiveAiProfileId = data.activeProfileId || null;
            }
        } catch (_) {}
    }

    profSel.innerHTML = '<option value="">🤖 Use Default Active AI Profile</option>';
    (aiProfilesCache || []).forEach(p => {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.innerText = `🧠 ${p.name}${p.id === currentActiveAiProfileId ? ' (Active Default)' : ''}`;
        profSel.appendChild(opt);
    });
    profSel.value = selectedId || '';
}

let currentLivePlacementRestrictionMsg = '';

function updatePlacementIgStatus(liveRestrictedMsg) {
    if (typeof liveRestrictedMsg === 'string') {
        currentLivePlacementRestrictionMsg = liveRestrictedMsg;
    }
    const statusEl = document.getElementById('camp-placement-ig-status');
    if (!statusEl) return;

    const placements = document.getElementById('camp-placements')?.value || 'ADVANTAGE_PLUS';
    const page = Array.isArray(connectedPages) && connectedPages.length > 0 ? connectedPages[0] : null;
    const connType = page?.instagram_connection_type || (page?.instagram_business_account?.id ? 'business' : (page?.connected_instagram_account?.id ? 'connected' : (page?.resolved_instagram_actor_id ? 'page_backed' : 'none')));
    const igUsername = page?.instagram_business_account?.username || page?.connected_instagram_account?.username || '';
    const includesInstagram = placements !== 'FACEBOOK_ONLY';

    const parts = [];
    if (placements === 'ADVANTAGE_PLUS') {
        parts.push('<div style="color:#0284c7; font-weight:600;">⚡ Advantage+ Placements active — Meta auto-optimizes delivery across all eligible Facebook, Instagram, Stories, Reels &amp; Feed surfaces.</div>');
    } else if (placements === 'FACEBOOK_ONLY') {
        parts.push('<div style="color:var(--text-secondary);">📘 Delivering on Facebook placements only.</div>');
    }

    if (includesInstagram) {
        if (connType === 'business' || connType === 'connected' || connType === 'page_instagram') {
            const handle = igUsername ? ` (@${escapeHtmlSafe(igUsername)})` : '';
            parts.push(`<div style="color:#15803d; font-weight:600; margin-top:2px;">✅ Instagram account connected${handle} — ready for Instagram Feed, Stories &amp; Reels.</div>`);
        } else if (connType === 'page_backed') {
            parts.push('<div style="color:#b45309; margin-top:2px;">ℹ️ Using Facebook Page-backed Instagram identity. Link a Professional Instagram account to your Page for full IG profile branding.</div>');
        } else if (page) {
            parts.push('<div style="color:#b45309; margin-top:2px;">⚠️ No linked Instagram account detected on this Page — Meta will deliver using a Page-backed identity or Facebook placements.</div>');
        }
    }

    if (currentLivePlacementRestrictionMsg) {
        parts.push(`<div style="color:#b45309; background:rgba(245,158,11,0.12); border:1px solid rgba(245,158,11,0.35); border-radius:6px; padding:5px 8px; margin-top:5px;">${escapeHtmlSafe(currentLivePlacementRestrictionMsg)}</div>`);
    }

    statusEl.innerHTML = parts.join('');
    statusEl.style.display = parts.length > 0 ? 'block' : 'none';
}

function openNewCampaignModal() {
    editingCampaignDraftId = null;
    editingLiveCampaignId = null;
    currentLivePlacementRestrictionMsg = '';
    const saveBtn = document.getElementById('camp-save-draft-btn');
    if (saveBtn) saveBtn.innerText = '💾 Save Draft';
    const liveBanner = document.getElementById('camp-live-edit-banner');
    if (liveBanner) liveBanner.style.display = 'none';
    const errBanner = document.getElementById('camp-form-error-banner');
    if (errBanner) errBanner.style.display = 'none';
    const destEl = document.getElementById('camp-destination');
    if (destEl) destEl.disabled = false;
    const waSelEl = document.getElementById('camp-whatsapp-select');
    if (waSelEl) waSelEl.disabled = false;
    const waNumEl = document.getElementById('camp-whatsapp-number');
    if (waNumEl) waNumEl.disabled = false;
    const plEl = document.getElementById('camp-placements');
    if (plEl) plEl.value = 'ADVANTAGE_PLUS';
    document.getElementById('campaign-modal').style.display = 'flex';
    uploadedAdImagePublicUrl = '';
    uploadedAdImageHash = '';
    uploadedAdMediaType = 'IMAGE';
    uploadedAdVideoId = '';
    uploadedAdVideoUrl = '';
    const statusEl = document.getElementById('camp-media-upload-status');
    if (statusEl) statusEl.innerText = '';
    const fileInput = document.getElementById('camp-image-file');
    if (fileInput) fileInput.value = '';
    activeAdPlacement = 'fb_feed';
    switchAdPlacementPreview('fb_feed');
    const musicEl = document.getElementById('camp-advantage-music');
    if (musicEl) musicEl.checked = false;
    const welcomeEl = document.getElementById('camp-welcome-message');
    if (welcomeEl) welcomeEl.value = 'Hi! Please let us know how we can help you.';
    const prefillEl = document.getElementById('camp-prefilled-message');
    if (prefillEl) prefillEl.value = 'Hello! Can I get more info on this?';
    validateWelcomeMessage();
    validateCampaignCreativeFields();
    validateBudgetField();
    validateAgeRange();
    validateLocationConflicts();
    updatePlacementIgStatus('');
    populateCampaignAiProfiles('', 'AUTO');
    fetchUserGeoLocation();
    
    // Set default start date and time if empty
    const startDateInput = document.getElementById('camp-start-date');
    const startTimeInput = document.getElementById('camp-start-time');
    if (startDateInput && !startDateInput.value) {
        const now = new Date();
        const year = now.getFullYear();
        const month = String(now.getMonth() + 1).padStart(2, '0');
        const day = String(now.getDate()).padStart(2, '0');
        startDateInput.value = `${year}-${month}-${day}`;
        
        const hours = String(now.getHours()).padStart(2, '0');
        const minutes = String(now.getMinutes()).padStart(2, '0');
        if (startTimeInput) startTimeInput.value = `${hours}:${minutes}`;
    }

    if (selectedLocationData) {
        setTimeout(() => initAudienceMap(), 200);
    }

    // Populate WhatsApp phone numbers from connected page
    populateWhatsAppNumbers();
}

function isWholeAreaLocation(loc) {
    return Boolean(loc && (loc.type === 'region' || loc.type === 'country'));
}

function renderLocationChips() {
    const container = document.getElementById('selected-locations-container');
    if (!container) return;
    container.innerHTML = '';

    selectedLocations.forEach((loc, idx) => {
        const chip = document.createElement('div');
        const isRegion = loc.type === 'region';
        const isCountry = loc.type === 'country';
        const icon = isCountry ? '🌍' : (isRegion ? '🗺️' : '📍');
        const subBadge = isCountry ? 'Entire Country' : (isRegion ? 'Entire State' : `+${loc.radiusKm} km`);
        chip.style.cssText = 'display: inline-flex; align-items: center; gap: 8px; background: #2563eb; color: white; padding: 6px 12px; border-radius: 20px; font-size: 0.85rem; font-weight: 600; cursor: pointer;';
        chip.innerHTML = `
            <span onclick="focusLocationOnMap(${idx})">${icon} ${escapeHtmlSafe(loc.name)}</span>
            <span style="font-size: 0.75rem; background: rgba(255,255,255,0.25); color: white; border-radius: 10px; padding: 2px 8px;">${subBadge}</span>
            <button type="button" onclick="removeLocationChip(${idx})" style="background: none; border: none; color: white; cursor: pointer; font-size: 1rem; line-height: 1; padding: 0 2px;">✖</button>
        `;
        container.appendChild(chip);
    });

    const hiddenLocs = document.getElementById('camp-locations');
    if (hiddenLocs) {
        hiddenLocs.value = selectedLocations.length > 0 ? selectedLocations.map(l => l.name).join(', ') : 'India';
    }
    validateLocationConflicts();
}

function syncLocationMapUI() {
    if (!selectedLocationData) return;
    const isWhole = isWholeAreaLocation(selectedLocationData);
    const radiusBar = document.getElementById('map-radius-bar');
    const wholeBar = document.getElementById('map-whole-region-bar');
    if (radiusBar) radiusBar.style.display = isWhole ? 'none' : 'flex';
    if (wholeBar) {
        wholeBar.style.display = isWhole ? 'block' : 'none';
        wholeBar.innerText = selectedLocationData.type === 'country'
            ? `🌍 Targeting Entire Country (${selectedLocationData.name}) — no radius limit`
            : `🗺️ Targeting Entire State (${selectedLocationData.name}) — no radius limit`;
    }

    const slider = document.getElementById('camp-radius-slider');
    const display = document.getElementById('radius-val-display');
    if (slider) slider.value = selectedLocationData.radiusKm;
    if (display) display.innerText = selectedLocationData.radiusKm;

    const zoom = selectedLocationData.type === 'country' ? 4 : (selectedLocationData.type === 'region' ? 6 : 10);
    const popupSub = selectedLocationData.type === 'country'
        ? 'Targeting: Entire Country'
        : (selectedLocationData.type === 'region' ? 'Targeting: Entire State' : `Target Radius: ${selectedLocationData.radiusKm} km`);

    if (audienceMap) {
        audienceMap.setView([selectedLocationData.lat, selectedLocationData.lon], zoom);
        if (audienceMarker) {
            audienceMarker.setLatLng([selectedLocationData.lat, selectedLocationData.lon]);
            audienceMarker.setPopupContent(`<b>${escapeHtmlSafe(selectedLocationData.name)}</b><br>${popupSub}`).openPopup();
        }
        if (audienceCircle) {
            audienceCircle.setLatLng([selectedLocationData.lat, selectedLocationData.lon]);
            audienceCircle.setRadius(isWhole ? 0 : selectedLocationData.radiusKm * 1000);
        }
    }
}

function focusLocationOnMap(idx) {
    if (!selectedLocations[idx]) return;
    selectedLocationData = selectedLocations[idx];
    syncLocationMapUI();
}

function removeLocationChip(idx) {
    selectedLocations.splice(idx, 1);
    renderLocationChips();
    if (selectedLocations.length === 0) {
        clearSelectedLocation();
    } else {
        focusLocationOnMap(selectedLocations.length - 1);
    }
}

function clearSelectedLocation() {
    selectedLocationData = null;
    selectedLocations = [];
    renderLocationChips();
    document.getElementById('no-location-msg').style.display = 'block';
    document.getElementById('map-wrapper').style.display = 'none';
    document.getElementById('camp-locations').value = 'India';
    document.getElementById('camp-location-search').value = '';
}

function initAudienceMap() {
    const mapContainer = document.getElementById('audience-map');
    if (!mapContainer || !selectedLocationData) return;

    document.getElementById('map-wrapper').style.display = 'block';

    if (!audienceMap) {
        audienceMap = L.map('audience-map').setView([selectedLocationData.lat, selectedLocationData.lon], 9);
        
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '© OpenStreetMap contributors',
            maxZoom: 18
        }).addTo(audienceMap);

        audienceCircle = L.circle([selectedLocationData.lat, selectedLocationData.lon], {
            color: '#2563eb',
            fillColor: '#3b82f6',
            fillOpacity: 0.28,
            weight: 2,
            radius: selectedLocationData.radiusKm * 1000
        }).addTo(audienceMap);

        audienceMarker = L.marker([selectedLocationData.lat, selectedLocationData.lon]).addTo(audienceMap)
            .bindPopup(`<b>${selectedLocationData.name}</b><br>Target Radius: ${selectedLocationData.radiusKm} km`)
            .openPopup();
    } else {
        audienceMap.invalidateSize();
        audienceCircle.setLatLng([selectedLocationData.lat, selectedLocationData.lon]);
        audienceMarker.setLatLng([selectedLocationData.lat, selectedLocationData.lon]);
        centerMapOnSelected();
    }
}

function centerMapOnSelected() {
    if (!audienceMap || !selectedLocationData) return;
    const zoom = selectedLocationData.type === 'country' ? 4 : (selectedLocationData.type === 'region' ? 6 : 10);
    audienceMap.setView([selectedLocationData.lat, selectedLocationData.lon], zoom);
}

function updateAudienceRadius(km) {
    const radiusNum = parseInt(km, 10);
    if (selectedLocationData) {
        selectedLocationData.radiusKm = radiusNum;
        renderLocationChips();
    }
    
    document.getElementById('radius-val-display').innerText = radiusNum;
    const chipRadius = document.getElementById('chip-radius');
    if (chipRadius) chipRadius.innerText = radiusNum;

    if (audienceCircle) {
        audienceCircle.setRadius(radiusNum * 1000);
    }
    if (audienceMarker && selectedLocationData) {
        audienceMarker.setPopupContent(`<b>${selectedLocationData.name}</b><br>Target Radius: ${radiusNum} km`);
    }
}

// Live Autocomplete with crystal-clear high contrast styling
async function handleLocationInput(query) {
    clearTimeout(locationSearchTimeout);
    const dropdown = document.getElementById('location-suggestions-dropdown');
    
    if (!query || query.trim().length < 2) {
        dropdown.style.display = 'none';
        dropdown.innerHTML = '';
        return;
    }

    locationSearchTimeout = setTimeout(async () => {
        try {
            const params = new URLSearchParams({
                type: 'adgeolocation',
                q: query.trim()
            });
            if (geoPrioritizeLocal && userGeoInfo?.country_code) {
                params.set('country_code', userGeoInfo.country_code);
                if (userGeoInfo.region) params.set('region', userGeoInfo.region);
            }
            const res = await fetch(`/api/ads/targeting/search?${params.toString()}`);
            const data = await res.json();
            const suggestions = data.data || [];

            if (suggestions.length === 0) {
                dropdown.innerHTML = `<div style="padding: 12px 16px; font-size: 0.9rem; color: #64748b; background: #ffffff;">No locations found matching "<strong>${escapeHtmlSafe(query)}</strong>"</div>`;
                dropdown.style.display = 'block';
                return;
            }

            dropdown.innerHTML = '';
            suggestions.slice(0, 12).forEach(loc => {
                const item = document.createElement('div');
                item.style.padding = '10px 16px';
                item.style.cursor = 'pointer';
                item.style.borderBottom = '1px solid #f1f5f9';
                item.style.background = '#ffffff';
                item.style.display = 'flex';
                item.style.justifyContent = 'space-between';
                item.style.alignItems = 'center';
                item.style.transition = 'background 0.15s ease';

                item.onmouseenter = () => {
                    item.style.background = '#eff6ff';
                };
                item.onmouseleave = () => {
                    item.style.background = '#ffffff';
                };

                const regionStr = loc.region ? `, ${loc.region}` : '';
                const countryStr = loc.country_name ? `, ${loc.country_name}` : '';
                const fullName = `${loc.name}${regionStr}${countryStr}`;
                const typeLabel = loc.type ? loc.type.toUpperCase() : 'LOCATION';
                const nearBadge = (loc.is_local_region || loc.is_local_country)
                    ? `<span class="loc-near-badge">NEAR YOU</span>`
                    : '';

                item.innerHTML = `
                    <div style="text-align: left;">
                        <div style="font-weight: 700; font-size: 0.92rem; color: #0f172a; display: flex; align-items: center; flex-wrap: wrap;">${escapeHtmlSafe(loc.name)}${nearBadge}</div>
                        <div style="font-size: 0.78rem; color: #475569; margin-top: 2px;">${escapeHtmlSafe(loc.region || '')} ${escapeHtmlSafe(countryStr)}</div>
                    </div>
                    <span style="font-size: 0.7rem; background: #e0e7ff; color: #3730a3; padding: 3px 8px; border-radius: 4px; font-weight: 700; letter-spacing: 0.5px;">${escapeHtmlSafe(typeLabel)}</span>
                `;

                item.onclick = () => selectLocation(fullName, loc);
                dropdown.appendChild(item);
            });

            dropdown.style.display = 'block';
        } catch (err) {
            console.error('Location search error:', err);
        }
    }, 250);
}

// Select location from dropdown & automatically Geocode + render Map
async function selectLocation(fullName, locObj) {
    const dropdown = document.getElementById('location-suggestions-dropdown');
    dropdown.style.display = 'none';
    document.getElementById('camp-location-search').value = '';
    
    const radius = parseInt(document.getElementById('camp-radius-slider')?.value || 40, 10);
    const locType = String(locObj?.type || 'city').toLowerCase();
    const newLoc = {
        name: fullName,
        type: locType,
        key: locObj?.key || '',
        country_code: locObj?.country_code || '',
        lat: Number.isFinite(Number(locObj?.latitude)) ? Number(locObj.latitude) : 10.0,
        lon: Number.isFinite(Number(locObj?.longitude)) ? Number(locObj.longitude) : 76.0,
        radiusKm: radius
    };

    if (!selectedLocations.some(l => (newLoc.key && l.key === newLoc.key) || l.name === fullName)) {
        selectedLocations.push(newLoc);
    }
    selectedLocationData = selectedLocations.find(l => (newLoc.key && l.key === newLoc.key) || l.name === fullName) || newLoc;

    renderLocationChips();
    document.getElementById('no-location-msg').style.display = 'none';

    // Geocode coordinates via OpenStreetMap Nominatim (filtered by countrycodes when local priority is active)
    if (!Number.isFinite(Number(locObj?.latitude)) || !Number.isFinite(Number(locObj?.longitude))) {
        try {
            const cc = (locObj?.country_code || (geoPrioritizeLocal ? userGeoInfo?.country_code : '') || '').toLowerCase();
            const ccParam = cc ? `&countrycodes=${encodeURIComponent(cc)}` : '';
            const geoRes = await fetch(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(fullName)}&format=json&limit=1${ccParam}`);
            const geoData = await geoRes.json();
            if (geoData && geoData.length > 0) {
                selectedLocationData.lat = parseFloat(geoData[0].lat);
                selectedLocationData.lon = parseFloat(geoData[0].lon);
            }
        } catch (e) {
            console.warn('Geocoding notice:', e.message);
        }
    }

    initAudienceMap();
    syncLocationMapUI();
}

// Close dropdown on outside click
document.addEventListener('click', (e) => {
    const dropdown = document.getElementById('location-suggestions-dropdown');
    const input = document.getElementById('camp-location-search');
    if (dropdown && e.target !== input && !dropdown.contains(e.target)) {
        dropdown.style.display = 'none';
    }
});

function closeCampaignModal() {
    editingCampaignDraftId = null;
    editingLiveCampaignId = null;
    const liveBanner = document.getElementById('camp-live-edit-banner');
    if (liveBanner) liveBanner.style.display = 'none';
    const errBanner = document.getElementById('camp-form-error-banner');
    if (errBanner) errBanner.style.display = 'none';
    const destEl = document.getElementById('camp-destination');
    if (destEl) destEl.disabled = false;
    const waSelEl = document.getElementById('camp-whatsapp-select');
    if (waSelEl) waSelEl.disabled = false;
    const waNumEl = document.getElementById('camp-whatsapp-number');
    if (waNumEl) waNumEl.disabled = false;
    document.getElementById('campaign-modal').style.display = 'none';
}

async function editLiveCampaign(id) {
    try {
        const res = await fetch(`/api/ads/campaigns/${encodeURIComponent(id)}/details`);
        const json = await res.json();
        if (!json.success || !json.details) {
            alert('Could not load campaign details from Meta: ' + (json.error || 'Unknown error'));
            return;
        }
        const d = json.details;
        editingCampaignDraftId = null;
        editingLiveCampaignId = String(d.meta_campaign_id || id);

        const saveBtn = document.getElementById('camp-save-draft-btn');
        if (saveBtn) saveBtn.innerText = '💾 Update on Meta';
        const liveBanner = document.getElementById('camp-live-edit-banner');
        if (liveBanner) liveBanner.style.display = 'block';
        const errBanner = document.getElementById('camp-form-error-banner');
        if (errBanner) errBanner.style.display = 'none';

        document.getElementById('campaign-modal').style.display = 'flex';
        const setVal = (elId, val) => {
            const el = document.getElementById(elId);
            if (el) el.value = val ?? '';
        };

        setVal('camp-name', d.name || '');
        setVal('camp-primary-text', d.primaryText || '');
        setVal('camp-headline', d.headline || '');
        setVal('camp-description', d.description || '');

        const isVideo = Boolean(d.isVideo || d.videoId || d.videoUrl);
        uploadedAdMediaType = isVideo ? 'VIDEO' : 'IMAGE';
        uploadedAdImagePublicUrl = d.posterUrl || d.thumbnailUrl || '';
        uploadedAdImageHash = '';
        uploadedAdVideoUrl = d.videoUrl || '';
        uploadedAdVideoId = d.videoId || '';
        setVal('camp-image-url', isVideo ? (d.videoUrl || '') : (d.posterUrl || ''));
        const statusEl = document.getElementById('camp-media-upload-status');
        if (statusEl) statusEl.innerText = isVideo ? '🎬 Existing Meta video' : (uploadedAdImagePublicUrl ? '🖼️ Existing Meta image' : '');

        const dest = d.callToActionType === 'WHATSAPP_MESSAGE' || d.destinationType === 'WHATSAPP' ? 'WHATSAPP' : 'WEBSITE';
        const destEl = document.getElementById('camp-destination');
        if (destEl) {
            destEl.value = dest;
            destEl.disabled = true;
        }
        if (typeof onDestinationChange === 'function') onDestinationChange(dest);
        setVal('camp-whatsapp-number', d.whatsappPhoneNumber || '');
        const waSelEl = document.getElementById('camp-whatsapp-select');
        if (waSelEl) waSelEl.disabled = true; // Meta locks WhatsApp number after Ad Set is published
        const waNumEl = document.getElementById('camp-whatsapp-number');
        if (waNumEl) waNumEl.disabled = true;
        setVal('camp-website-url', d.linkUrl || '');
        setVal('camp-welcome-message', d.welcomeMessage || 'Hi! Please let us know how we can help you.');
        setVal('camp-prefilled-message', d.prefilledMessage || 'Hello! Can I get more info on this?');

        const budgetNum = Math.max(metaMinDailyBudget || 94, Math.round(Number(d.dailyBudget || 200)));
        setVal('camp-budget', budgetNum);
        onBudgetChange(budgetNum, 'input');

        const rawT = d.rawTargeting || {};
        setVal('camp-age-min', rawT.age_min || d.ageMin || 18);
        setVal('camp-age-max', rawT.age_max || d.ageMax || 65);
        const genderVal = d.gender || 'ALL';
        const genderRadio = document.querySelector(`input[name="camp-gender"][value="${genderVal}"]`);
        if (genderRadio) genderRadio.checked = true;

        // Infer placements from live Meta targeting and detect any restricted positions (e.g. Reels only)
        const livePlatforms = Array.isArray(rawT.publisher_platforms) ? rawT.publisher_platforms.map(p => String(p).toLowerCase()) : [];
        let inferredLivePlacement = 'ADVANTAGE_PLUS';
        if (livePlatforms.length > 0) {
            const hasFb = livePlatforms.includes('facebook');
            const hasIg = livePlatforms.includes('instagram');
            if (hasIg && !hasFb && livePlatforms.length === 1) inferredLivePlacement = 'INSTAGRAM_ONLY';
            else if (hasFb && !hasIg && livePlatforms.length === 1) inferredLivePlacement = 'FACEBOOK_ONLY';
            else inferredLivePlacement = 'BOTH';
        }
        setVal('camp-placements', inferredLivePlacement);

        const restrictedPosParts = [];
        if (Array.isArray(rawT.facebook_positions) && rawT.facebook_positions.length > 0) {
            restrictedPosParts.push(`Facebook: ${rawT.facebook_positions.join(', ')}`);
        }
        if (Array.isArray(rawT.instagram_positions) && rawT.instagram_positions.length > 0) {
            restrictedPosParts.push(`Instagram: ${rawT.instagram_positions.join(', ')}`);
        }
        const livePosRestrictionMsg = restrictedPosParts.length > 0
            ? `⚠️ Live Meta Ad Set has specific placement position restrictions (${restrictedPosParts.join(' • ')}). Updating placements here will reset to your selected mode.`
            : '';
        updatePlacementIgStatus(livePosRestrictionMsg);

        selectedLocations = [];
        const geo = rawT.geo_locations || {};
        if (Array.isArray(geo.regions)) {
            geo.regions.forEach(r => selectedLocations.push({
                name: r.name || `State/Region (${r.key})`,
                type: 'region',
                key: String(r.key),
                lat: 20.5937,
                lon: 78.9629,
                radiusKm: 40
            }));
        }
        if (Array.isArray(geo.countries)) {
            geo.countries.forEach(cc => selectedLocations.push({
                name: String(cc),
                type: 'country',
                country_code: String(cc).toUpperCase(),
                lat: 20.5937,
                lon: 78.9629,
                radiusKm: 40
            }));
        }
        if (Array.isArray(geo.cities)) {
            geo.cities.forEach(ct => selectedLocations.push({
                name: ct.name ? `${ct.name}${ct.region ? ', ' + ct.region : ''}` : `City (${ct.key})`,
                type: 'city',
                key: String(ct.key),
                lat: 20.5937,
                lon: 78.9629,
                radiusKm: Number(ct.radius) || 40
            }));
        }
        if (Array.isArray(geo.custom_locations)) {
            geo.custom_locations.forEach((cl, idx) => selectedLocations.push({
                name: cl.name || `Pin ${idx + 1} (${Number(cl.latitude).toFixed(2)}, ${Number(cl.longitude).toFixed(2)})`,
                type: 'custom',
                lat: Number(cl.latitude),
                lon: Number(cl.longitude),
                radiusKm: Number(cl.radius) || 40
            }));
        }
        renderLocationChips();
        if (selectedLocations.length > 0) {
            selectedLocationData = selectedLocations[selectedLocations.length - 1];
            syncLocationMapUI();
            setTimeout(() => initAudienceMap(), 200);
        }

        selectedInterestsList = [];
        const flex = Array.isArray(rawT.flexible_spec) ? rawT.flexible_spec[0] : null;
        if (flex && typeof flex === 'object') {
            Object.entries(flex).forEach(([fieldKey, arr]) => {
                if (Array.isArray(arr)) {
                    arr.forEach(item => {
                        if (item && item.id && item.name) {
                            selectedInterestsList.push({ id: String(item.id), name: String(item.name), type: fieldKey });
                        }
                    });
                }
            });
        }
        renderSelectedInterests();

        fetchUserGeoLocation();
        populateWhatsAppNumbers();
        populateCampaignAiProfiles(d.aiProfileId || '', d.leadType || 'AUTO');
        validateWelcomeMessage();
        validateCampaignCreativeFields();
        validateBudgetField();
        validateAgeRange();
        validateLocationConflicts();
        updateAdPreview();
    } catch (err) {
        alert('Error loading live campaign for editing: ' + err.message);
    }
}

function editCampaignDraft(id) {
    const draft = Array.isArray(allCampaignsCache)
        ? allCampaignsCache.find(c => String(c.id || '') === String(id) || String(c.meta_campaign_id || '') === String(id))
        : null;
    if (!draft) {
        alert('Could not find that campaign draft to edit.');
        return;
    }

    editingLiveCampaignId = null;
    editingCampaignDraftId = String(draft.id || id);
    const saveBtn = document.getElementById('camp-save-draft-btn');
    if (saveBtn) saveBtn.innerText = '💾 Update Draft';
    const liveBanner = document.getElementById('camp-live-edit-banner');
    if (liveBanner) liveBanner.style.display = 'none';
    const errBanner = document.getElementById('camp-form-error-banner');
    if (errBanner) errBanner.style.display = 'none';
    const destEl = document.getElementById('camp-destination');
    if (destEl) destEl.disabled = false;
    const waSelEl = document.getElementById('camp-whatsapp-select');
    if (waSelEl) waSelEl.disabled = false;
    const waNumEl = document.getElementById('camp-whatsapp-number');
    if (waNumEl) waNumEl.disabled = false;
    document.getElementById('campaign-modal').style.display = 'flex';

    const setVal = (elId, val) => {
        const el = document.getElementById(elId);
        if (el) el.value = val ?? '';
    };

    setVal('camp-name', draft.name || '');
    setVal('camp-primary-text', draft.primaryText || '');
    setVal('camp-headline', draft.headline || '');
    setVal('camp-description', draft.description || '');

    const isVideo = draft.mediaType === 'VIDEO' || Boolean(draft.videoUrl || draft.videoId);
    uploadedAdMediaType = isVideo ? 'VIDEO' : 'IMAGE';
    uploadedAdImagePublicUrl = isVideo ? (draft.thumbnailUrl || draft.imageUrl || '') : (draft.imageUrl || '');
    uploadedAdImageHash = isVideo ? (draft.thumbnailHash || draft.imageHash || '') : (draft.imageHash || '');
    uploadedAdVideoUrl = isVideo ? (draft.videoUrl || '') : '';
    uploadedAdVideoId = isVideo ? (draft.videoId || '') : '';

    setVal('camp-image-url', isVideo ? (draft.videoUrl || '') : (draft.imageUrl || ''));
    const fileInput = document.getElementById('camp-image-file');
    if (fileInput) fileInput.value = '';
    activeAdPlacement = 'fb_feed';
    switchAdPlacementPreview('fb_feed');
    const statusEl = document.getElementById('camp-media-upload-status');
    if (statusEl) {
        statusEl.innerText = isVideo && uploadedAdVideoUrl
            ? '🎬 Existing video attached'
            : (uploadedAdImagePublicUrl ? '🖼️ Existing image attached' : '');
    }

    const dest = draft.destinationType || 'WHATSAPP';
    setVal('camp-destination', dest);
    if (typeof onDestinationChange === 'function') onDestinationChange(dest);
    const musicEl = document.getElementById('camp-advantage-music');
    if (musicEl) musicEl.checked = Boolean(draft.advantageMusic);

    setVal('camp-whatsapp-number', draft.whatsappPhoneNumber || '');
    setVal('camp-website-url', draft.websiteUrl || '');
    setVal('camp-welcome-message', draft.welcomeMessage || 'Hi! Please let us know how we can help you.');
    setVal('camp-prefilled-message', draft.prefilledMessage || 'Hello! Can I get more info on this?');

    const validPlacements = ['ADVANTAGE_PLUS', 'BOTH', 'INSTAGRAM_ONLY', 'FACEBOOK_ONLY'];
    let resolvedDraftPlacement = validPlacements.includes(draft.placements) ? draft.placements : null;
    if (!resolvedDraftPlacement) {
        const draftPlatforms = Array.isArray(draft.targeting?.publisher_platforms)
            ? draft.targeting.publisher_platforms.map(p => String(p).toLowerCase())
            : [];
        if (draftPlatforms.length === 0) {
            resolvedDraftPlacement = 'ADVANTAGE_PLUS';
        } else if (draftPlatforms.length === 1 && draftPlatforms[0] === 'instagram') {
            resolvedDraftPlacement = 'INSTAGRAM_ONLY';
        } else if (draftPlatforms.length === 1 && draftPlatforms[0] === 'facebook') {
            resolvedDraftPlacement = 'FACEBOOK_ONLY';
        } else {
            resolvedDraftPlacement = 'BOTH';
        }
    }
    setVal('camp-placements', resolvedDraftPlacement);
    updatePlacementIgStatus('');
    setVal('camp-budget', draft.dailyBudget || '500');
    setVal('camp-age-min', draft.targeting?.age_min || 18);
    setVal('camp-age-max', draft.targeting?.age_max || 65);

    const genderVal = draft.gender || 'ALL';
    const genderRadio = document.querySelector(`input[name="camp-gender"][value="${genderVal}"]`);
    if (genderRadio) genderRadio.checked = true;

    setVal('camp-start-date', draft.startDate || '');
    setVal('camp-start-time', draft.startTime ? new Date(draft.startTime).toTimeString().slice(0, 5) : '');
    const durVal = draft.durationType || 'CONTINUOUS';
    const durRadio = document.querySelector(`input[name="camp-duration-type"][value="${durVal}"]`);
    if (durRadio) durRadio.checked = true;
    setVal('camp-end-date', draft.endDate || '');
    setVal('camp-end-time', draft.endTime ? new Date(draft.endTime).toTimeString().slice(0, 5) : '');
    const bizHoursEl = document.getElementById('camp-business-hours');
    if (bizHoursEl) bizHoursEl.checked = Boolean(draft.businessHoursOnly);

    // Restore locations (prefer exact saved locationDetails; avoid comma-splitting "City, State, Country" strings)
    selectedLocations = [];
    if (Array.isArray(draft.locationDetails) && draft.locationDetails.length > 0) {
        selectedLocations = draft.locationDetails.map(l => ({ ...l }));
    } else {
        const geo = draft.targeting?.geo_locations || {};
        const totalGeoCount = (Array.isArray(geo.regions) ? geo.regions.length : 0)
            + (Array.isArray(geo.countries) ? geo.countries.length : 0)
            + (Array.isArray(geo.custom_locations) ? geo.custom_locations.length : 0);
        const singleLocLabel = totalGeoCount === 1 ? String(draft.locations || '').trim() : '';

        if (Array.isArray(geo.regions)) {
            geo.regions.forEach(r => {
                selectedLocations.push({
                    name: singleLocLabel || `State/Region (${r.key})`,
                    type: 'region',
                    key: String(r.key),
                    lat: 20.5937,
                    lon: 78.9629,
                    radiusKm: 40
                });
            });
        }
        if (Array.isArray(geo.countries)) {
            geo.countries.forEach(cc => {
                if (cc === 'IN' && !String(draft.locations || '').trim()) return;
                selectedLocations.push({
                    name: singleLocLabel || String(cc),
                    type: 'country',
                    country_code: String(cc).toUpperCase(),
                    lat: 20.5937,
                    lon: 78.9629,
                    radiusKm: 40
                });
            });
        }
        if (Array.isArray(geo.custom_locations)) {
            geo.custom_locations.forEach((cl, idx) => {
                selectedLocations.push({
                    name: singleLocLabel || `Pin ${idx + 1} (${Number(cl.latitude).toFixed(2)}, ${Number(cl.longitude).toFixed(2)})`,
                    type: 'custom',
                    lat: Number(cl.latitude),
                    lon: Number(cl.longitude),
                    radiusKm: Number(cl.radius) || 40
                });
            });
        }
    }
    renderLocationChips();
    if (selectedLocations.length > 0) {
        selectedLocationData = selectedLocations[selectedLocations.length - 1];
        syncLocationMapUI();
        setTimeout(() => initAudienceMap(), 200);
    }

    // Restore detailed targeting
    selectedInterestsList = [];
    const flex = Array.isArray(draft.targeting?.flexible_spec) ? draft.targeting.flexible_spec[0] : null;
    if (flex && typeof flex === 'object') {
        Object.entries(flex).forEach(([fieldKey, arr]) => {
            if (Array.isArray(arr)) {
                arr.forEach(item => {
                    if (item && item.id && item.name) {
                        selectedInterestsList.push({
                            id: String(item.id),
                            name: String(item.name),
                            type: fieldKey
                        });
                    }
                });
            }
        });
    }
    renderSelectedInterests();

    fetchUserGeoLocation();
    populateWhatsAppNumbers();
    populateCampaignAiProfiles(draft.aiProfileId || '', draft.leadType || 'AUTO');
    validateWelcomeMessage();
    validateCampaignCreativeFields();
    validateBudgetField();
    validateAgeRange();
    validateLocationConflicts();
    updateAdPreview();
}

function getObjectiveConfig(dest) {
    const map = {
        WHATSAPP: { metaObjective: 'OUTCOME_ENGAGEMENT', ctaType: 'WHATSAPP_MESSAGE', ctaLabel: 'Send Message', needsWa: true, needsWeb: false, destLabel: 'wa.me • WhatsApp' },
        AWARENESS: { metaObjective: 'OUTCOME_AWARENESS', ctaType: 'LEARN_MORE', ctaLabel: 'Learn More', needsWa: false, needsWeb: true, destLabel: 'Brand Awareness' },
        WEBSITE: { metaObjective: 'OUTCOME_TRAFFIC', ctaType: 'LEARN_MORE', ctaLabel: 'Learn More', needsWa: false, needsWeb: true, destLabel: 'Website / Traffic' },
        ENGAGEMENT: { metaObjective: 'OUTCOME_ENGAGEMENT', ctaType: 'LEARN_MORE', ctaLabel: 'Learn More', needsWa: false, needsWeb: false, destLabel: 'Post Engagement' },
        LEAD_GENERATION: { metaObjective: 'OUTCOME_LEADS', ctaType: 'SIGN_UP', ctaLabel: 'Sign Up', needsWa: false, needsWeb: false, destLabel: 'Meta Instant Form' },
        APP_PROMOTION: { metaObjective: 'OUTCOME_APP_PROMOTION', ctaType: 'INSTALL_MOBILE_APP', ctaLabel: 'Install Now', needsWa: false, needsWeb: true, destLabel: 'App Store / Play Store' },
        SALES: { metaObjective: 'OUTCOME_SALES', ctaType: 'SHOP_NOW', ctaLabel: 'Shop Now', needsWa: false, needsWeb: true, destLabel: 'Store / Checkout URL' }
    };
    return map[dest] || map.WHATSAPP;
}

function onDestinationChange(dest) {
    const waConfig = document.getElementById('whatsapp-number-config');
    const webConfig = document.getElementById('website-url-config');
    const cfg = getObjectiveConfig(dest);

    if (waConfig) waConfig.style.display = cfg.needsWa ? 'block' : 'none';
    if (webConfig) webConfig.style.display = cfg.needsWeb ? 'block' : 'none';

    const ctaBtn = document.getElementById('preview-cta-btn');
    if (ctaBtn) {
        ctaBtn.innerText = cfg.ctaLabel;
        ctaBtn.style.background = dest === 'WHATSAPP' ? '#25d366' : '#2563eb';
    }

    const destLabel = document.getElementById('preview-destination-label');
    if (destLabel) {
        if (dest === 'WHATSAPP') {
            const num = (document.getElementById('camp-whatsapp-number')?.value || '').trim();
            destLabel.innerText = num ? `wa.me/${num} • WhatsApp` : 'wa.me • WhatsApp';
        } else if (cfg.needsWeb) {
            const webUrl = (document.getElementById('camp-website-url')?.value || '').trim();
            if (webUrl.includes('wa.me')) {
                destLabel.innerText = 'wa.me • WhatsApp (Direct Link)';
            } else {
                try {
                    const host = new URL(webUrl).hostname;
                    destLabel.innerText = `${host} • ${cfg.destLabel}`;
                } catch {
                    destLabel.innerText = cfg.destLabel;
                }
            }
        } else {
            destLabel.innerText = cfg.destLabel;
        }
    }
    if (typeof updateAdPreview === 'function') updateAdPreview();
}

function updateWebsitePreviewUrl(val) {
    const destLabel = document.getElementById('preview-destination-label');
    if (!destLabel) return;
    const clean = (val || '').trim();
    if (clean.includes('wa.me')) {
        destLabel.innerText = 'wa.me • WhatsApp (Direct Link)';
    } else {
        try {
            const host = new URL(clean).hostname;
            destLabel.innerText = `${host} • Website`;
        } catch {
            destLabel.innerText = clean || 'Website';
        }
    }
}

function populateWhatsAppNumbers() {
    const select = document.getElementById('camp-whatsapp-select');
    const input = document.getElementById('camp-whatsapp-number');
    if (!select || !input) return;

    select.innerHTML = '<option value="">-- Choose Linked Page Number --</option>';

    let defaultNumber = '';
    const seenDigits = new Set();

    // Check connected pages for all linked WhatsApp numbers (matching Meta Ads Manager)
    if (connectedPages && connectedPages.length > 0) {
        connectedPages.forEach(p => {
            const pageNums = Array.isArray(p.whatsapp_numbers) && p.whatsapp_numbers.length > 0
                ? p.whatsapp_numbers
                : (p.phone ? [{ number: p.phone, note: '' }] : []);

            pageNums.forEach(entry => {
                const numVal = String(entry.number || '').trim();
                const digits = numVal.replace(/[^0-9]/g, '');
                if (!digits || seenDigits.has(digits)) return;
                seenDigits.add(digits);

                const opt = document.createElement('option');
                opt.value = numVal;
                const noteSuffix = entry.note ? ` · ${entry.note}` : '';
                opt.innerText = `📱 ${p.name.trim()} (${numVal}${noteSuffix})`;
                select.appendChild(opt);
                if (!defaultNumber) defaultNumber = numVal;
            });
        });
    }

    const customOpt = document.createElement('option');
    customOpt.value = 'CUSTOM';
    customOpt.innerText = '➕ Custom Number (Type manually)';
    select.appendChild(customOpt);

    // If input is empty and we have a linked page number, prefill it!
    if (!input.value && defaultNumber) {
        select.value = defaultNumber;
        input.value = defaultNumber;
        updateWhatsAppPreviewNumber(defaultNumber);
    } else if (input.value) {
        const currentDigits = String(input.value).replace(/[^0-9]/g, '');
        const matchingOpt = Array.from(select.options).find(o => o.value.replace(/[^0-9]/g, '') === currentDigits);
        if (matchingOpt) select.value = matchingOpt.value;
    }
}

function onWhatsAppNumberSelect(val) {
    const input = document.getElementById('camp-whatsapp-number');
    if (!input) return;
    if (val && val !== 'CUSTOM') {
        input.value = val;
        updateWhatsAppPreviewNumber(val);
    } else if (val === 'CUSTOM') {
        input.value = '';
        input.focus();
    }
}

function updateWhatsAppPreviewNumber(val) {
    const cleanNum = (val || '').trim();
    const destLabel = document.getElementById('preview-destination-label');
    if (destLabel) {
        if (cleanNum) {
            destLabel.innerText = `wa.me/${cleanNum} • WhatsApp`;
        } else {
            destLabel.innerText = 'wa.me • WhatsApp';
        }
    }
}

function toggleEndDateUI(show) {
    const container = document.getElementById('end-date-container');
    if (container) {
        container.style.display = show ? 'block' : 'none';
    }
}

let metaMinDailyBudget = 94;

function applyMetaMinBudget(minPaise) {
    if (minPaise && Number(minPaise) > 0) {
        metaMinDailyBudget = Math.ceil(Number(minPaise) / 100);
    }
    const slider = document.getElementById('camp-budget-slider');
    const input = document.getElementById('camp-budget');
    const minLabel = document.getElementById('budget-min-label');
    const minInfo = document.getElementById('budget-min-info');
    if (slider) slider.min = metaMinDailyBudget;
    if (input) input.min = metaMinDailyBudget;
    if (minLabel) minLabel.innerText = `Min: ₹${metaMinDailyBudget}.00`;
    if (minInfo) minInfo.innerText = `ℹ️ ₹${metaMinDailyBudget}.00 is Meta's minimum daily budget for your ad account.`;
}

function onBudgetChange(val, source = 'slider') {
    const budgetSlider = document.getElementById('camp-budget-slider');
    const budgetInput = document.getElementById('camp-budget');
    const budgetDisplay = document.getElementById('budget-display');
    const summaryBudget = document.getElementById('summary-budget');
    const summaryGst = document.getElementById('summary-gst');
    const summaryTotal = document.getElementById('summary-total');

    const rawStr = String(val ?? '').trim();
    const parsed = rawStr === '' ? 0 : Math.max(0, Math.round(Number(rawStr) || 0));

    // When typing in the custom input, NEVER overwrite the input value mid-typing
    const displayNum = source === 'input'
        ? parsed
        : Math.max(metaMinDailyBudget, parsed || metaMinDailyBudget);

    if (budgetSlider) {
        const sliderVal = Math.min(Number(budgetSlider.max || 10000), Math.max(metaMinDailyBudget, displayNum));
        if (source !== 'slider') budgetSlider.value = sliderVal;
    }
    if (budgetInput && source !== 'input') {
        budgetInput.value = displayNum;
    }
    if (budgetDisplay) budgetDisplay.innerText = displayNum;

    const gst = Math.round(displayNum * 0.18 * 100) / 100;
    const total = Math.round((displayNum + gst) * 100) / 100;

    if (summaryBudget) summaryBudget.innerText = displayNum.toFixed(2);
    if (summaryGst) summaryGst.innerText = gst.toFixed(2);
    if (summaryTotal) summaryTotal.innerText = total.toFixed(2);
    validateBudgetField();
}

function enforceMinBudget() {
    const budgetInput = document.getElementById('camp-budget');
    if (!budgetInput) return;
    const raw = String(budgetInput.value ?? '').trim();
    const parsed = Math.round(Number(raw) || 0);
    const clamped = Math.max(metaMinDailyBudget, parsed);
    onBudgetChange(clamped, 'blur');
}

async function runAiGeneration() {
    const productName = document.getElementById('ai-product-name').value;
    const description = document.getElementById('ai-product-desc').value;
    const destination = document.getElementById('camp-destination').value;
    const placements = document.getElementById('camp-placements').value;

    if (!productName || !description) {
        alert('Please enter a product name and description to generate AI ad copy.');
        return;
    }

    const btn = document.getElementById('btn-generate-ai');
    btn.disabled = true;
    btn.innerText = '✨ Generating High-Converting Copy...';

    try {
        const res = await fetch('/api/ads/generate-creative', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                productName,
                description,
                destination,
                platform: placements
            })
        });

        const data = await res.json();
        if (data.variations && data.variations.length > 0) {
            renderAiVariations(data.variations);
        } else {
            alert('Could not generate variations: ' + (data.error || 'Unknown error'));
        }
    } catch (err) {
        alert('Error: ' + err.message);
    } finally {
        btn.disabled = false;
        btn.innerText = '✨ Generate AI Ad Copy & Angles';
    }
}

function renderAiVariations(variations) {
    const container = document.getElementById('ai-variations-container');
    container.style.display = 'block';
    container.innerHTML = '<div style="font-weight: 600; font-size: 0.85rem; margin-bottom: 8px;">Select an AI Generated Variation to Apply:</div>';

    variations.forEach((v, idx) => {
        const card = document.createElement('div');
        card.style.background = 'var(--bg-surface)';
        card.style.border = '1px solid var(--border-color)';
        card.style.borderRadius = '6px';
        card.style.padding = '10px 14px';
        card.style.marginBottom = '8px';
        card.style.cursor = 'pointer';
        card.style.transition = 'border-color 0.2s';
        card.onmouseover = () => card.style.borderColor = '#3b82f6';
        card.onmouseout = () => card.style.borderColor = 'var(--border-color)';

        card.innerHTML = `
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
                <span style="font-weight: 700; font-size: 0.85rem; color: #3b82f6;">${v.angle || `Option ${idx+1}`}</span>
                <span style="font-size: 0.75rem; background: #e0e7ff; color: #4338ca; padding: 2px 6px; border-radius: 4px;">Apply Copy ➔</span>
            </div>
            <div style="font-weight: 600; font-size: 0.9rem; margin-bottom: 4px;">"${v.headline}"</div>
            <div style="font-size: 0.8rem; color: var(--text-secondary);">${v.primaryText}</div>
        `;

        card.onclick = () => {
            document.getElementById('camp-headline').value = v.headline || '';
            document.getElementById('camp-primary-text').value = v.primaryText || '';
            document.getElementById('camp-description').value = v.description || '';
            updateAdPreview();
        };

        container.appendChild(card);
    });
}

function buildWhatsAppDestinationPreviewHtml() {
    const pageName = (connectedPages && connectedPages[0]?.name) || appBrandName || 'Business Account';
    const welcomeText = (document.getElementById('camp-welcome-message')?.value || '').trim() || 'Hi! Please let us know how we can help you.';
    const prefilledText = (document.getElementById('camp-prefilled-message')?.value || '').trim() || 'Hello! Can I get more info on this?';
    const thumbSrc = uploadedAdImagePublicUrl || (document.getElementById('camp-image-url')?.value || '').trim();
    const thumbHtml = thumbSrc && !isVideoMediaUrl(thumbSrc)
        ? `<img src="${escapeHtmlSafe(thumbSrc)}" alt="Ad" style="width: 36px; height: 36px; border-radius: 6px; object-fit: cover; flex-shrink: 0; background: #e2e8f0;" onerror="this.style.display='none'">`
        : `<div style="width: 36px; height: 36px; border-radius: 6px; background: #0f172a; color: #fff; display: flex; align-items: center; justify-content: center; font-size: 0.9rem; flex-shrink: 0;">${isVideoMediaUrl(thumbSrc) ? '🎬' : '🖼️'}</div>`;

    return `
        <div style="border: 1px solid #d1d5db; border-radius: 12px; overflow: hidden; background: #efeae2; color: #111b21; box-shadow: 0 2px 8px rgba(0,0,0,0.08); font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
            <!-- WhatsApp Top Bar -->
            <div style="background: #ffffff; padding: 9px 12px; display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid #e5e7eb;">
                <div style="display: flex; align-items: center; gap: 8px; min-width: 0;">
                    <span style="font-size: 1rem; color: #111b21;">←</span>
                    <img src="/icon-192.png?v=4" alt="Logo" style="width: 30px; height: 30px; border-radius: 50%; object-fit: cover; background: #000; flex-shrink: 0;">
                    <div style="min-width: 0;">
                        <div style="font-weight: 700; font-size: 0.84rem; color: #111b21; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtmlSafe(pageName)}</div>
                        <div style="font-size: 0.68rem; color: #667781;">Business account</div>
                    </div>
                </div>
                <div style="display: flex; align-items: center; gap: 10px; font-size: 0.9rem; color: #54656f; flex-shrink: 0;">
                    <span>📹</span><span>📞</span><span>⋮</span>
                </div>
            </div>

            <!-- WhatsApp Chat Body -->
            <div style="padding: 12px 10px 14px 10px; min-height: 190px; display: flex; flex-direction: column; justify-content: flex-start; background-image: radial-gradient(rgba(0,0,0,0.04) 1px, transparent 1px); background-size: 14px 14px;">
                <div style="background: #ffffff; border-radius: 10px; padding: 8px; max-width: 88%; box-shadow: 0 1px 2px rgba(0,0,0,0.08);">
                    <div style="display: flex; align-items: center; gap: 8px; background: #f0f2f5; border-radius: 7px; padding: 6px 8px; margin-bottom: 7px;">
                        ${thumbHtml}
                        <div style="min-width: 0;">
                            <div style="font-weight: 700; font-size: 0.78rem; color: #111b21;">Ad</div>
                            <div style="font-size: 0.7rem; color: #667781;">View details</div>
                        </div>
                    </div>
                    <div style="font-size: 0.8rem; line-height: 1.42; color: #111b21; white-space: pre-wrap; word-break: break-word;">${escapeHtmlSafe(welcomeText)}</div>
                    <div style="font-size: 0.66rem; color: #667781; text-align: right; margin-top: 5px;">Automated greeting</div>
                </div>
            </div>

            <!-- WhatsApp Input Bar with Pre-filled Message -->
            <div style="padding: 8px; display: flex; align-items: center; gap: 6px;">
                <div style="flex: 1; background: #ffffff; border-radius: 20px; padding: 7px 10px; display: flex; align-items: center; gap: 7px; box-shadow: 0 1px 2px rgba(0,0,0,0.08); min-width: 0;">
                    <span style="font-size: 0.95rem; opacity: 0.6; flex-shrink: 0;">😊</span>
                    <span style="font-size: 0.78rem; color: #111b21; flex: 1; min-width: 0; line-height: 1.3; word-break: break-word;">${escapeHtmlSafe(prefilledText)}</span>
                    <span style="font-size: 0.9rem; opacity: 0.6; flex-shrink: 0;">📷</span>
                </div>
                <div style="width: 34px; height: 34px; border-radius: 50%; background: #00a884; color: #ffffff; display: flex; align-items: center; justify-content: center; font-size: 0.9rem; flex-shrink: 0; box-shadow: 0 1px 2px rgba(0,0,0,0.15);">➤</div>
            </div>
        </div>
    `;
}

let activeAdPlacement = 'fb_feed';
let modalAdPreviewState = null;
let activeModalPlacement = 'fb_feed';

function buildPlacementPreviewCardHtml({ placement = 'fb_feed', brandName = 'Your Brand', primaryText = '', headline = '', description = '', mediaUrl = '', posterUrl = '', isVideo = false, ctaLabel = 'Send Message', advantageMusic = false }) {
    const mediaHtml = isVideo && mediaUrl
        ? `<video src="${escapeHtmlSafe(mediaUrl)}" ${posterUrl ? `poster="${escapeHtmlSafe(posterUrl)}"` : ''} controls playsinline style="width:100%;height:100%;max-height:360px;object-fit:cover;background:#0f172a;display:block;"></video>`
        : (mediaUrl
            ? `<img src="${escapeHtmlSafe(mediaUrl)}" alt="Ad Creative" style="width:100%;height:100%;max-height:360px;object-fit:cover;display:block;" onerror="this.style.display='none'">`
            : `<span style="color:#94a3b8;font-size:0.84rem;">Ad Creative Media</span>`);
    const musicBadge = advantageMusic
        ? `<span style="display:inline-flex;align-items:center;gap:4px;background:rgba(15,23,42,0.78);color:#fde047;border:1px solid rgba(253,224,71,0.4);padding:2px 8px;border-radius:999px;font-size:0.68rem;font-weight:700;">🎵 Advantage+ Music</span>`
        : '';

    if (placement === 'stories' || placement === 'reels') {
        const isReels = placement === 'reels';
        return `
            <div style="max-width:260px;margin:0 auto;border-radius:14px;overflow:hidden;background:#0f172a;color:#ffffff;border:1px solid #1e293b;box-shadow:0 6px 18px rgba(0,0,0,0.22);position:relative;">
                <div style="padding:8px 10px;display:flex;align-items:center;justify-content:space-between;gap:6px;background:linear-gradient(to bottom,rgba(15,23,42,0.92),rgba(15,23,42,0.4));">
                    <div style="display:flex;align-items:center;gap:6px;min-width:0;">
                        <div style="width:24px;height:24px;border-radius:50%;background:#3b82f6;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:0.72rem;flex-shrink:0;">O</div>
                        <div style="min-width:0;">
                            <div style="font-size:0.76rem;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtmlSafe(brandName)}</div>
                            <div style="font-size:0.62rem;color:#cbd5e1;">Sponsored • ${isReels ? 'Reels' : 'Story'}</div>
                        </div>
                    </div>
                    ${musicBadge}
                </div>
                <div style="aspect-ratio:9/14;background:#111827;display:flex;align-items:center;justify-content:center;overflow:hidden;position:relative;">
                    ${mediaHtml}
                    ${isReels ? `<div style="position:absolute;right:8px;bottom:14px;display:flex;flex-direction:column;gap:8px;font-size:0.9rem;text-shadow:0 1px 4px rgba(0,0,0,0.8);"><span>❤️</span><span>💬</span><span>↗️</span></div>` : ''}
                </div>
                <div style="padding:10px;background:linear-gradient(to top,rgba(15,23,42,0.98),rgba(15,23,42,0.75));">
                    ${primaryText ? `<div style="font-size:0.72rem;color:#e2e8f0;line-height:1.35;margin-bottom:6px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;">${escapeHtmlSafe(primaryText)}</div>` : ''}
                    <div style="background:#ffffff;color:#0f172a;text-align:center;padding:6px 10px;border-radius:999px;font-size:0.75rem;font-weight:800;">${escapeHtmlSafe(ctaLabel)} ⌃</div>
                </div>
            </div>
        `;
    }

    if (placement === 'ig_feed') {
        return `
            <div style="border:1px solid #d1d5db;border-radius:8px;background:#ffffff;color:#111827;overflow:hidden;box-shadow:0 2px 4px rgba(0,0,0,0.05);">
                <div style="padding:8px 12px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid #f3f4f6;">
                    <div style="display:flex;align-items:center;gap:8px;">
                        <div style="width:28px;height:28px;border-radius:50%;background:linear-gradient(45deg,#f59e0b,#ec4899,#6366f1);color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:0.75rem;">O</div>
                        <div>
                            <div style="font-weight:700;font-size:0.8rem;">${escapeHtmlSafe(brandName)}</div>
                            <div style="font-size:0.66rem;color:#6b7280;">Sponsored • Instagram</div>
                        </div>
                    </div>
                    <span style="font-size:0.85rem;color:#6b7280;">•••</span>
                </div>
                <div style="width:100%;min-height:190px;max-height:360px;background:#f3f4f6;display:flex;align-items:center;justify-content:center;overflow:hidden;">${mediaHtml}</div>
                <div style="padding:8px 12px;background:#eff6ff;color:#1d4ed8;display:flex;justify-content:space-between;align-items:center;font-weight:700;font-size:0.78rem;border-top:1px solid #dbeafe;">
                    <span>${escapeHtmlSafe(ctaLabel)}</span>
                    <span>›</span>
                </div>
                <div style="padding:8px 12px;">
                    <div style="font-size:0.85rem;margin-bottom:4px;">❤️ 💬 ↗️</div>
                    ${headline ? `<div style="font-weight:700;font-size:0.82rem;margin-bottom:2px;">${escapeHtmlSafe(headline)}</div>` : ''}
                    ${primaryText ? `<div style="font-size:0.78rem;color:#374151;line-height:1.35;white-space:pre-wrap;">${escapeHtmlSafe(primaryText)}</div>` : ''}
                </div>
            </div>
        `;
    }

    // Default FB Feed
    return `
        <div style="border:1px solid #d1d5db;border-radius:8px;background:#ffffff;color:#111827;overflow:hidden;box-shadow:0 2px 4px rgba(0,0,0,0.05);">
            <div style="padding:10px 12px;display:flex;align-items:center;gap:8px;border-bottom:1px solid #f3f4f6;">
                <div style="width:32px;height:32px;border-radius:50%;background:#3b82f6;color:white;display:flex;align-items:center;justify-content:center;font-weight:bold;font-size:0.8rem;flex-shrink:0;">O</div>
                <div style="min-width:0;">
                    <div style="font-weight:600;font-size:0.85rem;">${escapeHtmlSafe(brandName)}</div>
                    <div style="font-size:0.7rem;color:#6b7280;">Sponsored • 🌐</div>
                </div>
            </div>
            ${primaryText ? `<div style="padding:10px 12px;font-size:0.85rem;line-height:1.4;word-break:break-word;white-space:pre-wrap;">${escapeHtmlSafe(primaryText)}</div>` : ''}
            <div style="width:100%;min-height:180px;max-height:360px;background:#f3f4f6;display:flex;align-items:center;justify-content:center;overflow:hidden;">${mediaHtml}</div>
            <div style="padding:10px 12px;background:#f9fafb;display:flex;justify-content:space-between;align-items:center;gap:10px;border-top:1px solid #f3f4f6;">
                <div style="flex:1;min-width:0;overflow:hidden;">
                    ${headline ? `<div style="font-weight:700;font-size:0.9rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtmlSafe(headline)}</div>` : ''}
                    ${description ? `<div style="font-size:0.75rem;color:#6b7280;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtmlSafe(description)}</div>` : ''}
                </div>
                <span style="background:#25d366;color:white;padding:6px 12px;border-radius:4px;font-weight:600;font-size:0.8rem;flex-shrink:0;">${escapeHtmlSafe(ctaLabel)}</span>
            </div>
        </div>
    `;
}

function switchAdPlacementPreview(place) {
    activeAdPlacement = place || 'fb_feed';
    document.querySelectorAll('#preview-placement-bar .ad-place-pill').forEach(btn => {
        const isActive = btn.dataset.place === activeAdPlacement;
        btn.style.borderColor = isActive ? '#2563eb' : 'var(--border-color)';
        btn.style.background = isActive ? '#eff6ff' : 'var(--bg-surface)';
        btn.style.color = isActive ? '#2563eb' : 'var(--text-secondary)';
    });
    updateAdPreview();
}

function switchModalAdPlacement(place) {
    if (!modalAdPreviewState) return;
    activeModalPlacement = place || 'fb_feed';
    document.querySelectorAll('#modal-placement-bar .modal-place-pill').forEach(btn => {
        const isActive = btn.dataset.place === activeModalPlacement;
        btn.style.borderColor = isActive ? '#2563eb' : 'var(--border-color)';
        btn.style.background = isActive ? '#eff6ff' : 'var(--bg-surface)';
        btn.style.color = isActive ? '#2563eb' : 'var(--text-secondary)';
    });
    const slot = document.getElementById('modal-placement-preview-slot');
    if (slot) {
        slot.innerHTML = buildPlacementPreviewCardHtml({ ...modalAdPreviewState, placement: activeModalPlacement });
    }
}

function switchAdPreviewTab(mode) {
    const adCard = document.getElementById('preview-card-ad');
    const vertCard = document.getElementById('preview-card-vertical');
    const placeBar = document.getElementById('preview-placement-bar');
    const destCard = document.getElementById('preview-card-dest');
    const tabAd = document.getElementById('preview-tab-ad');
    const tabDest = document.getElementById('preview-tab-dest');
    const isDest = mode === 'destination';

    if (placeBar) placeBar.style.display = isDest ? 'none' : 'flex';
    if (isDest) {
        if (adCard) adCard.style.display = 'none';
        if (vertCard) vertCard.style.display = 'none';
    } else {
        updateAdPreview();
    }
    if (destCard) {
        destCard.style.display = isDest ? 'block' : 'none';
        if (isDest) destCard.innerHTML = buildWhatsAppDestinationPreviewHtml();
    }
    if (tabAd) {
        tabAd.style.background = isDest ? 'transparent' : '#eff6ff';
        tabAd.style.color = isDest ? 'var(--text-secondary)' : '#2563eb';
    }
    if (tabDest) {
        tabDest.style.background = isDest ? '#eff6ff' : 'transparent';
        tabDest.style.color = isDest ? '#2563eb' : 'var(--text-secondary)';
    }
}

function openWhatsAppDestPreviewModal() {
    switchAdPreviewTab('destination');
    const modal = document.getElementById('wa-dest-preview-modal');
    const body = document.getElementById('wa-dest-preview-modal-body');
    if (body) body.innerHTML = buildWhatsAppDestinationPreviewHtml();
    if (modal) modal.style.display = 'flex';
}

function closeWhatsAppDestPreviewModal() {
    const modal = document.getElementById('wa-dest-preview-modal');
    if (modal) modal.style.display = 'none';
}

function updateAdPreview() {
    const primaryText = document.getElementById('camp-primary-text').value || 'Transform your clinic with state-of-the-art VR rehabilitation.';
    const headline = document.getElementById('camp-headline').value || `Chat with ${appBrandName}`;
    const description = document.getElementById('camp-description').value || 'Instant responses on WhatsApp';
    const manualUrl = (document.getElementById('camp-image-url').value || '').trim();
    const isVideo = uploadedAdMediaType === 'VIDEO' || isVideoMediaUrl(uploadedAdVideoUrl || manualUrl);
    const mediaSrc = isVideo
        ? (uploadedAdVideoUrl || manualUrl)
        : (uploadedAdImagePublicUrl || manualUrl);

    document.getElementById('preview-primary-text').innerText = primaryText;
    document.getElementById('preview-headline').innerText = headline;
    document.getElementById('preview-desc').innerText = description;

    const imgBox = document.getElementById('preview-image-box');
    if (isVideo && mediaSrc) {
        const posterAttr = uploadedAdImagePublicUrl ? `poster="${escapeHtmlSafe(uploadedAdImagePublicUrl)}"` : '';
        imgBox.innerHTML = `<video src="${escapeHtmlSafe(mediaSrc)}" ${posterAttr} controls playsinline style="width: 100%; max-height: 360px; object-fit: cover; background: #0f172a; display: block;"></video>`;
    } else if (mediaSrc) {
        imgBox.innerHTML = `<img src="${escapeHtmlSafe(mediaSrc)}" style="width: 100%; height: 100%; object-fit: cover;" onerror="this.onerror=null; this.parentElement.innerHTML='<span style=\\'color:#9ca3af;font-size:0.85rem;\\'>Image loading failed</span>';" />`;
    } else {
        imgBox.innerHTML = `<span style="color: #9ca3af; font-size: 0.85rem;">Ad Creative Media</span>`;
    }

    const destCard = document.getElementById('preview-card-dest');
    const adCard = document.getElementById('preview-card-ad');
    const vertCard = document.getElementById('preview-card-vertical');
    const isDestVisible = destCard && destCard.style.display !== 'none';

    if (!isDestVisible) {
        if (activeAdPlacement === 'fb_feed') {
            if (adCard) adCard.style.display = 'block';
            if (vertCard) vertCard.style.display = 'none';
        } else {
            if (adCard) adCard.style.display = 'none';
            if (vertCard) {
                const destVal = document.getElementById('camp-destination')?.value || 'WHATSAPP';
                const cfg = getObjectiveConfig(destVal);
                const advantageMusic = Boolean(document.getElementById('camp-advantage-music')?.checked);
                vertCard.innerHTML = buildPlacementPreviewCardHtml({
                    placement: activeAdPlacement,
                    brandName: (typeof appBrandName !== 'undefined' && appBrandName) ? appBrandName : 'Your Brand',
                    primaryText,
                    headline,
                    description,
                    mediaUrl: mediaSrc,
                    posterUrl: uploadedAdImagePublicUrl,
                    isVideo,
                    ctaLabel: cfg.ctaLabel,
                    advantageMusic
                });
                vertCard.style.display = 'block';
            }
        }
    } else {
        destCard.innerHTML = buildWhatsAppDestinationPreviewHtml();
    }
}

async function captureVideoCoverThumbnail(file) {
    return new Promise((resolve) => {
        const video = document.createElement('video');
        const objUrl = URL.createObjectURL(file);
        let settled = false;
        const finish = (blob) => {
            if (settled) return;
            settled = true;
            URL.revokeObjectURL(objUrl);
            resolve(blob || null);
        };
        video.preload = 'metadata';
        video.muted = true;
        video.playsInline = true;
        video.onloadedmetadata = () => {
            const seekTarget = Number.isFinite(video.duration) && video.duration > 0
                ? Math.min(0.5, video.duration / 2)
                : 0.1;
            try {
                video.currentTime = seekTarget;
            } catch (_) {
                finish(null);
            }
        };
        video.onseeked = () => {
            try {
                const canvas = document.createElement('canvas');
                canvas.width = Math.max(1, video.videoWidth || 720);
                canvas.height = Math.max(1, video.videoHeight || 720);
                const ctx = canvas.getContext('2d');
                ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
                canvas.toBlob((blob) => finish(blob), 'image/jpeg', 0.88);
            } catch (_) {
                finish(null);
            }
        };
        video.onerror = () => finish(null);
        setTimeout(() => finish(null), 5000);
        video.src = objUrl;
    });
}

async function handleAdImageUpload(event) {
    const file = event.target.files[0];
    if (!file) return;

    const statusEl = document.getElementById('camp-media-upload-status');
    const isVideo = String(file.type || '').startsWith('video/') || isVideoMediaUrl(file.name);

    if (isVideo) {
        uploadedAdMediaType = 'VIDEO';
        uploadedAdVideoId = '';
        uploadedAdVideoUrl = URL.createObjectURL(file);
        if (statusEl) statusEl.innerHTML = '<span style="color:#0284c7;font-weight:600;">⏳ Uploading video &amp; capturing cover thumbnail...</span>';
        updateAdPreview();

        const adAccountId = (connectedAdAccounts && connectedAdAccounts[0]?.id) ? connectedAdAccounts[0].id : '';
        const videoForm = new FormData();
        videoForm.append('video', file);
        if (adAccountId) videoForm.append('adAccountId', adAccountId);

        const thumbPromise = (async () => {
            const thumbBlob = await captureVideoCoverThumbnail(file);
            if (!thumbBlob) return null;
            const thumbForm = new FormData();
            thumbForm.append('image', thumbBlob, 'video-cover.jpg');
            if (adAccountId) thumbForm.append('adAccountId', adAccountId);
            const tRes = await fetch('/api/ads/upload-image', { method: 'POST', body: thumbForm });
            return tRes.json();
        })().catch(() => null);

        const videoPromise = fetch('/api/ads/upload-video', { method: 'POST', body: videoForm })
            .then((r) => r.json())
            .catch((err) => ({ success: false, error: err.message }));

        const [videoData, thumbData] = await Promise.all([videoPromise, thumbPromise]);
        if (thumbData && thumbData.publicUrl) {
            uploadedAdImagePublicUrl = thumbData.publicUrl;
            uploadedAdImageHash = thumbData.imageHash || '';
        }
        if (videoData && videoData.publicUrl) {
            uploadedAdVideoUrl = videoData.publicUrl;
            uploadedAdVideoId = videoData.videoId || '';
            const urlInput = document.getElementById('camp-image-url');
            if (urlInput) urlInput.value = videoData.publicUrl;
            if (statusEl) {
                statusEl.innerHTML = uploadedAdVideoId
                    ? '<span style="color:#10b981;font-weight:700;">✅ Video &amp; cover thumbnail synced to Meta!</span>'
                    : '<span style="color:#10b981;font-weight:600;">✅ Video &amp; cover saved (will sync to Meta on Publish).</span>';
            }
        } else if (statusEl) {
            statusEl.innerHTML = `<span style="color:#ef4444;">Video upload failed: ${escapeHtmlSafe(videoData?.error || 'Unknown error')}</span>`;
        }
        updateAdPreview();
        return;
    }

    // Standard Image Upload
    uploadedAdMediaType = 'IMAGE';
    uploadedAdVideoId = '';
    uploadedAdVideoUrl = '';
    if (statusEl) statusEl.innerHTML = '<span style="color:#0284c7;font-weight:600;">⏳ Uploading image...</span>';

    // Instant local preview via FileReader (works immediately even before network upload)
    const reader = new FileReader();
    reader.onload = function(e) {
        uploadedAdImagePublicUrl = e.target.result;
        updateAdPreview();
    };
    reader.readAsDataURL(file);

    const formData = new FormData();
    formData.append('image', file);
    if (connectedAdAccounts && connectedAdAccounts[0]?.id) {
        formData.append('adAccountId', connectedAdAccounts[0].id);
    }

    try {
        const res = await fetch('/api/ads/upload-image', {
            method: 'POST',
            body: formData
        });
        const data = await res.json();
        if (data.publicUrl) {
            uploadedAdImagePublicUrl = data.publicUrl;
            uploadedAdImageHash = data.imageHash || '';
            document.getElementById('camp-image-url').value = data.publicUrl;
            updateAdPreview();
            if (statusEl) statusEl.innerHTML = '<span style="color:#10b981;font-weight:600;">✅ Image uploaded!</span>';
        }
    } catch (err) {
        console.warn('Background upload note:', err.message);
        if (statusEl) statusEl.innerHTML = `<span style="color:#ef4444;">Upload failed: ${escapeHtmlSafe(err.message)}</span>`;
    }
}

async function saveCampaignDraft() {
    const name = document.getElementById('camp-name').value || 'New Meta Campaign';
    const primaryText = document.getElementById('camp-primary-text').value;
    const headline = document.getElementById('camp-headline').value;
    const description = document.getElementById('camp-description').value;
    const manualMediaUrl = (document.getElementById('camp-image-url').value || '').trim();
    const isVideoDraft = uploadedAdMediaType === 'VIDEO' || Boolean(uploadedAdVideoId || uploadedAdVideoUrl) || isVideoMediaUrl(manualMediaUrl);
    const imageUrl = isVideoDraft ? (uploadedAdImagePublicUrl || '') : (uploadedAdImagePublicUrl || manualMediaUrl);
    const videoUrl = isVideoDraft ? (uploadedAdVideoUrl || manualMediaUrl) : '';
    const destinationType = document.getElementById('camp-destination').value;
    const placements = document.getElementById('camp-placements').value;
    const rawBudget = Math.round(Number(document.getElementById('camp-budget').value) || 0);
    const dailyBudget = String(Math.max(metaMinDailyBudget, rawBudget));
    const locationsInput = (document.getElementById('camp-locations')?.value || 'India').trim();
    const ageMin = parseInt(document.getElementById('camp-age-min').value) || 18;
    const ageMax = parseInt(document.getElementById('camp-age-max').value) || 65;
    const gender = document.querySelector('input[name="camp-gender"]:checked')?.value || 'ALL';
    const interests = document.getElementById('camp-interests').value;

    const selectedAdAccount = connectedAdAccounts[0]?.id || 'act_primary';
    const primaryPage = connectedPages[0] || {};
    const selectedPage = primaryPage.id || 'page_primary';
    const instagramActorId = primaryPage.resolved_instagram_actor_id
        || primaryPage.instagram_business_account?.id
        || primaryPage.connected_instagram_account?.id
        || primaryPage.page_backed_instagram_account?.id
        || null;

    const targeting = {
        age_min: ageMin,
        age_max: ageMax,
        targeting_automation: { advantage_audience: 1 }
    };
    if (placements === 'INSTAGRAM_ONLY') {
        targeting.publisher_platforms = ['instagram'];
    } else if (placements === 'FACEBOOK_ONLY') {
        targeting.publisher_platforms = ['facebook'];
    } else if (placements === 'BOTH') {
        targeting.publisher_platforms = ['facebook', 'instagram'];
    }
    // When placements === 'ADVANTAGE_PLUS', omit publisher_platforms so Meta enables full Advantage+ Placements

    if (selectedLocations.length > 0) {
        const geo = {};
        const regions = selectedLocations
            .filter(loc => loc.type === 'region' && loc.key)
            .map(loc => ({ key: String(loc.key) }));
        const countries = selectedLocations
            .filter(loc => loc.type === 'country' && loc.country_code)
            .map(loc => String(loc.country_code).toUpperCase());
        const customLocations = selectedLocations
            .filter(loc => !(loc.type === 'region' && loc.key) && !(loc.type === 'country' && loc.country_code))
            .map(loc => ({
                latitude: loc.lat,
                longitude: loc.lon,
                radius: loc.radiusKm,
                distance_unit: 'kilometer'
            }));

        if (regions.length > 0) geo.regions = regions;
        if (countries.length > 0) geo.countries = [...new Set(countries)];
        if (customLocations.length > 0) geo.custom_locations = customLocations;

        targeting.geo_locations = Object.keys(geo).length > 0 ? geo : { countries: ['IN'] };
    } else {
        targeting.geo_locations = { countries: ['IN'] };
    }

    if (gender === 'MEN') targeting.genders = [1];
    else if (gender === 'WOMEN') targeting.genders = [2];

    if (Array.isArray(selectedInterestsList) && selectedInterestsList.length > 0) {
        const spec = {};
        selectedInterestsList.forEach(item => {
            const rawType = String(item.type || 'interests').toLowerCase();
            const fieldKey = (rawType === 'adinterest' || rawType === 'interest') ? 'interests'
                : (rawType === 'behavior' ? 'behaviors' : rawType);
            if (!spec[fieldKey]) spec[fieldKey] = [];
            spec[fieldKey].push({ id: String(item.id), name: item.name });
        });
        targeting.flexible_spec = [spec];
    }

    // Meta Schedule & Duration settings
    const startDateVal = document.getElementById('camp-start-date')?.value;
    const startTimeVal = document.getElementById('camp-start-time')?.value || '00:00';
    const durationType = document.querySelector('input[name="camp-duration-type"]:checked')?.value || 'CONTINUOUS';
    const endDateVal = document.getElementById('camp-end-date')?.value;
    const endTimeVal = document.getElementById('camp-end-time')?.value || '23:59';
    const businessHoursOnly = document.getElementById('camp-business-hours')?.checked || false;

    let isoStartTime = null;
    let isoEndTime = null;

    if (startDateVal) {
        try {
            isoStartTime = new Date(`${startDateVal}T${startTimeVal}`).toISOString();
        } catch (e) {
            console.warn('Invalid start date/time');
        }
    }

    if (durationType === 'END_DATE' && endDateVal) {
        try {
            isoEndTime = new Date(`${endDateVal}T${endTimeVal}`).toISOString();
        } catch (e) {
            console.warn('Invalid end date/time');
        }
    }

    // WhatsApp Receiving Number
    const rawWaNumber = document.getElementById('camp-whatsapp-number')?.value || '';
    const cleanWaNumber = rawWaNumber.replace(/[^0-9+]/g, '');

    if (destinationType === 'WHATSAPP' && !cleanWaNumber) {
        alert('Please specify the WhatsApp phone number that will receive incoming messages from this ad.');
        return;
    }

    // Website URL / Direct WhatsApp Link
    const websiteUrl = (document.getElementById('camp-website-url')?.value || '').trim();
    const rawWelcomeMessage = document.getElementById('camp-welcome-message')?.value || '';
    const welcomeMessage = rawWelcomeMessage.trim();
    const prefilledMessage = (document.getElementById('camp-prefilled-message')?.value || '').trim();

    if (destinationType === 'WHATSAPP' && (!validateWelcomeMessage() || welcomeMessage.length > 300 || prefilledMessage.length > 80)) {
        if (prefilledMessage.length > 80) {
            alert(`Pre-filled message cannot exceed 80 characters (Meta limit). Currently ${prefilledMessage.length} / 80.`);
            document.getElementById('camp-prefilled-message')?.focus();
        } else {
            alert('Welcome Message cannot exceed 300 characters (Meta API limit). Please shorten it before saving.');
            document.getElementById('camp-welcome-message')?.focus();
        }
        return;
    }

    if (destinationType === 'WEBSITE' && !websiteUrl) {
        alert('Please specify the destination website URL or WhatsApp link.');
        return;
    }

    const objCfg = getObjectiveConfig(destinationType);
    const campaignPayload = {
        name,
        primaryText,
        headline,
        description,
        mediaType: isVideoDraft ? 'VIDEO' : 'IMAGE',
        imageUrl,
        imageHash: uploadedAdImageHash,
        thumbnailUrl: isVideoDraft ? (uploadedAdImagePublicUrl || '') : '',
        thumbnailHash: isVideoDraft ? (uploadedAdImageHash || '') : '',
        videoUrl,
        videoId: isVideoDraft ? (uploadedAdVideoId || '') : '',
        advantageMusic: Boolean(document.getElementById('camp-advantage-music')?.checked),
        aiProfileId: document.getElementById('camp-ai-profile')?.value || '',
        leadType: document.getElementById('camp-lead-type')?.value || 'AUTO',
        objective: objCfg.metaObjective,
        callToActionType: objCfg.ctaType,
        destinationType,
        whatsappPhoneNumber: cleanWaNumber,
        websiteUrl: websiteUrl,
        welcomeMessage,
        prefilledMessage,
        placements,
        dailyBudget,
        startDate: startDateVal,
        startTime: isoStartTime,
        durationType,
        endDate: endDateVal,
        endTime: isoEndTime,
        businessHoursOnly,
        adAccountId: selectedAdAccount,
        pageId: selectedPage,
        instagramActorId,
        locations: locationsInput,
        locationDetails: selectedLocations.map(l => ({ ...l })),
        gender,
        targeting
    };

    if (!validateCampaignForm()) {
        return;
    }

    const saveBtn = document.getElementById('camp-save-draft-btn');
    if (saveBtn?.disabled) return;
    const prevBtnText = saveBtn ? saveBtn.innerText : '';
    if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.innerText = 'Saving...';
    }

    try {
        const isLiveEdit = Boolean(editingLiveCampaignId);
        const isDraftEdit = !isLiveEdit && Boolean(editingCampaignDraftId);
        const endpoint = isLiveEdit
            ? `/api/ads/campaigns/${encodeURIComponent(editingLiveCampaignId)}/live`
            : (isDraftEdit
                ? `/api/ads/campaigns/${encodeURIComponent(editingCampaignDraftId)}`
                : '/api/ads/campaigns/draft');
        const res = await fetch(endpoint, {
            method: (isLiveEdit || isDraftEdit) ? 'PUT' : 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(campaignPayload)
        });
        const data = await res.json();
        if (data.success) {
            closeCampaignModal();
            fetchAdCampaigns();
            alert(isLiveEdit
                ? 'Live Meta campaign updated successfully!'
                : (isDraftEdit
                    ? 'Campaign draft updated successfully! Remember to review and click "Approve" before publishing.'
                    : 'Campaign draft saved successfully! Remember to review and click "Approve" before publishing.'));
        } else {
            const errMsg = data.error || 'Unknown error';
            const errBanner = document.getElementById('camp-form-error-banner');
            if (errBanner) {
                errBanner.innerText = '⚠️ ' + errMsg;
                errBanner.style.display = 'block';
            }
            alert((isLiveEdit ? 'Failed to update Meta campaign: ' : 'Failed to save draft: ') + errMsg);
        }
    } catch (err) {
        alert('Error saving campaign: ' + err.message);
    } finally {
        if (saveBtn) {
            saveBtn.disabled = false;
            if (prevBtnText) saveBtn.innerText = prevBtnText;
        }
    }
}

async function approveCampaign(id, btn) {
    if (!id) return;
    let shouldProceed = true;
    try {
        if (typeof window.confirm === 'function') {
            shouldProceed = window.confirm('Are you sure you want to approve this campaign for publishing to Meta?');
        }
    } catch (e) {
        shouldProceed = true;
    }
    if (!shouldProceed) return;

    if (btn) {
        btn.disabled = true;
        btn.innerText = 'Approving...';
    }

    try {
        const safeId = encodeURIComponent(String(id).trim());
        const res = await fetch(`/api/ads/campaigns/${safeId}/approve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ approvedBy: 'Admin' })
        });
        const data = await res.json();
        if (data.success) {
            await fetchAdCampaigns();
        } else {
            alert('Approval failed: ' + (data.error || 'Server error'));
            if (btn) {
                btn.disabled = false;
                btn.innerText = '✅ Approve';
            }
        }
    } catch (err) {
        alert('Approval error: ' + err.message);
        if (btn) {
            btn.disabled = false;
            btn.innerText = '✅ Approve';
        }
    }
}

async function publishCampaign(id, btn) {
    if (!id) return;
    let shouldProceed = true;
    try {
        if (typeof window.confirm === 'function') {
            shouldProceed = window.confirm('Publish this approved campaign to Meta Marketing API?');
        }
    } catch (e) {
        shouldProceed = true;
    }
    if (!shouldProceed) return;

    if (btn) {
        btn.disabled = true;
        btn.innerText = 'Publishing...';
    }

    try {
        const safeId = encodeURIComponent(String(id).trim());
        const res = await fetch(`/api/ads/campaigns/${safeId}/publish`, { method: 'POST' });
        const data = await res.json();
        if (data.success) {
            alert('Campaign published to Meta! Current delivery status is PAUSED until explicitly activated.');
            await fetchAdCampaigns();
        } else {
            alert('Meta Publish Failed: ' + (data.error || 'Unknown error'));
            if (btn) {
                btn.disabled = false;
                btn.innerText = '🚀 Publish to Meta';
            }
        }
    } catch (err) {
        alert('Publish error: ' + err.message);
        if (btn) {
            btn.disabled = false;
            btn.innerText = '🚀 Publish to Meta';
        }
    }
}

async function toggleCampaignStatus(id, newStatus, btn) {
    if (!id) return;
    if (btn) {
        btn.disabled = true;
        btn.innerText = 'Updating...';
    }
    try {
        const safeId = encodeURIComponent(String(id).trim());
        const res = await fetch(`/api/ads/campaigns/${safeId}/status`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: newStatus })
        });
        const data = await res.json();
        if (data.success) {
            await fetchAdCampaigns();
        } else {
            alert('Status update failed: ' + (data.error || 'Server error'));
            if (btn) {
                btn.disabled = false;
                btn.innerText = newStatus === 'ACTIVE' ? 'Resume' : 'Pause';
            }
        }
    } catch (err) {
        alert('Status error: ' + err.message);
        if (btn) {
            btn.disabled = false;
            btn.innerText = newStatus === 'ACTIVE' ? 'Resume' : 'Pause';
        }
    }
}

function closeInsightsModal() {
    const modal = document.getElementById('insights-modal');
    if (modal) modal.style.display = 'none';
}

function buildInsightsSparklineSvg(values, strokeColor = '#2563eb') {
    const nums = Array.isArray(values) && values.length > 0 ? values.map(v => Number(v) || 0) : [0, 0];
    const ptsInput = nums.length === 1 ? [nums[0], nums[0]] : nums;
    const w = 120;
    const h = 34;
    const min = Math.min(...ptsInput);
    const max = Math.max(...ptsInput);
    const span = max - min || 1;
    const coords = ptsInput.map((v, i) => {
        const x = (i / (ptsInput.length - 1)) * (w - 4) + 2;
        const y = h - 4 - ((v - min) / span) * (h - 8);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
    return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" style="display:block;flex-shrink:0;"><polyline fill="none" stroke="${strokeColor}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="${coords}"/></svg>`;
}

async function viewCampaignInsights(id, datePreset = 'maximum') {
    if (!id) return;
    const modal = document.getElementById('insights-modal');
    const titleEl = document.getElementById('insights-modal-title');
    const bodyEl = document.getElementById('insights-modal-body');
    const refreshBtn = document.getElementById('insights-refresh-btn');

    const cachedCamp = (allCampaignsCache || []).find(c => String(c.meta_campaign_id || c.id) === String(id));
    const campName = cachedCamp?.name || 'Meta Campaign';

    if (titleEl) titleEl.innerText = `📊 ${campName}`;
    if (bodyEl) bodyEl.innerHTML = `<div style="text-align:center;padding:2rem;color:var(--text-secondary);">Fetching live Meta insights...</div>`;
    if (modal) modal.style.display = 'flex';
    if (refreshBtn) refreshBtn.onclick = () => viewCampaignInsights(id, datePreset);

    try {
        const safeId = encodeURIComponent(String(id).trim());
        const res = await fetch(`/api/ads/campaigns/${safeId}/insights?datePreset=${encodeURIComponent(datePreset)}`);
        const data = await res.json();
        if (!data.success) throw new Error(data.error || 'Failed to load insights');

        const ins = data.metaInsights || {};
        const series = Array.isArray(ins.daily_series) ? ins.daily_series : [];
        const spendNum = Number(ins.spend || 0);
        const spend = spendNum.toFixed(2);
        const impressionsNum = Number(ins.impressions || 0);
        const reachNum = Number(ins.reach || 0);
        const clicksNum = Number(ins.clicks || 0);
        const cpc = Number(ins.cpc || 0).toFixed(2);
        const frequency = Number(ins.frequency || 0).toFixed(2);
        const dailyBudget = Number(data.dailyBudget || cachedCamp?.dailyBudget || 0);

        const getMsgCount = (actions) => {
            if (!Array.isArray(actions)) return 0;
            const act = actions.find(a =>
                a.action_type === 'onsite_conversion.messaging_conversation_started_7d' ||
                a.action_type === 'onsite_conversion.total_messaging_connection'
            );
            return Number(act?.value || 0);
        };
        const msgStartedNum = getMsgCount(ins.actions) || Number(data.attributedLeadsCount || 0);
        const costPerMsg = msgStartedNum > 0 ? (spendNum / msgStartedNum).toFixed(2) : '0.00';

        const msgSeries = series.map(d => getMsgCount(d.actions));
        const reachSeries = series.map(d => Number(d.reach || 0));
        const impSeries = series.map(d => Number(d.impressions || 0));
        const spendSeries = series.map(d => Number(d.spend || 0));
        const clickSeries = series.map(d => Number(d.clicks || 0));

        const tabBtn = (presetKey, label) => {
            const active = datePreset === presetKey;
            return `<button type="button" onclick="viewCampaignInsights('${String(id).replace(/'/g, "\\'")}', '${presetKey}')" style="padding:5px 12px;border-radius:999px;border:1px solid ${active ? '#2563eb' : 'var(--border-color)'};background:${active ? '#eff6ff' : 'var(--bg-surface)'};color:${active ? '#2563eb' : 'var(--text-secondary)'};font-size:0.78rem;font-weight:700;cursor:pointer;">${label}</button>`;
        };

        const isZero = impressionsNum === 0 && spendNum === 0;

        bodyEl.innerHTML = `
            <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;">
                ${tabBtn('last_30d', '30 days')}
                ${tabBtn('maximum', 'Maximum')}
                ${tabBtn('today', 'Today')}
            </div>
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px;">
                <div style="padding:12px;border-radius:8px;background:var(--bg-primary);border:1px solid var(--border-color);display:flex;justify-content:space-between;align-items:center;gap:8px;">
                    <div>
                        <div style="font-size:0.74rem;font-weight:600;color:var(--text-secondary);">Messaging conversations started</div>
                        <div style="font-size:1.35rem;font-weight:800;margin-top:4px;color:#16a34a;">${msgStartedNum.toLocaleString()}</div>
                    </div>
                    ${buildInsightsSparklineSvg(msgSeries, '#16a34a')}
                </div>
                <div style="padding:12px;border-radius:8px;background:var(--bg-primary);border:1px solid var(--border-color);display:flex;justify-content:space-between;align-items:center;gap:8px;">
                    <div>
                        <div style="font-size:0.74rem;font-weight:600;color:var(--text-secondary);">Reach</div>
                        <div style="font-size:1.35rem;font-weight:800;margin-top:4px;color:#7c3aed;">${reachNum.toLocaleString()}</div>
                    </div>
                    ${buildInsightsSparklineSvg(reachSeries, '#7c3aed')}
                </div>
                <div style="padding:12px;border-radius:8px;background:var(--bg-primary);border:1px solid var(--border-color);">
                    <div style="font-size:0.74rem;font-weight:600;color:var(--text-secondary);">Cost per Messaging conversation started</div>
                    <div style="font-size:1.35rem;font-weight:800;margin-top:4px;">₹${costPerMsg}</div>
                </div>
                <div style="padding:12px;border-radius:8px;background:var(--bg-primary);border:1px solid var(--border-color);display:flex;justify-content:space-between;align-items:center;gap:8px;">
                    <div>
                        <div style="font-size:0.74rem;font-weight:600;color:var(--text-secondary);">Impressions</div>
                        <div style="font-size:1.35rem;font-weight:800;margin-top:4px;color:#2563eb;">${impressionsNum.toLocaleString()}</div>
                    </div>
                    ${buildInsightsSparklineSvg(impSeries, '#2563eb')}
                </div>
                <div style="padding:12px;border-radius:8px;background:var(--bg-primary);border:1px solid var(--border-color);display:flex;justify-content:space-between;align-items:center;gap:8px;">
                    <div>
                        <div style="font-size:0.74rem;font-weight:600;color:var(--text-secondary);">Spent</div>
                        <div style="font-size:1.35rem;font-weight:800;margin-top:4px;color:#d97706;">₹${spend}</div>
                        <div style="font-size:0.7rem;color:var(--text-secondary);">${dailyBudget > 0 ? `₹${dailyBudget}/day budget` : 'Account budget'}</div>
                    </div>
                    ${buildInsightsSparklineSvg(spendSeries, '#d97706')}
                </div>
                <div style="padding:12px;border-radius:8px;background:var(--bg-primary);border:1px solid var(--border-color);display:flex;justify-content:space-between;align-items:center;gap:8px;">
                    <div>
                        <div style="font-size:0.74rem;font-weight:600;color:var(--text-secondary);">Clicks (All ad taps)</div>
                        <div style="font-size:1.35rem;font-weight:800;margin-top:4px;color:#059669;">${clicksNum.toLocaleString()}</div>
                        <div style="font-size:0.7rem;color:var(--text-secondary);">₹${cpc} / tap</div>
                    </div>
                    ${buildInsightsSparklineSvg(clickSeries, '#059669')}
                </div>
            </div>
            <div style="margin-top:10px;padding:10px 12px;border-radius:8px;background:var(--bg-primary);border:1px solid var(--border-color);display:flex;justify-content:space-between;align-items:center;">
                <div>
                    <div style="font-size:0.72rem;font-weight:700;text-transform:uppercase;color:var(--text-secondary);">Ad creative insights</div>
                    <div style="font-size:0.86rem;font-weight:600;margin-top:2px;">Frequency</div>
                </div>
                <div style="font-size:1.2rem;font-weight:800;">${frequency}</div>
            </div>
            ${isZero ? `<div style="margin-top:12px;padding:10px 12px;border-radius:6px;background:var(--bg-primary);border:1px solid var(--border-color);font-size:0.78rem;color:var(--text-secondary);">ℹ️ <b>No delivery yet:</b> New campaigns take 15–30 minutes after going ACTIVE for Meta to start reporting impressions and spend.</div>` : ''}
        `;
    } catch (err) {
        if (bodyEl) bodyEl.innerHTML = `<div style="color:#ef4444;padding:1rem;text-align:center;">Failed to fetch insights: ${err.message}</div>`;
    }
}

async function deleteLiveCampaign(id, btn) {
    if (!id) return;
    let shouldProceed = true;
    try {
        if (typeof window.confirm === 'function') {
            shouldProceed = window.confirm('Are you sure you want to permanently delete this campaign from Meta Ads Manager? This cannot be undone.');
        }
    } catch (e) {
        shouldProceed = true;
    }
    if (!shouldProceed) return;

    if (btn) {
        btn.disabled = true;
        btn.innerText = 'Deleting...';
    }

    try {
        const safeId = encodeURIComponent(String(id).trim());
        const res = await fetch(`/api/ads/campaigns/${safeId}?live=1`, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
            await fetchAdCampaigns();
        } else {
            alert('Failed to delete Meta campaign: ' + (data.error || 'Unknown error'));
            if (btn) {
                btn.disabled = false;
                btn.innerText = '🗑️ Delete';
            }
        }
    } catch (e) {
        alert('Failed to delete Meta campaign: ' + e.message);
        if (btn) {
            btn.disabled = false;
            btn.innerText = '🗑️ Delete';
        }
    }
}

async function deleteCampaignDraft(id, btn) {
    if (!id) return;
    let shouldProceed = true;
    try {
        if (typeof window.confirm === 'function') {
            shouldProceed = window.confirm('Are you sure you want to delete this draft campaign? This cannot be undone.');
        }
    } catch (e) {
        shouldProceed = true;
    }
    if (!shouldProceed) return;

    if (btn) {
        btn.disabled = true;
        btn.innerText = 'Deleting...';
    }

    try {
        const safeId = encodeURIComponent(String(id).trim());
        const res = await fetch(`/api/ads/campaigns/${safeId}`, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
            await fetchAdCampaigns();
        } else {
            alert('Failed to delete draft: ' + (data.error || 'Unknown error'));
            if (btn) {
                btn.disabled = false;
                btn.innerText = '🗑️ Delete';
            }
        }
    } catch (e) {
        alert('Failed to delete draft: ' + e.message);
        if (btn) {
            btn.disabled = false;
            btn.innerText = '🗑️ Delete';
        }
    }
}

// Explicit Global Window Attachments for inline HTML event handlers
window.switchMainPanel = switchMainPanel;
window.toggleAdsPanel = toggleAdsPanel;
// --- Export Leads to Real Excel (.xlsx) with Perfect Formatting & Auto-Fit Column Widths ---
function closeExportExcelModal() {
    const modal = document.getElementById('export-excel-modal');
    if (modal) modal.style.display = 'none';
}

async function openExportExcelModal() {
    const modal = document.getElementById('export-excel-modal');
    const optionsEl = document.getElementById('export-excel-options');
    if (!modal || !optionsEl) return;

    optionsEl.innerHTML = `<div style="text-align:center;padding:1.5rem;color:var(--text-secondary);">Loading AI training profiles...</div>`;
    modal.style.display = 'flex';

    let profiles = [];
    try {
        const res = await fetch('/api/admin/ai-profiles');
        const data = await res.json();
        if (data.success && Array.isArray(data.profiles)) {
            profiles = data.profiles;
        }
    } catch (e) {
        profiles = aiProfilesCache || [];
    }

    let html = `
        <button onclick="exportLeadsToExcel('ALL', 'All Leads'); closeExportExcelModal();" style="width:100%;text-align:left;padding:12px 14px;border-radius:8px;border:1px solid var(--border-color);background:var(--bg-primary);color:var(--text-primary);font-weight:700;font-size:0.92rem;cursor:pointer;display:flex;justify-content:space-between;align-items:center;">
            <span>📊 All Leads</span>
            <span style="font-size:0.75rem;opacity:0.7;">${(allLeadsCache || []).length} leads</span>
        </button>
    `;

    profiles.forEach(p => {
        const safeId = String(p.id).replace(/'/g, "\\'");
        const safeName = String(p.name || p.id).replace(/'/g, "\\'");
        const count = (allLeadsCache || []).filter(l => doesLeadMatchProfile(l, p.id, p.name)).length;
        html += `
            <button onclick="exportLeadsToExcel('${safeId}', '${safeName}'); closeExportExcelModal();" style="width:100%;text-align:left;padding:12px 14px;border-radius:8px;border:1px solid var(--border-color);background:var(--bg-primary);color:var(--text-primary);font-weight:700;font-size:0.92rem;cursor:pointer;display:flex;justify-content:space-between;align-items:center;">
                <span>🧠 ${p.name}</span>
                <span style="font-size:0.75rem;opacity:0.7;">${count} leads</span>
            </button>
        `;
    });

    optionsEl.innerHTML = html;
}

function doesLeadMatchProfile(lead, profileId, profileName) {
    if (lead.ai_profile_id && lead.ai_profile_id === profileId) return true;
    const text = `${lead.service_required || ''} ${lead.requirements || ''} ${lead.ai_profile_name || ''}`.toLowerCase();
    if (profileId === 'autorickshaw_ads') {
        return /auto|rickshaw|lightboard|in-auto/.test(text);
    }
    if (profileId === 'website_development') {
        return /website|web dev|ecommerce|e-commerce|landing page/.test(text);
    }
    const keywords = String(profileName || profileId).toLowerCase().split(/[\s_-]+/).filter(w => w.length > 3);
    return keywords.some(kw => text.includes(kw));
}

function exportLeadsToExcel(filterType = 'ALL', filterLabel = 'Customer_Rankings') {
    if (!allLeadsCache || allLeadsCache.length === 0) {
        alert('No leads available to export.');
        return;
    }

    let filteredLeads = [...allLeadsCache];
    if (filterType !== 'ALL') {
        filteredLeads = filteredLeads.filter(l => doesLeadMatchProfile(l, filterType, filterLabel));
    }

    if (filteredLeads.length === 0) {
        alert(`No leads found for "${filterLabel}".`);
        return;
    }

    // Sort leads by ranking / score descending
    const sortedLeads = filteredLeads.sort((a, b) => getLeadScore(b) - getLeadScore(a));

    // Helper to format clean phone number without scientific notation (e.g. +91 94970 34866)
    const formatPhoneNumber = (raw) => {
        if (!raw) return 'N/A';
        const digits = String(raw).replace(/\D/g, '');
        if (digits.length === 12 && digits.startsWith('91')) {
            return `+91 ${digits.slice(2, 7)} ${digits.slice(7)}`;
        } else if (digits.length === 10) {
            return `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
        }
        return `+${digits}`;
    };

    const headers = [
        'Rank',
        'Lead Score',
        'Score Tier',
        'Customer Name',
        'Phone Number',
        'Business Type',
        'Service Required',
        'Call Status',
        'Budget',
        'Date Added'
    ];

    const dataRows = sortedLeads.map((lead, index) => {
        const rank = index + 1;
        const score = getLeadScore(lead);
        const meta = getScoreMeta(score);
        const tierLabel = isLeadSpam(lead) ? 'SPAM' : meta.fullLabel;
        const name = lead.customer_name || 'Unknown';
        const phone = formatPhoneNumber(lead.phone_number);
        const business = lead.business_type || 'N/A';
        const service = lead.service_required || 'N/A';
        const callStatus = lead.call_status || (lead.called === true ? 'CALLED' : 'NOT_CALLED');
        const budget = lead.budget || 'N/A';
        const dateAdded = lead.created_at ? new Date(lead.created_at).toLocaleString('en-IN', {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: true
        }) : 'N/A';

        return [
            rank,
            score,
            tierLabel,
            name,
            phone,
            business,
            service,
            callStatus,
            budget,
            dateAdded
        ];
    });

    const dateStr = new Date().toISOString().slice(0, 10);
    const brandSlug = String(appBrandName || 'CRM').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'CRM';
    const safePrefix = filterType === 'ALL'
        ? `${brandSlug}_All_Leads`
        : `${brandSlug}_${String(filterLabel || filterType).replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')}`;
    const fileName = `${safePrefix}_${dateStr}.xlsx`;

    // If XLSX library is loaded, generate a real formatted .xlsx workbook
    if (typeof XLSX !== 'undefined') {
        const worksheetData = [headers, ...dataRows];
        const ws = XLSX.utils.aoa_to_sheet(worksheetData);

        // Auto-fit column widths so no text or headers are cut off or squished
        const colWidths = headers.map((header, colIndex) => {
            let maxLen = header.length;
            dataRows.forEach(row => {
                const cellVal = row[colIndex] ? String(row[colIndex]) : '';
                if (cellVal.length > maxLen) {
                    maxLen = cellVal.length;
                }
            });
            // Add comfortable padding of 4 characters to each column
            return { wch: Math.max(maxLen + 4, 12) };
        });
        ws['!cols'] = colWidths;

        // Apply styles: Header styling + Highlight HOT leads in Red
        const range = XLSX.utils.decode_range(ws['!ref']);
        
        // 1. Style Header Row
        for (let C = range.s.c; C <= range.e.c; ++C) {
            const headerAddress = XLSX.utils.encode_cell({ r: 0, c: C });
            if (ws[headerAddress]) {
                ws[headerAddress].s = {
                    font: { bold: true, color: { rgb: "FFFFFF" } },
                    fill: { fgColor: { rgb: "1E293B" } }, // Dark navy header
                    alignment: { horizontal: "center", vertical: "center" }
                };
            }
        }

        // 2. Style Data Rows & Highlight High Score (75+) leads
        for (let R = range.s.r + 1; R <= range.e.r; ++R) {
            const rowIndex = R - 1; // index in dataRows
            const leadData = sortedLeads[rowIndex];
            const isHighScore = Boolean(leadData && getLeadScore(leadData) >= 75 && !isLeadSpam(leadData));

            // Ensure Phone Number column (index 4 / E) is explicitly treated as plain text strings
            const phoneCellAddress = XLSX.utils.encode_cell({ r: R, c: 4 });
            if (ws[phoneCellAddress]) {
                ws[phoneCellAddress].t = 's'; // Force type String
            }

            // Apply styling across the row
            for (let C = range.s.c; C <= range.e.c; ++C) {
                const cellAddress = XLSX.utils.encode_cell({ r: R, c: C });
                if (!ws[cellAddress]) continue;

                if (isHighScore) {
                    // Highlight High Score (75+) leads in clean emerald tint
                    ws[cellAddress].s = {
                        fill: { fgColor: { rgb: "DCFCE7" } },
                        font: { color: { rgb: "15803D" }, bold: (C === 1 || C === 2 || C === 3) },
                        border: {
                            top: { style: "thin", color: { rgb: "86EFAC" } },
                            bottom: { style: "thin", color: { rgb: "86EFAC" } },
                            left: { style: "thin", color: { rgb: "86EFAC" } },
                            right: { style: "thin", color: { rgb: "86EFAC" } }
                        }
                    };
                } else {
                    // Regular clean row borders
                    ws[cellAddress].s = {
                        border: {
                            top: { style: "thin", color: { rgb: "E2E8F0" } },
                            bottom: { style: "thin", color: { rgb: "E2E8F0" } }
                        }
                    };
                }
            }
        }

        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Customer Rankings');
        XLSX.writeFile(wb, fileName);
    } else {
        // Fallback to CSV if offline / CDN issue, using tab delimiter & text formatting
        const escapeCsv = (val) => {
            if (val === null || val === undefined) return '""';
            let str = String(val).replace(/"/g, '""');
            return `"${str}"`;
        };

        const csvRows = dataRows.map(row => row.map(escapeCsv).join(','));
        const csvContent = '\uFEFF' + [headers.map(escapeCsv).join(','), ...csvRows].join('\r\n');
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.setAttribute('href', url);
        const csvBrandSlug = String(appBrandName || 'CRM').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'CRM';
        link.setAttribute('download', `${csvBrandSlug}_Customer_Rankings_${dateStr}.csv`);
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
    }
}

// ============================================
// AI Training Studio Logic (Separate File Profiles)
// ============================================
let aiProfilesCache = [];
let currentActiveAiProfileId = null;

function toggleAiTrainingPanel() {
    const panel = document.getElementById('ai-training-panel');
    if (!panel) return;
    const isVisible = panel.style.display === 'flex';
    if (isVisible) {
        hideAiTrainingPanel();
    } else {
        showAiTrainingPanel();
    }
}

function showAiTrainingPanel() {
    switchMainPanel('ai-training');
    fetchAiProfiles();
}

function hideAiTrainingPanel() {
    if (currentLeadId) {
        switchMainPanel('detail');
    } else {
        switchMainPanel('empty');
    }
}

async function fetchAiProfiles() {
    try {
        const res = await fetch('/api/admin/ai-profiles');
        const data = await res.json();
        if (!data.success) throw new Error(data.error || 'Failed to load AI profiles');

        aiProfilesCache = data.profiles || [];
        currentActiveAiProfileId = data.activeProfileId || null;
        renderAiProfiles();

        // Load active profile (or first profile) into editor if editor is empty
        const idInput = document.getElementById('ai-prof-id');
        if (idInput && !idInput.value && aiProfilesCache.length > 0) {
            const target = aiProfilesCache.find(p => p.id === currentActiveAiProfileId) || aiProfilesCache[0];
            editAiProfile(target.id);
        }
    } catch (err) {
        console.error('Error fetching AI profiles:', err);
        const listEl = document.getElementById('ai-profiles-list');
        if (listEl) listEl.innerHTML = `<div style="color:#ef4444;font-size:0.85rem;">Error: ${err.message}</div>`;
    }
}

function renderAiProfiles() {
    const listEl = document.getElementById('ai-profiles-list');
    const bannerEl = document.getElementById('ai-active-status-banner');
    if (!listEl) return;

    const activeProf = aiProfilesCache.find(p => p.id === currentActiveAiProfileId);
    if (bannerEl) {
        if (activeProf) {
            bannerEl.innerHTML = `<span style="color:#10b981;font-weight:700;">🟢 Active AI: ${activeProf.name}</span> <span style="opacity:0.75;">(${activeProf.fileName})</span>`;
        } else {
            bannerEl.innerHTML = `<span style="color:#f59e0b;font-weight:700;">⏸️ All AI Training Profiles Paused</span> (AI auto-reply is paused)`;
        }
    }

    if (aiProfilesCache.length === 0) {
        listEl.innerHTML = `<div style="color:var(--text-secondary);font-size:0.85rem;">No saved training files yet. Click "+ New Training File" to create one.</div>`;
        return;
    }

    listEl.innerHTML = '';
    aiProfilesCache.forEach(p => {
        const isActive = p.id === currentActiveAiProfileId;
        const card = document.createElement('div');
        card.style.cssText = `
            padding: 12px;
            border-radius: 8px;
            border: 1.5px solid ${isActive ? '#10b981' : 'var(--border-color)'};
            background: ${isActive ? 'rgba(16, 185, 129, 0.08)' : 'var(--bg-primary)'};
        `;
        const safeId = String(p.id).replace(/'/g, "\\'");
        card.innerHTML = `
            <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
                <div>
                    <div style="font-weight:700;font-size:0.95rem;color:var(--text-primary);">${p.name}</div>
                    <div style="font-size:0.75rem;color:var(--text-secondary);margin-top:2px;">📄 File: <code>${p.fileName}</code>${Array.isArray(p.sampleImages) && p.sampleImages.length > 0 ? ` &nbsp;•&nbsp; 📷 ${p.sampleImages.length} photo${p.sampleImages.length === 1 ? '' : 's'}` : ''}</div>
                    ${p.description ? `<div style="font-size:0.78rem;color:var(--text-secondary);margin-top:4px;">${p.description}</div>` : ''}
                </div>
                <span style="font-size:0.72rem;font-weight:700;padding:3px 8px;border-radius:12px;white-space:nowrap;background:${isActive ? '#dcfce7' : '#fef3c7'};color:${isActive ? '#15803d' : '#b45309'};">
                    ${isActive ? '● ACTIVE' : '⏸ PAUSED'}
                </span>
            </div>
            <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;">
                ${isActive
                    ? `<button onclick="pauseAllAiProfiles()" style="background:#f59e0b;color:white;border:none;padding:5px 11px;border-radius:5px;cursor:pointer;font-size:0.78rem;font-weight:700;">⏸ Pause</button>`
                    : `<button onclick="activateAiProfile('${safeId}')" style="background:#10b981;color:white;border:none;padding:5px 11px;border-radius:5px;cursor:pointer;font-size:0.78rem;font-weight:700;">▶ Resume / Activate</button>`
                }
                <button onclick="editAiProfile('${safeId}')" style="background:#3b82f6;color:white;border:none;padding:5px 11px;border-radius:5px;cursor:pointer;font-size:0.78rem;font-weight:600;">✏️ Edit</button>
                <button onclick="deleteAiProfile('${safeId}')" style="background:transparent;color:#ef4444;border:1px solid #fca5a5;padding:5px 10px;border-radius:5px;cursor:pointer;font-size:0.78rem;font-weight:600;">🗑️ Delete</button>
            </div>
        `;
        listEl.appendChild(card);
    });
}

function getEditorSampleImages() {
    const el = document.getElementById('ai-prof-sample-images');
    if (!el || !el.value) return [];
    try {
        const parsed = JSON.parse(el.value);
        return Array.isArray(parsed) ? parsed.filter(Boolean) : [];
    } catch (e) {
        return [];
    }
}

function setEditorSampleImages(urls) {
    const clean = Array.isArray(urls) ? urls.filter(Boolean) : [];
    const el = document.getElementById('ai-prof-sample-images');
    if (el) el.value = JSON.stringify(clean);
    renderAiProfileSampleGallery();
}

function renderAiProfileSampleGallery() {
    const gallery = document.getElementById('ai-prof-sample-gallery');
    const countEl = document.getElementById('ai-prof-photos-count');
    const urls = getEditorSampleImages();

    if (countEl) {
        countEl.innerText = `${urls.length} ${urls.length === 1 ? 'photo' : 'photos'} added`;
    }
    if (!gallery) return;

    if (urls.length === 0) {
        gallery.innerHTML = '';
        return;
    }

    gallery.innerHTML = urls.map((url, idx) => `
        <div style="position: relative; width: 76px; height: 76px; border-radius: 8px; overflow: hidden; border: 1px solid var(--border-color); background: var(--bg-surface); flex-shrink: 0;">
            <img src="${escapeHtmlSafe(url)}" alt="Sample ${idx + 1}" style="width: 100%; height: 100%; object-fit: cover; display: block;">
            <button type="button" onclick="removeAiProfileSamplePhoto(${idx})" title="Remove photo" style="position: absolute; top: 3px; right: 3px; width: 20px; height: 20px; border-radius: 50%; border: none; background: rgba(239, 68, 68, 0.92); color: #ffffff; font-size: 0.7rem; font-weight: 700; cursor: pointer; display: flex; align-items: center; justify-content: center; line-height: 1;">✕</button>
        </div>
    `).join('');
}

async function uploadAiProfileSamplePhotos(event) {
    const input = event.target;
    const files = Array.from(input?.files || []);
    if (files.length === 0) return;

    const btn = document.getElementById('ai-prof-add-photos-btn');
    const statusEl = document.getElementById('ai-prof-photos-status');
    if (btn) {
        btn.disabled = true;
        btn.innerText = 'Uploading...';
    }
    if (statusEl) {
        statusEl.style.color = '#2563eb';
        statusEl.innerText = `Uploading ${files.length} photo${files.length === 1 ? '' : 's'}...`;
    }

    try {
        const formData = new FormData();
        files.forEach((f) => formData.append('photos', f));
        const res = await fetch('/api/admin/ai-profiles/upload-photos', {
            method: 'POST',
            body: formData
        });
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.error || 'Upload failed');

        const existing = getEditorSampleImages();
        const combined = [...existing, ...(data.urls || [])];
        setEditorSampleImages(combined);
        const checkbox = document.getElementById('ai-prof-photos');
        if (checkbox && combined.length > 0) checkbox.checked = true;

        if (statusEl) {
            statusEl.style.color = '#00a884';
            statusEl.innerText = `✓ Added ${data.urls.length} photo${data.urls.length === 1 ? '' : 's'} (click Save File to apply)`;
        }
    } catch (err) {
        console.error('Sample photo upload error:', err);
        if (statusEl) {
            statusEl.style.color = '#ef4444';
            statusEl.innerText = 'Upload failed: ' + err.message;
        }
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerText = '📷 Add Photos';
        }
        if (input) input.value = '';
    }
}

function removeAiProfileSamplePhoto(index) {
    const urls = getEditorSampleImages();
    urls.splice(index, 1);
    setEditorSampleImages(urls);
    const statusEl = document.getElementById('ai-prof-photos-status');
    if (statusEl) {
        statusEl.style.color = 'var(--text-secondary)';
        statusEl.innerText = 'Photo removed (click Save File to apply)';
    }
}

function editAiProfile(profileId) {
    const p = aiProfilesCache.find(item => item.id === profileId);
    if (!p) return;
    document.getElementById('ai-editor-title').innerText = `Editing: ${p.name} (${p.fileName})`;
    document.getElementById('ai-prof-id').value = p.id;
    document.getElementById('ai-prof-name').value = p.name || '';
    document.getElementById('ai-prof-business').value = p.businessName || '';
    document.getElementById('ai-prof-desc').value = p.description || '';
    document.getElementById('ai-prof-photos').checked = Boolean(p.sendSamplePhotos);
    setEditorSampleImages(p.sampleImages || []);
    const statusEl = document.getElementById('ai-prof-photos-status');
    if (statusEl) statusEl.innerText = '';
    document.getElementById('ai-prof-instructions').value = p.instructions || '';
}

function startNewAiProfile() {
    document.getElementById('ai-editor-title').innerText = 'Create New AI Training File';
    document.getElementById('ai-prof-id').value = '';
    document.getElementById('ai-prof-name').value = '';
    document.getElementById('ai-prof-business').value = '';
    document.getElementById('ai-prof-desc').value = '';
    document.getElementById('ai-prof-photos').checked = false;
    setEditorSampleImages([]);
    const statusEl = document.getElementById('ai-prof-photos-status');
    if (statusEl) statusEl.innerText = '';
    document.getElementById('ai-prof-instructions').value = `You are a real, skilled human sales consultant chatting on WhatsApp.
Keep messages short (1 to 3 sentences), friendly, and natural.
Match the customer's language (English or Malayalam/Manglish).
NO EMOJIS.

YOUR SERVICE / PRODUCT:
- Explain what we offer clearly.
- Ask what the customer needs before sharing pricing.

PRICING & CLOSING:
- Share pricing only when they ask.
- When they are ready to start, give a score of 75-100 (High Score).`;
}

async function generateAiTraining() {
    const detailsEl = document.getElementById('ai-gen-details');
    const photosEl = document.getElementById('ai-gen-photos');
    const btn = document.getElementById('ai-gen-btn');

    const companyDetails = (detailsEl?.value || '').trim();
    const files = photosEl?.files || [];

    if (!companyDetails && files.length === 0) {
        alert('Please enter your company details or upload at least one photo/brochure.');
        return;
    }

    if (btn) {
        btn.disabled = true;
        btn.innerText = '✨ Generating Training...';
    }

    try {
        const formData = new FormData();
        formData.append('companyDetails', companyDetails);
        for (let i = 0; i < files.length; i++) {
            formData.append('photos', files[i]);
        }

        const res = await fetch('/api/admin/ai-profiles/generate', {
            method: 'POST',
            body: formData
        });
        const data = await res.json();
        if (!data.success || !data.generated) {
            throw new Error(data.error || 'Failed to generate AI training');
        }

        const g = data.generated;
        const uploadedUrls = data.uploadedImageUrls || [];

        document.getElementById('ai-editor-title').innerText = `Generated: ${g.name} (Unsaved — Click Save)`;
        document.getElementById('ai-prof-id').value = '';
        document.getElementById('ai-prof-name').value = g.name || '';
        document.getElementById('ai-prof-business').value = g.businessName || '';
        document.getElementById('ai-prof-desc').value = g.description || '';
        document.getElementById('ai-prof-instructions').value = g.instructions || '';
        setEditorSampleImages(uploadedUrls);
        document.getElementById('ai-prof-photos').checked = uploadedUrls.length > 0;

        alert('AI training generated! Review it on the right and click "Save & Activate" to save it to its own file.');
    } catch (err) {
        alert('Generation failed: ' + err.message);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerText = '✨ Generate AI Training';
        }
    }
}

async function saveAiProfile(activate) {
    const id = document.getElementById('ai-prof-id').value.trim();
    const name = document.getElementById('ai-prof-name').value.trim();
    const businessName = document.getElementById('ai-prof-business').value.trim();
    const description = document.getElementById('ai-prof-desc').value.trim();
    const sendSamplePhotos = document.getElementById('ai-prof-photos').checked;
    const instructions = document.getElementById('ai-prof-instructions').value.trim();
    let sampleImages = undefined;
    try {
        const rawImgs = document.getElementById('ai-prof-sample-images').value;
        if (rawImgs) sampleImages = JSON.parse(rawImgs);
    } catch (e) {}

    if (!name || !instructions) {
        alert('Please enter both Profile Name and AI Training Instructions.');
        return;
    }

    try {
        const res = await fetch('/api/admin/ai-profiles', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, name, businessName, description, sendSamplePhotos, sampleImages, instructions, activate })
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || 'Failed to save profile');

        aiProfilesCache = data.profiles || [];
        currentActiveAiProfileId = data.activeProfileId || null;
        if (data.profile) {
            document.getElementById('ai-prof-id').value = data.profile.id;
            document.getElementById('ai-editor-title').innerText = `Editing: ${data.profile.name} (${data.profile.fileName})`;
        }
        renderAiProfiles();
        alert(activate ? `Saved to ${data.profile.fileName} and activated!` : `Saved to ${data.profile.fileName}!`);
    } catch (err) {
        alert('Save failed: ' + err.message);
    }
}

async function activateAiProfile(profileId) {
    try {
        const res = await fetch('/api/admin/ai-profiles/activate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ profileId })
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || 'Failed to activate profile');
        aiProfilesCache = data.profiles || [];
        currentActiveAiProfileId = data.activeProfileId || null;
        renderAiProfiles();
    } catch (err) {
        alert('Activation failed: ' + err.message);
    }
}

async function pauseAllAiProfiles() {
    try {
        const res = await fetch('/api/admin/ai-profiles/activate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ profileId: null })
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || 'Failed to pause AI');
        aiProfilesCache = data.profiles || [];
        currentActiveAiProfileId = null;
        renderAiProfiles();
    } catch (err) {
        alert('Pause failed: ' + err.message);
    }
}

async function deleteAiProfile(profileId) {
    if (!confirm('Delete this saved AI training file? This cannot be undone.')) return;
    try {
        const safeId = encodeURIComponent(profileId);
        const res = await fetch(`/api/admin/ai-profiles/${safeId}`, { method: 'DELETE' });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || 'Delete failed');
        aiProfilesCache = data.profiles || [];
        currentActiveAiProfileId = data.activeProfileId || null;
        if (document.getElementById('ai-prof-id').value === profileId) {
            startNewAiProfile();
        }
        renderAiProfiles();
    } catch (err) {
        alert('Delete failed: ' + err.message);
    }
}

window.toggleAiTrainingPanel = toggleAiTrainingPanel;
window.showAiTrainingPanel = showAiTrainingPanel;
window.hideAiTrainingPanel = hideAiTrainingPanel;
let aiTrainChatMode = 'test';
let aiTrainChatHistory = [];

function setAiTrainChatMode(mode) {
    aiTrainChatMode = mode === 'teach' ? 'teach' : 'test';
    const testBtn = document.getElementById('ai-chat-mode-test');
    const teachBtn = document.getElementById('ai-chat-mode-teach');
    const input = document.getElementById('ai-train-chat-input');
    if (testBtn) {
        testBtn.style.background = aiTrainChatMode === 'test' ? '#eff6ff' : 'transparent';
        testBtn.style.color = aiTrainChatMode === 'test' ? '#2563eb' : 'var(--text-secondary)';
    }
    if (teachBtn) {
        teachBtn.style.background = aiTrainChatMode === 'teach' ? '#f5f3ff' : 'transparent';
        teachBtn.style.color = aiTrainChatMode === 'teach' ? '#7c3aed' : 'var(--text-secondary)';
    }
    if (input) {
        input.placeholder = aiTrainChatMode === 'teach'
            ? 'Tell the AI a new rule (e.g. "Ask distributors for city and GST")...'
            : 'Type a sample customer message to test the AI reply...';
    }
}

function appendAiTrainChatBubble(role, text) {
    const box = document.getElementById('ai-train-chat-messages');
    if (!box) return;
    const bubble = document.createElement('div');
    const isUser = role === 'user';
    bubble.style.cssText = isUser
        ? 'align-self: flex-end; max-width: 85%; background: #2563eb; color: #ffffff; padding: 7px 11px; border-radius: 10px 10px 2px 10px; white-space: pre-wrap; line-height: 1.38;'
        : (role === 'system'
            ? 'align-self: center; max-width: 95%; background: rgba(16,185,129,0.12); color: #059669; border: 1px solid rgba(16,185,129,0.3); padding: 6px 10px; border-radius: 8px; font-weight: 600;'
            : 'align-self: flex-start; max-width: 85%; background: var(--bg-surface); color: var(--text-primary); border: 1px solid var(--border-color); padding: 7px 11px; border-radius: 10px 10px 10px 2px; white-space: pre-wrap; line-height: 1.38;');
    bubble.innerText = text;
    box.appendChild(bubble);
    box.scrollTop = box.scrollHeight;
}

async function sendAiTrainingChat() {
    const input = document.getElementById('ai-train-chat-input');
    const btn = document.getElementById('ai-train-chat-send-btn');
    if (!input) return;
    const msg = input.value.trim();
    if (!msg) return;

    const profileId = document.getElementById('ai-prof-id')?.value || '';
    const name = document.getElementById('ai-prof-name')?.value || 'AI Profile';
    const businessName = document.getElementById('ai-prof-business')?.value || name;
    const instructionsEl = document.getElementById('ai-prof-instructions');
    const instructions = instructionsEl?.value || '';

    appendAiTrainChatBubble('user', (aiTrainChatMode === 'teach' ? '🎓 Teach: ' : '') + msg);
    input.value = '';
    if (btn) {
        btn.disabled = true;
        btn.innerText = '...';
    }

    try {
        const res = await fetch('/api/admin/ai-profiles/chat-train', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                profileId,
                name,
                businessName,
                instructions,
                mode: aiTrainChatMode,
                message: msg,
                history: aiTrainChatHistory.slice(-8)
            })
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || 'Failed');

        if (aiTrainChatMode === 'teach') {
            if (instructionsEl && data.updatedInstructions) {
                instructionsEl.value = data.updatedInstructions;
            }
            appendAiTrainChatBubble('system', `✅ Learned & updated prompt: ${data.summary || 'Rule merged.'} (Click 💾 Save File to persist)`);
        } else {
            const reply = data.reply || '(empty reply)';
            aiTrainChatHistory.push({ role: 'user', text: msg }, { role: 'model', text: reply });
            appendAiTrainChatBubble('ai', reply);
        }
    } catch (err) {
        appendAiTrainChatBubble('system', '⚠️ Error: ' + err.message);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerText = 'Send';
        }
    }
}

window.editAiProfile = editAiProfile;
window.setAiTrainChatMode = setAiTrainChatMode;
window.sendAiTrainingChat = sendAiTrainingChat;
window.startNewAiProfile = startNewAiProfile;
window.generateAiTraining = generateAiTraining;
window.saveAiProfile = saveAiProfile;
window.activateAiProfile = activateAiProfile;
window.pauseAllAiProfiles = pauseAllAiProfiles;
window.deleteAiProfile = deleteAiProfile;
let selectedInterestsList = [];
let interestSearchTimer = null;

function formatTargetingTypeLabel(rawType) {
    const t = String(rawType || 'interests').toLowerCase();
    if (t === 'work_positions') return 'JOB TITLE';
    if (t === 'industries') return 'INDUSTRY';
    if (t === 'work_employers') return 'EMPLOYER';
    if (t === 'education_majors' || t === 'education_schools' || t === 'education_statuses') return 'EDUCATION';
    if (t === 'behaviors') return 'BEHAVIOUR';
    if (t === 'life_events' || t === 'family_statuses' || t === 'relationship_statuses') return 'DEMOGRAPHICS';
    return 'INTEREST';
}

function renderSelectedInterests() {
    const chipsEl = document.getElementById('selected-interests-chips');
    const hiddenEl = document.getElementById('camp-interests');
    if (hiddenEl) {
        hiddenEl.value = selectedInterestsList.map(i => i.name).join(', ');
    }
    if (!chipsEl) return;
    chipsEl.innerHTML = '';
    selectedInterestsList.forEach(item => {
        const chip = document.createElement('div');
        const pathLabel = Array.isArray(item.path) && item.path.length > 0 ? item.path.join(' > ') : '';
        chip.style.cssText = 'display:inline-flex;flex-direction:column;gap:1px;background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;padding:5px 10px;border-radius:10px;font-size:0.78rem;font-weight:600;max-width:100%;';
        chip.innerHTML = `
            ${pathLabel ? `<span style="font-size:0.65rem;color:#2563eb;font-weight:500;">${escapeHtmlSafe(pathLabel)}</span>` : ''}
            <span style="display:inline-flex;align-items:center;gap:6px;">
                <span>${escapeHtmlSafe(item.name)}</span>
                <button type="button" onclick="removeSelectedInterest('${String(item.id).replace(/'/g, "\\'")}')" style="background:none;border:none;color:#1d4ed8;cursor:pointer;font-weight:700;font-size:0.9rem;padding:0;line-height:1;">×</button>
            </span>
        `;
        chipsEl.appendChild(chip);
    });
}

function addSelectedInterest(id, name, type = 'interests', pathEncoded = '') {
    let path = [];
    if (pathEncoded) {
        try { path = JSON.parse(decodeURIComponent(pathEncoded)); } catch (_) {}
    }
    if (!selectedInterestsList.some(i => String(i.id) === String(id))) {
        selectedInterestsList.push({ id, name, type, path });
        renderSelectedInterests();
    }
    const input = document.getElementById('camp-interest-search');
    const dropdown = document.getElementById('interest-suggestions-dropdown');
    if (input) input.value = '';
    if (dropdown) dropdown.style.display = 'none';
}

function removeSelectedInterest(id) {
    selectedInterestsList = selectedInterestsList.filter(i => String(i.id) !== String(id));
    renderSelectedInterests();
}

function renderDetailedTargetingDropdown(items, emptyMsg) {
    const dropdown = document.getElementById('interest-suggestions-dropdown');
    if (!dropdown) return;
    if (!Array.isArray(items) || items.length === 0) {
        dropdown.innerHTML = `<div style="padding:10px 12px;font-size:0.8rem;color:var(--text-secondary);">${emptyMsg || 'No targeting options found.'}</div>`;
        dropdown.style.display = 'block';
        return;
    }
    dropdown.innerHTML = items.slice(0, 25).map(item => {
        const safeId = String(item.id).replace(/'/g, "\\'");
        const safeName = String(item.name || '').replace(/'/g, "\\'");
        const safeType = String(item.type || 'interests').replace(/'/g, "\\'");
        const pathArr = Array.isArray(item.path) ? item.path : [];
        const pathEnc = encodeURIComponent(JSON.stringify(pathArr));
        const pathStr = pathArr.length > 0 ? pathArr.join(' > ') : '';
        const typeBadge = formatTargetingTypeLabel(item.type);
        const sizeText = item.audience_size_upper_bound
            ? `~${Number(item.audience_size_upper_bound).toLocaleString()}`
            : (item.audience_size ? `~${Number(item.audience_size).toLocaleString()}` : '');
        return `<div onclick="addSelectedInterest('${safeId}', '${safeName}', '${safeType}', '${pathEnc}')" style="padding:8px 12px;cursor:pointer;border-bottom:1px solid var(--border-color);display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:0.84rem;" onmouseover="this.style.background='var(--bg-primary)'" onmouseout="this.style.background='transparent'">
            <div style="min-width:0;">
                ${pathStr ? `<div style="font-size:0.68rem;color:#2563eb;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtmlSafe(pathStr)}</div>` : ''}
                <div style="font-weight:700;color:var(--text-primary);">${escapeHtmlSafe(item.name)}</div>
            </div>
            <div style="display:flex;flex-direction:column;align-items:flex-end;gap:2px;flex-shrink:0;">
                <span style="font-size:0.65rem;font-weight:800;padding:1px 6px;border-radius:4px;background:rgba(37,99,235,0.12);color:#2563eb;">${typeBadge}</span>
                ${sizeText ? `<span style="font-size:0.68rem;color:var(--text-secondary);">${sizeText}</span>` : ''}
            </div>
        </div>`;
    }).join('');
    dropdown.style.display = 'block';
}

async function browseMetaTargeting() {
    const dropdown = document.getElementById('interest-suggestions-dropdown');
    if (dropdown) {
        dropdown.innerHTML = `<div style="padding:10px 12px;font-size:0.8rem;color:var(--text-secondary);">Loading Meta Demographics, Interests &amp; Behaviours...</div>`;
        dropdown.style.display = 'block';
    }
    try {
        const accId = (connectedAdAccounts && connectedAdAccounts[0]?.id) ? connectedAdAccounts[0].id : '';
        const res = await fetch(`/api/ads/targeting/browse?adAccountId=${encodeURIComponent(accId)}`);
        const data = await res.json();
        renderDetailedTargetingDropdown(data.data || [], 'No browsable targeting categories returned by Meta.');
    } catch (err) {
        if (dropdown) dropdown.innerHTML = `<div style="padding:10px 12px;font-size:0.8rem;color:#ef4444;">Failed to load Meta targeting categories.</div>`;
    }
}

(function initInterestAutocomplete() {
    const setup = () => {
        const input = document.getElementById('camp-interest-search');
        const dropdown = document.getElementById('interest-suggestions-dropdown');
        if (!input || !dropdown) return;

        input.addEventListener('input', () => {
            const q = input.value.trim();
            clearTimeout(interestSearchTimer);
            if (q.length < 2) {
                dropdown.style.display = 'none';
                return;
            }
            interestSearchTimer = setTimeout(async () => {
                try {
                    const accId = (connectedAdAccounts && connectedAdAccounts[0]?.id) ? connectedAdAccounts[0].id : '';
                    const res = await fetch(`/api/ads/targeting/search?type=detailed&q=${encodeURIComponent(q)}&adAccountId=${encodeURIComponent(accId)}`);
                    const data = await res.json();
                    renderDetailedTargetingDropdown(data.data || [], `No demographics, interests or behaviours found for "${escapeHtmlSafe(q)}"`);
                } catch (err) {
                    dropdown.style.display = 'none';
                }
            }, 300);
        });

        document.addEventListener('click', (e) => {
            if (!e.target.closest('#camp-interest-search') && !e.target.closest('#camp-targeting-browse-btn') && !e.target.closest('#interest-suggestions-dropdown')) {
                dropdown.style.display = 'none';
            }
        });
    };
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', setup);
    } else {
        setup();
    }
})();

window.focusLocationOnMap = focusLocationOnMap;
window.removeLocationChip = removeLocationChip;
window.addSelectedInterest = addSelectedInterest;
window.removeSelectedInterest = removeSelectedInterest;
window.browseMetaTargeting = browseMetaTargeting;
async function setLeadCallStatus(status) {
    const dropdown = document.getElementById('chat-menu-dropdown');
    if (dropdown) dropdown.style.display = 'none';
    if (!currentLeadId) return;

    const currentLead = allLeadsCache.find(l => l.id === currentLeadId);
    try {
        const response = await fetch(`/api/admin/leads/${currentLeadId}/called`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ call_status: status })
        });
        const resData = await response.json();
        if (resData.success) {
            if (currentLead) {
                currentLead.called = resData.called;
                currentLead.call_status = resData.call_status;
                currentLead.called_at = resData.called ? new Date().toISOString() : null;
            }
            renderLeads();
            renderCrmPanel();
            const detailBadges = document.getElementById('detail-badges');
            if (detailBadges && currentLead) {
                detailBadges.innerHTML = formatDetailHeaderBadges(currentLead);
            }
            updateMenuCalledState(resData.called);
        }
    } catch (err) {
        console.error('Error setting call status:', err);
    }
}

function onLeadSearchInput(val) {
    currentSearchQuery = (val || '').trim();
    const clearBtn = document.getElementById('lead-search-clear');
    if (clearBtn) clearBtn.style.display = currentSearchQuery ? 'flex' : 'none';
    renderLeads();
}

function clearLeadSearch() {
    currentSearchQuery = '';
    const input = document.getElementById('lead-search-input');
    const clearBtn = document.getElementById('lead-search-clear');
    if (input) input.value = '';
    if (clearBtn) clearBtn.style.display = 'none';
    renderLeads();
}

// iPhone-style: hide search bar when scrolling down, show when at top
(function initLeadSearchScroll() {
    const setup = () => {
        const listEl = document.getElementById('leads-list');
        const wrapper = document.getElementById('lead-search-wrapper');
        if (!listEl || !wrapper) return;
        listEl.addEventListener('scroll', () => {
            if (currentSearchQuery) return; // keep visible while searching
            if (listEl.scrollTop > 15) {
                wrapper.style.maxHeight = '0px';
                wrapper.style.opacity = '0';
                wrapper.style.paddingTop = '0px';
                wrapper.style.paddingBottom = '0px';
                wrapper.style.borderBottomWidth = '0px';
            } else {
                wrapper.style.maxHeight = '60px';
                wrapper.style.opacity = '1';
                wrapper.style.paddingTop = '8px';
                wrapper.style.paddingBottom = '8px';
                wrapper.style.borderBottomWidth = '1px';
            }
        }, { passive: true });
    };
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', setup);
    } else {
        setup();
    }
})();

// ============================================
// Settings Modal: Chat Wallpaper, Meta Profile, System Alerts
// ============================================
let draftWallpaper = { color: 'default', image: '', showDoodle: true };

function hexToRgba(hex, alpha) {
    const clean = String(hex || '').replace('#', '').trim();
    if (clean.length === 3) {
        const r = parseInt(clean[0] + clean[0], 16);
        const g = parseInt(clean[1] + clean[1], 16);
        const b = parseInt(clean[2] + clean[2], 16);
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
    if (clean.length === 6) {
        const r = parseInt(clean.slice(0, 2), 16);
        const g = parseInt(clean.slice(2, 4), 16);
        const b = parseInt(clean.slice(4, 6), 16);
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
    return `rgba(239, 234, 226, ${alpha})`;
}

function getWallpaperStyles(wp) {
    const isDark = document.body.classList.contains('dark-mode');
    if (wp.image) {
        return {
            bgColor: isDark ? '#0b141a' : '#efeae2',
            bgImage: `url('${wp.image}')`,
            bgSize: 'cover',
            bgRepeat: 'no-repeat',
            bgPos: 'center'
        };
    }
    const resolvedHex = (wp.color && wp.color !== 'default')
        ? wp.color
        : (isDark ? '#0b141a' : '#efeae2');

    if (wp.showDoodle) {
        // Soft authentic WhatsApp doodle blended gently through the chosen color
        const overlayTint = hexToRgba(resolvedHex, isDark || resolvedHex.startsWith('#0') || resolvedHex.startsWith('#1') ? 0.90 : 0.85);
        return {
            bgColor: resolvedHex,
            bgImage: `linear-gradient(${overlayTint}, ${overlayTint}), url('/images/bg-chat-room.png')`,
            bgSize: '360px auto',
            bgRepeat: 'repeat',
            bgPos: 'top left'
        };
    }

    return {
        bgColor: resolvedHex,
        bgImage: 'none',
        bgSize: 'auto',
        bgRepeat: 'no-repeat',
        bgPos: 'center'
    };
}

function applyWallpaperStylesToElement(el, wp) {
    if (!el) return;
    const s = getWallpaperStyles(wp);
    el.style.setProperty('background-color', s.bgColor, 'important');
    el.style.setProperty('background-image', s.bgImage, 'important');
    el.style.setProperty('background-size', s.bgSize, 'important');
    el.style.setProperty('background-repeat', s.bgRepeat, 'important');
    el.style.setProperty('background-position', s.bgPos, 'important');
}

function loadSavedWallpaper() {
    try {
        const raw = localStorage.getItem('wa_chat_wallpaper');
        if (raw) {
            const parsed = JSON.parse(raw);
            draftWallpaper = {
                color: parsed.color || 'default',
                image: parsed.image || '',
                showDoodle: parsed.showDoodle !== false
            };
        }
    } catch (e) {}
    applyWallpaperToChat(draftWallpaper);
}

function applyWallpaperToChat(wp) {
    const chatWin = document.getElementById('chat-window');
    if (!chatWin) return;
    applyWallpaperStylesToElement(chatWin, wp || draftWallpaper);
}

function updateSelectedColorRing() {
    const grid = document.getElementById('wp-color-grid');
    if (!grid) return;
    grid.querySelectorAll('button[data-wp-color]').forEach(btn => {
        const isSelected = !draftWallpaper.image && btn.getAttribute('data-wp-color') === draftWallpaper.color;
        btn.style.borderColor = isSelected ? '#00a884' : 'var(--border-color)';
        btn.style.boxShadow = isSelected ? '0 0 0 2px rgba(0, 168, 132, 0.35)' : 'none';
    });
    const customPicker = document.getElementById('wp-custom-color');
    if (customPicker && draftWallpaper.color && draftWallpaper.color.startsWith('#')) {
        customPicker.value = draftWallpaper.color;
    }
}

function previewWallpaperChanges() {
    const toggle = document.getElementById('wp-doodle-toggle');
    if (toggle) draftWallpaper.showDoodle = toggle.checked;
    const box = document.getElementById('wp-preview-box');
    applyWallpaperStylesToElement(box, draftWallpaper);
    // Live-preview directly on the chat window behind the modal too!
    applyWallpaperToChat(draftWallpaper);
    updateSelectedColorRing();
}

function selectWallpaperColor(color) {
    draftWallpaper.color = color;
    draftWallpaper.image = '';
    const fileInput = document.getElementById('wp-file-input');
    if (fileInput) fileInput.value = '';
    previewWallpaperChanges();
}

function clearWallpaperImage() {
    draftWallpaper.image = '';
    const fileInput = document.getElementById('wp-file-input');
    if (fileInput) fileInput.value = '';
    previewWallpaperChanges();
}

function handleWallpaperUpload(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
            const canvas = document.createElement('canvas');
            const maxW = 1080;
            const scale = img.width > maxW ? maxW / img.width : 1;
            canvas.width = Math.round(img.width * scale);
            canvas.height = Math.round(img.height * scale);
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            draftWallpaper.image = canvas.toDataURL('image/jpeg', 0.78);
            previewWallpaperChanges();
        };
        img.src = e.target.result;
    };
    reader.readAsDataURL(file);
}

function saveWallpaperSettings() {
    const toggle = document.getElementById('wp-doodle-toggle');
    if (toggle) draftWallpaper.showDoodle = toggle.checked;
    const statusEl = document.getElementById('wp-save-status');
    try {
        localStorage.setItem('wa_chat_wallpaper', JSON.stringify(draftWallpaper));
    } catch (e) {
        if (statusEl) {
            statusEl.style.color = '#ef4444';
            statusEl.innerText = 'Image is too large for browser storage. Try a smaller photo.';
        }
        return;
    }
    applyWallpaperToChat(draftWallpaper);
    if (statusEl) {
        statusEl.style.color = '#00a884';
        statusEl.innerText = '✅ Chat wallpaper applied!';
    }
    setTimeout(() => {
        closeSettingsModal();
        if (statusEl) statusEl.innerText = '';
    }, 350);
}

function resetWallpaperToDefault() {
    draftWallpaper = { color: 'default', image: '', showDoodle: true };
    try { localStorage.removeItem('wa_chat_wallpaper'); } catch (e) {}
    const toggle = document.getElementById('wp-doodle-toggle');
    if (toggle) toggle.checked = true;
    const fileInput = document.getElementById('wp-file-input');
    if (fileInput) fileInput.value = '';
    previewWallpaperChanges();
    applyWallpaperToChat(draftWallpaper);
    const statusEl = document.getElementById('wp-save-status');
    if (statusEl) {
        statusEl.style.color = '#00a884';
        statusEl.innerText = '✓ Reset to default WhatsApp wallpaper.';
    }
}

function openSettingsModal(initialTab = 'wallpaper') {
    const modal = document.getElementById('settings-modal');
    if (!modal) return;
    // Reload saved wallpaper so cancelling without clicking Apply restores saved state
    loadSavedWallpaper();
    modal.style.display = 'flex';
    const toggle = document.getElementById('wp-doodle-toggle');
    if (toggle) toggle.checked = draftWallpaper.showDoodle;
    const statusEl = document.getElementById('wp-save-status');
    if (statusEl) statusEl.innerText = '';
    previewWallpaperChanges();
    switchSettingsTab(initialTab);
}

function closeSettingsModal() {
    const modal = document.getElementById('settings-modal');
    if (modal) modal.style.display = 'none';
    // Restore persisted wallpaper if user previewed but closed without saving
    loadSavedWallpaper();
}

function switchSettingsTab(tab) {
    ['wallpaper', 'meta', 'alerts', 'security'].forEach(t => {
        const btn = document.getElementById(`set-tab-${t}`);
        const pane = document.getElementById(`set-pane-${t}`);
        if (btn) btn.classList.toggle('active', t === tab);
        if (pane) pane.style.display = t === tab ? 'block' : 'none';
    });
    if (tab === 'meta') loadMetaBusinessProfile();
    if (tab === 'alerts') loadAlertSettings();
    if (tab === 'security') loadSecuritySettings();
}

function applyMetaProfileToForm(p, phoneInfo) {
    if (p) {
        const dpEl = document.getElementById('meta-prof-dp');
        if (dpEl && p.profile_picture_url) dpEl.src = p.profile_picture_url;
        document.getElementById('meta-prof-about').value = p.about || '';
        document.getElementById('meta-prof-desc').value = p.description || '';
        document.getElementById('meta-prof-address').value = p.address || '';
        document.getElementById('meta-prof-email').value = p.email || '';
        document.getElementById('meta-prof-website').value = (Array.isArray(p.websites) && p.websites[0]) ? p.websites[0] : '';
        const web2 = document.getElementById('meta-prof-website2');
        if (web2) web2.value = (Array.isArray(p.websites) && p.websites[1]) ? p.websites[1] : '';
        if (p.vertical) {
            const sel = document.getElementById('meta-prof-vertical');
            if (sel && Array.from(sel.options).some(o => o.value === p.vertical)) {
                sel.value = p.vertical;
            }
        }
    }
    if (phoneInfo) {
        const nameEl = document.getElementById('meta-prof-name');
        const phoneEl = document.getElementById('meta-prof-phone');
        const badgesEl = document.getElementById('meta-prof-badges');
        if (nameEl) nameEl.innerText = phoneInfo.verified_name || 'WhatsApp Business';
        if (phoneEl) phoneEl.innerText = phoneInfo.display_phone_number || '';
        if (badgesEl) {
            const status = phoneInfo.status || '';
            const quality = phoneInfo.quality_rating || '';
            badgesEl.innerHTML = [
                status ? `<span style="font-size:0.68rem;font-weight:700;padding:2px 7px;border-radius:999px;background:rgba(0,168,132,0.15);color:#00a884;">● ${status}</span>` : '',
                quality ? `<span style="font-size:0.68rem;font-weight:700;padding:2px 7px;border-radius:999px;background:rgba(34,197,94,0.15);color:#16a34a;">Quality: ${quality}</span>` : ''
            ].filter(Boolean).join('');
        }
    }
}

async function loadMetaBusinessProfile() {
    const statusEl = document.getElementById('meta-profile-status');
    if (statusEl) statusEl.innerText = 'Loading live WhatsApp Business Profile from Meta...';
    try {
        const res = await fetch('/api/admin/meta-profile');
        const data = await res.json();
        if (!data.success) throw new Error(data.error || 'Failed to load Meta profile');
        applyMetaProfileToForm(data.profile || {}, data.phoneInfo || {});
        if (statusEl) statusEl.innerHTML = '<span style="color:#00a884;font-weight:600;">✓ Live profile loaded directly from Meta WhatsApp.</span>';
    } catch (err) {
        if (statusEl) statusEl.innerHTML = `<span style="color:#ef4444;">Error loading Meta profile: ${err.message}</span>`;
    }
}

const metaDpCropState = {
    img: null,
    stageSize: 260,
    baseScale: 1,
    zoom: 1,
    offsetX: 0,
    offsetY: 0,
    bgColor: '#000000',
    dragging: false,
    lastX: 0,
    lastY: 0,
    listenersBound: false
};

function bindMetaDpStageListeners() {
    if (metaDpCropState.listenersBound) return;
    const stage = document.getElementById('dp-crop-stage');
    if (!stage) return;
    metaDpCropState.listenersBound = true;

    stage.addEventListener('pointerdown', (e) => {
        if (!metaDpCropState.img) return;
        metaDpCropState.dragging = true;
        metaDpCropState.lastX = e.clientX;
        metaDpCropState.lastY = e.clientY;
        stage.style.cursor = 'grabbing';
        if (stage.setPointerCapture) {
            try { stage.setPointerCapture(e.pointerId); } catch (_) {}
        }
    });

    stage.addEventListener('pointermove', (e) => {
        if (!metaDpCropState.dragging) return;
        const dx = e.clientX - metaDpCropState.lastX;
        const dy = e.clientY - metaDpCropState.lastY;
        metaDpCropState.lastX = e.clientX;
        metaDpCropState.lastY = e.clientY;
        metaDpCropState.offsetX += dx;
        metaDpCropState.offsetY += dy;
        renderMetaDpCanvas();
    });

    const stopDrag = (e) => {
        if (!metaDpCropState.dragging) return;
        metaDpCropState.dragging = false;
        stage.style.cursor = 'grab';
        if (e && stage.releasePointerCapture) {
            try { stage.releasePointerCapture(e.pointerId); } catch (_) {}
        }
    };
    stage.addEventListener('pointerup', stopDrag);
    stage.addEventListener('pointercancel', stopDrag);

    stage.addEventListener('wheel', (e) => {
        if (!metaDpCropState.img) return;
        e.preventDefault();
        const nextZoom = Math.max(0.3, Math.min(3, metaDpCropState.zoom + (e.deltaY < 0 ? 0.08 : -0.08)));
        metaDpCropState.zoom = Number(nextZoom.toFixed(2));
        const slider = document.getElementById('dp-crop-zoom');
        if (slider) slider.value = String(metaDpCropState.zoom);
        renderMetaDpCanvas();
    }, { passive: false });
}

function renderMetaDpCanvas() {
    const canvas = document.getElementById('dp-crop-canvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const size = metaDpCropState.stageSize;

    ctx.fillStyle = metaDpCropState.bgColor || '#000000';
    ctx.fillRect(0, 0, size, size);

    const img = metaDpCropState.img;
    if (!img) return;

    const scale = metaDpCropState.baseScale * metaDpCropState.zoom;
    const drawW = img.width * scale;
    const drawH = img.height * scale;
    const x = (size - drawW) / 2 + metaDpCropState.offsetX;
    const y = (size - drawH) / 2 + metaDpCropState.offsetY;
    ctx.drawImage(img, x, y, drawW, drawH);
}

function setMetaDpBg(color) {
    metaDpCropState.bgColor = color || '#000000';
    const stage = document.getElementById('dp-crop-stage');
    if (stage) stage.style.background = metaDpCropState.bgColor;
    const customInput = document.getElementById('dp-crop-custom-bg');
    if (customInput && /^#[0-9a-f]{6}$/i.test(metaDpCropState.bgColor)) {
        customInput.value = metaDpCropState.bgColor;
    }
    document.querySelectorAll('.dp-bg-swatch').forEach((btn) => {
        const isMatch = (btn.dataset.color || '').toLowerCase() === metaDpCropState.bgColor.toLowerCase();
        btn.style.border = isMatch ? '2px solid #00a884' : '2px solid var(--border-color)';
    });
    renderMetaDpCanvas();
}

function updateMetaDpZoom(val) {
    metaDpCropState.zoom = Math.max(0.3, Math.min(3, Number(val) || 1));
    renderMetaDpCanvas();
}

function fitMetaDpToCircle() {
    metaDpCropState.zoom = 0.85;
    metaDpCropState.offsetX = 0;
    metaDpCropState.offsetY = 0;
    const slider = document.getElementById('dp-crop-zoom');
    if (slider) slider.value = String(metaDpCropState.zoom);
    renderMetaDpCanvas();
}

function fillMetaDpCircle() {
    const img = metaDpCropState.img;
    if (!img) return;
    const coverZoom = Math.max(img.width, img.height) / Math.max(1, Math.min(img.width, img.height));
    metaDpCropState.zoom = Math.min(3, Number(coverZoom.toFixed(2)));
    metaDpCropState.offsetX = 0;
    metaDpCropState.offsetY = 0;
    const slider = document.getElementById('dp-crop-zoom');
    if (slider) slider.value = String(metaDpCropState.zoom);
    renderMetaDpCanvas();
}

function openMetaDpCropper(event) {
    const file = event?.target?.files && event.target.files[0];
    if (!file) return;
    event.target.value = '';

    const reader = new FileReader();
    reader.onload = () => {
        const img = new Image();
        img.onload = () => {
            metaDpCropState.img = img;
            metaDpCropState.baseScale = Math.min(
                metaDpCropState.stageSize / Math.max(1, img.width),
                metaDpCropState.stageSize / Math.max(1, img.height)
            );
            metaDpCropState.zoom = 0.9;
            metaDpCropState.offsetX = 0;
            metaDpCropState.offsetY = 0;

            const slider = document.getElementById('dp-crop-zoom');
            if (slider) slider.value = String(metaDpCropState.zoom);

            bindMetaDpStageListeners();
            setMetaDpBg(metaDpCropState.bgColor || '#000000');

            const modal = document.getElementById('dp-crop-modal');
            if (modal) modal.style.display = 'flex';
            renderMetaDpCanvas();
        };
        img.onerror = () => alert('Could not load selected image. Please choose a valid JPG or PNG.');
        img.src = reader.result;
    };
    reader.readAsDataURL(file);
}

function closeMetaDpCropper() {
    const modal = document.getElementById('dp-crop-modal');
    if (modal) modal.style.display = 'none';
    metaDpCropState.img = null;
}

async function confirmAndUploadMetaDp() {
    const img = metaDpCropState.img;
    if (!img) return;
    const saveBtn = document.getElementById('dp-crop-save-btn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.innerText = 'Saving...'; }

    try {
        const outSize = 640;
        const ratio = outSize / metaDpCropState.stageSize;
        const outCanvas = document.createElement('canvas');
        outCanvas.width = outSize;
        outCanvas.height = outSize;
        const ctx = outCanvas.getContext('2d');

        // Always paint solid background so transparent logos never turn white-on-white
        ctx.fillStyle = metaDpCropState.bgColor || '#000000';
        ctx.fillRect(0, 0, outSize, outSize);

        const scale = metaDpCropState.baseScale * metaDpCropState.zoom * ratio;
        const drawW = img.width * scale;
        const drawH = img.height * scale;
        const x = (outSize - drawW) / 2 + metaDpCropState.offsetX * ratio;
        const y = (outSize - drawH) / 2 + metaDpCropState.offsetY * ratio;
        ctx.drawImage(img, x, y, drawW, drawH);

        const localPreviewUrl = outCanvas.toDataURL('image/jpeg', 0.92);
        const blob = await new Promise((resolve) => outCanvas.toBlob(resolve, 'image/jpeg', 0.92));
        if (!blob) throw new Error('Failed to render cropped image.');

        await uploadMetaProfilePhotoFile(blob, 'whatsapp-dp.jpg', localPreviewUrl);
        closeMetaDpCropper();
    } catch (err) {
        alert('Photo upload failed: ' + err.message);
    } finally {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.innerText = '✅ Save DP'; }
    }
}

async function uploadMetaProfilePhotoFile(fileOrBlob, filename = 'whatsapp-dp.jpg', localPreviewUrl = '') {
    const btn = document.getElementById('meta-prof-dp-btn');
    const statusEl = document.getElementById('meta-profile-status');
    if (btn) { btn.disabled = true; btn.innerText = 'Uploading...'; }
    if (statusEl) statusEl.innerHTML = '<span style="color:#0284c7;font-weight:600;">Uploading adjusted Business Profile Photo directly to Meta...</span>';

    try {
        const formData = new FormData();
        formData.append('photo', fileOrBlob, filename);
        const res = await fetch('/api/admin/meta-profile/photo', {
            method: 'POST',
            body: formData
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || 'Meta photo upload failed');
        const dpEl = document.getElementById('meta-prof-dp');
        if (dpEl) {
            dpEl.src = localPreviewUrl || data.profile_picture_url;
        }
        if (statusEl) statusEl.innerHTML = '<span style="color:#00a884;font-weight:700;">✅ Profile photo updated directly on Meta WhatsApp!</span>';
    } catch (err) {
        if (statusEl) statusEl.innerHTML = `<span style="color:#ef4444;">Photo upload failed: ${err.message}</span>`;
        throw err;
    } finally {
        if (btn) { btn.disabled = false; btn.innerText = '📷 Change DP'; }
    }
}

async function uploadMetaProfilePhoto(event) {
    openMetaDpCropper(event);
}

async function saveMetaBusinessProfile() {
    const btn = document.getElementById('meta-prof-save-btn');
    const statusEl = document.getElementById('meta-profile-status');
    if (btn) { btn.disabled = true; btn.innerText = 'Saving to Meta...'; }
    try {
        const web1 = document.getElementById('meta-prof-website').value.trim();
        const web2 = (document.getElementById('meta-prof-website2')?.value || '').trim();
        const websites = [web1, web2].filter(Boolean);
        const payload = {
            about: document.getElementById('meta-prof-about').value.trim(),
            description: document.getElementById('meta-prof-desc').value.trim(),
            address: document.getElementById('meta-prof-address').value.trim(),
            email: document.getElementById('meta-prof-email').value.trim(),
            vertical: document.getElementById('meta-prof-vertical').value,
            websites
        };
        const res = await fetch('/api/admin/meta-profile', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || 'Meta update failed');
        if (data.profile) applyMetaProfileToForm(data.profile, null);
        if (statusEl) statusEl.innerHTML = '<span style="color:#00a884;font-weight:700;">✅ Saved & verified directly on Meta WhatsApp!</span>';
    } catch (err) {
        if (statusEl) statusEl.innerHTML = `<span style="color:#ef4444;">Failed: ${err.message}</span>`;
        alert('Meta update failed: ' + err.message);
    } finally {
        if (btn) { btn.disabled = false; btn.innerText = '🚀 Save to Meta'; }
    }
}

async function loadAlertSettings() {
    try {
        const res = await fetch('/api/admin/alerts/config');
        const data = await res.json();
        if (!data.success) return;
        const c = data.config || {};
        const devEmailEl = document.getElementById('alert-email-input');
        const devPhoneEl = document.getElementById('alert-phone-input');
        const devEnabledEl = document.getElementById('alert-enabled-toggle');
        const salesEmailEl = document.getElementById('sales-alert-email-input');
        const salesPhoneEl = document.getElementById('sales-alert-phone-input');
        const salesEnabledEl = document.getElementById('sales-alert-enabled-toggle');
        const urgentLeadEl = document.getElementById('urgent-lead-alert-toggle');

        if (devEmailEl) devEmailEl.value = c.email || '';
        if (devPhoneEl) devPhoneEl.value = c.whatsappNumber || '';
        if (devEnabledEl) devEnabledEl.checked = c.enabled !== false;
        if (salesEmailEl) salesEmailEl.value = c.salesEmail || '';
        if (salesPhoneEl) salesPhoneEl.value = c.salesWhatsappNumber || '';
        if (salesEnabledEl) salesEnabledEl.checked = c.salesEnabled !== false;
        if (urgentLeadEl) urgentLeadEl.checked = c.urgentLeadAlertEnabled !== false;

        const badge = document.getElementById('alert-smtp-badge');
        if (badge) {
            badge.innerText = c.hasSmtpPass ? '✅ Configured' : '⚠️ Needs App Password';
            badge.style.color = c.hasSmtpPass ? '#00a884' : '#d97706';
        }
        renderRecentAlertsLog(data.recent || []);
    } catch (e) {}
}

async function loadSecuritySettings() {
    const statusEl = document.getElementById('sec-pin-status');
    if (statusEl) statusEl.innerText = '';
    ['sec-current-pin', 'sec-new-pin', 'sec-confirm-pin'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
    });
    const summaryEl = document.getElementById('sec-recovery-summary');
    if (!summaryEl) return;
    try {
        const res = await fetch('/api/admin/alerts/config');
        const data = await res.json();
        if (data.success && data.config) {
            const c = data.config;
            summaryEl.innerHTML =
                `📧 Email: <strong>${c.email || 'Auto from Meta Profile (not set)'}</strong><br>` +
                `💬 WhatsApp: <strong>${c.whatsappNumber || 'Not set yet'}</strong>`;
        }
    } catch (e) {}
}

async function changeAdminPin() {
    const currentPin = (document.getElementById('sec-current-pin')?.value || '').trim();
    const newPin = (document.getElementById('sec-new-pin')?.value || '').trim();
    const confirmPin = (document.getElementById('sec-confirm-pin')?.value || '').trim();
    const statusEl = document.getElementById('sec-pin-status');
    const btn = document.getElementById('sec-save-pin-btn');

    if (!/^\d{6}$/.test(currentPin)) {
        if (statusEl) { statusEl.style.color = '#ef4444'; statusEl.innerText = 'Please enter your current 6-digit PIN.'; }
        return;
    }
    if (!/^\d{6}$/.test(newPin)) {
        if (statusEl) { statusEl.style.color = '#ef4444'; statusEl.innerText = 'New PIN must be exactly 6 digits.'; }
        return;
    }
    if (newPin !== confirmPin) {
        if (statusEl) { statusEl.style.color = '#ef4444'; statusEl.innerText = 'New PIN and Confirm PIN do not match.'; }
        return;
    }

    if (btn) { btn.disabled = true; btn.innerText = 'Updating PIN...'; }
    if (statusEl) { statusEl.style.color = 'var(--text-secondary)'; statusEl.innerText = 'Saving new PIN securely...'; }

    try {
        const res = await fetch('/api/admin/security/change-pin', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ currentPin, newPin })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update PIN.');
        ['sec-current-pin', 'sec-new-pin', 'sec-confirm-pin'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.value = '';
        });
        if (statusEl) { statusEl.style.color = '#00a884'; statusEl.innerText = '✅ 6-digit PIN updated and saved permanently!'; }
    } catch (err) {
        if (statusEl) { statusEl.style.color = '#ef4444'; statusEl.innerText = err.message || 'PIN update failed.'; }
    } finally {
        if (btn) { btn.disabled = false; btn.innerText = '🔐 Update 6-Digit PIN'; }
    }
}

// ============================================
// Native iPhone / Mobile Keyboard Viewport Fix (Like Native WhatsApp)
// Keeps contact header + latest chat messages visible cleanly above the iOS keyboard
// ============================================
(function initIosKeyboardViewportFix() {
    let baselineHeight = window.innerHeight;

    function isElementInsideOpenModal(el) {
        if (!el || typeof el.closest !== 'function') return false;
        const overlay = el.closest('.modal-overlay');
        if (!overlay) return false;
        return overlay.style.display !== 'none' && window.getComputedStyle(overlay).display !== 'none';
    }

    function syncMobileKeyboardViewport() {
        if (window.innerWidth > 768) {
            document.body.classList.remove('ios-keyboard-open');
            document.body.classList.remove('modal-keyboard-open');
            return;
        }
        const vv = window.visualViewport;
        if (!vv) return;

        if (vv.height > baselineHeight) baselineHeight = vv.height;
        const heightDiff = Math.max(window.innerHeight, baselineHeight) - vv.height;
        const isChatOpen = document.body.classList.contains('in-chat-view');
        const activeEl = document.activeElement;
        const activeTag = (activeEl && activeEl.tagName) ? activeEl.tagName.toUpperCase() : '';
        const isInputFocused = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT';
        const isInModal = isInputFocused && isElementInsideOpenModal(activeEl);
        const anyKbOpen = heightDiff > 110 || (isInputFocused && heightDiff > 60);

        document.documentElement.style.setProperty('--vv-height', `${Math.round(vv.height)}px`);
        document.documentElement.style.setProperty('--vv-top', `${Math.round(vv.offsetTop)}px`);

        const chatKbOpen = isChatOpen && !isInModal && anyKbOpen;
        const modalKbOpen = isInModal && anyKbOpen;
        document.body.classList.toggle('ios-keyboard-open', chatKbOpen);
        document.body.classList.toggle('modal-keyboard-open', modalKbOpen);

        if (chatKbOpen) {
            window.scrollTo(0, 0);
            const chatWin = document.getElementById('chat-window');
            if (chatWin) {
                requestAnimationFrame(() => {
                    chatWin.scrollTop = chatWin.scrollHeight;
                });
            }
        }
        if (modalKbOpen && activeEl) {
            requestAnimationFrame(() => {
                try {
                    activeEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
                } catch (_) {}
            });
        }
    }

    if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', syncMobileKeyboardViewport);
        window.visualViewport.addEventListener('scroll', syncMobileKeyboardViewport);
    }
    window.addEventListener('orientationchange', () => {
        setTimeout(() => {
            baselineHeight = window.innerHeight;
            syncMobileKeyboardViewport();
        }, 300);
    });

    // Global focus/blur listener so BOTH chat reply AND any modal input/textarea stay above keyboard
    document.addEventListener('focusin', (e) => {
        const tag = (e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : '';
        if (tag === 'INPUT' || tag === 'TEXTAREA') {
            setTimeout(syncMobileKeyboardViewport, 120);
            setTimeout(syncMobileKeyboardViewport, 350);
        }
    });
    document.addEventListener('focusout', () => {
        setTimeout(() => {
            const activeEl = document.activeElement;
            const activeTag = (activeEl && activeEl.tagName) ? activeEl.tagName.toUpperCase() : '';
            if (activeTag !== 'INPUT' && activeTag !== 'TEXTAREA') {
                document.body.classList.remove('ios-keyboard-open');
                document.body.classList.remove('modal-keyboard-open');
                window.scrollTo(0, 0);
            }
        }, 140);
    });
})();

function renderRecentAlertsLog(alerts) {
    const logEl = document.getElementById('recent-alerts-log');
    if (!logEl) return;
    if (!alerts || alerts.length === 0) {
        logEl.innerHTML = '<div style="color:var(--text-secondary);">No system errors or sales alerts recorded yet.</div>';
        return;
    }
    logEl.innerHTML = alerts.map(a => {
        const t = a.timestamp ? new Date(a.timestamp).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '';
        const isSales = String(a.category || '').toUpperCase() === 'SALES';
        const titleColor = isSales ? '#059669' : '#ef4444';
        const catTag = a.subType ? `${a.category || 'ALERT'} · ${a.subType}` : (a.category || 'ALERT');
        const sysBadge = a.systemName
            ? `<span style="display:inline-block;font-size:0.66rem;font-weight:700;padding:1px 6px;border-radius:999px;background:rgba(100,116,139,0.14);color:var(--text-secondary);margin-left:5px;vertical-align:middle;">${escapeHtmlSafe(a.systemName)}</span>`
            : '';
        return `
            <div style="padding:8px 10px;border-radius:8px;border:1px solid ${isSales ? 'rgba(16,185,129,0.35)' : 'var(--border-color)'};background:var(--bg-primary);">
                <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;font-weight:700;">
                    <span style="color:${titleColor};">[${escapeHtmlSafe(catTag)}] ${escapeHtmlSafe(a.title || '')}${sysBadge}</span>
                    <span style="color:var(--text-secondary);font-weight:400;white-space:nowrap;">${escapeHtmlSafe(t)}</span>
                </div>
                <div style="color:var(--text-primary);margin-top:2px;">${escapeHtmlSafe(a.message || '')}</div>
                <div style="color:var(--text-secondary);margin-top:3px;font-size:0.7rem;">📧 ${escapeHtmlSafe(a.emailStatus || '-')} &nbsp;|&nbsp; 💬 ${escapeHtmlSafe(a.whatsappStatus || '-')}</div>
            </div>
        `;
    }).join('');
}

async function saveAlertSettings(silent = false) {
    try {
        const email = (document.getElementById('alert-email-input')?.value || '').trim();
        const whatsappNumber = (document.getElementById('alert-phone-input')?.value || '').trim();
        const smtpPass = (document.getElementById('alert-smtp-pass-input')?.value || '').trim();
        const enabled = document.getElementById('alert-enabled-toggle')?.checked !== false;
        const salesEmail = (document.getElementById('sales-alert-email-input')?.value || '').trim();
        const salesWhatsappNumber = (document.getElementById('sales-alert-phone-input')?.value || '').trim();
        const salesEnabled = document.getElementById('sales-alert-enabled-toggle')?.checked !== false;
        const urgentLeadAlertEnabled = document.getElementById('urgent-lead-alert-toggle')?.checked !== false;

        const res = await fetch('/api/admin/alerts/config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                email,
                whatsappNumber,
                salesEmail,
                salesWhatsappNumber,
                smtpUser: email,
                smtpPass,
                enabled,
                salesEnabled,
                urgentLeadAlertEnabled
            })
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || 'Save failed');
        const passEl = document.getElementById('alert-smtp-pass-input');
        if (passEl) passEl.value = '';
        await loadAlertSettings();
        if (!silent) alert('All alert settings saved!');
        return true;
    } catch (err) {
        if (!silent) alert('Failed to save alert settings: ' + err.message);
        return false;
    }
}

async function sendTestSystemAlert(targetType = 'system') {
    const isSales = targetType === 'sales';
    const btn = document.getElementById(isSales ? 'sales-alert-test-btn' : 'alert-test-btn');
    const originalLabel = btn ? btn.innerText : (isSales ? '🧪 Send Test Client Sales Alert' : '🧪 Send Test System Error Alert');
    if (btn) { btn.disabled = true; btn.innerText = 'Sending...'; }
    try {
        // Auto-save any newly entered contacts/App Password before sending test
        await saveAlertSettings(true);
        const res = await fetch('/api/admin/alerts/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: isSales ? 'sales' : 'system' })
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || 'Test failed');
        renderRecentAlertsLog(data.recent || []);
        const r = data.result || {};
        const headerLabel = isSales ? 'Client Sales / Payment Alert Test' : 'Developer System Error Alert Test';
        alert(
            `${headerLabel}:\n\n` +
            `📧 Email: ${r.email?.sent ? 'Sent!' : 'Not sent (' + (r.email?.reason || 'error') + ')'}\n` +
            `💬 WhatsApp: ${r.whatsapp?.sent ? 'Sent!' : 'Not sent (' + (r.whatsapp?.reason || 'error') + ')'}`
        );
    } catch (err) {
        alert('Test alert error: ' + err.message);
    } finally {
        if (btn) { btn.disabled = false; btn.innerText = originalLabel; }
    }
}

async function sendTestSalesAlert() {
    return sendTestSystemAlert('sales');
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', loadSavedWallpaper);
} else {
    loadSavedWallpaper();
}

window.openForgotPinView = openForgotPinView;
window.closeForgotPinView = closeForgotPinView;
window.requestForgotPinOtp = requestForgotPinOtp;
window.submitForgotPinReset = submitForgotPinReset;
window.changeAdminPin = changeAdminPin;
window.loadSecuritySettings = loadSecuritySettings;
window.openSettingsModal = openSettingsModal;
window.closeSettingsModal = closeSettingsModal;
window.switchSettingsTab = switchSettingsTab;
window.selectWallpaperColor = selectWallpaperColor;
window.clearWallpaperImage = clearWallpaperImage;
window.handleWallpaperUpload = handleWallpaperUpload;
window.previewWallpaperChanges = previewWallpaperChanges;
window.saveWallpaperSettings = saveWallpaperSettings;
window.resetWallpaperToDefault = resetWallpaperToDefault;
window.loadMetaBusinessProfile = loadMetaBusinessProfile;
window.saveMetaBusinessProfile = saveMetaBusinessProfile;
window.uploadMetaProfilePhoto = uploadMetaProfilePhoto;
window.openMetaDpCropper = openMetaDpCropper;
window.closeMetaDpCropper = closeMetaDpCropper;
window.updateMetaDpZoom = updateMetaDpZoom;
window.fitMetaDpToCircle = fitMetaDpToCircle;
window.fillMetaDpCircle = fillMetaDpCircle;
window.setMetaDpBg = setMetaDpBg;
window.confirmAndUploadMetaDp = confirmAndUploadMetaDp;
window.saveAlertSettings = saveAlertSettings;
window.sendTestSystemAlert = sendTestSystemAlert;
window.sendTestSalesAlert = sendTestSalesAlert;
window.syncChatAiProfileSelector = syncChatAiProfileSelector;
window.changeCurrentLeadAiProfile = changeCurrentLeadAiProfile;
window.onLeadSearchInput = onLeadSearchInput;
window.clearLeadSearch = clearLeadSearch;
window.setLeadCallStatus = setLeadCallStatus;
window.openExportExcelModal = openExportExcelModal;
window.closeExportExcelModal = closeExportExcelModal;
window.exportLeadsToExcel = exportLeadsToExcel;
window.showAdsPanel = showAdsPanel;
window.hideAdsPanel = hideAdsPanel;
window.switchCampaignTab = switchCampaignTab;
window.fetchAdCampaigns = fetchAdCampaigns;
window.fetchConnectedAccounts = fetchConnectedAccounts;
window.openNewCampaignModal = openNewCampaignModal;
window.editCampaignDraft = editCampaignDraft;
window.editLiveCampaign = editLiveCampaign;
window.switchAdPlacementPreview = switchAdPlacementPreview;
window.switchModalAdPlacement = switchModalAdPlacement;
window.validateWelcomeMessage = validateWelcomeMessage;
window.validateCampaignCreativeFields = validateCampaignCreativeFields;
window.validateAgeRange = validateAgeRange;
window.validateLocationConflicts = validateLocationConflicts;
window.closeCampaignModal = closeCampaignModal;
window.approveCampaign = approveCampaign;
window.deleteCampaignDraft = deleteCampaignDraft;
window.deleteLiveCampaign = deleteLiveCampaign;
window.publishCampaign = publishCampaign;
window.toggleCampaignStatus = toggleCampaignStatus;
function initNotificationButton() {
    const btn = document.getElementById('enable-notif-btn');
    if (!btn) return;
    if ('Notification' in window && Notification.permission === 'default') {
        btn.style.display = 'inline-flex';
    } else {
        btn.style.display = 'none';
    }
}

async function requestAppNotifications() {
    if (!('Notification' in window)) return;
    try {
        const perm = await Notification.requestPermission();
        const btn = document.getElementById('enable-notif-btn');
        if (btn && perm !== 'default') {
            btn.style.display = 'none';
        }
        if (perm === 'granted') {
            renderLeads(); // Immediately apply app icon badge
        }
    } catch (err) {
        console.warn('Notification permission error:', err);
    }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initNotificationButton);
} else {
    initNotificationButton();
}

// ============================================
// CRM Leads Dashboard Panel Logic (Live Auto-Sync)
// ============================================
function toggleCrmPanel() {
    const panel = document.getElementById('crm-panel');
    if (!panel) return;
    const isVisible = panel.style.display === 'flex' ||
        (window.getComputedStyle(panel).display !== 'none' && panel.style.display !== 'none');
    if (isVisible) {
        hideCrmPanel();
    } else {
        showCrmPanel();
    }
}

function showCrmPanel(initialFilter) {
    if (initialFilter) {
        setCrmFilter(initialFilter, true);
    }
    switchMainPanel('crm');
    renderCrmPanel();
    fetchLeads(true);
}

function hideCrmPanel() {
    if (currentLeadId) {
        switchMainPanel('detail');
    } else {
        switchMainPanel('empty');
    }
}

let crmTypeFilter = 'ALL';

function setCrmTypeFilter(t, skipRender = false) {
    crmTypeFilter = t || 'ALL';
    ['ALL', 'DISTRIBUTOR', 'CLIENT'].forEach((k) => {
        const el = document.getElementById(`crm-type-${k}`);
        if (el) el.classList.toggle('active', k === crmTypeFilter);
    });
    if (!skipRender) renderCrmPanel();
}

function setCrmSourceTab(src, skipRender = false) {
    crmSourceTab = src || 'ALL';
    ['ALL', 'WHATSAPP', 'META_AD', 'MANUAL'].forEach((k) => {
        const el = document.getElementById(`crm-src-${k}`);
        if (el) el.classList.toggle('active', k === crmSourceTab);
    });
    if (!skipRender) renderCrmPanel();
}

function setCrmStageFilter(stage, skipRender = false) {
    crmStageFilter = stage || 'ALL';
    crmFilter = crmStageFilter;
    ['ALL', 'NEW', 'NOT_CALLED', 'NOT_TAKEN', 'CALLED', 'FOLLOW_UP', 'CONVERTED', 'LOST', 'SPAM'].forEach((k) => {
        const chip = document.getElementById(`crm-stage-${k}`);
        if (chip) chip.classList.toggle('active', k === crmStageFilter);
    });
    if (!skipRender) renderCrmPanel();
}

function setCrmPriorityFilter(prio, skipRender = false) {
    crmPriorityFilter = prio || 'ALL';
    ['ALL', 'HIGH', 'MEDIUM', 'LOW'].forEach((k) => {
        const chip = document.getElementById(`crm-prio-${k}`);
        if (chip) chip.classList.toggle('active', k === crmPriorityFilter);
    });
    if (!skipRender) renderCrmPanel();
}

function onCrmMonthChange(val) {
    crmMonthFilter = val || 'ALL';
    renderCrmPanel();
}

function setCrmFilter(filterType, skipRender = false) {
    const f = filterType || 'ALL';
    if (['HIGH', 'MEDIUM', 'LOW'].includes(f)) {
        setCrmStageFilter('ALL', true);
        setCrmPriorityFilter(f, skipRender);
        return;
    }
    setCrmStageFilter(f, skipRender);
}

function onCrmSearchInput(val) {
    crmSearchQuery = (val || '').trim();
    const clearBtn = document.getElementById('crm-search-clear');
    if (clearBtn) clearBtn.style.display = crmSearchQuery ? 'inline-flex' : 'none';
    renderCrmPanel();
}

function clearCrmSearch() {
    crmSearchQuery = '';
    const input = document.getElementById('crm-search-input');
    const clearBtn = document.getElementById('crm-search-clear');
    if (input) input.value = '';
    if (clearBtn) clearBtn.style.display = 'none';
    renderCrmPanel();
}

function onCrmSortChange(val) {
    crmSortMode = val || 'RECENT';
    renderCrmPanel();
}

function getLeadSourceBucket(lead) {
    const src = String(lead?.source || '').toUpperCase();
    if (src.includes('META') || src.includes('CTWA') || src.includes('LEAD_AD')) return 'META_AD';
    if (['MANUAL', 'PHONE_CALL', 'WALK_IN', 'REFERRAL', 'WEBSITE'].includes(src)) return 'MANUAL';
    return 'WHATSAPP';
}

function getLeadMonthKey(lead) {
    const raw = lead?.created_at || lead?.updated_at;
    if (!raw) return '';
    const d = new Date(raw);
    if (isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function populateCrmMonthOptions(leads) {
    const sel = document.getElementById('crm-month-select');
    if (!sel) return;
    const monthsSet = new Set();
    leads.forEach((l) => {
        const mk = getLeadMonthKey(l);
        if (mk) monthsSet.add(mk);
    });
    const months = Array.from(monthsSet).sort().reverse();
    const sig = months.join(',');
    if (sel.dataset.monthsSig === sig) {
        if (sel.value !== crmMonthFilter) sel.value = crmMonthFilter;
        return;
    }
    sel.dataset.monthsSig = sig;
    sel.innerHTML = `<option value="ALL">All Months</option>` + months.map((mk) => {
        const [y, m] = mk.split('-');
        const label = new Date(Number(y), Number(m) - 1, 1).toLocaleDateString('en-GB', { month: 'short', year: 'numeric' });
        return `<option value="${mk}">${label}</option>`;
    }).join('');
    if (crmMonthFilter !== 'ALL' && !monthsSet.has(crmMonthFilter)) {
        crmMonthFilter = 'ALL';
    }
    sel.value = crmMonthFilter;
}

function renderTodaysFollowUps(leads) {
    const box = document.getElementById('crm-followups-box');
    const listEl = document.getElementById('crm-followups-list');
    const countEl = document.getElementById('crm-followups-count');
    if (!box || !listEl) return;

    const now = new Date();
    const dueItems = [];

    leads.forEach((lead) => {
        if (!lead.followup_at || lead.followup_done || isLeadSpam(lead) || isLeadDealWon(lead)) return;
        const d = parseFollowupDate(lead.followup_at);
        if (!d) return;
        const diff = getCalendarDayDiff(d); // 0 = today, 1 = yesterday, >1 = earlier past, <0 = future
        if (diff < 0) return; // Strictly exclude future dates from Today's Follow-Ups box!

        const timeStr = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true });
        let whenLabel = '';
        let isOverdue = false;
        if (diff === 1) {
            whenLabel = `Yesterday's Follow-Up · ${timeStr}`;
            isOverdue = true;
        } else if (diff > 1) {
            const dateStr = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
            whenLabel = `Follow-Up of ${dateStr} · ${timeStr}`;
            isOverdue = true;
        } else {
            // Today
            if (d.getTime() < now.getTime()) {
                whenLabel = `Today (Overdue) · ${timeStr}`;
                isOverdue = true;
            } else {
                whenLabel = `Call at ${timeStr}`;
            }
        }
        dueItems.push({ lead, d, whenLabel, isOverdue });
    });

    if (dueItems.length === 0) {
        box.style.display = 'none';
        listEl.innerHTML = '';
        if (countEl) countEl.innerText = '0';
        return;
    }

    dueItems.sort((a, b) => a.d.getTime() - b.d.getTime());
    if (countEl) countEl.innerText = String(dueItems.length);
    listEl.innerHTML = dueItems.map(({ lead, whenLabel, isOverdue }) => {
        const safeId = escapeHtmlSafe(lead.id);
        const safeName = escapeHtmlSafe(lead.customer_name || formatDisplayPhone(lead.phone_number));
        const cleanTel = String(lead.phone_number || '').replace(/[^\d+]/g, '');
        return `
            <div class="crm-followup-item ${isOverdue ? 'is-overdue' : ''}">
                <div style="min-width: 0;">
                    <div style="font-size: 0.86rem; font-weight: 700; color: var(--text-primary);">${safeName}</div>
                    <div class="crm-followup-when">${escapeHtmlSafe(whenLabel)}</div>
                </div>
                <div class="crm-row-actions">
                    ${cleanTel ? `<a href="tel:${escapeHtmlSafe(cleanTel)}" onclick="schedulePostCallPrompt('${safeId}')" class="crm-mini-btn" title="Call Now">📞 Call</a>` : ''}
                    <button type="button" class="crm-mini-btn chat-btn" onclick="openChatFromCrm('${safeId}')" title="Open Chat">💬</button>
                    <button type="button" class="crm-mini-btn" onclick="openPostCallModal('${safeId}')" title="Update Call">📝</button>
                    <button type="button" class="crm-mini-btn" onclick="markFollowupDone('${safeId}')" title="Mark Follow-Up Done">✓ Done</button>
                </div>
            </div>
        `;
    }).join('');
    box.style.display = 'block';
}

function renderCrmPanel() {
    const tbody = document.getElementById('crm-table-body');
    const mobileList = document.getElementById('crm-mobile-list');
    if (!tbody || !mobileList) return;

    const leads = Array.isArray(allLeadsCache) ? allLeadsCache : [];
    populateCrmMonthOptions(leads);
    renderTodaysFollowUps(leads);

    // 1. Live global summary stats
    let highCount = 0;
    let mediumCount = 0;
    let lowCount = 0;
    let notCalledCount = 0;

    leads.forEach((lead) => {
        const tier = getLeadPriorityTier(lead);
        const spam = isLeadSpam(lead);
        if (!spam) {
            if (tier === 'HIGH') highCount++;
            else if (tier === 'MEDIUM') mediumCount++;
            else lowCount++;
        }
        const cs = lead.call_status || (lead.called === true ? 'CALLED' : 'NOT_CALLED');
        if (cs === 'NOT_CALLED' && !spam && !isLeadDealWon(lead)) notCalledCount++;
    });

    const setStat = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.innerText = val;
    };
    setStat('crm-stat-total', leads.length);
    setStat('crm-stat-high', highCount);
    setStat('crm-stat-medium', mediumCount);
    setStat('crm-stat-low', lowCount);
    setStat('crm-stat-notcalled', notCalledCount);

    let distTypeCount = 0;
    let clientTypeCount = 0;
    leads.forEach((l) => {
        const lt = getEffectiveLeadType(l);
        if (lt === 'DISTRIBUTOR') distTypeCount++;
        else if (lt === 'CLIENT') clientTypeCount++;
    });
    setStat('crm-type-count-ALL', leads.length);
    setStat('crm-type-count-DISTRIBUTOR', distTypeCount);
    setStat('crm-type-count-CLIENT', clientTypeCount);

    // 2. Filter by Source Tab, Pipeline Stage & Month FIRST (so Priority bar counts are scoped to active Source/Stage/Month)
    let scoped = [...leads];
    if (crmSourceTab !== 'ALL') {
        scoped = scoped.filter((l) => getLeadSourceBucket(l) === crmSourceTab);
    }
    if (crmTypeFilter !== 'ALL') {
        scoped = scoped.filter((l) => getEffectiveLeadType(l) === crmTypeFilter);
    }
    if (crmMonthFilter !== 'ALL') {
        scoped = scoped.filter((l) => getLeadMonthKey(l) === crmMonthFilter);
    }
    if (crmStageFilter === 'NEW') {
        scoped = scoped.filter((l) => getLeadCrmStage(l) === 'NEW');
    } else if (crmStageFilter === 'NOT_CALLED') {
        scoped = scoped.filter((l) => !isLeadSpam(l) && !isLeadDealWon(l) && (l.call_status || (l.called === true ? 'CALLED' : 'NOT_CALLED')) === 'NOT_CALLED');
    } else if (crmStageFilter === 'NOT_TAKEN') {
        scoped = scoped.filter((l) => l.call_status === 'NOT_TAKEN');
    } else if (crmStageFilter === 'CALLED') {
        scoped = scoped.filter((l) => (l.call_status || (l.called === true ? 'CALLED' : 'NOT_CALLED')) === 'CALLED');
    } else if (crmStageFilter === 'FOLLOW_UP') {
        scoped = scoped.filter((l) => getLeadCrmStage(l) === 'FOLLOW_UP' || (Boolean(l.followup_at) && !l.followup_done));
    } else if (crmStageFilter === 'CONVERTED') {
        scoped = scoped.filter((l) => isLeadDealWon(l));
    } else if (crmStageFilter === 'LOST') {
        scoped = scoped.filter((l) => getLeadCrmStage(l) === 'LOST');
    } else if (crmStageFilter === 'SPAM') {
        scoped = scoped.filter((l) => isLeadSpam(l));
    }

    // Scoped Priority Bar counts
    let pHigh = 0;
    let pMed = 0;
    let pLow = 0;
    scoped.forEach((l) => {
        const tier = getLeadPriorityTier(l);
        if (tier === 'HIGH') pHigh++;
        else if (tier === 'MEDIUM') pMed++;
        else if (tier === 'LOW') pLow++;
    });
    setStat('crm-prio-count-ALL', scoped.length);
    setStat('crm-prio-count-HIGH', pHigh);
    setStat('crm-prio-count-MEDIUM', pMed);
    setStat('crm-prio-count-LOW', pLow);

    // 3. Apply Priority Filter + Search
    let filtered = scoped;
    if (crmPriorityFilter === 'HIGH') {
        filtered = filtered.filter((l) => getLeadPriorityTier(l) === 'HIGH');
    } else if (crmPriorityFilter === 'MEDIUM') {
        filtered = filtered.filter((l) => getLeadPriorityTier(l) === 'MEDIUM');
    } else if (crmPriorityFilter === 'LOW') {
        filtered = filtered.filter((l) => getLeadPriorityTier(l) === 'LOW');
    }

    if (crmSearchQuery) {
        const q = crmSearchQuery.toLowerCase();
        filtered = filtered.filter((l) => {
            const hay = `${l.customer_name || ''} ${l.phone_number || ''} ${l.email || ''} ${l.location || ''} ${l.business_type || ''} ${l.service_required || ''} ${l.budget || ''} ${l.timeline || ''} ${l.source || ''} ${l.last_message || ''} ${l.crm_notes || ''}`.toLowerCase();
            return hay.includes(q);
        });
    }

    // 4. Sort leads
    filtered.sort((a, b) => {
        if (crmSortMode === 'SCORE_DESC') {
            const diff = getLeadScore(b) - getLeadScore(a);
            if (diff !== 0) return diff;
            return new Date(b.updated_at || b.created_at || 0) - new Date(a.updated_at || a.created_at || 0);
        }
        if (crmSortMode === 'NEWEST') {
            return new Date(b.created_at || b.updated_at || 0) - new Date(a.created_at || a.updated_at || 0);
        }
        if (crmSortMode === 'NAME_ASC') {
            return String(a.customer_name || a.phone_number || '').localeCompare(String(b.customer_name || b.phone_number || ''), undefined, { sensitivity: 'base' });
        }
        // Default: RECENT
        return new Date(b.updated_at || b.created_at || 0) - new Date(a.updated_at || a.created_at || 0);
    });

    const showingEl = document.getElementById('crm-showing-count');
    if (showingEl) {
        showingEl.innerText = `${filtered.length} ${filtered.length === 1 ? 'Lead' : 'Leads'}`;
    }

    // Preserve scroll position across silent refreshes
    const crmPanel = document.getElementById('crm-panel');
    const prevPanelScroll = crmPanel ? crmPanel.scrollTop : 0;

    if (filtered.length === 0) {
        const emptyMsg = leads.length === 0
            ? 'No leads yet. New WhatsApp messages automatically save Name, Number & Priority here!'
            : 'No leads match your current filter or search.';
        tbody.innerHTML = `<tr><td colspan="6" style="padding: 2.5rem; text-align: center; color: var(--text-secondary);">${emptyMsg}</td></tr>`;
        mobileList.innerHTML = `<div style="padding: 2.5rem 1rem; text-align: center; color: var(--text-secondary); font-size: 0.9rem;">${emptyMsg}</div>`;
        return;
    }

    const rowsHtml = [];
    const cardsHtml = [`
        <div class="crm-list-header">
            <span>#</span>
            <span>Added Date</span>
            <span>Lead Info</span>
        </div>
    `];

    filtered.forEach((lead, index) => {
        const score = getLeadScore(lead);
        const meta = getScoreMeta(score);
        const spam = isLeadSpam(lead);
        const stage = getLeadCrmStage(lead);
        const dealWon = stage === 'CONVERTED';
        const avatar = getWhatsAppAvatar(lead.customer_name, lead.phone_number);
        const safeName = escapeHtmlSafe(lead.customer_name || 'Unknown User');
        const displayPhone = formatDisplayPhone(lead.phone_number);
        const cleanTel = String(lead.phone_number || '').replace(/[^\d+]/g, '');
        const safeId = escapeHtmlSafe(lead.id);
        const timeStr = formatWhatsAppListDate(lead.updated_at || lead.created_at || Date.now());
        const callStatus = lead.call_status || (lead.called === true ? 'CALLED' : 'NOT_CALLED');
        const callSelectClass = callStatus === 'CALLED'
            ? 'is-called'
            : (callStatus === 'NOT_TAKEN' ? 'is-nottaken' : 'is-notcalled');

        const detailTags = [];
        if (lead.business_type) detailTags.push(`🏢 ${escapeHtmlSafe(lead.business_type)}`);
        if (lead.service_required) detailTags.push(`🛠️ ${escapeHtmlSafe(lead.service_required)}`);
        if (lead.budget) detailTags.push(`💰 ${escapeHtmlSafe(lead.budget)}`);
        if (lead.timeline) detailTags.push(`⏱️ ${escapeHtmlSafe(lead.timeline)}`);
        if (lead.location) detailTags.push(`📍 ${escapeHtmlSafe(lead.location)}`);
        const tagsHtml = detailTags.length > 0
            ? `<div style="font-size: 0.75rem; font-weight: 600; color: var(--text-primary); margin-bottom: 3px;">${detailTags.join(' &nbsp;•&nbsp; ')}</div>`
            : '';
        const contactMetaHtml = lead.email
            ? `<div style="font-size: 0.73rem; color: var(--text-secondary);">✉️ ${escapeHtmlSafe(lead.email)}</div>`
            : '';
        const lastMsgHtml = lead.last_message
            ? `<div style="font-size: 0.78rem; color: var(--text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 340px;" title="${escapeHtmlSafe(lead.last_message)}">${escapeHtmlSafe(lead.last_message)}</div>`
            : `<div style="font-size: 0.76rem; color: var(--text-secondary); opacity: 0.7;">No messages yet</div>`;
        const notesHtml = lead.crm_notes
            ? `<div style="font-size: 0.73rem; color: #0284c7; margin-top: 2px;">📝 ${escapeHtmlSafe(lead.crm_notes)}</div>`
            : '';

        // Quiet future follow-up tag on row (past/today show inside Today's Follow-Ups box)
        let futureTagHtml = '';
        if (lead.followup_at && !lead.followup_done && !spam && !dealWon) {
            const fd = parseFollowupDate(lead.followup_at);
            if (fd && getCalendarDayDiff(fd) < 0) {
                const dateLabel = fd.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
                futureTagHtml = `<div class="crm-followup-tag">⏰ ${escapeHtmlSafe(dateLabel)}</div>`;
            }
        }

        const sourceLabels = {
            META_CTWA_AD: 'Meta Ad',
            META_LEAD_AD: 'Meta Lead Ad',
            META_AD: 'Meta Ad',
            MANUAL: 'Manual',
            PHONE_CALL: 'Phone Call',
            WALK_IN: 'Walk-In',
            REFERRAL: 'Referral',
            WEBSITE: 'Website',
            WHATSAPP: 'WhatsApp',
            ORGANIC_WHATSAPP: 'WhatsApp'
        };
        const srcText = sourceLabels[String(lead.source || '').toUpperCase()] || '';
        const sourcePill = srcText
            ? `<span style="font-size: 0.65rem; background: rgba(37, 99, 235, 0.12); color: #2563eb; padding: 1px 6px; border-radius: 4px; font-weight: 700;">${escapeHtmlSafe(srcText)}</span>`
            : '';
        const dealWonPill = dealWon ? `<span class="deal-won-pill">🏆 Deal Won</span>` : '';
        const typePill = getLeadCategoryBadgeHtml(lead);
        const unreadDot = Number(lead.unread_count || 0) > 0
            ? `<span style="background: #25d366; color: #fff; font-size: 0.66rem; font-weight: 700; padding: 1px 6px; border-radius: 999px;">${lead.unread_count} new</span>`
            : '';

        const rowClass = !spam && meta.isHigh ? 'crm-row-high' : '';
        // Crisp color-coded priority badge ONLY (no raw numbers in row badge)
        const priorityBadgeHtml = formatPriorityBadgeOnly(lead);

        const stageBadgeMap = {
            NEW: '',
            CONTACTED: '',
            FOLLOW_UP: `<span style="font-size: 0.66rem; font-weight: 700; color: #b45309; background: rgba(245,158,11,0.14); padding: 1px 6px; border-radius: 4px;">Follow-Up</span>`,
            NEGOTIATION: `<span style="font-size: 0.66rem; font-weight: 700; color: #6d28d9; background: rgba(139,92,246,0.14); padding: 1px 6px; border-radius: 4px;">Negotiation</span>`,
            CONVERTED: dealWonPill,
            LOST: `<span style="font-size: 0.66rem; font-weight: 700; color: #64748b; background: rgba(100,116,139,0.14); padding: 1px 6px; border-radius: 4px;">Lost</span>`,
            SPAM: ''
        };
        const callSelectHtml = `
            <div style="display: flex; flex-direction: column; gap: 3px; align-items: flex-start;">
                <select class="crm-call-select ${callSelectClass}" onchange="updateCrmCallStatus('${safeId}', this.value)">
                    <option value="NOT_CALLED" ${callStatus === 'NOT_CALLED' ? 'selected' : ''}>Not Called</option>
                    <option value="CALLED" ${callStatus === 'CALLED' ? 'selected' : ''}>✓ Called</option>
                    <option value="NOT_TAKEN" ${callStatus === 'NOT_TAKEN' ? 'selected' : ''}>📵 Not Taken</option>
                </select>
                ${stageBadgeMap[stage] || ''}
                ${futureTagHtml}
            </div>
        `;

        rowsHtml.push(`
            <tr class="${rowClass}">
                <td>
                    <div style="display: flex; align-items: center; gap: 10px; min-width: 0;">
                        <div class="wa-avatar" style="width: 36px; height: 36px; font-size: 0.82rem; background: ${avatar.color}; flex-shrink: 0;">${avatar.initials}</div>
                        <div style="min-width: 0;">
                            <div style="font-weight: 700; font-size: 0.9rem; color: var(--text-primary); display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                                <span style="cursor: pointer;" onclick="openChatFromCrm('${safeId}')">${safeName}</span>
                                ${unreadDot}
                                ${dealWonPill}
                                ${typePill}
                                ${sourcePill}
                            </div>
                            <div style="font-size: 0.78rem; color: var(--text-secondary); font-family: monospace;">${escapeHtmlSafe(displayPhone)}</div>
                            ${contactMetaHtml}
                        </div>
                    </div>
                </td>
                <td>${priorityBadgeHtml}</td>
                <td>
                    ${tagsHtml}
                    ${lastMsgHtml}
                    ${notesHtml}
                </td>
                <td>${callSelectHtml}</td>
                <td style="font-size: 0.76rem; color: var(--text-secondary); white-space: nowrap;">${escapeHtmlSafe(timeStr)}</td>
                <td style="text-align: right; white-space: nowrap;">
                    <div class="crm-row-actions">
                        <button type="button" class="crm-mini-btn chat-btn" onclick="openChatFromCrm('${safeId}')" title="Open WhatsApp Chat">💬</button>
                        <button type="button" class="crm-mini-btn" onclick="openPostCallModal('${safeId}')" title="Post-Call Update / Follow-Up">📝</button>
                        ${cleanTel ? `<a href="tel:${escapeHtmlSafe(cleanTel)}" onclick="schedulePostCallPrompt('${safeId}')" class="crm-mini-btn" title="Call Customer">📞</a>` : ''}
                        <button type="button" class="crm-mini-btn" onclick="openCrmEditModal('${safeId}')" title="Edit Lead">✏️</button>
                    </div>
                </td>
            </tr>
        `);

        const addedDateObj = new Date(lead.created_at || lead.updated_at || Date.now());
        const addedDateStr = isNaN(addedDateObj.getTime())
            ? '—'
            : addedDateObj.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' });
        const listPrioClass = spam ? 'prio-spam' : (meta.isHigh ? 'prio-high' : (meta.label === 'MEDIUM' ? 'prio-medium' : 'prio-low'));
        const listPrioText = spam ? 'SPAM' : meta.label;
        const safePhoneAttr = escapeHtmlSafe(displayPhone).replace(/'/g, "\\'");

        cardsHtml.push(`
            <div class="crm-list-row ${rowClass}" onclick="openPostCallModal('${safeId}')">
                <div class="crm-list-col-num">
                    <span class="crm-list-index">${index + 1}</span>
                    <span class="crm-list-prio-tag ${listPrioClass}">${listPrioText}</span>
                </div>
                <div class="crm-list-col-date">${escapeHtmlSafe(addedDateStr)}</div>
                <div class="crm-list-col-info">
                    <div class="crm-list-name-row">
                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.9" stroke="currentColor" style="width: 13px; height: 13px; color: var(--text-secondary); flex-shrink: 0;"><path stroke-linecap="round" stroke-linejoin="round" d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z" /></svg>
                        <span class="crm-list-name">${safeName}</span>
                        ${unreadDot}
                        ${typePill}
                        ${dealWonPill}
                    </div>
                    <div class="crm-list-phone-row">
                        <span class="crm-list-phone">
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.9" stroke="currentColor" style="width: 12px; height: 12px; flex-shrink: 0;"><path stroke-linecap="round" stroke-linejoin="round" d="M2.25 6.75c0 8.284 6.716 15 15 15h2.25a2.25 2.25 0 002.25-2.25v-1.372c0-.516-.351-.966-.852-1.091l-4.423-1.106c-.44-.11-.902.055-1.173.417l-.97 1.293c-.282.376-.769.542-1.21.38a12.035 12.035 0 01-7.143-7.143c-.162-.441.004-.928.38-1.21l1.293-.97c.363-.271.527-.734.417-1.173L6.963 3.102a1.125 1.125 0 00-1.091-.852H4.5A2.25 2.25 0 002.25 4.5v2.25z" /></svg>
                            ${escapeHtmlSafe(displayPhone)}
                        </span>
                        <span class="crm-list-inline-actions" onclick="event.stopPropagation()">
                            <button type="button" class="crm-list-icon-btn" onclick="copyLeadPhoneQuick('${safePhoneAttr}', event, this)" title="Copy number">
                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.9" stroke="currentColor" style="width: 14px; height: 14px;"><path stroke-linecap="round" stroke-linejoin="round" d="M15.75 17.25v3.375c0 .621-.504 1.125-1.125 1.125h-9.75a1.125 1.125 0 01-1.125-1.125V7.875c0-.621.504-1.125 1.125-1.125H6.75a9.06 9.06 0 011.5.124m7.5 10.376h3.375c.621 0 1.125-.504 1.125-1.125V11.25c0-4.46-3.243-8.161-7.5-8.876a9.06 9.06 0 00-1.5-.124H9.375c-.621 0-1.125.504-1.125 1.125v3.5m7.5 10.375H9.375a1.125 1.125 0 01-1.125-1.125v-9.25m12 6.625v-1.875a3.375 3.375 0 00-3.375-3.375h-1.5a1.125 1.125 0 01-1.125-1.125v-1.5a3.375 3.375 0 00-3.375-3.375H9.75" /></svg>
                            </button>
                            <button type="button" class="crm-list-icon-btn wa-btn" onclick="openChatFromCrm('${safeId}')" title="Open WhatsApp Chat">
                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.9" stroke="currentColor" style="width: 14px; height: 14px;"><path stroke-linecap="round" stroke-linejoin="round" d="M8.625 9.75a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0H8.25m4.125 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0H12m4.125 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0h-.375m-13.5 3.01c0 1.6 1.123 2.994 2.707 3.227 1.087.16 2.185.283 3.293.369V21l4.184-4.183a1.14 1.14 0 01.778-.332 48.294 48.294 0 005.83-.498c1.585-.233 2.708-1.626 2.708-3.228V6.741c0-1.602-1.123-2.995-2.707-3.228A48.394 48.394 0 0012 3c-2.392 0-4.744.175-7.043.513C3.373 3.746 2.25 5.14 2.25 6.741v6.018z" /></svg>
                            </button>
                        </span>
                    </div>
                </div>
            </div>
        `);
    });

    tbody.innerHTML = rowsHtml.join('');
    mobileList.innerHTML = cardsHtml.join('');

    if (crmPanel) crmPanel.scrollTop = prevPanelScroll;
}

function openChatFromCrm(leadId) {
    const lead = allLeadsCache.find((l) => l.id === leadId);
    if (lead) {
        loadLeadDetail(lead);
    }
}

async function updateCrmCallStatus(leadId, nextStatus) {
    const lead = allLeadsCache.find((l) => l.id === leadId);
    try {
        const res = await fetch(`/api/admin/leads/${leadId}/called`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ call_status: nextStatus })
        });
        const data = await res.json();
        if (data.success && lead) {
            lead.called = data.called;
            lead.call_status = data.call_status;
            lead.called_at = data.called ? new Date().toISOString() : null;
            renderLeads();
            renderCrmPanel();
        }
    } catch (err) {
        console.error('CRM call status update error:', err);
        alert('Failed to update call status.');
    }
}

function showCrmModalError(msg) {
    const errEl = document.getElementById('crm-edit-error');
    if (!errEl) return;
    if (msg) {
        errEl.innerText = msg;
        errEl.style.display = 'block';
    } else {
        errEl.innerText = '';
        errEl.style.display = 'none';
    }
}

function openCrmAddModal() {
    document.getElementById('crm-edit-id').value = '';
    const titleEl = document.getElementById('crm-modal-title');
    if (titleEl) titleEl.innerText = '➕ Add New CRM Lead';
    const saveBtn = document.getElementById('crm-edit-save-btn');
    if (saveBtn) saveBtn.innerText = '➕ Add Lead';

    const phoneEl = document.getElementById('crm-edit-phone');
    if (phoneEl) {
        phoneEl.value = '';
        phoneEl.disabled = false;
        phoneEl.style.color = 'var(--text-primary)';
    }
    document.getElementById('crm-edit-name').value = '';
    document.getElementById('crm-edit-email').value = '';
    document.getElementById('crm-edit-location').value = '';
    document.getElementById('crm-edit-business').value = '';
    document.getElementById('crm-edit-service').value = '';
    document.getElementById('crm-edit-budget').value = '';
    document.getElementById('crm-edit-timeline').value = '';
    document.getElementById('crm-edit-source').value = 'MANUAL';
    const leadTypeAddEl = document.getElementById('crm-edit-lead-type');
    if (leadTypeAddEl) leadTypeAddEl.value = '';
    document.getElementById('crm-edit-call-status').value = 'NOT_CALLED';
    const stageAddEl = document.getElementById('crm-edit-stage');
    if (stageAddEl) stageAddEl.value = 'NEW';
    const fuAddEl = document.getElementById('crm-edit-followup-datetime');
    if (fuAddEl) fuAddEl.value = '';
    const fuDoneAddEl = document.getElementById('crm-edit-followup-done');
    if (fuDoneAddEl) fuDoneAddEl.checked = false;
    document.getElementById('crm-edit-notes').value = '';
    syncCrmEditScore(50);
    showCrmModalError('');
    document.getElementById('crm-edit-modal').style.display = 'flex';
    setTimeout(() => {
        const nameInput = document.getElementById('crm-edit-name');
        if (nameInput) nameInput.focus();
    }, 50);
}

function openCrmEditModal(leadId) {
    const lead = allLeadsCache.find((l) => l.id === leadId);
    if (!lead) return;
    const score = getLeadScore(lead);
    const titleEl = document.getElementById('crm-modal-title');
    if (titleEl) titleEl.innerText = '✏️ Edit CRM Lead';
    const saveBtn = document.getElementById('crm-edit-save-btn');
    if (saveBtn) saveBtn.innerText = '💾 Save Changes';

    document.getElementById('crm-edit-id').value = lead.id;
    const phoneEl = document.getElementById('crm-edit-phone');
    if (phoneEl) {
        phoneEl.value = formatDisplayPhone(lead.phone_number);
        phoneEl.disabled = true;
        phoneEl.style.color = 'var(--text-secondary)';
    }
    document.getElementById('crm-edit-name').value = lead.customer_name || '';
    document.getElementById('crm-edit-email').value = lead.email || '';
    document.getElementById('crm-edit-location').value = lead.location || '';
    document.getElementById('crm-edit-business').value = lead.business_type || '';
    document.getElementById('crm-edit-service').value = lead.service_required || '';
    document.getElementById('crm-edit-budget').value = lead.budget || '';
    document.getElementById('crm-edit-timeline').value = lead.timeline || '';
    const srcSel = document.getElementById('crm-edit-source');
    if (srcSel) {
        const srcVal = String(lead.source || 'MANUAL').toUpperCase();
        const mapped = srcVal === 'ORGANIC_WHATSAPP' ? 'WHATSAPP' : (srcVal.includes('META') ? 'META_AD' : srcVal);
        srcSel.value = Array.from(srcSel.options).some((o) => o.value === mapped) ? mapped : 'MANUAL';
    }
    const ltEditEl = document.getElementById('crm-edit-lead-type');
    if (ltEditEl) {
        const effLt = getEffectiveLeadType(lead);
        ltEditEl.value = ['DISTRIBUTOR', 'CLIENT'].includes(effLt) ? effLt : '';
    }
    const callSel = document.getElementById('crm-edit-call-status');
    if (callSel) {
        callSel.value = lead.call_status || (lead.called === true ? 'CALLED' : 'NOT_CALLED');
    }
    const stageEditEl = document.getElementById('crm-edit-stage');
    if (stageEditEl) {
        const st = getLeadCrmStage(lead);
        stageEditEl.value = ['NEW', 'CONTACTED', 'FOLLOW_UP', 'NEGOTIATION', 'CONVERTED', 'LOST'].includes(st) ? st : 'NEW';
    }
    const fuEditEl = document.getElementById('crm-edit-followup-datetime');
    if (fuEditEl) fuEditEl.value = toDatetimeLocalValue(lead.followup_at);
    const fuDoneEditEl = document.getElementById('crm-edit-followup-done');
    if (fuDoneEditEl) fuDoneEditEl.checked = Boolean(lead.followup_done);
    document.getElementById('crm-edit-notes').value = lead.crm_notes || lead.requirements || '';
    syncCrmEditScore(score);
    showCrmModalError('');
    document.getElementById('crm-edit-modal').style.display = 'flex';
}

function closeCrmEditModal() {
    const modal = document.getElementById('crm-edit-modal');
    if (modal) modal.style.display = 'none';
    showCrmModalError('');
}

function syncCrmEditScore(rawVal, source = 'init') {
    const rawStr = String(rawVal ?? '').trim();
    const rangeEl = document.getElementById('crm-edit-score-range');
    const numEl = document.getElementById('crm-edit-score');
    const previewEl = document.getElementById('crm-edit-tier-preview');

    if (source === 'input' && rawStr === '') {
        if (rangeEl) rangeEl.value = 0;
        if (previewEl) {
            const meta = getScoreMeta(0);
            previewEl.className = `status-badge ${meta.badgeClass}`;
            previewEl.innerText = `${meta.score} · ${meta.label}`;
        }
        return;
    }

    const clamped = Math.max(0, Math.min(100, Math.round(Number(rawStr) || 0)));
    if (rangeEl && source !== 'slider') rangeEl.value = clamped;
    if (numEl && source !== 'input') numEl.value = clamped;
    if (previewEl) {
        const meta = getScoreMeta(clamped);
        previewEl.className = `status-badge ${meta.badgeClass}`;
        previewEl.innerText = `${meta.isHigh ? '⭐ ' : ''}${meta.score} · ${meta.label}`;
    }
}

async function saveCrmLeadEdit() {
    const id = document.getElementById('crm-edit-id').value.trim();
    const isAddMode = !id;
    const customerName = document.getElementById('crm-edit-name').value.trim();
    const phoneNumber = document.getElementById('crm-edit-phone').value.trim();

    showCrmModalError('');
    if (!customerName) {
        showCrmModalError('Please enter the customer name.');
        return;
    }
    if (isAddMode && phoneNumber.replace(/\D/g, '').length < 7) {
        showCrmModalError('Please enter a valid phone number.');
        return;
    }

    const saveBtn = document.getElementById('crm-edit-save-btn');
    if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.innerText = isAddMode ? 'Adding...' : 'Saving...';
    }
    try {
        const fuRaw = (document.getElementById('crm-edit-followup-datetime')?.value || '').trim();
        const payload = {
            customer_name: customerName,
            lead_score: Number(document.getElementById('crm-edit-score').value),
            email: document.getElementById('crm-edit-email').value.trim(),
            location: document.getElementById('crm-edit-location').value.trim(),
            business_type: document.getElementById('crm-edit-business').value.trim(),
            service_required: document.getElementById('crm-edit-service').value.trim(),
            budget: document.getElementById('crm-edit-budget').value.trim(),
            timeline: document.getElementById('crm-edit-timeline').value.trim(),
            source: document.getElementById('crm-edit-source').value,
            lead_type: document.getElementById('crm-edit-lead-type')?.value || '',
            call_status: document.getElementById('crm-edit-call-status').value,
            crm_stage: document.getElementById('crm-edit-stage')?.value || 'NEW',
            followup_at: fuRaw || null,
            followup_done: Boolean(document.getElementById('crm-edit-followup-done')?.checked),
            notes: document.getElementById('crm-edit-notes').value.trim()
        };
        if (isAddMode) {
            payload.phone_number = phoneNumber;
        }

        const res = await fetch(isAddMode ? '/api/admin/leads' : `/api/admin/leads/${id}`, {
            method: isAddMode ? 'POST' : 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.error || 'Could not save lead');

        if (isAddMode && data.lead) {
            allLeadsCache.unshift(data.lead);
        } else if (data.lead) {
            const idx = allLeadsCache.findIndex((l) => l.id === id);
            if (idx !== -1) {
                allLeadsCache[idx] = { ...allLeadsCache[idx], ...data.lead };
            }
        }
        closeCrmEditModal();
        renderLeads();
        renderCrmPanel();
    } catch (err) {
        console.error('CRM save error:', err);
        showCrmModalError(err.message || 'Could not save lead.');
    } finally {
        if (saveBtn) {
            saveBtn.disabled = false;
            saveBtn.innerText = isAddMode ? '➕ Add Lead' : '💾 Save Changes';
        }
    }
}

// Post-Call CRM Wrap-Up Sheet, Automatic Trigger After Call & Quick Presets
let pendingPostCallLeadId = null;
let pendingPostCallFallbackTimer = null;

function schedulePostCallPrompt(leadId) {
    if (!leadId) return;
    pendingPostCallLeadId = String(leadId);
    try {
        sessionStorage.setItem('pending_post_call_lead', JSON.stringify({ leadId: pendingPostCallLeadId, ts: Date.now() }));
    } catch (_) {}

    if (pendingPostCallFallbackTimer) {
        clearTimeout(pendingPostCallFallbackTimer);
        pendingPostCallFallbackTimer = null;
    }

    // Desktop browsers often keep tab visible after launching tel: handler; open cleanly after a brief beat
    pendingPostCallFallbackTimer = setTimeout(() => {
        if (pendingPostCallLeadId && document.visibilityState === 'visible') {
            consumePendingPostCallPrompt();
        }
    }, 1400);
}

function consumePendingPostCallPrompt() {
    let targetId = pendingPostCallLeadId;
    if (!targetId) {
        try {
            const saved = JSON.parse(sessionStorage.getItem('pending_post_call_lead') || 'null');
            if (saved && saved.leadId && (Date.now() - Number(saved.ts || 0) < 20 * 60 * 1000)) {
                targetId = String(saved.leadId);
            }
        } catch (_) {}
    }
    if (!targetId) return;

    const leadExists = Array.isArray(allLeadsCache) && allLeadsCache.some((l) => l.id === targetId);
    if (!leadExists) return;

    pendingPostCallLeadId = null;
    if (pendingPostCallFallbackTimer) {
        clearTimeout(pendingPostCallFallbackTimer);
        pendingPostCallFallbackTimer = null;
    }
    try { sessionStorage.removeItem('pending_post_call_lead'); } catch (_) {}

    openPostCallModal(targetId, { fromCall: true });
}

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
        setTimeout(consumePendingPostCallPrompt, 260);
    }
});

window.addEventListener('focus', () => {
    setTimeout(consumePendingPostCallPrompt, 260);
});

function selectPostCallOutcome(val) {
    const clean = ['CALLED', 'NOT_TAKEN', 'NOT_CALLED'].includes(val) ? val : 'CALLED';
    const hiddenEl = document.getElementById('pc-call-status');
    if (hiddenEl) hiddenEl.value = clean;
    document.querySelectorAll('#post-call-modal .pc-outcome-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.outcome === clean);
    });
    const curStage = document.getElementById('pc-stage')?.value || 'CONTACTED';
    if (clean === 'NOT_TAKEN' && (curStage === 'NEW' || curStage === 'CONTACTED')) {
        selectPostCallStage('FOLLOW_UP');
    } else if (clean === 'CALLED' && curStage === 'NEW') {
        selectPostCallStage('CONTACTED');
    }
}

function selectPostCallStage(val) {
    const clean = ['CONTACTED', 'FOLLOW_UP', 'NEGOTIATION', 'CONVERTED', 'LOST', 'NEW'].includes(val) ? val : 'CONTACTED';
    const hiddenEl = document.getElementById('pc-stage');
    if (hiddenEl) hiddenEl.value = clean;
    document.querySelectorAll('#post-call-modal .pc-stage-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.stage === clean);
    });
}

function applyPostCallPreset(presetKey, btnEl) {
    const now = new Date();
    const target = new Date(now.getTime());
    if (presetKey === '2h') {
        target.setHours(target.getHours() + 2);
        target.setMinutes(Math.ceil(target.getMinutes() / 15) * 15, 0, 0);
    } else if (presetKey === 'tomorrow') {
        target.setDate(target.getDate() + 1);
        target.setHours(10, 0, 0, 0);
    } else if (presetKey === '3d') {
        target.setDate(target.getDate() + 3);
        target.setHours(10, 0, 0, 0);
    } else if (presetKey === '7d') {
        target.setDate(target.getDate() + 7);
        target.setHours(10, 0, 0, 0);
    }
    const fuEl = document.getElementById('pc-followup-datetime');
    if (fuEl) fuEl.value = toDatetimeLocalValue(target.toISOString());
    document.querySelectorAll('#post-call-modal .pc-preset-chip').forEach((c) => {
        c.classList.toggle('active', c === btnEl);
    });
    const curStage = document.getElementById('pc-stage')?.value || '';
    if (curStage === 'NEW' || curStage === 'CONTACTED') {
        selectPostCallStage('FOLLOW_UP');
    }
}

function clearPostCallFollowup() {
    const fuEl = document.getElementById('pc-followup-datetime');
    if (fuEl) fuEl.value = '';
    document.querySelectorAll('#post-call-modal .pc-preset-chip').forEach((c) => c.classList.remove('active'));
}

function copyLeadPhoneQuick(phoneText, event, btnEl) {
    if (event) event.stopPropagation();
    const clean = String(phoneText || '').trim();
    if (!clean) return;
    const flashCopied = () => {
        if (!btnEl) return;
        const prevHtml = btnEl.innerHTML;
        btnEl.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.4" stroke="#00a884" style="width: 14px; height: 14px;"><path stroke-linecap="round" stroke-linejoin="round" d="M4.5 12.75l6 6 9-13.5" /></svg>`;
        setTimeout(() => { btnEl.innerHTML = prevHtml; }, 1400);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(clean).then(flashCopied).catch(() => {});
    }
}

function triggerCallFromPostCall() {
    const id = document.getElementById('pc-lead-id')?.value?.trim();
    if (id) schedulePostCallPrompt(id);
}

function openChatFromPostCall() {
    const id = document.getElementById('pc-lead-id')?.value?.trim();
    closePostCallModal();
    if (id) openChatFromCrm(id);
}

function copyPhoneFromPostCall(btnEl) {
    const phone = document.getElementById('pc-lead-subtitle')?.innerText?.trim() || '';
    if (!phone) return;
    const labelSpan = btnEl ? btnEl.querySelector('span') : null;
    const markCopied = () => {
        if (labelSpan) {
            labelSpan.innerText = 'Copied';
            setTimeout(() => { labelSpan.innerText = 'Copy'; }, 1400);
        }
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(phone).then(markCopied).catch(() => {});
    }
}

function openFullProfileFromPostCall() {
    const id = document.getElementById('pc-lead-id')?.value?.trim();
    closePostCallModal();
    if (id) openCrmEditModal(id);
}

function openPostCallModal(leadId, opts = {}) {
    const lead = allLeadsCache.find((l) => l.id === leadId);
    if (!lead) return;
    document.getElementById('pc-lead-id').value = lead.id;

    const avatar = getWhatsAppAvatar(lead.customer_name, lead.phone_number);
    const avEl = document.getElementById('pc-avatar');
    if (avEl) {
        avEl.innerText = avatar.initials;
        avEl.style.background = avatar.color;
    }
    const nameEl = document.getElementById('pc-lead-name');
    if (nameEl) nameEl.innerText = lead.customer_name || formatDisplayPhone(lead.phone_number) || 'Lead';
    const displayPhone = formatDisplayPhone(lead.phone_number);
    const subEl = document.getElementById('pc-lead-subtitle');
    if (subEl) subEl.innerText = displayPhone;
    const pillEl = document.getElementById('pc-call-pill');
    if (pillEl) pillEl.style.display = opts.fromCall ? 'inline-flex' : 'none';

    const cleanTel = String(lead.phone_number || '').replace(/[^\d+]/g, '');
    const callLink = document.getElementById('pc-action-call');
    if (callLink) {
        callLink.href = cleanTel ? `tel:${cleanTel}` : '#';
        callLink.style.opacity = cleanTel ? '1' : '0.5';
    }

    // Build Lead Details Summary Card (business, service, budget, location, type, last message)
    const detailsBox = document.getElementById('pc-lead-details');
    if (detailsBox) {
        const chips = [];
        const catBadge = getLeadCategoryBadgeHtml(lead);
        if (catBadge) chips.push(catBadge);
        chips.push(formatPriorityBadgeOnly(lead));
        if (lead.business_type) chips.push(`<span class="pc-detail-chip">🏢 ${escapeHtmlSafe(lead.business_type)}</span>`);
        if (lead.service_required) chips.push(`<span class="pc-detail-chip">🛠️ ${escapeHtmlSafe(lead.service_required)}</span>`);
        if (lead.budget) chips.push(`<span class="pc-detail-chip">💰 ${escapeHtmlSafe(lead.budget)}</span>`);
        if (lead.location) chips.push(`<span class="pc-detail-chip">📍 ${escapeHtmlSafe(lead.location)}</span>`);
        const msgSnippet = lead.last_message
            ? `<div class="pc-detail-msg">${escapeHtmlSafe(lead.last_message)}</div>`
            : '';
        if (chips.length > 0 || msgSnippet) {
            detailsBox.innerHTML = `<div class="pc-details-tags">${chips.join('')}</div>${msgSnippet}`;
            detailsBox.style.display = 'flex';
        } else {
            detailsBox.style.display = 'none';
        }
    }

    const initialOutcome = opts.fromCall
        ? 'CALLED'
        : (lead.call_status === 'NOT_TAKEN' ? 'NOT_TAKEN' : (lead.call_status === 'NOT_CALLED' ? 'NOT_CALLED' : 'CALLED'));
    selectPostCallOutcome(initialOutcome);

    const cur = getLeadCrmStage(lead);
    const initialStage = ['CONTACTED', 'FOLLOW_UP', 'NEGOTIATION', 'CONVERTED', 'LOST', 'NEW'].includes(cur)
        ? (opts.fromCall && cur === 'NEW' ? 'CONTACTED' : cur)
        : 'CONTACTED';
    selectPostCallStage(initialStage);

    const fuEl = document.getElementById('pc-followup-datetime');
    if (fuEl) fuEl.value = toDatetimeLocalValue(lead.followup_at);
    document.querySelectorAll('#post-call-modal .pc-preset-chip').forEach((c) => c.classList.remove('active'));

    const notesEl = document.getElementById('pc-notes');
    if (notesEl) notesEl.value = lead.crm_notes || '';
    document.getElementById('post-call-modal').style.display = 'flex';
}

function closePostCallModal() {
    const modal = document.getElementById('post-call-modal');
    if (modal) modal.style.display = 'none';
}

async function savePostCallUpdate() {
    const id = document.getElementById('pc-lead-id').value.trim();
    if (!id) return;
    const btn = document.getElementById('pc-save-btn');
    if (btn) { btn.disabled = true; btn.innerText = 'Saving...'; }
    try {
        const fuRaw = (document.getElementById('pc-followup-datetime')?.value || '').trim();
        const payload = {
            call_status: document.getElementById('pc-call-status').value,
            crm_stage: document.getElementById('pc-stage').value,
            followup_at: fuRaw || null,
            followup_done: fuRaw ? false : undefined,
            notes: document.getElementById('pc-notes').value.trim()
        };
        const res = await fetch(`/api/admin/leads/${id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.error || 'Could not save update');

        const idx = allLeadsCache.findIndex((l) => l.id === id);
        if (idx !== -1 && data.lead) {
            allLeadsCache[idx] = { ...allLeadsCache[idx], ...data.lead };
        }
        if (currentLeadId === id) {
            const detailBadges = document.getElementById('detail-badges');
            const updatedLead = allLeadsCache.find((l) => l.id === id);
            if (detailBadges && updatedLead) {
                detailBadges.innerHTML = formatDetailHeaderBadges(updatedLead);
            }
        }
        closePostCallModal();
        renderLeads();
        renderCrmPanel();
    } catch (err) {
        alert('Failed to save post-call update: ' + err.message);
    } finally {
        if (btn) { btn.disabled = false; btn.innerText = 'Update Status'; }
    }
}

async function markFollowupDone(leadId) {
    try {
        const res = await fetch(`/api/admin/leads/${leadId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ followup_done: true })
        });
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.error || 'Update failed');
        const idx = allLeadsCache.findIndex((l) => l.id === leadId);
        if (idx !== -1 && data.lead) {
            allLeadsCache[idx] = { ...allLeadsCache[idx], ...data.lead };
        }
        renderLeads();
        renderCrmPanel();
    } catch (err) {
        alert('Failed to mark follow-up done: ' + err.message);
    }
}

window.uploadAiProfileSamplePhotos = uploadAiProfileSamplePhotos;
window.removeAiProfileSamplePhoto = removeAiProfileSamplePhoto;
window.enforceMinBudget = enforceMinBudget;
window.openCrmAddModal = openCrmAddModal;
window.setCrmSourceTab = setCrmSourceTab;
window.setCrmTypeFilter = setCrmTypeFilter;
window.setCrmStageFilter = setCrmStageFilter;
window.setCrmPriorityFilter = setCrmPriorityFilter;
window.onCrmMonthChange = onCrmMonthChange;
window.copyLeadPhoneQuick = copyLeadPhoneQuick;
window.triggerCallFromPostCall = triggerCallFromPostCall;
window.openChatFromPostCall = openChatFromPostCall;
window.copyPhoneFromPostCall = copyPhoneFromPostCall;
window.openFullProfileFromPostCall = openFullProfileFromPostCall;
window.schedulePostCallPrompt = schedulePostCallPrompt;
window.selectPostCallOutcome = selectPostCallOutcome;
window.selectPostCallStage = selectPostCallStage;
window.applyPostCallPreset = applyPostCallPreset;
window.clearPostCallFollowup = clearPostCallFollowup;
window.openPostCallModal = openPostCallModal;
window.closePostCallModal = closePostCallModal;
window.savePostCallUpdate = savePostCallUpdate;
window.markFollowupDone = markFollowupDone;
window.openAdPreviewModal = openAdPreviewModal;
window.viewCampaignDetails = openAdPreviewModal;
window.closeAdPreviewModal = closeAdPreviewModal;
window.switchAdPreviewTab = switchAdPreviewTab;
window.openWhatsAppDestPreviewModal = openWhatsAppDestPreviewModal;
window.closeWhatsAppDestPreviewModal = closeWhatsAppDestPreviewModal;
window.toggleGeoRegionPriority = toggleGeoRegionPriority;
window.pinCurrentLocation = pinCurrentLocation;
window.updatePlacementIgStatus = updatePlacementIgStatus;
window.isLeadDealWon = isLeadDealWon;
window.formatDetailHeaderBadges = formatDetailHeaderBadges;

window.toggleCrmPanel = toggleCrmPanel;
window.showCrmPanel = showCrmPanel;
window.hideCrmPanel = hideCrmPanel;
window.setCrmFilter = setCrmFilter;
window.onCrmSearchInput = onCrmSearchInput;
window.clearCrmSearch = clearCrmSearch;
window.onCrmSortChange = onCrmSortChange;
window.openChatFromCrm = openChatFromCrm;
window.updateCrmCallStatus = updateCrmCallStatus;
window.openCrmEditModal = openCrmEditModal;
window.closeCrmEditModal = closeCrmEditModal;
window.syncCrmEditScore = syncCrmEditScore;
window.saveCrmLeadEdit = saveCrmLeadEdit;
window.toggleVoiceRecording = toggleVoiceRecording;
window.stopAndPreviewRecording = stopAndPreviewRecording;
window.cancelVoiceRecording = cancelVoiceRecording;
window.confirmSendVoiceRecording = confirmSendVoiceRecording;
window.requestAppNotifications = requestAppNotifications;
window.closeInsightsModal = closeInsightsModal;
window.viewCampaignInsights = viewCampaignInsights;
window.toggleAi = toggleAi;
window.toggleBulkPanel = toggleBulkPanel;
window.onBulkCountryCodeChange = onBulkCountryCodeChange;
window.refreshBulkNumbersPreview = refreshBulkNumbersPreview;
window.toggleBulkInvalidList = toggleBulkInvalidList;
window.applyBulkNumbersClean = applyBulkNumbersClean;
window.clearBulkNumbersBox = clearBulkNumbersBox;
window.loadCrmLeadsIntoBulk = loadCrmLeadsIntoBulk;
window.handleBulkContactsFileImport = handleBulkContactsFileImport;
window.extractBulkNumbersWithAI = extractBulkNumbersWithAI;
window.switchBulkResultTab = switchBulkResultTab;
window.cancelActiveBulkBroadcast = cancelActiveBulkBroadcast;
window.retryFailedBulkNumbers = retryFailedBulkNumbers;
window.copyBulkResultNumbers = copyBulkResultNumbers;
window.downloadBulkCsvReport = downloadBulkCsvReport;
window.sendBulkBroadcast = sendBulkBroadcast;
window.recoverAlreadySentBroadcast = recoverAlreadySentBroadcast;
window.handleBulkHeaderImageChange = handleBulkHeaderImageChange;
window.handleBulkHeaderUrlInput = handleBulkHeaderUrlInput;
window.clearBulkHeaderImage = clearBulkHeaderImage;
window.setBulkSendMode = setBulkSendMode;
window.applyBulkSchedulePreset = applyBulkSchedulePreset;
window.updateBulkScheduleLabel = updateBulkScheduleLabel;
window.updateBulkLivePreview = updateBulkLivePreview;
window.loadBulkTemplates = loadBulkTemplates;
window.onBulkTemplateSelect = onBulkTemplateSelect;
window.openWaTemplateModal = openWaTemplateModal;
window.closeWaTemplateModal = closeWaTemplateModal;
window.sanitizeWaTplNameInput = sanitizeWaTplNameInput;
window.onWaTplHeaderTypeChange = onWaTplHeaderTypeChange;
window.updateWaTplCharCounts = updateWaTplCharCounts;
window.handleWaTplHeaderImageChange = handleWaTplHeaderImageChange;
window.updateWaTplLivePreview = updateWaTplLivePreview;
window.editMetaTemplate = editMetaTemplate;
window.selectWaTplCategory = selectWaTplCategory;
window.selectWaTplSubType = selectWaTplSubType;
window.goWaTplStep = goWaTplStep;
window.onWaTplFooterLeft = onWaTplFooterLeft;
window.validateWaTplField = validateWaTplField;
window.wrapWaTplBodySelection = wrapWaTplBodySelection;
window.insertWaTplVariable = insertWaTplVariable;
window.toggleWaTplAddBtnMenu = toggleWaTplAddBtnMenu;
window.addWaTplButton = addWaTplButton;
window.updateWaTplButtonField = updateWaTplButtonField;
window.removeWaTplButton = removeWaTplButton;
window.addWaTplCarouselCard = addWaTplCarouselCard;
window.removeWaTplCarouselCard = removeWaTplCarouselCard;
window.updateWaTplCarouselField = updateWaTplCarouselField;
window.handleWaTplCarouselImage = handleWaTplCarouselImage;
window.submitNewMetaTemplate = submitNewMetaTemplate;
window.useMetaTemplateFromModal = useMetaTemplateFromModal;
window.deleteMetaTemplate = deleteMetaTemplate;
window.toggleDarkMode = toggleDarkMode;

let appBrandName = 'WhatsApp CRM';

async function loadDynamicBranding() {
    try {
        const res = await fetch('/api/branding');
        if (!res.ok) return;
        const data = await res.json();
        const name = (data.companyName || '').trim() || 'WhatsApp CRM';
        appBrandName = name;
        document.title = `${name} - WhatsApp CRM & Dashboard`;
        const navEl = document.getElementById('brand-name-nav');
        if (navEl) navEl.innerText = name;
        const emptyEl = document.getElementById('brand-name-empty');
        if (emptyEl) emptyEl.innerText = `${name} WhatsApp`;
        const pinEl = document.getElementById('brand-name-pin');
        if (pinEl) pinEl.innerText = name;
        const previewBrand = document.getElementById('preview-brand-name');
        if (previewBrand) previewBrand.innerText = name;
        const previewHeadline = document.getElementById('preview-headline');
        if (previewHeadline && !document.getElementById('camp-headline')?.value) {
            previewHeadline.innerText = `Chat with ${name}`;
        }
        const wpWelcome = document.getElementById('wp-preview-welcome');
        if (wpWelcome) wpWelcome.innerText = `Sure! Welcome to ${name}. ✓✓`;
    } catch (e) {}
}

// Initial load with authentication verification
loadDynamicBranding();
checkAuthOnStartup();

// Automatic Live Sync: Poll every 4 seconds ONLY when tab is visible & unlocked (saves battery, CPU & Firestore reads)
function isDashboardUnlocked() {
    const lock = document.getElementById('pin-lock-overlay');
    return Boolean(adminToken && (!lock || lock.style.display === 'none'));
}

setInterval(() => {
    if (!document.hidden && isDashboardUnlocked()) {
        fetchLeads(true); // silent polling (skips DOM redraw if nothing changed)
    }
}, 4000);

document.addEventListener('visibilitychange', () => {
    if (!document.hidden && isDashboardUnlocked()) {
        fetchLeads(true);
    }
});

