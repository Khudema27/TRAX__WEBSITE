// ==================== UPS API (OAuth 2.0) — TRACKING ====================
//
// Reads live tracking from UPS for real 1Z numbers.
//
// Setup (once):
//   1. Create an app at https://developer.ups.com (needs a UPS account) and enable the Tracking API.
//   2. Put these in the server's .env (NEVER in the browser code or in git):
//        UPS_CLIENT_ID=...
//        UPS_CLIENT_SECRET=...
//        UPS_ENV=sandbox        # "sandbox" = UPS test servers (default), "production" = live
//
// Until UPS_CLIENT_ID / UPS_CLIENT_SECRET are set this module does nothing and never throws,
// so the rest of the site keeps working as before.
//
// SHIPPING (booking a real UPS shipment and getting its real 1Z number + label) is OFF unless:
//        UPS_SHIPPING_ENABLED=true
//        UPS_ACCOUNT_NUMBER=...            # your UPS shipper (billing) account number
//        UPS_SHIPPER_NAME=...  UPS_SHIPPER_PHONE=...  UPS_SHIPPER_ADDRESS=...
//        UPS_SHIPPER_CITY=...  UPS_SHIPPER_POSTAL=...  UPS_SHIPPER_COUNTRY=PK
//        UPS_SERVICE_CODE=08               # optional (08 = Worldwide Expedited, 07 = Express, 11 = Standard, 65 = Saver)
// In UPS_ENV=sandbox the numbers UPS returns are TEST numbers; the site never shows them to customers.

const https = require('https');

const HOSTS = {
    production: 'onlinetools.ups.com',
    sandbox: 'wwwcie.ups.com'
};

function upsHost() {
    return String(process.env.UPS_ENV || 'sandbox').toLowerCase() === 'production' ? HOSTS.production : HOSTS.sandbox;
}

function isConfigured() {
    return Boolean(process.env.UPS_CLIENT_ID && process.env.UPS_CLIENT_SECRET);
}

// A UPS tracking number: "1Z" + 16 letters/digits (18 characters in total).
function isUpsNumber(value) {
    return /^1Z[0-9A-Z]{16}$/i.test(String(value || '').trim());
}

function request({ method, path, headers, body, timeout = 15000 }) {
    return new Promise((resolve, reject) => {
        const req = https.request({ hostname: upsHost(), port: 443, path, method, headers, timeout }, res => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => {
                let json = null;
                try { json = data ? JSON.parse(data) : null; } catch (_) { /* leave json null */ }
                resolve({ status: res.statusCode, json, raw: data });
            });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('UPS request timeout')); });
        if (body) req.write(body);
        req.end();
    });
}

// ---- OAuth token (cached until shortly before it expires) ----
let cachedToken = null;
let tokenExpiresAt = 0;

async function getToken() {
    if (cachedToken && Date.now() < tokenExpiresAt) return cachedToken;
    const basic = Buffer.from(`${process.env.UPS_CLIENT_ID}:${process.env.UPS_CLIENT_SECRET}`).toString('base64');
    const body = 'grant_type=client_credentials';
    const r = await request({
        method: 'POST',
        path: '/security/v1/oauth/token',
        headers: {
            'Authorization': `Basic ${basic}`,
            'Content-Type': 'application/x-www-form-urlencoded',
            'Content-Length': Buffer.byteLength(body)
        },
        body
    });
    if (r.status !== 200 || !r.json || !r.json.access_token) {
        throw new Error(`UPS login failed (HTTP ${r.status})`);
    }
    cachedToken = r.json.access_token;
    const ttl = Number(r.json.expires_in) || 3600;
    tokenExpiresAt = Date.now() + Math.max(60, ttl - 120) * 1000;
    return cachedToken;
}

// "20261205" -> "2026-12-05",  "143000" -> "14:30:00"
function fmtDate(d) {
    const s = String(d || '');
    return /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : s;
}
function fmtTime(t) {
    const s = String(t || '').padStart(6, '0');
    return /^\d{6}$/.test(s) ? `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4, 6)}` : String(t || '');
}
function placeOf(activity) {
    const a = activity && activity.location && activity.location.address;
    if (!a) return '';
    return [a.city, a.stateProvince, a.country].filter(Boolean).join(', ');
}

/**
 * Live tracking for one UPS number.
 * Resolves to { events:[{date,time,location,status}] (oldest first), details } or null
 * (not configured / not found / any error). Never throws.
 */
async function trackUPS(trackingNumber) {
    if (!isConfigured() || !isUpsNumber(trackingNumber)) return null;
    try {
        const token = await getToken();
        const num = String(trackingNumber).trim().toUpperCase();
        const r = await request({
            method: 'GET',
            path: `/api/track/v1/details/${encodeURIComponent(num)}?locale=en_US&returnSignature=false`,
            headers: {
                'Authorization': `Bearer ${token}`,
                'transId': `trax-${Date.now()}`,
                'transactionSrc': 'trax'
            }
        });
        if (r.status === 401) { cachedToken = null; tokenExpiresAt = 0; }
        if (r.status !== 200 || !r.json) {
            console.log(`ℹ️ UPS tracking ${num}: HTTP ${r.status}`);
            return null;
        }
        const pkg = r.json.trackResponse
            && r.json.trackResponse.shipment
            && r.json.trackResponse.shipment[0]
            && r.json.trackResponse.shipment[0].package
            && r.json.trackResponse.shipment[0].package[0];
        const activity = pkg && Array.isArray(pkg.activity) ? pkg.activity : [];
        if (!activity.length) return null;

        // UPS lists the newest activity first -> flip to oldest first.
        const events = [...activity].reverse().map(a => ({
            date: fmtDate(a.date),
            time: fmtTime(a.time),
            location: placeOf(a) || 'In Transit',
            status: (a.status && (a.status.description || a.status.type)) || 'In Transit'
        }));
        return {
            events,
            details: {
                weight: pkg.weight && pkg.weight.weight,
                weightUnit: pkg.weight && pkg.weight.unitOfMeasurement,
                service: pkg.service && pkg.service.description,
                deliveryDate: Array.isArray(pkg.deliveryDate) && pkg.deliveryDate[0] ? fmtDate(pkg.deliveryDate[0].date) : ''
            }
        };
    } catch (err) {
        console.log(`ℹ️ UPS tracking error: ${err.message}`);
        return null;
    }
}



// ==================== UPS API — SHIPPING (books a real shipment) ====================

function isProduction() {
    return String(process.env.UPS_ENV || 'sandbox').toLowerCase() === 'production';
}

function shipperFromEnv() {
    return {
        name: process.env.UPS_SHIPPER_NAME,
        phone: process.env.UPS_SHIPPER_PHONE,
        address: process.env.UPS_SHIPPER_ADDRESS,
        city: process.env.UPS_SHIPPER_CITY,
        postal: process.env.UPS_SHIPPER_POSTAL,
        country: (process.env.UPS_SHIPPER_COUNTRY || 'PK').toUpperCase(),
        account: process.env.UPS_ACCOUNT_NUMBER
    };
}

function isShippingEnabled() {
    const sh = shipperFromEnv();
    return isConfigured()
        && String(process.env.UPS_SHIPPING_ENABLED || '').toLowerCase() === 'true'
        && Boolean(sh.account && sh.name && sh.phone && sh.address && sh.city && sh.country);
}

// Country name (as used in the site's country list) -> ISO 2-letter code.
const COUNTRY_ALIASES = {
    'russia': 'RU', 'south korea': 'KR', 'north korea': 'KP', 'vietnam': 'VN', 'syria': 'SY', 'iran': 'IR',
    'laos': 'LA', 'tanzania': 'TZ', 'bolivia': 'BO', 'venezuela': 'VE', 'moldova': 'MD', 'brunei': 'BN',
    'turkey': 'TR', 'czech republic': 'CZ', 'czechia': 'CZ', 'ivory coast': 'CI', "cote d'ivoire": 'CI',
    'united states': 'US', 'usa': 'US', 'united kingdom': 'GB', 'uk': 'GB', 'uae': 'AE', 'united arab emirates': 'AE',
    'vatican city': 'VA', 'timor-leste': 'TL', 'eswatini': 'SZ', 'swaziland': 'SZ', 'myanmar': 'MM', 'burma': 'MM',
    'palestine': 'PS', 'macedonia': 'MK', 'north macedonia': 'MK', 'cape verde': 'CV', 'congo': 'CG',
    'democratic republic of the congo': 'CD', 'dr congo': 'CD',
    'antigua and barbuda': 'AG', 'bosnia and herzegovina': 'BA', 'congo (brazzaville)': 'CG', 'congo (kinshasa)': 'CD',
    'hong kong': 'HK', 'macau': 'MO', 'saint kitts and nevis': 'KN', 'saint lucia': 'LC',
    'saint vincent and the grenadines': 'VC', 'sao tome and principe': 'ST', 'trinidad and tobago': 'TT'
};
let countryMap = null;
function countryCodeOf(name) {
    const key = String(name || '').trim().toLowerCase();
    if (!key) return null;
    if (/^[a-z]{2}$/.test(key)) return key.toUpperCase();
    if (COUNTRY_ALIASES[key]) return COUNTRY_ALIASES[key];
    if (!countryMap) {
        countryMap = {};
        try {
            const dn = new Intl.DisplayNames(['en'], { type: 'region' });
            const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
            for (const a of A) for (const b of A) {
                const code = a + b;
                const label = dn.of(code);
                if (label && label !== code) countryMap[label.toLowerCase()] = code;
            }
        } catch (_) { /* leave the map empty: only aliases work */ }
    }
    return countryMap[key] || null;
}

const digits = v => String(v || '').replace(/\D/g, '');
const clip = (v, n) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, n);
function addressLines(text) {
    const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ');
    const lines = [''];
    for (const w of words) {
        if ((lines[lines.length - 1] + ' ' + w).trim().length > 35) {
            if (lines.length === 3) break;
            lines.push(w.slice(0, 35));
        } else {
            lines[lines.length - 1] = (lines[lines.length - 1] + ' ' + w).trim();
        }
    }
    return lines.filter(Boolean).slice(0, 3);
}

/**
 * Books a shipment with UPS. Resolves to
 *   { ok:true, trackingNumber, shipmentId, labelBase64, labelFormat }
 * or { ok:false, error:'readable reason' }. Never throws.
 *
 * input: { consignee:{name,phone,address,city,postal,country}, description, weightKg, pieces,
 *          goodsValueUsd, reference, lengthCm?, widthCm?, heightCm? }
 */
async function createShipment(input) {
    try {
        if (!isShippingEnabled()) return { ok: false, error: 'UPS booking is not enabled on the server' };
        const sh = shipperFromEnv();
        const c = input.consignee || {};
        const toCountry = countryCodeOf(c.country);
        if (!toCountry) return { ok: false, error: `Country not recognised for UPS: ${c.country || '(none)'}` };
        if (toCountry === sh.country) return { ok: false, error: 'UPS booking is only for international shipments' };
        if (!clip(c.city, 30) || !clip(c.postal, 9)) return { ok: false, error: 'Receiver city and postal code are required for UPS' };
        const weight = Number(input.weightKg);
        if (!Number.isFinite(weight) || weight <= 0) return { ok: false, error: 'A valid weight (kg) is required for UPS' };
        const goods = Number(input.goodsValueUsd);
        if (!Number.isFinite(goods) || goods <= 0) return { ok: false, error: 'Goods value (USD) is required for UPS international shipments' };
        const pieces = Math.max(1, parseInt(input.pieces, 10) || 1);

        const shipperParty = {
            Name: clip(sh.name, 35),
            AttentionName: clip(sh.name, 35),
            Phone: { Number: digits(sh.phone) },
            ShipperNumber: sh.account,
            Address: { AddressLine: addressLines(sh.address), City: clip(sh.city, 30), PostalCode: clip(sh.postal, 9), CountryCode: sh.country }
        };
        const toParty = {
            Name: clip(c.name, 35),
            AttentionName: clip(c.name, 35),
            Phone: { Number: digits(c.phone) || digits(sh.phone) },
            Address: { AddressLine: addressLines(c.address), City: clip(c.city, 30), PostalCode: clip(c.postal, 9), CountryCode: toCountry }
        };
        const description = clip(input.description, 35) || 'Goods';
        const pkg = {
            Description: description,
            Packaging: { Code: '02' },
            PackageWeight: { UnitOfMeasurement: { Code: 'KGS' }, Weight: weight.toFixed(1) }
        };
        if ([input.lengthCm, input.widthCm, input.heightCm].every(n => Number(n) > 0)) {
            pkg.Dimensions = {
                UnitOfMeasurement: { Code: 'CM' },
                Length: String(Math.ceil(input.lengthCm)), Width: String(Math.ceil(input.widthCm)), Height: String(Math.ceil(input.heightCm))
            };
        }
        const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        const shipment = {
            Description: description,
            Shipper: shipperParty,
            ShipTo: toParty,
            ShipFrom: { ...shipperParty, ShipperNumber: undefined },
            PaymentInformation: { ShipmentCharge: { Type: '01', BillShipper: { AccountNumber: sh.account } } },
            Service: { Code: process.env.UPS_SERVICE_CODE || '08' },
            Package: pkg,
            // Commercial invoice for international shipments (customs)
            ShipmentServiceOptions: {
                InternationalForms: {
                    FormType: '01',
                    InvoiceNumber: clip(input.reference, 35) || 'INV',
                    InvoiceDate: today,
                    ReasonForExport: 'SALE',
                    CurrencyCode: 'USD',
                    Contacts: { SoldTo: { ...toParty, Option: '01' } },
                    Product: [{
                        Description: description,
                        Unit: { Number: String(pieces), Value: (goods / pieces).toFixed(2), UnitOfMeasurement: { Code: 'PCS' } },
                        OriginCountryCode: sh.country
                    }]
                }
            }
        };
        const payload = {
            ShipmentRequest: {
                Request: { SubVersion: '2403', RequestOption: 'nonvalidate', TransactionReference: { CustomerContext: clip(input.reference, 35) } },
                Shipment: shipment,
                LabelSpecification: { LabelImageFormat: { Code: 'GIF' }, HTTPUserAgent: 'Mozilla/4.5' }
            }
        };
        const body = JSON.stringify(payload);
        const token = await getToken();
        const r = await request({
            method: 'POST',
            path: '/api/shipments/v2403/ship',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
                'transId': `trax-${Date.now()}`,
                'transactionSrc': 'trax'
            },
            body,
            timeout: 30000
        });
        if (r.status === 401) { cachedToken = null; tokenExpiresAt = 0; }

        const results = r.json && r.json.ShipmentResponse && r.json.ShipmentResponse.ShipmentResults;
        if (r.status === 200 && results) {
            const pr = Array.isArray(results.PackageResults) ? results.PackageResults[0] : results.PackageResults;
            const trackingNumber = String((pr && pr.TrackingNumber) || '').trim();
            if (trackingNumber) {
                return {
                    ok: true,
                    trackingNumber,
                    shipmentId: String(results.ShipmentIdentificationNumber || trackingNumber),
                    labelBase64: (pr.ShippingLabel && pr.ShippingLabel.GraphicImage) || '',
                    labelFormat: 'gif'
                };
            }
        }
        const err = r.json && r.json.response && r.json.response.errors && r.json.response.errors[0];
        const reason = err ? `${err.code ? err.code + ': ' : ''}${err.message}` : `HTTP ${r.status}`;
        console.log(`⚠️ UPS booking failed: ${reason}`);
        return { ok: false, error: reason };
    } catch (err) {
        console.log(`⚠️ UPS booking error: ${err.message}`);
        return { ok: false, error: err.message };
    }
}

module.exports = { isConfigured, isUpsNumber, trackUPS, isShippingEnabled, isProduction, createShipment, countryCodeOf };