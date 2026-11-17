// ==================== API CONFIGURATION ====================
let authToken = localStorage.getItem('authToken');
let currentUser = null;

// Tracked Shipments History (stored in localStorage)
let trackedShipmentsHistory = JSON.parse(localStorage.getItem('trackedShipmentsHistory') || '[]');

// ==================== API HELPER ====================
async function apiRequest(endpoint, method = 'GET', data = null) {
    const url = `/api${endpoint}`;
    const headers = {
        'Content-Type': 'application/json'
    };
    
    if (authToken) {
        headers['Authorization'] = `Bearer ${authToken}`;
    }
    
    const options = {
        method,
        headers,
        body: data ? JSON.stringify(data) : null
    };
    
    try {
        console.log(`📡 API Call: ${method} ${url}`);
        const response = await fetch(url, options);
        
        if (!response.ok) {
            const error = await response.json().catch(() => ({ error: 'Unknown error' }));
            throw new Error(error.error || `HTTP ${response.status}`);
        }
        
        return await response.json();
    } catch (error) {
        console.error('❌ API Error:', error);
        throw new Error(error.message || 'Failed to connect to server');
    }
}

// ==================== PUSH NOTIFICATIONS ====================
// Lets the phone/browser show a real notification (even outside the tab).
let swRegistration = null;

function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = atob(base64);
    return Uint8Array.from([...rawData].map(c => c.charCodeAt(0)));
}

async function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return null;
    try {
        swRegistration = await navigator.serviceWorker.register('/service-worker.js');

        // When a NEW service worker takes control (i.e. we just shipped an
        // update), reload once automatically so the page always ends up
        // running the latest code — no manual hard-refresh needed.
        if (!navigator.serviceWorker._traxReloadListenerAdded) {
            navigator.serviceWorker._traxReloadListenerAdded = true;
            let hasReloaded = sessionStorage.getItem('traxSwReloaded') === '1';
            navigator.serviceWorker.addEventListener('controllerchange', () => {
                if (hasReloaded) return;
                hasReloaded = true;
                sessionStorage.setItem('traxSwReloaded', '1');
                window.location.reload();
            });
        }

        // Ask the browser to check for a new service-worker.js right away
        // (browsers normally only check occasionally on their own).
        swRegistration.update().catch(() => {});

        return swRegistration;
    } catch (error) {
        console.warn('Service worker registration failed:', error.message);
        return null;
    }
}

// Prompts for notification permission (if not already answered) and
// registers this device to receive push notifications for the given
// email. Safe to call multiple times — it's a no-op once already
// subscribed, and it never blocks or throws into the caller.
async function subscribeToPushNotifications(email) {
    if (!email) return;
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
        // Browser/OS doesn't support Web Push here (e.g. Safari on iOS
        // only supports this once the site is added to the Home Screen).
        return;
    }

    try {
        if (Notification.permission === 'denied') return;

        const registration = swRegistration || await registerServiceWorker();
        if (!registration) return;

        if (Notification.permission === 'default') {
            const permission = await Notification.requestPermission();
            if (permission !== 'granted') return;
        }
        if (Notification.permission !== 'granted') return;

        const keyResponse = await apiRequest('/push/vapid-public-key', 'GET');
        if (!keyResponse.publicKey) return; // server-side push not configured yet

        let subscription = await registration.pushManager.getSubscription();
        if (!subscription) {
            subscription = await registration.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: urlBase64ToUint8Array(keyResponse.publicKey)
            });
        }

        await apiRequest('/push/subscribe', 'POST', { email, subscription: subscription.toJSON() });
    } catch (error) {
        // Never let a push-subscription failure disrupt signup/login.
        console.warn('Push subscription failed (non-blocking):', error.message);
    }
}

document.addEventListener('DOMContentLoaded', registerServiceWorker);

// Some deployments still have an old "APX/RapidEx Tracking #" optional
// field in the create-shipment form. It's no longer needed (RapidEx IDs
// are now auto-generated for every shipment), so remove it from the DOM
// on load — this works no matter how that field's HTML is structured.
document.addEventListener('DOMContentLoaded', () => {
    const oldField = document.getElementById('apxTrackingNumber');
    if (oldField) {
        // Remove the closest reasonable wrapper (form-group/section/div),
        // falling back to just the input itself if no wrapper is found.
        const wrapper = oldField.closest('.form-section, .form-group, .form-row, div') || oldField;
        wrapper.remove();
    }
});

// ==================== TRACKED SHIPMENTS HISTORY FUNCTIONS ====================
function saveTrackedShipment(trackingNumber, shipmentData) {
    const existingIndex = trackedShipmentsHistory.findIndex(s => s.trackingNumber === trackingNumber);
    
    const trackedEntry = {
        trackingNumber: trackingNumber,
        customerCNumber: shipmentData.customerCNumber || null,
        latestStatus: shipmentData.latestStatus,
        latestLocation: shipmentData.latestLocation,
        lastUpdate: shipmentData.lastUpdate,
        timestamp: new Date().toISOString(),
        data: shipmentData
    };
    
    if (existingIndex !== -1) {
        trackedShipmentsHistory[existingIndex] = trackedEntry;
    } else {
        trackedShipmentsHistory.unshift(trackedEntry);
    }
    
    if (trackedShipmentsHistory.length > 20) {
        trackedShipmentsHistory = trackedShipmentsHistory.slice(0, 20);
    }
    
    localStorage.setItem('trackedShipmentsHistory', JSON.stringify(trackedShipmentsHistory));
    console.log('✅ Saved to tracked history:', trackingNumber);
}

function getTrackedShipmentsHistory() {
    return trackedShipmentsHistory;
}

function clearTrackedHistory() {
    trackedShipmentsHistory = [];
    localStorage.setItem('trackedShipmentsHistory', JSON.stringify(trackedShipmentsHistory));
}

// ==================== PARTICLES ====================
function createParticles() {
    const container = document.getElementById('particles');
    if (!container) return;
    container.innerHTML = '';
    // 60 always-running animated particles was the main cause of lag on phones/low-end PCs.
    // Use far fewer, and none at all if the device asks for reduced motion.
    const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const isSmallScreen = window.innerWidth < 768;
    const particleCount = reduceMotion ? 0 : (isSmallScreen ? 8 : 18);
    for (let i = 0; i < particleCount; i++) {
        const particle = document.createElement('div');
        particle.classList.add('particle');
        const size = Math.random() * 6 + 2;
        particle.style.width = size + 'px';
        particle.style.height = size + 'px';
        particle.style.left = Math.random() * 100 + '%';
        particle.style.animationDuration = Math.random() * 15 + 8 + 's';
        particle.style.animationDelay = Math.random() * 10 + 's';
        particle.style.opacity = Math.random() * 0.5 + 0.2;
        container.appendChild(particle);
    }
}

// ==================== BACKGROUND ====================
// PERFORMANCE: the welcome page and the dashboard are fully opaque, so the
// background photo, the floating particles and the dark overlay behind them
// are never visible there. We only load/render them while the login/signup
// screen (which is see-through) is open. This avoids downloading a large
// remote photo on every visit and removes always-running hidden animations.
const AUTH_BG_URL = "https://images.unsplash.com/photo-1566576912321-d4a1ef2cf5e7?q=60&w=1280&auto=format";

function setBackdropLayers(visible) {
    ['dynamicBg', 'particles'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = visible ? '' : 'none';
    });
    const overlay = document.querySelector('.bg-overlay-dark');
    if (overlay) overlay.style.display = visible ? '' : 'none';
}

function updateBackgroundForWelcome() {
    setBackdropLayers(false);
}

function updateBackgroundForAuth() {
    setBackdropLayers(true);
    document.getElementById('dynamicBg').style.backgroundImage = `url('${AUTH_BG_URL}')`;
}

function updateBackgroundForDashboard() {
    setBackdropLayers(false);
}

// Quietly fetch the login-screen photo while the browser is idle, so it
// appears instantly when the user taps Login (and never delays page load).
(function preloadAuthBackground() {
    const load = () => { const img = new Image(); img.decoding = 'async'; img.src = AUTH_BG_URL; };
    window.addEventListener('load', () => {
        if ('requestIdleCallback' in window) requestIdleCallback(load, { timeout: 5000 });
        else setTimeout(load, 3000);
    });
})();

// ==================== SCREEN MANAGEMENT ====================
function showWelcome() {
    document.documentElement.classList.remove('has-session');
    document.getElementById('welcomeScreen').classList.remove('hide');
    document.getElementById('authScreen').classList.remove('active');
    document.getElementById('dashboard').classList.remove('active');
    updateBackgroundForWelcome();
}

function showAuth() {
    document.documentElement.classList.remove('has-session');
    document.getElementById('welcomeScreen').classList.add('hide');
    document.getElementById('authScreen').classList.add('active');
    document.getElementById('dashboard').classList.remove('active');
    updateBackgroundForAuth();
}

function showAuthTab(tab) {
    showAuth();
    setAuthView(tab);
}

// Forces exactly ONE of login / signup to be visible at a time.
// Uses inline styles (not just CSS classes) so it can never be overridden
// by a stale class or a conflicting toggle elsewhere in the code.
function setAuthView(view) {
    const forms = {
        login: document.getElementById('loginForm'),
        signup: document.getElementById('signupForm')
    };
    Object.keys(forms).forEach(key => {
        const el = forms[key];
        if (!el) return;
        if (key === view) {
            el.style.display = 'block';
            el.classList.add('active');
        } else {
            el.style.display = 'none';
            el.classList.remove('active');
        }
    });

    document.querySelectorAll('.auth-tab').forEach(t => {
        t.classList.toggle('active', t.dataset.tab === view);
    });
}

function showDashboard() {
    document.getElementById('welcomeScreen').classList.add('hide');
    document.getElementById('authScreen').classList.remove('active');
    document.getElementById('dashboard').classList.add('active');
    updateBackgroundForDashboard();
    if (currentUser) {
        const displayName = currentUser.name || currentUser.email.split('@')[0];
        document.getElementById('userName').innerText = displayName;
        const avatarEl = document.getElementById('userAvatarInitial');
        if (avatarEl) avatarEl.innerText = displayName.charAt(0).toUpperCase();
    }
    loadDashboardContent();
}

function showLoading(show) {
    const overlay = document.getElementById('loadingOverlay');
    if (show) {
        overlay.classList.add('active');
    } else {
        overlay.classList.remove('active');
    }
}

// ==================== TOAST NOTIFICATION ====================
function showToast(message, type = 'error') {
    const existingToast = document.querySelector('.toast-notification');
    if (existingToast) {
        existingToast.remove();
    }
    
    const toast = document.createElement('div');
    toast.className = `toast-notification toast-${type}`;
    
    const icon = type === 'error' ? '❌' : type === 'success' ? '✅' : '⚠️';
    const bgColor = type === 'error' ? '#dc2626' : type === 'success' ? '#16a34a' : '#f59e0b';
    
    toast.innerHTML = `
        <div style="display: flex; align-items: center; gap: 12px; background: white; padding: 16px 24px; border-radius: 16px; box-shadow: 0 20px 60px rgba(0,0,0,0.3); border-left: 5px solid ${bgColor}; min-width: 300px; max-width: 500px;">
            <span style="font-size: 24px;">${icon}</span>
            <div>
                <div style="font-weight: 600; color: #17372c; font-size: 15px;">${message}</div>
            </div>
            <button onclick="this.parentElement.parentElement.remove()" style="background: none; border: none; font-size: 20px; cursor: pointer; color: #8fa89b; margin-left: auto;">&times;</button>
        </div>
    `;
    
    toast.style.cssText = `
        position: fixed;
        top: 30px;
        right: 30px;
        z-index: 99999;
        animation: slideInRight 0.5s cubic-bezier(0.2, 0.9, 0.4, 1.1);
        font-family: 'Inter', sans-serif;
    `;
    
    if (!document.getElementById('toastStyles')) {
        const style = document.createElement('style');
        style.id = 'toastStyles';
        style.textContent = `
            @keyframes slideInRight {
                from { transform: translateX(100px); opacity: 0; }
                to { transform: translateX(0); opacity: 1; }
            }
            @keyframes slideOutRight {
                from { transform: translateX(0); opacity: 1; }
                to { transform: translateX(100px); opacity: 0; }
            }
        `;
        document.head.appendChild(style);
    }
    
    document.body.appendChild(toast);
    
    setTimeout(() => {
        if (toast.parentElement) {
            toast.style.animation = 'slideOutRight 0.5s cubic-bezier(0.2, 0.9, 0.4, 1.1) forwards';
            setTimeout(() => toast.remove(), 500);
        }
    }, 5000);
}

// ==================== AUTH ====================
async function signup(name, email, phone, password) {
    if (!name || !email || !phone || !password) {
        showToast('Please fill in all fields', 'error');
        return;
    }
    
    if (password.length < 6) {
        showToast('Password must be at least 6 characters', 'error');
        return;
    }
    
    showLoading(true);
    try {
        const result = await apiRequest('/auth/signup', 'POST', { name, email, phone, password });
        showLoading(false);
        authToken = result.token;
        currentUser = result.user;
        localStorage.setItem('authToken', authToken);
        localStorage.setItem('currentUser', JSON.stringify(currentUser));
        showToast(`Welcome, ${currentUser.name}! 🎉`, 'success');
        showDashboard();
    } catch (error) {
        showLoading(false);
        if (error.message.toLowerCase().includes('email already exists') || 
            error.message.toLowerCase().includes('duplicate') ||
            error.message.toLowerCase().includes('email already registered')) {
            showToast('This email is already registered. Please login instead.', 'error');
            setTimeout(() => {
                setAuthView('login');
                const loginEmail = document.getElementById('loginEmail');
                if (loginEmail) loginEmail.value = email;
            }, 1000);
        } else {
            showToast(error.message || 'Signup failed. Please try again.', 'error');
        }
    }
}

async function login(email, password) {
    if (!email || !password) {
        showToast('Please enter email and password', 'error');
        return;
    }
    
    showLoading(true);
    try {
        const result = await apiRequest('/auth/login', 'POST', { email, password });
        authToken = result.token;
        currentUser = result.user;
        localStorage.setItem('authToken', authToken);
        localStorage.setItem('currentUser', JSON.stringify(currentUser));
        showLoading(false);
        showToast(`Welcome back, ${currentUser.name}! 👋`, 'success');
        showDashboard();
    } catch (error) {
        showLoading(false);
        if (error.message.toLowerCase().includes('invalid credentials') || 
            error.message.toLowerCase().includes('invalid email') ||
            error.message.toLowerCase().includes('user not found')) {
            showToast('Invalid email or password. Please try again.', 'error');
        } else {
            showToast(error.message || 'Login failed. Please try again.', 'error');
        }
    }
}

function logout() {
    authToken = null;
    currentUser = null;
    localStorage.removeItem('authToken');
    localStorage.removeItem('currentUser');
    showWelcome();
    const welcomeInput = document.getElementById('welcomeTrackInput');
    if (welcomeInput) welcomeInput.value = '';
    const welcomeResult = document.getElementById('welcomeTrackResult');
    if (welcomeResult) welcomeResult.innerHTML = '';
    showToast('Logged out successfully', 'success');
}

// ==================== DASHBOARD ====================
async function loadDashboardContent() {
    const activePage = document.querySelector('.nav-btn.active').dataset.page;
    
    switch (activePage) {
        case 'profile': await loadProfilePage(); break;
        case 'track': loadTrackPage(); break;
        case 'shipments': await loadShipmentsPage(); break;
        case 'tracked': loadTrackedHistoryPage(); break;
        case 'contact': loadContactPage(); break;
        default: loadProfilePage();
    }
}

async function loadProfilePage() {
    const content = document.getElementById('dashboardContent');
    const initial = (currentUser?.name || currentUser?.email || 'U').charAt(0).toUpperCase();
    try {
        content.innerHTML = `
            <div class="profile-banner-v2">
                <div class="profile-avatar">${initial}</div>
                <div class="profile-banner-info">
                    <h2>${escapeHtml(currentUser?.name || '')}</h2>
                    <p><i class="fas fa-envelope"></i> ${escapeHtml(currentUser?.email || '')}</p>
                    <span class="profile-banner-company">Route3 Logistics</span>
                </div>
                <span class="active-account-badge"><i class="fas fa-circle"></i> Active Account</span>
            </div>
            <div class="profile-card">
                <div class="profile-header">
                    <div class="profile-title-block">
                        <h2>Account Details</h2>
                        <p>Manage your personal information</p>
                    </div>
                    <button onclick="editProfile()" class="edit-profile-btn">
                        <i class="fas fa-pen"></i> Edit Profile
                    </button>
                </div>
                <div class="profile-grid">
                    <div class="profile-field">
                        <label>Full Name</label>
                        <div class="input-icon-wrap">
                            <i class="fas fa-user"></i>
                            <input type="text" value="${escapeHtml(currentUser?.name || '')}" readonly>
                        </div>
                    </div>
                    <div class="profile-field">
                        <label>Email Address</label>
                        <div class="input-icon-wrap">
                            <i class="fas fa-envelope"></i>
                            <input type="email" value="${escapeHtml(currentUser?.email || '')}" readonly>
                        </div>
                    </div>
                    <div class="profile-field">
                        <label>Phone Number</label>
                        <div class="input-icon-wrap">
                            <i class="fas fa-phone"></i>
                            <input type="tel" value="${escapeHtml(currentUser?.phone || '')}" readonly>
                        </div>
                    </div>
                    <div class="profile-field">
                        <label>Company</label>
                        <div class="input-icon-wrap">
                            <i class="fas fa-building"></i>
                            <input type="text" value="Route3 Logistics" readonly>
                        </div>
                    </div>
                </div>
            </div>
        `;
    } catch (error) {
        content.innerHTML = `<div class="profile-card"><p style="color: #991b1b;">⚠️ Error: ${error.message}</p></div>`;
    }
}

async function editProfile() {
    const content = document.getElementById('dashboardContent');
    const initial = (currentUser?.name || currentUser?.email || 'U').charAt(0).toUpperCase();
    try {
        content.innerHTML = `
            <div class="profile-banner-v2">
                <div class="profile-avatar">${initial}</div>
                <div class="profile-banner-info">
                    <h2>${escapeHtml(currentUser?.name || '')}</h2>
                    <p><i class="fas fa-envelope"></i> ${escapeHtml(currentUser?.email || '')}</p>
                    <span class="profile-banner-company">Route3 Logistics</span>
                </div>
                <span class="active-account-badge"><i class="fas fa-circle"></i> Active Account</span>
            </div>
            <div class="profile-card">
                <div class="profile-header">
                    <div class="profile-title-block">
                        <h2>Edit Profile</h2>
                        <p>Update your personal information</p>
                    </div>
                    <button onclick="loadProfilePage()" class="edit-profile-btn cancel-btn">Cancel</button>
                </div>
                <form id="profileEditForm">
                    <div class="profile-grid">
                        <div class="profile-field">
                            <label>Full Name</label>
                            <div class="input-icon-wrap">
                                <i class="fas fa-user"></i>
                                <input type="text" id="editName" value="${escapeHtml(currentUser?.name || '')}" required>
                            </div>
                        </div>
                        <div class="profile-field">
                            <label>Email Address</label>
                            <div class="input-icon-wrap">
                                <i class="fas fa-envelope"></i>
                                <input type="email" id="editEmail" value="${escapeHtml(currentUser?.email || '')}" required>
                            </div>
                        </div>
                        <div class="profile-field">
                            <label>Phone Number</label>
                            <div class="input-icon-wrap">
                                <i class="fas fa-phone"></i>
                                <input type="tel" id="editPhone" value="${escapeHtml(currentUser?.phone || '')}" required>
                            </div>
                        </div>
                        <div class="profile-field">
                            <label>New Password (optional)</label>
                            <div class="input-icon-wrap">
                                <i class="fas fa-lock"></i>
                                <input type="password" id="editPassword" placeholder="Min 6 characters">
                            </div>
                        </div>
                    </div>
                    <button type="submit" class="btn-primary" style="margin-top: 20px; width: 100%;">Save Changes</button>
                </form>
            </div>
        `;
        document.getElementById('profileEditForm').addEventListener('submit', saveProfileChanges);
    } catch (error) {
        content.innerHTML = `<div class="profile-card"><p>Error: ${error.message}</p></div>`;
    }
}

async function saveProfileChanges(e) {
    e.preventDefault();
    const name = document.getElementById('editName').value.trim();
    const email = document.getElementById('editEmail').value.trim();
    const phone = document.getElementById('editPhone').value.trim();
    const password = document.getElementById('editPassword').value;
    
    if (!name || !email || !phone) {
        showToast('Please fill all fields', 'error');
        return;
    }
    
    showLoading(true);
    try {
        const updateData = { name, email, phone };
        if (password && password.length >= 6) updateData.password = password;
        
        const result = await apiRequest('/auth/update-profile', 'PUT', updateData);
        currentUser = result.user;
        localStorage.setItem('currentUser', JSON.stringify(currentUser));
        document.getElementById('userName').innerText = currentUser.name;
        const avatarEl = document.getElementById('userAvatarInitial');
        if (avatarEl) avatarEl.innerText = (currentUser.name || '').charAt(0).toUpperCase();
        showToast('Profile updated successfully! ✅', 'success');
        loadProfilePage();
    } catch (error) {
        showToast('Error: ' + error.message, 'error');
    } finally {
        showLoading(false);
    }
}

function loadTrackPage() {
    const content = document.getElementById('dashboardContent');
    content.innerHTML = `
        <div class="track-form">
            <div class="track-hero-icon"><i class="fas fa-location-dot"></i></div>
            <h3>Live Tracking</h3>
            <p>Enter your Tracking ID or Customer C/N for real-time updates</p>
            <div class="track-input-group">
                <input type="text" id="trackingInput" placeholder="Enter tracking ID (e.g. TRX8112093623)">
                <button onclick="trackShipment()"><i class="fas fa-location-dot"></i> Track</button>
            </div>
        </div>
        <div id="trackingResult"></div>
    `;
}

// Safety net: never show upstream carrier names on the tracking page,
// even if an old cached response still contains them.
function brandSafe(text) {
    if (!text) return text;
    return String(text).replace(
        /(?:apx|smart[\s-]?cargo|rapid[\s-]?ex(?:press)?|route[\s-]?3)(?![\w-]*\.[a-z])((?:\s+(?:logistics|facility)\b)+)?/gi,
        (m, suffix) => suffix ? 'ROUTE3 Logistics' : 'ROUTE3'
    );
}

function escapeHtml(str) {
    if (!str) return '';
    return str.replace(/[&<>]/g, function(m) {
        if (m === '&') return '&amp;';
        if (m === '<') return '&lt;';
        if (m === '>') return '&gt;';
        return m;
    });
}

// ==================== PROFESSIONAL TRACKING DISPLAY (WITH C/N NUMBER) ====================
function displayTrackingInfo(shipment, resultDiv) {
    const sortedTimeline = [...(shipment.timeline || [])].sort((a, b) => 
        new Date(a.rawTimeForSort || a.date) - new Date(b.rawTimeForSort || b.date)
    );
    
    const isVerifiedReal = shipment.isVerified === true || shipment.isRealData === true;
    let sourceBadge = isVerifiedReal
        ? `
        <span class="source-badge real">
            <i class="fas fa-check-circle"></i> 
            Verified Data
        </span>
        `
        : `
        <span class="source-badge warn">
            <i class="fas fa-exclamation-triangle"></i> 
            Unverified
        </span>
        `;
    
    let timelineRows = '';
    sortedTimeline.forEach((event, index) => {
        const isCurrent = index === sortedTimeline.length - 1;
        const rowClass = isCurrent ? 'current-event' : '';
        const dotClass = isCurrent ? 'active' : '';
        const badgeHtml = isCurrent ? '<span class="current-badge">Current</span>' : '';
        
        timelineRows += `
            <tr class="${rowClass}">
                <td>
                    <span class="timeline-dot ${dotClass}"></span>
                </td>
                <td>
                    <strong>${escapeHtml(brandSafe(event.status))}</strong>
                    ${badgeHtml}
                </td>
                <td>
                    <i class="fas fa-map-marker-alt"></i>
                    ${escapeHtml(brandSafe(event.location))}
                </td>
                <td>
                    <i class="far fa-calendar-alt"></i>
                    ${escapeHtml(event.date)}${event.time ? ' ' + escapeHtml(event.time) : ''}
                </td>
            </tr>
        `;
    });
    
    // Build number display section
    let numberDisplay = `
        <div class="tracking-number-large">
            <i class="fas fa-qrcode"></i>
            <span>${escapeHtml(shipment.displayNumber || shipment.trackingNumber)}</span>
            ${sourceBadge}
        </div>
    `;
    
    // If C/N number exists, show it below
    let cnDisplay = '';
    if (shipment.customerCNumber) {
        cnDisplay = `
            <div style="margin-top: 8px; font-size: 13px; color: #5d7367; display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                <span style="font-weight: 600; color: #0b3d2a;">Customer C/N:</span>
                <span style="background: #f1f7f4; padding: 2px 12px; border-radius: 4px; font-family: monospace; font-weight: 600; color: #17372c;">${escapeHtml(shipment.customerCNumber)}</span>
                <span style="font-size: 11px; color: #8fa89b;">(Give this to customer for tracking)</span>
            </div>
        `;
    }
    if (shipment.rapidexId) {
        cnDisplay += `
            <div style="margin-top: 8px; font-size: 13px; color: #5d7367; display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                <span style="font-weight: 600; color: #0b3d2a;">ROUTE3 ID:</span>
                <span style="background: #eaf7f0; padding: 2px 12px; border-radius: 4px; font-family: monospace; font-weight: 600; color: #138553;">${escapeHtml(shipment.rapidexId)}</span>
                <span style="font-size: 11px; color: #8fa89b;">(Also trackable with this number)</span>
            </div>
        `;
    }
    
    // Show which number was searched with
    let searchInfo = '';
    if (shipment.searchedWith) {
        searchInfo = `
            <div style="font-size: 11px; color: #8fa89b; margin-top: 4px;">
                <i class="fas fa-info-circle"></i> Searched with: ${escapeHtml(brandSafe(shipment.searchedWith))}
            </div>
        `;
    }
    
    resultDiv.innerHTML = `
        <div class="tracking-card">
            <div class="tracking-header">
                <div style="display: flex; flex-direction: column; gap: 4px;">
                    ${numberDisplay}
                    ${cnDisplay}
                    ${searchInfo}
                </div>
                <div style="display: flex; gap: 8px; flex-wrap: wrap;">
                    <button onclick="refreshTrackingData('${escapeHtml(shipment.trackingNumber)}')" class="refresh-btn">
                        <i class="fas fa-sync-alt"></i> Refresh
                    </button>
                </div>
            </div>
            
            <div class="timeline-container">
                <h4><i class="fas fa-history"></i> Tracking History</h4>
                <div style="overflow-x: auto;">
                    <table class="timeline-table">
                        <thead>
                            <tr>
                                <th></th>
                                <th>Event</th>
                                <th>Location</th>
                                <th>Date &amp; Time</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${timelineRows || '<tr><td colspan="4" style="text-align: center; padding: 30px; color: #6b7a8a;">No timeline data available</td></tr>'}
                        </tbody>
                    </table>
                </div>
            </div>
        </div>
    `;
}

// ==================== TRACK SHIPMENT ====================
async function trackShipment() {
    const input = document.getElementById('trackingInput');
    const trackingNumber = input?.value.trim();
    
    if (!trackingNumber) {
        showToast('Please enter a tracking number or Customer C/N', 'error');
        return;
    }
    
    const resultDiv = document.getElementById('trackingResult');
    if (!resultDiv) return;
    
    showLoading(true);
    try {
        const shipment = await apiRequest(`/track/${trackingNumber}`, 'GET');
        saveTrackedShipment(trackingNumber, shipment);
        displayTrackingInfo(shipment, resultDiv);
        showToast(`✅ Tracking found for ${trackingNumber}`, 'success');
    } catch (error) {
        resultDiv.innerHTML = `
            <div class="tracking-card" style="background: linear-gradient(135deg, #991b1b, #7f1d1d); color: white; border: none;">
                <div style="display: flex; align-items: center; gap: 16px;">
                    <i class="fas fa-exclamation-triangle" style="font-size: 32px;"></i>
                    <div>
                        <h4 style="color: white;">Not Found</h4>
                        <p style="color: #fca5a5; margin: 0;">${error.message}</p>
                    </div>
                </div>
            </div>
        `;
        showToast('❌ Tracking number not found', 'error');
    } finally {
        showLoading(false);
    }
}

// ==================== WELCOME TRACK ====================
async function welcomeTrackShipment(trackingNumber) {
    const input = document.getElementById('welcomeTrackInput');
    const number = (trackingNumber || input?.value || '').trim();

    if (!number) {
        showToast('Please enter a tracking number or Customer C/N', 'error');
        return;
    }

    if (input) input.value = number;

    const resultDiv = document.getElementById('welcomeTrackResult');
    if (!resultDiv) return;

    showLoading(true);
    try {
        const shipment = await apiRequest(`/track/${number}`, 'GET');
        saveTrackedShipment(number, shipment);
        displayTrackingInfo(shipment, resultDiv);
        resultDiv.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        showToast(`✅ Tracking found for ${number}`, 'success');
    } catch (error) {
        resultDiv.innerHTML = `
            <div class="tracking-card" style="background: linear-gradient(135deg, #991b1b, #7f1d1d); color: white; border: none;">
                <div style="display: flex; align-items: center; gap: 16px;">
                    <i class="fas fa-exclamation-triangle" style="font-size: 32px;"></i>
                    <div>
                        <h4 style="color: white;">Not Found</h4>
                        <p style="color: #fca5a5; margin: 0;">${error.message}</p>
                    </div>
                </div>
            </div>
        `;
        showToast('❌ Tracking number not found', 'error');
    } finally {
        showLoading(false);
    }
}

// ==================== REFRESH TRACKING ====================
async function refreshTrackingData(trackingNumber) {
    showLoading(true);
    try {
        const shipment = await apiRequest(`/track/${trackingNumber}`, 'GET');
        saveTrackedShipment(trackingNumber, shipment);
        
        const resultDiv = document.getElementById('trackingResult') || document.getElementById('welcomeTrackResult');
        
        if (resultDiv) {
            displayTrackingInfo(shipment, resultDiv);
            showToast('Tracking data refreshed ✅', 'success');
        } else {
            const trackBtn = document.querySelector('.nav-btn[data-page="track"]');
            if (trackBtn) {
                trackBtn.click();
                setTimeout(() => {
                    const newResultDiv = document.getElementById('trackingResult');
                    if (newResultDiv) {
                        displayTrackingInfo(shipment, newResultDiv);
                        showToast('Tracking data refreshed ✅', 'success');
                    }
                }, 300);
            } else {
                showToast('Please go to Track Shipment page to refresh', 'error');
            }
        }
    } catch (error) {
        showToast('Error refreshing: ' + error.message, 'error');
    } finally {
        showLoading(false);
    }
}

// ==================== PRINT CURRENT SHIPMENT ====================
function printCurrentShipment() {
    const trackingNumber = document.querySelector('.tracking-number-large span')?.textContent;
    if (trackingNumber) {
        printShipmentFromHistory(trackingNumber);
    } else {
        showToast('No shipment loaded to print', 'error');
    }
}

// ==================== COMPLETE PRINT SHIPMENT FUNCTIONS WITH PDF BUTTON AT BOTTOM ====================
// ==================== QR CODE + BARCODE (scannable) ====================
// QR generator: "qrcode-generator" by Kazuhiko Arase (MIT licence), minified.
const r3qrcode = (function () {
var qrcode=function(){var t=function(t,r){var e=t,n=g[r],o=null,i=0,a=null,u=[],f={},c=function(t,r){o=function(t){for(var r=new Array(t),e=0;e<t;e+=1){r[e]=new Array(t);for(var n=0;n<t;n+=1)r[e][n]=null}return r}(i=4*e+17),l(0,0),l(i-7,0),l(0,i-7),s(),h(),d(t,r),e>=7&&v(t),null==a&&(a=p(e,n,u)),w(a,r)},l=function(t,r){for(var e=-1;e<=7;e+=1)if(!(t+e<=-1||i<=t+e))for(var n=-1;n<=7;n+=1)r+n<=-1||i<=r+n||(o[t+e][r+n]=0<=e&&e<=6&&(0==n||6==n)||0<=n&&n<=6&&(0==e||6==e)||2<=e&&e<=4&&2<=n&&n<=4)},h=function(){for(var t=8;t<i-8;t+=1)null==o[t][6]&&(o[t][6]=t%2==0);for(var r=8;r<i-8;r+=1)null==o[6][r]&&(o[6][r]=r%2==0)},s=function(){for(var t=B.getPatternPosition(e),r=0;r<t.length;r+=1)for(var n=0;n<t.length;n+=1){var i=t[r],a=t[n];if(null==o[i][a])for(var u=-2;u<=2;u+=1)for(var f=-2;f<=2;f+=1)o[i+u][a+f]=-2==u||2==u||-2==f||2==f||0==u&&0==f}},v=function(t){for(var r=B.getBCHTypeNumber(e),n=0;n<18;n+=1){var a=!t&&1==(r>>n&1);o[Math.floor(n/3)][n%3+i-8-3]=a}for(n=0;n<18;n+=1){a=!t&&1==(r>>n&1);o[n%3+i-8-3][Math.floor(n/3)]=a}},d=function(t,r){for(var e=n<<3|r,a=B.getBCHTypeInfo(e),u=0;u<15;u+=1){var f=!t&&1==(a>>u&1);u<6?o[u][8]=f:u<8?o[u+1][8]=f:o[i-15+u][8]=f}for(u=0;u<15;u+=1){f=!t&&1==(a>>u&1);u<8?o[8][i-u-1]=f:u<9?o[8][15-u-1+1]=f:o[8][15-u-1]=f}o[i-8][8]=!t},w=function(t,r){for(var e=-1,n=i-1,a=7,u=0,f=B.getMaskFunction(r),c=i-1;c>0;c-=2)for(6==c&&(c-=1);;){for(var g=0;g<2;g+=1)if(null==o[n][c-g]){var l=!1;u<t.length&&(l=1==(t[u]>>>a&1)),f(n,c-g)&&(l=!l),o[n][c-g]=l,-1==(a-=1)&&(u+=1,a=7)}if((n+=e)<0||i<=n){n-=e,e=-e;break}}},p=function(t,r,e){for(var n=A.getRSBlocks(t,r),o=b(),i=0;i<e.length;i+=1){var a=e[i];o.put(a.getMode(),4),o.put(a.getLength(),B.getLengthInBits(a.getMode(),t)),a.write(o)}var u=0;for(i=0;i<n.length;i+=1)u+=n[i].dataCount;if(o.getLengthInBits()>8*u)throw"code length overflow. ("+o.getLengthInBits()+">"+8*u+")";for(o.getLengthInBits()+4<=8*u&&o.put(0,4);o.getLengthInBits()%8!=0;)o.putBit(!1);for(;!(o.getLengthInBits()>=8*u||(o.put(236,8),o.getLengthInBits()>=8*u));)o.put(17,8);return function(t,r){for(var e=0,n=0,o=0,i=new Array(r.length),a=new Array(r.length),u=0;u<r.length;u+=1){var f=r[u].dataCount,c=r[u].totalCount-f;n=Math.max(n,f),o=Math.max(o,c),i[u]=new Array(f);for(var g=0;g<i[u].length;g+=1)i[u][g]=255&t.getBuffer()[g+e];e+=f;var l=B.getErrorCorrectPolynomial(c),h=k(i[u],l.getLength()-1).mod(l);for(a[u]=new Array(l.getLength()-1),g=0;g<a[u].length;g+=1){var s=g+h.getLength()-a[u].length;a[u][g]=s>=0?h.getAt(s):0}}var v=0;for(g=0;g<r.length;g+=1)v+=r[g].totalCount;var d=new Array(v),w=0;for(g=0;g<n;g+=1)for(u=0;u<r.length;u+=1)g<i[u].length&&(d[w]=i[u][g],w+=1);for(g=0;g<o;g+=1)for(u=0;u<r.length;u+=1)g<a[u].length&&(d[w]=a[u][g],w+=1);return d}(o,n)};f.addData=function(t,r){var e=null;switch(r=r||"Byte"){case"Numeric":e=M(t);break;case"Alphanumeric":e=x(t);break;case"Byte":e=m(t);break;case"Kanji":e=L(t);break;default:throw"mode:"+r}u.push(e),a=null},f.isDark=function(t,r){if(t<0||i<=t||r<0||i<=r)throw t+","+r;return o[t][r]},f.getModuleCount=function(){return i},f.make=function(){if(e<1){for(var t=1;t<40;t++){for(var r=A.getRSBlocks(t,n),o=b(),i=0;i<u.length;i++){var a=u[i];o.put(a.getMode(),4),o.put(a.getLength(),B.getLengthInBits(a.getMode(),t)),a.write(o)}var g=0;for(i=0;i<r.length;i++)g+=r[i].dataCount;if(o.getLengthInBits()<=8*g)break}e=t}c(!1,function(){for(var t=0,r=0,e=0;e<8;e+=1){c(!0,e);var n=B.getLostPoint(f);(0==e||t>n)&&(t=n,r=e)}return r}())},f.createTableTag=function(t,r){t=t||2;var e="";e+='<table style="',e+=" border-width: 0px; border-style: none;",e+=" border-collapse: collapse;",e+=" padding: 0px; margin: "+(r=void 0===r?4*t:r)+"px;",e+='">',e+="<tbody>";for(var n=0;n<f.getModuleCount();n+=1){e+="<tr>";for(var o=0;o<f.getModuleCount();o+=1)e+='<td style="',e+=" border-width: 0px; border-style: none;",e+=" border-collapse: collapse;",e+=" padding: 0px; margin: 0px;",e+=" width: "+t+"px;",e+=" height: "+t+"px;",e+=" background-color: ",e+=f.isDark(n,o)?"#000000":"#ffffff",e+=";",e+='"/>';e+="</tr>"}return e+="</tbody>",e+="</table>"},f.createSvgTag=function(t,r,e,n){var o={};"object"==typeof arguments[0]&&(t=(o=arguments[0]).cellSize,r=o.margin,e=o.alt,n=o.title),t=t||2,r=void 0===r?4*t:r,(e="string"==typeof e?{text:e}:e||{}).text=e.text||null,e.id=e.text?e.id||"qrcode-description":null,(n="string"==typeof n?{text:n}:n||{}).text=n.text||null,n.id=n.text?n.id||"qrcode-title":null;var i,a,u,c,g=f.getModuleCount()*t+2*r,l="";for(c="l"+t+",0 0,"+t+" -"+t+",0 0,-"+t+"z ",l+='<svg version="1.1" xmlns="http://www.w3.org/2000/svg"',l+=o.scalable?"":' width="'+g+'px" height="'+g+'px"',l+=' viewBox="0 0 '+g+" "+g+'" ',l+=' preserveAspectRatio="xMinYMin meet"',l+=n.text||e.text?' role="img" aria-labelledby="'+y([n.id,e.id].join(" ").trim())+'"':"",l+=">",l+=n.text?'<title id="'+y(n.id)+'">'+y(n.text)+"</title>":"",l+=e.text?'<description id="'+y(e.id)+'">'+y(e.text)+"</description>":"",l+='<rect width="100%" height="100%" fill="white" cx="0" cy="0"/>',l+='<path d="',a=0;a<f.getModuleCount();a+=1)for(u=a*t+r,i=0;i<f.getModuleCount();i+=1)f.isDark(a,i)&&(l+="M"+(i*t+r)+","+u+c);return l+='" stroke="transparent" fill="black"/>',l+="</svg>"},f.createDataURL=function(t,r){t=t||2,r=void 0===r?4*t:r;var e=f.getModuleCount()*t+2*r,n=r,o=e-r;return I(e,e,function(r,e){if(n<=r&&r<o&&n<=e&&e<o){var i=Math.floor((r-n)/t),a=Math.floor((e-n)/t);return f.isDark(a,i)?0:1}return 1})},f.createImgTag=function(t,r,e){t=t||2,r=void 0===r?4*t:r;var n=f.getModuleCount()*t+2*r,o="";return o+="<img",o+=' src="',o+=f.createDataURL(t,r),o+='"',o+=' width="',o+=n,o+='"',o+=' height="',o+=n,o+='"',e&&(o+=' alt="',o+=y(e),o+='"'),o+="/>"};var y=function(t){for(var r="",e=0;e<t.length;e+=1){var n=t.charAt(e);switch(n){case"<":r+="&lt;";break;case">":r+="&gt;";break;case"&":r+="&amp;";break;case'"':r+="&quot;";break;default:r+=n}}return r};return f.createASCII=function(t,r){if((t=t||1)<2)return function(t){t=void 0===t?2:t;var r,e,n,o,i,a=1*f.getModuleCount()+2*t,u=t,c=a-t,g={"██":"█","█ ":"▀"," █":"▄","  ":" "},l={"██":"▀","█ ":"▀"," █":" ","  ":" "},h="";for(r=0;r<a;r+=2){for(n=Math.floor((r-u)/1),o=Math.floor((r+1-u)/1),e=0;e<a;e+=1)i="█",u<=e&&e<c&&u<=r&&r<c&&f.isDark(n,Math.floor((e-u)/1))&&(i=" "),u<=e&&e<c&&u<=r+1&&r+1<c&&f.isDark(o,Math.floor((e-u)/1))?i+=" ":i+="█",h+=t<1&&r+1>=c?l[i]:g[i];h+="\n"}return a%2&&t>0?h.substring(0,h.length-a-1)+Array(a+1).join("▀"):h.substring(0,h.length-1)}(r);t-=1,r=void 0===r?2*t:r;var e,n,o,i,a=f.getModuleCount()*t+2*r,u=r,c=a-r,g=Array(t+1).join("██"),l=Array(t+1).join("  "),h="",s="";for(e=0;e<a;e+=1){for(o=Math.floor((e-u)/t),s="",n=0;n<a;n+=1)i=1,u<=n&&n<c&&u<=e&&e<c&&f.isDark(o,Math.floor((n-u)/t))&&(i=0),s+=i?g:l;for(o=0;o<t;o+=1)h+=s+"\n"}return h.substring(0,h.length-1)},f.renderTo2dContext=function(t,r){r=r||2;for(var e=f.getModuleCount(),n=0;n<e;n++)for(var o=0;o<e;o++)t.fillStyle=f.isDark(n,o)?"black":"white",t.fillRect(o*r,n*r,r,r)},f};t.stringToBytes=(t.stringToBytesFuncs={default:function(t){for(var r=[],e=0;e<t.length;e+=1){var n=t.charCodeAt(e);r.push(255&n)}return r}}).default,t.createStringToBytes=function(t,r){var e=function(){for(var e=S(t),n=function(){var t=e.read();if(-1==t)throw"eof";return t},o=0,i={};;){var a=e.read();if(-1==a)break;var u=n(),f=n()<<8|n();i[String.fromCharCode(a<<8|u)]=f,o+=1}if(o!=r)throw o+" != "+r;return i}(),n="?".charCodeAt(0);return function(t){for(var r=[],o=0;o<t.length;o+=1){var i=t.charCodeAt(o);if(i<128)r.push(i);else{var a=e[t.charAt(o)];"number"==typeof a?(255&a)==a?r.push(a):(r.push(a>>>8),r.push(255&a)):r.push(n)}}return r}};var r,e,n,o,i,a=1,u=2,f=4,c=8,g={L:1,M:0,Q:3,H:2},l=0,h=1,s=2,v=3,d=4,w=5,p=6,y=7,B=(r=[[],[6,18],[6,22],[6,26],[6,30],[6,34],[6,22,38],[6,24,42],[6,26,46],[6,28,50],[6,30,54],[6,32,58],[6,34,62],[6,26,46,66],[6,26,48,70],[6,26,50,74],[6,30,54,78],[6,30,56,82],[6,30,58,86],[6,34,62,90],[6,28,50,72,94],[6,26,50,74,98],[6,30,54,78,102],[6,28,54,80,106],[6,32,58,84,110],[6,30,58,86,114],[6,34,62,90,118],[6,26,50,74,98,122],[6,30,54,78,102,126],[6,26,52,78,104,130],[6,30,56,82,108,134],[6,34,60,86,112,138],[6,30,58,86,114,142],[6,34,62,90,118,146],[6,30,54,78,102,126,150],[6,24,50,76,102,128,154],[6,28,54,80,106,132,158],[6,32,58,84,110,136,162],[6,26,54,82,110,138,166],[6,30,58,86,114,142,170]],e=1335,n=7973,i=function(t){for(var r=0;0!=t;)r+=1,t>>>=1;return r},(o={}).getBCHTypeInfo=function(t){for(var r=t<<10;i(r)-i(e)>=0;)r^=e<<i(r)-i(e);return 21522^(t<<10|r)},o.getBCHTypeNumber=function(t){for(var r=t<<12;i(r)-i(n)>=0;)r^=n<<i(r)-i(n);return t<<12|r},o.getPatternPosition=function(t){return r[t-1]},o.getMaskFunction=function(t){switch(t){case l:return function(t,r){return(t+r)%2==0};case h:return function(t,r){return t%2==0};case s:return function(t,r){return r%3==0};case v:return function(t,r){return(t+r)%3==0};case d:return function(t,r){return(Math.floor(t/2)+Math.floor(r/3))%2==0};case w:return function(t,r){return t*r%2+t*r%3==0};case p:return function(t,r){return(t*r%2+t*r%3)%2==0};case y:return function(t,r){return(t*r%3+(t+r)%2)%2==0};default:throw"bad maskPattern:"+t}},o.getErrorCorrectPolynomial=function(t){for(var r=k([1],0),e=0;e<t;e+=1)r=r.multiply(k([1,C.gexp(e)],0));return r},o.getLengthInBits=function(t,r){if(1<=r&&r<10)switch(t){case a:return 10;case u:return 9;case f:case c:return 8;default:throw"mode:"+t}else if(r<27)switch(t){case a:return 12;case u:return 11;case f:return 16;case c:return 10;default:throw"mode:"+t}else{if(!(r<41))throw"type:"+r;switch(t){case a:return 14;case u:return 13;case f:return 16;case c:return 12;default:throw"mode:"+t}}},o.getLostPoint=function(t){for(var r=t.getModuleCount(),e=0,n=0;n<r;n+=1)for(var o=0;o<r;o+=1){for(var i=0,a=t.isDark(n,o),u=-1;u<=1;u+=1)if(!(n+u<0||r<=n+u))for(var f=-1;f<=1;f+=1)o+f<0||r<=o+f||0==u&&0==f||a==t.isDark(n+u,o+f)&&(i+=1);i>5&&(e+=3+i-5)}for(n=0;n<r-1;n+=1)for(o=0;o<r-1;o+=1){var c=0;t.isDark(n,o)&&(c+=1),t.isDark(n+1,o)&&(c+=1),t.isDark(n,o+1)&&(c+=1),t.isDark(n+1,o+1)&&(c+=1),0!=c&&4!=c||(e+=3)}for(n=0;n<r;n+=1)for(o=0;o<r-6;o+=1)t.isDark(n,o)&&!t.isDark(n,o+1)&&t.isDark(n,o+2)&&t.isDark(n,o+3)&&t.isDark(n,o+4)&&!t.isDark(n,o+5)&&t.isDark(n,o+6)&&(e+=40);for(o=0;o<r;o+=1)for(n=0;n<r-6;n+=1)t.isDark(n,o)&&!t.isDark(n+1,o)&&t.isDark(n+2,o)&&t.isDark(n+3,o)&&t.isDark(n+4,o)&&!t.isDark(n+5,o)&&t.isDark(n+6,o)&&(e+=40);var g=0;for(o=0;o<r;o+=1)for(n=0;n<r;n+=1)t.isDark(n,o)&&(g+=1);return e+=Math.abs(100*g/r/r-50)/5*10},o),C=function(){for(var t=new Array(256),r=new Array(256),e=0;e<8;e+=1)t[e]=1<<e;for(e=8;e<256;e+=1)t[e]=t[e-4]^t[e-5]^t[e-6]^t[e-8];for(e=0;e<255;e+=1)r[t[e]]=e;var n={glog:function(t){if(t<1)throw"glog("+t+")";return r[t]},gexp:function(r){for(;r<0;)r+=255;for(;r>=256;)r-=255;return t[r]}};return n}();function k(t,r){if(void 0===t.length)throw t.length+"/"+r;var e=function(){for(var e=0;e<t.length&&0==t[e];)e+=1;for(var n=new Array(t.length-e+r),o=0;o<t.length-e;o+=1)n[o]=t[o+e];return n}(),n={getAt:function(t){return e[t]},getLength:function(){return e.length},multiply:function(t){for(var r=new Array(n.getLength()+t.getLength()-1),e=0;e<n.getLength();e+=1)for(var o=0;o<t.getLength();o+=1)r[e+o]^=C.gexp(C.glog(n.getAt(e))+C.glog(t.getAt(o)));return k(r,0)},mod:function(t){if(n.getLength()-t.getLength()<0)return n;for(var r=C.glog(n.getAt(0))-C.glog(t.getAt(0)),e=new Array(n.getLength()),o=0;o<n.getLength();o+=1)e[o]=n.getAt(o);for(o=0;o<t.getLength();o+=1)e[o]^=C.gexp(C.glog(t.getAt(o))+r);return k(e,0).mod(t)}};return n}var A=function(){var t=[[1,26,19],[1,26,16],[1,26,13],[1,26,9],[1,44,34],[1,44,28],[1,44,22],[1,44,16],[1,70,55],[1,70,44],[2,35,17],[2,35,13],[1,100,80],[2,50,32],[2,50,24],[4,25,9],[1,134,108],[2,67,43],[2,33,15,2,34,16],[2,33,11,2,34,12],[2,86,68],[4,43,27],[4,43,19],[4,43,15],[2,98,78],[4,49,31],[2,32,14,4,33,15],[4,39,13,1,40,14],[2,121,97],[2,60,38,2,61,39],[4,40,18,2,41,19],[4,40,14,2,41,15],[2,146,116],[3,58,36,2,59,37],[4,36,16,4,37,17],[4,36,12,4,37,13],[2,86,68,2,87,69],[4,69,43,1,70,44],[6,43,19,2,44,20],[6,43,15,2,44,16],[4,101,81],[1,80,50,4,81,51],[4,50,22,4,51,23],[3,36,12,8,37,13],[2,116,92,2,117,93],[6,58,36,2,59,37],[4,46,20,6,47,21],[7,42,14,4,43,15],[4,133,107],[8,59,37,1,60,38],[8,44,20,4,45,21],[12,33,11,4,34,12],[3,145,115,1,146,116],[4,64,40,5,65,41],[11,36,16,5,37,17],[11,36,12,5,37,13],[5,109,87,1,110,88],[5,65,41,5,66,42],[5,54,24,7,55,25],[11,36,12,7,37,13],[5,122,98,1,123,99],[7,73,45,3,74,46],[15,43,19,2,44,20],[3,45,15,13,46,16],[1,135,107,5,136,108],[10,74,46,1,75,47],[1,50,22,15,51,23],[2,42,14,17,43,15],[5,150,120,1,151,121],[9,69,43,4,70,44],[17,50,22,1,51,23],[2,42,14,19,43,15],[3,141,113,4,142,114],[3,70,44,11,71,45],[17,47,21,4,48,22],[9,39,13,16,40,14],[3,135,107,5,136,108],[3,67,41,13,68,42],[15,54,24,5,55,25],[15,43,15,10,44,16],[4,144,116,4,145,117],[17,68,42],[17,50,22,6,51,23],[19,46,16,6,47,17],[2,139,111,7,140,112],[17,74,46],[7,54,24,16,55,25],[34,37,13],[4,151,121,5,152,122],[4,75,47,14,76,48],[11,54,24,14,55,25],[16,45,15,14,46,16],[6,147,117,4,148,118],[6,73,45,14,74,46],[11,54,24,16,55,25],[30,46,16,2,47,17],[8,132,106,4,133,107],[8,75,47,13,76,48],[7,54,24,22,55,25],[22,45,15,13,46,16],[10,142,114,2,143,115],[19,74,46,4,75,47],[28,50,22,6,51,23],[33,46,16,4,47,17],[8,152,122,4,153,123],[22,73,45,3,74,46],[8,53,23,26,54,24],[12,45,15,28,46,16],[3,147,117,10,148,118],[3,73,45,23,74,46],[4,54,24,31,55,25],[11,45,15,31,46,16],[7,146,116,7,147,117],[21,73,45,7,74,46],[1,53,23,37,54,24],[19,45,15,26,46,16],[5,145,115,10,146,116],[19,75,47,10,76,48],[15,54,24,25,55,25],[23,45,15,25,46,16],[13,145,115,3,146,116],[2,74,46,29,75,47],[42,54,24,1,55,25],[23,45,15,28,46,16],[17,145,115],[10,74,46,23,75,47],[10,54,24,35,55,25],[19,45,15,35,46,16],[17,145,115,1,146,116],[14,74,46,21,75,47],[29,54,24,19,55,25],[11,45,15,46,46,16],[13,145,115,6,146,116],[14,74,46,23,75,47],[44,54,24,7,55,25],[59,46,16,1,47,17],[12,151,121,7,152,122],[12,75,47,26,76,48],[39,54,24,14,55,25],[22,45,15,41,46,16],[6,151,121,14,152,122],[6,75,47,34,76,48],[46,54,24,10,55,25],[2,45,15,64,46,16],[17,152,122,4,153,123],[29,74,46,14,75,47],[49,54,24,10,55,25],[24,45,15,46,46,16],[4,152,122,18,153,123],[13,74,46,32,75,47],[48,54,24,14,55,25],[42,45,15,32,46,16],[20,147,117,4,148,118],[40,75,47,7,76,48],[43,54,24,22,55,25],[10,45,15,67,46,16],[19,148,118,6,149,119],[18,75,47,31,76,48],[34,54,24,34,55,25],[20,45,15,61,46,16]],r=function(t,r){var e={};return e.totalCount=t,e.dataCount=r,e},e={};return e.getRSBlocks=function(e,n){var o=function(r,e){switch(e){case g.L:return t[4*(r-1)+0];case g.M:return t[4*(r-1)+1];case g.Q:return t[4*(r-1)+2];case g.H:return t[4*(r-1)+3];default:return}}(e,n);if(void 0===o)throw"bad rs block @ typeNumber:"+e+"/errorCorrectionLevel:"+n;for(var i=o.length/3,a=[],u=0;u<i;u+=1)for(var f=o[3*u+0],c=o[3*u+1],l=o[3*u+2],h=0;h<f;h+=1)a.push(r(c,l));return a},e}(),b=function(){var t=[],r=0,e={getBuffer:function(){return t},getAt:function(r){var e=Math.floor(r/8);return 1==(t[e]>>>7-r%8&1)},put:function(t,r){for(var n=0;n<r;n+=1)e.putBit(1==(t>>>r-n-1&1))},getLengthInBits:function(){return r},putBit:function(e){var n=Math.floor(r/8);t.length<=n&&t.push(0),e&&(t[n]|=128>>>r%8),r+=1}};return e},M=function(t){var r=a,e=t,n={getMode:function(){return r},getLength:function(t){return e.length},write:function(t){for(var r=e,n=0;n+2<r.length;)t.put(o(r.substring(n,n+3)),10),n+=3;n<r.length&&(r.length-n==1?t.put(o(r.substring(n,n+1)),4):r.length-n==2&&t.put(o(r.substring(n,n+2)),7))}},o=function(t){for(var r=0,e=0;e<t.length;e+=1)r=10*r+i(t.charAt(e));return r},i=function(t){if("0"<=t&&t<="9")return t.charCodeAt(0)-"0".charCodeAt(0);throw"illegal char :"+t};return n},x=function(t){var r=u,e=t,n={getMode:function(){return r},getLength:function(t){return e.length},write:function(t){for(var r=e,n=0;n+1<r.length;)t.put(45*o(r.charAt(n))+o(r.charAt(n+1)),11),n+=2;n<r.length&&t.put(o(r.charAt(n)),6)}},o=function(t){if("0"<=t&&t<="9")return t.charCodeAt(0)-"0".charCodeAt(0);if("A"<=t&&t<="Z")return t.charCodeAt(0)-"A".charCodeAt(0)+10;switch(t){case" ":return 36;case"$":return 37;case"%":return 38;case"*":return 39;case"+":return 40;case"-":return 41;case".":return 42;case"/":return 43;case":":return 44;default:throw"illegal char :"+t}};return n},m=function(r){var e=f,n=t.stringToBytes(r),o={getMode:function(){return e},getLength:function(t){return n.length},write:function(t){for(var r=0;r<n.length;r+=1)t.put(n[r],8)}};return o},L=function(r){var e=c,n=t.stringToBytesFuncs.SJIS;if(!n)throw"sjis not supported.";!function(){var t=n("友");if(2!=t.length||38726!=(t[0]<<8|t[1]))throw"sjis not supported."}();var o=n(r),i={getMode:function(){return e},getLength:function(t){return~~(o.length/2)},write:function(t){for(var r=o,e=0;e+1<r.length;){var n=(255&r[e])<<8|255&r[e+1];if(33088<=n&&n<=40956)n-=33088;else{if(!(57408<=n&&n<=60351))throw"illegal char at "+(e+1)+"/"+n;n-=49472}n=192*(n>>>8&255)+(255&n),t.put(n,13),e+=2}if(e<r.length)throw"illegal char at "+(e+1)}};return i},D=function(){var t=[],r={writeByte:function(r){t.push(255&r)},writeShort:function(t){r.writeByte(t),r.writeByte(t>>>8)},writeBytes:function(t,e,n){e=e||0,n=n||t.length;for(var o=0;o<n;o+=1)r.writeByte(t[o+e])},writeString:function(t){for(var e=0;e<t.length;e+=1)r.writeByte(t.charCodeAt(e))},toByteArray:function(){return t},toString:function(){var r="";r+="[";for(var e=0;e<t.length;e+=1)e>0&&(r+=","),r+=t[e];return r+="]"}};return r},S=function(t){var r=t,e=0,n=0,o=0,i={read:function(){for(;o<8;){if(e>=r.length){if(0==o)return-1;throw"unexpected end of file./"+o}var t=r.charAt(e);if(e+=1,"="==t)return o=0,-1;t.match(/^\s$/)||(n=n<<6|a(t.charCodeAt(0)),o+=6)}var i=n>>>o-8&255;return o-=8,i}},a=function(t){if(65<=t&&t<=90)return t-65;if(97<=t&&t<=122)return t-97+26;if(48<=t&&t<=57)return t-48+52;if(43==t)return 62;if(47==t)return 63;throw"c:"+t};return i},I=function(t,r,e){for(var n=function(t,r){var e=t,n=r,o=new Array(t*r),i={setPixel:function(t,r,n){o[r*e+t]=n},write:function(t){t.writeString("GIF87a"),t.writeShort(e),t.writeShort(n),t.writeByte(128),t.writeByte(0),t.writeByte(0),t.writeByte(0),t.writeByte(0),t.writeByte(0),t.writeByte(255),t.writeByte(255),t.writeByte(255),t.writeString(","),t.writeShort(0),t.writeShort(0),t.writeShort(e),t.writeShort(n),t.writeByte(0);var r=a(2);t.writeByte(2);for(var o=0;r.length-o>255;)t.writeByte(255),t.writeBytes(r,o,255),o+=255;t.writeByte(r.length-o),t.writeBytes(r,o,r.length-o),t.writeByte(0),t.writeString(";")}},a=function(t){for(var r=1<<t,e=1+(1<<t),n=t+1,i=u(),a=0;a<r;a+=1)i.add(String.fromCharCode(a));i.add(String.fromCharCode(r)),i.add(String.fromCharCode(e));var f,c,g,l=D(),h=(f=l,c=0,g=0,{write:function(t,r){if(t>>>r!=0)throw"length over";for(;c+r>=8;)f.writeByte(255&(t<<c|g)),r-=8-c,t>>>=8-c,g=0,c=0;g|=t<<c,c+=r},flush:function(){c>0&&f.writeByte(g)}});h.write(r,n);var s=0,v=String.fromCharCode(o[s]);for(s+=1;s<o.length;){var d=String.fromCharCode(o[s]);s+=1,i.contains(v+d)?v+=d:(h.write(i.indexOf(v),n),i.size()<4095&&(i.size()==1<<n&&(n+=1),i.add(v+d)),v=d)}return h.write(i.indexOf(v),n),h.write(e,n),h.flush(),l.toByteArray()},u=function(){var t={},r=0,e={add:function(n){if(e.contains(n))throw"dup key:"+n;t[n]=r,r+=1},size:function(){return r},indexOf:function(r){return t[r]},contains:function(r){return void 0!==t[r]}};return e};return i}(t,r),o=0;o<r;o+=1)for(var i=0;i<t;i+=1)n.setPixel(i,o,e(i,o));var a=D();n.write(a);for(var u=function(){var t=0,r=0,e=0,n="",o={},i=function(t){n+=String.fromCharCode(a(63&t))},a=function(t){if(t<0);else{if(t<26)return 65+t;if(t<52)return t-26+97;if(t<62)return t-52+48;if(62==t)return 43;if(63==t)return 47}throw"n:"+t};return o.writeByte=function(n){for(t=t<<8|255&n,r+=8,e+=1;r>=6;)i(t>>>r-6),r-=6},o.flush=function(){if(r>0&&(i(t<<6-r),t=0,r=0),e%3!=0)for(var o=3-e%3,a=0;a<o;a+=1)n+="="},o.toString=function(){return n},o}(),f=a.toByteArray(),c=0;c<f.length;c+=1)u.writeByte(f[c]);return u.flush(),"data:image/gif;base64,"+u};return t}();qrcode.stringToBytesFuncs["UTF-8"]=function(t){return function(t){for(var r=[],e=0;e<t.length;e++){var n=t.charCodeAt(e);n<128?r.push(n):n<2048?r.push(192|n>>6,128|63&n):n<55296||n>=57344?r.push(224|n>>12,128|n>>6&63,128|63&n):(e++,n=65536+((1023&n)<<10|1023&t.charCodeAt(e)),r.push(240|n>>18,128|n>>12&63,128|n>>6&63,128|63&n))}return r}(t)},function(t){"function"==typeof define&&define.amd?define([],t):"object"==typeof exports&&(module.exports=t())}(function(){return qrcode});
    return qrcode;
})();

// ---- Code 128 barcode (scannable) ----
const CODE128_BARS = "11011001100,11001101100,11001100110,10010011000,10010001100,10001001100,10011001000,10011000100,10001100100,11001001000,11001000100,11000100100,10110011100,10011011100,10011001110,10111001100,10011101100,10011100110,11001110010,11001011100,11001001110,11011100100,11001110100,11101101110,11101001100,11100101100,11100100110,11101100100,11100110100,11100110010,11011011000,11011000110,11000110110,10100011000,10001011000,10001000110,10110001000,10001101000,10001100010,11010001000,11000101000,11000100010,10110111000,10110001110,10001101110,10111011000,10111000110,10001110110,11101110110,11010001110,11000101110,11011101000,11011100010,11011101110,11101011000,11101000110,11100010110,11101101000,11101100010,11100011010,11101111010,11001000010,11110001010,10100110000,10100001100,10010110000,10010000110,10000101100,10000100110,10110010000,10110000100,10011010000,10011000010,10000110100,10000110010,11000010010,11001010000,11110111010,11000010100,10001111010,10100111100,10010111100,10010011110,10111100100,10011110100,10011110010,11110100100,11110010100,11110010010,11011011110,11011110110,11110110110,10101111000,10100011110,10001011110,10111101000,10111100010,11110101000,11110100010,10111011110,10111101110,11101011110,11110101110,11010000100,11010010000,11010011100,1100011101011".split(',');

function code128Modules(text) {
    const str = String(text);
    const isDigit = function (ch) { return ch >= '0' && ch <= '9'; };
    const digitsAhead = function (pos) { let n = 0; while (pos + n < str.length && isDigit(str[pos + n])) n++; return n; };
    const out = [];
    let set = null;
    let i = 0;
    while (i < str.length) {
        let n = digitsAhead(i);
        if (set !== 'C' && n >= 4) {
            if (n % 2 === 1) {                      // odd run: first digit goes in set B
                if (set === null) { out.push(104); set = 'B'; }
                out.push(str.charCodeAt(i) - 32);
                i++; n--;
            }
            out.push(set === null ? 105 : 99);
            set = 'C';
        }
        if (set === 'C') {
            if (n >= 2) { out.push(parseInt(str.substr(i, 2), 10)); i += 2; continue; }
            out.push(100);
            set = 'B';
        }
        if (set === null) { out.push(104); set = 'B'; }
        out.push(str.charCodeAt(i) - 32);
        i++;
    }
    let sum = out[0];
    for (let k = 1; k < out.length; k++) sum += out[k] * k;
    out.push(sum % 103);
    out.push(106);
    return out.map(function (code) { return CODE128_BARS[code]; }).join('');
}

// ---- QR code and barcode as real PNG images ----
// The slip is saved as PDF by taking a "screenshot" of it (html2canvas). Chrome draws SVG
// images badly in that screenshot (QR turned into a black block, barcode into fat bars), so the
// QR code, the barcode and the logo are drawn as ordinary PNG pictures instead. PNGs look
// exactly the same on screen, in the browser print dialog and in the saved PDF.
function qrPngUri(text) {
    const qr = r3qrcode(0, 'M');
    qr.addData(String(text));
    qr.make();
    const n = qr.getModuleCount();
    const quiet = 2;
    const modules = n + quiet * 2;
    const scale = Math.max(6, Math.ceil(560 / modules));
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = modules * scale;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#000000';
    for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
            if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
        }
    }
    return canvas.toDataURL('image/png');
}

function barcodePngUri(text) {
    const modules = code128Modules(text);
    const quiet = 10;
    const unit = 4;                      // pixels per bar module
    const canvas = document.createElement('canvas');
    canvas.width = (modules.length + quiet * 2) * unit;
    canvas.height = 160;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#000000';
    let x = 0;
    while (x < modules.length) {
        if (modules[x] === '1') {
            let w = 1;
            while (x + w < modules.length && modules[x + w] === '1') w++;
            ctx.fillRect((x + quiet) * unit, 0, w * unit, canvas.height);
            x += w;
        } else { x++; }
    }
    return canvas.toDataURL('image/png');
}

// What the QR code opens: the public tracking page of this site, already filled in
// with the shipment, so scanning shows live, up-to-date tracking data.
function trackingLinkFor(trackingNumber) {
    const base = (window.PUBLIC_SITE_URL || (window.location.origin && window.location.origin !== 'null' ? window.location.origin : '')).replace(/\/+$/, '');
    return base ? base + '/?track=' + encodeURIComponent(trackingNumber) : String(trackingNumber);
}

// The Route 3 logo as a PNG picture (drawn once from the SVG logo of the page).
let slipLogoPng = null;
function prepareSlipLogo() {
    if (slipLogoPng) return Promise.resolve(slipLogoPng);
    return new Promise(function (resolve) {
        const sym = document.getElementById('r3-logo');
        if (!sym) { resolve(null); return; }
        const vb = sym.getAttribute('viewBox') || '0 0 402.4 120';
        const parts = vb.split(/\s+/).map(Number);
        const pxH = 360;
        const pxW = Math.round(pxH * parts[2] / parts[3]);
        const inner = sym.innerHTML
            .replace(/var\(--r3-ink,#0c2d4d\)/g, '#0c2d4d')
            .replace(/var\(--r3-sub,#5d7367\)/g, '#5d7367');
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="' + vb + '" width="' + pxW + '" height="' + pxH + '">' + inner + '</svg>';
        const img = new Image();
        const timer = window.setTimeout(function () { resolve(null); }, 2500);
        img.onload = function () {
            try {
                const canvas = document.createElement('canvas');
                canvas.width = pxW;
                canvas.height = pxH;
                canvas.getContext('2d').drawImage(img, 0, 0, pxW, pxH);
                slipLogoPng = { uri: canvas.toDataURL('image/png'), ratio: parts[2] / parts[3] };
            } catch (e) { slipLogoPng = null; }
            window.clearTimeout(timer);
            resolve(slipLogoPng);
        };
        img.onerror = function () { window.clearTimeout(timer); resolve(null); };
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    });
}
window.addEventListener('load', function () { prepareSlipLogo(); });

function slipLogoMarkup(heightPx) {
    if (slipLogoPng) {
        return '<img src="' + slipLogoPng.uri + '" alt="Route 3 Logistics" style="height:' + heightPx + 'px;width:' + Math.round(heightPx * slipLogoPng.ratio) + 'px;display:block;">';
    }
    // Fallback (only if the picture could not be made): plain text logo, always renders.
    return '<div style="line-height:1;"><div style="font-weight:800;font-style:italic;font-size:' + Math.round(heightPx * 0.62) + 'px;letter-spacing:-0.5px;color:#0c2d4d;">ROUTE<span style="color:#1f9d46;">3</span></div>'
        + '<div style="margin-top:3px;font-size:' + Math.max(7, Math.round(heightPx * 0.2)) + 'px;letter-spacing:0.4em;color:#5d7367;">LOGISTICS</div></div>';
}

// ==================== CHARGES (shared by the form preview and the slip) ====================
const INSURANCE_RATE = 0.02;   // insurance = 2% of the declared value
function roundMoney(n) { return Math.round(n * 100) / 100; }
function calcCharges(opts) {
    const service = Number.isFinite(Number(opts.service)) ? Math.max(0, Number(opts.service)) : 0;
    const packaging = Number.isFinite(Number(opts.packaging)) ? Math.max(0, Number(opts.packaging)) : 0;
    const declared = Number.isFinite(Number(opts.declared)) ? Math.max(0, Number(opts.declared)) : 0;
    const insured = !!opts.insured;
    const insurance = insured ? roundMoney(declared * INSURANCE_RATE) : 0;
    return { service: service, packaging: packaging, declared: insured ? declared : 0, insurance: insurance, total: roundMoney(service + packaging + insurance) };
}
function formatRs(n) {
    const v = Number(n);
    return 'Rs ' + (Number.isFinite(v) ? v : 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
}

// ==================== SHIPPING SLIP: LABEL + INVOICE ====================
function generateShipmentHTML(shipmentData) {
    const esc = function (v) { return escapeHtml(String(v == null ? '' : v)); };
    const d = shipmentData;
    const tn = d.trackingNumber || 'TRX00000000';
    const created = d.createdDate ? new Date(d.createdDate) : new Date();
    const pad = function (x) { return String(x).padStart(2, '0'); };
    const dateTime = created.getFullYear() + '-' + pad(created.getMonth() + 1) + '-' + pad(created.getDate()) + ' '
        + pad(created.getHours()) + ':' + pad(created.getMinutes()) + ':' + pad(created.getSeconds());
    const dateOnly = created.getFullYear() + '-' + pad(created.getMonth() + 1) + '-' + pad(created.getDate());

    const domestic = String(d.origin || '').toLowerCase() === 'pakistan' && String(d.destination || '').toLowerCase() === 'pakistan';
    const cityOk = function (c) { return c && c !== 'N/A'; };
    const originText = domestic && cityOk(d.shipperCity) ? d.shipperCity : (d.origin || 'Pakistan');
    const destText = domestic && cityOk(d.consigneeCity) ? d.consigneeCity : (d.destination || 'International');
    const category = domestic ? 'Domestic' : 'International';
    const service = d.service || 'Standard';

    const ch = calcCharges({
        service: d.shippingAmount,
        packaging: d.packagingCharges,
        insured: !!d.insuranceRequired,
        declared: d.declaredValue
    });
    // Use the numbers stored by the server when we have them (so the slip always matches the record)
    if (d.insuranceCharges != null && d.insuranceRequired) ch.insurance = Number(d.insuranceCharges);
    if (d.totalAmount != null && !isNaN(d.totalAmount)) ch.total = Number(d.totalAmount);
    const insured = !!d.insuranceRequired;
    const payMode = String(d.paymentMode || '').toLowerCase() === 'online' ? 'Online' : 'Cash';
    const instructions = String(d.specialInstructions || '').trim();
    const hasDims = d.length && d.width && d.height;
    const dimsText = hasDims ? (d.length + ' × ' + d.width + ' × ' + d.height + ' cm') : '—';

    const qrUri = qrPngUri(trackingLinkFor(tn));
    const barcodeUri = barcodePngUri(tn);
    const logo = slipLogoMarkup(46);
    const logoSmall = slipLogoMarkup(34);
    const addr = function (address, city) {
        const a = (address && address !== 'N/A') ? String(address).trim() : '';
        let c = cityOk(city) ? String(city).trim() : '';
        // don't repeat the city when the address already mentions it
        if (c && a.toLowerCase().indexOf(c.toLowerCase()) !== -1) c = '';
        return esc([a, c].filter(Boolean).join(', ') || '—');
    };
    const box = function (on) { return '<span class="chk' + (on ? ' on' : '') + '">' + (on ? '&#10003;' : '') + '</span>'; };

    return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<title>ROUTE3 Shipping Slip - ${esc(tn)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<script src="https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js"><\/script>
<style>
    * { margin: 0; padding: 0; box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
    body { font-family: 'Inter', -apple-system, 'Segoe UI', Arial, sans-serif; background: #e8ede9; color: #111; padding: 24px 14px; font-size: 11.5px; line-height: 1.35; }
    .slip { width: 100%; max-width: 780px; margin: 0 auto; background: #fff; padding: 18px 18px 14px; box-shadow: 0 18px 50px -18px rgba(6, 78, 59, 0.35); }
    .part-tag { display: flex; align-items: center; gap: 8px; margin: 0 0 6px; font-size: 9.5px; font-weight: 800; letter-spacing: 2px; text-transform: uppercase; color: #138553; }
    .part-tag::after { content: ""; flex: 1; height: 1px; background: #cfe3d8; }

    table { width: 100%; border-collapse: collapse; }
    td, th { border: 1.3px solid #14352a; padding: 5px 7px; vertical-align: top; text-align: left; }
    th, td.k { background: #e6efe9; font-weight: 700; color: #14352a; white-space: nowrap; }
    td.v { font-weight: 500; }
    .bar { background: #14352a; color: #fff; text-align: center; font-weight: 800; letter-spacing: 1.5px; text-transform: uppercase; font-size: 10.5px; padding: 4px; }
    .big { font-size: 15px; font-weight: 800; letter-spacing: 0.4px; }

    /* ---------- label ---------- */
    .label-top { display: grid; grid-template-columns: 1.45fr 0.8fr 1.2fr; border: 1.6px solid #14352a; }
    .label-top > div { border: 1px solid #14352a; }
    .lt-logo { padding: 9px 10px 6px; display: flex; flex-direction: column; justify-content: space-between; gap: 6px; }
    .printed { font-size: 8.5px; color: #3f594d; }
    .lt-barcode { padding: 8px 6px; text-align: center; }
    .lt-barcode img { width: 100%; height: 56px; display: block; }
    .lt-barcode .num { margin-top: 3px; font-size: 11.5px; font-weight: 800; letter-spacing: 1.5px; }
    .lt-qr { grid-row: 1 / span 2; grid-column: 2; padding: 8px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; }
    .lt-qr img { width: 132px; height: 132px; display: block; }
    .lt-qr .cap { font-size: 8.5px; font-weight: 800; letter-spacing: 1.4px; text-transform: uppercase; color: #138553; }
    .lt-meta { grid-row: 1 / span 2; grid-column: 3; }
    .lt-meta table td, .lt-meta table th { border-left: 0; border-right: 0; border-top: 0; }
    .lt-meta table tr:last-child td, .lt-meta table tr:last-child th { border-bottom: 0; }
    .lt-meta td.k { width: 34%; }

    .two { display: grid; grid-template-columns: 1fr 1fr; }
    .two > div { border: 1.3px solid #14352a; border-top: 0; }
    .two > div + div { border-left: 0; }
    .two table td, .two table th { border: 0; border-bottom: 1px solid #14352a; }
    .two table tr:last-child td, .two table tr:last-child th { border-bottom: 0; }
    .two td.k { width: 26%; }

    .label-bottom td { font-size: 11.5px; }
    .total-cell { background: #eaf7f0; text-align: right; }
    .total-cell .amt { font-size: 18px; font-weight: 800; color: #0b3d2a; }

    .cut { display: flex; align-items: center; gap: 10px; margin: 14px 0 12px; color: #8aa496; font-size: 10px; letter-spacing: 2px; text-transform: uppercase; }
    .cut::before, .cut::after { content: ""; flex: 1; border-top: 1.5px dashed #9bb5a8; }

    /* ---------- invoice ---------- */
    .inv-head { display: flex; align-items: center; justify-content: space-between; border: 1.6px solid #14352a; border-bottom: 0; padding: 8px 12px; }
    .inv-head .title { text-align: right; }
    .inv-head .title b { display: block; font-size: 17px; letter-spacing: 3px; color: #0b3d2a; }
    .inv-head .title span { font-size: 9px; color: #3f594d; letter-spacing: 0.4px; }
    .inv th, .inv td { font-size: 11px; }
    .inv td.num, .inv th.num { text-align: right; white-space: nowrap; }
    .inv .tn { font-size: 14px; font-weight: 800; letter-spacing: 0.8px; color: #0b3d2a; }
    .inv .grand td { background: #0b3d2a; color: #fff; font-size: 13px; font-weight: 800; border-color: #0b3d2a; }
    .chk { display: inline-block; width: 12px; height: 12px; border: 1.4px solid #14352a; vertical-align: -2px; margin: 0 4px 0 6px; font-size: 10px; line-height: 9px; text-align: center; font-weight: 800; color: #fff; }
    .chk.on { background: #138553; border-color: #138553; }
    .sig { display: grid; grid-template-columns: 1fr 1fr; gap: 26px; margin-top: 18px; }
    .sig div { border-top: 1.3px solid #14352a; padding-top: 4px; font-size: 9.5px; font-weight: 600; color: #3f594d; text-align: center; }
    .terms { margin-top: 10px; font-size: 8.5px; color: #587064; text-align: center; line-height: 1.5; }

    @page { size: A4; margin: 8mm; }
    @media print {
        body { background: #fff; padding: 0; }
        .slip { box-shadow: none; max-width: 100%; padding: 0; }
        .no-print { display: none !important; }
    }
</style>
</head>
<body>
<div class="slip" id="printContainer">

    <div class="part-tag">Shipping label</div>
    <div class="label-top">
        <div class="lt-logo">
            ${logo}
            <div class="printed">Printed By: ${esc(d.createdBy || (typeof currentUser !== 'undefined' && currentUser && currentUser.email) || 'N/A')}</div>
        </div>
        <div class="lt-qr">
            <img src="${qrUri}" alt="QR code - scan to track ${esc(tn)}">
            <div class="cap">Scan to track</div>
        </div>
        <div class="lt-meta">
            <table>
                <tr><td class="k">Date &amp; Time</td><td class="v">${esc(dateTime)}</td></tr>
                <tr><td class="k">Tracking ID</td><td class="v"><b>${esc(tn)}</b></td></tr>
                ${d.customerCNumber ? `<tr><td class="k">Customer C/N</td><td class="v">${esc(d.customerCNumber)}</td></tr>` : ''}
                <tr><td class="k">Origin</td><td class="v">${esc(originText)}</td></tr>
                <tr><td class="k">Destination</td><td class="v"><b>${esc(destText)}</b></td></tr>
                <tr><td class="k">Category</td><td class="v">${category}</td></tr>
                <tr><td class="k">Service</td><td class="v">${esc(service)}</td></tr>
            </table>
        </div>
        <div class="lt-barcode">
            <img src="${barcodeUri}" alt="Barcode ${esc(tn)}">
            <div class="num">${esc(tn)}</div>
        </div>
    </div>

    <div class="two">
        <div>
            <div class="bar">Shipper</div>
            <table>
                <tr><td class="k">Name</td><td class="v">${esc(d.shipperName || 'N/A')}</td></tr>
                <tr><td class="k">Address</td><td class="v">${addr(d.shipperAddress, d.shipperCity)}</td></tr>
                <tr><td class="k">Phone</td><td class="v">${esc(d.shipperPhone || 'N/A')}</td></tr>
            </table>
        </div>
        <div>
            <div class="bar">Consignee</div>
            <table>
                <tr><td class="k">Name</td><td class="v">${esc(d.consigneeName || 'N/A')}</td></tr>
                <tr><td class="k">Address</td><td class="v">${addr(d.consigneeAddress, d.consigneeCity)}</td></tr>
                <tr><td class="k">Phone</td><td class="v">${esc(d.consigneePhone || 'N/A')}</td></tr>
            </table>
        </div>
    </div>

    <table class="label-bottom" style="border-top:0;">
        <tr>
            <td class="k" style="width:15%;">Item</td><td class="v" colspan="3">${esc(d.description || 'N/A')}</td>
            <td class="k" style="width:11%;">Quantity</td><td class="v" style="width:7%;">${esc(d.pieces || '1')}</td>
            <td class="k" style="width:10%;">Weight</td><td class="v" style="width:9%;">${esc(d.weight || '1')} kg</td>
        </tr>
        <tr>
            <td class="k">Special Instruction(s)</td><td class="v" colspan="7" style="min-height:26px;">${instructions ? esc(instructions) : '&mdash;'}</td>
        </tr>
        <tr>
            <td class="k">Payment Mode</td><td class="v" colspan="3"><b>${payMode}</b></td>
            <td class="k total-cell" style="text-align:left;" colspan="2">Total Amount</td><td class="total-cell" colspan="2"><span class="amt">${formatRs(ch.total)}</span></td>
        </tr>
    </table>

    <div class="cut">&#9986; cut here &mdash; invoice</div>

    <div class="part-tag">Invoice</div>
    <div class="inv-head">
        ${logoSmall}
        <div class="title"><b>INVOICE</b><span>${esc(dateTime)}</span></div>
    </div>
    <table class="inv">
        <tr>
            <th style="width:22%;">Tracking Number</th><td class="tn" style="width:30%;">${esc(tn)}</td>
            <th style="width:16%;">Service</th><td>${esc(service)}</td>
        </tr>
        <tr>
            <th>Origin</th><td>${esc(originText)}</td>
            <th>Destination</th><td><b>${esc(destText)}</b></td>
        </tr>
        <tr>
            <th>Date</th><td>${esc(dateOnly)}</td>
            <th>Category</th><td>${category}</td>
        </tr>
    </table>
    <table class="inv" style="border-top:0;">
        <tr><th colspan="2" style="text-align:center;">Shipper</th><th colspan="2" style="text-align:center;">Consignee</th></tr>
        <tr><th style="width:11%;">Name</th><td style="width:39%;">${esc(d.shipperName || 'N/A')}</td><th style="width:11%;">Name</th><td>${esc(d.consigneeName || 'N/A')}</td></tr>
        <tr><th>Phone</th><td>${esc(d.shipperPhone || 'N/A')}</td><th>Phone</th><td>${esc(d.consigneePhone || 'N/A')}</td></tr>
        <tr><th>Address</th><td>${addr(d.shipperAddress, d.shipperCity)}</td><th>Address</th><td>${addr(d.consigneeAddress, d.consigneeCity)}</td></tr>
    </table>
    <table class="inv" style="border-top:0;">
        <tr><th>Product</th><th>Pieces</th><th>Weight</th><th>Dimensions (L×W×D)</th></tr>
        <tr><td>${esc(d.description || 'N/A')}</td><td>${esc(d.pieces || '1')}</td><td>${esc(d.weight || '1')} kg</td><td>${esc(dimsText)}</td></tr>
    </table>
    <table class="inv" style="border-top:0;">
        <tr><th colspan="3">Charges</th><th class="num" style="width:24%;">Amount</th></tr>
        <tr><td colspan="3">Service Charges (${esc(service)})</td><td class="num">${formatRs(ch.service)}</td></tr>
        <tr><td colspan="3">Packaging Charges</td><td class="num">${formatRs(ch.packaging)}</td></tr>
        <tr><td colspan="3">Insurance Charges${insured ? ' (2% of declared value)' : ''}</td><td class="num">${formatRs(ch.insurance)}</td></tr>
        <tr class="grand"><td colspan="3">TOTAL AMOUNT</td><td class="num">${formatRs(ch.total)}</td></tr>
    </table>
    <table class="inv" style="border-top:0;">
        <tr>
            <th style="width:22%;">Insurance</th>
            <td style="width:30%;">${box(insured)}Yes ${box(!insured)}No</td>
            <th style="width:20%;">Insurance Amount</th>
            <td>${insured ? formatRs(ch.insurance) : '&mdash;'}${insured ? ' <span style="color:#587064;">on ' + formatRs(ch.declared) + '</span>' : ''}</td>
        </tr>
        <tr>
            <th>Payment Mode</th>
            <td>${box(payMode === 'Cash')}Cash ${box(payMode === 'Online')}Online</td>
            <th>Special Instruction(s)</th>
            <td>${instructions ? esc(instructions) : '&mdash;'}</td>
        </tr>
    </table>

    <div class="sig"><div>Shipper Signature</div><div>Receiver Signature</div></div>
    <div class="terms">
        Scan the QR code on the label to see live tracking of this shipment. Liability for loss or damage is limited to the declared value
        and the insurance taken (if any). This slip is issued subject to ROUTE 3 standard terms &amp; conditions.
    </div>
</div>

        <script>
            async function downloadReceiptPDF() {
                const el = document.getElementById('printContainer');
                const filename = 'ROUTE3-Slip-${shipmentData.trackingNumber}.pdf';
                const jsPDFCtor = window.jspdf && window.jspdf.jsPDF;

                // Wait for webfonts (Inter, JetBrains Mono, Font Awesome icon
                // glyphs) to actually finish loading before taking the
                // snapshot. This is why downloads were inconsistent — the
                // capture was sometimes happening mid-reflow (fonts still
                // swapping in), so the measured height/layout was different
                // every time, occasionally cutting content off entirely.
                if (document.fonts && document.fonts.ready) {
                    try { await document.fonts.ready; } catch (e) { /* ignore */ }
                }
                // Also wait for any images (barcode, icons, etc.) to finish loading.
                const pendingImages = Array.from(document.images || [])
                    .filter(img => !img.complete)
                    .map(img => new Promise(res => { img.onload = img.onerror = res; }));
                if (pendingImages.length) await Promise.all(pendingImages);

                // Give the browser two animation frames so any layout shift
                // caused by the font swap above is fully flushed before we
                // rasterize — otherwise the very first frame can still be stale.
                await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));

                // Prefer capturing directly with html2canvas + jsPDF so we have
                // full control over sizing. Deliberately do NOT override
                // windowWidth/windowHeight here — forcing a narrower virtual
                // window causes the centered card to re-flow/shrink while the
                // page size was still calculated from its original width,
                // which is exactly what was causing the white space down the
                // sides. Capturing at the element's real, already-rendered
                // size keeps the canvas and the PDF page in sync.
                // Reset scroll position before capturing — if the receipt was
                // scrolled at all inside the modal, html2canvas would capture
                // starting from that scroll offset, which is exactly what was
                // causing blank space at the top and the bottom of the receipt
                // getting cut off.
                window.scrollTo(0, 0);

                if (window.html2canvas && jsPDFCtor) {
                    try {
                        const canvas = await window.html2canvas(el, {
                            scale: 2,
                            useCORS: true,
                            backgroundColor: '#ffffff',
                            scrollX: 0,
                            scrollY: 0,
                            x: 0,
                            y: 0
                        });

                        // Derive the page size FROM the actual captured canvas
                        // (not a separately-measured pre-capture width/height),
                        // so the image always fills the page exactly — no
                        // mismatch, no leftover margin, no forced minimum height.
                        const pdfWidthMM = 210; // A4 width
                        const pdfHeightMM = (canvas.height / canvas.width) * pdfWidthMM;

                        const pdf = new jsPDFCtor({
                            unit: 'mm',
                            format: [pdfWidthMM, pdfHeightMM],
                            orientation: 'portrait'
                        });

                        const imgData = canvas.toDataURL('image/jpeg', 0.98);
                        // Full-bleed: x=0, y=0, width=page width, height=page height.
                        pdf.addImage(imgData, 'JPEG', 0, 0, pdfWidthMM, pdfHeightMM);
                        pdf.save(filename);
                        return;
                    } catch (err) {
                        console.error('PDF generation failed, falling back:', err);
                    }
                }

                // Fallback 1: the html2pdf.js wrapper, if the libraries above
                // weren't exposed as globals for some reason.
                if (window.html2pdf) {
                    window.html2pdf().set({
                        margin: 0,
                        filename,
                        image: { type: 'jpeg', quality: 0.98 },
                        html2canvas: { scale: 2, useCORS: true, backgroundColor: '#ffffff' },
                        jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
                        pagebreak: { mode: ['avoid-all'] }
                    }).from(el).save();
                    return;
                }

                // Fallback 2: no PDF library loaded at all (e.g. no internet).
                window.print();
            }
        <\/script>
</body>
</html>`;
}

async function printShipmentLabel(shipmentData) {
    try { await prepareSlipLogo(); } catch (e) { /* the text logo is used instead */ }
    const html = generateShipmentHTML(shipmentData);
    showReceiptModal(html);
}

function showReceiptModal(html) {
    let overlay = document.getElementById('receiptModalOverlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'receiptModalOverlay';
        overlay.className = 'receipt-modal-overlay';
        overlay.innerHTML = `
            <div class="receipt-modal-box">
                <button type="button" class="receipt-modal-close" id="receiptModalCloseBtn" aria-label="Close">
                    <i class="fas fa-times"></i>
                </button>
                <iframe id="receiptModalFrame" class="receipt-modal-frame"></iframe>
                <div class="receipt-modal-footer no-print">
                    <button type="button" class="pdf-save-btn" id="receiptModalPdfBtn">
                        <i class="fas fa-file-pdf"></i> Save as PDF
                    </button>
                </div>
            </div>
        `;
        document.body.appendChild(overlay);
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) closeReceiptModal();
        });
        document.getElementById('receiptModalCloseBtn').addEventListener('click', closeReceiptModal);
        document.getElementById('receiptModalPdfBtn').addEventListener('click', () => {
            const frame = document.getElementById('receiptModalFrame');
            if (frame?.contentWindow?.downloadReceiptPDF) {
                frame.contentWindow.downloadReceiptPDF();
            } else {
                frame?.contentWindow?.print();
            }
        });
    }

    const frame = document.getElementById('receiptModalFrame');
    frame.srcdoc = html;
    overlay.classList.add('show');
    document.body.style.overflow = 'hidden';
}

function closeReceiptModal() {
    const overlay = document.getElementById('receiptModalOverlay');
    if (overlay) overlay.classList.remove('show');
    document.body.style.overflow = '';
}

function printShipmentFromHistory(trackingNumber) {
    showLoading(true);
    apiRequest(`/print/${trackingNumber}`, 'GET')
        .then(result => {
            if (result.success && result.shipment) {
                const s = result.shipment;
                const shipmentData = {
                    trackingNumber: s.trackingNumber,
                    customerCNumber: s.customerCNumber || null,
                    shipperName: s.shipperName || 'N/A',
                    shipperAddress: s.shipperAddress || 'N/A',
                    shipperPhone: s.shipperPhone || 'N/A',
                    shipperCity: s.shipperCity || 'N/A',
                    consigneeName: s.consigneeName || 'N/A',
                    consigneeAddress: s.consigneeAddress || 'N/A',
                    consigneePhone: s.consigneePhone || 'N/A',
                    consigneeCity: s.consigneeCity || 'N/A',
                    description: s.description || 'Shipment',
                    weight: s.weight || '1',
                    pieces: s.pieces || '1',
                    service: s.service || 'Standard',
                    shippingAmount: s.shippingAmount != null ? s.shippingAmount : null,
                    packagingCharges: s.packagingCharges || 0,
                    insuranceRequired: !!s.insuranceRequired,
                    declaredValue: s.declaredValue || 0,
                    insuranceCharges: s.insuranceCharges || 0,
                    totalAmount: s.totalAmount != null ? s.totalAmount : null,
                    paymentMode: s.paymentMode || 'Cash',
                    specialInstructions: s.specialInstructions || '',
                    length: s.length || null,
                    width: s.width || null,
                    height: s.height || null,
                    volumetricWeight: s.volumetricWeight != null ? s.volumetricWeight : null,
                    origin: s.origin || 'Pakistan',
                    destination: s.destination || 'International',
                    createdDate: s.createdAt || new Date().toISOString(),
                    createdBy: s.createdBy || currentUser?.email || 'N/A',
                    reference: 'SHIP-' + Date.now().toString().slice(-6),
                    status: s.status || 'Created',
                    apxSynced: s.apxSynced || false,
                    apxSyncStatus: s.apxSyncStatus || 'not_configured',
                    apxTrackingNumber: s.apxTrackingNumber || null
                };
                printShipmentLabel(shipmentData);
                showToast('📄 PDF ready - Click "Save as PDF" at the bottom', 'success');
            } else {
                showToast('Shipment data not found', 'error');
            }
        })
        .catch(error => {
            showToast('Error loading shipment data: ' + error.message, 'error');
        })
        .finally(() => {
            showLoading(false);
        });
}

// ==================== TRACKED HISTORY PAGE ====================
function loadTrackedHistoryPage() {
    const content = document.getElementById('dashboardContent');
    const history = getTrackedShipmentsHistory();
    
    if (history.length === 0) {
        content.innerHTML = `
            <div class="empty-state">
                <i class="fas fa-history"></i>
                <h3>No Tracked Shipments Yet</h3>
                <p>Go to Track Shipment and search for a tracking number</p>
                <button onclick="document.querySelector('.nav-btn[data-page=\\'track\\']').click()" class="btn-primary" style="margin-top: 18px; flex: none; padding: 11px 22px;">
                    <i class="fas fa-search"></i> Track a Shipment
                </button>
            </div>
        `;
        return;
    }
    
    let historyCards = '';
    history.forEach((shipment, index) => {
        const date = new Date(shipment.timestamp);
        const formattedDate = date.toLocaleDateString() + ' ' + date.toLocaleTimeString();
        const isUserCreated = shipment.data?.isUserCreated || shipment.trackingNumber?.startsWith('TRX');
        const hasCN = shipment.customerCNumber || shipment.data?.customerCNumber;
        
        historyCards += `
            <div class="tracked-card" onclick="quickTrackFromHistory('${escapeHtml(shipment.trackingNumber)}')">
                <div class="tracked-card-header">
                    <div class="tracked-number">
                        <i class="fas fa-qrcode"></i>
                        <strong>${escapeHtml(shipment.trackingNumber)}</strong>
                        ${isUserCreated ? '<span class="tag-soft tag-blue" style="margin-left:6px;">Created</span>' : ''}
                        ${hasCN ? '<span class="tag-soft tag-green" style="margin-left:4px;">C/N</span>' : ''}
                    </div>
                    <div class="tracked-time">
                        <i class="far fa-clock"></i> ${formattedDate}
                    </div>
                </div>
                <div class="tracked-card-body">
                    <div class="tracked-status">
                        <span class="status-badge">${escapeHtml(shipment.latestStatus)}</span>
                    </div>
                    ${hasCN ? `
                    <div class="tracked-location" style="color: #138553;">
                        <i class="fas fa-id-card" style="color:#138553;"></i> C/N: ${escapeHtml(hasCN)}
                    </div>
                    ` : ''}
                    <div class="tracked-location">
                        <i class="fas fa-map-marker-alt"></i> ${escapeHtml(shipment.latestLocation)}
                    </div>
                    <div class="tracked-update">
                        <i class="fas fa-clock"></i> ${escapeHtml(shipment.lastUpdate)}
                    </div>
                </div>
                <div class="tracked-card-footer">
                    <button onclick="event.stopPropagation(); quickTrackFromHistory('${escapeHtml(shipment.trackingNumber)}')" class="btn-icon-sm" style="width:auto; padding:0 12px; height:32px; gap:6px;">
                        <i class="fas fa-search"></i> Track
                    </button>
                    <button onclick="event.stopPropagation(); removeFromHistory('${escapeHtml(shipment.trackingNumber)}')" class="btn-icon-sm" style="width:auto; padding:0 12px; height:32px; gap:6px; background:#fef2f2; border-color:#fde0e0; color:#b3261e;">
                        <i class="fas fa-trash"></i> Remove
                    </button>
                </div>
            </div>
        `;
    });
    
    content.innerHTML = `
        <div class="tracked-history-container">
            <div class="tracked-history-header">
                <div>
                    <h3>Recently Tracked</h3>
                    <p style="font-weight:500; font-size:13px; color:var(--dash-muted); margin-top:3px;">Your recent shipment tracking history</p>
                </div>
                ${history.length > 0 ? `<button onclick="clearAllHistory()" class="clear-history-btn"><i class="fas fa-trash-alt"></i> Clear All</button>` : ''}
            </div>
            <div class="tracked-history-grid">
                ${historyCards}
            </div>
        </div>
    `;
}

function quickTrackFromHistory(trackingNumber) {
    document.querySelector('.nav-btn[data-page="track"]').click();
    setTimeout(() => {
        const input = document.getElementById('trackingInput');
        if (input) {
            input.value = trackingNumber;
            trackShipment();
        }
    }, 100);
}

function showConfirm(message, onConfirm, title = 'Are you sure?') {
    const overlay = document.getElementById('confirmDialogOverlay');
    const titleEl = document.getElementById('confirmDialogTitle');
    const messageEl = document.getElementById('confirmDialogMessage');
    const okBtn = document.getElementById('confirmDialogOk');
    const cancelBtn = document.getElementById('confirmDialogCancel');
    if (!overlay) { if (onConfirm) onConfirm(); return; }

    titleEl.innerText = title;
    messageEl.innerText = message;
    overlay.classList.add('active');

    const cleanup = () => {
        overlay.classList.remove('active');
        okBtn.removeEventListener('click', handleOk);
        cancelBtn.removeEventListener('click', handleCancel);
        overlay.removeEventListener('click', handleBackdrop);
    };
    const handleOk = () => { cleanup(); if (onConfirm) onConfirm(); };
    const handleCancel = () => cleanup();
    const handleBackdrop = (e) => { if (e.target === overlay) cleanup(); };

    okBtn.addEventListener('click', handleOk);
    cancelBtn.addEventListener('click', handleCancel);
    overlay.addEventListener('click', handleBackdrop);
}

function removeFromHistory(trackingNumber) {
    trackedShipmentsHistory = trackedShipmentsHistory.filter(s => s.trackingNumber !== trackingNumber);
    localStorage.setItem('trackedShipmentsHistory', JSON.stringify(trackedShipmentsHistory));
    loadTrackedHistoryPage();
    showToast('Removed from history', 'success');
}

function clearAllHistory() {
    showConfirm(
        'This will permanently delete all your tracked shipment history. This action cannot be undone.',
        () => {
            trackedShipmentsHistory = [];
            localStorage.setItem('trackedShipmentsHistory', JSON.stringify(trackedShipmentsHistory));
            loadTrackedHistoryPage();
            showToast('History cleared', 'success');
        },
        'Clear all history?'
    );
}

// ==================== SHIPMENTS PAGE ====================
async function loadShipmentsPage() {
    const content = document.getElementById('dashboardContent');
    showLoading(true);
    try {
        const result = await apiRequest('/auth/user-shipments', 'GET');
        const shipments = result.shipments || [];
        
        if (shipments.length === 0) {
            content.innerHTML = `
                <div class="empty-state">
                    <i class="fas fa-box-open"></i>
                    <h3>No Shipments Yet</h3>
                    <p>Click the + button to create your first shipment</p>
                </div>
            `;
            return;
        }
        
        let rows = '';
        shipments.forEach(s => {
            rows += `
                <tr>
                    <td data-label="Tracking ID"><strong>${escapeHtml(s.trackingNumber)}</strong></td>
                    <td data-label="Customer C/N"><span class="tag-soft tag-blue">${escapeHtml(s.customerCNumber || 'N/A')}</span></td>
                    <td data-label="ROUTE3 ID"><span class="tag-soft tag-green">${escapeHtml(s.rapidexId || 'N/A')}</span></td>
                    <td data-label="Status"><span class="status-badge">${escapeHtml(s.status || 'Created')}</span></td>
                    <td data-label="Shipper">${escapeHtml(s.shipperName || 'N/A')}</td>
                    <td data-label="Consignee">${escapeHtml(s.consigneeName || 'N/A')}</td>
                    <td data-label="Route" style="white-space:nowrap; font-size: 12.5px;">
                        <span style="font-weight:600;color:var(--dash-ink);">${escapeHtml(s.origin || 'N/A')}</span>
                        <i class="fas fa-arrow-right" style="margin:0 6px; color:#20a66a; font-size:10px;"></i>
                        <span style="font-weight:600;color:var(--dash-ink);">${escapeHtml(s.destination || 'N/A')}</span>
                    </td>
                    <td data-label="Date">${s.lastUpdate ? new Date(s.lastUpdate).toLocaleString() : new Date(s.createdAt).toLocaleString()}</td>
                    <td data-label="Actions" style="display: flex; gap: 6px;">
                        <button class="btn-icon-sm" onclick="quickTrackFromMyShipments('${escapeHtml(s.trackingNumber)}')" title="Track">
                            <i class="fas fa-search"></i>
                        </button>
                        <button class="btn-icon-sm pdf" onclick="printShipmentFromHistory('${escapeHtml(s.trackingNumber)}')" title="Download PDF">
                            <i class="fas fa-file-pdf"></i>
                        </button>
                        <button class="btn-icon-sm" style="color:#dc2626;" onclick="deleteMyShipment('${escapeHtml(s.trackingNumber)}')" title="Delete">
                            <i class="fas fa-trash-can"></i>
                        </button>
                    </td>
                </tr>
            `;
        });
        
        content.innerHTML = `
            <div class="page-header">
                <div class="page-header-title">
                    <div>
                        <h3>My Shipments</h3>
                        <p>All your created shipments with Tracking IDs and Customer C/N</p>
                    </div>
                </div>
                <span class="tag-soft tag-green" style="font-size:11.5px; padding:6px 14px;">${shipments.length} shipment${shipments.length !== 1 ? 's' : ''}</span>
            </div>
            <div class="table-wrap" style="overflow-x: auto;">
                <table class="shipments-table">
                    <thead>
                        <tr><th>Tracking ID</th><th>Customer C/N</th><th>ROUTE3 ID</th><th>Status</th><th>Shipper</th><th>Consignee</th><th>Route</th><th>Date</th><th>Actions</th></tr>
                    </thead>
                    <tbody>${rows}</tbody>
                </table>
            </div>
        `;
    } catch (error) {
        content.innerHTML = `<p>Error: ${error.message}</p>`;
    } finally {
        showLoading(false);
    }
}

function quickTrackFromMyShipments(trackingNumber) {
    document.querySelector('.nav-btn[data-page="track"]').click();
    setTimeout(() => {
        const input = document.getElementById('trackingInput');
        if (input) {
            input.value = trackingNumber;
            trackShipment();
        }
    }, 100);
}

function deleteMyShipment(trackingNumber) {
    showConfirm(
        `Delete shipment ${trackingNumber}? This cannot be undone.`,
        async () => {
            showLoading(true);
            try {
                await apiRequest(`/auth/shipment/${encodeURIComponent(trackingNumber)}`, 'DELETE');
                showToast('Shipment deleted', 'success');
                await loadShipmentsPage();
            } catch (error) {
                showToast('Error: ' + error.message, 'error');
            } finally {
                showLoading(false);
            }
        },
        'Delete shipment?'
    );
}

// ==================== CONTACT PAGE ====================
function loadContactPage() {
    const content = document.getElementById('dashboardContent');
    content.innerHTML = `
        <div class="contact-card">
            <div class="support-intro">
                <i class="fas fa-comment-dots"></i>
                <h2>Customer Support</h2>
                <p>We're here to help you 24/7</p>
            </div>
            <div class="support-grid">
                <div class="support-item">
                    <i class="fas fa-phone-alt"></i>
                    <h3>Call Us</h3>
                    <p>+92 315 6333863</p>
                </div>
                <div class="support-item">
                    <i class="fas fa-envelope"></i>
                    <h3>Email Us</h3>
                    <p>support@traxlogistics.com</p>
                </div>
                <div class="support-item">
                    <i class="fab fa-whatsapp"></i>
                    <h3>WhatsApp</h3>
                    <p>+92 315 6333863</p>
                </div>
            </div>
        </div>
    `;
}

// ==================== SHIPMENT CREATION (WITH C/N NUMBER) ====================
async function createShipment(event) {
    event.preventDefault();
    const shipperName = document.getElementById('shipperName')?.value;
    const shipperAddress = document.getElementById('shipperAddress')?.value;
    const shipperCell = document.getElementById('shipperCell')?.value;
    const consigneeName = document.getElementById('consigneeName')?.value;
    const consigneeAddress = document.getElementById('consigneeAddress')?.value;
    const consigneeCell = document.getElementById('consigneeCell')?.value;
    const description = document.getElementById('parcelDescription')?.value;
    const weight = document.getElementById('weight')?.value;
    const quantity = document.getElementById('quantity')?.value;
    const originCountry = document.getElementById('originCountry')?.value || 'Pakistan';
    const destinationCountry = document.getElementById('destinationCountry')?.value || 'International';
    const isDomestic = originCountry === 'Pakistan' && destinationCountry === 'Pakistan';
    const shipperCity = isDomestic ? 'Rawalpindi' : '';
    const consigneeCity = isDomestic ? (document.getElementById('consigneeCitySelect')?.value || '') : '';
    const serviceType = document.getElementById('serviceType')?.value === 'Express' ? 'Express' : 'Standard';
    const dims = readDimensions();
    const shippingAmountRaw = (document.getElementById('shippingAmount')?.value || '').trim();
    const shippingAmount = shippingAmountRaw === '' ? null : Number(shippingAmountRaw);
    const apxTrackingNumber = document.getElementById('apxTrackingNumber')?.value?.trim() || '';
    const chargeIn = readChargeInputs();
    const packagingCharges = chargeIn.packaging;
    const insuranceRequired = chargeIn.insured ? 'Yes' : 'No';
    const declaredValue = chargeIn.declared;
    const paymentMode = document.getElementById('paymentMode')?.value === 'Online' ? 'Online' : 'Cash';
    const specialInstructions = (document.getElementById('specialInstructions')?.value || '').trim();

    if (!shipperName || !consigneeName || !description) {
        showToast('Please fill required fields', 'error');
        return;
    }

    if (isDomestic && !consigneeCity) {
        showToast('Please select the receiver city', 'error');
        return;
    }

    if (shippingAmount !== null && (!Number.isFinite(shippingAmount) || shippingAmount < 0)) {
        showToast('Please enter a valid Shipping Amount', 'error');
        return;
    }

    if (!Number.isFinite(packagingCharges) || packagingCharges < 0) {
        showToast('Please enter a valid Packaging Charges amount', 'error');
        return;
    }

    if (chargeIn.insured && (!Number.isFinite(declaredValue) || declaredValue <= 0)) {
        showToast('Please enter the declared value to insure', 'error');
        return;
    }

    if (dims.anyFilled && !dims.valid) {
        showToast('Please enter Length, Width and Height (cm) — all three, greater than 0', 'error');
        return;
    }

    showLoading(true);
    try {
        const result = await apiRequest('/auth/create-shipment', 'POST', {
            shipperName,
            shipperAddress: shipperAddress || 'N/A',
            shipperPhone: shipperCell || 'N/A',
            consigneeName,
            consigneeAddress: consigneeAddress || 'N/A',
            consigneePhone: consigneeCell || 'N/A',
            description,
            weight: weight || '1',
            quantity: quantity || '1',
            service: serviceType,
            shippingAmount: shippingAmount !== null ? shippingAmount : undefined,
            packagingCharges,
            insuranceRequired,
            declaredValue: chargeIn.insured ? declaredValue : undefined,
            paymentMode,
            specialInstructions: specialInstructions || undefined,
            length: dims.valid ? dims.l : undefined,
            width: dims.valid ? dims.w : undefined,
            height: dims.valid ? dims.h : undefined,
            origin: originCountry,
            destination: destinationCountry,
            shipperCity: shipperCity || undefined,
            consigneeCity: consigneeCity || undefined,
            apxTrackingNumber: apxTrackingNumber || undefined
        });
        
        let apxToastLine = '';
        if (result.apxSyncStatus === 'verified') {
            apxToastLine = '\n✅ APX Verified — authentic real tracking data';
        } else if (result.apxSyncStatus === 'verification_failed') {
            apxToastLine = '\n⚠️ APX number not found — please double-check it';
        }
        showToast(`✅ Shipment created!\nTracking: ${result.trackingNumber}${apxToastLine}`, 'success');
        closeShipmentModal();

        // Refresh the list FIRST and unconditionally — a problem opening
        // the print modal below should never leave the shipments list stale.
        await loadDashboardContent();

        // Show print option modal with all numbers
        try {
            showPrintOptionModal({
                trackingNumber: result.trackingNumber,
                customerCNumber: result.customerCNumber,
                rapidexId: result.rapidexId,
                shipperName,
                shipperAddress: shipperAddress || 'N/A',
                shipperPhone: shipperCell || 'N/A',
                consigneeName,
                consigneeAddress: consigneeAddress || 'N/A',
                consigneePhone: consigneeCell || 'N/A',
                description,
                weight: weight || '1',
                pieces: quantity || '1',
                service: serviceType,
                shippingAmount: shippingAmount,
                packagingCharges: result.packagingCharges != null ? result.packagingCharges : packagingCharges,
                insuranceRequired: result.insuranceRequired != null ? result.insuranceRequired : chargeIn.insured,
                declaredValue: result.declaredValue != null ? result.declaredValue : (chargeIn.insured ? declaredValue : 0),
                insuranceCharges: result.insuranceCharges,
                totalAmount: result.totalAmount,
                paymentMode: result.paymentMode || paymentMode,
                specialInstructions: result.specialInstructions != null ? result.specialInstructions : specialInstructions,
                length: dims.valid ? dims.l : null,
                width: dims.valid ? dims.w : null,
                height: dims.valid ? dims.h : null,
                volumetricWeight: dims.valid ? Number(dims.volumetric.toFixed(2)) : null,
                origin: originCountry,
                destination: destinationCountry,
                shipperCity: shipperCity || 'N/A',
                consigneeCity: consigneeCity || 'N/A',
                createdDate: new Date().toISOString(),
                createdBy: currentUser?.email || 'N/A',
                reference: 'SHIP-' + Date.now().toString().slice(-6),
                status: 'Created',
                apxSynced: result.apxSynced || false,
                apxSyncStatus: result.apxSyncStatus || 'not_configured',
                apxTrackingNumber: result.apxTrackingNumber || null
            });
        } catch (modalError) {
            console.warn('Print option modal failed to open (shipment was still created fine):', modalError.message);
        }
    } catch (error) {
        showToast('Error: ' + error.message, 'error');
    } finally {
        showLoading(false);
    }
}

// ==================== PRINT OPTION MODAL (WITH C/N NUMBER) ====================
function showPrintOptionModal(shipmentData) {
    const modalHtml = `
        <div id="printOptionModal" class="modal active" onclick="if(event.target===this) closePrintOptionModal()">
            <div class="modal-content" style="max-width: 520px; text-align: center;">
                <div class="modal-header">
                    <h3><i class="fas fa-check-circle" style="color: #20a66a;"></i> Shipment Created!</h3>
                    <button class="modal-close" onclick="closePrintOptionModal()">&times;</button>
                </div>
                <div class="modal-body">
                    <div style="background: #eaf7f0; border-radius: 20px; padding: 24px; margin-bottom: 24px;">
                        <div style="font-size: 14px; color: #5d7367;">Tracking ID</div>
                        <div style="font-size: 28px; font-weight: 800; color: #0b3d2a; letter-spacing: 2px; margin: 4px 0;">${shipmentData.trackingNumber}</div>
                        ${(shipmentData.apxSynced || shipmentData.apxSyncStatus === 'verification_failed') ? `
                        <div class="apx-sync-badge ${shipmentData.apxSynced ? 'synced' : 'pending'}" style="margin-top: 14px;">
                            <i class="fas ${shipmentData.apxSynced ? 'fa-check-circle' : 'fa-triangle-exclamation'}"></i>
                            ${shipmentData.apxSynced ? 'APX Verified — Authentic Real Data' : 'APX number not found — please check it'}
                        </div>
                        ` : ''}
                    </div>
                    
                    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 20px; text-align: left;">
                        <div style="background: #f7fbf9; padding: 12px 16px; border-radius: 12px;">
                            <div style="font-size: 11px; color: #8fa89b; text-transform: uppercase; font-weight: 600;">Shipper</div>
                            <div style="font-weight: 600; color: #0b3d2a;">${escapeHtml(shipmentData.shipperName)}</div>
                        </div>
                        <div style="background: #f7fbf9; padding: 12px 16px; border-radius: 12px;">
                            <div style="font-size: 11px; color: #8fa89b; text-transform: uppercase; font-weight: 600;">Consignee</div>
                            <div style="font-weight: 600; color: #0b3d2a;">${escapeHtml(shipmentData.consigneeName)}</div>
                        </div>
                    </div>
                    
                    <div style="display: flex; gap: 12px; flex-direction: column;">
                        <button onclick="closePrintOptionModal(); printShipmentLabel(${JSON.stringify(shipmentData).replace(/"/g, '&quot;')})" class="btn-primary" style="display: flex; align-items: center; justify-content: center; gap: 10px; padding: 16px; background: linear-gradient(135deg, #20a66a, #138553);">
                            <i class="fas fa-file-pdf"></i> Save as PDF
                        </button>
                        <button onclick="closePrintOptionModal()" class="btn-secondary">Close</button>
                    </div>
                </div>
            </div>
        </div>
    `;
    document.body.insertAdjacentHTML('beforeend', modalHtml);
    document.body.style.overflow = 'hidden';
}

function closePrintOptionModal() {
    document.getElementById('printOptionModal')?.remove();
    document.body.style.overflow = '';
}

// ==================== RATE CALCULATOR ====================
function showRateCalculator() {
    const modalHtml = `
        <div id="rateModal" class="modal active" onclick="if(event.target===this) closeRateModal()">
            <div class="modal-content" style="max-width: 500px;">
                <div class="modal-header"><h3><i class="fas fa-calculator"></i> Rate Calculator</h3><button class="modal-close" onclick="closeRateModal()">&times;</button></div>
                <div class="modal-body">
                    <div class="form-row"><select id="rateOrigin"><option>Islamabad</option><option>Karachi</option><option>Lahore</option></select>
                    <select id="rateDestination"><option>Dubai</option><option>Islamabad</option><option>Karachi</option></select></div>
                    <div class="form-row"><input type="number" id="rateWeight" placeholder="Weight (kg)"><select id="rateService"><option value="standard">Standard</option><option value="express">Express</option></select></div>
                    <button onclick="calculateRate()" class="btn-primary">Calculate</button>
                    <div id="rateResult" style="margin-top: 20px;"></div>
                </div>
            </div>
        </div>
    `;
    document.body.insertAdjacentHTML('beforeend', modalHtml);
    document.body.style.overflow = 'hidden';
}

function closeRateModal() {
    document.getElementById('rateModal')?.remove();
    document.body.style.overflow = '';
}

function calculateRate() {
    const weight = parseFloat(document.getElementById('rateWeight')?.value) || 1;
    const service = document.getElementById('rateService')?.value;
    const total = service === 'express' ? 25 + weight * 2 : 15 + weight * 1.2;
    document.getElementById('rateResult').innerHTML = `<div style="background:#eaf7f0; border-radius:20px; padding:20px; text-align:center"><strong style="font-size:28px;">$${total.toFixed(2)}</strong><br>Estimated Shipping Cost</div>`;
}

// ==================== SUPPORT TICKET ====================
function openSupportModal() {
    const modalHtml = `
        <div id="supportModal" class="modal active" onclick="if(event.target===this) closeSupportModal()">
            <div class="modal-content" style="max-width: 600px;">
                <div class="modal-header"><h3><i class="fas fa-ticket-alt"></i> Support Ticket</h3><button class="modal-close" onclick="closeSupportModal()">&times;</button></div>
                <div class="modal-body">
                    <input type="text" id="ticketSubject" placeholder="Subject" style="width:100%; padding:12px; margin-bottom:12px; border-radius:20px; border:2px solid #cfeedd;">
                    <textarea id="ticketMessage" rows="5" placeholder="Describe your issue..." style="width:100%; padding:12px; border-radius:20px; border:2px solid #cfeedd;"></textarea>
                    <div style="display:flex; gap:12px; margin-top:20px;"><button onclick="closeSupportModal()" class="btn-secondary">Cancel</button><button onclick="submitTicket()" class="btn-primary">Submit</button></div>
                </div>
            </div>
        </div>
    `;
    document.body.insertAdjacentHTML('beforeend', modalHtml);
    document.body.style.overflow = 'hidden';
}

function closeSupportModal() {
    document.getElementById('supportModal')?.remove();
    document.body.style.overflow = '';
}

async function submitTicket() {
    const subject = document.getElementById('ticketSubject')?.value;
    const message = document.getElementById('ticketMessage')?.value;
    if (!subject || !message) {
        showToast('Please fill all fields', 'error');
        return;
    }
    showLoading(true);
    try {
        const result = await apiRequest('/auth/support-ticket', 'POST', { subject, message });
        showToast(`Ticket ${result.ticketNumber} created!`, 'success');
        closeSupportModal();
    } catch (error) {
        showToast('Error: ' + error.message, 'error');
    } finally {
        showLoading(false);
    }
}

// ==================== COUNTRIES (Origin / Destination) ====================
// Plain country list only (no cities).
const COUNTRY_LIST = [
    "Afghanistan","Albania","Algeria","Andorra","Angola","Antigua and Barbuda","Argentina","Armenia","Australia","Austria",
    "Azerbaijan","Bahamas","Bahrain","Bangladesh","Barbados","Belarus","Belgium","Belize","Benin","Bhutan",
    "Bolivia","Bosnia and Herzegovina","Botswana","Brazil","Brunei","Bulgaria","Burkina Faso","Burundi","Cambodia","Cameroon",
    "Canada","Cape Verde","Central African Republic","Chad","Chile","China","Colombia","Comoros","Congo (Brazzaville)","Congo (Kinshasa)",
    "Costa Rica","Croatia","Cuba","Cyprus","Czech Republic","Denmark","Djibouti","Dominica","Dominican Republic","Ecuador",
    "Egypt","El Salvador","Equatorial Guinea","Eritrea","Estonia","Eswatini","Ethiopia","Fiji","Finland","France",
    "Gabon","Gambia","Georgia","Germany","Ghana","Greece","Grenada","Guatemala","Guinea","Guinea-Bissau",
    "Guyana","Haiti","Honduras","Hong Kong","Hungary","Iceland","India","Indonesia","Iran","Iraq",
    "Ireland","Israel","Italy","Ivory Coast","Jamaica","Japan","Jordan","Kazakhstan","Kenya","Kiribati",
    "Kosovo","Kuwait","Kyrgyzstan","Laos","Latvia","Lebanon","Lesotho","Liberia","Libya","Liechtenstein",
    "Lithuania","Luxembourg","Macau","Madagascar","Malawi","Malaysia","Maldives","Mali","Malta","Marshall Islands",
    "Mauritania","Mauritius","Mexico","Micronesia","Moldova","Monaco","Mongolia","Montenegro","Morocco","Mozambique",
    "Myanmar","Namibia","Nauru","Nepal","Netherlands","New Zealand","Nicaragua","Niger","Nigeria","North Korea",
    "North Macedonia","Norway","Oman","Pakistan","Palau","Palestine","Panama","Papua New Guinea","Paraguay","Peru",
    "Philippines","Poland","Portugal","Qatar","Romania","Russia","Rwanda","Saint Kitts and Nevis","Saint Lucia","Saint Vincent and the Grenadines",
    "Samoa","San Marino","Sao Tome and Principe","Saudi Arabia","Senegal","Serbia","Seychelles","Sierra Leone","Singapore","Slovakia",
    "Slovenia","Solomon Islands","Somalia","South Africa","South Korea","South Sudan","Spain","Sri Lanka","Sudan","Suriname",
    "Sweden","Switzerland","Syria","Taiwan","Tajikistan","Tanzania","Thailand","Timor-Leste","Togo","Tonga",
    "Trinidad and Tobago","Tunisia","Turkey","Turkmenistan","Tuvalu","Uganda","Ukraine","United Arab Emirates","United Kingdom","United States",
    "Uruguay","Uzbekistan","Vanuatu","Vatican City","Venezuela","Vietnam","Yemen","Zambia","Zimbabwe"
].sort((a, b) => a === "Pakistan" ? -1 : b === "Pakistan" ? 1 : a.localeCompare(b));

function buildCountryOptions() {
    return COUNTRY_LIST.map(c => `<option value="${c}">${c}</option>`).join('');
}

function populateCountrySelects() {
    const originSel = document.getElementById('originCountry');
    const destSel = document.getElementById('destinationCountry');
    if (!originSel || !destSel) return;
    if (originSel.options.length) return; // already populated

    const optionsHtml = buildCountryOptions();
    originSel.innerHTML = optionsHtml;
    destSel.innerHTML = optionsHtml;

    originSel.value = 'Pakistan';
    destSel.value = 'United Arab Emirates';
}

// ==================== SERVICE PICKER (Standard / Express) ====================
// ==================== CHARGES / INSURANCE / PAYMENT (create-shipment form) ====================
function selectInsurance(value) {
    const hidden = document.getElementById('insuranceRequired');
    if (hidden) hidden.value = value;
    document.querySelectorAll('.service-option[data-insurance]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.insurance === value);
    });
    const box = document.getElementById('declaredValueBox');
    if (box) box.style.display = value === 'Yes' ? 'block' : 'none';
    updateChargesSummary();
}

function selectPaymentMode(value) {
    const hidden = document.getElementById('paymentMode');
    if (hidden) hidden.value = value;
    document.querySelectorAll('.service-option[data-pay]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.pay === value);
    });
}

function readChargeInputs() {
    const num = id => {
        const raw = (document.getElementById(id)?.value || '').trim();
        return raw === '' ? 0 : Number(raw);
    };
    return {
        service: num('shippingAmount'),
        packaging: num('packagingCharges'),
        insured: document.getElementById('insuranceRequired')?.value === 'Yes',
        declared: num('declaredValue')
    };
}

function updateChargesSummary() {
    const box = document.getElementById('chargesSummary');
    if (!box) return;
    const ch = calcCharges(readChargeInputs());
    box.innerHTML = `
        <div class="cs-row"><span>Service charges</span><b>${formatRs(ch.service)}</b></div>
        <div class="cs-row"><span>Packaging charges</span><b>${formatRs(ch.packaging)}</b></div>
        <div class="cs-row"><span>Insurance charges${ch.declared ? ' (2% of ' + formatRs(ch.declared) + ')' : ''}</span><b>${formatRs(ch.insurance)}</b></div>
        <div class="cs-row cs-total"><span>Total amount</span><b>${formatRs(ch.total)}</b></div>`;
}

function resetChargeFields() {
    selectInsurance('No');
    selectPaymentMode('Cash');
    updateChargesSummary();
}

function selectServiceType(value) {
    const hidden = document.getElementById('serviceType');
    if (hidden) hidden.value = value;
    document.querySelectorAll('#serviceType + .service-options .service-option').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.service === value);
    });
}

// ==================== DIMENSIONS / VOLUMETRIC WEIGHT ====================
// Volumetric weight (kg) = (Length x Width x Height in cm) / 5000
function readDimensions() {
    const l = parseFloat(document.getElementById('dimLength')?.value);
    const w = parseFloat(document.getElementById('dimWidth')?.value);
    const h = parseFloat(document.getElementById('dimHeight')?.value);
    const anyFilled = ['dimLength', 'dimWidth', 'dimHeight']
        .some(id => (document.getElementById(id)?.value || '').trim() !== '');
    const valid = [l, w, h].every(n => Number.isFinite(n) && n > 0);
    return { l, w, h, anyFilled, valid, volumetric: valid ? (l * w * h) / 5000 : null };
}

function updateVolumetricWeight() {
    const box = document.getElementById('volWeightBox');
    if (!box) return;
    const d = readDimensions();
    if (d.valid) {
        box.style.display = 'block';
        box.innerHTML = `<i class="fas fa-weight-hanging"></i> Volumetric Weight: <strong>${d.volumetric.toFixed(2)} kg</strong> <span style="opacity:.7;">(${d.l} × ${d.w} × ${d.h} ÷ 5000)</span>`;
    } else {
        box.style.display = 'none';
        box.innerHTML = '';
    }
}

// ==================== DOMESTIC SHIPMENT (PAKISTAN CITIES) ====================
// Domestic = Pakistan -> Pakistan. Sender city is always Rawalpindi; the
// receiver city can be any city below. The city picker only shows up when
// both "Shipping From" and "Shipping To" are Pakistan.
const PAKISTAN_CITIES = [
    "Abbottabad","Attock","Badin","Bahawalnagar","Bahawalpur","Bannu","Bhakkar","Burewala","Chakwal","Charsadda",
    "Chiniot","Chitral","Dadu","Dera Ghazi Khan","Dera Ismail Khan","Faisalabad","Gilgit","Gojra","Gujranwala","Gujrat",
    "Gwadar","Hafizabad","Haripur","Hyderabad","Islamabad","Jacobabad","Jhang","Jhelum","Kamoke","Karachi",
    "Kasur","Khairpur","Khanewal","Khuzdar","Kohat","Kotri","Lahore","Larkana","Lodhran","Mandi Bahauddin",
    "Mansehra","Mardan","Mingora","Mirpur (AJK)","Mirpur Khas","Multan","Murree","Muzaffarabad","Muzaffargarh","Nawabshah",
    "Nowshera","Okara","Pakpattan","Peshawar","Quetta","Rahim Yar Khan","Rawalpindi","Sadiqabad","Sahiwal","Sargodha",
    "Sheikhupura","Sialkot","Skardu","Sukkur","Swabi","Taxila","Turbat","Vehari","Wah Cantt","Wazirabad"
];

// Domestic = both "Shipping From" and "Shipping To" are Pakistan.
// The two dropdowns are never changed or locked; the Receiver City picker
// simply appears underneath when both are Pakistan.
function isDomesticRoute() {
    return document.getElementById('originCountry')?.value === 'Pakistan'
        && document.getElementById('destinationCountry')?.value === 'Pakistan';
}

function updateDomesticCityRow() {
    const row = document.getElementById('domesticCityRow');
    if (row) row.style.display = isDomesticRoute() ? 'grid' : 'none';
    syncDomesticChip();
}

function syncDomesticChip() {
    const chip = document.getElementById('domesticChipCity');
    const city = document.getElementById('consigneeCitySelect')?.value || '';
    if (!chip) return;
    chip.textContent = city || 'Select receiver city';
    chip.style.color = city ? '#14573b' : '#8aa496';
}

function setupDomesticCityRow() {
    const routeRow = document.querySelector('#shipmentForm .country-row');
    if (routeRow && !document.getElementById('domesticCityRow')) {
        const wrap = document.createElement('div');
        wrap.id = 'domesticCityRow';
        wrap.className = 'form-row';               // same styling as the rest of the form
        wrap.style.gridTemplateColumns = '1fr';
        wrap.style.display = 'none';
        wrap.innerHTML = `
            <div class="country-select-wrap">
                <label for="consigneeCitySelect"><i class="fas fa-building" style="color:#20a66a;"></i> Receiver City</label>
                <select id="consigneeCitySelect">
                    <option value="">Select receiver city</option>
                    ${PAKISTAN_CITIES.map(c => `<option value="${c}">${c}</option>`).join('')}
                </select>
            </div>
            <div style="display:flex; align-items:center; gap:10px; padding:10px 14px; border:1px solid #bfe8d3; background:#eefaf3; border-radius:10px; font-size:13px; color:#14573b;">
                <i class="fas fa-location-dot" style="color:#20a66a;"></i>
                <span style="font-weight:700;">Rawalpindi</span>
                <i class="fas fa-arrow-right" style="color:#20a66a; font-size:12px;"></i>
                <span id="domesticChipCity" style="font-weight:700; color:#8aa496;">Select receiver city</span>
                <span style="margin-left:auto; font-size:11px; font-weight:700; letter-spacing:0.5px; text-transform:uppercase; color:#20a66a;">Domestic</span>
            </div>`;
        routeRow.insertAdjacentElement('afterend', wrap);
        ['originCountry', 'destinationCountry'].forEach(id => {
            document.getElementById(id)?.addEventListener('change', updateDomesticCityRow);
        });
        document.getElementById('consigneeCitySelect')?.addEventListener('change', syncDomesticChip);
    }
    updateDomesticCityRow();
}

function swapCountries() {
    const originSel = document.getElementById('originCountry');
    const destSel = document.getElementById('destinationCountry');
    if (!originSel || !destSel) return;
    const temp = originSel.value;
    originSel.value = destSel.value;
    destSel.value = temp;
    updateDomesticCityRow();
}

// ==================== MODALS ====================
function openShipmentModal() {
    const modal = document.getElementById('shipmentModal');
    if (modal) {
        populateCountrySelects();
        setupDomesticCityRow();
        selectServiceType('Standard');
        resetChargeFields();
        modal.classList.add('active');
        document.body.style.overflow = 'hidden';
    }
}

function closeShipmentModal() {
    const modal = document.getElementById('shipmentModal');
    if (modal) {
        modal.classList.remove('active');
        document.body.style.overflow = '';
    }
}

function setupFabMenu() {
    const fabBtn = document.getElementById('fabButton');
    const fabOptions = document.getElementById('fabOptions');
    if (fabBtn && fabOptions) {
        fabBtn.addEventListener('click', (e) => { e.stopPropagation(); fabOptions.classList.toggle('show'); });
        document.addEventListener('click', (e) => { if (!fabBtn.contains(e.target) && !fabOptions.contains(e.target)) fabOptions.classList.remove('show'); });
    }
}

// ==================== INITIALIZATION ====================
document.addEventListener('DOMContentLoaded', () => {
    createParticles();
    setupFabMenu();
    
    const savedToken = localStorage.getItem('authToken');
    const savedUser = localStorage.getItem('currentUser');
    
    if (savedToken && savedUser) {
        authToken = savedToken;
        currentUser = JSON.parse(savedUser);
        showDashboard();
    } else {
        showWelcome();
    }
    
    document.getElementById('welcomeLoginBtn')?.addEventListener('click', () => showAuthTab('login'));
    document.getElementById('welcomeSignupBtn')?.addEventListener('click', () => showAuthTab('signup'));
    document.getElementById('logoutBtn')?.addEventListener('click', logout);
    document.getElementById('sidebarLogoutBtn')?.addEventListener('click', logout);

    document.getElementById('welcomeTrackBtn')?.addEventListener('click', () => welcomeTrackShipment());
    document.getElementById('welcomeTrackInput')?.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') welcomeTrackShipment();
    });
    
    document.querySelectorAll('.auth-tab').forEach(tab => {
        tab.addEventListener('click', () => {
            setAuthView(tab.dataset.tab);
        });
    });
    
    document.getElementById('loginFormElement')?.addEventListener('submit', (e) => {
        e.preventDefault();
        const email = document.getElementById('loginEmail').value;
        const password = document.getElementById('loginPassword').value;
        login(email, password);
    });
    
    document.getElementById('signupFormElement')?.addEventListener('submit', (e) => {
        e.preventDefault();
        const name = document.getElementById('signupName').value;
        const email = document.getElementById('signupEmail').value;
        const phone = document.getElementById('signupPhone').value;
        const password = document.getElementById('signupPassword').value;
        signup(name, email, phone, password);
    });

    document.querySelectorAll('.nav-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            loadDashboardContent();
            closeMobileMenu();
        });
    });

    const mobileMenuBtn = document.getElementById('mobileMenuBtn');
    const dashSidebar = document.getElementById('dashSidebar');
    const mobileMenuBackdrop = document.getElementById('mobileMenuBackdrop');

    function openMobileMenu() {
        dashSidebar?.classList.add('mobile-open');
        mobileMenuBackdrop?.classList.add('active');
        mobileMenuBtn?.classList.add('active');
        mobileMenuBtn?.setAttribute('aria-expanded', 'true');
        const icon = mobileMenuBtn?.querySelector('i');
        if (icon) { icon.classList.remove('fa-ellipsis-vertical'); icon.classList.add('fa-xmark'); }
    }

    function closeMobileMenu() {
        dashSidebar?.classList.remove('mobile-open');
        mobileMenuBackdrop?.classList.remove('active');
        mobileMenuBtn?.classList.remove('active');
        mobileMenuBtn?.setAttribute('aria-expanded', 'false');
        const icon = mobileMenuBtn?.querySelector('i');
        if (icon) { icon.classList.remove('fa-xmark'); icon.classList.add('fa-ellipsis-vertical'); }
    }

    mobileMenuBtn?.addEventListener('click', () => {
        if (dashSidebar?.classList.contains('mobile-open')) {
            closeMobileMenu();
        } else {
            openMobileMenu();
        }
    });

    mobileMenuBackdrop?.addEventListener('click', closeMobileMenu);
    window.addEventListener('resize', () => {
        if (window.innerWidth > 768) closeMobileMenu();
    });
    
    document.querySelector('#shipmentModal .modal-close')?.addEventListener('click', closeShipmentModal);
    document.getElementById('cancelShipmentBtn')?.addEventListener('click', closeShipmentModal);
    document.getElementById('shipmentForm')?.addEventListener('submit', createShipment);
    document.getElementById('shippingAmount')?.addEventListener('input', updateChargesSummary);
    document.getElementById('shipmentModal')?.addEventListener('click', (e) => { if (e.target === e.currentTarget) closeShipmentModal(); });
});

// Expose globals
window.trackShipment = trackShipment;
window.openShipmentModal = openShipmentModal;
window.openSupportModal = openSupportModal;
window.showRateCalculator = showRateCalculator;
window.closeRateModal = closeRateModal;
window.closeSupportModal = closeSupportModal;
window.editProfile = editProfile;
window.refreshTrackingData = refreshTrackingData;
window.quickTrackFromHistory = quickTrackFromHistory;
window.removeFromHistory = removeFromHistory;
window.clearAllHistory = clearAllHistory;
window.quickTrackFromMyShipments = quickTrackFromMyShipments;
window.printShipmentLabel = printShipmentLabel;
window.printShipmentFromHistory = printShipmentFromHistory;
window.printCurrentShipment = printCurrentShipment;
window.showPrintOptionModal = showPrintOptionModal;
window.closePrintOptionModal = closePrintOptionModal;


// ==================== BROWSER BACK / FORWARD BUTTON SUPPORT ====================
// Every screen (welcome, login/signup, dashboard page) is remembered in the
// browser history, so the Back button returns to the previous screen of the
// site instead of leaving it. Nothing else in the app is changed: the
// existing show/load functions are wrapped, never replaced.
(function setupBackButtonNavigation() {
    let restoring = false;

    function currentAppState() {
        const dash = document.getElementById('dashboard');
        const auth = document.getElementById('authScreen');
        if (dash && dash.classList.contains('active')) {
            const activeBtn = document.querySelector('.nav-btn.active');
            return { app: 'route3', screen: 'dashboard', page: (activeBtn && activeBtn.dataset.page) || 'profile' };
        }
        if (auth && auth.classList.contains('active')) {
            const signup = document.getElementById('signupForm');
            return { app: 'route3', screen: 'auth', tab: signup && signup.classList.contains('active') ? 'signup' : 'login' };
        }
        return { app: 'route3', screen: 'welcome' };
    }

    function sameState(a, b) {
        return !!a && !!b && a.screen === b.screen && (a.page || '') === (b.page || '') && (a.tab || '') === (b.tab || '');
    }

    function ownState() {
        const st = window.history.state;
        return st && st.app === 'route3' ? st : null;
    }

    // Called after every screen change.
    function record() {
        if (restoring) return;
        const next = currentAppState();
        const prev = ownState();
        if (sameState(prev, next)) return;
        const stillLoading = document.readyState !== 'complete';
        const replace = stillLoading
            || (!prev && next.screen === 'welcome')
            || (prev && prev.screen === 'auth' && (next.screen === 'auth' || next.screen === 'dashboard'));
        try {
            if (replace) window.history.replaceState(next, '');
            else window.history.pushState(next, '');
        } catch (e) { /* history unavailable: ignore */ }
    }

    function closeOpenModals() {
        ['closePrintOptionModal', 'closeRateModal', 'closeSupportModal', 'closeReceiptModal', 'closeShipmentModal'].forEach(function (name) {
            try { if (typeof window[name] === 'function') window[name](); } catch (e) { /* ignore */ }
        });
    }

    function applyState(st) {
        restoring = true;
        try {
            closeOpenModals();
            const loggedIn = !!(authToken && currentUser);
            if (st.screen === 'dashboard') {
                if (!loggedIn) {
                    showWelcome();
                    window.history.replaceState({ app: 'route3', screen: 'welcome' }, '');
                    return;
                }
                const buttons = Array.prototype.slice.call(document.querySelectorAll('.nav-btn'));
                const target = buttons.filter(function (b) { return b.dataset.page === st.page; })[0] || buttons[0];
                buttons.forEach(function (b) { b.classList.toggle('active', b === target); });
                showDashboard();
            } else if (st.screen === 'auth') {
                if (loggedIn) {
                    showDashboard();
                    window.history.replaceState(currentAppState(), '');
                    return;
                }
                showAuth();
                setAuthView(st.tab || 'login');
            } else {
                showWelcome();
            }
        } finally {
            restoring = false;
        }
    }

    // Tag the very first history entry as the welcome screen.
    if (!ownState()) {
        try { window.history.replaceState({ app: 'route3', screen: 'welcome' }, ''); } catch (e) { /* ignore */ }
    }

    // Record a history entry whenever the app switches screen.
    ['showWelcome', 'showAuth', 'setAuthView', 'showDashboard'].forEach(function (name) {
        const original = window[name];
        if (typeof original !== 'function') return;
        window[name] = function () {
            const result = original.apply(this, arguments);
            record();
            return result;
        };
    });

    // ...and whenever a dashboard page is opened from the sidebar.
    document.addEventListener('DOMContentLoaded', function () {
        document.querySelectorAll('.nav-btn').forEach(function (btn) {
            btn.addEventListener('click', record);
        });
    });

    // Back / Forward buttons.
    window.addEventListener('popstate', function (event) {
        const st = event.state && event.state.app === 'route3' ? event.state : { screen: 'welcome' };
        applyState(st);
    });
})();

// ==================== WELCOME PAGE: SCROLL EFFECTS ====================
// Content fades/slides in as the visitor scrolls, a thin progress bar shows how far
// they have scrolled, the header gets a shadow, and the nav highlights the section
// being viewed. Without IntersectionObserver (or with "reduce motion" on) everything
// simply stays visible.
(function setupWelcomeScrollEffects() {
    function init() {
        const screen = document.getElementById('welcomeScreen');
        if (!screen) return;

        // --- progress bar + header shadow ---
        const header = screen.querySelector('.wc-header');
        if (header) {
            const bar = document.createElement('div');
            bar.className = 'wc-progress';
            header.appendChild(bar);
            let ticking = false;
            const update = function () {
                ticking = false;
                const max = screen.scrollHeight - screen.clientHeight;
                bar.style.transform = 'scaleX(' + (max > 0 ? Math.min(1, screen.scrollTop / max) : 0) + ')';
                header.classList.toggle('wc-scrolled', screen.scrollTop > 8);
                const cue = screen.querySelector('.wc-scroll-cue');
                if (cue) cue.classList.toggle('wc-cue-hide', screen.scrollTop > 60);
            };
            screen.addEventListener('scroll', function () {
                if (!ticking) { ticking = true; window.requestAnimationFrame(update); }
            }, { passive: true });
            update();
        }

        if (!('IntersectionObserver' in window)) return;

        // --- highlight the nav link of the section in view ---
        const links = Array.prototype.slice.call(screen.querySelectorAll('.wc-nav a[href^="#wc"]'));
        const sections = links.map(function (a) { return document.getElementById(a.getAttribute('href').slice(1)); });
        const spy = new IntersectionObserver(function (entries) {
            entries.forEach(function (entry) {
                if (!entry.isIntersecting) return;
                links.forEach(function (a, i) { a.classList.toggle('active', sections[i] === entry.target); });
            });
        }, { rootMargin: '-45% 0px -50% 0px' });
        sections.forEach(function (s) { if (s) spy.observe(s); });

        // --- reveal on scroll (fade-only when the visitor prefers reduced motion) ---
        screen.classList.add('wc-js');
        const groups = [
            ['.wc-trust > div', 'up', 0.1],
            ['.wc-section-heading > *', 'up', 0.08],
            ['.wc-service-card', 'up', 0.14],
            ['.wc-note', 'fade', 0],
            ['.wc-tracking-copy', 'left', 0],
            ['.wc-tracking-form', 'right', 0.1],
            ['#welcomeTrackResult', 'up', 0],
            ['.wc-contact-panel', 'zoom', 0],
            ['.wc-footer', 'fade', 0]
        ];
        const items = [];
        groups.forEach(function (g) {
            Array.prototype.forEach.call(screen.querySelectorAll(g[0]), function (el, i) {
                el.classList.add('wc-reveal');
                el.setAttribute('data-reveal', g[1]);
                el.style.setProperty('--wc-delay', (i * g[2]).toFixed(2) + 's');
                items.push(el);
            });
        });

        const io = new IntersectionObserver(function (entries) {
            entries.forEach(function (entry) {
                if (!entry.isIntersecting) return;
                const el = entry.target;
                io.unobserve(el);
                el.classList.add('wc-in');
                // once it has settled, drop the helper classes so hover effects are untouched
                const delay = parseFloat(el.style.getPropertyValue('--wc-delay')) || 0;
                window.setTimeout(function () {
                    el.classList.remove('wc-reveal', 'wc-in');
                    el.removeAttribute('data-reveal');
                    el.style.removeProperty('--wc-delay');
                }, (delay + 1.2) * 1000);
            });
        }, { threshold: 0.12, rootMargin: '0px 0px -6% 0px' });
        items.forEach(function (el) { io.observe(el); });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();

// ==================== OPEN TRACKING FROM A QR / LINK (?track=TRX...) ====================
// The QR code printed on every label points to  <site>/?track=<tracking number>.
// Scanning it opens the public Track Parcel section already showing that shipment.
(function openTrackingFromLink() {
    let number = '';
    try { number = (new URLSearchParams(window.location.search).get('track') || '').trim(); } catch (e) { return; }
    if (!/^[A-Za-z0-9_-]{4,40}$/.test(number)) return;

    function run() {
        // Wait a moment so the normal start-up (session restore, background setup) has finished.
        window.setTimeout(function () {
            if (typeof showWelcome === 'function') showWelcome();
            const section = document.getElementById('wcTracking');
            const input = document.getElementById('welcomeTrackInput');
            if (input) input.value = number;
            if (section) {
                const screen = document.getElementById('welcomeScreen');
                if (screen) screen.scrollTop = Math.max(0, section.offsetTop - 84);
            }
            if (typeof welcomeTrackShipment === 'function') welcomeTrackShipment(number);
        }, 400);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
    else run();
})();