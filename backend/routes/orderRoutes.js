const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Groq = require('groq-sdk');
const Razorpay = require('razorpay');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const rateLimit = require('express-rate-limit');
const Order = require('../models/Order');
const Product = require('../models/Product');
const User = require('../models/User');
const Coupon = require('../models/Coupon');
const AuditLog = require('../models/AuditLog');

// ─── Clients ──────────────────────────────────────────────────────────────────
const groq = new Groq({
  apiKey: process.env.GROQ_API_KEY,
  timeout: 12000,
});

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

// Active supported Groq model chain (llama3-8b-8192 is decommissioned)
const GROQ_MODELS = ['qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];

// Public AI discovery rate limit
const publicAiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many AI requests. Please pause a moment and try again.' },
});

// ─── Auth middleware ──────────────────────────────────────────────────────────
const auth = (req, res, next) => {
  const token = (req.headers['authorization'] || '').split(' ')[1];
  if (!token) return res.status(401).json({ success: false, error: 'Access token required' });
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    return next();
  } catch {
    return res.status(403).json({ success: false, error: 'Invalid or expired token' });
  }
};

// ─── Regex safety helper ──────────────────────────────────────────────────────
function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ─── Audit helper ─────────────────────────────────────────────────────────────
async function audit(userId, action, status, input, output, metadata = {}) {
  try {
    await AuditLog.create({
      userId,
      orderId: metadata.orderId || null,
      action,
      status,
      input: String(input || '').slice(0, 1000),
      output: String(output || '').slice(0, 1000),
      metadata,
      timestamp: new Date(),
    });
  } catch (e) {
    console.error('[AUDIT] write failed (non-fatal):', e.message);
  }
}

// ─── Cart summary helper ──────────────────────────────────────────────────────
function cartSummary(cart) {
  if (!cart) return null;
  return {
    orderId: cart._id ? cart._id.toString() : undefined,
    items: cart.items,
    subtotalAmount: cart.subtotalAmount,
    discountAmount: cart.discountAmount,
    deliveryCharge: cart.deliveryCharge || 0,
    totalAmount: cart.totalAmount,
    address: cart.address,
    couponCode: cart.couponCode || '',
  };
}

// ─── Re-apply coupon to a cart after items change ─────────────────────────────
async function reapplyCoupon(cart, userId) {
  if (!cart.couponCode) return 0;
  const currentSubtotal = cart.items.reduce((s, i) => s + i.price * i.qty, 0);
  const coupon = await Coupon.findOne({ code: cart.couponCode.toUpperCase(), isActive: true });
  if (!coupon) {
    cart.couponCode = '';
    cart.discountAmount = 0;
    return 0;
  }
  const result = coupon.check(userId, currentSubtotal);
  if (!result.valid) {
    cart.couponCode = '';
    cart.discountAmount = 0;
    return 0;
  }
  cart.discountAmount = result.discountAmount;
  return result.discountAmount;
}

// ─── Product matching helpers ─────────────────────────────────────────────────
function scoreMatch(query, product) {
  const q = query.toLowerCase().trim();
  const name = product.name.toLowerCase().trim();
  const tags = (product.tags || []).map((t) => t.toLowerCase());

  if (name === q) return 100;
  if (name.startsWith(q)) return 90;
  if (name.includes(q)) return 80;
  if (q.includes(name)) return 70;
  if (tags.some((t) => t === q || t.includes(q) || q.includes(t))) return 75;

  const qTokens = q.split(/\s+/).filter((t) => t.length > 1);
  const pTokens = name.split(/[\s()-]+/).filter((t) => t.length > 1);
  let overlap = 0;
  for (const qt of qTokens) {
    if (pTokens.some((pt) => pt.includes(qt) || qt.includes(pt))) overlap += 1;
    if (tags.some((t) => t.includes(qt) || qt.includes(t))) overlap += 0.5;
  }
  if (overlap > 0) return Math.round((overlap / Math.max(qTokens.length, 1)) * 60);
  return 0;
}

function matchProduct(name, products) {
  let best = null;
  let bestScore = 0;
  for (const p of products) {
    const s = scoreMatch(name, p);
    if (s > bestScore) {
      bestScore = s;
      best = p;
    }
  }
  return bestScore >= 40 ? best : null;
}

// ─── Address extraction (runs BEFORE any product search) ──────────────────────
function extractAddressFromMessage(message) {
  if (!message || !message.trim()) return null;
  const msg = message.trim();

  const patterns = [
    /^(?:my|the)?\s*(?:delivery|shipping)?\s*address\s*(?:is|:|=)\s*([A-Za-z0-9#,./()& -]+?)(?=\s*(?:and\s+(?:i\s+)?(?:want|need|would like|buy|order|add|get|please)|$|[.;!?]))/i,
    /^(?:use|set)\s+([A-Za-z0-9#,./()& -]+?)\s+as\s+(?:my\s+)?(?:delivery|shipping)?\s*address\s*$/i,
    /^(?:change|update)\s+(?:my\s+)?(?:delivery|shipping)?\s*address\s*(?:to|is|:)?\s*([A-Za-z0-9#,./()& -]+)$/i,
    /^(?:deliver(?:y|ing)?\s+to|ship\s+to)\s*([A-Za-z0-9#,./()& -]+?)(?=\s*(?:and\s+(?:i\s+)?(?:want|need|buy|order|add|get|please)|$|[.;!?]))/i,
    /^(?:my\s+location\s+is|location\s+is)\s*([A-Za-z0-9#,./()& -]+?)(?=\s*(?:and\s+(?:i\s+)?(?:want|need|buy|order|add|get|please)|$|[.;!?]))/i,
  ];

  for (const pattern of patterns) {
    const match = msg.match(pattern);
    if (match) {
      const address = match[1].replace(/\s+/g, ' ').trim();
      if (address.length > 2 && !/^(buy|add|order|get|want|need|please)$/i.test(address)) {
        return address;
      }
    }
  }
  return null;
}

// ─── Parse quantity, remove, and coupon commands ──────────────────────────────
const NUMBER_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  a: 1, an: 1,
};

function parseQtyChange(msg) {
  const m = msg.match(/^(?:change|update|make|set)\s+(.+?)\s+(?:quantity\s+to|qty\s+to|to)\s+(\d+)$/i)
         || msg.match(/^(?:change|update|make|set)\s+(.+?)\s+(\d+)$/i)
         || msg.match(/^make\s+it\s+(\d+)$/i);
  if (!m) return null;
  if (m.length === 2) return { productName: null, newQty: Math.max(1, parseInt(m[1], 10)) };
  return { productName: m[1].trim(), newQty: Math.max(1, parseInt(m[2], 10)) };
}

function parseRemoveCommand(msg) {
  const m = msg.match(/^(?:remove|delete|discard|drop|take out)\s+(.+?)(?:\s+from\s+(?:my\s+)?cart)?$/i);
  return m ? m[1].trim() : null;
}

function parseCouponIntent(msg) {
  if (/(?:remove|clear|delete)\s+(?:the\s+)?(?:coupon|discount|promo)/i.test(msg)) {
    return { intent: 'REMOVE_COUPON' };
  }
  if (/apply\s+(?:my\s+)?student\s+(?:coupon|discount|code)/i.test(msg)) {
    return { intent: 'APPLY_COUPON', couponCode: 'STUDENT15' };
  }
  const m = msg.match(/^(?:apply|use|add|enter)\s+(?:coupon\s+|code\s+|promo\s+)?([A-Z0-9]{4,20})(?:\s+coupon)?$/i)
         || msg.match(/(?:coupon|code|promo)\s*[:=]?\s*([A-Z0-9]{4,20})$/i);
  if (m) return { intent: 'APPLY_COUPON', couponCode: m[1].toUpperCase() };
  if (/(?:do i have|any|show|list|what)\s+(?:a\s+|available\s+)?(?:coupon|coupons|discount|discounts|promo|offer|offers)/i.test(msg)) {
    return { intent: 'LIST_COUPONS' };
  }
  return null;
}

function parseAddOrOrderCommand(message) {
  const msg = message.trim();
  const addPrefix = /^(?:can you\s+|please\s+|could you\s+)?(?:add|buy|order|i want|i'd like|i need|give me|get me|bring me|i'll take)\s+(.+)$/i;
  const match = msg.match(addPrefix);
  if (!match) return null;

  let body = match[1].replace(/\s+(?:to my cart|in my cart|for me|please|now)$/i, '').trim();
  let quantity = 1;

  const leadNum = body.match(/^(\d+|one|two|three|four|five|six|seven|eight|nine|ten|a|an)\s+(.+)$/i);
  if (leadNum) {
    quantity = parseInt(leadNum[1], 10) || NUMBER_WORDS[leadNum[1].toLowerCase()] || 1;
    body = leadNum[2].trim();
  } else {
    const trailNum = body.match(/^(.+?)\s*[x×]\s*(\d+)$/i);
    if (trailNum) {
      body = trailNum[1].trim();
      quantity = parseInt(trailNum[2], 10) || 1;
    }
  }

  return {
    intent: 'ADD_TO_CART',
    query: body,
    quantity: Math.max(1, quantity),
  };
}

// ─── Deterministic Fast-Path Classifier ───────────────────────────────────────
function classifyFastPathIntent(msgLower, trimmed) {
  // 1. Address updates FIRST (so "My delivery address is New Delhi" never touches product search)
  const extractedAddress = extractAddressFromMessage(trimmed);
  if (extractedAddress) {
    return { intent: 'ADDRESS_UPDATE', address: extractedAddress };
  }

  // 2. Checkout triggers
  if (/^(no|nope|that'?s? all|done|checkout|check out|proceed|proceed to (?:payment|checkout)|go to checkout|take me to checkout|i'?m done|i'?m ready to (?:pay|checkout)|pay now|finalize|complete my order|finish my order)$/i.test(msgLower)
      || /proceed to checkout|ready to pay|take me to checkout|want to checkout/i.test(msgLower)) {
    return { intent: 'CHECKOUT' };
  }

  // 3. Payment triggers
  if (/^(make payment|pay for my order|complete payment|retry payment)$/i.test(msgLower)) {
    return { intent: 'PAYMENT' };
  }

  // 4. Greetings & small talk
  if (/^(hi|hello|hey|good morning|good afternoon|good evening|greetings|howdy|hey there|namaste|yo)$/i.test(msgLower)) {
    return { intent: 'GENERAL_CONVERSATION', subtype: 'greeting' };
  }
  if (/^(how are you|how are you doing|how do you do|who are you|what'?s your name)$/i.test(msgLower)) {
    return { intent: 'GENERAL_CONVERSATION', subtype: 'pleasantry' };
  }
  if (/^(thanks|thank you|thanks a lot|thanks so much|ty|thx|you'?re helpful|appreciate it|cool|nice|awesome|great)$/i.test(msgLower)) {
    return { intent: 'GENERAL_CONVERSATION', subtype: 'thanks' };
  }

  // 5. Help & About
  if (/^(what can you do|help|capabilities|what are your features|commands|how does this work|guide me)$/i.test(msgLower)) {
    return { intent: 'HELP' };
  }
  if (/^(tell me about snapbuy|what is snapbuy|about snapbuy|what does snapbuy do)$/i.test(msgLower)) {
    return { intent: 'ABOUT_SNAPBUY' };
  }

  // 6. Cart inspection & clearing
  if (/^(what'?s in my cart|show my cart|show cart|view cart|my cart|cart status|how many items in my cart|my total|cart)$/i.test(msgLower)) {
    return { intent: 'VIEW_CART' };
  }
  if (/^(clear cart|empty cart|reset cart|remove all|delete all items)$/i.test(msgLower)) {
    return { intent: 'CLEAR_CART' };
  }

  // 7. Order history & tracking
  if (/^(where is my order|track my order|what'?s my order status|when will my order arrive|show my orders|my orders|recent orders|order history|track order)$/i.test(msgLower)) {
    return { intent: 'ORDER_STATUS' };
  }

  // 8. Cart edit / remove commands
  const removeTarget = parseRemoveCommand(trimmed);
  if (removeTarget) {
    return { intent: 'REMOVE_FROM_CART', query: removeTarget };
  }

  const qtyEdit = parseQtyChange(trimmed);
  if (qtyEdit) {
    return {
      intent: 'UPDATE_QUANTITY',
      query: qtyEdit.productName || '',
      quantity: qtyEdit.newQty,
    };
  }

  // 9. Coupons & discounts
  const couponIntent = parseCouponIntent(trimmed);
  if (couponIntent) {
    return { intent: couponIntent.intent, couponCode: couponIntent.couponCode };
  }

  // 10. Explicit Add / Buy / Order commands (deterministic before calling LLM)
  if (!/^(find|search|show|explore|browse|look for)/i.test(msgLower)) {
    const addCmd = parseAddOrOrderCommand(trimmed);
    if (addCmd && !/something for|products under|accessories|categories/i.test(msgLower)) {
      return addCmd;
    }
  }

  return null;
}

function deterministicIntentFallback(trimmed, msgLower) {
  const addCmd = parseAddOrOrderCommand(trimmed);
  if (addCmd) return addCmd;

  if (/^(find|search|show|explore|browse|looking for|need something|under|below)/i.test(msgLower)
      || /(?:buy|find|show|search|want|need|get|add|order|chocolate|biscuit|coffee|tea|chips|mouse|keyboard|lamp|stand|cable|juice|milk|oil|rice|bread|ice cream|snack|beverage|grocery|gadget|electronic|notebook|pen|backpack|charger)/i.test(msgLower)) {
    return { intent: 'PRODUCT_SEARCH', query: trimmed, quantity: 1 };
  }

  return { intent: 'GENERAL_CONVERSATION' };
}

// ─── Groq AI Classifier with multi-model fallback ─────────────────────────────
async function classifyWithGroq(trimmed) {
  if (!process.env.GROQ_API_KEY) {
    return { parsed: deterministicIntentFallback(trimmed, trimmed.toLowerCase()), source: 'fallback' };
  }

  const prompt = `You are the SnapBuy Intent Classifier for an AI-powered e-commerce store.
Classify the user's message into exactly one intent:
GENERAL_CONVERSATION, ABOUT_SNAPBUY, HELP, DISCOUNT_OFFER, ADDRESS_UPDATE, ORDER_STATUS, PAYMENT, CHECKOUT, VIEW_CART, CLEAR_CART, ADD_TO_CART, REMOVE_FROM_CART, UPDATE_QUANTITY, PRODUCT_SEARCH, APPLY_COUPON.

Rules:
- Simple greetings ONLY ("Hi", "Hello", "Thanks") -> GENERAL_CONVERSATION
- "What can you do?" -> HELP
- "What is SnapBuy?" -> ABOUT_SNAPBUY
- "Any discounts?", "Student offer" -> DISCOUNT_OFFER
- Delivery address ("My address is Pune", "Deliver to Bangalore") -> ADDRESS_UPDATE with address
- "Where is my order", "Show my orders" -> ORDER_STATUS
- "Buy 2 coffee", "Add wireless mouse", "Order a desk lamp" -> ADD_TO_CART with extracted product name and numeric quantity
- "Find a mouse", "Show laptop accessories", "Products under 1000", "Something for studying" -> PRODUCT_SEARCH with extracted query and optional maxPrice
- "Remove coffee" -> REMOVE_FROM_CART
- "Change coffee to 5", "Make it 3" -> UPDATE_QUANTITY
- "Apply WELCOME10" -> APPLY_COUPON with couponCode
- "Checkout", "Proceed to payment" -> CHECKOUT

Respond ONLY with valid JSON (no markdown fences):
{"intent":"INTENT_NAME","query":"extracted product or search terms","quantity":1,"maxPrice":null,"couponCode":null,"address":null}`;

  for (const model of GROQ_MODELS) {
    try {
      const resp = await groq.chat.completions.create({
        messages: [
          { role: 'system', content: prompt },
          { role: 'user', content: trimmed },
        ],
        model,
        temperature: 0,
        max_tokens: 140,
      });

      const raw = (resp.choices[0]?.message?.content || '')
        .replace(/```(?:json)?/gi, '')
        .replace(/```/g, '')
        .trim();
      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        if (parsed?.intent) {
          return { parsed, source: 'ai', model };
        }
      }
    } catch (e) {
      console.warn(`[CHAT] Groq model ${model} failed:`, e.message?.slice(0, 100));
    }
  }

  return {
    parsed: deterministicIntentFallback(trimmed, trimmed.toLowerCase()),
    source: 'fallback',
  };
}

// ─── Search normalization & multi-tier DB query ───────────────────────────────
function normalizeSearchQuery(query) {
  if (!query) return '';
  let normalized = query.toLowerCase().trim()
    .replace(/ice\s*cream/gi, 'ice cream')
    .replace(/dairy\s*milk/gi, 'dairy milk')
    .replace(/power\s*bank/gi, 'power bank')
    .replace(/green\s*tea/gi, 'green tea')
    .replace(/brown\s*bread/gi, 'brown bread')
    .replace(/face\s*wash/gi, 'face wash')
    .replace(/tooth\s*paste/gi, 'toothpaste')
    .replace(/hand\s*wash/gi, 'handwash')
    .replace(/kit\s*kat/gi, 'kitkat')
    .replace(/usb\s*c/gi, 'usb-c')
    .replace(/choclate/gi, 'chocolate')
    .replace(/biscut/gi, 'biscuit')
    .replace(/grocerry/gi, 'grocery');

  const singularMap = {
    chocolates: 'chocolate', biscuits: 'biscuit', cookies: 'cookie',
    snacks: 'snack', chips: 'chip', beverages: 'beverage',
    drinks: 'drink', groceries: 'grocery', gadgets: 'gadget',
    cables: 'cable', chargers: 'charger', headphones: 'headphone',
    earphones: 'earphone', notebooks: 'notebook', pens: 'pen',
    mice: 'mouse', keyboards: 'keyboard', lamps: 'lamp',
  };

  if (singularMap[normalized]) {
    normalized = singularMap[normalized];
  }
  return normalized;
}

function extractNaturalFilters(rawQuery) {
  let clean = String(rawQuery || '').trim();
  let maxPrice = null;

  const priceMatch = clean.match(/(?:under|below|less than|within|max)\s*(?:rs\.?|inr|₹)?\s*(\d+)/i);
  if (priceMatch) {
    maxPrice = parseInt(priceMatch[1], 10);
    clean = clean.replace(priceMatch[0], '').trim();
  }

  clean = clean
    .replace(/^(?:show\s+me|find\s+me|find|search\s+for|search|looking\s+for|something\s+for|i\s+need\s+(?:something\s+for)?|products?)\s+/i, '')
    .replace(/\b(?:products?|items?|accessories)\b/gi, '')
    .trim();

  // Map natural-language use-cases to catalog keywords
  const intentAliases = {
    studying: 'notebook',
    study: 'notebook',
    'cable management': 'cable',
    laptop: 'laptop stand',
    wfh: 'laptop stand',
    'work from home': 'laptop stand',
    coding: 'keyboard',
    programming: 'keyboard',
  };

  const lower = clean.toLowerCase();
  for (const [k, v] of Object.entries(intentAliases)) {
    if (lower.includes(k)) {
      clean = v;
      break;
    }
  }

  return { cleanQuery: clean, maxPrice };
}

const PRODUCT_PROJECTION = 'name price originalPrice discountPercentage category subcategory brand rating reviewCount labels unit weightOrSize image imageUrl stock availability tags description';

async function smartSearch(rawQuery, { limit = 12, maxPrice = null } = {}) {
  const { cleanQuery, maxPrice: parsedMaxPrice } = extractNaturalFilters(rawQuery);
  const effectiveMax = maxPrice || parsedMaxPrice;
  const baseFilter = { isActive: true };
  if (effectiveMax && Number.isFinite(effectiveMax)) {
    baseFilter.price = { $lte: effectiveMax };
  }

  // Price-only query like "products under ₹1000"
  if (!cleanQuery && effectiveMax) {
    return Product.find(baseFilter, PRODUCT_PROJECTION).sort({ rating: -1, price: 1 }).limit(limit).lean();
  }
  if (!cleanQuery) return [];

  const normalizedQuery = normalizeSearchQuery(cleanQuery);
  const searchTerms = [cleanQuery];
  if (normalizedQuery && normalizedQuery !== cleanQuery.toLowerCase()) {
    searchTerms.push(normalizedQuery);
  }

  const effectiveLimit = /^(chocolate|ice cream|bread|snack|beverage|grocery|gadget|electronic)s?$/i.test(cleanQuery)
    ? Math.max(limit, 20)
    : limit;

  for (const term of searchTerms) {
    const safeRegex = new RegExp(escapeRegex(term), 'i');

    try {
      const txt = await Product.find(
        { ...baseFilter, $text: { $search: term } },
        { score: { $meta: 'textScore' }, name: 1, price: 1, originalPrice: 1, discountPercentage: 1, category: 1, subcategory: 1, brand: 1, rating: 1, reviewCount: 1, labels: 1, unit: 1, weightOrSize: 1, image: 1, imageUrl: 1, stock: 1, availability: 1, description: 1 }
      ).sort({ score: { $meta: 'textScore' } }).limit(effectiveLimit).lean();
      if (txt.length > 0) return txt;
    } catch { /* index fallback */ }

    const byName = await Product.find({ ...baseFilter, name: safeRegex }, PRODUCT_PROJECTION).limit(effectiveLimit).lean();
    if (byName.length > 0) return byName;

    const byBrand = await Product.find({ ...baseFilter, brand: safeRegex }, PRODUCT_PROJECTION).limit(effectiveLimit).lean();
    if (byBrand.length > 0) return byBrand;

    const byCat = await Product.find(
      { ...baseFilter, $or: [{ category: safeRegex }, { subcategory: safeRegex }] },
      PRODUCT_PROJECTION
    ).limit(effectiveLimit).lean();
    if (byCat.length > 0) return byCat;

    const byTags = await Product.find({ ...baseFilter, tags: safeRegex }, PRODUCT_PROJECTION).limit(effectiveLimit).lean();
    if (byTags.length > 0) return byTags;
  }

  return [];
}

async function getCategoryFallbackProducts(query) {
  const q = (query || '').toLowerCase();
  let targetCategory = '';

  if (/chocolate|choco|sweet|candy|fudge|cocoa|cadbury|kit\s*kat|dairy\s*milk|ferrero|snickers/i.test(q)) targetCategory = 'Chocolates & Confectionery';
  else if (/ice\s*cream|icecream|kulfi|frozen|dessert|cone|vanilla/i.test(q)) targetCategory = 'Food & Beverages';
  else if (/bread|pav|bun|loaf|toast|bakery|cake|pastry|croissant|muffin/i.test(q)) targetCategory = 'Bakery';
  else if (/biscuit|cookie|wafer|cracker|oreo|britannia|parle/i.test(q)) targetCategory = 'Biscuits & Cookies';
  else if (/chip|crisp|snack|nacho|popcorn|namkeen|bhujia|kurkure|mixture/i.test(q)) targetCategory = 'Snacks';
  else if (/coffee|tea|chai|caffeine|brew|nescafe/i.test(q)) targetCategory = 'Coffee & Tea';
  else if (/juice|soda|drink|beverage|cola|pepsi|coke|sprite|water/i.test(q)) targetCategory = 'Beverages';
  else if (/milk|dairy|curd|paneer|butter|cheese|yogurt|eggs/i.test(q)) targetCategory = 'Dairy & Eggs';
  else if (/rice|atta|flour|dal|pulses|oil|ghee|spice|masala|grocery|groceries/i.test(q)) targetCategory = 'Groceries';
  else if (/shampoo|soap|toothpaste|face.*wash|lotion|cream|deodorant|personal.*care/i.test(q)) targetCategory = 'Personal Care';
  else if (/detergent|dishwash|cleaner|home.*care|cleaning/i.test(q)) targetCategory = 'Household Cleaning';
  else if (/mouse|keyboard|headphone|earphone|cable|charger|power.*bank|electronics|gadget|phone|usb|bluetooth/i.test(q)) targetCategory = 'Electronics';
  else if (/pen|pencil|notebook|stationery|calculator|backpack|sticky/i.test(q)) targetCategory = 'Student Essentials';
  else if (/laptop.*stand|desk|office|mouse.*pad|lamp/i.test(q)) targetCategory = 'Office & Work';

  if (targetCategory) {
    const items = await Product.find({ isActive: true, category: targetCategory }, PRODUCT_PROJECTION).limit(6).lean();
    if (items.length > 0) return { categoryName: targetCategory, items };
  }

  const safeQ = escapeRegex(q);
  if (safeQ) {
    const subcatItems = await Product.find(
      { isActive: true, $or: [{ subcategory: new RegExp(safeQ, 'i') }, { category: new RegExp(safeQ, 'i') }] },
      PRODUCT_PROJECTION
    ).limit(6).lean();
    if (subcatItems.length > 0) {
      return { categoryName: subcatItems[0].category || 'Catalog', items: subcatItems };
    }
  }

  const defaultItems = await Product.find(
    { isActive: true, category: { $in: ['Electronics', 'Student Essentials', 'Coffee & Tea', 'Office & Work'] } },
    PRODUCT_PROJECTION
  ).limit(6).lean();
  if (defaultItems.length > 0) return { categoryName: 'Popular Essentials', items: defaultItems };

  const anyItems = await Product.find({ isActive: true }, PRODUCT_PROJECTION).limit(6).lean();
  return { categoryName: 'Available Products', items: anyItems };
}

function serializeProduct(p) {
  return {
    id: p._id,
    _id: p._id,
    name: p.name,
    price: p.price,
    originalPrice: p.originalPrice || p.price,
    discountPercentage: p.discountPercentage || 0,
    category: p.category || '',
    subcategory: p.subcategory || '',
    brand: p.brand || '',
    rating: p.rating || 4.0,
    reviewCount: p.reviewCount || p.reviews || 0,
    labels: p.labels || [],
    badge: p.badge || '',
    unit: p.unit || 'piece',
    weightOrSize: p.weightOrSize || '',
    image: p.image || p.imageUrl || '',
    description: p.description || '',
    stock: p.stock ?? 100,
    availability: p.availability !== false,
    tags: p.tags || [],
  };
}

// =============================================================================
// PUBLIC STOREFRONT ROUTES (Catalog, Search, Product Details, Coupon Preview, Discovery)
// =============================================================================

// GET /products — paginated public catalog with category/search/price/sort filters
router.get('/products', async (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    const category = (req.query.category || '').trim();
    const minPrice = req.query.minPrice ? Number(req.query.minPrice) : null;
    const maxPrice = req.query.maxPrice ? Number(req.query.maxPrice) : null;
    const sort = (req.query.sort || 'featured').trim();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(Math.max(1, parseInt(req.query.limit, 10) || 24), 60);

    const filter = { isActive: true };
    if (category && category.toLowerCase() !== 'all') {
      filter.category = new RegExp(`^${escapeRegex(category)}$`, 'i');
    }
    if (Number.isFinite(minPrice) || Number.isFinite(maxPrice)) {
      filter.price = {};
      if (Number.isFinite(minPrice)) filter.price.$gte = minPrice;
      if (Number.isFinite(maxPrice)) filter.price.$lte = maxPrice;
    }
    if (q) {
      const safe = new RegExp(escapeRegex(normalizeSearchQuery(q) || q), 'i');
      filter.$or = [
        { name: safe },
        { category: safe },
        { subcategory: safe },
        { brand: safe },
        { tags: safe },
      ];
    }

    const sortMap = {
      featured: { rating: -1, createdAt: -1 },
      price_asc: { price: 1 },
      price_desc: { price: -1 },
      rating: { rating: -1, reviewCount: -1 },
    };
    const sortBy = sortMap[sort] || sortMap.featured;

    const [total, docs, categoryCounts] = await Promise.all([
      Product.countDocuments(filter),
      Product.find(filter, PRODUCT_PROJECTION)
        .sort(sortBy)
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Product.aggregate([
        { $match: { isActive: true } },
        { $group: { _id: '$category', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
    ]);

    return res.json({
      success: true,
      products: docs.map(serializeProduct),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      categories: categoryCounts.map((c) => ({ name: c._id, count: c.count })).filter((c) => c.name),
    });
  } catch (err) {
    console.error('[PRODUCTS]', err.message);
    return res.status(500).json({ success: false, error: 'Failed to fetch products' });
  }
});

// GET /products/search — public autocomplete & category lookup
router.get('/products/search', async (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    const limit = Math.min(Math.max(1, parseInt(req.query.limit, 10) || 6), 24);
    const byCategory = req.query.category === 'true';
    const audience = (req.query.audience || '').trim();

    if (!q && !audience) return res.json({ success: true, products: [] });

    let products = [];

    if (byCategory) {
      const safeCat = new RegExp(escapeRegex(q), 'i');
      products = await Product.find(
        { isActive: true, $or: [{ category: safeCat }, { subcategory: safeCat }] },
        PRODUCT_PROJECTION
      ).sort({ rating: -1, price: 1 }).limit(limit).lean();
    } else if (audience) {
      products = await Product.find(
        { isActive: true, targetAudience: audience },
        PRODUCT_PROJECTION
      ).limit(limit).lean();
    } else {
      products = await smartSearch(q, { limit });
    }

    return res.json({
      success: true,
      products: (products || []).map(serializeProduct),
    });
  } catch (err) {
    console.error('[PRODUCT SEARCH]', err.message);
    return res.status(500).json({ success: false, error: 'Search failed' });
  }
});

// GET /products/:id — single product details
router.get('/products/:id', async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, error: 'Invalid product ID.' });
    }
    const product = await Product.findOne({ _id: id, isActive: true }).lean();
    if (!product) {
      return res.status(404).json({ success: false, error: 'Product not found.' });
    }
    return res.json({ success: true, product: serializeProduct(product) });
  } catch (err) {
    console.error('[PRODUCT DETAIL]', err.message);
    return res.status(500).json({ success: false, error: 'Failed to load product details.' });
  }
});

// GET /coupons/available — public list of active coupon codes
router.get('/coupons/available', async (_req, res) => {
  try {
    const coupons = await Coupon.find({ isActive: true })
      .select('code description discountType discountValue minOrderAmount maxDiscount expiresAt')
      .lean();
    const now = new Date();
    const safe = coupons
      .filter((c) => !c.expiresAt || new Date(c.expiresAt) > now)
      .map((c) => ({
        code: c.code,
        description: c.description,
        discountType: c.discountType,
        discountValue: c.discountValue,
        minOrderAmount: c.minOrderAmount,
        maxDiscount: (c.maxDiscount === Infinity || c.maxDiscount == null) ? null : c.maxDiscount,
      }));
    return res.json({ success: true, coupons: safe });
  } catch (err) {
    console.error('[COUPONS LIST]', err.message);
    return res.status(500).json({ success: false, error: 'Failed to fetch coupons' });
  }
});

// POST /coupon/preview — server-validated coupon check for storefront / guest carts
// Never trusts client prices or discounts; recomputes subtotal strictly from Product DB
router.post('/coupon/preview', async (req, res) => {
  try {
    const { couponCode, items } = req.body;
    if (!couponCode?.trim()) {
      return res.status(400).json({ success: false, error: 'Coupon code is required.' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: 'Add items to your cart before applying a coupon.' });
    }

    const coupon = await Coupon.findOne({ code: couponCode.toUpperCase().trim() });
    if (!coupon || !coupon.isActive) {
      return res.json({ success: false, error: 'Invalid coupon code. Please check and try again.' });
    }
    if (coupon.expiresAt && new Date() > coupon.expiresAt) {
      return res.json({ success: false, error: 'This coupon has expired.' });
    }
    if (coupon.usageLimit !== null && coupon.usedCount >= coupon.usageLimit) {
      return res.json({ success: false, error: 'This coupon\'s usage limit has been reached.' });
    }

    // Recompute subtotal strictly from DB product prices
    let serverSubtotal = 0;
    for (const entry of items) {
      const qty = Math.max(1, parseInt(entry.qty, 10) || 1);
      let prod = null;
      if (entry.id && mongoose.Types.ObjectId.isValid(entry.id)) {
        prod = await Product.findById(entry.id).select('price').lean();
      } else if (entry.name) {
        prod = await Product.findOne({ name: entry.name }).select('price').lean();
      }
      if (prod) serverSubtotal += prod.price * qty;
    }

    if (serverSubtotal < coupon.minOrderAmount) {
      return res.json({
        success: false,
        error: `Minimum order amount of ₹${coupon.minOrderAmount.toLocaleString('en-IN')} required for ${coupon.code}.`,
      });
    }

    let discountAmount = coupon.discountType === 'PERCENTAGE'
      ? Math.round((serverSubtotal * coupon.discountValue) / 100)
      : coupon.discountValue;

    const effectiveMax = (coupon.maxDiscount === Infinity || coupon.maxDiscount == null)
      ? discountAmount
      : coupon.maxDiscount;
    discountAmount = Math.max(0, Math.min(discountAmount, effectiveMax, serverSubtotal));

    return res.json({
      success: true,
      couponCode: coupon.code,
      subtotalAmount: serverSubtotal,
      discountAmount,
      totalAmount: Math.max(0, serverSubtotal - discountAmount),
      message: `${coupon.code} applied — saving ₹${discountAmount.toLocaleString('en-IN')}.`,
    });
  } catch (err) {
    console.error('[COUPON PREVIEW]', err.message);
    return res.status(500).json({ success: false, error: 'Failed to validate coupon.' });
  }
});

// POST /chat/discover — public read-only AI + DB product discovery for external visitors
router.post('/chat/discover', publicAiLimiter, async (req, res) => {
  try {
    const trimmed = (req.body?.message || '').trim();
    if (!trimmed) {
      return res.status(400).json({ success: false, error: 'Please enter a message or product query.' });
    }

    const msgLower = trimmed.toLowerCase();
    const fast = classifyFastPathIntent(msgLower, trimmed);
    const classified = fast || (await classifyWithGroq(trimmed)).parsed;
    const intentType = classified.intent;

    if (intentType === 'GENERAL_CONVERSATION') {
      return res.json({
        success: true,
        message: 'Welcome to SnapBuy! Ask me to find products (for example, "wireless mouse under ₹1000" or "coffee"), browse categories, or explore available discount codes.',
        items: [],
      });
    }

    if (intentType === 'HELP' || intentType === 'ABOUT_SNAPBUY') {
      return res.json({
        success: true,
        message: 'SnapBuy is an AI-powered conversational commerce platform. You can search products with natural language, filter by budget or category, apply coupons, and sign in to complete checkout with Razorpay.',
        items: [],
      });
    }

    if (intentType === 'LIST_COUPONS' || intentType === 'DISCOUNT_OFFER' || intentType === 'APPLY_COUPON') {
      const coupons = await Coupon.find({ isActive: true }).select('code description minOrderAmount').lean();
      const summary = coupons.length
        ? coupons.map((c) => `${c.code} (${c.description || `Min ₹${c.minOrderAmount}`})`).join(', ')
        : 'No active promotional coupons right now.';
      return res.json({
        success: true,
        message: `Available SnapBuy test coupons: ${summary}. Add items to your cart and sign in to apply them at checkout.`,
        items: [],
      });
    }

    // Search products cleanly using query from AI or deterministic extractor
    const searchQ = (classified.query || trimmed)
      .replace(/^(?:add|buy|get|find|show me|search for|i want|i need|give me|show|order)\s+/i, '')
      .replace(/^(?:\d+|one|two|three|four|five|a|an)\s+/i, '')
      .trim();

    const results = await smartSearch(searchQ, { limit: 8, maxPrice: classified.maxPrice || null });
    if (results.length > 0) {
      return res.json({
        success: true,
        message: `Found ${results.length} matching product${results.length === 1 ? '' : 's'} for "${searchQ}":`,
        items: results.map(serializeProduct),
      });
    }

    const fallback = await getCategoryFallbackProducts(searchQ);
    return res.json({
      success: true,
      isInvalid: true,
      message: `I couldn't find an exact match for "${searchQ}". Here are popular available items in ${fallback.categoryName}:`,
      items: fallback.items.map(serializeProduct),
    });
  } catch (err) {
    console.error('[PUBLIC DISCOVER]', err.message);
    return res.status(500).json({ success: false, error: 'AI discovery is temporarily unavailable. Please browse the catalog below.' });
  }
});

// =============================================================================
// USER PROFILE & SETTINGS ROUTES (Protected)
// =============================================================================

router.get('/user/profile', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.userId).select('-password').lean();
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });

    const [totalOrders, paidOrders, pendingOrders] = await Promise.all([
      Order.countDocuments({ userId: req.user.userId, status: { $nin: ['CART'] } }),
      Order.find({ userId: req.user.userId, status: 'PAID' }).select('totalAmount').lean(),
      Order.countDocuments({ userId: req.user.userId, status: { $in: ['PENDING', 'ORDER_CREATED', 'RETRY_GENERATED'] } }),
    ]);

    return res.json({
      success: true,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        phoneNumber: user.phoneNumber || '',
        phoneVerified: Boolean(user.phoneVerified),
        defaultAddress: user.defaultAddress || '',
        selectedVoice: user.selectedVoice || 'Google UK English Female',
        memberSince: user.createdAt,
        addresses: user.addresses || [],
        voicePreferences: user.voicePreferences || { ttsEnabled: true, sttEnabled: true },
      },
      stats: {
        totalOrders,
        totalSpent: paidOrders.reduce((s, o) => s + o.totalAmount, 0),
        pendingOrders,
        paidCount: paidOrders.length,
      },
    });
  } catch (err) {
    console.error('[PROFILE]', err.message);
    return res.status(500).json({ success: false, error: 'Failed to fetch profile' });
  }
});

router.put('/user/voice-settings', auth, async (req, res) => {
  try {
    const { ttsEnabled, sttEnabled, selectedVoice } = req.body;
    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });

    if (ttsEnabled !== undefined || sttEnabled !== undefined) {
      user.voicePreferences = {
        ttsEnabled: ttsEnabled !== undefined ? Boolean(ttsEnabled) : user.voicePreferences?.ttsEnabled,
        sttEnabled: sttEnabled !== undefined ? Boolean(sttEnabled) : user.voicePreferences?.sttEnabled,
      };
    }
    if (selectedVoice !== undefined) {
      user.selectedVoice = String(selectedVoice).trim();
    }
    await user.save();
    return res.json({ success: true, voicePreferences: user.voicePreferences, selectedVoice: user.selectedVoice });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Failed to update voice settings' });
  }
});

router.put('/user/change-password', auth, async (req, res) => {
  try {
    const { oldPassword, newPassword } = req.body;
    if (!oldPassword || !newPassword || newPassword.length < 6) {
      return res.status(400).json({ success: false, error: 'New password must be at least 6 characters.' });
    }
    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });

    const isValid = await bcrypt.compare(oldPassword, user.password);
    if (!isValid) return res.status(400).json({ success: false, error: 'Incorrect old password' });

    user.password = await bcrypt.hash(newPassword, 12);
    await user.save();
    return res.json({ success: true, message: 'Password changed successfully' });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Failed to change password' });
  }
});

router.post('/user/addresses', auth, async (req, res) => {
  try {
    const { label, address, isDefault } = req.body;
    if (!label?.trim() || !address?.trim()) {
      return res.status(400).json({ success: false, error: 'Label and address are required.' });
    }
    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });

    if (isDefault) {
      user.addresses.forEach((a) => { a.isDefault = false; });
      user.defaultAddress = address.trim();
    }
    user.addresses.push({ label: label.trim(), address: address.trim(), isDefault: Boolean(isDefault) });
    await user.save();
    return res.json({ success: true, addresses: user.addresses, defaultAddress: user.defaultAddress });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Failed to add address' });
  }
});

router.put('/user/addresses/:id/default', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });

    let newDefault = '';
    user.addresses.forEach((a) => {
      if (a._id.toString() === req.params.id) {
        a.isDefault = true;
        newDefault = a.address;
      } else {
        a.isDefault = false;
      }
    });

    if (newDefault) user.defaultAddress = newDefault;
    await user.save();
    return res.json({ success: true, addresses: user.addresses, defaultAddress: user.defaultAddress });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Failed to set default address' });
  }
});

router.patch('/user/address', auth, async (req, res) => {
  try {
    const { address } = req.body;
    if (!address?.trim()) return res.status(400).json({ success: false, error: 'Address is required' });
    await User.findByIdAndUpdate(req.user.userId, { defaultAddress: address.trim() });
    return res.json({ success: true, message: 'Address saved to profile' });
  } catch (err) {
    console.error('[ADDRESS]', err.message);
    return res.status(500).json({ success: false, error: 'Failed to save address' });
  }
});

// =============================================================================
// CART & COUPON ROUTES (Protected)
// =============================================================================

router.get('/cart', auth, async (req, res) => {
  try {
    const cart = await Order.findOne({ userId: req.user.userId, status: 'CART' }).lean();
    return res.json({ success: true, cart: cart ? cartSummary(cart) : null });
  } catch (err) {
    console.error('[GET CART]', err.message);
    return res.status(500).json({ success: false, error: 'Failed to fetch cart' });
  }
});

router.post('/cart/add', auth, async (req, res) => {
  try {
    const { productName, qty = 1 } = req.body;
    if (!productName?.trim()) return res.status(400).json({ success: false, error: 'Product name required' });

    const allProducts = await Product.find({ isActive: true }).lean();
    const product = matchProduct(productName, allProducts);
    if (!product) {
      const suggestions = allProducts.slice(0, 6).map((p) => p.name);
      return res.json({ success: false, isInvalid: true, message: `"${productName}" is not available.`, suggestions });
    }

    const safeQty = Math.max(1, parseInt(qty, 10) || 1);
    const userId = req.user.userId;
    const userDoc = await User.findById(userId).select('defaultAddress').lean();
    const savedAddr = userDoc?.defaultAddress?.trim() || '';

    let cart = await Order.findOne({ userId, status: 'CART' });
    if (!cart) {
      cart = new Order({
        userId,
        items: [],
        subtotalAmount: 0,
        discountAmount: 0,
        totalAmount: 0,
        address: savedAddr || 'Address Pending',
        status: 'CART',
      });
    }

    const existing = cart.items.find((i) => i.name.toLowerCase() === product.name.toLowerCase());
    if (existing) existing.qty += safeQty;
    else cart.items.push({ name: product.name, qty: safeQty, price: product.price });

    const discount = await reapplyCoupon(cart, userId);
    cart.recalculate(discount);
    await cart.save();

    await audit(userId, 'CART_ADD', 'SUCCESS', `${safeQty}x ${product.name}`, `Total: ₹${cart.totalAmount}`, { cartId: cart._id });
    return res.json({ success: true, message: `Added ${safeQty} × ${product.name} to your cart.`, cart: cartSummary(cart) });
  } catch (err) {
    console.error('[CART ADD]', err.message);
    return res.status(500).json({ success: false, error: 'Failed to add to cart' });
  }
});

router.post('/cart/update', auth, async (req, res) => {
  try {
    const { productName, qty } = req.body;
    if (!productName?.trim()) return res.status(400).json({ success: false, error: 'productName required' });

    const userId = req.user.userId;
    const cart = await Order.findOne({ userId, status: 'CART' });
    if (!cart) return res.status(404).json({ success: false, error: 'No active cart' });

    const item = cart.items.find((i) => i.name.toLowerCase().includes(productName.toLowerCase()));
    if (!item) return res.status(404).json({ success: false, error: `${productName} not found in cart` });

    if (qty === 0 || qty === null) {
      cart.items = cart.items.filter((i) => i !== item);
    } else {
      item.qty = Math.max(1, parseInt(qty, 10) || 1);
    }

    if (cart.items.length === 0) {
      await Order.findByIdAndDelete(cart._id);
      await audit(userId, 'ORDER_EDITED', 'INFO', `Removed ${item.name}`, 'Cart emptied', {});
      return res.json({ success: true, message: 'Cart is now empty.', cart: null });
    }

    const discount = await reapplyCoupon(cart, userId);
    cart.recalculate(discount);
    await cart.save();

    await audit(userId, 'ORDER_EDITED', 'SUCCESS', `${item.name} -> qty ${qty}`, `Total: ₹${cart.totalAmount}`, { cartId: cart._id });
    return res.json({ success: true, cart: cartSummary(cart) });
  } catch (err) {
    console.error('[CART UPDATE]', err.message);
    return res.status(500).json({ success: false, error: 'Failed to update cart' });
  }
});

router.post('/coupon/apply', auth, async (req, res) => {
  try {
    const { couponCode } = req.body;
    if (!couponCode?.trim()) return res.status(400).json({ success: false, error: 'Coupon code is required' });

    const userId = req.user.userId;
    const cart = await Order.findOne({ userId, status: 'CART' });
    if (!cart || cart.items.length === 0) {
      return res.status(400).json({ success: false, error: 'Your cart is empty. Add items before applying a coupon.' });
    }

    const coupon = await Coupon.findOne({ code: couponCode.toUpperCase().trim() });
    if (!coupon) {
      return res.json({ success: false, error: 'Invalid coupon code. Please check and try again.' });
    }

    const subtotal = cart.items.reduce((s, i) => s + i.price * i.qty, 0);
    const result = coupon.check(userId, subtotal);

    if (!result.valid) {
      return res.json({ success: false, error: result.reason });
    }

    cart.couponCode = coupon.code;
    cart.discountAmount = result.discountAmount;
    cart.recalculate(result.discountAmount);
    await cart.save();

    await audit(userId, 'COUPON_APPLIED', 'SUCCESS', couponCode, `Discount: ₹${result.discountAmount}`, { cartId: cart._id });

    return res.json({
      success: true,
      message: `Coupon applied! You save ₹${result.discountAmount.toLocaleString('en-IN')}.`,
      couponCode: coupon.code,
      discountAmount: result.discountAmount,
      cart: cartSummary(cart),
    });
  } catch (err) {
    console.error('[COUPON APPLY]', err.message);
    return res.status(500).json({ success: false, error: 'Failed to apply coupon' });
  }
});

router.delete('/coupon/remove', auth, async (req, res) => {
  try {
    const userId = req.user.userId;
    const cart = await Order.findOne({ userId, status: 'CART' });
    if (!cart) return res.status(404).json({ success: false, error: 'No active cart' });

    cart.couponCode = '';
    cart.discountAmount = 0;
    cart.recalculate(0);
    await cart.save();

    return res.json({ success: true, message: 'Coupon removed.', cart: cartSummary(cart) });
  } catch (err) {
    console.error('[COUPON REMOVE]', err.message);
    return res.status(500).json({ success: false, error: 'Failed to remove coupon' });
  }
});

// =============================================================================
// ORDER FINALIZE & RAZORPAY CHECKOUT
// =============================================================================

function canonicalItemsKey(items = []) {
  return items
    .map((i) => `${String(i.name).trim().toLowerCase()}:${i.qty}:${i.price}`)
    .sort()
    .join('|');
}

router.post('/cart/finalize', auth, async (req, res) => {
  try {
    const userId = req.user.userId;
    const cart = await Order.findOne({ userId, status: 'CART' });
    if (!cart || cart.items.length === 0) {
      return res.status(400).json({ success: false, error: 'No active cart found' });
    }

    // Resolve address
    let address = (cart.address && cart.address !== 'Address Pending') ? cart.address : '';
    if (!address) {
      const user = await User.findById(userId).select('defaultAddress').lean();
      address = user?.defaultAddress?.trim() || '';
    }
    if (!address) {
      return res.status(400).json({
        addressRequired: true,
        error: 'Delivery address is required.',
        pendingItems: cart.items,
      });
    }

    // Re-validate coupon server-side to prevent stale values
    let discountAmount = 0;
    if (cart.couponCode) {
      const coupon = await Coupon.findOne({ code: cart.couponCode, isActive: true });
      if (coupon) {
        const subtotal = cart.items.reduce((s, i) => s + i.price * i.qty, 0);
        const result = coupon.check(userId, subtotal);
        if (result.valid) discountAmount = result.discountAmount;
        else cart.couponCode = '';
      } else {
        cart.couponCode = '';
      }
    }

    cart.address = address;
    cart.recalculate(discountAmount);

    // Idempotency: reuse ORDER_CREATED ONLY if items, totalAmount, coupon, and address all match
    const recentCreated = await Order.findOne({
      userId,
      status: 'ORDER_CREATED',
      totalAmount: cart.totalAmount,
      address,
      couponCode: cart.couponCode || '',
    }).sort({ createdAt: -1 });

    if (recentCreated?.razorpayOrderId && canonicalItemsKey(recentCreated.items) === canonicalItemsKey(cart.items)) {
      await Order.findByIdAndDelete(cart._id);
      return res.json({
        success: true,
        orderId: recentCreated._id.toString(),
        razorpayOrderId: recentCreated.razorpayOrderId,
        totalAmount: recentCreated.totalAmount,
        subtotalAmount: recentCreated.subtotalAmount,
        discountAmount: recentCreated.discountAmount,
        couponCode: recentCreated.couponCode,
        address: recentCreated.address,
        items: recentCreated.items,
        reused: true,
      });
    }

    const payableAmount = Math.max(1, cart.totalAmount); // Razorpay minimum ₹1
    let rzpOrder;
    try {
      rzpOrder = await razorpay.orders.create({
        amount: payableAmount * 100,
        currency: 'INR',
        receipt: cart._id.toString().slice(-12),
        notes: {
          orderId: cart._id.toString(),
          userId: String(userId),
          coupon: cart.couponCode || 'none',
        },
      });
    } catch (rzpErr) {
      const msg = rzpErr?.error?.description || rzpErr?.message || 'Payment gateway error';
      console.error('[RAZORPAY CREATE]', msg);
      await audit(userId, 'PAYMENT_INITIATED', 'FAILURE', `Order ${cart._id}`, msg, { orderId: cart._id });
      return res.status(502).json({
        success: false,
        error: 'Payment service could not initialize this transaction. Please try again or contact support.',
      });
    }

    cart.status = 'ORDER_CREATED';
    cart.razorpayOrderId = rzpOrder.id;
    await cart.save();

    await audit(
      userId,
      'ORDER_CREATED',
      'SUCCESS',
      `Items: ${cart.items.map((i) => `${i.qty}x${i.name}`).join(', ')}`,
      `orderId=${cart._id} rzp=${rzpOrder.id} total=₹${cart.totalAmount} discount=₹${discountAmount}`,
      { orderId: cart._id, address, total: cart.totalAmount, discount: discountAmount }
    );

    return res.json({
      success: true,
      orderId: cart._id.toString(),
      razorpayOrderId: rzpOrder.id,
      totalAmount: cart.totalAmount,
      subtotalAmount: cart.subtotalAmount,
      discountAmount: cart.discountAmount,
      couponCode: cart.couponCode,
      deliveryCharge: cart.deliveryCharge || 0,
      address: cart.address,
      items: cart.items,
    });
  } catch (err) {
    console.error('[FINALIZE CART]', err.message);
    return res.status(500).json({ success: false, error: 'Failed to finalize cart' });
  }
});

// =============================================================================
// AUTHENTICATED AI CHAT LOGIC (Shared between POST /chat and POST /chat/stream)
// =============================================================================

async function processAuthenticatedChat({ userId, message, isAddress, pendingItems }) {
  const trimmed = message.trim();
  const msgLower = trimmed.toLowerCase();

  await audit(userId, 'CHAT_INPUT', 'INFO', trimmed, '', {});

  // 1. Explicit 2-step address collection
  if (isAddress && Array.isArray(pendingItems) && pendingItems.length > 0) {
    let cart = await Order.findOne({ userId, status: 'CART' });
    if (!cart) {
      cart = new Order({
        userId,
        items: pendingItems.map((i) => ({ name: i.name, qty: i.qty, price: i.price })),
        subtotalAmount: 0,
        discountAmount: 0,
        totalAmount: 0,
        status: 'CART',
      });
    }
    cart.address = trimmed;
    const discount = cart.couponCode ? await reapplyCoupon(cart, userId) : 0;
    cart.recalculate(discount);
    await cart.save();
    await User.findByIdAndUpdate(userId, { defaultAddress: trimmed });
    await audit(userId, 'ADDRESS_SAVED', 'SUCCESS', trimmed, 'Updated cart and defaultAddress', { cartId: cart._id });

    return {
      success: true,
      message: `Address updated to ${trimmed}. Your cart total is ₹${cart.totalAmount.toLocaleString('en-IN')}. Would you like to add anything else, or shall we proceed to checkout?`,
      parsed: { items: cart.items, address: trimmed },
      showCheckout: true,
      cart: cartSummary(cart),
    };
  }

  // 2. Load active cart & user profile
  let cart = await Order.findOne({ userId, status: 'CART' });

  // 3. Intent classification (Deterministic Fast-Path FIRST, then Groq AI + fallback)
  let intent = classifyFastPathIntent(msgLower, trimmed);
  let intentSource = 'pattern';

  if (!intent) {
    const classified = await classifyWithGroq(trimmed);
    intent = classified.parsed;
    intentSource = classified.source;
  }

  const intentType = intent.intent;
  await audit(userId, 'INTENT_PARSED', 'INFO', trimmed, `${intentType} (${intentSource})`, {});

  // 4. Intent handlers
  if (intentType === 'GENERAL_CONVERSATION') {
    if (intent.subtype === 'pleasantry' || /how are you/i.test(msgLower)) {
      return { success: true, message: "I'm doing well, thank you for asking! What would you like to buy today?" };
    }
    if (intent.subtype === 'thanks' || /thank/i.test(msgLower)) {
      return { success: true, message: "You're welcome! Let me know if you need anything else or are ready to check out." };
    }
    return {
      success: true,
      message: 'Hello! Tell me what you would like to buy — I can search products, manage your cart, apply coupons, and guide you through checkout.',
    };
  }

  if (intentType === 'ABOUT_SNAPBUY') {
    return {
      success: true,
      message: 'SnapBuy — Everything you need. It is an AI-powered conversational commerce platform designed to help you discover products, manage your cart, apply offers, and check out seamlessly with Razorpay.',
    };
  }

  if (intentType === 'HELP') {
    return {
      success: true,
      message: 'I can help you search for products, add or update items in your cart, save your delivery address, apply discount coupons, track recent orders, and complete checkout.',
    };
  }

  if (intentType === 'ADDRESS_UPDATE' || intentType === 'DELIVERY' || intentType === 'DELIVERY_ADDRESS') {
    const addr = intent.address || extractAddressFromMessage(trimmed);
    if (addr) {
      const userDoc = await User.findByIdAndUpdate(userId, { defaultAddress: addr }, { new: true });
      if (!cart) {
        cart = new Order({
          userId,
          items: [],
          subtotalAmount: 0,
          discountAmount: 0,
          totalAmount: 0,
          address: addr,
          status: 'CART',
        });
      } else {
        cart.address = addr;
      }
      const discount = cart.couponCode ? await reapplyCoupon(cart, userId) : 0;
      cart.recalculate(discount);
      await cart.save();
      await audit(userId, 'ADDRESS_SAVED', 'SUCCESS', trimmed, `Address: ${addr}`, { cartId: cart._id, userId: userDoc?._id });

      const statusMsg = cart.items.length > 0
        ? `Address updated to ${addr}. Your cart is ready (₹${cart.totalAmount.toLocaleString('en-IN')}). Would you like to add anything else, or shall we proceed to checkout?`
        : `Address updated to ${addr} and saved to your profile. What would you like to add to your cart?`;

      return {
        success: true,
        message: statusMsg,
        cart: cart.items.length > 0 ? cartSummary(cart) : null,
      };
    }
    return {
      success: true,
      message: 'Please provide your delivery address (for example: "My delivery address is 12 MG Road, Bangalore").',
    };
  }

  if (intentType === 'APPLY_COUPON') {
    const code = (intent.couponCode || '').toUpperCase().trim();
    if (!code) {
      return { success: true, message: 'Please specify a coupon code, for example "Apply WELCOME10".' };
    }
    if (!cart || cart.items.length === 0) {
      return { success: true, message: `Your cart is empty. Add items before applying coupon ${code}.` };
    }
    const coupon = await Coupon.findOne({ code });
    if (!coupon) {
      return { success: true, message: `Invalid coupon code "${code}". Please check the code and try again.` };
    }
    const subtotal = cart.items.reduce((s, i) => s + i.price * i.qty, 0);
    const check = coupon.check(userId, subtotal);
    if (!check.valid) {
      return { success: true, message: check.reason, cart: cartSummary(cart) };
    }

    cart.couponCode = coupon.code;
    cart.discountAmount = check.discountAmount;
    cart.recalculate(check.discountAmount);
    await cart.save();
    await audit(userId, 'COUPON_APPLIED', 'SUCCESS', code, `Discount ₹${check.discountAmount}`, { cartId: cart._id });

    return {
      success: true,
      message: `Applied coupon ${coupon.code}! You saved ₹${check.discountAmount.toLocaleString('en-IN')}. Your updated total is ₹${cart.totalAmount.toLocaleString('en-IN')}. Would you like to proceed to checkout?`,
      showCheckout: Boolean(cart.address && cart.address !== 'Address Pending'),
      cart: cartSummary(cart),
    };
  }

  if (intentType === 'REMOVE_COUPON') {
    if (!cart || !cart.couponCode) {
      return { success: true, message: 'No coupon is currently applied to your cart.' };
    }
    const removedCode = cart.couponCode;
    cart.couponCode = '';
    cart.discountAmount = 0;
    cart.recalculate(0);
    await cart.save();
    return {
      success: true,
      message: `Removed coupon ${removedCode}. Your cart total is ₹${cart.totalAmount.toLocaleString('en-IN')}.`,
      cart: cartSummary(cart),
    };
  }

  if (intentType === 'LIST_COUPONS' || intentType === 'DISCOUNT_OFFER') {
    const coupons = await Coupon.find({ isActive: true }).select('code description minOrderAmount').lean();
    if (!coupons.length) {
      return { success: true, message: 'There are no active promotional coupons available at the moment.' };
    }
    const lines = coupons.map((c) => `• ${c.code}: ${c.description || `Valid on orders above ₹${c.minOrderAmount}`}`).join('\n');
    return {
      success: true,
      message: `Here are the available development test coupons:\n${lines}\n\nSay "Apply WELCOME10" or enter a code in your order summary.`,
    };
  }

  if (intentType === 'PAYMENT') {
    if (!cart || cart.items.length === 0) {
      return { success: true, message: 'Your cart is empty. Add something to your cart before proceeding to payment.' };
    }
    if (!cart.address || cart.address === 'Address Pending') {
      return {
        success: true,
        message: 'Delivery address is required before payment. Please type your delivery address below.',
        addressRequired: true,
        pendingItems: cart.items,
        cart: cartSummary(cart),
      };
    }
    return {
      success: true,
      message: `Your cart total is ₹${cart.totalAmount.toLocaleString('en-IN')}. Click Pay Now below to complete your payment.`,
      showCheckout: true,
      cart: cartSummary(cart),
    };
  }

  if (intentType === 'ORDER_STATUS') {
    const orders = await Order.find({ userId, status: { $nin: ['CART'] } }).sort({ createdAt: -1 }).limit(1).lean();
    if (!orders.length) {
      return { success: true, message: 'You have not placed any orders yet. Tell me what you would like to buy to get started.' };
    }
    const latest = orders[0];
    const statusText = (latest.trackingStatus || latest.status).toLowerCase().replace(/_/g, ' ');
    return {
      success: true,
      message: `Your most recent order #${latest._id.toString().slice(-8).toUpperCase()} (₹${latest.totalAmount.toLocaleString('en-IN')}) is currently ${statusText}. Delivery address: ${latest.address || 'Not specified'}.`,
      orderData: latest,
    };
  }

  if (intentType === 'VIEW_CART') {
    if (!cart || cart.items.length === 0) {
      return { success: true, message: 'Your cart is empty. What would you like to buy?' };
    }
    const summary = cart.items.map((i) => `${i.qty} × ${i.name} — ₹${(i.price * i.qty).toLocaleString('en-IN')}`).join('\n');
    return {
      success: true,
      message: `Here is your current cart:\n${summary}\n\nTotal: ₹${cart.totalAmount.toLocaleString('en-IN')}`,
      showCheckout: Boolean(cart.address && cart.address !== 'Address Pending'),
      cart: cartSummary(cart),
    };
  }

  if (intentType === 'CLEAR_CART') {
    if (cart) await Order.findByIdAndDelete(cart._id);
    return { success: true, message: 'Your cart has been cleared. What would you like to shop for next?', cart: null };
  }

  if (intentType === 'CHECKOUT') {
    if (!cart || cart.items.length === 0) {
      return { success: true, message: 'Your cart is empty. Tell me what you would like to buy before checking out.' };
    }
    if (!cart.address || cart.address === 'Address Pending') {
      const userDoc = await User.findById(userId).select('defaultAddress').lean();
      if (userDoc?.defaultAddress?.trim()) {
        cart.address = userDoc.defaultAddress.trim();
        await cart.save();
      } else {
        return {
          success: true,
          message: `Your cart total is ₹${cart.totalAmount.toLocaleString('en-IN')}. Please provide your delivery address below to proceed to payment.`,
          addressRequired: true,
          pendingItems: cart.items,
          cart: cartSummary(cart),
        };
      }
    }
    return {
      success: true,
      message: `Your order is ready for checkout at ₹${cart.totalAmount.toLocaleString('en-IN')}. Review your summary below and click Pay Now.`,
      showCheckout: true,
      cart: cartSummary(cart),
    };
  }

  // 5. Product Search / Add / Update / Remove
  if (['ADD_TO_CART', 'REMOVE_FROM_CART', 'UPDATE_QUANTITY', 'PRODUCT_SEARCH'].includes(intentType)) {
    // Handle "make it 3" when no specific product name was provided
    if (intentType === 'UPDATE_QUANTITY' && !intent.query && cart && cart.items.length > 0) {
      const targetItem = cart.items[cart.items.length - 1];
      const nextQty = Math.max(1, parseInt(intent.quantity, 10) || 1);
      targetItem.qty = nextQty;
      const discount = cart.couponCode ? await reapplyCoupon(cart, userId) : 0;
      cart.recalculate(discount);
      await cart.save();
      await audit(userId, 'ORDER_EDITED', 'SUCCESS', trimmed, `Updated ${targetItem.name} to ${nextQty}`, { cartId: cart._id });
      return {
        success: true,
        message: `Updated ${targetItem.name} quantity to ${nextQty}. Your cart total is ₹${cart.totalAmount.toLocaleString('en-IN')}. Would you like to add anything else, or proceed to checkout?`,
        showCheckout: Boolean(cart.address && cart.address !== 'Address Pending'),
        cart: cartSummary(cart),
      };
    }

    const q = (intent.query || trimmed)
      .replace(/^(?:add|buy|order|get|find|show me|search for|i want|i need|give me|show)\s+/i, '')
      .replace(/^(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|a|an)\s+/i, '')
      .trim();

    // Handle REMOVE_FROM_CART directly against current cart items first
    if (intentType === 'REMOVE_FROM_CART') {
      if (!cart || cart.items.length === 0) {
        return { success: true, message: 'Your cart is already empty.' };
      }
      const inCart = cart.items.find((i) => i.name.toLowerCase().includes(q.toLowerCase()));
      if (!inCart) {
        return { success: true, message: `I couldn't find "${q}" in your current cart.` };
      }
      cart.items = cart.items.filter((i) => i !== inCart);
      if (cart.items.length === 0) {
        await Order.findByIdAndDelete(cart._id);
        return { success: true, message: `Removed ${inCart.name}. Your cart is now empty.`, cart: null };
      }
      const discount = cart.couponCode ? await reapplyCoupon(cart, userId) : 0;
      cart.recalculate(discount);
      await cart.save();
      return {
        success: true,
        message: `Removed ${inCart.name} from your cart. Your updated total is ₹${cart.totalAmount.toLocaleString('en-IN')}. Would you like to add anything else, or proceed to checkout?`,
        cart: cartSummary(cart),
      };
    }

    // Handle UPDATE_QUANTITY against cart items first
    if (intentType === 'UPDATE_QUANTITY' && cart && cart.items.length > 0) {
      const inCart = cart.items.find((i) => i.name.toLowerCase().includes(q.toLowerCase()));
      if (inCart) {
        const newQty = Math.max(1, parseInt(intent.quantity, 10) || 1);
        inCart.qty = newQty;
        const discount = cart.couponCode ? await reapplyCoupon(cart, userId) : 0;
        cart.recalculate(discount);
        await cart.save();
        await audit(userId, 'ORDER_EDITED', 'SUCCESS', trimmed, `Updated ${inCart.name} to ${newQty}`, { cartId: cart._id });
        return {
          success: true,
          message: `Updated ${inCart.name} to ${newQty}. Your total is ₹${cart.totalAmount.toLocaleString('en-IN')}. Would you like to add anything else, or proceed to checkout?`,
          showCheckout: Boolean(cart.address && cart.address !== 'Address Pending'),
          cart: cartSummary(cart),
        };
      }
    }

    const results = await smartSearch(q, { limit: 12, maxPrice: intent.maxPrice || null });

    if (results.length === 0) {
      const fallback = await getCategoryFallbackProducts(q);
      const altNames = fallback.items.slice(0, 3).map((p) => p.name);
      await audit(userId, 'RECOVERY_SUGGESTED', 'INFO', q, `Suggested: ${altNames.join(', ')}`, {});
      return {
        success: true,
        isInvalid: true,
        message: `I'm sorry, we don't have "${q}" available right now. Would you like to try ${altNames.join(', ')} instead?`,
        alternatives: altNames,
        items: fallback.items.map(serializeProduct),
        intentType: 'PRODUCT_SEARCH',
      };
    }

    if (intentType === 'PRODUCT_SEARCH') {
      return {
        success: true,
        message: results.length === 1
          ? `Here is what I found for "${q}":`
          : `Found ${results.length} products matching "${q}":`,
        items: results.map(serializeProduct),
        intentType: 'PRODUCT_SEARCH',
      };
    }

    // ADD_TO_CART (or UPDATE_QUANTITY for item not yet in cart)
    const matchedProduct = results[0];
    const userDoc = await User.findById(userId).select('defaultAddress').lean();
    if (!cart) {
      cart = new Order({
        userId,
        items: [],
        subtotalAmount: 0,
        discountAmount: 0,
        totalAmount: 0,
        address: userDoc?.defaultAddress?.trim() || 'Address Pending',
        status: 'CART',
      });
    } else if ((!cart.address || cart.address === 'Address Pending') && userDoc?.defaultAddress?.trim()) {
      cart.address = userDoc.defaultAddress.trim();
    }

    const qtyToAdd = Math.max(1, parseInt(intent.quantity, 10) || 1);
    const existingItem = cart.items.find((i) => i.name.toLowerCase() === matchedProduct.name.toLowerCase());
    if (intentType === 'UPDATE_QUANTITY') {
      if (existingItem) existingItem.qty = qtyToAdd;
      else cart.items.push({ name: matchedProduct.name, qty: qtyToAdd, price: matchedProduct.price });
    } else {
      if (existingItem) existingItem.qty += qtyToAdd;
      else cart.items.push({ name: matchedProduct.name, qty: qtyToAdd, price: matchedProduct.price });
    }

    const discount = cart.couponCode ? await reapplyCoupon(cart, userId) : 0;
    cart.recalculate(discount);
    await cart.save();

    await audit(userId, 'PRODUCT_MATCHED', 'SUCCESS', trimmed, `Matched ${matchedProduct.name} x${qtyToAdd}`, {
      cartId: cart._id,
      total: cart.totalAmount,
    });

    // Contextual recommendation from actual catalog
    const complementary = await Product.find(
      { isActive: true, name: { $ne: matchedProduct.name }, category: { $in: ['Electronics', 'Student Essentials', 'Office & Work', 'Coffee & Tea'] } },
      'name'
    ).limit(2).lean();
    const recText = complementary.length >= 2
      ? `Would you like to add ${complementary[0].name} or ${complementary[1].name}, or shall we proceed to checkout?`
      : 'Would you like to add anything else, or shall we proceed to checkout?';

    return {
      success: true,
      message: `Added ${qtyToAdd} × ${matchedProduct.name} to your cart. Your total is ₹${cart.totalAmount.toLocaleString('en-IN')}. ${recText}`,
      cart: cartSummary(cart),
      aiLogic: {
        parsedItems: [{ name: matchedProduct.name, qty: qtyToAdd }],
        addressSource: cart.address && cart.address !== 'Address Pending' ? 'profile' : 'not_provided',
        intentSource,
        confidence: intentSource === 'ai' ? 92 : 95,
        recommendedAction: cart.address && cart.address !== 'Address Pending' ? 'Add more or checkout' : 'Collect address on checkout',
      },
    };
  }

  return {
    success: true,
    message: 'I can help you find products, update your cart, apply available coupons, or complete your order. What would you like to do next?',
  };
}

router.post('/chat', auth, async (req, res) => {
  try {
    const { message, isAddress, pendingItems } = req.body;
    if (!message?.trim()) {
      return res.status(400).json({ success: false, error: 'Message is required' });
    }
    const payload = await processAuthenticatedChat({
      userId: req.user.userId,
      message,
      isAddress,
      pendingItems,
    });
    return res.json(payload);
  } catch (err) {
    console.error('[CHAT] Error:', err.message);
    return res.status(500).json({ success: false, error: 'Unable to process your request right now. Please try again.' });
  }
});

// POST /chat/stream — Server-Sent Events streaming endpoint
router.post('/chat/stream', auth, async (req, res) => {
  const { message, isAddress, pendingItems } = req.body;
  if (!message?.trim()) {
    return res.status(400).json({ success: false, error: 'Message is required' });
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');

  try {
    const payload = await processAuthenticatedChat({
      userId: req.user.userId,
      message,
      isAddress,
      pendingItems,
    });

    const words = String(payload.message || '').split(/(\s+)/);
    for (const token of words) {
      res.write(`data: ${JSON.stringify({ chunk: token })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ done: true, payload })}\n\n`);
    return res.end();
  } catch (err) {
    console.error('[CHAT STREAM] Error:', err.message);
    res.write(`data: ${JSON.stringify({ error: 'Unable to process your request right now.' })}\n\n`);
    return res.end();
  }
});

// =============================================================================
// PAYMENT VERIFICATION, RETRY, CANCEL, ORDERS & WEBHOOK
// =============================================================================

function buildReceipt(order, paymentId) {
  return {
    orderId: order._id.toString(),
    razorpayPaymentId: paymentId || order.razorpayPaymentId,
    items: order.items,
    subtotalAmount: order.subtotalAmount || order.totalAmount,
    discountAmount: order.discountAmount || 0,
    couponCode: order.couponCode || '',
    deliveryCharge: order.deliveryCharge || 0,
    totalAmount: order.totalAmount,
    address: order.address,
    paidAt: order.updatedAt ? order.updatedAt.toISOString() : new Date().toISOString(),
  };
}

router.post('/verify-payment', auth, async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, error: 'Missing payment parameters' });
    }

    const expected = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    if (expected !== razorpay_signature) {
      await audit(req.user.userId, 'PAYMENT_CAPTURED', 'FAILURE', razorpay_payment_id, 'Signature mismatch', {});
      return res.status(400).json({ success: false, error: 'Invalid payment signature' });
    }

    const order = (await Order.findOne({ razorpayOrderId: razorpay_order_id }))
      || (req.body.orderId && mongoose.Types.ObjectId.isValid(req.body.orderId) ? await Order.findById(req.body.orderId) : null);

    if (!order) return res.status(404).json({ success: false, error: 'Order not found' });
    if (order.userId.toString() !== req.user.userId) {
      return res.status(403).json({ success: false, error: 'Unauthorized order verification' });
    }

    if (order.status === 'PAID') {
      return res.json({
        success: true,
        message: 'Payment already recorded.',
        duplicate: true,
        receipt: buildReceipt(order, razorpay_payment_id),
      });
    }

    order.razorpayPaymentId = razorpay_payment_id;
    order.status = 'PAID';
    order.trackingStatus = order.trackingStatus || 'PLACED';
    if (!order.trackingUpdates || order.trackingUpdates.length === 0) {
      order.trackingUpdates = [{ status: 'PLACED', description: 'Order confirmed and payment verified.' }];
    }
    order.updatedAt = new Date();
    await order.save();

    if (order.couponCode) {
      try {
        await Coupon.findOneAndUpdate(
          { code: order.couponCode },
          {
            $inc: { usedCount: 1 },
            $push: { usedBy: { userId: order.userId, usedAt: new Date() } },
          }
        );
      } catch (e) {
        console.warn('[COUPON USAGE] update failed (non-fatal):', e.message);
      }
    }

    await audit(
      order.userId,
      'PAYMENT_CAPTURED',
      'SUCCESS',
      razorpay_payment_id,
      `Order ${order._id} paid ₹${order.totalAmount}`,
      { orderId: order._id, total: order.totalAmount, coupon: order.couponCode }
    );

    return res.json({
      success: true,
      message: 'Payment verified.',
      receipt: buildReceipt(order, razorpay_payment_id),
    });
  } catch (err) {
    console.error('[VERIFY]', err.message);
    return res.status(500).json({ success: false, error: 'Payment verification failed' });
  }
});

router.post('/retry-payment', auth, async (req, res) => {
  try {
    const { orderId } = req.body;
    if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ success: false, error: 'Valid orderId required' });
    }

    const order = await Order.findById(orderId);
    if (!order) return res.status(404).json({ success: false, error: 'Order not found' });
    if (order.userId.toString() !== req.user.userId) return res.status(403).json({ success: false, error: 'Unauthorized' });
    if (order.status === 'PAID') return res.status(400).json({ success: false, error: 'This order is already paid.' });
    if (order.status === 'CANCELLED') return res.status(400).json({ success: false, error: 'This order has been cancelled.' });
    if ((order.retryCount || 0) >= 3) {
      return res.status(400).json({ success: false, error: 'Maximum retry attempts (3) reached.', maxRetriesReached: true });
    }

    let rzpOrder;
    try {
      rzpOrder = await razorpay.orders.create({
        amount: Math.max(1, order.totalAmount) * 100,
        currency: 'INR',
        receipt: `retry${(order.retryCount || 0) + 1}_${order._id.toString().slice(-8)}`,
        notes: { orderId: order._id.toString(), userId: req.user.userId, retry: 'true' },
      });
    } catch (rzpErr) {
      const msg = rzpErr?.error?.description || rzpErr?.message || 'Payment gateway unavailable';
      await audit(req.user.userId, 'PAYMENT_RETRY', 'FAILURE', orderId, msg, { orderId });
      return res.status(502).json({ success: false, error: 'Could not initialize retry payment. Please try again.' });
    }

    order.razorpayOrderId = rzpOrder.id;
    order.status = 'RETRY_GENERATED';
    order.retryCount = (order.retryCount || 0) + 1;
    order.updatedAt = new Date();
    await order.save();

    await audit(req.user.userId, 'PAYMENT_RETRY', 'SUCCESS', orderId, `Retry #${order.retryCount}: ${rzpOrder.id}`, { orderId });

    return res.json({
      success: true,
      razorpayOrderId: rzpOrder.id,
      amount: order.totalAmount,
      currency: 'INR',
      keyId: process.env.RAZORPAY_KEY_ID,
      retryCount: order.retryCount,
      retriesRemaining: 3 - order.retryCount,
    });
  } catch (err) {
    console.error('[RETRY]', err.message);
    return res.status(500).json({ success: false, error: 'Failed to generate retry payment' });
  }
});

router.post('/orders/:orderId/cancel', auth, async (req, res) => {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ success: false, error: 'Invalid order ID.' });
    }
    const order = await Order.findById(orderId);
    if (!order) return res.status(404).json({ success: false, error: 'Order not found.' });
    if (order.userId.toString() !== req.user.userId) {
      return res.status(403).json({ success: false, error: 'Unauthorized' });
    }
    if (order.status === 'PAID') {
      return res.status(400).json({ success: false, error: 'Paid orders cannot be cancelled here.' });
    }

    order.status = 'CANCELLED';
    order.updatedAt = new Date();
    await order.save();

    await audit(req.user.userId, 'ORDER_CANCELLED', 'INFO', orderId, 'Cancelled by user', { orderId: order._id });
    return res.json({ success: true, message: 'Order cancelled.', order });
  } catch (err) {
    console.error('[CANCEL ORDER]', err.message);
    return res.status(500).json({ success: false, error: 'Failed to cancel order.' });
  }
});

router.get('/orders/me', auth, async (req, res) => {
  try {
    const orders = await Order.find({ userId: req.user.userId, status: { $nin: ['CART'] } }).sort({ createdAt: -1 }).lean();
    return res.json({ success: true, orders });
  } catch (err) {
    console.error('[ORDERS]', err.message);
    return res.status(500).json({ success: false, error: 'Failed to fetch orders' });
  }
});

router.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const sig = req.headers['x-razorpay-signature'];
    const body = req.rawBody || req.body;
    const expected = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(body.toString())
      .digest('hex');

    if (sig !== expected) return res.status(400).json({ error: 'Invalid signature' });
    const event = JSON.parse(body);

    if (event.event === 'payment.captured') {
      const payment = event.payload.payment.entity;
      const order = (await Order.findOne({ razorpayOrderId: payment.order_id }))
        || (payment.notes?.orderId && mongoose.Types.ObjectId.isValid(payment.notes.orderId) ? await Order.findById(payment.notes.orderId) : null);

      if (order && order.status !== 'PAID') {
        order.razorpayPaymentId = payment.id;
        order.status = 'PAID';
        order.trackingStatus = 'PLACED';
        order.trackingUpdates = [{ status: 'PLACED', description: 'Order has been placed successfully.' }];
        order.updatedAt = new Date();
        await order.save();

        if (order.couponCode) {
          await Coupon.findOneAndUpdate(
            { code: order.couponCode },
            { $inc: { usedCount: 1 }, $push: { usedBy: { userId: order.userId, usedAt: new Date() } } }
          );
        }
      }
    }

    if (event.event === 'payment.failed') {
      const payment = event.payload.payment.entity;
      const order = (await Order.findOne({ razorpayOrderId: payment.order_id }))
        || (payment.notes?.orderId && mongoose.Types.ObjectId.isValid(payment.notes.orderId) ? await Order.findById(payment.notes.orderId) : null);

      if (order && order.status !== 'PAID') {
        order.status = 'FAILED';
        order.updatedAt = new Date();
        await order.save();
      }
    }

    return res.json({ success: true });
  } catch (err) {
    console.error('[WEBHOOK]', err.message);
    return res.status(500).json({ error: 'Webhook error' });
  }
});

router.post('/orders/track/:orderId', auth, async (req, res) => {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ success: false, error: 'Invalid order ID' });
    }
    const order = await Order.findOne({ _id: orderId, userId: req.user.userId });
    if (!order) return res.status(404).json({ success: false, error: 'Order not found' });

    return res.json({
      success: true,
      trackingStatus: order.trackingStatus || 'PLACED',
      trackingUpdates: order.trackingUpdates || [],
      deliveryPartner: order.deliveryPartner || 'SnapBuy Express Partner',
      deliveryPhone: order.deliveryPhone || '+91 98765 43210',
      estimatedDelivery: '30-45 minutes',
    });
  } catch (err) {
    console.error('[TRACKING]', err.message);
    return res.status(500).json({ success: false, error: 'Failed to fetch tracking details' });
  }
});

module.exports = router;
