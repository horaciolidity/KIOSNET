import React, { useState } from 'react';
import {
  Search,
  ShoppingCart,
  Trash2,
  Plus,
  Minus,
  CreditCard,
  Banknote,
  UserPlus,
  ScanBarcode,
  X,
  Printer,
  Download,
  CheckCircle2,
  SendHorizontal,
  AlertCircle,
  QrCode,
  Loader2,
  Scale,
  Wallet,
  Copy
} from 'lucide-react';
import { useInventoryStore } from '../store/useInventoryStore';
import type { Product, ProductCategory } from '../store/useInventoryStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { useCashStore } from '../store/useCashStore';
import { useCustomerStore } from '../store/useCustomerStore';
import { useAuthStore } from '../store/useAuthStore';
import { supabase } from '../utils/supabaseClient';
import AudioHelper from '../utils/audioHelper';
import { ScaleService } from '../services/scaleService';
import { MercadoPagoService } from '../services/mercadoPagoService';

// Cada línea del carrito es independiente: permite cobrar el mismo producto
// dos veces en una misma venta (pack a precio mayorista + suelto a minorista).
type PriceMode = 'AUTO' | 'MINORISTA' | 'MAYORISTA';

interface CartItem extends Product {
  lineId: string;
  quantity: number;
  priceMode: PriceMode;
}

const hasWholesalePrice = (item: CartItem) =>
  item.wholesalePrice != null && item.wholesaleMinQty != null;

type PaymentMethod =
  | 'EFECTIVO'
  | 'TRANSFERENCIA'
  | 'DEBITO'
  | 'CREDITO'
  | 'CUENTA_CORRIENTE'
  | 'MERCADOPAGO'
  | 'MIXTO';

// Every method that can take part in a mixed (split) payment.
type SplitMethod = Exclude<PaymentMethod, 'MIXTO'>;

const PAYMENT_LABELS: Record<PaymentMethod, string> = {
  EFECTIVO: 'Efectivo',
  TRANSFERENCIA: 'Transferencia',
  DEBITO: 'Débito',
  CREDITO: 'Crédito',
  CUENTA_CORRIENTE: 'Cuenta Corriente',
  MERCADOPAGO: 'QR / Mercado Pago',
  MIXTO: 'Pago Mixto'
};

const SPLIT_METHODS: { key: SplitMethod; label: string; icon: React.ReactNode }[] = [
  { key: 'EFECTIVO', label: 'Efectivo', icon: <Banknote size={18} /> },
  { key: 'TRANSFERENCIA', label: 'Transferencia', icon: <SendHorizontal size={18} /> },
  { key: 'DEBITO', label: 'Débito', icon: <CreditCard size={18} /> },
  { key: 'CREDITO', label: 'Crédito', icon: <CreditCard size={18} /> },
  { key: 'MERCADOPAGO', label: 'QR / Mercado Pago', icon: <QrCode size={18} className="text-[#009EE3]" /> },
  { key: 'CUENTA_CORRIENTE', label: 'Cuenta Corriente', icon: <UserPlus size={18} /> }
];

const EMPTY_SPLIT: Record<SplitMethod, string> = {
  EFECTIVO: '',
  TRANSFERENCIA: '',
  DEBITO: '',
  CREDITO: '',
  MERCADOPAGO: '',
  CUENTA_CORRIENTE: ''
};

const parseMoney = (value: string): number => {
  const parsed = parseFloat((value || '').replace(',', '.'));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
};

const CATEGORY_EMOJIS: Record<ProductCategory, string> = {
  'Lacteos': '🥛',
  'Panaderia': '🥐',
  'Bebidas': '🥤',
  'Cigarrillos': '🚬',
  'Fiambreria': '🍖',
  'Otros': '📦'
};

const POS: React.FC = () => {
  const { products } = useInventoryStore();
  const { businessInfo, scaleConfig } = useSettingsStore();
  const { session, addTransaction } = useCashStore();
  const { customers } = useCustomerStore();
  const { user } = useAuthStore();
  const [cart, setCart] = useState<CartItem[]>([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<ProductCategory | 'Todos'>('Todos');

  // Scale States
  const [weightProduct, setWeightProduct] = useState<Product | null>(null);
  const [manualWeight, setManualWeight] = useState<string>('1.000');
  const [liveScaleWeight, setLiveScaleWeight] = useState<number>(0);
  const [isScaleConnected, setIsScaleConnected] = useState<boolean>(false);

  React.useEffect(() => {
    if (scaleConfig?.enabled && (scaleConfig.mode === 'DIRECT' || scaleConfig.mode === 'BOTH')) {
      const unsubscribe = ScaleService.subscribe((weight, connected) => {
        setLiveScaleWeight(weight);
        setIsScaleConnected(connected);
      });
      return () => unsubscribe();
    }
  }, [scaleConfig]);

  const isPlanExpired = user?.subExpiresAt ? new Date(user.subExpiresAt) <= new Date() : false;
  const hasActiveSub = Boolean(user?.subActive && !isPlanExpired);
  const isFreeTrialActive = user?.plan === 'FREE' && !isPlanExpired && ((user?.salesCount ?? 0) < 50);
  const salesBlocked = !hasActiveSub && !isFreeTrialActive;

  const activePlan = hasActiveSub ? (user?.plan || 'FREE').toUpperCase() : 'FREE';
  const isPro = activePlan === 'PRO';
  const isStandardOrPro = activePlan === 'STANDARD' || activePlan === 'PRO';

  const [isMobileCartOpen, setIsMobileCartOpen] = useState(false);

  // Checkout State
  const [isCheckoutOpen, setIsCheckoutOpen] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('EFECTIVO');
  const [splitAmounts, setSplitAmounts] = useState<Record<SplitMethod, string>>({ ...EMPTY_SPLIT });
  const [amountPaid, setAmountPaid] = useState<string>('');
  const [note, setNote] = useState('');
  const [isFinished, setIsFinished] = useState(false);
  const [saleId, setSaleId] = useState('');
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>('');
  const [isWaitingForMP, setIsWaitingForMP] = useState(false);
  const [mpInitPoint, setMpInitPoint] = useState<string>('');
  const [mpQrData, setMpQrData] = useState<string>('');
  const [mpQrImage, setMpQrImage] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [ticketSize, setTicketSize] = useState<'80mm' | '58mm'>('80mm');
  const broadcastChannelRef = React.useRef<BroadcastChannel | null>(null);

  const filteredProducts = products.filter(p => {
    const matchesSearch = p.name.toLowerCase().includes(searchTerm.toLowerCase()) || p.barcode.includes(searchTerm);
    const matchesCategory = selectedCategory === 'Todos' || p.category === selectedCategory;
    return matchesSearch && matchesCategory;
  });

  const makeCartLine = (product: Product, qty: number, priceMode: PriceMode = 'AUTO'): CartItem => ({
    ...product,
    lineId: crypto.randomUUID(),
    quantity: parseFloat(qty.toFixed(3)),
    priceMode
  });

  // Escanear/tocar un producto sigue sumando a la línea existente (comportamiento actual).
  const mergeIntoCart = (prevCart: CartItem[], product: Product, qty: number, priceMode: PriceMode = 'AUTO') => {
    const existing =
      prevCart.find(item => item.id === product.id && item.priceMode === 'AUTO') ||
      prevCart.find(item => item.id === product.id);
    if (existing) {
      return prevCart.map(item =>
        item.lineId === existing.lineId
          ? { ...item, quantity: parseFloat((item.quantity + qty).toFixed(3)) }
          : item
      );
    }
    return [...prevCart, makeCartLine(product, qty, priceMode)];
  };

  const addToCart = (product: Product, customQty?: number) => {
    if (!session.isOpen) {
      alert('Debes abrir la caja primero');
      return;
    }

    if (product.unit === 'KILO' && customQty === undefined) {
      let qty = 1.0;
      if (scaleConfig?.enabled && (scaleConfig.mode === 'DIRECT' || scaleConfig.mode === 'BOTH')) {
        let w = liveScaleWeight > 0 ? liveScaleWeight : ScaleService.getLastWeight();
        if (w <= 0 && scaleConfig.directConfig.connectionType === 'SIMULATED') {
          w = ScaleService.simulateReadWeight();
        }
        if (w > 0) {
          qty = w;
          AudioHelper.playScanBeep();
          setCart(prevCart => mergeIntoCart(prevCart, product, qty));
          return;
        }
      }
      setWeightProduct(product);
      setManualWeight('1.000');
      return;
    }

    const qtyToAdd = customQty ?? 1;
    AudioHelper.playScanBeep();
    setCart(prevCart => mergeIntoCart(prevCart, product, qtyToAdd));
  };

  const removeFromCart = (lineId: string) => {
    setCart(prevCart => prevCart.filter(item => item.lineId !== lineId));
  };

  const minQtyForLine = (item: CartItem) =>
    item.priceMode === 'MAYORISTA' && hasWholesalePrice(item)
      ? Number(item.wholesaleMinQty)
      : (item.unit === 'UNIDAD' ? 1 : 0.001);

  const updateQuantity = (lineId: string, delta: number) => {
    setCart(prevCart => prevCart.map(item => {
      if (item.lineId === lineId) {
        const step = item.unit === 'UNIDAD' ? 1 : 0.1;
        const min = item.priceMode === 'MAYORISTA' && hasWholesalePrice(item)
          ? Number(item.wholesaleMinQty)
          : step;
        const newQty = Math.max(min, item.quantity + (delta * step));
        return { ...item, quantity: parseFloat(newQty.toFixed(3)) };
      }
      return item;
    }));
  };

  const updateQuantityDirect = (lineId: string, qty: number) => {
    setCart(prevCart => prevCart.map(item => {
      if (item.lineId === lineId) {
        return { ...item, quantity: parseFloat(Math.max(minQtyForLine(item), qty).toFixed(3)) };
      }
      return item;
    }));
  };

  const getItemPrice = (item: CartItem): number => {
    if (!hasWholesalePrice(item)) return item.price;
    if (item.priceMode === 'MINORISTA') return item.price;
    if (item.priceMode === 'MAYORISTA') return Number(item.wholesalePrice);
    return item.quantity >= Number(item.wholesaleMinQty) ? Number(item.wholesalePrice) : item.price;
  };

  const lineIsWholesale = (item: CartItem) => hasWholesalePrice(item) && getItemPrice(item) !== item.price;

  // Un mismo producto puede estar en varias líneas (pack + suelto): el stock
  // debe descontarse por producto, no por línea.
  const totalQtyForProduct = (productId: string) =>
    cart.filter(item => item.id === productId).reduce((sum, item) => sum + item.quantity, 0);

  // Duplica la línea justo debajo para poder cobrar el mismo producto con el otro
  // tipo de precio: si estaba en mayorista crea una línea suelta (minorista, 1 ud)
  // y si estaba en minorista crea una línea pack (mayorista, cantidad mínima).
  const duplicateCartLine = (item: CartItem) => {
    const wholesaleNow = lineIsWholesale(item);
    const nextMode: PriceMode = wholesaleNow ? 'MINORISTA' : 'MAYORISTA';
    const qty = nextMode === 'MAYORISTA' && hasWholesalePrice(item)
      ? Math.max(1, Number(item.wholesaleMinQty))
      : 1;

    setCart(prevCart => {
      const index = prevCart.findIndex(i => i.lineId === item.lineId);
      if (index < 0) return prevCart;
      const copy: CartItem = {
        ...item,
        lineId: crypto.randomUUID(),
        quantity: parseFloat(qty.toFixed(3)),
        priceMode: hasWholesalePrice(item) ? nextMode : 'AUTO'
      };
      const next = [...prevCart];
      next.splice(index + 1, 0, copy);
      return next;
    });
    AudioHelper.playScanBeep();
  };

  // Cambia el precio de esa línea específica sin afectar a las demás.
  const toggleLinePriceMode = (lineId: string) => {
    setCart(prevCart => prevCart.map(item => {
      if (item.lineId !== lineId || !hasWholesalePrice(item)) return item;
      const nextMode: PriceMode = lineIsWholesale(item) ? 'MINORISTA' : 'MAYORISTA';
      const qty = nextMode === 'MAYORISTA'
        ? Math.max(item.quantity, Number(item.wholesaleMinQty))
        : item.quantity;
      return { ...item, priceMode: nextMode, quantity: parseFloat(qty.toFixed(3)) };
    }));
  };

  const total = cart.reduce((sum, item) => sum + (getItemPrice(item) * item.quantity), 0);
  const totalCost = cart.reduce((sum, item) => sum + (item.costPrice * item.quantity), 0);
  const profit = total - totalCost;

  // ── Mixed payment (split) calculations ──
  const splitTotal = SPLIT_METHODS.reduce((sum, m) => sum + parseMoney(splitAmounts[m.key]), 0);
  const splitRemaining = Math.max(0, Math.round((total - splitTotal) * 100) / 100);
  const splitCash = parseMoney(splitAmounts.EFECTIVO);
  const splitCredit = parseMoney(splitAmounts.CUENTA_CORRIENTE);
  const splitCashReceived = Number(amountPaid) > 0 ? Number(amountPaid) : splitCash;
  const splitChange = splitCash > 0 ? Math.max(0, splitCashReceived - splitCash) : 0;
  const splitItems = SPLIT_METHODS
    .map(m => ({ method: m.key, label: PAYMENT_LABELS[m.key], amount: parseMoney(splitAmounts[m.key]) }))
    .filter(item => item.amount > 0);

  const change = paymentMethod === 'MIXTO'
    ? splitChange
    : (Number(amountPaid) > 0 ? Number(amountPaid) - total : 0);

  const paymentLines = paymentMethod === 'MIXTO'
    ? splitItems.map(item => ({ label: item.label, amount: item.amount }))
    : [{ label: PAYMENT_LABELS[paymentMethod], amount: Number(amountPaid) || total }];

  const setSplitAmount = (key: SplitMethod, value: string) => {
    const clean = value.replace(/[^\d.,]/g, '');
    setSplitAmounts(prev => ({ ...prev, [key]: clean }));
  };

  const selectPaymentMethod = (method: PaymentMethod) => {
    setPaymentMethod(method);
    // Avoid carrying a stale "cash received" value between payment modes.
    setAmountPaid('');
  };

  React.useEffect(() => {
    broadcastChannelRef.current = new BroadcastChannel('pos_display_channel');
    return () => {
      broadcastChannelRef.current?.close();
    };
  }, []);

  React.useEffect(() => {
    if (broadcastChannelRef.current) {
      broadcastChannelRef.current.postMessage({
        type: 'STATE_UPDATE',
        cart,
        total,
        paymentMethod,
        isWaitingForMP,
        change,
        amountPaid,
        isFinished,
        mpInitPoint,
        mpQrData,
        mpQrImage,
        showQrOnCustomerDisplay: isPro
      });
    }
  }, [cart, total, paymentMethod, isWaitingForMP, change, amountPaid, isFinished, mpInitPoint, mpQrData, mpQrImage, isPro]);

  // Handle request for state from newly opened display tab
  React.useEffect(() => {
    const handleMessage = (e: MessageEvent) => {
      if (e.data?.type === 'REQUEST_STATE' && broadcastChannelRef.current) {
        broadcastChannelRef.current.postMessage({
          type: 'STATE_UPDATE',
          cart,
          total,
          paymentMethod,
          isWaitingForMP,
          change,
          amountPaid,
          isFinished,
          mpInitPoint,
          mpQrData,
          mpQrImage,
          showQrOnCustomerDisplay: isPro
        });
      }
    };
    if (broadcastChannelRef.current) {
      broadcastChannelRef.current.addEventListener('message', handleMessage);
      return () => broadcastChannelRef.current?.removeEventListener('message', handleMessage);
    }
  }, [cart, total, paymentMethod, isWaitingForMP, change, amountPaid, isFinished, mpInitPoint, mpQrData, mpQrImage, isPro]);

  const finalizeTransaction = async () => {
    if (!user) {
      alert('Debe iniciar sesión para realizar ventas.');
      return;
    }

    try {
      // 1. Subscription verification (bypassed if already active Standard/Pro to avoid blocking database queries)
      const isLocallyActive = Boolean(user?.subActive && user?.subExpiresAt && new Date(user.subExpiresAt) > new Date() && user?.plan !== 'FREE');

      if (!isLocallyActive) {
        const [{ count: salesCount }, { data: liveTenant }] = await Promise.all([
          supabase
            .from('Sale')
            .select('*', { count: 'exact', head: true })
            .eq('tenantId', user.tenantId),
          supabase
            .from('Tenant')
            .select('plan, subActive, subExpiresAt')
            .eq('id', user.tenantId)
            .single()
        ]);

        const effectivePlan = liveTenant?.plan || user?.plan || 'FREE';
        const liveExpiresAt = liveTenant?.subExpiresAt || user?.subExpiresAt;
        const isLiveExpired = liveExpiresAt ? new Date(liveExpiresAt) <= new Date() : false;
        const hasLiveActiveSub = Boolean(liveTenant?.subActive && !isLiveExpired);
        const isLiveTrialActive = effectivePlan === 'FREE' && !isLiveExpired && ((salesCount ?? 0) < 50);
        const isLiveBlocked = !hasLiveActiveSub && !isLiveTrialActive;

        // Auto-sync database if it expired
        if (liveTenant?.subActive && isLiveExpired) {
          supabase
            .from('Tenant')
            .update({ subActive: false })
            .eq('id', user.tenantId)
            .then();
          useAuthStore.getState().setSubscriptionActive(false);
        }

        if (isLiveBlocked) {
          alert('Tu período de facturación ha vencido o has alcanzado el límite de ventas permitidas. Por favor, activa o renueva tu suscripción para continuar.');
          return;
        }
      }

      const newSaleId = crypto.randomUUID();

      // Payment breakdown: single method or a combination of methods (MIXTO)
      const isMixed = paymentMethod === 'MIXTO';
      const paymentParts = isMixed
        ? splitItems
        : [{ method: paymentMethod as SplitMethod, label: PAYMENT_LABELS[paymentMethod], amount: total }];
      const cashPart = paymentParts.filter(p => p.method === 'EFECTIVO').reduce((sum, p) => sum + p.amount, 0);
      const creditPart = paymentParts.filter(p => p.method === 'CUENTA_CORRIENTE').reduce((sum, p) => sum + p.amount, 0);
      const receivedCash = isMixed
        ? (cashPart > 0 ? splitCashReceived : total)
        : (Number(amountPaid) > 0 ? Number(amountPaid) : total);
      const saleChange = isMixed
        ? splitChange
        : (Number(amountPaid) > 0 ? Number(amountPaid) - total : 0);
      const salePaymentCode: 'CASH' | 'TRANSFER' | 'CREDIT' =
        cashPart > 0 ? 'CASH' : creditPart >= total - 0.05 ? 'CREDIT' : 'TRANSFER';

      // 2. Optimistic UI update: reduce stock immediately in memory
      useInventoryStore.setState((state) => ({
        products: state.products.map(p => {
          const qty = totalQtyForProduct(p.id);
          return qty > 0 ? { ...p, stock: Math.max(0, p.stock - qty) } : p;
        })
      }));

      if (creditPart > 0 && selectedCustomerId) {
        useCustomerStore.setState((state) => ({
          customers: state.customers.map(c => c.id === selectedCustomerId ? { ...c, debt: (c.debt || 0) + creditPart } : c)
        }));
      }

      // 3. Insert Sale header first (required so SaleItem foreign key constraint is satisfied)
      const { error: saleErr } = await supabase
        .from('Sale')
        .insert({
          id: newSaleId,
          total: Number(total),
          subtotal: Number(total),
          discount: 0,
          paymentMethod: salePaymentCode,
          customerId: selectedCustomerId || null,
          sellerId: user.id,
          tenantId: user.tenantId,
          receivedAmount: receivedCash,
          changeAmount: saleChange,
          status: 'COMPLETED',
          updatedAt: new Date().toISOString()
        });

      if (saleErr) throw saleErr;

      // 4. In parallel: insert SaleItems, update stock for all products, and update customer debt
      const itemsInsertPromise = supabase
        .from('SaleItem')
        .insert(cart.map(item => ({
          id: crypto.randomUUID(),
          saleId: newSaleId,
          productId: item.id,
          quantity: Number(item.quantity),
          price: Number(getItemPrice(item)),
          costPrice: Number(item.costPrice)
        })));

      const productIds = Array.from(new Set(cart.map(item => item.id)));
      const stockUpdatePromises = productIds.map((productId) => {
        const localProd = products.find(p => p.id === productId);
        const fallbackProd = cart.find(item => item.id === productId);
        const currentStock = localProd ? localProd.stock : (fallbackProd?.stock ?? 0);
        return supabase
          .from('Product')
          .update({ stock: Math.max(0, currentStock - totalQtyForProduct(productId)) })
          .eq('id', productId);
      });

      const customerUpdatePromise = (creditPart > 0 && selectedCustomerId)
        ? (async () => {
          const { data: cust, error: custFetchErr } = await supabase
            .from('Customer')
            .select('balance')
            .eq('id', selectedCustomerId)
            .eq('tenantId', user.tenantId)
            .single();
          if (custFetchErr) return { error: custFetchErr };
          const currentBalance = Number(cust?.balance) || 0;
          return supabase
            .from('Customer')
            .update({ balance: Number((currentBalance + creditPart).toFixed(2)) })
            .eq('id', selectedCustomerId)
            .eq('tenantId', user.tenantId);
        })()
        : Promise.resolve({ error: null });

      // Wait for items, stock updates, and customer balance in parallel
      const results = await Promise.all([
        itemsInsertPromise,
        customerUpdatePromise,
        ...stockUpdatePromises
      ]);
      const itemsRes = results[0];
      const customerRes = results[1];

      if (itemsRes && (itemsRes as any).error) throw (itemsRes as any).error;
      if (customerRes && (customerRes as any).error) {
        console.error('Error updating customer balance:', (customerRes as any).error);
        alert('La venta se registró, pero no se pudo actualizar la deuda del cliente. Revisa el saldo en Clientes.');
      }

      // 4. INSTANT TRANSITION: Open invoice & options modal immediately!
      setSaleId(newSaleId);
      setIsFinished(true);
      AudioHelper.playSuccessBeep();
      setIsWaitingForMP(false);
      setIsSubmitting(false);

      // 5. Register in cash store — one movement per payment method so arqueos stay exact
      const customer = customers.find(c => c.id === selectedCustomerId);
      const customerName = customer ? customer.name : '';
      const mixedLabel = isMixed
        ? paymentParts.map(p => `${p.label} $${p.amount.toLocaleString()}`).join(' + ')
        : '';

      let allocatedProfit = 0;
      for (let index = 0; index < paymentParts.length; index++) {
        const part = paymentParts[index];
        const isLastPart = index === paymentParts.length - 1;
        let partProfit: number;
        if (isLastPart) {
          partProfit = parseFloat((profit - allocatedProfit).toFixed(2));
        } else {
          partProfit = total > 0 ? parseFloat((profit * (part.amount / total)).toFixed(2)) : 0;
          allocatedProfit = parseFloat((allocatedProfit + partProfit).toFixed(2));
        }

        // Sequential so the running cash balance accumulates correctly across parts.
        await addTransaction({
          type: 'VENTA',
          amount: part.amount,
          profit: partProfit,
          method: part.method,
          description: `Venta ${newSaleId}${customerName ? ` (Cliente: ${customerName})` : ''}${note ? ' - ' + note : ''}${isMixed ? ` · Mixto: ${mixedLabel}` : ''}`,
          details: {
            items: cart.map(item => ({
              name: item.name,
              quantity: item.quantity,
              price: getItemPrice(item),
              priceMode: item.priceMode,
              category: item.category
            })),
            saleId: newSaleId,
            note: note,
            customerId: selectedCustomerId,
            ...(isMixed ? { mixed: true, breakdown: paymentParts } : {})
          }
        });
      }

      // 6. Background sync to maintain perfect state without freezing UI
      useInventoryStore.getState().fetchProducts().catch(console.error);
      useCustomerStore.getState().fetchCustomers().catch(console.error);

      // Dynamic database-backed salesCount increment
      const currentAuth = useAuthStore.getState();
      if (currentAuth.user) {
        currentAuth.setAuth({
          ...currentAuth.user,
          salesCount: (currentAuth.user.salesCount || 0) + 1
        }, currentAuth.token || '');
      }

      useSettingsStore.getState().incrementSales();
    } catch (error: any) {
      console.error('Error finalizando la venta:', error);
      alert(`Hubo un error al procesar la venta: ${error.message || 'Error inesperado'}`);
      setIsSubmitting(false);
    }
  };

  const approveSale = async (targetSaleId: string) => {
    if ((window as any).mpPollInterval) {
      clearInterval((window as any).mpPollInterval);
      (window as any).mpPollInterval = null;
    }

    try {
      // 1. Optimistic local stock update
      useInventoryStore.setState((state) => ({
        products: state.products.map(p => {
          const qty = totalQtyForProduct(p.id);
          return qty > 0 ? { ...p, stock: Math.max(0, p.stock - qty) } : p;
        })
      }));

      // 2. Mark sale as completed, insert items & decrement physical stock in parallel
      const saleUpdatePromise = supabase
        .from('Sale')
        .update({ status: 'COMPLETED' })
        .eq('id', targetSaleId);

      const itemsPromise = supabase
        .from('SaleItem')
        .insert(cart.map(item => ({
          id: crypto.randomUUID(),
          saleId: targetSaleId,
          productId: item.id,
          quantity: Number(item.quantity),
          price: Number(getItemPrice(item)),
          costPrice: Number(item.costPrice)
        })));

      const productIds = Array.from(new Set(cart.map(item => item.id)));
      const stockPromises = productIds.map((productId) => {
        const localProd = products.find(p => p.id === productId);
        const fallbackProd = cart.find(item => item.id === productId);
        const currentStock = localProd ? localProd.stock : (fallbackProd?.stock ?? 0);
        return supabase
          .from('Product')
          .update({ stock: Math.max(0, currentStock - totalQtyForProduct(productId)) })
          .eq('id', productId);
      });

      await Promise.all([saleUpdatePromise, itemsPromise, ...stockPromises]);

      // 3. INSTANT TRANSITION: Open invoice & options immediately!
      setIsFinished(true);
      setIsWaitingForMP(false);
      setMpInitPoint('');
      setMpQrData('');
      setMpQrImage('');
      AudioHelper.playSuccessBeep();
      useSettingsStore.getState().incrementSales();

      // 4. Register local cash transaction
      const customer = customers.find(c => c.id === selectedCustomerId);
      const customerName = customer ? customer.name : '';

      addTransaction({
        type: 'VENTA',
        amount: total,
        profit: profit,
        method: 'MERCADOPAGO',
        description: `Venta QR MP ${targetSaleId.substring(0, 8)} ${customerName ? `(Cliente: ${customerName})` : ''} ${note ? '- ' + note : ''}`,
        details: {
          items: cart.map(item => ({
            name: item.name,
            quantity: item.quantity,
            price: getItemPrice(item),
            priceMode: item.priceMode,
            category: item.category
          })),
          saleId: targetSaleId,
          note: 'Cobro con QR Mercado Pago',
          customerId: selectedCustomerId
        }
      });

      // 5. Background sync
      useInventoryStore.getState().fetchProducts().catch(console.error);
      useCustomerStore.getState().fetchCustomers().catch(console.error);
    } catch (err) {
      console.error('Error aprobando venta:', err);
      alert('Error registrando la venta. Revise la conexión e intente nuevamente.');
    }
  };

  const validatePaymentSelection = (): string | null => {
    if (paymentMethod === 'MIXTO') {
      if (splitItems.length === 0) {
        return 'Ingresa al menos un importe en el pago mixto.';
      }
      if (Math.abs(splitTotal - total) > 0.05) {
        const missing = Math.max(0, total - splitTotal);
        const excess = Math.max(0, splitTotal - total);
        return `El pago mixto debe sumar $${total.toLocaleString()}. Asignado: $${splitTotal.toLocaleString()}` +
          (missing > 0 ? ` (faltan $${missing.toLocaleString()})` : ` (sobran $${excess.toLocaleString()})`) + '.';
      }
      if (splitCredit > 0 && !selectedCustomerId) {
        return 'Selecciona un cliente para la parte pagada con Cuenta Corriente.';
      }
      if (splitCash > 0 && Number(amountPaid) > 0 && Number(amountPaid) < splitCash) {
        return 'El efectivo recibido es menor a la parte asignada en efectivo.';
      }
    }

    if (paymentMethod === 'CUENTA_CORRIENTE' && !selectedCustomerId) {
      return 'Debes seleccionar un cliente para cobrar con Cuenta Corriente.';
    }

    const creditAmount = paymentMethod === 'CUENTA_CORRIENTE'
      ? total
      : (paymentMethod === 'MIXTO' ? splitCredit : 0);

    if (creditAmount > 0 && selectedCustomerId) {
      const targetCustomer = customers.find(c => c.id === selectedCustomerId);
      if (targetCustomer && targetCustomer.limit > 0) {
        const availableCredit = Math.max(0, targetCustomer.limit - targetCustomer.debt);
        if (creditAmount > availableCredit + 0.05) {
          return `El monto en Cuenta Corriente ($${creditAmount.toLocaleString()}) supera el límite disponible de ${targetCustomer.name} ($${availableCredit.toLocaleString()}).`;
        }
      }
    }

    return null;
  };

  const handleFinishSale = async () => {
    if (isSubmitting) return;

    if (salesBlocked) {
      alert('Tu suscripción ha vencido o el período de prueba ha finalizado. Por favor, activa o renueva tu plan en Facturación para continuar.');
      return;
    }

    const paymentError = validatePaymentSelection();
    if (paymentError) {
      alert(paymentError);
      return;
    }

    if (!user) {
      alert('Debe iniciar sesión para realizar ventas.');
      return;
    }

    setIsSubmitting(true);

    if (paymentMethod === 'MERCADOPAGO') {
      setIsWaitingForMP(true);
      try {
        const pendingSaleId = crypto.randomUUID();
        setSaleId(pendingSaleId);

        // 1. Create pending sale in DB
        const { error: saleErr } = await supabase
          .from('Sale')
          .insert({
            id: pendingSaleId,
            total: Number(total),
            subtotal: Number(total),
            discount: 0,
            paymentMethod: 'TRANSFER',
            customerId: selectedCustomerId || null,
            sellerId: user.id,
            tenantId: user.tenantId,
            receivedAmount: total,
            changeAmount: 0,
            status: 'PENDING',
            updatedAt: new Date().toISOString()
          });

        if (saleErr) throw saleErr;

        const mp = businessInfo?.mercadoPago;
        const token = mp?.accessToken;

        // If a fixed QR image or data was configured in settings, use it as preview
        if (mp?.fixedQrImage) {
          setMpQrImage(mp.fixedQrImage);
        }
        if (mp?.fixedQrData) {
          setMpQrData(mp.fixedQrData);
        }

        const mpItems = cart.map(item => ({
          id: item.id,
          name: item.name,
          price: getItemPrice(item),
          quantity: item.quantity
        }));

        if (token) {
          // 2. If user ID & POS are configured, send order to in-store POS (desk printed QR)
          const externalPos = mp.externalPosId || mp.posId;
          if (mp.userId && externalPos) {
            await MercadoPagoService.createInStoreOrder({
              token,
              userId: mp.userId,
              externalPosId: externalPos,
              saleId: pendingSaleId,
              total,
              items: mpItems
            });
          }

          // 3. Create preference for screen display QR
          const prefRes = await MercadoPagoService.createPreferenceOrder({
            token,
            saleId: pendingSaleId,
            total,
            items: mpItems
          });

          if (prefRes.success && prefRes.initPoint) {
            setMpInitPoint(prefRes.initPoint);
            setMpQrData(prefRes.initPoint);
          }

          // 4. Poll status to auto-approve
          const pollInterval = setInterval(async () => {
            const isApproved = await MercadoPagoService.checkPaymentApproved(token, pendingSaleId);
            if (isApproved) {
              clearInterval(pollInterval);
              (window as any).mpPollInterval = null;
              await approveSale(pendingSaleId);
            }
          }, 2500);

          (window as any).mpPollInterval = pollInterval;
        }

        setIsSubmitting(false);

      } catch (error: any) {
        console.error('Error starting Mercado Pago transaction:', error);
        alert('Hubo un error al preparar el cobro con Mercado Pago. Verifique la conexión.');
        setIsWaitingForMP(false);
        setIsSubmitting(false);
      }
    } else {
      finalizeTransaction();
    }
  };

  const resetPOS = () => {
    if ((window as any).mpPollInterval) {
      clearInterval((window as any).mpPollInterval);
      (window as any).mpPollInterval = null;
    }
    setCart([]);
    setIsCheckoutOpen(false);
    setIsFinished(false);
    setAmountPaid('');
    setNote('');
    setSaleId('');
    setSelectedCustomerId('');
    setMpInitPoint('');
    setMpQrData('');
    setMpQrImage('');
    setTicketSize('80mm');
    setPaymentMethod('EFECTIVO');
    setSplitAmounts({ ...EMPTY_SPLIT });
  };

  const handlePrint = (size: '80mm' | '58mm' = '80mm') => {
    const width = size === '58mm' ? '58mm' : '80mm';
    const fontSize = size === '58mm' ? '8.5pt' : '10pt';
    // Margen derecho ampliado (6mm en 58mm y 8mm en 80mm) para que el cabezal térmico no corte números laterales
    const padding = size === '58mm' ? '3mm 6mm 3mm 5mm' : '4mm 8mm 4mm 6mm';
    const maxChars = size === '58mm' ? 13 : 20;

    const customer = selectedCustomerId
      ? customers.find(c => c.id === selectedCustomerId)?.name
      : null;

    const itemsHtml = cart
      .map(item => `
        <div style="display:flex;justify-content:space-between;font-size:${fontSize};margin-bottom:3px;gap:4px;">
          <span style="overflow:hidden;white-space:nowrap;text-overflow:ellipsis;padding-right:2px;">${item.quantity}x ${item.name.substring(0, maxChars)}${lineIsWholesale(item) ? ' (Mayor)' : ''}</span>
          <span style="white-space:nowrap;font-weight:bold;text-align:right;padding-right:2px;">$${(getItemPrice(item) * item.quantity).toLocaleString()}</span>
        </div>`)
      .join('');

    const hasCash = paymentMethod === 'EFECTIVO' || (paymentMethod === 'MIXTO' && splitCash > 0);
    const changeHtml = hasCash
      ? `<div style="display:flex;justify-content:space-between;font-weight:bold;font-size:${fontSize};padding-right:2px;">
           <span>VUELTO</span><span>$${change.toLocaleString()}</span>
         </div>`
      : '';

    const paymentRowsHtml = paymentLines
      .map(line => `<div class="row"><span>PAGO (${line.label.toUpperCase()})</span><span>$${line.amount.toLocaleString()}</span></div>`)
      .join('');

    const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8"/>
<style>
  @page {
    size: ${width} auto;
    margin: 0;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: 'Courier New', Courier, monospace;
    font-size: ${fontSize};
    width: ${width};
    padding: ${padding};
    color: #000;
    background: #fff;
    word-break: break-word;
  }
  .center { text-align: center; }
  .bold { font-weight: bold; }
  .border-b { border-bottom: 1px dashed #000; padding-bottom: 6px; margin-bottom: 6px; }
  .border-t { border-top: 1px dashed #000; padding-top: 6px; margin-top: 6px; }
  .row { display: flex; justify-content: space-between; font-size: ${fontSize}; margin-bottom: 2px; padding-right: 2px; }
  .total-row { display: flex; justify-content: space-between; font-weight: bold; font-size: ${size === '58mm' ? '9.5pt' : '11.5pt'}; padding-right: 2px; }
  .small { font-size: ${size === '58mm' ? '7pt' : '8.5pt'}; }
  .italic { font-style: italic; }
  .mt { margin-top: 8px; }
</style>
</head>
<body>
  <div class="center border-b">
    <p class="bold" style="font-size:${size === '58mm' ? '9.5pt' : '11.5pt'};text-transform:uppercase;">${businessInfo?.name || 'Comercio'}</p>
    ${businessInfo?.address ? `<p class="small">${businessInfo.address}</p>` : ''}
    ${businessInfo?.taxId ? `<p class="small">CUIT: ${businessInfo.taxId}</p>` : ''}
    ${businessInfo?.phone ? `<p class="small">Tel: ${businessInfo.phone}</p>` : ''}
    ${businessInfo?.email ? `<p class="small">${businessInfo.email}</p>` : ''}
    ${customer ? `<p class="small bold" style="margin-top:4px;">Cliente: ${customer}</p>` : ''}
    <p class="small bold" style="margin-top:4px;">Venta: ${saleId}</p>
    <p class="small">${new Date().toLocaleString()}</p>
  </div>

  <div style="margin-bottom:6px;">${itemsHtml}</div>

  <div class="border-t">
    <div class="total-row"><span>TOTAL</span><span>$${total.toLocaleString()}</span></div>
    ${paymentRowsHtml}
    ${changeHtml}
  </div>

  <div class="center border-t mt italic">
    <p>¡Gracias por su compra!</p>
    <p>Conserve su ticket</p>
  </div>
</body>
</html>`;

    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.top = '-9999px';
    iframe.style.left = '-9999px';
    iframe.style.width = width;
    iframe.style.height = '0';
    iframe.style.border = 'none';
    document.body.appendChild(iframe);

    const doc = iframe.contentDocument || iframe.contentWindow?.document;
    if (!doc) return;
    doc.open();
    doc.write(html);
    doc.close();

    iframe.onload = () => {
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
      setTimeout(() => {
        document.body.removeChild(iframe);
      }, 1000);
    };
  };

  // Fila reutilizable para el carrito de escritorio y el cajón móvil.
  const renderCartItem = (item: CartItem) => {
    const canTogglePrice = hasWholesalePrice(item);
    const wholesaleLine = lineIsWholesale(item);

    return (
      <div key={item.lineId} className="flex items-center gap-2 p-3 bg-slate-50 dark:bg-slate-800/50 rounded-2xl border border-slate-100 dark:border-slate-800">
        <div className="w-10 h-10 bg-white dark:bg-slate-800 rounded-xl flex items-center justify-center text-xl shadow-sm shrink-0">
          {CATEGORY_EMOJIS[item.category]}
        </div>
        <div className="flex-1 min-w-0">
          <p className="font-bold text-slate-900 dark:text-white truncate text-sm">{item.name}</p>
          <p className="text-slate-400 text-xs font-semibold">
            {item.unit === 'KILO'
              ? `${Math.round(item.quantity * 1000)}g x $${getItemPrice(item).toLocaleString()}/Kg`
              : item.unit === 'LITRO'
                ? `${Math.round(item.quantity * 1000)}cc x $${getItemPrice(item).toLocaleString()}/L`
                : `${item.quantity} Ud x $${getItemPrice(item).toLocaleString()}/Ud`}
          </p>
          <div className="flex items-center gap-1.5 flex-wrap mt-0.5">
            <p className="text-blue-600 font-black text-sm">
              ${(getItemPrice(item) * item.quantity).toLocaleString()}
            </p>
            {canTogglePrice && (
              <button
                type="button"
                onClick={() => toggleLinePriceMode(item.lineId)}
                title="Cambiar esta línea entre precio minorista y mayorista"
                className={`px-1.5 py-0.5 rounded-md text-[9px] font-black uppercase tracking-tighter border cursor-pointer transition-colors ${wholesaleLine
                    ? 'bg-blue-50 dark:bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-200 dark:border-blue-500/20'
                    : 'bg-white dark:bg-slate-900 text-slate-500 border-slate-200 dark:border-slate-700 hover:text-blue-600'
                  }`}
              >
                {wholesaleLine ? 'Mayor ⇄' : 'Menor ⇄'}
              </button>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {item.unit === 'KILO' || item.unit === 'LITRO' ? (
            <div className="flex items-center gap-1 bg-white dark:bg-slate-900 p-1.5 rounded-xl border border-slate-100 dark:border-slate-800">
              <QuantityInput
                value={item.quantity}
                unit={item.unit}
                onChange={(qty) => updateQuantityDirect(item.lineId, qty)}
                className="w-14 bg-transparent text-right font-black text-sm outline-none border-b border-dashed border-slate-300 focus:border-blue-500"
              />
              <span className="text-[10px] font-bold text-slate-400 pr-0.5">
                {item.unit === 'KILO' ? 'g' : 'cc'}
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-0.5 bg-white dark:bg-slate-900 p-1 rounded-xl border border-slate-100 dark:border-slate-800">
              <button onClick={() => updateQuantity(item.lineId, -1)} className="p-1 text-slate-400 hover:text-blue-600"><Minus size={15} /></button>
              <QuantityInput
                value={item.quantity}
                unit={item.unit}
                onChange={(qty) => updateQuantityDirect(item.lineId, qty)}
                className="w-7 bg-transparent text-center font-black text-sm outline-none"
              />
              <button onClick={() => updateQuantity(item.lineId, 1)} className="p-1 text-slate-400 hover:text-blue-600"><Plus size={15} /></button>
            </div>
          )}
          <button
            type="button"
            onClick={() => duplicateCartLine(item)}
            title="Duplicar producto en la venta (pack mayorista + suelto minorista)"
            className="p-1.5 text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer"
          >
            <Copy size={15} />
          </button>
          <button
            type="button"
            onClick={() => removeFromCart(item.lineId)}
            title="Quitar esta línea"
            className="p-1.5 text-slate-300 hover:text-red-500 cursor-pointer"
          >
            <Trash2 size={16} />
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="h-[calc(100dvh-56px)] md:h-[calc(100vh-64px)] flex flex-col md:flex-row overflow-hidden bg-slate-50 dark:bg-slate-950 print:bg-white relative">
      {/* Print-only Ticket Wrapper */}
      <div className={`printable-ticket hidden print:block print:absolute print:inset-0 print:z-[200] bg-white mx-auto text-black font-mono ${ticketSize === '58mm' ? 'w-[58mm] pl-3 pr-4 py-2 text-[8pt]' : 'w-[80mm] pl-4 pr-6 py-4 text-[9.5pt]'
        }`}>
        <div className="text-center border-b border-black pb-3 mb-3">
          <p className="font-bold text-sm uppercase leading-tight">{businessInfo?.name || 'Comercio'}</p>
          <p className="text-xs">{businessInfo?.address}</p>
          <p className="text-xs">CUIT: {businessInfo?.taxId}</p>
          <p className="text-xs">Tel: {businessInfo?.phone}</p>
          <p className="text-xs">{businessInfo?.email}</p>
          {selectedCustomerId && (
            <p className="text-xs mt-1 font-bold">Cliente: {customers.find(c => c.id === selectedCustomerId)?.name}</p>
          )}
          <p className="mt-2 text-[10px] font-bold">Venta: {saleId}</p>
          <p className="text-[10px]">{new Date().toLocaleString()}</p>
        </div>
        <div className="space-y-1 mb-3">
          {cart.map(item => (
            <div key={item.lineId} className="flex justify-between text-xs gap-1">
              <span className="truncate pr-1">{item.quantity}x {item.name.substring(0, ticketSize === '58mm' ? 13 : 20)}{lineIsWholesale(item) ? ' (Mayor)' : ''}</span>
              <span className="whitespace-nowrap font-bold pr-1">${(getItemPrice(item) * item.quantity).toLocaleString()}</span>
            </div>
          ))}
        </div>
        <div className="border-t border-black pt-2 space-y-1 text-xs">
          <div className="flex justify-between font-bold text-sm pr-1">
            <span>TOTAL</span>
            <span>${total.toLocaleString()}</span>
          </div>
          {paymentLines.map((line, index) => (
            <div key={index} className="flex justify-between text-xs pr-1">
              <span>PAGO ({line.label})</span>
              <span>${line.amount.toLocaleString()}</span>
            </div>
          ))}
          {(paymentMethod === 'EFECTIVO' || (paymentMethod === 'MIXTO' && splitCash > 0)) && (
            <div className="flex justify-between font-bold pr-1">
              <span>VUELTO</span>
              <span>${change.toLocaleString()}</span>
            </div>
          )}
        </div>
        <div className="text-center mt-4 pt-3 border-t border-black italic text-xs">
          <p>¡Gracias por su compra!</p>
          <p>Conserve su ticket</p>
        </div>
      </div>

      {/* Screen View */}
      <div className="flex-1 flex flex-col min-w-0 border-r border-slate-200 dark:border-slate-800 print:hidden">
        {!session.isOpen && (
          <div className="absolute inset-0 z-50 bg-slate-950/40 backdrop-blur-md flex items-center justify-center p-4 sm:p-6 text-center">
            <div className="bg-white dark:bg-slate-900 p-6 sm:p-12 rounded-3xl sm:rounded-[48px] shadow-2xl max-w-md space-y-4 sm:space-y-6 animate-in zoom-in-95">
              <div className="w-20 h-20 bg-orange-100 dark:bg-orange-500/20 text-orange-600 rounded-full flex items-center justify-center mx-auto">
                <AlertCircle size={40} />
              </div>
              <h2 className="text-2xl font-black text-slate-900 dark:text-white">Caja Cerrada</h2>
              <p className="text-slate-500 font-medium">Debes realizar la apertura de caja para comenzar a realizar ventas.</p>
              <button
                onClick={() => window.location.href = '/cash'}
                className="w-full bg-blue-600 text-white py-4 rounded-2xl font-black hover:bg-blue-700 transition-all shadow-lg shadow-blue-600/20"
              >
                IR A CAJA
              </button>
            </div>
          </div>
        )}

        <div className="p-3 sm:p-6 space-y-3 sm:space-y-6 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 shadow-sm">
          <div className="relative" id="tour-pos-scanner">
            <Search className="absolute left-3.5 top-3 sm:left-4 sm:top-3.5 text-slate-400 w-5 h-5" />
            <input
              type="text"
              placeholder="Escanear código o buscar producto..."
              enterKeyHint="search"
              autoComplete="off"
              className="w-full bg-slate-50 dark:bg-slate-800 border-none rounded-2xl py-3.5 sm:py-4 pl-11 pr-12 sm:px-12 text-base sm:text-lg font-medium text-slate-900 dark:text-white focus:ring-2 focus:ring-blue-500/20 transition-all outline-none"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && searchTerm.trim() !== '') {
                  const term = searchTerm.trim();

                  // 1. Check scale barcode interpretation if scale integration is active
                  if (scaleConfig?.enabled && (scaleConfig.mode === 'BARCODE' || scaleConfig.mode === 'BOTH')) {
                    const scaleResult = ScaleService.parseBarcode(term, scaleConfig.barcodeConfig);
                    if (scaleResult.isScaleBarcode && scaleResult.productCode) {
                      const targetProd = products.find(p =>
                        p.barcode === scaleResult.productCode ||
                        p.barcode.endsWith(scaleResult.productCode!) ||
                        p.barcode === (scaleConfig.barcodeConfig.prefix + scaleResult.productCode)
                      );

                      if (targetProd) {
                        let qty = 1;
                        if (scaleResult.valueType === 'PRICE_CENTS' && scaleResult.pricePaid && targetProd.price > 0) {
                          qty = parseFloat((scaleResult.pricePaid / targetProd.price).toFixed(3));
                        } else if (scaleResult.valueType === 'WEIGHT_GRAMS' && scaleResult.weightKg) {
                          qty = scaleResult.weightKg;
                        }
                        addToCart(targetProd, qty);
                        setSearchTerm('');
                        return;
                      } else {
                        alert(`No se encontró ningún producto registrado con el código de balanza #${scaleResult.productCode}`);
                        setSearchTerm('');
                        return;
                      }
                    }
                  }

                  // 2. Fallback to normal product barcode matching
                  const exactMatch = products.find(p => p.barcode === term);
                  if (exactMatch) {
                    addToCart(exactMatch);
                    setSearchTerm('');
                  } else if (filteredProducts.length === 1) {
                    addToCart(filteredProducts[0]);
                    setSearchTerm('');
                  }
                }
              }}
            />
            <div className="absolute right-3 top-3 sm:right-4 sm:top-3.5 flex items-center gap-2">
              {scaleConfig?.enabled && (
                <div
                  onClick={async () => {
                    if (scaleConfig.directConfig.connectionType === 'SIMULATED') {
                      ScaleService.simulateReadWeight();
                    } else {
                      await ScaleService.connectDirectScale(scaleConfig.directConfig.baudRate);
                    }
                  }}
                  className={`flex items-center gap-1.5 px-3 py-1 rounded-xl text-xs font-bold cursor-pointer transition-all ${isScaleConnected ? 'bg-emerald-500/10 text-emerald-600 border border-emerald-500/20' : 'bg-slate-100 dark:bg-slate-800 text-slate-500'
                    }`}
                  title="Estado de la balanza. Haz clic para probar/conectar."
                >
                  <Scale size={14} className={isScaleConnected ? 'text-emerald-500' : 'text-slate-400'} />
                  <span className="hidden sm:inline">
                    {isScaleConnected ? `Balanza (${liveScaleWeight.toFixed(3)} Kg)` : 'Balanza Activa'}
                  </span>
                </div>
              )}
              <div className="p-1 bg-blue-600 rounded-lg text-white">
                <ScanBarcode size={20} />
              </div>
            </div>
          </div>

          <div className="flex gap-2 overflow-x-auto pb-2 scrollbar-hide" id="tour-pos-categories">
            <CategoryTab
              label="Todos"
              active={selectedCategory === 'Todos'}
              onClick={() => setSelectedCategory('Todos')}
            />
            {(Object.keys(CATEGORY_EMOJIS) as ProductCategory[]).map(cat => (
              <CategoryTab
                key={cat}
                label={cat}
                emoji={CATEGORY_EMOJIS[cat]}
                active={selectedCategory === cat}
                onClick={() => setSelectedCategory(cat)}
              />
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-3 pb-[calc(180px+env(safe-area-inset-bottom))] sm:p-6 sm:pb-6">
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 gap-2.5 sm:gap-4">
            {filteredProducts.map(product => (
              <button
                key={product.id}
                onClick={() => addToCart(product)}
                disabled={product.stock <= 0}
                className={`bg-white dark:bg-slate-900 p-3 sm:p-4 rounded-3xl sm:rounded-[32px] border border-slate-200 dark:border-slate-800 hover:border-blue-500 hover:shadow-xl active:scale-[0.98] transition-all text-left group relative overflow-hidden ${product.stock <= 0 ? 'opacity-50 grayscale cursor-not-allowed' : ''}`}
              >
                <div className="w-10 h-10 sm:w-12 sm:h-12 bg-slate-50 dark:bg-slate-800 rounded-xl sm:rounded-2xl flex items-center justify-center text-xl sm:text-2xl mb-2 sm:mb-4">
                  {CATEGORY_EMOJIS[product.category]}
                </div>
                <h3 className="font-bold text-sm sm:text-base text-slate-900 dark:text-white line-clamp-2 h-9 sm:h-10 mb-1.5 sm:mb-2 leading-tight">
                  {product.name}
                </h3>
                <p className="text-base sm:text-xl font-black text-blue-600 pr-7 sm:pr-0">
                  ${product.price.toLocaleString()}
                  <span className="text-[10px] sm:text-xs text-slate-400 font-medium ml-1">
                    / {product.unit === 'KILO' ? 'Kg' : product.unit === 'LITRO' ? 'L' : 'Ud'}
                  </span>
                </p>
                <span className="sm:hidden absolute bottom-3 right-3 w-7 h-7 rounded-full bg-blue-600 text-white flex items-center justify-center shadow-md shadow-blue-600/30">
                  <Plus size={16} strokeWidth={3} />
                </span>
                {product.stock <= product.minStock && (
                  <span className="absolute top-4 right-4 flex h-2 w-2">
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-orange-400 opacity-75"></span>
                    <span className="relative inline-flex rounded-full h-2 w-2 bg-orange-500"></span>
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Cart Side */}
      <div className="hidden md:flex w-[420px] bg-white dark:bg-slate-900 flex-col shadow-2xl z-10 print:hidden">
        <div className="p-6 border-b border-slate-100 dark:border-slate-800 flex justify-between items-center">
          <h2 className="text-xl font-black text-slate-900 dark:text-white flex items-center gap-2">
            <ShoppingCart size={24} className="text-blue-600" /> Venta Actual
          </h2>
          <span className="bg-blue-50 dark:bg-blue-500/10 text-blue-600 px-3 py-1 rounded-full text-xs font-black">
            {cart.length} ITEMS
          </span>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-3" id="tour-pos-cart">
          {cart.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-slate-300 dark:text-slate-700 space-y-4">
              <ShoppingCart size={64} strokeWidth={1} />
              <p className="font-bold text-lg text-slate-400">Escanee productos para empezar</p>
            </div>
          ) : (
            cart.map(renderCartItem)
          )}
        </div>

        <div className="p-6 bg-slate-50 dark:bg-slate-800/30 border-t border-slate-200 dark:border-slate-800 space-y-4">
          <div className="flex justify-between items-center text-slate-900 dark:text-white">
            <span className="text-lg font-black">TOTAL</span>
            <span className="text-3xl font-black text-blue-600 tracking-tighter">${total.toLocaleString()}</span>
          </div>

          {salesBlocked ? (
            <button
              onClick={() => window.location.href = '/billing'}
              className="w-full bg-gradient-to-r from-red-600 to-amber-600 text-white py-5 rounded-[24px] font-black text-lg hover:from-red-500 hover:to-amber-500 transition-all shadow-xl shadow-red-600/20 flex items-center justify-center gap-2"
            >
              VENTAS BLOQUEADAS (ACTIVA PLAN)
            </button>
          ) : (
            <button
              id="tour-pos-cobrar"
              disabled={cart.length === 0}
              onClick={() => setIsCheckoutOpen(true)}
              className="w-full bg-blue-600 text-white py-5 rounded-[24px] font-black text-xl hover:bg-blue-700 transition-all shadow-xl shadow-blue-600/20 disabled:opacity-50"
            >
              PAGAR AHORA
            </button>
          )}
        </div>
      </div>

      {/* Mobile Mini-Cart: siempre visible con lo que se va agregando.
          Queda por encima del botón central "Vender" de la navegación. */}
      {cart.length > 0 && (
        <div className="md:hidden fixed bottom-[calc(104px+env(safe-area-inset-bottom))] left-2 right-2 z-40 animate-in fade-in slide-in-from-bottom-4">
          <button
            onClick={() => setIsMobileCartOpen(true)}
            className="w-full bg-white dark:bg-slate-900 border border-blue-200 dark:border-blue-500/30 rounded-2xl px-2.5 py-2 flex items-center gap-2.5 shadow-xl shadow-slate-900/10 active:scale-[0.99] transition-all cursor-pointer"
          >
            <span className="relative shrink-0 w-9 h-9 rounded-xl bg-blue-600 text-white flex items-center justify-center">
              <ShoppingCart size={18} />
              <span className="absolute -top-1.5 -right-1.5 min-w-[18px] h-[18px] px-1 rounded-full bg-orange-500 text-white text-[10px] font-black flex items-center justify-center border-2 border-white dark:border-slate-900">
                {cart.length}
              </span>
            </span>

            <span className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto scrollbar-hide">
              {cart.map(item => (
                <span
                  key={item.lineId}
                  className="shrink-0 bg-slate-100 dark:bg-slate-800 rounded-lg px-2 py-1 text-[11px] font-bold text-slate-700 dark:text-slate-200 whitespace-nowrap"
                >
                  {item.name.substring(0, 14)} <b className="text-blue-600 dark:text-blue-400">×{item.quantity}</b>
                </span>
              ))}
            </span>

            <span className="shrink-0 text-right pl-1 border-l border-slate-200 dark:border-slate-700">
              <span className="block text-sm font-black text-blue-600 leading-none">${total.toLocaleString()}</span>
              <span className="text-[9px] font-black uppercase tracking-wide text-slate-400">Ver ↑</span>
            </span>
          </button>
        </div>
      )}

      {/* Mobile Cart Drawer */}
      {isMobileCartOpen && (
        <div className="fixed inset-0 z-50 md:hidden bg-slate-950/60 backdrop-blur-sm flex items-end justify-center transition-opacity duration-300" onClick={() => setIsMobileCartOpen(false)}>
          <div
            className="w-full h-[85dvh] bg-white dark:bg-slate-900 rounded-t-[32px] flex flex-col shadow-2xl animate-in slide-in-from-bottom duration-300 overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Tirador estilo bottom sheet */}
            <div className="flex justify-center pt-2.5 pb-1 shrink-0">
              <span className="h-1 w-10 rounded-full bg-slate-300 dark:bg-slate-700" />
            </div>
            <div className="px-4 pb-3 border-b border-slate-100 dark:border-slate-800 flex justify-between items-center shrink-0">
              <h2 className="text-lg sm:text-xl font-black text-slate-900 dark:text-white flex items-center gap-2">
                <ShoppingCart size={22} className="text-blue-600" /> Venta Actual
              </h2>
              <button
                onClick={() => setIsMobileCartOpen(false)}
                className="p-2.5 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-full text-slate-500 cursor-pointer"
              >
                <X size={24} />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {cart.map(renderCartItem)}
            </div>

            <div className="p-4 sm:p-6 bg-slate-50 dark:bg-slate-800/30 border-t border-slate-200 dark:border-slate-800 space-y-3 sm:space-y-4 pb-[calc(16px+env(safe-area-inset-bottom))]">
              <div className="flex justify-between items-center text-slate-900 dark:text-white">
                <span className="text-lg font-black">TOTAL</span>
                <span className="text-3xl font-black text-blue-600 tracking-tighter">${total.toLocaleString()}</span>
              </div>

              {salesBlocked ? (
                <button
                  onClick={() => window.location.href = '/billing'}
                  className="w-full bg-gradient-to-r from-red-600 to-amber-600 text-white py-5 rounded-[24px] font-black text-lg hover:from-red-500 hover:to-amber-500 transition-all shadow-xl shadow-red-600/20 flex items-center justify-center gap-2 cursor-pointer"
                >
                  VENTAS BLOQUEADAS (ACTIVA PLAN)
                </button>
              ) : (
                <button
                  disabled={cart.length === 0}
                  onClick={() => {
                    setIsMobileCartOpen(false);
                    setIsCheckoutOpen(true);
                  }}
                  className="w-full bg-blue-600 text-white py-4 rounded-2xl font-black text-base sm:text-xl hover:bg-blue-700 transition-all shadow-xl shadow-blue-600/20 disabled:opacity-50 cursor-pointer"
                >
                  PAGAR AHORA
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Checkout Modal */}
      {isCheckoutOpen && (
        <div className="fixed inset-0 z-[100] flex items-end sm:items-center justify-center sm:p-6 bg-slate-950/70 backdrop-blur-sm print:hidden">
          <div className="bg-white dark:bg-slate-900 w-full h-[100dvh] sm:h-auto max-w-4xl rounded-t-3xl sm:rounded-[40px] shadow-2xl overflow-hidden flex flex-col md:flex-row max-h-[100dvh] sm:max-h-[90vh] pt-[env(safe-area-inset-top)] sm:pt-0">
            {!isFinished && !isWaitingForMP ? (
              <>
                <div className="flex-1 p-4 sm:p-8 space-y-5 sm:space-y-8 overflow-y-auto">
                  <div className="flex justify-between items-center">
                    <h2 className="text-xl sm:text-2xl font-black text-slate-900 dark:text-white">Finalizar Venta</h2>
                    <button onClick={() => setIsCheckoutOpen(false)} className="p-2.5 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-full"><X size={22} /></button>
                  </div>
                  <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
                    <PaymentMethodBtn active={paymentMethod === 'EFECTIVO'} onClick={() => selectPaymentMethod('EFECTIVO')} icon={<Banknote size={24} />} label="Efectivo" />
                    <PaymentMethodBtn active={paymentMethod === 'TRANSFERENCIA'} onClick={() => selectPaymentMethod('TRANSFERENCIA')} icon={<SendHorizontal size={24} />} label="Transf." />
                    <PaymentMethodBtn active={paymentMethod === 'DEBITO'} onClick={() => selectPaymentMethod('DEBITO')} icon={<CreditCard size={24} />} label="Débito" />
                    <PaymentMethodBtn active={paymentMethod === 'MERCADOPAGO'} onClick={() => selectPaymentMethod('MERCADOPAGO')} icon={<QrCode size={24} className="text-[#009EE3]" />} label="Pago con QR" />
                    {isStandardOrPro && (
                      <PaymentMethodBtn active={paymentMethod === 'CUENTA_CORRIENTE'} onClick={() => selectPaymentMethod('CUENTA_CORRIENTE')} icon={<UserPlus size={24} />} label="Cta. Cte" />
                    )}
                    <PaymentMethodBtn active={paymentMethod === 'MIXTO'} onClick={() => selectPaymentMethod('MIXTO')} icon={<Wallet size={24} />} label="Mixto" />
                  </div>

                  {paymentMethod === 'MERCADOPAGO' && (
                    <div className="bg-[#009EE3]/10 p-4 sm:p-6 rounded-2xl sm:rounded-[32px] border border-[#009EE3]/20 space-y-3">
                      <div className="flex items-center gap-2 text-[#009EE3]">
                        <QrCode size={20} />
                        <p className="text-xs font-black uppercase tracking-widest">Cobro con QR Mercado Pago</p>
                      </div>
                      <p className="text-slate-600 dark:text-slate-300 text-sm font-medium">
                        Al confirmar, se preparará el cobro por <strong>${total.toLocaleString()}</strong>. El cliente podrá escanear el QR físico de tu mostrador o el QR que aparecerá en pantalla.
                      </p>
                    </div>
                  )}

                  {paymentMethod === 'CUENTA_CORRIENTE' && (
                    <div className="bg-orange-50 dark:bg-orange-500/10 p-4 sm:p-6 rounded-2xl sm:rounded-[32px] border border-orange-100 dark:border-orange-500/20 space-y-4">
                      <p className="text-xs font-black uppercase tracking-widest text-orange-600">Cobro con Cuenta Corriente (Fiado)</p>
                      <div className="space-y-2">
                        <label className="text-sm font-bold text-slate-600 dark:text-slate-300">Seleccionar Cliente:</label>
                        <select
                          value={selectedCustomerId}
                          onChange={(e) => setSelectedCustomerId(e.target.value)}
                          className="w-full bg-white dark:bg-slate-900 border-2 border-slate-200 dark:border-slate-700 rounded-2xl py-3 px-4 font-bold outline-none focus:border-orange-500 text-slate-900 dark:text-white"
                        >
                          <option value="">-- Elija un cliente --</option>
                          {customers.map(c => (
                            <option key={c.id} value={c.id}>{c.name} (Límite disp: ${Math.max(0, c.limit - c.debt).toLocaleString()})</option>
                          ))}
                        </select>
                        {customers.length === 0 && (
                          <p className="text-xs font-semibold text-orange-600/80 dark:text-orange-400/80">
                            Aún no tienes clientes creados. Regístralos en el menú "Clientes (Crédito)".
                          </p>
                        )}
                      </div>
                    </div>
                  )}

                  {paymentMethod === 'MIXTO' && (
                    <div className="bg-slate-50 dark:bg-slate-800/50 p-4 sm:p-6 rounded-2xl sm:rounded-[32px] border border-slate-100 dark:border-slate-800 space-y-4">
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <p className="text-xs font-black uppercase tracking-widest text-slate-400">Combinar medios de pago</p>
                          <p className="text-[11px] font-semibold text-slate-400 mt-0.5">Asigna cuánto se paga con cada medio. La suma debe ser igual al total.</p>
                        </div>
                        <span className={`shrink-0 text-[11px] font-black px-3 py-1.5 rounded-full ${Math.abs(splitTotal - total) < 0.05
                            ? 'bg-emerald-500/10 text-emerald-600'
                            : 'bg-amber-500/10 text-amber-600'
                          }`}>
                          Restante: ${splitRemaining.toLocaleString()}
                        </span>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        {SPLIT_METHODS.filter(m => m.key !== 'CUENTA_CORRIENTE' || isStandardOrPro).map(m => (
                          <div key={m.key} className="flex items-center gap-3 bg-white dark:bg-slate-900 rounded-2xl px-4 py-3 border border-slate-200 dark:border-slate-700">
                            <span className="text-slate-400 shrink-0">{m.icon}</span>
                            <div className="flex-1 min-w-0">
                              <p className="text-[10px] font-black uppercase tracking-widest text-slate-400">{m.label}</p>
                              <div className="flex items-center gap-1">
                                <span className="text-slate-400 font-bold">$</span>
                                <input
                                  type="text"
                                  inputMode="decimal"
                                  placeholder="0"
                                  value={splitAmounts[m.key]}
                                  onChange={(e) => setSplitAmount(m.key, e.target.value)}
                                  className="w-full bg-transparent font-black text-lg text-slate-900 dark:text-white outline-none"
                                />
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setSplitAmounts(prev => ({
                            ...prev,
                            EFECTIVO: String(Math.round((parseMoney(prev.EFECTIVO) + splitRemaining) * 100) / 100)
                          }))}
                          disabled={splitRemaining <= 0}
                          className="bg-blue-600 text-white px-3 py-1.5 rounded-xl text-[11px] font-black uppercase tracking-wider disabled:opacity-40 cursor-pointer"
                        >
                          Restante → Efectivo
                        </button>
                        <button
                          type="button"
                          onClick={() => setSplitAmounts({ ...EMPTY_SPLIT })}
                          className="bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300 px-3 py-1.5 rounded-xl text-[11px] font-black uppercase tracking-wider cursor-pointer"
                        >
                          Limpiar
                        </button>
                        <span className="text-[11px] font-bold text-slate-500 ml-auto">Asignado: ${splitTotal.toLocaleString()}</span>
                      </div>
                      <p className="text-[10px] font-semibold text-slate-400 leading-snug">
                        En el pago mixto el QR se registra como cobro manual (el cajero confirma la acreditación), sin espera automática de Mercado Pago.
                      </p>

                      {splitCash > 0 && (
                        <div className="grid grid-cols-2 gap-3 sm:gap-6 pt-3 border-t border-slate-200 dark:border-slate-700">
                          <div className="space-y-2">
                            <label className="text-sm font-bold text-slate-600 dark:text-slate-300">Recibido en efectivo:</label>
                            <div className="relative">
                              <span className="absolute left-4 top-3.5 text-slate-400 font-bold">$</span>
                              <input type="number" className="w-full bg-white dark:bg-slate-900 border-2 border-slate-200 dark:border-slate-700 rounded-2xl py-3 pl-8 pr-4 font-black text-xl outline-none focus:border-blue-500" value={amountPaid} onChange={(e) => setAmountPaid(e.target.value)} placeholder={String(splitCash)} />
                            </div>
                          </div>
                          <div className="space-y-2">
                            <label className="text-sm font-bold text-slate-600 dark:text-slate-300">Vuelto:</label>
                            <div className={`text-3xl font-black ${splitChange >= 0 ? 'text-emerald-500' : 'text-red-500'}`}>${splitChange.toLocaleString()}</div>
                          </div>
                        </div>
                      )}

                      {splitCredit > 0 && (
                        <div className="space-y-2 pt-3 border-t border-slate-200 dark:border-slate-700">
                          <label className="text-sm font-bold text-slate-600 dark:text-slate-300">Cliente para la parte en Cuenta Corriente:</label>
                          <select
                            value={selectedCustomerId}
                            onChange={(e) => setSelectedCustomerId(e.target.value)}
                            className="w-full bg-white dark:bg-slate-900 border-2 border-slate-200 dark:border-slate-700 rounded-2xl py-3 px-4 font-bold outline-none focus:border-orange-500 text-slate-900 dark:text-white"
                          >
                            <option value="">-- Elija un cliente --</option>
                            {customers.map(c => (
                              <option key={c.id} value={c.id}>{c.name} (Límite disp: ${Math.max(0, c.limit - c.debt).toLocaleString()})</option>
                            ))}
                          </select>
                        </div>
                      )}
                    </div>
                  )}

                  {paymentMethod === 'EFECTIVO' && (
                    <div className="bg-slate-50 dark:bg-slate-800/50 p-4 sm:p-6 rounded-2xl sm:rounded-[32px] border border-slate-100 dark:border-slate-800 space-y-4">
                      <p className="text-xs font-black uppercase tracking-widest text-slate-400">Cálculo de Vuelto</p>
                      <div className="grid grid-cols-2 gap-3 sm:gap-6">
                        <div className="space-y-2">
                          <label className="text-sm font-bold text-slate-600 dark:text-slate-300">Paga con:</label>
                          <div className="relative">
                            <span className="absolute left-4 top-3.5 text-slate-400 font-bold">$</span>
                            <input type="number" autoFocus className="w-full bg-white dark:bg-slate-900 border-2 border-slate-200 dark:border-slate-700 rounded-2xl py-3 pl-8 pr-4 font-black text-xl outline-none focus:border-blue-500" value={amountPaid} onChange={(e) => setAmountPaid(e.target.value)} />
                          </div>
                        </div>
                        <div className="space-y-2">
                          <label className="text-sm font-bold text-slate-600 dark:text-slate-300">Vuelto:</label>
                          <div className={`text-3xl font-black ${change >= 0 ? 'text-emerald-500' : 'text-red-500'}`}>${change.toLocaleString()}</div>
                        </div>
                      </div>
                    </div>
                  )}
                  <div className="space-y-2">
                    <label className="text-sm font-bold text-slate-600 dark:text-slate-300 ml-1">Novedades / Nota (Opcional)</label>
                    <textarea className="w-full bg-slate-50 dark:bg-slate-800 border-none rounded-2xl p-4 text-slate-900 dark:text-white outline-none focus:ring-2 focus:ring-blue-500/10 min-h-[100px]" placeholder="Ej: Cliente habitual, pago pendiente de $10, etc..." value={note} onChange={(e) => setNote(e.target.value)}></textarea>
                  </div>
                </div>
                <div className="w-full md:w-[320px] bg-slate-50 dark:bg-slate-800/30 p-4 sm:p-8 border-t md:border-t-0 border-l-0 md:border-l border-slate-100 dark:border-slate-800 flex flex-col justify-between shrink-0">
                  <div className="space-y-6">
                    <h3 className="text-lg font-bold text-slate-900 dark:text-white">Resumen</h3>
                    <div className="space-y-3">
                      <div className="flex justify-between text-sm text-slate-500"><span>Total Productos</span><span className="font-bold text-slate-900 dark:text-white">{cart.length}</span></div>
                      <div className="flex justify-between text-sm text-slate-500"><span>Método</span><span className="font-bold text-blue-600">{PAYMENT_LABELS[paymentMethod]}</span></div>
                      {paymentMethod === 'MIXTO' && splitItems.length > 0 && (
                        <div className="space-y-1 pl-3 border-l-2 border-blue-200 dark:border-blue-500/30">
                          {splitItems.map((item, index) => (
                            <div key={index} className="flex justify-between text-xs text-slate-500">
                              <span>{item.label}</span>
                              <span className="font-bold text-slate-700 dark:text-slate-300">${item.amount.toLocaleString()}</span>
                            </div>
                          ))}
                        </div>
                      )}
                      <div className="pt-4 border-t border-slate-200 dark:border-slate-700 flex justify-between items-center"><span className="text-lg font-black text-slate-900 dark:text-white leading-none">A PAGAR</span><span className="text-3xl font-black text-blue-600">${total.toLocaleString()}</span></div>
                    </div>
                  </div>
                  <button onClick={handleFinishSale} disabled={isSubmitting || (paymentMethod === 'EFECTIVO' && (Number(amountPaid) < total))} className="w-full bg-blue-600 text-white py-4 sm:py-5 rounded-2xl sm:rounded-[24px] font-black text-base sm:text-xl hover:bg-blue-700 shadow-xl shadow-blue-600/20 transition-all active:scale-95 disabled:opacity-50 flex items-center justify-center gap-2">
                    {isSubmitting ? 'PROCESANDO...' : 'CONFIRMAR'}
                  </button>
                </div>
              </>
            ) : isWaitingForMP ? (
              <div className="flex-1 flex flex-col items-center justify-center p-5 sm:p-8 text-center space-y-4 sm:space-y-5 bg-slate-900 text-white min-h-[420px] md:min-h-[520px] overflow-y-auto">
                <div className="flex items-center gap-2">
                  <span className="text-2xl font-black text-[#009EE3] flex items-center gap-2">
                    <QrCode size={30} /> Mercado Pago QR
                  </span>
                  <span className="bg-[#009EE3]/20 text-[#009EE3] text-[10px] font-black uppercase tracking-widest px-2.5 py-1 rounded-full border border-[#009EE3]/30">
                    Cobro Activo
                  </span>
                </div>

                {/* QR Display */}
                <div className="bg-white p-3.5 rounded-3xl shadow-2xl animate-in zoom-in-95 duration-300 border-4 border-[#009EE3]">
                  <img
                    src={mpQrImage || `https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=${encodeURIComponent(mpQrData || mpInitPoint || 'https://link.mercadopago.com.ar')}`}
                    alt="QR Mercado Pago"
                    className="w-[150px] h-[150px] sm:w-[190px] sm:h-[190px] object-contain rounded-xl"
                  />
                </div>

                <div className="space-y-1">
                  <p className="text-[11px] font-black uppercase tracking-widest text-slate-400">Total a Abonar</p>
                  <h3 className="text-4xl font-black text-white tracking-tight">${total.toLocaleString()}</h3>
                  <p className="text-slate-400 text-xs max-w-sm mx-auto pt-1 leading-relaxed">
                    El cliente puede escanear este <strong>código QR en pantalla</strong> o el <strong>cartel físico pegado en el mostrador</strong> con la app de Mercado Pago.
                  </p>
                </div>

                <div className="flex items-center gap-2 text-slate-300 bg-white/5 px-4 py-2 rounded-full text-xs font-semibold border border-white/10">
                  <Loader2 className="animate-spin text-[#009EE3]" size={15} />
                  <span>Aguardando confirmación automática...</span>
                </div>

                {/* Action Buttons */}
                <div className="w-full max-w-sm space-y-2.5 pt-1">
                  <button
                    type="button"
                    onClick={() => approveSale(saleId)}
                    className="w-full bg-emerald-600 hover:bg-emerald-700 text-white py-3.5 px-6 rounded-2xl font-black text-sm uppercase tracking-wider shadow-lg shadow-emerald-600/30 transition-all flex items-center justify-center gap-2 cursor-pointer active:scale-95"
                  >
                    <CheckCircle2 size={18} /> Confirmar Pago Recibido (Manual)
                  </button>

                  <button
                    type="button"
                    onClick={resetPOS}
                    className="text-red-400 hover:text-red-300 font-bold text-xs underline cursor-pointer"
                  >
                    Cancelar Cobro
                  </button>
                </div>

                <div className="border-t border-white/5 pt-2 w-full max-w-xs">
                  <a
                    href={`https://wa.me/5492617048835?text=${encodeURIComponent(`Hola! Tengo un inconveniente con el cobro de una venta de $${total.toLocaleString()} (Venta ID: ${saleId}) en KIOSNET.`)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center justify-center gap-2 px-4 py-2 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 hover:text-emerald-300 rounded-xl text-[11px] font-bold transition-all uppercase tracking-wider w-full cursor-pointer"
                  >
                    Reportar por WhatsApp
                  </a>
                </div>
              </div>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center p-5 sm:p-12 text-center space-y-5 sm:space-y-8 animate-in zoom-in-95 duration-300 overflow-y-auto">
                <div className="w-20 h-20 bg-emerald-100 dark:bg-emerald-500/20 text-emerald-600 rounded-full flex items-center justify-center shadow-lg shadow-emerald-500/20"><CheckCircle2 size={48} /></div>
                <div><h2 className="text-3xl font-black text-slate-900 dark:text-white mb-2">¡Venta Exitosa!</h2><p className="text-slate-500 font-medium">La transacción se ha registrado correctamente.</p></div>
                <div className="w-full max-w-[320px] max-h-[250px] overflow-y-auto bg-slate-50 dark:bg-slate-800 p-4 sm:p-6 rounded-2xl sm:rounded-[32px] border border-dashed border-slate-300 dark:border-slate-700 font-mono text-left text-xs text-slate-600 dark:text-slate-400 space-y-4">
                  <div className="text-center border-b border-dashed border-slate-300 dark:border-slate-700 pb-4">
                    <p className="font-black text-slate-900 dark:text-white text-base uppercase">{businessInfo?.name || 'Comercio'}</p>
                    <p>{businessInfo?.address}</p>
                    <p>CUIT: {businessInfo?.taxId}</p>
                    <p>Tel: {businessInfo?.phone}</p>
                    <p>{businessInfo?.email}</p>
                    {selectedCustomerId && (
                      <p className="font-bold mt-1 text-slate-800 dark:text-slate-200">Cliente: {customers.find(c => c.id === selectedCustomerId)?.name}</p>
                    )}
                    <p className="mt-2 opacity-75">ID: {saleId}</p>
                  </div>
                  <div className="space-y-1">{cart.map(item => (
                    <div key={item.lineId} className="flex justify-between">
                      <span>{item.quantity}x {item.name.substring(0, 20)}{lineIsWholesale(item) ? ' (Mayor)' : ''}</span>
                      <span>${(getItemPrice(item) * item.quantity).toLocaleString()}</span>
                    </div>
                  ))}</div>
                  <div className="border-t border-dashed border-slate-300 pt-4 space-y-2">
                    <div className="flex justify-between font-black text-slate-900 dark:text-white text-sm"><span>TOTAL</span><span>${total.toLocaleString()}</span></div>
                    {paymentLines.map((line, index) => (
                      <div key={index} className="flex justify-between"><span>PAGO ({line.label})</span><span>${line.amount.toLocaleString()}</span></div>
                    ))}
                    {(paymentMethod === 'EFECTIVO' || (paymentMethod === 'MIXTO' && splitCash > 0)) && (
                      <div className="flex justify-between text-emerald-600 font-bold"><span>VUELTO</span><span>${change.toLocaleString()}</span></div>
                    )}
                  </div>
                  <div className="text-center pt-4 opacity-50"><p>¡Gracias por su compra!</p><p>{new Date().toLocaleString()}</p></div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 w-full max-w-lg">
                  <button onClick={() => handlePrint('80mm')} className="flex items-center justify-center gap-2 bg-slate-900 text-white p-3.5 rounded-2xl font-bold hover:bg-slate-800 transition-all text-sm shadow-sm cursor-pointer"><Printer size={18} /> Ticket 80mm</button>
                  <button onClick={() => handlePrint('58mm')} className="flex items-center justify-center gap-2 bg-slate-800 text-white p-3.5 rounded-2xl font-bold hover:bg-slate-700 transition-all text-sm shadow-sm cursor-pointer"><Printer size={18} /> Ticket 58mm</button>
                  <button onClick={() => handlePrint('80mm')} className="flex items-center justify-center gap-2 bg-white border border-slate-200 text-slate-900 p-3.5 rounded-2xl font-bold hover:bg-slate-50 transition-all text-sm shadow-sm cursor-pointer"><Download size={18} /> Guardar PDF</button>
                </div>
                <button onClick={resetPOS} className="text-blue-600 font-black hover:underline">NUEVA VENTA</button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Weight Modal for Products sold by Weight */}
      {weightProduct && (
        <div className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-sm print:hidden animate-in fade-in duration-200">
          <div className="bg-white dark:bg-slate-900 w-full max-w-md rounded-3xl shadow-2xl overflow-hidden border border-slate-100 dark:border-slate-800 p-4 sm:p-6 space-y-4 sm:space-y-6 animate-in zoom-in-95 duration-200">
            <div className="flex justify-between items-center border-b border-slate-100 dark:border-slate-800 pb-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 bg-blue-50 dark:bg-blue-500/10 text-blue-600 rounded-xl flex items-center justify-center font-bold">
                  <Scale size={20} />
                </div>
                <div>
                  <h3 className="font-bold text-slate-900 dark:text-white text-base">{weightProduct.name}</h3>
                  <p className="text-xs text-slate-400 font-semibold">${weightProduct.price.toLocaleString()} / Kg</p>
                </div>
              </div>
              <button
                onClick={() => setWeightProduct(null)}
                className="p-2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-full cursor-pointer"
              >
                <X size={20} />
              </button>
            </div>

            <div className="space-y-4">
              <div>
                <label className="text-xs font-bold text-slate-500 dark:text-slate-400 uppercase">Ingresar o Leer Peso (Kg):</label>
                <div className="relative mt-2">
                  <input
                    type="number"
                    step="0.005"
                    min="0.001"
                    autoFocus
                    value={manualWeight}
                    onChange={(e) => setManualWeight(e.target.value)}
                    className="w-full bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl py-4 px-6 font-black text-2xl text-slate-900 dark:text-white outline-none focus:ring-2 focus:ring-blue-500/20"
                  />
                  <span className="absolute right-6 top-4 font-black text-slate-400 text-lg">Kg</span>
                </div>
              </div>

              {scaleConfig?.enabled && (
                <button
                  type="button"
                  onClick={async () => {
                    let w = liveScaleWeight;
                    if (w <= 0 && scaleConfig.directConfig.connectionType === 'SIMULATED') {
                      w = ScaleService.simulateReadWeight();
                    } else if (w <= 0) {
                      const res = await ScaleService.connectDirectScale(scaleConfig.directConfig.baudRate);
                      if (!res.success) alert(res.message);
                      w = ScaleService.getLastWeight();
                    }
                    if (w > 0) {
                      setManualWeight(w.toFixed(3));
                    }
                  }}
                  className="w-full bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 text-slate-700 dark:text-slate-300 py-3 rounded-xl font-bold text-xs flex items-center justify-center gap-2 transition-all border border-slate-200 dark:border-slate-700 cursor-pointer"
                >
                  <Scale size={16} className="text-blue-600" /> Leer Peso de la Balanza {liveScaleWeight > 0 ? `(${liveScaleWeight.toFixed(3)} Kg)` : ''}
                </button>
              )}

              <div className="p-4 bg-blue-50 dark:bg-blue-600/10 rounded-2xl flex justify-between items-center text-blue-600 dark:text-blue-400 font-black">
                <span className="text-sm">TOTAL A AGREGAR:</span>
                <span className="text-2xl">${((parseFloat(manualWeight) || 0) * weightProduct.price).toLocaleString()}</span>
              </div>
            </div>

            <div className="flex gap-3 pt-2">
              <button
                type="button"
                onClick={() => setWeightProduct(null)}
                className="flex-1 bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 py-3.5 rounded-2xl font-bold text-sm hover:bg-slate-200 transition-all cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => {
                  const weightVal = parseFloat(manualWeight);
                  if (isNaN(weightVal) || weightVal <= 0) {
                    alert('Ingrese un peso válido');
                    return;
                  }
                  AudioHelper.playScanBeep();
                  setCart(prevCart => mergeIntoCart(prevCart, weightProduct, weightVal));
                  setWeightProduct(null);
                }}
                className="flex-1 bg-blue-600 text-white py-3.5 rounded-2xl font-bold text-sm hover:bg-blue-700 transition-all shadow-lg shadow-blue-600/20 cursor-pointer"
              >
                Confirmar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

const CategoryTab = ({ label, emoji, active, onClick }: any) => (
  <button onClick={onClick} className={`flex items-center gap-1.5 sm:gap-2 px-3.5 py-2.5 sm:px-6 sm:py-3 rounded-2xl font-bold text-sm sm:text-base whitespace-nowrap transition-all border shrink-0 ${active ? 'bg-blue-600 border-blue-600 text-white shadow-lg shadow-blue-600/20 scale-[1.02]' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 hover:border-blue-500'}`}>{emoji && <span>{emoji}</span>}{label}</button>
);

/**
 * Quantity field that lets the cashier clear the value and type a new one.
 * While focused it keeps a local text draft, so deleting the "1" no longer
 * snaps back immediately. The value is committed on blur or Enter.
 */
const QuantityInput = ({ value, unit, onChange, className }: {
  value: number;
  unit: Product['unit'];
  onChange: (qty: number) => void;
  className?: string;
}) => {
  const isWeight = unit === 'KILO' || unit === 'LITRO';
  const toDisplay = (qty: number) => (isWeight ? String(Math.round(qty * 1000)) : String(Math.round(qty)));
  const [draft, setDraft] = React.useState(toDisplay(value));
  const [editing, setEditing] = React.useState(false);

  React.useEffect(() => {
    if (!editing) setDraft(toDisplay(value));
  }, [value, editing, isWeight]);

  const commit = () => {
    setEditing(false);
    const parsed = parseFloat(draft.replace(',', '.'));
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setDraft(toDisplay(value));
      return;
    }
    const qty = isWeight ? parsed / 1000 : Math.max(1, Math.round(parsed));
    onChange(qty);
    setDraft(toDisplay(qty));
  };

  return (
    <input
      type="text"
      inputMode="decimal"
      value={draft}
      onFocus={(e) => {
        setEditing(true);
        e.currentTarget.select();
      }}
      onChange={(e) => setDraft(e.target.value.replace(/[^\d.,]/g, ''))}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.currentTarget.blur();
        } else if (e.key === 'Escape') {
          setDraft(toDisplay(value));
          e.currentTarget.blur();
        }
      }}
      className={className}
    />
  );
};

const PaymentMethodBtn = ({ active, onClick, icon, label }: any) => (
  <button onClick={onClick} className={`flex flex-col items-center justify-center gap-1.5 sm:gap-2 p-3 sm:p-4 rounded-2xl sm:rounded-[32px] border-2 transition-all ${active ? 'bg-blue-600 border-blue-600 text-white shadow-xl shadow-blue-600/20 scale-[1.02]' : 'bg-slate-50 dark:bg-slate-800 border-transparent text-slate-500 hover:border-blue-300'}`}>{icon}<span className="font-bold text-xs sm:text-sm">{label}</span></button>
);

export default POS;
