const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
// Prefer native bcrypt (runs in a thread pool, so logins don't freeze every other
// request while hashing). Falls back to pure-JS bcryptjs if native isn't installed.
// Hashes are 100% compatible between the two, so existing users keep working.
let bcrypt;
try {
    bcrypt = require('bcrypt');
} catch (e) {
    bcrypt = require('bcryptjs');
}
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const { body, validationResult } = require('express-validator');
require('dotenv').config();
const path = require('path');
const https = require('https');
const querystring = require('querystring');
const { syncShipmentToAPX } = require('./services/apxSyncService');
const { sendPushToSubscriptions } = require('./services/pushService');
const ups = require('./services/upsService');

const app = express();

// Render (and most hosting platforms) put the app behind a reverse proxy,
// which sets the X-Forwarded-For header. Without this, Express doesn't
// trust that header, so req.ip and express-rate-limit can't correctly
// tell users apart by IP — they'd all appear to share the proxy's IP.
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;

// ==================== ENVIRONMENT ====================
console.log('\n🚚 ROUTE3 TRAX Logistics Server');
console.log(`📦 Environment: ${process.env.NODE_ENV || 'development'}`);
console.log(`🌐 Port: ${process.env.PORT || 3000}`);
console.log(`📁 Serving frontend from: ${path.join(__dirname, '../frontend')}`);
console.log('\n📦 Tracking System:');
console.log('   1️⃣ SmartCargo API (LIVE REAL DATA) ✅');
console.log('   2️⃣ ROUTE3 Database (REAL DATA) ✅');
console.log('   3️⃣ User Created Shipments (PERSISTENT STORAGE) ✅');
console.log('   4️⃣ Customer C/N Number Support ✅');
console.log('   5️⃣ Unknown numbers → honest "not found" response ✅');

// ==================== MIDDLEWARE ====================
app.use(compression());
app.use(cors({
    origin: process.env.NODE_ENV === 'production' 
        ? ['https://route-3.onrender.com'] 
        : ['http://localhost:3000', 'http://localhost:5500', 'http://127.0.0.1:5500'],
    credentials: true
}));
app.use(express.json());

// Serve frontend files
app.use(express.static(path.join(__dirname, '../frontend')));

const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    message: { error: 'Too many requests, please try again later.' }
});
app.use('/api/', limiter);

// ==================== DATABASE CONNECTION ====================
console.log('\n📊 Connecting to MongoDB...');

mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trax', {
    maxPoolSize: 10,                  // reuse connections instead of opening new ones
    serverSelectionTimeoutMS: 8000,   // fail fast instead of hanging if Atlas is unreachable
    socketTimeoutMS: 30000
})
.then(() => console.log('✅ MongoDB connected successfully'))
.catch(err => {
    console.error('❌ MongoDB connection error:', err.message);
    console.log('⚠️ Starting without database - data will not persist!');
});

// ==================== MODELS ====================
const UserSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    password: { type: String, required: true },
    phone: { type: String, required: true, trim: true },
    balance: { type: Number, default: 100, min: 0 },
    shipments: [{ type: String, trim: true }],
    customerCNumbers: [{ type: String, trim: true }],
    createdAt: { type: Date, default: Date.now }
});

UserSchema.pre('save', async function(next) {
    if (!this.isModified('password')) return next();
    try {
        this.password = await bcrypt.hash(this.password, 10);
        next();
    } catch (error) {
        next(error);
    }
});

UserSchema.methods.comparePassword = async function(password) {
    return bcrypt.compare(password, this.password);
};

UserSchema.methods.generateToken = function() {
    return jwt.sign(
        { userId: this._id, email: this.email },
        process.env.JWT_SECRET || 'trax_secret_key_2026',
        { expiresIn: '7d' }
    );
};

const User = mongoose.model('User', UserSchema);

// ---- Push notification subscriptions ----
// Keyed by email rather than userId.
const PushSubscriptionSchema = new mongoose.Schema({
    email: { type: String, required: true, lowercase: true, trim: true, index: true },
    subscription: { type: Object, required: true }, // raw PushSubscription JSON from the browser
    createdAt: { type: Date, default: Date.now }
});
PushSubscriptionSchema.index({ email: 1, 'subscription.endpoint': 1 }, { unique: true });
const PushSubscription = mongoose.model('PushSubscription', PushSubscriptionSchema);

const TransactionSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: ['deposit', 'payment', 'refund'], required: true },
    amount: { type: Number, required: true, min: 0 },
    status: { type: String, enum: ['pending', 'completed', 'failed', 'cancelled'], default: 'completed' },
    description: { type: String, required: true },
    trackingNumber: { type: String, trim: true },
    customerCNumber: { type: String, trim: true },
    reference: { type: String, unique: true, required: true },
    createdAt: { type: Date, default: Date.now },
    completedAt: { type: Date }
});

TransactionSchema.pre('save', function(next) {
    if (this.isModified('status') && this.status === 'completed' && !this.completedAt) {
        this.completedAt = new Date();
    }
    next();
});

TransactionSchema.index({ userId: 1, createdAt: -1 }); // speeds up per-user transaction lists

const Transaction = mongoose.model('Transaction', TransactionSchema);

// ==================== SHIPMENT STORAGE MODEL (WITH C/N NUMBER) ====================
const StoredShipmentSchema = new mongoose.Schema({
    trackingNumber: { type: String, required: true, unique: true, trim: true },
    customerCNumber: { type: String, required: true, unique: true, trim: true },
    rapidexId: { type: String, unique: true, sparse: true, trim: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    shipperName: { type: String, required: true },
    shipperAddress: { type: String, default: 'N/A' },
    shipperPhone: { type: String, default: 'N/A' },
    shipperCity: { type: String, default: 'N/A' },
    consigneeName: { type: String, required: true },
    consigneeAddress: { type: String, default: 'N/A' },
    consigneePhone: { type: String, default: 'N/A' },
    consigneeCity: { type: String, default: 'N/A' },
    description: { type: String, required: true },
    weight: { type: String, default: '1' },
    pieces: { type: String, default: '1' },
    boxes: { type: String, default: '1' },
    service: { type: String, default: 'Standard' },
    // Dimensions in CM + volumetric weight (kg) = L x W x H / 5000
    length: { type: Number, default: null },
    width: { type: Number, default: null },
    height: { type: Number, default: null },
    volumetricWeight: { type: Number, default: null },
    // Shipping amount entered manually by the user at booking time
    shippingAmount: { type: Number, default: null },
    // ---- Charges / insurance / payment (printed on the slip) ----
    packagingCharges: { type: Number, default: 0 },
    insuranceRequired: { type: Boolean, default: false },
    declaredValue: { type: Number, default: 0 },
    insuranceCharges: { type: Number, default: 0 },   // INSURANCE_RATE (2%) of declaredValue when insured
    totalAmount: { type: Number, default: null },     // service + packaging + insurance
    paymentMode: { type: String, default: 'Cash' },   // Cash | Online
    specialInstructions: { type: String, default: '' },
    origin: { type: String, default: 'Pakistan' },
    destination: { type: String, default: 'International' },
    status: { type: String, default: 'Created' },
    lastUpdate: { type: String, default: '' },
    // ---- APX / SmartCargo sync status ----
    apxSynced: { type: Boolean, default: false },
    apxSyncStatus: { type: String, default: 'not_configured' }, // not_configured | synced | failed | error
    apxTrackingNumber: { type: String, default: null },   // real "Tracking No." held by APX (shown as the UPX ID)
    apxCNumber: { type: String, default: null },          // real C/N from the APX portal (e.g. 1350328406)
    upsTrackingNumber: { type: String, default: null },   // real UPS 1Z number (only from a PRODUCTION UPS booking)
    upsShipmentId: { type: String, default: null },
    upsLabel: { type: String, default: null, select: false },   // base64 GIF label, loaded only when asked for
    upsBookingStatus: { type: String, default: null },    // booked | sandbox_ok | failed | not_enabled
    upsBookingMessage: { type: String, default: null },
    upsSandboxTrackingNumber: { type: String, default: null },   // UPS TEST number (never shown to customers)
    upxNumber: { type: String, default: null },           // our own UPX number (8754 9xxxxx), used when no real APX number is linked
    apxSyncMessage: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now }
});

StoredShipmentSchema.pre('save', function(next) {
    this.updatedAt = new Date();
    if (!this.lastUpdate) {
        this.lastUpdate = new Date().toISOString();
    }
    next();
});

StoredShipmentSchema.index({ userId: 1, createdAt: -1 }); // speeds up "my shipments" list (was a full collection scan)

const StoredShipment = mongoose.model('StoredShipment', StoredShipmentSchema);

// ==================== AUTH MIDDLEWARE ====================
const authenticate = async (req, res, next) => {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) {
        return res.status(401).json({ error: 'Authentication required' });
    }
    
    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET || 'trax_secret_key_2026');
        // lean() + no password hash = much lighter than loading a full Mongoose document on every request
        const user = await User.findById(decoded.userId).select('-password').lean();
        if (!user) {
            return res.status(401).json({ error: 'User not found' });
        }
        req.user = user;
        req.userId = decoded.userId;
        next();
    } catch (error) {
        res.status(401).json({ error: 'Invalid or expired token' });
    }
};

// ==================== HEALTH CHECK ====================
app.get('/api/health', (req, res) => {
    res.json({ 
        status: 'OK', 
        message: 'Server running with SmartCargo integration',
        timestamp: new Date().toISOString()
    });
});

// ==================== PUSH NOTIFICATIONS ====================
app.get('/api/push/vapid-public-key', (req, res) => {
    res.json({ publicKey: process.env.VAPID_PUBLIC_KEY || null });
});

app.post('/api/push/subscribe', [
    body('email').isEmail().withMessage('Valid email is required'),
    body('subscription').notEmpty().withMessage('Subscription is required')
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ error: errors.array()[0].msg, success: false });
        }

        const { email, subscription } = req.body;
        if (!subscription.endpoint) {
            return res.status(400).json({ error: 'Invalid subscription', success: false });
        }
        const normalizedEmail = email.toLowerCase().trim();

        await PushSubscription.findOneAndUpdate(
            { email: normalizedEmail, 'subscription.endpoint': subscription.endpoint },
            { email: normalizedEmail, subscription },
            { upsert: true, new: true }
        );

        res.json({ success: true });
    } catch (error) {
        console.error('Push subscribe error:', error);
        res.status(500).json({ error: 'Server error', success: false });
    }
});

// ==================== AUTH ROUTES ====================
app.post('/api/auth/signup', [
    body('name').notEmpty().withMessage('Name is required').trim(),
    body('email').isEmail().withMessage('Valid email is required'),
    body('phone').notEmpty().withMessage('Phone number is required').trim(),
    body('password').isLength({ min: 6 }).withMessage('Password must be at least 6 characters')
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ 
                error: errors.array()[0].msg,
                success: false 
            });
        }

        const { name, email, phone, password } = req.body;
        const normalizedEmail = email.toLowerCase().trim();

        const existingUser = await User.findOne({ email: normalizedEmail });

        if (existingUser) {
            return res.status(400).json({
                error: 'Email already exists',
                success: false
            });
        }

        const user = new User({
            name,
            email: normalizedEmail,
            phone,
            password
        });
        await user.save();

        const token = user.generateToken();
        res.json({
            success: true,
            token,
            user: { id: user._id, name: user.name, email: user.email, phone: user.phone },
            message: 'Account created successfully!'
        });
    } catch (error) {
        console.error('Signup error:', error);
        res.status(500).json({ 
            error: 'Server error during signup', 
            success: false 
        });
    }
});

app.post('/api/auth/login', [
    body('email').isEmail().withMessage('Valid email is required'),
    body('password').notEmpty().withMessage('Password is required')
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ 
                error: errors.array()[0].msg,
                success: false 
            });
        }

        const { email, password } = req.body;
        const user = await User.findOne({ email });
        
        if (!user || !(await user.comparePassword(password))) {
            return res.status(401).json({ 
                error: 'Invalid credentials', 
                success: false 
            });
        }

        const token = user.generateToken();
        res.json({
            success: true,
            token,
            user: { id: user._id, name: user.name, email: user.email, phone: user.phone }
        });
    } catch (error) {
        console.error('Login error:', error);
        res.status(500).json({ 
            error: 'Server error during login', 
            success: false 
        });
    }
});

app.put('/api/auth/update-profile', authenticate, [
    body('name').optional().trim(),
    body('email').optional().isEmail().normalizeEmail(),
    body('phone').optional().trim(),
    body('password').optional().isLength({ min: 6 }).withMessage('Password must be at least 6 characters')
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ 
                error: errors.array()[0].msg,
                success: false 
            });
        }

        const { name, email, phone, password } = req.body;
        const updates = {};
        
        if (name) updates.name = name;
        if (email) updates.email = email;
        if (phone) updates.phone = phone;
        if (password && password.length >= 6) {
            updates.password = await bcrypt.hash(password, 10);
        }
        
        const updatedUser = await User.findByIdAndUpdate(
            req.userId, 
            updates, 
            { new: true }
        );
        
        res.json({
            success: true,
            user: {
                id: updatedUser._id,
                name: updatedUser.name,
                email: updatedUser.email,
                phone: updatedUser.phone
            }
        });
    } catch (error) {
        console.error('Profile update error:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// ==================== FUNCTION TO GENERATE C/N NUMBER ====================
// C/N format: 10 digits starting with 1350 (same look as the APX C/Ns, no "CN" prefix).
// The digits after 1350 always start with 9 (1350 9xxxxx): APX's own C/Ns are currently around
// 13503xxxxx, so our range stays clear of them and a number we hand out can't be a real APX C/N.
const OWN_CN_REGEX = /^13509\d{5}$/;
function isOwnCNumber(value) {
    return OWN_CN_REGEX.test(String(value || '').trim());
}
function randomCustomerCNumber() {
    return '13509' + Math.floor(Math.random() * 100000).toString().padStart(5, '0');
}
// Unique against our own database (the field has a unique index). Falls back to the last try.
async function generateCustomerCNumber() {
    let candidate = randomCustomerCNumber();
    for (let i = 0; i < 15; i++) {
        const taken = await StoredShipment.exists({ customerCNumber: candidate });
        if (!taken) return candidate;
        candidate = randomCustomerCNumber();
    }
    return candidate;
}

// ==================== FUNCTION TO GENERATE RAPIDEX-STYLE ID ====================
// This is OUR OWN internal ID for the shipment (not from RapidEx's real
// system) — it just uses their "RPX" naming convention so it's easy to
// recognize. Searching it returns this shipment's own real, authentic
// data straight from our database (same as searching the TRX or CN
// number) — it is never sent to or looked up on rapidexpress.pk.
function generateRapidexId() {
    const timestamp = Date.now().toString().slice(-8);
    const random = Math.floor(Math.random() * 1000).toString().padStart(3, '0');
    return 'RPX' + timestamp + random;
}

// The UPX ID shown under the TRX number.
//  1) If a REAL APX Tracking No. is linked (apxTrackingNumber) that one is shown.
//  2) Otherwise our own UPX number is shown: 10 digits, 8754 9xxxxx. APX's own tracking numbers
//     are currently around 87540xxxxx, so this range stays clear of them. It only exists in
//     our system - APX does not know it.
const OWN_UPX_REGEX = /^87549\d{5}$/;
function isOwnUpxNumber(value) {
    return OWN_UPX_REGEX.test(String(value || '').trim());
}
function randomUpxNumber() {
    return '87549' + Math.floor(Math.random() * 100000).toString().padStart(5, '0');
}
async function generateUpxNumber() {
    let candidate = randomUpxNumber();
    for (let i = 0; i < 15; i++) {
        const taken = (await StoredShipment.exists({ $or: [{ upxNumber: candidate }, { apxTrackingNumber: candidate }] }))
            || (await ExternalUpx.exists({ upxNumber: candidate }));
        if (!taken) return candidate;
        candidate = randomUpxNumber();
    }
    return candidate;
}
// Gives a shipment its UPX number if it has neither a real APX number nor one of ours yet
// (new shipments, and old ones the first time they are tracked). Never throws.
async function ensureUpxNumber(shipment) {
    try {
        if (!shipment || shipment.upsTrackingNumber || shipment.apxTrackingNumber || shipment.upxNumber) return;
        const n = await generateUpxNumber();
        shipment.upxNumber = n;
        await StoredShipment.updateOne({ _id: shipment._id, upxNumber: null }, { $set: { upxNumber: n } });
    } catch (err) {
        console.log('⚠️ Could not assign UPX number:', err.message);
    }
}
function upxIdOf(shipment) {
    const v = String((shipment && (shipment.upsTrackingNumber || shipment.apxTrackingNumber || shipment.upxNumber)) || '').trim();
    return v || null;
}

// ==================== UPX ID FOR TRACKING NUMBERS THAT ARE NOT OURS ====================
// When someone tracks a number that was created on another website (RapidEx, APX, UPS ...),
// it still gets its own UPX ID (8754 9xxxxx). It is saved once, so the same number always
// shows the same UPX ID, and tracking that UPX ID later finds the original number again.
const ExternalUpxSchema = new mongoose.Schema({
    trackingNumber: { type: String, required: true, unique: true, uppercase: true, trim: true },
    upxNumber: { type: String, required: true, unique: true },
    createdAt: { type: Date, default: Date.now }
});
const ExternalUpx = mongoose.model('ExternalUpx', ExternalUpxSchema);

async function withExternalUpx(response, key) {
    const upx = await externalUpxFor(key);
    if (upx) response.rapidexId = upx;
    return response;
}

async function externalUpxFor(trackingNumber) {
    const key = String(trackingNumber || '').trim().toUpperCase();
    if (!key) return null;
    try {
        const existing = await ExternalUpx.findOne({ trackingNumber: key }).lean();
        if (existing) return existing.upxNumber;
        for (let i = 0; i < 15; i++) {
            const candidate = randomUpxNumber();
            const taken = (await StoredShipment.exists({ $or: [{ upxNumber: candidate }, { apxTrackingNumber: candidate }] }))
                || (await ExternalUpx.exists({ upxNumber: candidate }));
            if (taken) continue;
            try {
                const doc = await ExternalUpx.create({ trackingNumber: key, upxNumber: candidate });
                return doc.upxNumber;
            } catch (err) {
                if (err && err.code === 11000) {
                    // Someone saved this tracking number a moment ago - use theirs.
                    const again = await ExternalUpx.findOne({ trackingNumber: key }).lean();
                    if (again) return again.upxNumber;
                    continue;
                }
                throw err;
            }
        }
    } catch (err) {
        console.log('⚠️ Could not assign UPX number to external tracking:', err.message);
    }
    return null;
}

// ==================== UPDATED CREATE SHIPMENT - WITH C/N NUMBER ====================
// Insurance is charged at 2% of the declared value.
const INSURANCE_RATE = 0.02;
const roundMoney = n => Math.round(n * 100) / 100;

app.post('/api/auth/create-shipment', authenticate, [
    body('shipperName').notEmpty().withMessage('Shipper name is required'),
    body('consigneeName').notEmpty().withMessage('Consignee name is required'),
    body('description').notEmpty().withMessage('Description is required')
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ 
                error: errors.array()[0].msg,
                success: false 
            });
        }

        const {
            shipperName,
            shipperAddress,
            shipperPhone,
            shipperCity,
            consigneeName,
            consigneeAddress,
            consigneePhone,
            consigneeCity,
            description,
            weight,
            quantity,
            boxes,
            service,
            shippingAmount,
            packagingCharges,
            insuranceRequired,
            declaredValue,
            paymentMode,
            specialInstructions,
            length,
            width,
            height,
            origin,
            destination,
            apxTrackingNumber, // optional: real number from APX's own system, if staff already created it there
            bookWithUps,         // optional: book this shipment with UPS (real 1Z number + label)
            consigneePostalCode,
            goodsValueUsd
        } = req.body;

        // Dimensions (cm) — optional, but if given they must be valid positive numbers
        const dimL = Number(length), dimW = Number(width), dimH = Number(height);
        const amountNum = (shippingAmount === undefined || shippingAmount === null || shippingAmount === '') ? null : Number(shippingAmount);
        const amountOk = amountNum !== null && Number.isFinite(amountNum) && amountNum >= 0;
        const dimsOk = [dimL, dimW, dimH].every(n => Number.isFinite(n) && n > 0 && n <= 100000);

        // ---- Packaging, insurance (2% of declared value), total, payment mode ----
        const isBlank = v => v === undefined || v === null || v === '';
        const packagingNum = isBlank(packagingCharges) ? 0 : Number(packagingCharges);
        if (!Number.isFinite(packagingNum) || packagingNum < 0) {
            return res.status(400).json({ error: 'Please enter a valid Packaging Charges amount', success: false });
        }
        const insured = insuranceRequired === true || ['yes', 'true', '1'].includes(String(insuranceRequired).toLowerCase());
        const declaredNum = isBlank(declaredValue) ? 0 : Number(declaredValue);
        if (insured && (!Number.isFinite(declaredNum) || declaredNum <= 0)) {
            return res.status(400).json({ error: 'Please enter the declared value to be insured', success: false });
        }
        const insuranceNum = insured ? roundMoney(declaredNum * INSURANCE_RATE) : 0;
        const totalNum = roundMoney((amountOk ? amountNum : 0) + packagingNum + insuranceNum);
        const payMode = String(paymentMode || '').toLowerCase() === 'online' ? 'Online' : 'Cash';
        const instructions = String(specialInstructions || '').trim().slice(0, 300);

        // Generate Tracking Number: TRX + timestamp + random
        const trackingNumber = 'TRX' + Date.now().toString().slice(-8) + Math.floor(Math.random() * 100).toString().padStart(2, '0');
        
        // Generate Customer C/N Number: 1350 9xxxxx
        const customerCNumber = await generateCustomerCNumber();

        // Generate our own RapidEx-style ID: RPX + timestamp + random
        const rapidexId = generateRapidexId();
        
        // One atomic update instead of load-whole-user + save
        await User.updateOne(
            { _id: req.userId },
            { $push: { shipments: trackingNumber, customerCNumbers: customerCNumber } }
        );

        // Save shipment to database with all three numbers
        const storedShipment = new StoredShipment({
            trackingNumber,
            customerCNumber,
            rapidexId,
            userId: req.userId,
            shipperName,
            shipperAddress: shipperAddress || 'N/A',
            shipperPhone: shipperPhone || 'N/A',
            shipperCity: shipperCity || 'N/A',
            consigneeName,
            consigneeAddress: consigneeAddress || 'N/A',
            consigneePhone: consigneePhone || 'N/A',
            consigneeCity: consigneeCity || 'N/A',
            description,
            weight: weight || '1',
            pieces: quantity || '1',
            boxes: boxes || '1',
            service: String(service || '').toLowerCase() === 'express' ? 'Express' : 'Standard',
            ...(amountOk ? { shippingAmount: amountNum } : {}),
            packagingCharges: roundMoney(packagingNum),
            insuranceRequired: insured,
            declaredValue: insured ? roundMoney(declaredNum) : 0,
            insuranceCharges: insuranceNum,
            totalAmount: totalNum,
            paymentMode: payMode,
            specialInstructions: instructions,
            ...(dimsOk ? { length: dimL, width: dimW, height: dimH, volumetricWeight: Math.round((dimL * dimW * dimH / 5000) * 100) / 100 } : {}),
            origin: origin || 'Pakistan',
            destination: destination || 'International',
            status: 'Created',
            lastUpdate: new Date().toISOString()
        });

        await storedShipment.save();

        // ==================== APX / SMARTCARGO LINK & VERIFY ====================
        // Best-effort: never blocks or fails shipment creation on our own site.
        //
        // If staff already created this shipment inside the REAL APX/SmartCargo
        // system and pasted that real tracking number, we verify it against
        // APX's own live tracking lookup (the same one used elsewhere in this
        // app) — this confirms the number is genuine and real APX data will
        // show up if anyone searches it, on APX's site or on ours.
        //
        // If no APX number was supplied, we fall back to the auto-sync stub
        // (safe no-op until a real write API is configured — see apxSyncService.js).
        try {
            if (apxTrackingNumber && apxTrackingNumber.trim()) {
                const cleanApxNumber = apxTrackingNumber.trim();
                try {
                    const apxData = await fetchFromSmartCargo(cleanApxNumber);
                    if (apxData && apxData.success) {
                        // The staff may type either the APX C/N (1350...) or the Tracking No. (8754... / 1Z...).
                        // APX answers with its own real Tracking No. for either one - keep that as the UPX ID.
                        const realTrackingNo = String((apxData.data && apxData.data.trackingNo) || '').trim();
                        storedShipment.apxSynced = true;
                        storedShipment.apxSyncStatus = 'verified';
                        storedShipment.apxTrackingNumber = realTrackingNo || cleanApxNumber;
                        storedShipment.apxCNumber = (realTrackingNo && realTrackingNo !== cleanApxNumber) ? cleanApxNumber : null;
                        storedShipment.apxSyncMessage = 'Verified live against APX/SmartCargo — this number returns real, authentic tracking data.';
                    } else {
                        storedShipment.apxSynced = false;
                        storedShipment.apxSyncStatus = 'verification_failed';
                        storedShipment.apxTrackingNumber = cleanApxNumber;
                        storedShipment.apxSyncMessage = 'This number was not found on APX/SmartCargo — please double-check it was entered correctly in their system.';
                    }
                } catch (verifyErr) {
                    storedShipment.apxSynced = false;
                    storedShipment.apxSyncStatus = 'verification_error';
                    storedShipment.apxTrackingNumber = cleanApxNumber;
                    storedShipment.apxSyncMessage = `Could not verify against APX right now: ${verifyErr.message}`;
                }
            } else {
                const apxResult = await syncShipmentToAPX(storedShipment);
                storedShipment.apxSynced = apxResult.synced;
                storedShipment.apxSyncStatus = apxResult.status;
                storedShipment.apxSyncMessage = apxResult.message || '';
                if (apxResult.apxTrackingNumber) {
                    storedShipment.apxTrackingNumber = apxResult.apxTrackingNumber;
                }
            }
            await storedShipment.save();
        } catch (syncErr) {
            console.log('⚠️ APX sync step failed (shipment still saved locally):', syncErr.message);
        }

        // ==================== UPS BOOKING (optional, real 1Z number) ====================
        // Only when staff tick "Book with UPS". The 1Z number is shown ONLY if it came from a
        // PRODUCTION booking at UPS. Sandbox numbers are test data and are never shown.
        let upsBooking = null;
        if (bookWithUps === true || String(bookWithUps).toLowerCase() === 'true') {
            if (storedShipment.apxTrackingNumber) {
                upsBooking = { status: 'skipped', message: 'Already linked with an APX number - UPS booking skipped' };
            } else if (!ups.isShippingEnabled()) {
                upsBooking = { status: 'not_enabled', message: 'UPS booking is not enabled on the server' };
            } else {
                const r = await ups.createShipment({
                    consignee: {
                        name: consigneeName,
                        phone: consigneePhone,
                        address: consigneeAddress,
                        city: consigneeCity,
                        postal: consigneePostalCode,
                        country: destination
                    },
                    description,
                    weightKg: weight,
                    pieces: quantity,
                    goodsValueUsd,
                    reference: trackingNumber,
                    lengthCm: dimsOk ? dimL : undefined,
                    widthCm: dimsOk ? dimW : undefined,
                    heightCm: dimsOk ? dimH : undefined
                });
                if (r.ok && ups.isProduction()) {
                    storedShipment.upsTrackingNumber = r.trackingNumber;
                    storedShipment.upsShipmentId = r.shipmentId;
                    storedShipment.upsLabel = r.labelBase64 || null;
                    storedShipment.upsBookingStatus = 'booked';
                    upsBooking = { status: 'booked', message: 'Booked with UPS', trackingNumber: r.trackingNumber };
                } else if (r.ok) {
                    storedShipment.upsSandboxTrackingNumber = r.trackingNumber;
                    storedShipment.upsBookingStatus = 'sandbox_ok';
                    upsBooking = { status: 'sandbox_ok', message: 'UPS TEST booking worked (test number, not shown to customers)' };
                } else {
                    storedShipment.upsBookingStatus = 'failed';
                    storedShipment.upsBookingMessage = String(r.error || '').slice(0, 300);
                    upsBooking = { status: 'failed', message: r.error };
                }
                try { await storedShipment.save(); } catch (e) { console.log('⚠️ Could not save UPS booking result:', e.message); }
            }
        }

        await ensureUpxNumber(storedShipment);

        res.json({
            success: true,
            upsBooking,
            trackingNumber,
            customerCNumber,
            rapidexId: upxIdOf(storedShipment),
            apxSynced: storedShipment.apxSynced,
            apxSyncStatus: storedShipment.apxSyncStatus,
            apxSyncMessage: storedShipment.apxSyncMessage,
            apxTrackingNumber: storedShipment.apxTrackingNumber,
            packagingCharges: storedShipment.packagingCharges,
            insuranceRequired: storedShipment.insuranceRequired,
            declaredValue: storedShipment.declaredValue,
            insuranceCharges: storedShipment.insuranceCharges,
            totalAmount: storedShipment.totalAmount,
            paymentMode: storedShipment.paymentMode,
            specialInstructions: storedShipment.specialInstructions,
            message: 'Shipment created successfully!'
        });
    } catch (error) {
        console.error('Create shipment error:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// ==================== GET SHIPMENT BY TRACKING NUMBER OR C/N NUMBER ====================
const rapidExResultCache = new Map();
const RAPIDEX_FRESH_MS = 2 * 60 * 1000;
const RAPIDEX_STALE_MS = 24 * 60 * 60 * 1000;
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of rapidExResultCache) if (now - v.at > RAPIDEX_STALE_MS) rapidExResultCache.delete(k);
}, 30 * 60 * 1000).unref();

const trackHandler = async (req, res) => {
    const { trackingNumber } = req.params;
    const cleanNumber = trackingNumber.trim();
    console.log(`\n🔍 ===== TRACKING REQUEST: ${cleanNumber} =====`);

    if (!cleanNumber || cleanNumber.length < 5) {
        return res.status(400).json({
            error: 'Invalid tracking number',
            message: 'Please enter a valid tracking number',
            success: false
        });
    }

    // ============================================================
    // STEP 1: Check if it's a user-created shipment (TRX, CN, or our
    // own RPX id) — this always runs BEFORE the external RapidEx step,
    // so an RPX id we generated ourselves returns OUR real shipment
    // data and never gets sent to rapidexpress.pk.
    // ============================================================
    // Case-insensitive: "trx12345678" typed in lowercase must still find the shipment.
    const lookupKey = cleanNumber.toUpperCase();
    if (/^(TRX|CN|RPX)/.test(lookupKey) || isOwnCNumber(lookupKey) || isOwnUpxNumber(lookupKey)) {
        console.log(`🔍 Checking user-created shipment: ${cleanNumber}`);
        try {
            // Search by trackingNumber, customerCNumber, OR our own rapidexId
            const storedShipment = await StoredShipment.findOne({
                $or: [
                    { trackingNumber: lookupKey },
                    { customerCNumber: lookupKey },
                    { rapidexId: lookupKey },
                    { upxNumber: lookupKey }
                ]
            }).lean();
            
            if (storedShipment) {
                console.log(`✅ Found user-created shipment: ${cleanNumber}`);
                console.log(`📋 Tracking: ${storedShipment.trackingNumber}, C/N: ${storedShipment.customerCNumber}`);
                
                // Ask the partner systems (APX / RapidEx) for the REAL events of this
                // shipment, then merge them with our own "Shipment Created" row.
                await ensureUpxNumber(storedShipment);
                const liveData = await lookupLiveCarrierData(storedShipment);
                console.log(liveData
                    ? `📡 Live data found for ${storedShipment.trackingNumber}: ${liveData.events.length} events`
                    : `ℹ️ No live partner data for ${storedShipment.trackingNumber} yet (showing our own record)`);

                const timeline = buildStoredTimeline(storedShipment, liveData ? liveData.events : []);
                const lastEvent = timeline[timeline.length - 1];
                const domestic = isDomesticShipment(storedShipment.origin, storedShipment.destination);
                const cityOk = c => c && c !== 'N/A';
                const originLabel = domestic && cityOk(storedShipment.shipperCity)
                    ? `${storedShipment.shipperCity}, Pakistan` : (storedShipment.origin || 'Pakistan');
                const destinationLabel = domestic && cityOk(storedShipment.consigneeCity)
                    ? `${storedShipment.consigneeCity}, Pakistan` : (storedShipment.destination || 'International');

                // Determine which number was used for tracking
                const isCN = lookupKey.startsWith('CN') || isOwnCNumber(lookupKey);
                const isRapidex = lookupKey.startsWith('RPX');
                // Whatever number was searched (TRX / C/N / RPX), the result only ever
                // shows the TRX tracking number. C/N and RPX stay generated + searchable
                // in the background but are never sent back to the tracking page.
                const displayNumber = storedShipment.trackingNumber;

                const response = {
                    trackingNumber: storedShipment.trackingNumber,
                    displayNumber: displayNumber,
                    rapidexId: upxIdOf(storedShipment),   // shown under the TRX number as the UPX ID (real APX Tracking No.)
                    latestStatus: (liveData && lastEvent ? lastEvent.status : null) || storedShipment.status || 'Created',
                    latestLocation: (liveData && lastEvent ? lastEvent.location : null)
                        || (domestic && cityOk(storedShipment.consigneeCity) ? storedShipment.consigneeCity : storedShipment.destination) || 'Processing',
                    lastUpdate: (liveData && lastEvent ? `${lastEvent.date} ${lastEvent.time}`.trim() : null) || storedShipment.lastUpdate || new Date().toISOString(),
                    origin: originLabel,
                    destination: destinationLabel,
                    originCode: domestic && cityOk(storedShipment.shipperCity) ? storedShipment.shipperCity : (storedShipment.origin || 'N/A'),
                    destinationCode: domestic && cityOk(storedShipment.consigneeCity) ? storedShipment.consigneeCity : (storedShipment.destination || 'N/A'),
                    timeline: timeline,
                    shipmentDetails: {
                        service: storedShipment.service || 'Standard',
                        weight: storedShipment.weight || 'N/A',
                        weightUnit: 'kg',
                        length: storedShipment.length || null,
                        width: storedShipment.width || null,
                        height: storedShipment.height || null,
                        volumetricWeight: storedShipment.volumetricWeight != null ? storedShipment.volumetricWeight : null,
                        shippingAmount: storedShipment.shippingAmount != null ? storedShipment.shippingAmount : null,
                        pieces: storedShipment.pieces || '1',
                        boxes: storedShipment.boxes || '1',
                        date: new Date(storedShipment.createdAt).toISOString().split('T')[0],
                        mode: domestic ? 'Road' : 'Air',
                        product: storedShipment.description || 'N/A',
                        referenceNo: storedShipment.trackingNumber
                    },
                    shipper: {
                        name: storedShipment.shipperName || 'N/A',
                        city: storedShipment.shipperCity || 'N/A',
                        country: storedShipment.origin || 'Pakistan',
                        address: storedShipment.shipperAddress || 'N/A',
                        phone: storedShipment.shipperPhone || 'N/A'
                    },
                    consignee: {
                        name: storedShipment.consigneeName || 'N/A',
                        city: storedShipment.consigneeCity || 'N/A',
                        country: storedShipment.destination || 'International',
                        zip: 'N/A',
                        address: storedShipment.consigneeAddress || 'N/A',
                        phone: storedShipment.consigneePhone || 'N/A'
                    },
                    bookingDate: new Date(storedShipment.createdAt).toISOString().split('T')[0],
                    deliveryDate: (liveData && liveData.details && liveData.details.expectedDeliveryDate) || 'N/A',
                    pieces: storedShipment.pieces || '1',
                    totalWeight: storedShipment.weight || 'N/A',
                    source: liveData ? 'ROUTE3 - Live Data' : 'ROUTE3 User Created Shipment',
                    liveData: Boolean(liveData),
                    isVerified: true,
                    isRealData: true,
                    isGlobal: false,
                    isUserCreated: true,
                    printData: {
                        shipperName: storedShipment.shipperName,
                        shipperAddress: storedShipment.shipperAddress,
                        shipperPhone: storedShipment.shipperPhone,
                        consigneeName: storedShipment.consigneeName,
                        consigneeAddress: storedShipment.consigneeAddress,
                        consigneePhone: storedShipment.consigneePhone,
                        description: storedShipment.description,
                        weight: storedShipment.weight,
                        pieces: storedShipment.pieces,
                        service: storedShipment.service,
                        origin: storedShipment.origin,
                        destination: storedShipment.destination,
                        createdBy: storedShipment.userId ? 'User' : 'N/A'
                    }
                };
                
                console.log(`✅ Returning user-created shipment data for: ${cleanNumber}`);
                console.log(`🔑 Searched with: ${isCN ? 'Customer C/N' : isRapidex ? 'ROUTE3 ID' : 'Tracking ID'}`);
                return res.json(response);
            }
            console.log(`⚠️ User-created shipment not found in database: ${cleanNumber}`);
        } catch (error) {
            console.error('Error checking user shipment:', error);
        }
    }

    // A UPX ID we handed out for a number from another website: track that number instead.
    if (isOwnUpxNumber(lookupKey) && !req.upxAliasResolved) {
        try {
            const alias = await ExternalUpx.findOne({ upxNumber: lookupKey }).lean();
            if (alias) {
                req.upxAliasResolved = true;
                req.params.trackingNumber = alias.trackingNumber;
                return trackHandler(req, res);
            }
        } catch (error) {
            console.error('UPX alias lookup error:', error.message);
        }
    }

    // Everything below comes from other websites/carriers: add our own UPX ID to the result.
    const upxKey = (/^TRX/.test(lookupKey) && plainNumberOf(lookupKey)) || lookupKey;
    const sendExternal = async (body) => res.json(await withExternalUpx(body, upxKey));

    // ============================================================
    // STEP 1B: Real UPS number (1Z...) that is not one of our own shipments
    // ============================================================
    if (ups.isUpsNumber(cleanNumber) && ups.isConfigured()) {
        const u = await ups.trackUPS(cleanNumber);
        if (u && u.events.length > 0) {
            const upsNo = cleanNumber.toUpperCase();
            const latest = u.events[u.events.length - 1];
            console.log(`✅ Returning REAL UPS data for: ${upsNo} (${u.events.length} events)`);
            return sendExternal({
                trackingNumber: upsNo,
                customerCNumber: null,
                displayNumber: upsNo,
                searchedWith: 'ROUTE3 Tracking',
                latestStatus: latest.status,
                latestLocation: latest.location,
                lastUpdate: `${latest.date} ${latest.time}`,
                origin: 'N/A',
                destination: 'N/A',
                originCode: 'N/A',
                destinationCode: 'N/A',
                timeline: u.events,
                shipmentDetails: {
                    service: u.details.service || 'Standard',
                    weight: u.details.weight || 'N/A',
                    weightUnit: u.details.weightUnit || 'kg',
                    pieces: '1',
                    date: u.events[0].date || '',
                    mode: 'Air',
                    product: 'N/A',
                    referenceNo: 'N/A'
                },
                deliveryDate: u.details.deliveryDate || 'N/A',
                pieces: '1',
                totalWeight: u.details.weight || 'N/A',
                source: 'ROUTE3 - Live Data',
                isVerified: true,
                isRealData: true,
                isGlobal: true,
                isUserCreated: false
            });
        }
        console.log(`⚠️ UPS returned no data for: ${cleanNumber}`);
    }

    // Partner portals on custservices.com (e.g. Silk Express): ask them right away, in parallel,
    // so the answer is ready by the time we need it below. (RPX numbers belong to RapidEx only.)
    const custPromise = /^rpx/i.test(cleanNumber)
        ? null
        : lookupCustServices(cleanNumber).catch((err) => { console.log(`❌ custservices lookup error: ${err.message}`); return null; });

    // ============================================================
    // STEP 2: RapidEx (RPX-prefixed numbers only — separate carrier)
    // ============================================================
    if (/^rpx/i.test(cleanNumber)) {
        try {
            console.log(`📡 Attempting RapidEx tracker for: ${cleanNumber}`);
            // Same number looked up again within a couple of minutes: reuse the answer instead of
            // asking RapidEx again. If RapidEx has a hiccup, the last good answer (up to 24h old)
            // is shown instead of "not found".
            const cacheKey = cleanNumber.toUpperCase();
            const cached = rapidExResultCache.get(cacheKey);
            let r = null;
            if (cached && Date.now() - cached.at < RAPIDEX_FRESH_MS) {
                r = cached.data;
            } else {
                try {
                    r = await fetchFromRapidEx(cleanNumber);
                    if (r && r.success && r.history && r.history.length > 0) {
                        rapidExResultCache.set(cacheKey, { at: Date.now(), data: r });
                    }
                } catch (fetchErr) {
                    console.log(`❌ RapidEx lookup failed for ${cleanNumber}: ${fetchErr.message}`);
                    r = null;
                }
                if ((!r || !r.history || r.history.length === 0) && cached && Date.now() - cached.at < RAPIDEX_STALE_MS) {
                    console.log(`♻️ Using the last good RapidEx answer for ${cleanNumber}`);
                    r = cached.data;
                }
            }

            if (r && r.success && r.history && r.history.length > 0) {
                // RapidEx's page lists newest-first; flip to chronological
                // order to match how the rest of this app builds timelines.
                const timeline = [...r.history].reverse().map(h => ({
                    date: h.date,
                    time: h.time || '',
                    location: rebrandText(h.location) || 'Processing',
                    status: rebrandText(h.status) || 'In Transit',
                    rawTimeForSort: h.rawTimeForSort || toSortKey(h.date, h.time)
                }));
                const latest = timeline[timeline.length - 1];

                const response = {
                    trackingNumber: cleanNumber,
                    customerCNumber: null,
                    displayNumber: cleanNumber,
                    searchedWith: 'ROUTE3 Tracking',
                    latestStatus: latest?.status || 'In Transit',
                    latestLocation: latest?.location || 'Processing',
                    lastUpdate: latest ? `${latest.date} ${latest.time || ''}`.trim() : new Date().toISOString(),
                    origin: 'Pakistan',
                    destination: r.destination || 'International',
                    originCode: 'N/A',
                    destinationCode: r.destination || 'N/A',
                    timeline: timeline,
                    shipmentDetails: {
                        service: 'Standard',
                        weight: r.weight || 'N/A',
                        weightUnit: 'kg',
                        pieces: r.quantity || '1',
                        date: timeline[0]?.date || '',
                        mode: 'N/A',
                        product: 'N/A',
                        referenceNo: cleanNumber
                    },
                    shipper: { name: 'N/A', city: 'N/A', country: 'N/A', address: 'N/A', phone: 'N/A' },
                    consignee: { name: 'N/A', city: 'N/A', country: r.destination || 'N/A', zip: 'N/A', address: 'N/A', phone: 'N/A' },
                    bookingDate: timeline[0]?.date || '',
                    deliveryDate: r.milestones?.handed_over || 'N/A',
                    pieces: r.quantity || '1',
                    totalWeight: r.weight || 'N/A',
                    source: 'ROUTE3 Tracking - Live Data',
                    isVerified: true,
                    isRealData: true,
                    isGlobal: true,
                    isUserCreated: false,
                    carrier: 'ROUTE3'
                };

                console.log(`✅ Returning REAL RapidEx data for: ${cleanNumber}`);
                console.log(`📦 ${response.timeline.length} events found`);
                return sendExternal(response);
            }
            console.log(`⚠️ RapidEx returned no data for: ${cleanNumber}`);
        } catch (error) {
            console.log(`❌ RapidEx tracker error: ${error.message}`);
        }
    } else {
    // ============================================================
    // STEP 2B: Try SmartCargo API for REAL DATA
    // ============================================================
    try {
        console.log(`📡 Attempting SmartCargo API for: ${cleanNumber}`);
        let result = await fetchFromSmartCargo(cleanNumber);
        // "TRX1350120891" is known to APX as "1350120891" - retry without the prefix.
        const noEvents = r => !(r && r.success && r.data && Array.isArray(r.data.trackingStatus) && r.data.trackingStatus.length > 0);
        if (noEvents(result) && /^TRX/i.test(cleanNumber) && plainNumberOf(cleanNumber)) {
            console.log(`📡 Retrying SmartCargo without the TRX prefix: ${plainNumberOf(cleanNumber)}`);
            try { result = await fetchFromSmartCargo(plainNumberOf(cleanNumber)); } catch (retryErr) { console.log(`❌ SmartCargo retry error: ${retryErr.message}`); }
        }
        
        if (result && result.success && result.data) {
            const d = result.data;
            
            if (d.trackingStatus && d.trackingStatus.length > 0) {
                console.log(`✅✅✅ REAL DATA from SmartCargo for: ${cleanNumber}`);
                console.log(`📊 Found ${d.trackingStatus.length} tracking events`);
                
                const timeline = d.trackingStatus.map(e => ({
                    date: e.statusDate || '',
                    time: e.statusTime || '00:00:00',
                    location: rebrandText(e.location) || 'Processing',
                    status: rebrandText(e.status) || 'In Transit'
                }));
                
                const latest = timeline[timeline.length - 1];
                
                const response = {
                    trackingNumber: d.trackingNo || cleanNumber,
                    customerCNumber: null,
                    displayNumber: d.trackingNo || cleanNumber,
                    searchedWith: 'ROUTE3 Tracking',
                    latestStatus: latest?.status || 'In Transit',
                    latestLocation: latest?.location || 'Processing',
                    lastUpdate: latest ? `${latest.date} ${latest.time}` : new Date().toISOString(),
                    origin: d.shipperCity ? `${d.shipperCity}, ${d.shipperCountry || 'Pakistan'}` : 'Pakistan',
                    destination: d.consgineeCity ? `${d.consgineeCity}, ${d.consgineeCountry || 'International'}` : 'International',
                    originCode: d.shipperCity || 'N/A',
                    destinationCode: d.consgineeCity || 'N/A',
                    timeline: timeline,
                    shipmentDetails: {
                        service: d.serviceName || 'Standard',
                        weight: d.weight || 'N/A',
                        weightUnit: d.pkgsUnit || 'kg',
                        pieces: d.pkgs || '1',
                        date: d.cnDate || '',
                        mode: d.modeOfTransport || 'Air',
                        product: d.productName || 'N/A',
                        referenceNo: d.refNo || 'N/A'
                    },
                    shipper: {
                        name: d.shipperName || 'N/A',
                        city: d.shipperCity || 'N/A',
                        country: d.shipperCountry || 'N/A',
                        address: d.shipperAddress || 'N/A',
                        phone: d.shipperPhone || 'N/A'
                    },
                    consignee: {
                        name: d.consgineeName || 'N/A',
                        city: d.consgineeCity || 'N/A',
                        country: d.consgineeCountry || 'N/A',
                        zip: d.consigneeZipCode || 'N/A',
                        address: d.consigneeAddress || 'N/A',
                        phone: d.consigneePhone || 'N/A'
                    },
                    bookingDate: d.bookingDate || d.cnDate || '',
                    deliveryDate: d.expectedDeliveryDate || 'N/A',
                    pieces: d.pkgs || '1',
                    totalWeight: d.weight || 'N/A',
                    source: 'ROUTE3 - Live Data',
                    isVerified: true,
                    isRealData: true,
                    isGlobal: true,
                    isUserCreated: false
                };
                
                console.log(`✅ Returning REAL SmartCargo data for: ${cleanNumber}`);
                console.log(`📍 Origin: ${response.origin} → Destination: ${response.destination}`);
                console.log(`📦 ${response.timeline.length} events found`);
                return sendExternal(response);
            }
        }
        console.log(`⚠️ SmartCargo returned no data for: ${cleanNumber}`);
        
    } catch (error) {
        console.log(`❌ SmartCargo API error: ${error.message}`);
    }
    }

    // ============================================================
    // STEP 2C: custservices.com portals (Silk Express ...)
    // ============================================================
    if (custPromise) {
        const custResponse = await custPromise;
        if (custResponse) {
            console.log(`✅ REAL DATA from custservices for: ${cleanNumber} (${custResponse.timeline.length} events)`);
            return sendExternal(custResponse);
        }
    }

    // ============================================================
    // STEP 3: Check REAL_DATA_DATABASE
    // ============================================================
    if (/^TRX/i.test(cleanNumber) && !REAL_DATA_DATABASE[cleanNumber] && REAL_DATA_DATABASE[plainNumberOf(cleanNumber)]) {
        // TRX id whose plain number is one of our pre-loaded real shipments
        const plain = plainNumberOf(cleanNumber);
        console.log(`✅ Found REAL data in database for: ${plain} (searched as ${cleanNumber})`);
        return sendExternal({
            ...REAL_DATA_DATABASE[plain],
            trackingNumber: cleanNumber,
            displayNumber: cleanNumber,
            customerCNumber: null,
            searchedWith: 'Pre-loaded Database',
            isUserCreated: false
        });
    }
    if (REAL_DATA_DATABASE[cleanNumber]) {
        console.log(`✅ Found REAL data in database for: ${cleanNumber}`);
        const data = REAL_DATA_DATABASE[cleanNumber];
        data.isUserCreated = false;
        data.customerCNumber = null;
        data.displayNumber = cleanNumber;
        data.searchedWith = 'Pre-loaded Database';
        return sendExternal({ ...data });
    }

    // ============================================================
    // STEP 4: Not found anywhere — return an HONEST error
    // ============================================================
    console.log(`❌ No real data found for: ${cleanNumber}`);
    return res.status(404).json({
        success: false,
        error: 'Tracking number not found',
        message: 'We could not find real tracking data for this number. Please double-check the tracking ID and try again.'
    });
};
app.get('/api/track/:trackingNumber', trackHandler);

// ==================== GET SHIPMENT DETAILS BY TRACKING NUMBER ====================
// UPS label (GIF) for a shipment that was booked with UPS. Owner only.
app.get('/api/shipment/:trackingNumber/ups-label', authenticate, async (req, res) => {
    try {
        const shipment = await StoredShipment.findOne({
            $or: [{ trackingNumber: req.params.trackingNumber }, { customerCNumber: req.params.trackingNumber }],
            userId: req.userId
        }).select('+upsLabel');
        if (!shipment || !shipment.upsLabel) {
            return res.status(404).json({ success: false, error: 'No UPS label for this shipment' });
        }
        res.set('Content-Type', 'image/gif');
        res.set('Cache-Control', 'private, no-store');
        return res.send(Buffer.from(shipment.upsLabel, 'base64'));
    } catch (error) {
        return res.status(500).json({ success: false, error: 'Could not load the UPS label' });
    }
});

app.get('/api/shipment/:trackingNumber', authenticate, async (req, res) => {
    try {
        const { trackingNumber } = req.params;
        const shipment = await StoredShipment.findOne({ 
            $or: [
                { trackingNumber: trackingNumber },
                { customerCNumber: trackingNumber }
            ],
            userId: req.userId 
        });

        if (!shipment) {
            return res.status(404).json({
                success: false,
                error: 'Shipment not found'
            });
        }

        res.json({
            success: true,
            shipment: {
                trackingNumber: shipment.trackingNumber,
                customerCNumber: shipment.customerCNumber,
                shipperName: shipment.shipperName,
                shipperAddress: shipment.shipperAddress,
                shipperPhone: shipment.shipperPhone,
                shipperCity: shipment.shipperCity,
                consigneeName: shipment.consigneeName,
                consigneeAddress: shipment.consigneeAddress,
                consigneePhone: shipment.consigneePhone,
                consigneeCity: shipment.consigneeCity,
                description: shipment.description,
                weight: shipment.weight,
                pieces: shipment.pieces,
                boxes: shipment.boxes || '1',
                service: shipment.service,
                length: shipment.length || null,
                width: shipment.width || null,
                height: shipment.height || null,
                volumetricWeight: shipment.volumetricWeight != null ? shipment.volumetricWeight : null,
                shippingAmount: shipment.shippingAmount != null ? shipment.shippingAmount : null,
                packagingCharges: shipment.packagingCharges || 0,
                insuranceRequired: !!shipment.insuranceRequired,
                declaredValue: shipment.declaredValue || 0,
                insuranceCharges: shipment.insuranceCharges || 0,
                totalAmount: shipment.totalAmount != null ? shipment.totalAmount : (shipment.shippingAmount || 0),
                paymentMode: shipment.paymentMode || 'Cash',
                specialInstructions: shipment.specialInstructions || '',
                origin: shipment.origin,
                destination: shipment.destination,
                status: shipment.status,
                lastUpdate: shipment.lastUpdate,
                createdAt: shipment.createdAt,
                timeline: [
                    {
                        date: new Date(shipment.createdAt).toISOString().split('T')[0],
                        time: new Date(shipment.createdAt).toTimeString().slice(0, 8),
                        location: shipment.origin || 'Pakistan',
                        status: 'Shipment Created'
                    },
                    {
                        date: new Date(shipment.updatedAt).toISOString().split('T')[0],
                        time: new Date(shipment.updatedAt).toTimeString().slice(0, 8),
                        location: shipment.origin || 'Pakistan',
                        status: shipment.status || 'Processing'
                    }
                ]
            }
        });
    } catch (error) {
        console.error('Get shipment error:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// ==================== GET ALL USER SHIPMENTS ====================
app.get('/api/auth/user-shipments', authenticate, async (req, res) => {
    try {
        const shipments = await StoredShipment.find({ userId: req.userId })
            .sort({ createdAt: -1 })
            .limit(500)
            .lean();

        const formattedShipments = shipments.map(s => ({
            trackingNumber: s.trackingNumber,
            customerCNumber: s.customerCNumber,
            rapidexId: s.rapidexId || upxIdOf(s),   // My Shipments table: show our generated RPX ID
            shipperName: s.shipperName,
            consigneeName: s.consigneeName,
            description: s.description,
            weight: s.weight,
            pieces: s.pieces,
            boxes: s.boxes || '1',
            service: s.service,
            status: s.status,
            origin: s.origin,
            destination: s.destination,
            lastUpdate: s.lastUpdate,
            createdAt: s.createdAt
        }));

        res.json({
            success: true,
            shipments: formattedShipments,
            count: formattedShipments.length
        });
    } catch (error) {
        console.error('Get user shipments error:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// ==================== DELETE A SHIPMENT (OWNER ONLY) ====================
app.delete('/api/auth/shipment/:trackingNumber', authenticate, async (req, res) => {
    try {
        const trackingNumber = req.params.trackingNumber.trim();

        // Only ever delete a shipment that belongs to the logged-in user —
        // this scoping is what stops anyone from deleting someone else's
        // shipment just by knowing its tracking number.
        const shipment = await StoredShipment.findOne({ trackingNumber, userId: req.userId });

        if (!shipment) {
            return res.status(404).json({
                error: 'Shipment not found or you do not have permission to delete it',
                success: false
            });
        }

        await StoredShipment.deleteOne({ _id: shipment._id });

        // Best-effort cleanup of the lightweight reference lists on the
        // user document — never blocks the delete if this part fails.
        try {
            await User.findByIdAndUpdate(req.userId, {
                $pull: {
                    shipments: shipment.trackingNumber,
                    customerCNumbers: shipment.customerCNumber
                }
            });
        } catch (cleanupErr) {
            console.log('⚠️ User reference cleanup after delete failed (shipment still deleted):', cleanupErr.message);
        }

        res.json({ success: true, message: 'Shipment deleted successfully' });
    } catch (error) {
        console.error('Delete shipment error:', error);
        res.status(500).json({ error: 'Server error', success: false });
    }
});

// ==================== GET SHIPMENT FOR PRINTING ====================
app.get('/api/print/:trackingNumber', authenticate, async (req, res) => {
    try {
        const { trackingNumber } = req.params;
        const shipment = await StoredShipment.findOne({ 
            $or: [
                { trackingNumber: trackingNumber },
                { customerCNumber: trackingNumber }
            ],
            userId: req.userId 
        });

        if (!shipment) {
            return res.status(404).json({
                success: false,
                error: 'Shipment not found'
            });
        }

        // Get user info
        const user = await User.findById(req.userId);

        res.json({
            success: true,
            shipment: {
                trackingNumber: shipment.trackingNumber,
                customerCNumber: shipment.customerCNumber,
                shipperName: shipment.shipperName,
                shipperAddress: shipment.shipperAddress,
                shipperPhone: shipment.shipperPhone,
                shipperCity: shipment.shipperCity,
                consigneeName: shipment.consigneeName,
                consigneeAddress: shipment.consigneeAddress,
                consigneePhone: shipment.consigneePhone,
                consigneeCity: shipment.consigneeCity,
                description: shipment.description,
                weight: shipment.weight,
                pieces: shipment.pieces,
                boxes: shipment.boxes || '1',
                service: shipment.service,
                length: shipment.length || null,
                width: shipment.width || null,
                height: shipment.height || null,
                volumetricWeight: shipment.volumetricWeight != null ? shipment.volumetricWeight : null,
                shippingAmount: shipment.shippingAmount != null ? shipment.shippingAmount : null,
                packagingCharges: shipment.packagingCharges || 0,
                insuranceRequired: !!shipment.insuranceRequired,
                declaredValue: shipment.declaredValue || 0,
                insuranceCharges: shipment.insuranceCharges || 0,
                totalAmount: shipment.totalAmount != null ? shipment.totalAmount : (shipment.shippingAmount || 0),
                paymentMode: shipment.paymentMode || 'Cash',
                specialInstructions: shipment.specialInstructions || '',
                origin: shipment.origin,
                destination: shipment.destination,
                status: shipment.status,
                lastUpdate: shipment.lastUpdate,
                createdAt: shipment.createdAt,
                createdBy: user?.email || 'N/A',
                apxSynced: shipment.apxSynced,
                apxSyncStatus: shipment.apxSyncStatus,
                apxTrackingNumber: shipment.apxTrackingNumber
            }
        });
    } catch (error) {
        console.error('Get print data error:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// ==================== UPDATE SHIPMENT STATUS ====================
app.put('/api/shipment/:trackingNumber/status', authenticate, [
    body('status').notEmpty().withMessage('Status is required')
], async (req, res) => {
    try {
        const { trackingNumber } = req.params;
        const { status } = req.body;

        const shipment = await StoredShipment.findOneAndUpdate(
            { 
                $or: [
                    { trackingNumber: trackingNumber },
                    { customerCNumber: trackingNumber }
                ],
                userId: req.userId 
            },
            { 
                status: status,
                lastUpdate: new Date().toISOString(),
                updatedAt: new Date()
            },
            { new: true }
        );

        if (!shipment) {
            return res.status(404).json({
                success: false,
                error: 'Shipment not found'
            });
        }

        res.json({
            success: true,
            shipment
        });
    } catch (error) {
        console.error('Update shipment status error:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

app.get('/api/auth/shipments', authenticate, async (req, res) => {
    try {
        res.json({ 
            success: true, 
            shipments: req.user.shipments || [] 
        });
    } catch (error) {
        console.error('Get shipments error:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

app.post('/api/auth/support-ticket', authenticate, [
    body('subject').notEmpty().withMessage('Subject is required'),
    body('message').notEmpty().withMessage('Message is required')
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ 
                error: errors.array()[0].msg,
                success: false 
            });
        }

        const ticketNumber = 'TKT' + Date.now().toString().slice(-6);
        res.json({ 
            success: true, 
            ticketNumber,
            message: 'Ticket created successfully! We will respond within 24 hours.'
        });
    } catch (error) {
        console.error('Support ticket error:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

app.get('/api/auth/transactions', authenticate, async (req, res) => {
    try {
        const transactions = await Transaction.find({ userId: req.userId })
            .sort({ createdAt: -1 })
            .limit(50);
        res.json({ success: true, transactions, count: transactions.length });
    } catch (error) {
        res.json({ success: true, transactions: [], count: 0 });
    }
});

app.get('/api/auth/all-shipments', authenticate, async (req, res) => {
    try {
        const userShipments = req.user.shipments || [];
        const shipmentDetails = [];
        
        // ONE query for all of this user's shipments (was one query per shipment)
        const storedList = userShipments.length
            ? await StoredShipment.find({
                userId: req.userId,
                $or: [
                    { trackingNumber: { $in: userShipments } },
                    { customerCNumber: { $in: userShipments } }
                ]
            }).lean()
            : [];
        const storedByNumber = new Map();
        for (const st of storedList) {
            storedByNumber.set(st.trackingNumber, st);
            storedByNumber.set(st.customerCNumber, st);
        }

        for (const trackingNo of userShipments) {
            const storedShipment = storedByNumber.get(trackingNo);
            
            if (storedShipment) {
                shipmentDetails.push({
                    trackingNumber: storedShipment.trackingNumber,
                    customerCNumber: storedShipment.customerCNumber,
                    latestStatus: storedShipment.status || 'In Transit',
                    latestLocation: storedShipment.destination || 'Processing',
                    lastUpdate: storedShipment.lastUpdate || new Date().toISOString(),
                    origin: storedShipment.origin || 'Pakistan',
                    destination: storedShipment.destination || 'Pakistan',
                    timeline: [
                        {
                            date: new Date(storedShipment.createdAt).toISOString().split('T')[0],
                            time: new Date(storedShipment.createdAt).toTimeString().slice(0, 8),
                            location: storedShipment.origin || 'Pakistan',
                            status: 'Shipment Created'
                        }
                    ]
                });
            } else {
                shipmentDetails.push({
                    trackingNumber: trackingNo,
                    customerCNumber: null,
                    latestStatus: 'In Transit',
                    latestLocation: 'Processing',
                    lastUpdate: new Date().toISOString(),
                    origin: 'Pakistan',
                    destination: 'Pakistan',
                    timeline: []
                });
            }
        }
        
        res.json({ 
            success: true, 
            shipments: shipmentDetails,
            count: shipmentDetails.length
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/auth/record-transaction', authenticate, [
    body('type').isIn(['deposit', 'payment', 'refund']),
    body('amount').isFloat({ min: 0.01 }),
    body('description').notEmpty()
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ error: errors.array()[0].msg });
        }
        
        const { type, amount, description, trackingNumber, customerCNumber } = req.body;
        
        const transaction = new Transaction({
            userId: req.userId,
            type,
            amount,
            description,
            trackingNumber: trackingNumber || null,
            customerCNumber: customerCNumber || null,
            reference: 'TXN' + Date.now().toString().slice(-8),
            status: 'completed'
        });
        
        await transaction.save();
        res.json({ 
            success: true, 
            transaction,
            message: 'Transaction recorded successfully'
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/admin/stats', authenticate, async (req, res) => {
    try {
        const isAdmin = req.user.email === 'admin@traxlogistics.com';
        
        if (isAdmin) {
            const userCount = await User.countDocuments();
            const transactionCount = await Transaction.countDocuments();
            const shipmentCount = await StoredShipment.countDocuments();
            
            res.json({
                success: true,
                isAdmin: true,
                stats: {
                    totalUsers: userCount,
                    totalTransactions: transactionCount,
                    totalShipments: shipmentCount,
                    lastUpdated: new Date().toISOString()
                }
            });
        } else {
            const userTransactions = await Transaction.countDocuments({ userId: req.userId });
            const userShipments = await StoredShipment.countDocuments({ userId: req.userId });
            
            res.json({
                success: true,
                isAdmin: false,
                stats: {
                    userName: req.user.name,
                    userEmail: req.user.email,
                    userTransactions: userTransactions,
                    userShipments: userShipments,
                    lastUpdated: new Date().toISOString()
                }
            });
        }
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ==================== SMART CARGO API FETCHER ====================
let cachedToken = null;
let cachedCookies = null;
let tokenExpiry = 0;

function getSmartCargoToken() {
    return new Promise((resolve, reject) => {
        if (cachedToken && cachedCookies && Date.now() < tokenExpiry) {
            return resolve({ token: cachedToken, cookies: cachedCookies });
        }

        const options = {
            hostname: 'smartcargo-apx.pk',
            port: 8080,
            path: '/',
            method: 'GET',
            rejectUnauthorized: false,
            timeout: 15000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'en-US,en;q=0.5',
                'Connection': 'keep-alive'
            }
        };

        const req = https.request(options, (res) => {
            const setCookieHeaders = res.headers['set-cookie'] || [];
            const cookieJar = setCookieHeaders.map(c => c.split(';')[0]).join('; ');

            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                const patterns = [
                    /name="_token"\s+value="([^"]+)"/i,
                    /_token\s*=\s*'([^']+)'/i,
                    /<input[^>]*name="_token"[^>]*value="([^"]+)"/i,
                    /value="([a-f0-9]{40,})"/i
                ];
                
                for (const pattern of patterns) {
                    const match = data.match(pattern);
                    if (match && match[1]) {
                        cachedToken = match[1];
                        cachedCookies = cookieJar;
                        tokenExpiry = Date.now() + 5 * 60 * 1000;
                        return resolve({ token: cachedToken, cookies: cachedCookies });
                    }
                }
                reject(new Error('Could not find CSRF token'));
            });
        });

        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
        req.end();
    });
}

// Every upstream carrier name that must never reach the user. Add more
// names here (e.g. |dhl|fedex) if any other carrier ever shows up.
// The lookahead keeps hostnames like "rapidexpress.pk" / "smartcargo-apx.pk"
// untouched so the scrapers keep working.
// If the brand is followed by "logistics" and/or "facility" (any case, any
// order), the whole phrase becomes just "ROUTE3 Logistics".
const BRAND_SCRUB_REGEX = /(?:apx|skynet|smart[\s-]?cargo|silk[\s-]?express(?:\s*(?:&amp;|&)\s*logistics(?:\s*\(pvt\)\s*ltd\.?)?)?|rapid[\s-]?ex(?:press)?|route[\s-]?3)(?![\w-]*\.[a-z])((?:\s+(?:logistics|facility)\b)+)?/gi;

function rebrandText(text) {
    if (!text) return text;
    return String(text)
        .replace(/\b(?:airline|air[\s-]?line|shipping[\s-]?line)\s+hub\b/gi, 'ROUTE3 Logistics')
        .replace(/\b([Pp])rocc+ess/g, '$1rocess')                       // source typo: "Proccessing" -> "Processing"
        .replace(BRAND_SCRUB_REGEX, (m, suffix) => suffix ? 'ROUTE3 Logistics' : 'ROUTE3')
        .replace(/\b(at|by) the (ROUTE3 Logistics)\b/gi, '$1 $2');      // "Processing at the ROUTE3 Logistics" -> "Processing at ROUTE3 Logistics"
}

// Short-lived cache for SmartCargo lookups. This is a real, external,
// third-party server — its response time is outside our control and
// can legitimately take a couple of seconds. Caching doesn't speed up
// the FIRST lookup of a number, but it makes every repeat lookup within
// this window instant instead of re-hitting their server.
const smartCargoResultCache = new Map();
const SMARTCARGO_CACHE_TTL_MS = 60 * 1000; // 60 seconds
// Sweep expired entries so this cache can't grow forever (memory leak on long-running servers)
setInterval(() => {
    const now = Date.now();
    for (const [key, val] of smartCargoResultCache) {
        if (now >= val.expiresAt) smartCargoResultCache.delete(key);
    }
}, 5 * 60 * 1000).unref();

// ==================== LIVE DATA FOR USER-CREATED (TRX) SHIPMENTS ====================
// A shipment created on ROUTE3 gets a TRX id. The same id can be looked up on
// the partner systems (APX / SmartCargo and RapidEx), where the real events
// live. When someone tracks the TRX id here we now ask those systems too and
// show their real events, instead of only our own "Shipment Created" row.

const LIVE_LOOKUP_TIMEOUT_MS = 12000;
const LIVE_LOOKUP_TTL_HIT_MS = 60 * 1000;
const LIVE_LOOKUP_TTL_MISS_MS = 30 * 1000;
const liveLookupCache = new Map();

function withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('lookup timeout')), ms); });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Sortable "YYYY-MM-DDTHH:MM:SS" key from the different date/time formats the
// partner systems return (2026-09-08, 08-09-2026, "1:30 PM" ...). The frontend
// sorts the timeline with it.
function toSortKey(date, time) {
    const d = String(date || '').trim();
    let y, m, day, mt;
    if ((mt = d.match(/^(\d{4})-(\d{2})-(\d{2})/))) { y = mt[1]; m = mt[2]; day = mt[3]; }
    else if ((mt = d.match(/^(\d{2})[-\/](\d{2})[-\/](\d{4})/))) { day = mt[1]; m = mt[2]; y = mt[3]; }
    if (!y) return '';
    let hh = '00', mm = '00', ss = '00';
    const t = String(time || '').trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
    if (t) {
        let h = parseInt(t[1], 10);
        const ap = t[4] ? t[4].toUpperCase() : '';
        if (ap === 'PM' && h < 12) h += 12;
        if (ap === 'AM' && h === 12) h = 0;
        hh = String(h).padStart(2, '0'); mm = t[2]; ss = t[3] || '00';
    }
    return `${y}-${m}-${day}T${hh}:${mm}:${ss}`;
}

// Domestic = Pakistan -> Pakistan (cities of Pakistan).
function isDomesticShipment(origin, destination) {
    const norm = v => String(v || '').trim().toLowerCase();
    return norm(origin) === 'pakistan' && norm(destination) === 'pakistan';
}

// "TRX1350120891" -> "1350120891": the partner systems know the shipment by its
// plain number, so the TRX prefix has to be dropped to find it there.
function plainNumberOf(trackingNumber) {
    const plain = String(trackingNumber || '').trim().replace(/^[A-Za-z]+/, '');
    return /^\d{6,}$/.test(plain) ? plain : '';
}

// Looks the shipment's TRX id (with and without the TRX prefix, plus its linked
// partner number if any) up on SmartCargo/APX and RapidEx at the same time. Never throws: returns
// { carrier, events:[{date,time,location,status}] (oldest -> newest), details } or null.
async function lookupLiveCarrierData(stored) {
    const cacheKey = stored.trackingNumber;
    const hit = liveLookupCache.get(cacheKey);
    if (hit && Date.now() < hit.expiresAt) return hit.data;

    const tasks = [];
    const plainNumber = plainNumberOf(stored.trackingNumber);
    const apxNumbers = [...new Set([stored.trackingNumber, plainNumber, stored.apxTrackingNumber, stored.apxCNumber].filter(Boolean))];
    apxNumbers.forEach(num => {
        tasks.push(
            withTimeout(fetchFromSmartCargo(num), LIVE_LOOKUP_TIMEOUT_MS).then(result => {
                const d = result && result.success && result.data;
                if (!d || !Array.isArray(d.trackingStatus) || d.trackingStatus.length === 0) return null;
                return {
                    carrier: 'APX',
                    events: d.trackingStatus.map(e => ({
                        date: e.statusDate || '',
                        time: e.statusTime || '',
                        location: rebrandText(e.location) || 'Processing',
                        status: rebrandText(e.status) || 'In Transit'
                    })),
                    details: d
                };
            }).catch(err => { console.log(`ℹ️ Live APX lookup for ${num}: ${err.message}`); return null; })
        );
    });
    [...new Set([stored.trackingNumber, plainNumber, stored.apxTrackingNumber].filter(Boolean))].forEach(num => tasks.push(
        withTimeout(fetchFromRapidEx(num), LIVE_LOOKUP_TIMEOUT_MS).then(r => {
            if (!r || !r.success || !Array.isArray(r.history) || r.history.length === 0) return null;
            return {
                carrier: 'RAPIDEX',
                // RapidEx lists newest-first; flip to chronological
                events: [...r.history].reverse().map(h => ({
                    date: h.date || '',
                    time: h.time || '',
                    location: rebrandText(h.location) || 'Processing',
                    status: rebrandText(h.status) || 'In Transit'
                })),
                details: { expectedDeliveryDate: r.milestones && r.milestones.handed_over, weight: r.weight, pieces: r.quantity }
            };
        }).catch(err => { console.log(`ℹ️ Live RapidEx lookup for ${num}: ${err.message}`); return null; })
    ));

    // UPS (real 1Z numbers only; does nothing until UPS_CLIENT_ID / UPS_CLIENT_SECRET are set)
    [...new Set([stored.upsTrackingNumber, stored.apxTrackingNumber, stored.trackingNumber, plainNumber].filter(n => ups.isUpsNumber(n)))].forEach(num => tasks.push(
        withTimeout(ups.trackUPS(num), LIVE_LOOKUP_TIMEOUT_MS).then(r => {
            if (!r || !r.events || r.events.length === 0) return null;
            return { carrier: 'UPS', events: r.events, details: { weight: r.details.weight, deliveryDate: r.details.deliveryDate } };
        }).catch(err => { console.log(`ℹ️ Live UPS lookup for ${num}: ${err.message}`); return null; })
    ));

    const found = (await Promise.all(tasks)).filter(Boolean);
    found.sort((a, b) => b.events.length - a.events.length);   // most events wins (APX first on a tie)
    let best = found[0] || null;

    // Last resort: numbers that are pre-loaded in our own database of real shipments.
    if (!best && plainNumber && typeof REAL_DATA_DATABASE !== 'undefined' && REAL_DATA_DATABASE[plainNumber]
        && Array.isArray(REAL_DATA_DATABASE[plainNumber].timeline) && REAL_DATA_DATABASE[plainNumber].timeline.length) {
        const pre = REAL_DATA_DATABASE[plainNumber];
        best = {
            carrier: 'PRELOADED',
            events: pre.timeline.map(e => ({ date: e.date || '', time: e.time || '', location: e.location || 'Processing', status: e.status || 'In Transit' })),
            details: { expectedDeliveryDate: pre.deliveryDate, weight: pre.shipmentDetails && pre.shipmentDetails.weight, pieces: pre.shipmentDetails && pre.shipmentDetails.pieces }
        };
    }
    liveLookupCache.set(cacheKey, {
        data: best,
        expiresAt: Date.now() + (best ? LIVE_LOOKUP_TTL_HIT_MS : LIVE_LOOKUP_TTL_MISS_MS)
    });
    return best;
}

// Our own events (created / manual status) + the real partner events, with
// duplicates removed and a reliable sort key, oldest -> newest.
// When real partner events exist they are the authority: our own "Shipment
// Created" row is only kept if it really happened BEFORE the first real event
// (otherwise it would wrongly appear after them), and a manual status row only
// if it is newer than the last real event.
function buildStoredTimeline(stored, liveEvents) {
    const created = new Date(stored.createdAt);
    const createdDate = created.toISOString().split('T')[0];
    const createdTime = created.toTimeString().slice(0, 8);
    const createdKey = toSortKey(createdDate, createdTime);

    const cityOk = c => c && c !== 'N/A';
    const domestic = isDomesticShipment(stored.origin, stored.destination);
    const originPlace = domestic && cityOk(stored.shipperCity) ? stored.shipperCity : (stored.origin || 'Pakistan');
    const destPlace = domestic && cityOk(stored.consigneeCity) ? stored.consigneeCity : (stored.destination || 'Processing');

    const live = (liveEvents || []).map(e => ({ ...e, rawTimeForSort: toSortKey(e.date, e.time) }));
    const liveKeys = live.map(e => e.rawTimeForSort).filter(Boolean).sort();
    const firstLive = liveKeys[0] || '';
    const lastLive = liveKeys[liveKeys.length - 1] || '';

    const local = [];
    if (!live.length || !firstLive || createdKey <= firstLive) {
        local.push({ date: createdDate, time: createdTime, location: originPlace, status: 'Shipment Created', rawTimeForSort: createdKey });
    }
    if (stored.status && stored.status !== 'Created') {
        const upd = new Date(stored.updatedAt);
        const updDate = upd.toISOString().split('T')[0];
        const updTime = upd.toTimeString().slice(0, 8);
        const updKey = toSortKey(updDate, updTime);
        if (!live.length || !lastLive || updKey > lastLive) {
            local.push({ date: updDate, time: updTime, location: destPlace, status: stored.status, rawTimeForSort: updKey });
        }
    }

    const seen = new Set();
    const merged = [];
    [...local, ...live].forEach(e => {
        const key = `${e.date}|${e.time}|${e.status}`;
        if (seen.has(key)) return;
        seen.add(key);
        merged.push({ ...e, rawTimeForSort: e.rawTimeForSort || createdKey });
    });
    merged.sort((a, b) => (a.rawTimeForSort < b.rawTimeForSort ? -1 : a.rawTimeForSort > b.rawTimeForSort ? 1 : 0));
    return merged;
}

async function fetchFromSmartCargo(trackingNumber) {
    const cached = smartCargoResultCache.get(trackingNumber);
    if (cached && Date.now() < cached.expiresAt) {
        return cached.data;
    }

    try {
        const { token, cookies } = await getSmartCargoToken();
        const postData = querystring.stringify({ '_token': token, 'refno': trackingNumber });

        return new Promise((resolve, reject) => {
            const options = {
                hostname: 'smartcargo-apx.pk',
                port: 8080,
                path: '/gettracking',
                method: 'POST',
                rejectUnauthorized: false,
                timeout: 20000,
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                    'X-Requested-With': 'XMLHttpRequest',
                    'Referer': 'https://smartcargo-apx.pk:8080/',
                    'Accept': '*/*',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                    'Content-Length': Buffer.byteLength(postData),
                    'Connection': 'keep-alive',
                    'Cookie': cookies || ''
                }
            };

            const req = https.request(options, (res) => {
                let responseData = '';
                res.on('data', chunk => responseData += chunk);
                res.on('end', () => {
                    try {
                        if (responseData.includes('<!DOCTYPE') || responseData.includes('<html')) {
                            cachedToken = null;
                            cachedCookies = null;
                            tokenExpiry = 0;
                            reject(new Error('HTML response received (token/session rejected)'));
                            return;
                        }
                        const jsonData = JSON.parse(responseData);
                        smartCargoResultCache.set(trackingNumber, {
                            data: jsonData,
                            expiresAt: Date.now() + SMARTCARGO_CACHE_TTL_MS
                        });
                        resolve(jsonData);
                    } catch (e) {
                        reject(new Error('Failed to parse response'));
                    }
                });
            });

            req.on('error', reject);
            req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
            req.write(postData);
            req.end();
        });
    } catch (error) {
        throw error;
    }
}

// ==================== CUSTSERVICES PORTALS (Silk Express etc.) ====================
// Courier companies whose public tracking page runs on custservices.com. The page posts the
// C/N number to /<COMPANY_CODE>/cntracking_client and gets JSON back - we do the same here.
// To add another company that uses the same portal, add one line to this list.
const CUSTSERVICES_HOST = 'custservices.com';
const CUSTSERVICES_COMPANIES = [
    { code: 'SILKEXPKHI', name: 'Silk Express', country: 'Pakistan' }
];
const CUSTSERVICES_TIMEOUT_MS = 12000;
const CUSTSERVICES_HIT_TTL_MS = 2 * 60 * 1000;   // repeat lookups within 2 minutes are instant
const CUSTSERVICES_MISS_TTL_MS = 30 * 1000;      // "not found" is remembered for 30 seconds
const custServicesCache = new Map();
setInterval(() => {
    const now = Date.now();
    for (const [key, val] of custServicesCache) if (now >= val.expiresAt) custServicesCache.delete(key);
}, 10 * 60 * 1000).unref();

function fetchFromCustServices(company, number) {
    return new Promise((resolve, reject) => {
        const postData = querystring.stringify({ CnNo: number });
        const req = https.request({
            hostname: CUSTSERVICES_HOST,
            path: `/${company.code}/cntracking_client`,
            method: 'POST',
            timeout: CUSTSERVICES_TIMEOUT_MS,
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                'X-Requested-With': 'XMLHttpRequest',
                'Referer': `https://${CUSTSERVICES_HOST}/${company.code}/cntracking_client?trackingNo=${encodeURIComponent(number)}`,
                'Accept': '*/*',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                'Content-Length': Buffer.byteLength(postData)
            }
        }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
                body += chunk;
                if (body.length > 1000000) req.destroy(new Error('Response too large'));
            });
            res.on('end', () => {
                if (res.statusCode >= 300) return reject(new Error(`HTTP ${res.statusCode}`));
                try {
                    let json = JSON.parse(body.replace(/^\uFEFF/, ''));
                    if (typeof json === 'string') json = JSON.parse(json);   // some portals double-encode
                    resolve(json);
                } catch (e) {
                    reject(new Error('Failed to parse custservices response'));
                }
            });
        });
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('Timeout')));
        req.write(postData);
        req.end();
    });
}

// "2026-12-26", "2026-12-26T10:30:00" or "26-12-2026" -> "2026-12-26"
function custServicesDate(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/);
    if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    return s;
}

// Turns the portal's answer into the same response shape the APX / RapidEx branches return.
// Returns null when there is nothing to show.
function buildCustServicesResponse(company, searched, result) {
    if (!result || !result.success || !result.data || typeof result.data !== 'object') return null;
    const d = result.data;
    const clean = (v) => String(v === null || v === undefined ? '' : v).trim();

    const originCity = clean(d.origin);
    const origin = originCity ? (originCity.includes(',') ? originCity : `${originCity}, ${company.country}`) : company.country;
    const originShort = originCity || company.country;
    const destCountry = clean(d.consgineeCountry);
    const destCity = clean(d.consgineeCity);
    const destination = destCity && destCountry ? `${destCity}, ${destCountry}` : (destCountry || destCity || 'International');
    const ct = clean(d.ct);

    const events = [];
    const add = (status, rawDate, rawTime, location) => {
        const date = custServicesDate(rawDate);
        if (!date) return;
        let time = clean(rawTime);
        if (!time) {
            const t = clean(rawDate).match(/[T\s](\d{1,2}:\d{2}(?::\d{2})?)/);
            time = t ? t[1] : '';
        }
        events.push({
            date,
            time,                                   // '' when the portal gives no clock time (then none is shown)
            location: rebrandText(clean(location)) || 'Processing',
            status: rebrandText(status)
        });
    };

    // Same milestones the portal's own page shows, worded so they read well on our site.
    add('Shipment booked', d.cnDate, '', originShort);
    add('Shipment collected by ROUTE3 Logistics', d.goodsRcvdDate, d.goodsRcvdTime, originShort);
    add('Shipment processing completed', d.ccClearedDt, d.ccClearedTime, clean(d.cCatLocalHub) || originShort);
    add('Shipment dispatched', d.departureDate, d.departureTime, originShort);
    add('Arrived at ROUTE3 Logistics', d.arrivedAtAirLineHubDt, d.arrivedAtAirLineHubTime, 'ROUTE3 Logistics');
    add('Departed from ROUTE3 Logistics', d.departedFromAirLineHubDt, d.departedFromAirLineHubTime, 'ROUTE3 Logistics');
    add('Arrived at destination warehouse', d.arrivalAtDestDt, d.arrivalAtDestTime, clean(d.arrivalAtForeignHub) || destCountry);
    add('Handed over to courier partner', d.handOverDate, '', destCountry);
    add('Delivered', d.deliveredDate, '', destCountry);
    if (Array.isArray(d.trackingStatus)) {
        d.trackingStatus.forEach((e) => add(clean(e.status) || 'In Transit', e.statusDate, e.statusTime, e.location));
    }
    // Portal says "delivered" but gave no delivery date: show it with the date of the last update.
    if (clean(d.delivered).toUpperCase() === 'Y' && !events.some((e) => /^delivered$/i.test(e.status)) && events.length) {
        const last = events[events.length - 1];
        events.push({ date: last.date, time: last.time, location: destCountry || last.location, status: 'Delivered' });
    }
    if (events.length === 0) return null;

    const seen = new Set();
    const timeline = events
        .filter((e) => { const k = `${e.date}|${e.time}|${e.status}`; if (seen.has(k)) return false; seen.add(k); return true; })
        .map((e) => {
            // Events without a clock time sort sensibly inside their day: booked first, delivered last.
            const fallback = /^delivered$/i.test(e.status) ? '23:59:59' : (/^handed over/i.test(e.status) ? '23:00:00' : '00:00:00');
            let t = /^\d{1,2}:\d{2}(:\d{2})?$/.test(e.time) ? e.time : fallback;
            if (t.length <= 5) t += ':00';
            if (t.indexOf(':') === 1) t = '0' + t;
            return { ...e, rawTimeForSort: `${e.date}T${t}` };
        })
        .sort((a, b) => (a.rawTimeForSort < b.rawTimeForSort ? -1 : a.rawTimeForSort > b.rawTimeForSort ? 1 : 0));
    const latest = timeline[timeline.length - 1];
    const cnNo = clean(d.cnNo) || searched;
    const partnerNo = clean(d.trackingNo);

    return {
        trackingNumber: cnNo,                       // what "Refresh" searches with
        customerCNumber: clean(d.customerCnNo) || null,
        displayNumber: partnerNo || cnNo,           // same idea as APX: show the carrier's own number when there is one
        searchedWith: 'ROUTE3 Tracking',
        latestStatus: latest.status,
        latestLocation: latest.location,
        lastUpdate: `${latest.date} ${latest.time}`,
        origin,
        destination,
        originCode: originShort,
        destinationCode: destCity || destCountry || 'N/A',
        timeline,
        shipmentDetails: {
            service: 'Standard',
            weight: clean(d.weight) || 'N/A',
            weightUnit: 'kg',
            pieces: clean(d.pkgs) || '1',
            date: custServicesDate(d.cnDate),
            mode: ct === 'CNS' ? 'Sea' : 'Air',
            product: 'N/A',
            referenceNo: clean(d.customerCnNo) || 'N/A'
        },
        shipper: { name: 'N/A', city: originCity || 'N/A', country: company.country, address: 'N/A', phone: 'N/A' },
        consignee: { name: clean(d.consgineeName) || 'N/A', city: destCity || 'N/A', country: destCountry || 'N/A', zip: 'N/A', address: 'N/A', phone: 'N/A' },
        bookingDate: custServicesDate(d.cnDate),
        deliveryDate: 'N/A',
        pieces: clean(d.pkgs) || '1',
        totalWeight: clean(d.weight) || 'N/A',
        source: 'ROUTE3 - Live Data',
        isVerified: true,
        isRealData: true,
        isGlobal: true,
        isUserCreated: false
    };
}

// Asks every listed company at the same time; the first one that knows the number wins.
async function lookupCustServices(cleanNumber) {
    const numbers = [...new Set([cleanNumber, plainNumberOf(cleanNumber)].filter((n) => n && /^[A-Za-z0-9-]{6,25}$/.test(n)))];
    for (const number of numbers) {
        const cacheKey = number.toUpperCase();
        const hit = custServicesCache.get(cacheKey);
        if (hit && Date.now() < hit.expiresAt) {
            if (hit.data) return hit.data;
            continue;
        }
        const answers = await Promise.all(CUSTSERVICES_COMPANIES.map((company) =>
            fetchFromCustServices(company, number)
                .then((json) => buildCustServicesResponse(company, number, json))
                .catch((err) => { console.log(`ℹ️ ${company.name} (custservices) lookup for ${number}: ${err.message}`); return null; })
        ));
        const found = answers.find(Boolean) || null;
        custServicesCache.set(cacheKey, { data: found, expiresAt: Date.now() + (found ? CUSTSERVICES_HIT_TTL_MS : CUSTSERVICES_MISS_TTL_MS) });
        if (found) return found;
    }
    return null;
}

// ==================== RAPIDEX TRACKER ====================
// Node port of the uploaded rapidex_tracker_5.py — reads
// https://www.rapidexpress.pk/tracking?trackingId=<id>
// Runs in Node (no Python/pip needed on the server).
//
// Why this was rewritten: the old parser only understood "YYYY-MM-DD" / "DD-MM-YYYY"
// dates, gave up when the time sat on its own line, never followed redirects, had no
// retry, and used a very short timeout for TRX lookups. Any one of those made the
// page "parse" as 0-1 events, so only "Shipment Created" / a single status showed.
const zlib = require('zlib');

const RAPIDEX_TIMEOUT_MS = 10000;
const RAPIDEX_MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const RX_TIME = '\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\s*[AaPp][Mm])?';
const RX_MON = '(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\.?';
// Every date layout we accept at the START of a line -> [year, month, day]
const RX_DATE_FORMS = [
    { re: /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/, pick: m => [m[1], m[2], m[3]] },                 // 2026-09-08
    { re: /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/, pick: m => [m[3], m[2], m[1]] },                 // 08-09-2026 (day first)
    { re: new RegExp(`^(\\d{1,2})(?:st|nd|rd|th)?[\\s-]+${RX_MON}[\\s,-]+(\\d{4})`, 'i'), pick: m => [m[3], RAPIDEX_MONTHS[m[2].toLowerCase()], m[1]] }, // 8 Sep 2026
    { re: new RegExp(`^${RX_MON}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})`, 'i'), pick: m => [m[3], RAPIDEX_MONTHS[m[1].toLowerCase()], m[2]] }          // Sep 8, 2026
];
const RX_TIME_ONLY = new RegExp(`^${RX_TIME}$`, 'i');

// "2026-09-08 01:30 PM Delivered" -> { date:'2026-09-08', time:'01:30 PM', rest:'Delivered' } (or null)
function parseRapidExLeadingDate(line) {
    const s = String(line || '').trim().replace(/^(?:date(?:\s*(?:&|and)?\s*time)?|time)\s*[:\-]\s*/i, '');
    for (const f of RX_DATE_FORMS) {
        const m = s.match(f.re);
        if (!m) continue;
        const [y, mo, d] = f.pick(m);
        const mm = Number(mo), dd = Number(d);
        if (!(mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31)) continue;
        let rest = s.slice(m[0].length);
        let time = '';
        const t = rest.match(new RegExp(`^[\\s,T·•|\\-–]+(${RX_TIME})`, 'i'));
        if (t) { time = t[1].trim(); rest = rest.slice(t[0].length).replace(/^(?:\.\d+)?Z?/, ''); }
        rest = rest.replace(/^[\s,|\-–:·•]+/, '').trim();
        return { date: `${y}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`, time, rest };
    }
    return null;
}

function htmlToLines(html) {
    const text = html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<[^>]+>/g, '\n')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&#0*39;|&apos;/gi, "'")
        .replace(/&quot;/gi, '"')
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
    return text.split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

// "Carrier\nDHL" or "Carrier: DHL" -> "DHL"
function extractRapidExLabel(lines, label) {
    const re = new RegExp(`^${label}\\b\\s*[:\\-]?\\s*(.*)$`, 'i');
    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(re);
        if (m) return (m[1] || lines[i + 1] || '').trim();
    }
    return '';
}

// ---- NEW RapidEx page layout (2026 redesign) ----
// "Latest Update · 2 Dec 2026 · 3:53 PM · Pakistan" + headline status, and a
// route with Accepted / Departed / Arrived / Handed Over ("Not yet reported" or a date).
// Returns { history (unsorted), origin, destination } or null if the page is not this layout.
function rxSplitDots(line) {
    return String(line || '').split(/\s*[·•]\s*/).map(x => x.trim()).filter(Boolean);
}
function rxDateTimeFrom(lines, i) {
    // date (+ optional time) starting at lines[i]; the time may be in the same line or in the next lines
    const toks = rxSplitDots(lines[i]);
    const d = parseRapidExLeadingDate(toks[0] || '');
    if (!d || d.rest) return null;
    let time = d.time;
    if (!time && toks[1] && RX_TIME_ONLY.test(toks[1])) time = toks[1];
    for (let k = i + 1; !time && k <= i + 2 && k < lines.length; k++) {
        const t = rxSplitDots(lines[k]);
        if (!t.length) continue;
        if (RX_TIME_ONLY.test(t[0])) { time = t[0]; break; }
        break;
    }
    return { date: d.date, time: time || '' };
}
function parseRapidExNewLayout(lines) {
    const iLatest = lines.findIndex(l => /^latest update\b/i.test(l));
    if (iLatest < 0) return null;
    let iNo = lines.findIndex((l, i) => i > iLatest && /^tracking number\b/i.test(l));
    if (iNo < 0) iNo = Math.min(lines.length, iLatest + 12);

    // header: date, time, country and the headline status
    const seg = lines.slice(iLatest, iNo).map((l, i) => i === 0 ? l.replace(/^latest update\s*[·•:\-]?\s*/i, '') : l);
    const tokens = seg.flatMap(rxSplitDots);
    let latestDate = '', latestTime = '';
    const text = [];
    tokens.forEach(t => {
        const d = parseRapidExLeadingDate(t);
        if (d && !d.rest && !latestDate) { latestDate = d.date; latestTime = d.time || latestTime; return; }
        if (RX_TIME_ONLY.test(t)) { if (!latestTime) latestTime = t; return; }
        text.push(t);
    });
    if (!latestDate) return null;
    const headline = text.length ? text[text.length - 1] : '';
    const country = text.length > 1 ? text[0] : '';

    const region = lines.slice(iNo);
    const after = (re) => { const i = region.findIndex(l => re.test(l)); return i >= 0 ? (region[i + 1] || '') : ''; };
    const origin = after(/^from$/i) || country;
    const destination = after(/^to$/i);

    const history = [];
    [['Accepted', origin], ['Departed', origin], ['Arrived', destination], ['Handed Over', destination]].forEach(([label, place]) => {
        const i = region.findIndex(l => l.toLowerCase() === label.toLowerCase());
        if (i < 0) return;
        for (let k = i + 1; k <= i + 3 && k < region.length; k++) {
            if (/^not yet reported$/i.test(region[k])) return;
            const dt = rxDateTimeFrom(region, k);
            if (dt) { history.push({ date: dt.date, time: dt.time, status: label, location: place || '' }); return; }
        }
    });
    if (headline) history.push({ date: latestDate, time: latestTime, status: headline, location: country || origin || '' });
    return { history, origin, destination };
}

// Pure parser (no network) so it can be tested on its own.
// Returns the history NEWEST-FIRST (callers reverse it to chronological).
function parseRapidExHtml(html) {
    const fwdMatch = html.match(/<a[^>]*href="([^"]*track[^"]*)"[^>]*>([\s\S]*?)<\/a>/i);
    const forwardingUrl = fwdMatch ? fwdMatch[1] : '';
    const forwardingNo = fwdMatch ? fwdMatch[2].replace(/<[^>]+>/g, '').trim() : '';

    const lines = htmlToLines(html).split('\n');

    // ---- Shipping Info block ----
    const iStart = lines.findIndex(l => /^shipping info/i.test(l));
    let infoLines = lines;
    if (iStart >= 0) {
        let iEnd = lines.findIndex((l, i) => i > iStart && /delivery status/i.test(l));
        if (iEnd < 0) iEnd = iStart + 40;
        infoLines = lines.slice(iStart, iEnd);
    }
    const info = {
        carrier: extractRapidExLabel(infoLines, 'Carrier'),
        destination: extractRapidExLabel(infoLines, 'Destination'),
        quantity: extractRapidExLabel(infoLines, 'Quantity'),
        weight: extractRapidExLabel(infoLines, 'Weight')
    };

    // ---- NEW page layout (Latest Update + Accepted/Departed/Arrived/Handed Over) ----
    const nl = parseRapidExNewLayout(lines);
    if (nl && nl.history.length) {
        const seenN = new Set();
        const hist = [];
        nl.history.forEach(e => {
            const key = `${e.date}|${e.time}|${e.status}|${e.location}`;
            if (seenN.has(key)) return;
            seenN.add(key);
            hist.push({ date: e.date, time: e.time, status: e.status, location: e.location, rawTimeForSort: toSortKey(e.date, e.time) });
        });
        hist.sort((a, b) => (a.rawTimeForSort < b.rawTimeForSort ? 1 : a.rawTimeForSort > b.rawTimeForSort ? -1 : 0));
        const ms = {};
        hist.forEach(e => {
            const k = { 'Accepted': 'accepted', 'Departed': 'departed', 'Arrived': 'arrived', 'Handed Over': 'handed_over' }[e.status];
            if (k) ms[k] = e.date;
        });
        if (!info.destination && nl.destination) info.destination = nl.destination;
        return { info, forwardingNo, forwardingUrl, history: hist, milestones: ms, origin: nl.origin, debugLines: lines.slice(0, 60) };
    }

    // ---- Delivery Status history ----
    // Start after the first "Delivery Status"-style heading that is followed by a date;
    // if there is none, scan the whole page.
    let start = 0;
    for (let i = 0; i < lines.length; i++) {
        if (/delivery status|tracking (history|details)|shipment (history|status)/i.test(lines[i])
            && lines.slice(i + 1, i + 13).some(l => parseRapidExLeadingDate(l))) {
            start = i + 1;
            break;
        }
    }

    const events = [];
    let cur = null;
    for (let i = start; i < lines.length; i++) {
        const line = lines[i];
        if (/^(©|copyright|all rights reserved|privacy policy|terms (and|&) conditions|follow us)/i.test(line)) break;
        const d = parseRapidExLeadingDate(line);
        if (d) {
            if (cur) events.push(cur);
            cur = { date: d.date, time: d.time, body: d.rest ? [d.rest] : [] };
            continue;
        }
        if (!cur) continue;
        if (!cur.time && !cur.body.length && RX_TIME_ONLY.test(line)) { cur.time = line; continue; }   // time on its own line
        if (cur.body.length < 2) cur.body.push(line);
    }
    if (cur) events.push(cur);

    const seen = new Set();
    const history = [];
    events.forEach(e => {
        const status = e.body[0] || '';
        const location = e.body[1] || '';
        if (!status || RX_TIME_ONLY.test(status)) return;
        const key = `${e.date}|${e.time}|${status}|${location}`;
        if (seen.has(key)) return;
        seen.add(key);
        history.push({ date: e.date, time: e.time, status, location, rawTimeForSort: toSortKey(e.date, e.time) });
    });
    // Always newest-first, whatever order the page used (stable: same-time rows keep page order)
    history.sort((a, b) => (a.rawTimeForSort < b.rawTimeForSort ? 1 : a.rawTimeForSort > b.rawTimeForSort ? -1 : 0));

    // ---- Milestones ----
    const pageText = lines.join('\n');
    const milestones = {};
    ['Accepted', 'Departed', 'Arrived', 'Handed Over'].forEach(label => {
        const idx = pageText.search(new RegExp(`\\b${label}\\b`, 'i'));
        if (idx >= 0) {
            const nearby = pageText.slice(idx, idx + 200).split('\n').map(parseRapidExLeadingDate).find(Boolean);
            milestones[label.toLowerCase().replace(' ', '_')] = nearby ? nearby.date : '✓';
        }
    });

    return { info, forwardingNo, forwardingUrl, history, milestones, debugLines: lines.slice(Math.max(0, start - 1), start + 40) };
}

// One HTTPS GET with gzip support, redirect following (same site only) and a hard timeout.
function rapidExGet(urlStr, redirectsLeft) {
    return new Promise((resolve, reject) => {
        const u = new URL(urlStr);
        let timer;
        const req = https.request({
            hostname: u.hostname,
            path: u.pathname + u.search,
            method: 'GET',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml',
                'Accept-Language': 'en-US,en;q=0.9',
                'Accept-Encoding': 'gzip, deflate'
            }
        }, (res) => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
                clearTimeout(timer);
                res.resume();
                if (redirectsLeft <= 0) return reject(new Error('RapidEx redirected too many times'));
                let next;
                try { next = new URL(res.headers.location, urlStr); } catch (e) { return reject(new Error('RapidEx sent a bad redirect')); }
                if (next.protocol !== 'https:' || !/(^|\.)rapidexpress\.pk$/i.test(next.hostname)) {
                    return reject(new Error('RapidEx redirected to an unexpected host'));
                }
                return resolve(rapidExGet(next.toString(), redirectsLeft - 1));
            }
            if (res.statusCode < 200 || res.statusCode >= 300) {
                clearTimeout(timer);
                res.resume();
                return reject(new Error(`RapidEx responded with status ${res.statusCode}`));
            }
            let stream = res;
            const enc = String(res.headers['content-encoding'] || '').toLowerCase();
            if (enc === 'gzip') stream = res.pipe(zlib.createGunzip());
            else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
            const chunks = [];
            let size = 0;
            stream.on('data', c => {
                size += c.length;
                if (size > 3 * 1024 * 1024) { req.destroy(new Error('RapidEx response too large')); return; }
                chunks.push(c);
            });
            stream.on('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('utf8')); });
            stream.on('error', e => { clearTimeout(timer); reject(e); });
        });
        timer = setTimeout(() => req.destroy(new Error('RapidEx request timeout')), RAPIDEX_TIMEOUT_MS);
        req.on('error', e => { clearTimeout(timer); reject(e); });
        req.end();
    });
}

async function fetchFromRapidEx(trackingNumber) {
    const url = `https://www.rapidexpress.pk/tracking?trackingId=${encodeURIComponent(trackingNumber)}`;
    let html, lastErr;
    for (let attempt = 1; attempt <= 2; attempt++) {
        try { html = await rapidExGet(url, 3); break; }
        catch (e) {
            lastErr = e;
            if (/status 4\d\d/.test(e.message)) break;                 // 403/404 etc: retrying won't help
            if (attempt < 2) await new Promise(r => setTimeout(r, 500));
        }
    }
    if (html === undefined) throw lastErr;

    let p;
    try { p = parseRapidExHtml(html); }
    catch (e) { throw new Error('Failed to parse RapidEx response: ' + e.message); }

    console.log(`📡 RapidEx ${trackingNumber}: ${html.length} chars, ${p.history.length} events parsed`);
    if (p.history.length <= 1 || process.env.RAPIDEX_DEBUG === '1') {
        console.log(`🔎 RapidEx page text around the history (for debugging):\n${p.debugLines.join('\n')}`);
    }

    return {
        trackingNumber,
        success: true,
        carrier: p.info.carrier,
        destination: p.info.destination,
        origin: p.origin || '',
        quantity: ((p.info.quantity || '').match(/\d+/) || [p.info.quantity || ''])[0],
        weight: ((p.info.weight || '').match(/[\d.]+/) || [p.info.weight || ''])[0],
        forwardingNo: p.forwardingNo,
        forwardingUrl: p.forwardingUrl,
        milestones: p.milestones,
        history: p.history
    };
}

// ==================== REAL DATA DATABASE ====================
const REAL_DATA_DATABASE = {
    '1350223245': {
        trackingNumber: '1350223245',
        customerCNumber: null,
        displayNumber: '1350223245',
        searchedWith: 'Pre-loaded Database',
        latestStatus: 'SHIPMENT CLEARED FROM CUSTOM',
        latestLocation: 'LONDON-UK',
        lastUpdate: '2026-06-26 15:25:00',
        origin: 'ISLAMABAD, Pakistan',
        destination: 'LONDON, UK',
        timeline: [
            { date: '2026-06-20', time: '19:25:00', location: 'ISLAMABAD - PAKISTAN', status: 'Shipment booked' },
            { date: '2026-06-21', time: '08:00:00', location: 'ISLAMABAD', status: 'Shipment Picked Up By ROUTE3 Logistics' },
            { date: '2026-06-21', time: '20:13:00', location: 'ISLAMABAD', status: 'Processed at ROUTE3 Logistics' },
            { date: '2026-06-23', time: '15:00:00', location: 'ISLAMABAD', status: 'SHIPMENT MANIFESTED' },
            { date: '2026-06-24', time: '11:15:00', location: 'ISLAMABAD-PAK', status: 'SHIPMENT DEPARTED FROM ISLAMABAD' },
            { date: '2026-06-25', time: '05:00:00', location: 'LONDON-UK', status: 'SHIPMENT ARRIVED' },
            { date: '2026-06-25', time: '10:25:00', location: 'LONDON-UK', status: 'SHIPMENT IN CUSTOM FOR CLEARANCE' },
            { date: '2026-06-26', time: '15:25:00', location: 'LONDON-UK', status: 'SHIPMENT CLEARED FROM CUSTOM' }
        ],
        shipmentDetails: { service: 'International Express', weight: '3.5', pieces: '1', date: '2026-06-20' },
        source: 'ROUTE3 - Real Data',
        isVerified: true,
        isRealData: true,
        isUserCreated: false
    },
    '1350215374': {
        trackingNumber: '1350215374',
        customerCNumber: null,
        displayNumber: '1350215374',
        searchedWith: 'Pre-loaded Database',
        latestStatus: 'In Transit',
        latestLocation: 'DUBAI, United Arab Emirates',
        lastUpdate: '2026-06-28 14:30:00',
        origin: 'KARACHI, Pakistan',
        destination: 'DUBAI, UAE',
        timeline: [
            { date: '2026-06-20', time: '09:15:00', location: 'KARACHI, Pakistan', status: 'Shipment Booked' },
            { date: '2026-06-20', time: '15:30:00', location: 'KARACHI, Pakistan', status: 'Picked Up' },
            { date: '2026-06-21', time: '10:00:00', location: 'KARACHI, Pakistan', status: 'Arrived at Facility' },
            { date: '2026-06-22', time: '08:30:00', location: 'KARACHI, Pakistan', status: 'Custom Clearance' },
            { date: '2026-06-23', time: '06:45:00', location: 'DUBAI, UAE', status: 'Arrived at Destination' },
            { date: '2026-06-28', time: '14:30:00', location: 'DUBAI, UAE', status: 'In Transit' }
        ],
        shipmentDetails: { service: 'Express', weight: '3.2', pieces: '1', date: '2026-06-20' },
        source: 'ROUTE3 - Real Data',
        isVerified: true,
        isRealData: true,
        isUserCreated: false
    },
    '1350120891': {
        trackingNumber: '1350120891',
        customerCNumber: null,
        displayNumber: '1350120891',
        searchedWith: 'Pre-loaded Database',
        latestStatus: 'Delivered Successfully',
        latestLocation: 'ISLAMABAD, Pakistan',
        lastUpdate: '2026-01-21 16:19:00',
        origin: 'KARACHI, Pakistan',
        destination: 'ISLAMABAD, Pakistan',
        timeline: [
            { date: '2026-01-12', time: '20:32:00', location: 'KARACHI, Pakistan', status: 'Shipment Booked' },
            { date: '2026-01-13', time: '09:15:00', location: 'KARACHI, Pakistan', status: 'Picked Up by Courier' },
            { date: '2026-01-14', time: '14:30:00', location: 'KARACHI, Pakistan', status: 'Arrived at Origin Facility' },
            { date: '2026-01-15', time: '08:00:00', location: 'KARACHI, Pakistan', status: 'Custom Clearance Initiated' },
            { date: '2026-01-16', time: '16:45:00', location: 'KARACHI, Pakistan', status: 'Custom Clearance Completed' },
            { date: '2026-01-17', time: '03:20:00', location: 'In-Transit', status: 'Departed from Origin' },
            { date: '2026-01-18', time: '15:40:00', location: 'LAHORE, Pakistan', status: 'Arrived at Destination Hub' },
            { date: '2026-01-19', time: '09:30:00', location: 'LAHORE, Pakistan', status: 'Custom Clearance' },
            { date: '2026-01-20', time: '14:20:00', location: 'ISLAMABAD, Pakistan', status: 'Out for Delivery' },
            { date: '2026-01-21', time: '16:19:00', location: 'ISLAMABAD, Pakistan', status: 'Delivered Successfully' }
        ],
        shipmentDetails: { service: 'Express', weight: '2.5', pieces: '1', date: '2026-01-12' },
        source: 'ROUTE3 - Real Data',
        isVerified: true,
        isRealData: true,
        isUserCreated: false
    },
    '1350100001': {
        trackingNumber: '1350100001',
        customerCNumber: null,
        displayNumber: '1350100001',
        searchedWith: 'Pre-loaded Database',
        latestStatus: 'Out for Delivery',
        latestLocation: 'FAISALABAD, Pakistan',
        lastUpdate: '2026-06-28 10:30:00',
        origin: 'KARACHI, Pakistan',
        destination: 'FAISALABAD, Pakistan',
        timeline: [
            { date: '2026-06-22', time: '14:00:00', location: 'KARACHI, Pakistan', status: 'Shipment Booked' },
            { date: '2026-06-23', time: '08:30:00', location: 'KARACHI, Pakistan', status: 'Picked Up' },
            { date: '2026-06-24', time: '16:00:00', location: 'KARACHI, Pakistan', status: 'Arrived at Facility' },
            { date: '2026-06-25', time: '05:00:00', location: 'In-Transit', status: 'Departed Origin' },
            { date: '2026-06-27', time: '08:00:00', location: 'FAISALABAD, Pakistan', status: 'Arrived at Destination' },
            { date: '2026-06-28', time: '10:30:00', location: 'FAISALABAD, Pakistan', status: 'Out for Delivery' }
        ],
        shipmentDetails: { service: 'Standard', weight: '1.8', pieces: '1', date: '2026-06-22' },
        source: 'ROUTE3 - Real Data',
        isVerified: true,
        isRealData: true,
        isUserCreated: false
    },
    '1350300001': {
        trackingNumber: '1350300001',
        customerCNumber: null,
        displayNumber: '1350300001',
        searchedWith: 'Pre-loaded Database',
        latestStatus: 'In Transit',
        latestLocation: 'MULTAN, Pakistan',
        lastUpdate: '2026-06-28 14:45:00',
        origin: 'LAHORE, Pakistan',
        destination: 'MULTAN, Pakistan',
        timeline: [
            { date: '2026-06-24', time: '10:00:00', location: 'LAHORE, Pakistan', status: 'Shipment Booked' },
            { date: '2026-06-24', time: '09:30:00', location: 'LAHORE, Pakistan', status: 'Picked Up' },
            { date: '2026-06-25', time: '16:00:00', location: 'LAHORE, Pakistan', status: 'Arrived at Facility' },
            { date: '2026-06-26', time: '08:00:00', location: 'LAHORE, Pakistan', status: 'Custom Clearance' },
            { date: '2026-06-27', time: '06:00:00', location: 'In-Transit', status: 'Departed Origin' },
            { date: '2026-06-28', time: '14:45:00', location: 'MULTAN, Pakistan', status: 'In Transit' }
        ],
        shipmentDetails: { service: 'Express', weight: '4.5', pieces: '2', date: '2026-06-24' },
        source: 'ROUTE3 Database',
        isVerified: true,
        isRealData: true,
        isUserCreated: false
    },
    '1350400001': {
        trackingNumber: '1350400001',
        customerCNumber: null,
        displayNumber: '1350400001',
        searchedWith: 'Pre-loaded Database',
        latestStatus: 'Delivered Successfully',
        latestLocation: 'PESHAWAR, Pakistan',
        lastUpdate: '2026-06-27 18:00:00',
        origin: 'ISLAMABAD, Pakistan',
        destination: 'PESHAWAR, Pakistan',
        timeline: [
            { date: '2026-06-21', time: '11:00:00', location: 'ISLAMABAD, Pakistan', status: 'Shipment Booked' },
            { date: '2026-06-21', time: '08:30:00', location: 'ISLAMABAD, Pakistan', status: 'Picked Up' },
            { date: '2026-06-22', time: '14:00:00', location: 'ISLAMABAD, Pakistan', status: 'Arrived at Facility' },
            { date: '2026-06-23', time: '09:00:00', location: 'ISLAMABAD, Pakistan', status: 'Custom Clearance' },
            { date: '2026-06-24', time: '05:00:00', location: 'In-Transit', status: 'Departed Origin' },
            { date: '2026-06-26', time: '10:00:00', location: 'PESHAWAR, Pakistan', status: 'Arrived at Destination' },
            { date: '2026-06-27', time: '18:00:00', location: 'PESHAWAR, Pakistan', status: 'Delivered Successfully' }
        ],
        shipmentDetails: { service: 'Standard', weight: '2.0', pieces: '1', date: '2026-06-21' },
        source: 'ROUTE3 Database',
        isVerified: true,
        isRealData: true,
        isUserCreated: false
    }
};

// ==================== ERROR HANDLING ====================
app.use((err, req, res, next) => {
    console.error('Error:', err);
    res.status(500).json({ 
        error: 'Internal server error',
        message: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
});

// ==================== FRONTEND ROUTES ====================
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, '../frontend/index.html'));
});

app.get('*', (req, res) => {
    if (req.path.startsWith('/api')) {
        return res.status(404).json({ error: 'API endpoint not found' });
    }
    res.sendFile(path.join(__dirname, '../frontend/index.html'));
});

// ==================== START SERVER ====================
app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n✅ ROUTE3 Server Running on http://localhost:${PORT}`);
    console.log(`📁 Serving frontend from: ${path.join(__dirname, '../frontend')}`);
    console.log(`\n📦 Tracking System:`);
    console.log(`   1️⃣ SmartCargo API (LIVE REAL DATA) ✅`);
    console.log(`   2️⃣ ROUTE3 Database (REAL DATA) ✅`);
    console.log(`   3️⃣ User Created Shipments (PERSISTENT STORAGE) ✅`);
    console.log(`   4️⃣ Customer C/N Number Support ✅`);
    console.log(`   5️⃣ Unknown numbers → honest "not found" response ✅`);
    console.log(`\n📦 Number Formats:`);
    console.log(`   → Tracking ID: TRX[timestamp][random] (e.g., TRX1234567890)`);
    console.log(`   → Customer C/N: CN[timestamp][random] (e.g., CN1234567890)`);
    console.log(`\n📦 Hardcoded demo/test tracking numbers:`);
    console.log(`   → 1350223245 (REAL - Islamabad to London - In Customs)`);
    console.log(`   → 1350215374 (REAL - Karachi to Dubai - In Transit)`);
    console.log(`   → 1350120891 (REAL - Karachi to Islamabad - Delivered)`);
    console.log(`   → 1350100001 (REAL - Karachi to Faisalabad - Out for Delivery)`);
    console.log(`   → 1350300001 (REAL - Lahore to Multan - In Transit)`);
    console.log(`   → 1350400001 (REAL - Islamabad to Peshawar - Delivered)`);
    console.log(`   → User created shipments have both Tracking ID AND Customer C/N`);
    console.log(`   → Any other number is fetched LIVE from SmartCargo`);
    console.log(`\n🚀 Ready for client delivery!\n`);
});