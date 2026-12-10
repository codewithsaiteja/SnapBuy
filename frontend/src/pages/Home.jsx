import React, { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../utils/api';
import { triggerRazorpay } from '../utils/razorpay';
import Navbar from '../components/Navbar';
import OrderSummaryCard from '../components/OrderSummaryCard';
import './Home.css';

const GUEST_CART_KEY = 'snapbuy_guest_cart';
const GUEST_COUPON_KEY = 'snapbuy_guest_coupon';

const AI_QUICK_PROMPTS = [
  'Wireless mouse under 1000',
  'Study essentials notebook',
  'Instant coffee',
  'Available coupons',
];

function readGuestCart() {
  try {
    const parsed = JSON.parse(localStorage.getItem(GUEST_CART_KEY) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export default function Home() {
  const navigate = useNavigate();
  const isAuthed = Boolean(localStorage.getItem('token'));

  // Catalog state
  const [products, setProducts] = useState([]);
  const [categories, setCategories] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [catalogError, setCatalogError] = useState('');

  // Filters
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [activeCategory, setActiveCategory] = useState('All');
  const [maxPrice, setMaxPrice] = useState('');
  const [sortBy, setSortBy] = useState('featured');

  // AI Discovery bar
  const [aiQuery, setAiQuery] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [aiResponse, setAiResponse] = useState(null);

  // Product detail modal
  const [selectedProduct, setSelectedProduct] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // Cart (authenticated server cart + guest localStorage cart)
  const [serverCart, setServerCart] = useState(null);
  const [guestCart, setGuestCart] = useState(readGuestCart);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [cartBusy, setCartBusy] = useState({});
  const [isPaying, setIsPaying] = useState(false);
  const [toast, setToast] = useState(null);

  // Guest coupon preview
  const [guestCouponInput, setGuestCouponInput] = useState('');
  const [guestCouponData, setGuestCouponData] = useState(null);
  const [guestCouponError, setGuestCouponError] = useState('');
  const [guestCouponLoading, setGuestCouponLoading] = useState(false);

  const showToast = useCallback((msg, type = 'info') => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 4000);
  }, []);

  // Debounce catalog search input
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(t);
  }, [searchInput]);

  // Load authenticated cart if logged in
  const refreshServerCart = useCallback(async () => {
    if (!isAuthed) return;
    try {
      const { data } = await api.get('/cart');
      if (data.success) setServerCart(data.cart || null);
    } catch { /* ignore */ }
  }, [isAuthed]);

  useEffect(() => {
    refreshServerCart();
  }, [refreshServerCart]);

  // Persist guest cart
  useEffect(() => {
    localStorage.setItem(GUEST_CART_KEY, JSON.stringify(guestCart));
    if (guestCart.length === 0) {
      setGuestCouponData(null);
      localStorage.removeItem(GUEST_COUPON_KEY);
    }
  }, [guestCart]);

  // Re-validate guest coupon when guest cart changes
  useEffect(() => {
    if (!guestCouponData?.couponCode || guestCart.length === 0) return;
    api.post('/coupon/preview', {
      couponCode: guestCouponData.couponCode,
      items: guestCart,
    })
      .then(({ data }) => {
        if (data.success) {
          setGuestCouponData(data);
          setGuestCouponError('');
        } else {
          setGuestCouponData(null);
          setGuestCouponError(data.error || 'Coupon no longer eligible.');
          localStorage.removeItem(GUEST_COUPON_KEY);
        }
      })
      .catch(() => {});
  }, [guestCart, guestCouponData?.couponCode]);

  // Fetch catalog from backend
  const fetchCatalog = useCallback(async () => {
    setLoading(true);
    setCatalogError('');
    try {
      const params = { page, limit: 16, sort: sortBy };
      if (debouncedQuery) params.q = debouncedQuery;
      if (activeCategory && activeCategory !== 'All') params.category = activeCategory;
      if (maxPrice) params.maxPrice = maxPrice;

      const { data } = await api.get('/products', { params });
      setProducts(data.products || []);
      setTotal(data.total || 0);
      setTotalPages(data.totalPages || 1);
      if (Array.isArray(data.categories) && data.categories.length > 0) {
        setCategories(data.categories);
      }
    } catch (err) {
      setCatalogError(err.userMessage || 'Unable to load catalog right now.');
    } finally {
      setLoading(false);
    }
  }, [page, sortBy, debouncedQuery, activeCategory, maxPrice]);

  useEffect(() => {
    fetchCatalog();
  }, [fetchCatalog]);

  // AI public discovery submit
  const runAiDiscovery = async (queryText) => {
    const q = (queryText || aiQuery).trim();
    if (!q || aiLoading) return;
    setAiQuery(q);
    setAiLoading(true);
    setAiResponse(null);
    try {
      const { data } = await api.post('/chat/discover', { message: q });
      setAiResponse(data);
    } catch (err) {
      setAiResponse({
        success: false,
        message: err.userMessage || 'AI assistant is temporarily unavailable. You can browse products directly below.',
        items: [],
      });
    } finally {
      setAiLoading(false);
    }
  };

  // Product detail modal handler
  const openProductDetail = async (product) => {
    setSelectedProduct(product);
    const id = product._id || product.id;
    if (!id) return;
    setDetailLoading(true);
    try {
      const { data } = await api.get(`/products/${id}`);
      if (data.success && data.product) setSelectedProduct(data.product);
    } catch { /* fallback to existing card data */ }
    finally { setDetailLoading(false); }
  };

  // Cart helpers
  const getItemQty = (name) => {
    const list = isAuthed ? (serverCart?.items || []) : guestCart;
    const found = list.find((i) => i.name.toLowerCase() === name.toLowerCase());
    return found ? found.qty : 0;
  };

  const handleCartDelta = async (product, delta) => {
    const name = product.name;
    const key = name;
    if (cartBusy[key]) return;

    if (!isAuthed) {
      setGuestCart((prev) => {
        const idx = prev.findIndex((i) => i.name.toLowerCase() === name.toLowerCase());
        if (idx === -1 && delta > 0) {
          return [...prev, { id: product._id || product.id, name: product.name, price: product.price, qty: delta }];
        }
        if (idx === -1) return prev;
        const nextQty = prev[idx].qty + delta;
        if (nextQty <= 0) return prev.filter((_, i) => i !== idx);
        return prev.map((item, i) => (i === idx ? { ...item, qty: nextQty } : item));
      });
      if (delta > 0) showToast(`Added ${name} to cart.`);
      return;
    }

    setCartBusy((prev) => ({ ...prev, [key]: true }));
    try {
      if (delta > 0) {
        const { data } = await api.post('/cart/add', { productName: name, qty: delta });
        if (data.success && data.cart) {
          setServerCart(data.cart);
          showToast(`Added ${name} to cart.`);
        }
      } else {
        const currentQty = getItemQty(name);
        const nextQty = Math.max(0, currentQty + delta);
        const { data } = await api.post('/cart/update', { productName: name, qty: nextQty });
        if (data.success !== false) {
          setServerCart(data.cart ?? null);
        }
      }
    } catch (err) {
      showToast(err.userMessage || 'Could not update cart.', 'error');
    } finally {
      setCartBusy((prev) => ({ ...prev, [key]: false }));
    }
  };

  // Guest coupon validation (real backend check)
  const applyGuestCoupon = async () => {
    const code = guestCouponInput.trim().toUpperCase();
    if (!code || guestCart.length === 0) return;
    setGuestCouponLoading(true);
    setGuestCouponError('');
    try {
      const { data } = await api.post('/coupon/preview', {
        couponCode: code,
        items: guestCart,
      });
      if (data.success) {
        setGuestCouponData(data);
        localStorage.setItem(GUEST_COUPON_KEY, code);
        setGuestCouponInput('');
      } else {
        setGuestCouponError(data.error || 'Invalid coupon.');
      }
    } catch (err) {
      setGuestCouponError(err.userMessage || 'Could not validate coupon right now.');
    } finally {
      setGuestCouponLoading(false);
    }
  };

  // Authenticated drawer checkout via Razorpay
  const handleAuthenticatedPay = async () => {
    if (isPaying) return;
    setIsPaying(true);
    try {
      const { data } = await api.post('/cart/finalize');
      if (data.addressRequired) {
        setIsPaying(false);
        setDrawerOpen(false);
        navigate('/chat');
        return;
      }
      if (data.success) {
        setServerCart(null);
        await triggerRazorpay(
          data.razorpayOrderId,
          data.totalAmount,
          data.orderId,
          async (response) => {
            try {
              const verify = await api.post('/verify-payment', {
                razorpay_order_id: response.razorpay_order_id,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_signature: response.razorpay_signature,
              });
              if (verify.data.success) {
                showToast('Payment successful! View your order in Order History.');
                setDrawerOpen(false);
                navigate('/history');
              } else {
                showToast('Payment verification failed.', 'error');
              }
            } catch {
              showToast('Payment verification failed.', 'error');
            } finally {
              setIsPaying(false);
            }
          },
          () => {
            setIsPaying(false);
            showToast('Payment not completed. You can retry from Order History or Chat.', 'error');
          },
          (msg) => {
            setIsPaying(false);
            showToast(msg, 'error');
          }
        );
      }
    } catch (err) {
      setIsPaying(false);
      if (err.response?.data?.addressRequired) {
        setDrawerOpen(false);
        navigate('/chat');
      } else {
        showToast(err.userMessage || 'Could not start checkout.', 'error');
      }
    }
  };

  const guestCount = guestCart.reduce((s, i) => s + i.qty, 0);
  const guestSubtotal = guestCart.reduce((s, i) => s + i.price * i.qty, 0);
  const guestDiscount = guestCouponData?.discountAmount || 0;
  const guestTotal = Math.max(0, guestSubtotal - guestDiscount);

  return (
    <div className="home-shell">
      <Navbar
        cart={serverCart}
        guestCount={guestCount}
        onCartClick={() => setDrawerOpen(true)}
      />

      {toast && (
        <div className={`home-toast home-toast--${toast.type}`} role="status">
          <span>{toast.msg}</span>
        </div>
      )}

      <main className="home-main">
        {/* ── Hero + AI Assistant Discovery ─────────────────────────────────── */}
        <section className="home-hero">
          <div className="home-hero__badge">AI-Powered Conversational Commerce</div>
          <h1 className="home-hero__title">
            SnapBuy — <span className="home-hero__accent">Everything you need.</span>
          </h1>
          <p className="home-hero__sub">
            Discover electronics, study gear, office essentials, and daily staples naturally with AI search and instant Razorpay checkout.
          </p>

          <form
            className="home-ai-bar"
            onSubmit={(e) => {
              e.preventDefault();
              runAiDiscovery();
            }}
          >
            <svg viewBox="0 0 24 24" width="18" height="18" stroke="#64748b" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="11" cy="11" r="8" /><path d="M21 21l-4.35-4.35" />
            </svg>
            <input
              type="text"
              className="home-ai-bar__input"
              value={aiQuery}
              onChange={(e) => setAiQuery(e.target.value)}
              placeholder="Ask AI anything — e.g. 'wireless mouse under 1000' or 'instant coffee'"
              aria-label="Ask AI shopping assistant"
            />
            <button type="submit" className="home-ai-bar__btn" disabled={aiLoading || !aiQuery.trim()}>
              {aiLoading ? 'Thinking...' : 'Ask AI'}
            </button>
            <button
              type="button"
              className="home-ai-bar__chat-link"
              onClick={() => navigate(isAuthed ? '/chat' : '/login?redirect=/chat')}
            >
              Full AI Chat
            </button>
          </form>

          <div className="home-quick-chips" role="list" aria-label="Sample AI prompts">
            {AI_QUICK_PROMPTS.map((q) => (
              <button
                key={q}
                type="button"
                role="listitem"
                className="home-quick-chip"
                onClick={() => runAiDiscovery(q)}
              >
                {q}
              </button>
            ))}
          </div>

          {/* AI Response Panel */}
          {aiResponse && (
            <div className="home-ai-result" role="region" aria-label="AI discovery result">
              <div className="home-ai-result__head">
                <p className="home-ai-result__msg">{aiResponse.message}</p>
                <button
                  type="button"
                  className="home-ai-result__close"
                  onClick={() => setAiResponse(null)}
                  aria-label="Dismiss AI response"
                >
                  ×
                </button>
              </div>
              {aiResponse.items?.length > 0 && (
                <div className="home-ai-result__grid">
                  {aiResponse.items.slice(0, 4).map((p) => {
                    const qty = getItemQty(p.name);
                    return (
                      <div key={p.id || p._id} className="home-mini-card">
                        <div className="home-mini-card__info" onClick={() => openProductDetail(p)}>
                          <div className="home-mini-card__name">{p.name}</div>
                          <div className="home-mini-card__price">₹{p.price.toLocaleString('en-IN')}</div>
                        </div>
                        {qty > 0 ? (
                          <div className="home-qty-ctrl">
                            <button type="button" onClick={() => handleCartDelta(p, -1)} aria-label={`Decrease ${p.name}`}>-</button>
                            <span>{qty}</span>
                            <button type="button" onClick={() => handleCartDelta(p, 1)} aria-label={`Increase ${p.name}`}>+</button>
                          </div>
                        ) : (
                          <button type="button" className="home-mini-card__add" onClick={() => handleCartDelta(p, 1)}>
                            Add
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </section>

        {/* ── Catalog Filter Bar ────────────────────────────────────────────── */}
        <section className="home-catalog">
          <div className="home-filters">
            <div className="home-search-box">
              <svg viewBox="0 0 24 24" width="16" height="16" stroke="#94a3b8" strokeWidth="2" fill="none" aria-hidden="true">
                <circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" />
              </svg>
              <input
                type="search"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search catalog by name, brand, or tag..."
                aria-label="Filter catalog products"
              />
            </div>

            <div className="home-selects">
              <select
                value={maxPrice}
                onChange={(e) => { setMaxPrice(e.target.value); setPage(1); }}
                aria-label="Filter by price"
                className="home-select"
              >
                <option value="">All Prices</option>
                <option value="100">Under ₹100</option>
                <option value="500">Under ₹500</option>
                <option value="1000">Under ₹1,000</option>
                <option value="2500">Under ₹2,500</option>
              </select>

              <select
                value={sortBy}
                onChange={(e) => { setSortBy(e.target.value); setPage(1); }}
                aria-label="Sort products"
                className="home-select"
              >
                <option value="featured">Featured</option>
                <option value="price_asc">Price: Low to High</option>
                <option value="price_desc">Price: High to Low</option>
                <option value="rating">Top Rated</option>
              </select>
            </div>
          </div>

          {/* Category pills */}
          <div className="home-cats" role="tablist" aria-label="Product categories">
            <button
              type="button"
              role="tab"
              aria-selected={activeCategory === 'All'}
              className={`home-cat-pill${activeCategory === 'All' ? ' home-cat-pill--active' : ''}`}
              onClick={() => { setActiveCategory('All'); setPage(1); }}
            >
              All Products
            </button>
            {categories.map((c) => (
              <button
                key={c.name}
                type="button"
                role="tab"
                aria-selected={activeCategory === c.name}
                className={`home-cat-pill${activeCategory === c.name ? ' home-cat-pill--active' : ''}`}
                onClick={() => { setActiveCategory(c.name); setPage(1); }}
              >
                {c.name} <span className="home-cat-pill__count">{c.count}</span>
              </button>
            ))}
          </div>

          {/* Results Summary */}
          {!loading && !catalogError && (
            <div className="home-results-meta">
              <span>Showing {products.length} of {total.toLocaleString('en-IN')} products</span>
              {(activeCategory !== 'All' || debouncedQuery || maxPrice) && (
                <button
                  type="button"
                  className="home-clear-filters"
                  onClick={() => {
                    setActiveCategory('All');
                    setSearchInput('');
                    setDebouncedQuery('');
                    setMaxPrice('');
                    setPage(1);
                  }}
                >
                  Clear filters
                </button>
              )}
            </div>
          )}

          {/* States: Loading / Error / Empty / Grid */}
          {loading ? (
            <div className="home-grid">
              {Array.from({ length: 8 }).map((_, idx) => (
                <div key={idx} className="home-card home-card--skeleton" aria-hidden="true" />
              ))}
            </div>
          ) : catalogError ? (
            <div className="home-state-box" role="alert">
              <h2>Catalog Temporarily Unavailable</h2>
              <p>{catalogError}</p>
              <button type="button" className="home-btn-primary" onClick={fetchCatalog}>
                Retry Connection
              </button>
            </div>
          ) : products.length === 0 ? (
            <div className="home-state-box">
              <h2>No matching products found</h2>
              <p>Try adjusting your search keywords, category, or maximum price filter.</p>
              <button
                type="button"
                className="home-btn-outline"
                onClick={() => { setActiveCategory('All'); setSearchInput(''); setMaxPrice(''); setPage(1); }}
              >
                Reset Filters
              </button>
            </div>
          ) : (
            <>
              <div className="home-grid">
                {products.map((p) => {
                  const id = p._id || p.id;
                  const qty = getItemQty(p.name);
                  const busy = Boolean(cartBusy[p.name]);
                  return (
                    <article key={id} className="home-card">
                      <div className="home-card__top">
                        <span className="home-card__category">{p.category || 'Catalog'}</span>
                        <span className="home-card__rating">★ {Number(p.rating || 4.0).toFixed(1)}</span>
                      </div>

                      <h3 className="home-card__title" onClick={() => openProductDetail(p)}>
                        {p.name}
                      </h3>

                      <div className="home-card__meta">
                        {p.brand && <span>{p.brand}</span>}
                        {p.weightOrSize && <span>• {p.weightOrSize}</span>}
                      </div>

                      <div className="home-card__price-row">
                        <span className="home-card__price">₹{p.price.toLocaleString('en-IN')}</span>
                        {p.originalPrice > p.price && (
                          <span className="home-card__mrp">₹{p.originalPrice.toLocaleString('en-IN')}</span>
                        )}
                      </div>

                      <div className="home-card__actions">
                        <button
                          type="button"
                          className="home-card__detail-btn"
                          onClick={() => openProductDetail(p)}
                        >
                          Details
                        </button>
                        {qty > 0 ? (
                          <div className="home-qty-ctrl">
                            <button type="button" onClick={() => handleCartDelta(p, -1)} disabled={busy} aria-label={`Decrease ${p.name}`}>-</button>
                            <span>{qty}</span>
                            <button type="button" onClick={() => handleCartDelta(p, 1)} disabled={busy} aria-label={`Increase ${p.name}`}>+</button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="home-card__add-btn"
                            onClick={() => handleCartDelta(p, 1)}
                            disabled={busy}
                          >
                            {busy ? 'Adding...' : 'Add to Cart'}
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>

              {totalPages > 1 && (
                <div className="home-pagination">
                  <button
                    type="button"
                    disabled={page <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                  >
                    Previous
                  </button>
                  <span>Page {page} of {totalPages}</span>
                  <button
                    type="button"
                    disabled={page >= totalPages}
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  >
                    Next
                  </button>
                </div>
              )}
            </>
          )}
        </section>
      </main>

      {/* ── Product Detail Modal ─────────────────────────────────────────────── */}
      {selectedProduct && (
        <div className="home-modal-backdrop" onClick={() => setSelectedProduct(null)} role="dialog" aria-modal="true" aria-label="Product details">
          <div className="home-modal" onClick={(e) => e.stopPropagation()}>
            <div className="home-modal__head">
              <span className="home-card__category">{selectedProduct.category || 'Product'}</span>
              <button type="button" className="home-modal__close" onClick={() => setSelectedProduct(null)} aria-label="Close product details">
                ×
              </button>
            </div>
            <h2 className="home-modal__title">{selectedProduct.name}</h2>
            <p className="home-modal__desc">
              {detailLoading
                ? 'Loading full specifications...'
                : selectedProduct.description || `${selectedProduct.name} available for instant order on SnapBuy.`}
            </p>
            <div className="home-modal__stats">
              <div>
                <span className="home-modal__stat-label">Price</span>
                <span className="home-modal__stat-val">₹{selectedProduct.price.toLocaleString('en-IN')}</span>
              </div>
              <div>
                <span className="home-modal__stat-label">Rating</span>
                <span className="home-modal__stat-val">★ {Number(selectedProduct.rating || 4.0).toFixed(1)} ({selectedProduct.reviewCount || 0})</span>
              </div>
              <div>
                <span className="home-modal__stat-label">Availability</span>
                <span className="home-modal__stat-val">{selectedProduct.availability === false ? 'Out of stock' : 'In stock'}</span>
              </div>
            </div>
            <div className="home-modal__actions">
              <button
                type="button"
                className="home-btn-primary"
                onClick={() => { handleCartDelta(selectedProduct, 1); setSelectedProduct(null); }}
              >
                Add to Cart — ₹{selectedProduct.price.toLocaleString('en-IN')}
              </button>
              <button
                type="button"
                className="home-btn-outline"
                onClick={() => {
                  setSelectedProduct(null);
                  navigate(isAuthed ? '/chat' : '/login?redirect=/chat');
                }}
              >
                Ask AI Assistant
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Cart Drawer ──────────────────────────────────────────────────────── */}
      {drawerOpen && (
        <div className="home-drawer-backdrop" onClick={() => setDrawerOpen(false)}>
          <aside className="home-drawer" onClick={(e) => e.stopPropagation()} aria-label="Shopping cart">
            <div className="home-drawer__head">
              <h2>Your Cart</h2>
              <button type="button" onClick={() => setDrawerOpen(false)} aria-label="Close cart">×</button>
            </div>
            <div className="home-drawer__body">
              {isAuthed ? (
                serverCart && serverCart.items?.length > 0 ? (
                  <OrderSummaryCard
                    orderData={serverCart}
                    onPay={handleAuthenticatedPay}
                    onCartUpdate={setServerCart}
                    processing={isPaying}
                  />
                ) : (
                  <div className="home-drawer__empty">
                    <p>Your cart is empty. Add items from the catalog or AI assistant.</p>
                    <button type="button" className="home-btn-primary" onClick={() => { setDrawerOpen(false); navigate('/chat'); }}>
                      Open AI Assistant
                    </button>
                  </div>
                )
              ) : guestCart.length === 0 ? (
                <div className="home-drawer__empty">
                  <p>Your cart is empty. Add items from the catalog to get started.</p>
                </div>
              ) : (
                <div className="home-guest-cart">
                  {guestCart.map((item) => (
                    <div key={item.name} className="home-guest-item">
                      <div>
                        <div className="home-guest-item__name">{item.name}</div>
                        <div className="home-guest-item__unit">₹{item.price.toLocaleString('en-IN')} each</div>
                      </div>
                      <div className="home-qty-ctrl">
                        <button type="button" onClick={() => handleCartDelta(item, -1)} aria-label={`Decrease ${item.name}`}>-</button>
                        <span>{item.qty}</span>
                        <button type="button" onClick={() => handleCartDelta(item, 1)} aria-label={`Increase ${item.name}`}>+</button>
                      </div>
                    </div>
                  ))}

                  {/* Coupon preview for guest */}
                  <div className="home-guest-coupon">
                    <input
                      type="text"
                      value={guestCouponInput}
                      onChange={(e) => { setGuestCouponInput(e.target.value.toUpperCase()); setGuestCouponError(''); }}
                      placeholder="Coupon code (e.g. WELCOME10)"
                      aria-label="Coupon code"
                    />
                    <button
                      type="button"
                      onClick={applyGuestCoupon}
                      disabled={guestCouponLoading || !guestCouponInput.trim()}
                    >
                      {guestCouponLoading ? '...' : 'Apply'}
                    </button>
                  </div>
                  {guestCouponError && <div className="home-guest-err">{guestCouponError}</div>}
                  {guestCouponData && <div className="home-guest-ok">{guestCouponData.message}</div>}

                  <div className="home-guest-totals">
                    <div><span>Subtotal</span><span>₹{guestSubtotal.toLocaleString('en-IN')}</span></div>
                    {guestDiscount > 0 && (
                      <div className="home-guest-totals__disc">
                        <span>Discount ({guestCouponData.couponCode})</span>
                        <span>-₹{guestDiscount.toLocaleString('en-IN')}</span>
                      </div>
                    )}
                    <div className="home-guest-totals__final">
                      <span>Total</span>
                      <span>₹{guestTotal.toLocaleString('en-IN')}</span>
                    </div>
                  </div>

                  <button
                    type="button"
                    className="home-btn-primary home-btn-full"
                    onClick={() => { setDrawerOpen(false); navigate('/login?redirect=/chat'); }}
                  >
                    Sign In to Checkout
                  </button>
                </div>
              )}
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
