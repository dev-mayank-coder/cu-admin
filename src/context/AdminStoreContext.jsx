import React, { createContext, useContext, useState, useEffect } from 'react';
import { INITIAL_PRODUCTS } from '../data/mockProducts';
import { 
  getSupabase, 
  isSupabaseConfigured, 
  fetchOrdersFromSupabase, 
  fetchProductsFromSupabase, 
  updateProductInSupabase,
  normalizeOrderFromDb,
  getSupabaseUrl,
  getSupabaseAnonKey,
  saveSupabaseConfig
} from '../utils/supabase';
import {
  getRazorpayKey,
  setRazorpayKey,
  getRazorpaySecret,
  setRazorpaySecret,
  isRazorpayLiveConfigured
} from '../utils/razorpay';
import { testRazorpayConnectionApi } from '../utils/api';

const AdminStoreContext = createContext(null);

export function AdminStoreProvider({ children }) {
  // 1. Products Management
  const [products, setProducts] = useState(() => {
    try {
      const saved = localStorage.getItem('cu_admin_products');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return INITIAL_PRODUCTS.map(initial => {
            const found = parsed.find(p => p.id === initial.id);
            if (!found) return initial;
            return {
              ...initial,
              price: found.price !== undefined ? found.price : initial.price,
              originalPrice: found.originalPrice !== undefined ? found.originalPrice : initial.originalPrice,
              stock: found.stock !== undefined ? found.stock : initial.stock,
              image: initial.image
            };
          });
        }
      }
    } catch { /* ignore */ }
    return INITIAL_PRODUCTS;
  });
  const [isProductsLoading, setIsProductsLoading] = useState(true);

  // 2. Orders Management
  const [orders, setOrders] = useState(() => {
    try {
      const saved = localStorage.getItem('cu_orders_v5');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed.map(normalizeOrderFromDb).filter(Boolean);
        }
      }
    } catch { /* ignore */ }
    return [];
  });
  const [isOrdersLoading, setIsOrdersLoading] = useState(true);

  // Automatically keep local cache updated whenever orders change
  useEffect(() => {
    if (Array.isArray(orders) && orders.length > 0) {
      try {
        localStorage.setItem('cu_orders_v5', JSON.stringify(orders));
      } catch { /* ignore */ }
    }
  }, [orders]);

  // 3. Storefront Announcement & Settings
  const [storeSettings, setStoreSettings] = useState(() => {
    try {
      const saved = localStorage.getItem('cu_store_settings');
      if (saved) return JSON.parse(saved);
    } catch { /* ignore */ }
    return {
      isOpen: true,
      announcementBanner: "⚡ Same-Day Room Drops Across All CU Hostels (Zakir, NC & South Campus) • Order Before 11 PM",
      standardDeliveryFee: 0,
      superExpressDeliveryFee: 29,
      studentDiscountPercent: 10,
      minOrderFreeDelivery: 149
    };
  });

  // 4. Gateway Settings
  const [razorpayKeyId, setKeyIdState] = useState(() => getRazorpayKey());
  const [razorpayKeySecret, setSecretKeyState] = useState(() => getRazorpaySecret());

  // 5. Database Connectivity
  const [isSupabaseConnected, setIsSupabaseConnected] = useState(() => isSupabaseConfigured());

  // Save Store Settings
  const updateStoreSettings = (newSettings) => {
    const updated = { ...storeSettings, ...newSettings };
    setStoreSettings(updated);
    try {
      localStorage.setItem('cu_store_settings', JSON.stringify(updated));
    } catch { /* ignore */ }

    // Push live to Backend API
    try {
      const baseUrl = (import.meta.env?.VITE_API_URL || 'http://localhost:5000').trim().replace(/\/+$/, '');
      fetch(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updated)
      }).catch(err => console.warn('[Admin] Failed saving settings to backend:', err));
    } catch { /* ignore */ }
  };

  // Save Gateway Credentials (Live on Backend & Local)
  const updateRazorpayCredentials = async (keyId, secretKey) => {
    const cleanId = String(keyId || '').trim();
    const cleanSecret = String(secretKey || '').trim();

    setRazorpayKey(cleanId);
    setRazorpaySecret(cleanSecret);
    setKeyIdState(cleanId);
    setSecretKeyState(cleanSecret);

    const baseUrl = (import.meta.env?.VITE_API_URL || 'http://localhost:5000').trim().replace(/\/+$/, '');
    try {
      const res = await fetch(`${baseUrl}/api/gateway`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keyId: cleanId, keySecret: cleanSecret })
      });
      const data = await res.json();
      return data;
    } catch (err) {
      console.warn('[Admin] Failed saving gateway credentials to backend:', err);
      return { success: false, error: 'Could not connect to backend gateway API: ' + err.message };
    }
  };

  // Load Products
  const loadProducts = async () => {
    setIsProductsLoading(true);
    try {
      const overrides = await fetchProductsFromSupabase();
      if (overrides && Object.keys(overrides).length > 0) {
        setProducts(prev => {
          const updated = prev.map(p => {
            const ov = overrides[p.id];
            if (ov) {
              return {
                ...p,
                price: ov.price !== undefined ? ov.price : p.price,
                originalPrice: ov.originalPrice !== undefined ? ov.originalPrice : p.originalPrice,
                stock: ov.stock !== undefined ? ov.stock : p.stock
              };
            }
            return p;
          });
          try {
            localStorage.setItem('cu_admin_products', JSON.stringify(updated));
          } catch { /* ignore */ }
          return updated;
        });
      }
    } catch (err) {
      console.warn("Failed loading products:", err);
    } finally {
      setIsProductsLoading(false);
    }
  };

  // Load Orders
  const loadOrders = async () => {
    setIsOrdersLoading(true);
    try {
      // 1. Direct Supabase Query is the Primary Cloud Database
      let fetched = await fetchOrdersFromSupabase();

      // 2. Fallback to backend API only if Supabase returned null (e.g. offline)
      if (!fetched) {
        const baseUrl = (import.meta.env?.VITE_API_URL || '').trim().replace(/\/+$/, '');
        if (baseUrl && !baseUrl.includes('localhost:5000')) {
          try {
            const token = localStorage.getItem('cu_auth_token') || sessionStorage.getItem('cu_auth_token');
            const headers = token ? { 'Authorization': `Bearer ${token}` } : {};
            const res = await fetch(`${baseUrl}/api/admin/orders`, {
              headers,
              signal: AbortSignal.timeout(3500)
            });
            if (res.ok) {
              const data = await res.json();
              if (data.success && Array.isArray(data.orders) && data.orders.length > 0) {
                fetched = data.orders.map(normalizeOrderFromDb).filter(Boolean);
              }
            }
          } catch { /* ignore */ }
        }
      }

      if (fetched && Array.isArray(fetched)) {
        setOrders(prev => {
          // Merge fetched cloud orders with in-memory orders so newly placed orders are never lost
          const fetchedMap = new Map(fetched.map(o => [o.id, o]));
          const merged = [...fetched];
          prev.forEach(p => {
            if (!fetchedMap.has(p.id)) {
              merged.push(p);
            }
          });
          try {
            localStorage.setItem('cu_orders_v5', JSON.stringify(merged));
          } catch { /* ignore */ }
          return merged;
        });
        setIsSupabaseConnected(true);
      } else {
        const saved = localStorage.getItem('cu_orders_v5');
        if (saved) {
          try {
            const parsed = JSON.parse(saved);
            if (Array.isArray(parsed) && parsed.length > 0) {
              setOrders(parsed.map(normalizeOrderFromDb).filter(Boolean));
            }
          } catch { /* ignore */ }
        }
      }
    } catch (err) {
      console.warn("Failed loading orders:", err);
    } finally {
      setIsOrdersLoading(false);
    }
  };

  // Load Store Settings from Backend API / Supabase
  const loadStoreSettings = async () => {
    try {
      const baseUrl = (import.meta.env?.VITE_API_URL || '').trim().replace(/\/+$/, '');
      if (baseUrl && !baseUrl.includes('localhost:5000')) {
        const res = await fetch(`${baseUrl}/api/settings`, { signal: AbortSignal.timeout(3000) });
        if (res.ok) {
          const data = await res.json();
          if (data.success && data.settings) {
            setStoreSettings(prev => {
              if (JSON.stringify(prev) !== JSON.stringify(data.settings)) {
                try { localStorage.setItem('cu_store_settings', JSON.stringify(data.settings)); } catch { /* ignore */ }
                return data.settings;
              }
              return prev;
            });
          }
        }
      }
    } catch { /* ignore */ }
  };

  // Initial Data Load & Periodic Live Sync with Supabase Cloud
  useEffect(() => {
    loadProducts();
    loadOrders();
    loadStoreSettings();

    const interval = setInterval(async () => {
      // 1. Live Orders Sync from Supabase
      try {
        const dbOrders = await fetchOrdersFromSupabase();
        if (dbOrders && Array.isArray(dbOrders) && dbOrders.length > 0) {
          setOrders(prev => {
            const dbMap = new Map(dbOrders.map(o => [o.id, o]));
            let changed = false;

            if (dbOrders.length !== prev.length) {
              changed = true;
            } else {
              for (const p of prev) {
                const latest = dbMap.get(p.id);
                if (!latest || latest.status !== p.status || latest.deliveredAt !== p.deliveredAt || latest.assignedRunner !== p.assignedRunner) {
                  changed = true;
                  break;
                }
              }
            }

            if (changed) {
              // Merge db orders with any in-flight local orders
              const merged = [...dbOrders];
              const dbIds = new Set(dbOrders.map(o => o.id));
              prev.forEach(p => {
                if (!dbIds.has(p.id)) merged.push(p);
              });
              try { localStorage.setItem('cu_orders_v5', JSON.stringify(merged)); } catch { /* ignore */ }
              return merged;
            }
            return prev;
          });
        }
      } catch { /* ignore */ }

      // 2. Live Products Price & Stock Sync from Supabase
      try {
        const overrides = await fetchProductsFromSupabase();
        if (overrides && Object.keys(overrides).length > 0) {
          setProducts(prev => {
            let changed = false;
            const updated = prev.map(p => {
              const ov = overrides[p.id];
              if (ov && (ov.price !== p.price || ov.stock !== p.stock || ov.originalPrice !== p.originalPrice)) {
                changed = true;
                return {
                  ...p,
                  price: ov.price !== undefined ? ov.price : p.price,
                  originalPrice: ov.originalPrice !== undefined ? ov.originalPrice : p.originalPrice,
                  stock: ov.stock !== undefined ? ov.stock : p.stock
                };
              }
              return p;
            });
            if (changed) {
              try { localStorage.setItem('cu_admin_products', JSON.stringify(updated)); } catch { /* ignore */ }
              return updated;
            }
            return prev;
          });
        }
      } catch { /* ignore */ }
    }, 4000);

    return () => clearInterval(interval);
  }, []);

  // Supabase Real-time Listeners
  useEffect(() => {
    const client = getSupabase();
    if (!client || !isSupabaseConfigured()) return;

    // Realtime Orders
    const ordersChannel = client
      .channel('cu_admin_realtime_orders')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, (payload) => {
        if (payload.eventType === 'INSERT') {
          const newOrder = normalizeOrderFromDb(payload.new);
          if (newOrder) {
            setOrders(prev => [newOrder, ...prev.filter(o => o.id !== newOrder.id)]);
          }
        } else if (payload.eventType === 'UPDATE') {
          const updated = normalizeOrderFromDb(payload.new);
          if (updated) {
            setOrders(prev => prev.map(o => o.id === updated.id ? { ...o, ...updated } : o));
          }
        } else if (payload.eventType === 'DELETE') {
          const deletedId = payload.old?.id;
          if (deletedId) {
            setOrders(prev => prev.filter(o => o.id !== deletedId));
          }
        }
      })
      .subscribe();

    // Realtime Products
    const productsChannel = client
      .channel('cu_admin_realtime_products')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'products' }, (payload) => {
        if (payload.new && payload.new.id) {
          const p = payload.new;
          setProducts(prev => prev.map(prod => {
            if (prod.id === p.id) {
              return {
                ...prod,
                price: Number(p.price),
                originalPrice: p.original_price != null ? Number(p.original_price) : prod.originalPrice,
                stock: p.stock != null ? Number(p.stock) : prod.stock
              };
            }
            return prod;
          }));
        }
      })
      .subscribe();

    return () => {
      client.removeChannel(ordersChannel);
      client.removeChannel(productsChannel);
    };
  }, []);

  // Product Actions
  const updateProductPrice = async (productId, newPrice, newOriginalPrice, newStock) => {
    const priceNum = Math.max(1, Number(newPrice) || 0);
    const origNum = Math.max(priceNum, Number(newOriginalPrice) || priceNum);
    const stockNum = Math.max(0, Number(newStock) || 0);

    setProducts(prev => {
      const updated = prev.map(p => {
        if (p.id === productId) {
          return { ...p, price: priceNum, originalPrice: origNum, stock: stockNum };
        }
        return p;
      });
      try {
        localStorage.setItem('cu_admin_products', JSON.stringify(updated));
      } catch { /* ignore */ }
      return updated;
    });

    return await updateProductInSupabase(productId, priceNum, origNum, stockNum);
  };

  const addProduct = async (productData) => {
    const newId = `prod_${Date.now()}`;
    const product = {
      id: newId,
      ...productData,
      rating: 4.8,
      reviewsCount: 1,
      inStock: true
    };

    setProducts(prev => [product, ...prev]);

    // Push to Supabase
    try {
      const client = getSupabase();
      if (client && isSupabaseConfigured()) {
        await client.from('products').insert({
          id: product.id,
          name: product.name,
          category: product.category,
          department: product.department,
          price: product.price,
          original_price: product.originalPrice,
          stock: product.stock,
          description: product.description
        });
      }
    } catch { /* ignore */ }

    return product;
  };

  const deleteProduct = async (productId) => {
    setProducts(prev => prev.filter(p => p.id !== productId));
    try {
      const client = getSupabase();
      if (client && isSupabaseConfigured()) {
        await client.from('products').delete().eq('id', productId);
      }
    } catch { /* ignore */ }
  };

  // Order Actions
  const updateOrderStatus = async (orderId, newStatus) => {
    setOrders(prev => prev.map(o => o.id === orderId ? { ...o, status: newStatus } : o));

    try {
      const client = getSupabase();
      if (client && isSupabaseConfigured()) {
        await client.from('orders').update({ status: newStatus }).eq('id', orderId);
      }
    } catch { /* ignore */ }

    // Also update on shared backend API
    try {
      const baseUrl = (import.meta.env?.VITE_API_URL || 'http://localhost:5000').trim().replace(/\/+$/, '');
      fetch(`${baseUrl}/api/orders/${orderId}/status`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: newStatus })
      }).catch(() => {});
    } catch { /* ignore */ }
  };

  const updateOrderPayment = async (orderId, paymentStatus) => {
    setOrders(prev => prev.map(o => o.id === orderId ? { 
      ...o, 
      paymentStatus, 
      status: paymentStatus === 'Paid' ? 'paid' : o.status 
    } : o));

    try {
      const client = getSupabase();
      if (client && isSupabaseConfigured()) {
        await client.from('orders').update({ 
          payment_status: paymentStatus,
          status: paymentStatus === 'Paid' ? 'paid' : undefined
        }).eq('id', orderId);
      }
    } catch { /* ignore */ }
  };

  const updateOrderDetails = async (orderId, details) => {
    setOrders(prev => prev.map(o => {
      if (o.id === orderId) {
        return {
          ...o,
          ...details,
          customer: {
            ...o.customer,
            ...(details.room ? { room: details.room } : {}),
            ...(details.hostel ? { hostel: details.hostel } : {}),
            ...(details.phone ? { phone: details.phone } : {})
          }
        };
      }
      return o;
    }));

    try {
      const client = getSupabase();
      if (client && isSupabaseConfigured()) {
        await client.from('orders').update({
          room: details.room,
          hostel: details.hostel,
          phone: details.phone,
          runner: details.assignedRunner,
          notes: details.notes,
          status: details.status
        }).eq('id', orderId);
      }
    } catch { /* ignore */ }

    // Sync with backend Express API
    try {
      const baseUrl = (import.meta.env?.VITE_API_URL || 'http://localhost:5000').trim().replace(/\/+$/, '');
      fetch(`${baseUrl}/api/orders/${orderId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(details)
      }).catch(() => {});
    } catch { /* ignore */ }
  };

  const deleteOrder = async (orderId) => {
    setOrders(prev => prev.filter(o => o.id !== orderId));
    try {
      const client = getSupabase();
      if (client && isSupabaseConfigured()) {
        await client.from('orders').delete().eq('id', orderId);
      }
    } catch { /* ignore */ }

    // Sync deletion with backend API
    try {
      const baseUrl = (import.meta.env?.VITE_API_URL || 'http://localhost:5000').trim().replace(/\/+$/, '');
      fetch(`${baseUrl}/api/orders/${orderId}`, {
        method: 'DELETE'
      }).catch(() => {});
    } catch { /* ignore */ }
  };

  const clearAllOrders = async () => {
    setOrders([]);
    try {
      const client = getSupabase();
      if (client && isSupabaseConfigured()) {
        await client.from('orders').delete().neq('id', 'NONE');
      }
    } catch { /* ignore */ }
  };

  const addManualOrder = async (orderData = {}) => {
    const now = new Date();
    const timeString = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const hostelName = orderData.hostel || "NC 3";
    const orderId = orderData.id || `CU-${hostelName.replace(/\s+/g, '-').toUpperCase()}-${Date.now().toString().slice(-5)}`;

    const manualOrder = {
      id: orderId,
      date: `Today, ${timeString}`,
      createdAt: now.toISOString(),
      customer: {
        name: (orderData.studentName || 'Walk-in Student').trim(),
        uid: (orderData.uid || '').trim(),
        phone: (orderData.phone || '').trim(),
        hostel: hostelName,
        room: (orderData.room || '').trim(),
        notes: (orderData.notes || '').trim()
      },
      items: orderData.items || [
        { id: "cu-file-hardbound-gold", name: "Practical File", quantity: 1, price: 40 }
      ],
      subtotal: Number(orderData.subtotal) || 40,
      deliveryFee: Number(orderData.deliveryFee) || 0,
      totalAmount: Number(orderData.totalAmount) || 40,
      total: Number(orderData.totalAmount) || 40,
      deliverySlot: orderData.isSuperExpress ? "⚡ Super Express Delivery" : "Regular Delivery",
      isSuperExpress: Boolean(orderData.isSuperExpress),
      status: orderData.status || "pending",
      paymentMethod: orderData.paymentMethod || "Cash on Delivery",
      paymentStatus: orderData.paymentStatus || "Paid",
      assignedRunner: orderData.assignedRunner || (hostelName.toLowerCase().includes('zakir') ? "Himanshu (Zakir Runner)" : "Vinay (NC Runner)")
    };

    setOrders(prev => [manualOrder, ...prev]);

    // Push to backend API
    try {
      const baseUrl = (import.meta.env?.VITE_API_URL || 'http://localhost:5000').trim().replace(/\/+$/, '');
      fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(manualOrder)
      }).catch(() => {});
    } catch { /* ignore */ }

    return manualOrder;
  };

  const resetToSampleOrders = () => {
    setOrders([]);
    try {
      localStorage.removeItem('cu_mock_orders');
      localStorage.setItem('cu_orders_v5', JSON.stringify([]));
    } catch { /* ignore */ }
  };

  // Live Metrics
  const getLiveMetrics = () => {
    const totalOrders = orders.length;
    const paidOrders = orders.filter(o => o.status === 'paid' || o.paymentStatus === 'Paid');
    const deliveredOrders = orders.filter(o => o.status === 'delivered');
    const pendingOrders = orders.filter(o => o.status === 'pending' || o.status === 'processing');
    
    const totalRevenue = orders
      .filter(o => o.status === 'paid' || o.status === 'delivered')
      .reduce((sum, o) => sum + (Number(o.total) || 0), 0);

    const activeRunners = new Set(orders.map(o => o.assignedRunner).filter(Boolean)).size;

    return {
      totalOrders,
      paidOrdersCount: paidOrders.length,
      deliveredOrdersCount: deliveredOrders.length,
      pendingOrdersCount: pendingOrders.length,
      totalRevenue,
      activeRunners
    };
  };

  return (
    <AdminStoreContext.Provider value={{
      products,
      isProductsLoading,
      updateProductPrice,
      addProduct,
      deleteProduct,
      loadProducts,

      orders,
      isOrdersLoading,
      updateOrderStatus,
      updateOrderPayment,
      updateOrderDetails,
      deleteOrder,
      clearAllOrders,
      addManualOrder,
      resetToSampleOrders,
      loadOrders,

      storeSettings,
      updateStoreSettings,

      razorpayKeyId,
      razorpayKeySecret,
      updateRazorpayCredentials,
      isRazorpayLiveConfigured: isRazorpayLiveConfigured(),

      isSupabaseConnected,
      getLiveMetrics,
      saveSupabaseConfig
    }}>
      {children}
    </AdminStoreContext.Provider>
  );
}

export function useAdminStore() {
  const context = useContext(AdminStoreContext);
  if (!context) {
    throw new Error('useAdminStore must be used within an AdminStoreProvider');
  }
  return context;
}
