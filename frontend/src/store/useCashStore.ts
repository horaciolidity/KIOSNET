import { create } from 'zustand';
import { supabase } from '../utils/supabaseClient';
import { useAuthStore } from './useAuthStore';

export interface CashTransaction {
  id: string;
  type: 'INGRESO' | 'EGRESO' | 'VENTA' | 'SISTEMA' | 'PAGO_DEUDA';
  amount: number;
  profit?: number;
  method: 'EFECTIVO' | 'DEBITO' | 'CREDITO' | 'TRANSFERENCIA' | 'NINGUNO' | 'CUENTA_CORRIENTE' | 'MERCADOPAGO';
  description: string;
  timestamp: string;
  details?: any;
  registerId?: string | null;
}

export interface CashSession {
  id: string;
  isOpen: boolean;
  openedAt: string | null;
  closedAt: string | null;
  openingBalance: number;
  closingBalance: number;
  currentBalance: number;
  transactions: CashTransaction[];
}

interface CashState {
  session: CashSession;
  history: CashTransaction[];
  pastRegisters: any[];
  loading: boolean;
  fetchActiveSession: () => Promise<void>;
  fetchHistory: () => Promise<void>;
  fetchPastRegisters: () => Promise<void>;
  openBox: (amount: number) => Promise<void>;
  closeBox: (amount: number) => Promise<void>;
  addTransaction: (transaction: Omit<CashTransaction, 'id' | 'timestamp'>) => Promise<void>;
  appendTransactionsLocally: (transactions: CashTransaction[], registerId?: string) => void;
}

function parseUtcDateString(dateStr: string): string {
  if (!dateStr) return new Date().toISOString();
  // If the date string has no timezone offset, append Z to treat it as UTC
  if (!dateStr.includes('Z') && !dateStr.includes('+') && !/-\d{2}:\d{2}$/.test(dateStr)) {
    const formatted = dateStr.replace(' ', 'T');
    return formatted.endsWith('Z') ? formatted : formatted + 'Z';
  }
  return dateStr;
}

function mapFrontendTypeToDb(type: string, amount: number): 'IN' | 'OUT' {
  if (type === 'EGRESO') return 'OUT';
  if (type === 'INGRESO' || type === 'VENTA' || type === 'PAGO_DEUDA') return 'IN';
  return amount >= 0 ? 'IN' : 'OUT';
}

export function mapDbToFrontendType(type: 'IN' | 'OUT', description: string, paymentMethod?: string): {
  txType: 'INGRESO' | 'EGRESO' | 'VENTA' | 'SISTEMA' | 'PAGO_DEUDA';
  method: CashTransaction['method'];
} {
  const desc = description.toLowerCase();

  // Determine transaction type safely based on database flow (IN vs OUT) first!
  let txType: CashTransaction['type'];
  if (type === 'OUT') {
    if (desc.includes('cierre')) {
      txType = 'SISTEMA';
    } else {
      txType = 'EGRESO';
    }
  } else {
    // IN
    if (desc.includes('apertura')) {
      txType = 'SISTEMA';
    } else if (desc.includes('venta')) {
      txType = 'VENTA';
    } else if (desc.includes('deuda') || desc.includes('cobro')) {
      txType = 'PAGO_DEUDA';
    } else {
      txType = 'INGRESO';
    }
  }

  // Determine payment method from stored paymentMethod field
  let method: CashTransaction['method'] = 'EFECTIVO';
  if (paymentMethod) {
    const pm = paymentMethod.toUpperCase();
    if (pm === 'DEBITO') method = 'DEBITO';
    else if (pm === 'CREDITO') method = 'CREDITO';
    else if (pm === 'TRANSFERENCIA') method = 'TRANSFERENCIA';
    else if (pm === 'MERCADOPAGO') method = 'MERCADOPAGO';
    else if (pm === 'CUENTA_CORRIENTE') method = 'CUENTA_CORRIENTE';
    else if (pm === 'NINGUNO') method = 'NINGUNO';
    else method = 'EFECTIVO';
  }

  return { txType, method };
}

/**
 * Calculate the physical cash balance in the register.
 * Only EFECTIVO movements affect the cash drawer.
 * Cuenta Corriente, Transferencias, Débito, Crédito are NOT physical cash.
 */
function calculateCashBalance(openingBalance: number, transactions: CashTransaction[]): number {
  return transactions.reduce((acc, t) => {
    // Skip apertura/sistema (already counted in openingBalance)
    if (t.type === 'SISTEMA') return acc;
    // Egresos always reduce cash (they're always physical cash out)
    if (t.type === 'EGRESO') return acc - t.amount;
    // Ingresos manuales in cash only
    if (t.type === 'INGRESO' && t.method === 'EFECTIVO') return acc + t.amount;
    // Sales: only cash sales affect the drawer
    if (t.type === 'VENTA' && t.method === 'EFECTIVO') return acc + t.amount;
    // PAGO_DEUDA: customer paying off their cuenta corriente in cash
    if (t.type === 'PAGO_DEUDA' && t.method === 'EFECTIVO') return acc + t.amount;
    // Non-cash payments (TRANSFERENCIA, DEBITO, CREDITO, CUENTA_CORRIENTE) don't go in the drawer
    return acc;
  }, openingBalance);
}

export const useCashStore = create<CashState>((set, get) => ({
  session: {
    id: '1',
    isOpen: false,
    openedAt: null,
    closedAt: null,
    openingBalance: 0,
    closingBalance: 0,
    currentBalance: 0,
    transactions: []
  },
  history: [],
  pastRegisters: [],
  loading: false,

  fetchActiveSession: async () => {
    const user = useAuthStore.getState().user;
    if (!user) return;

    set({ loading: true });
    try {
      const { data: rows, error } = await supabase
        .from('CashRegister')
        .select('*, movements:CashMovement(*)')
        .eq('status', 'OPEN')
        .eq('tenantId', user.tenantId)
        .order('openedAt', { ascending: false })
        .limit(1);

      if (error) throw error;
      const reg = rows?.[0] ?? null;

      if (reg) {
        // Map database cash register and its movements — preserve paymentMethod
        const mappedTransactions: CashTransaction[] = (reg.movements || []).map((m: any) => {
          const { txType, method } = mapDbToFrontendType(m.type, m.description, m.paymentMethod);
          return {
            id: m.id,
            registerId: m.registerId || reg.id,
            type: txType,
            amount: m.amount,
            method,
            profit: m.profit ?? undefined,
            description: m.description,
            timestamp: parseUtcDateString(m.createdAt),
            details: m.details ?? undefined,
          };
        });

        // Sort descending by timestamp
        mappedTransactions.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

        // currentBalance = only the PHYSICAL CASH in the drawer
        const currentBalance = calculateCashBalance(reg.openingBalance, mappedTransactions);

        set({
          session: {
            id: reg.id,
            isOpen: true,
            openedAt: reg.openedAt,
            closedAt: reg.closedAt,
            openingBalance: reg.openingBalance,
            closingBalance: reg.closingBalance || 0,
            currentBalance,
            transactions: mappedTransactions,
          },
          loading: false,
        });
      } else {
        set({
          session: {
            id: '1',
            isOpen: false,
            openedAt: null,
            closedAt: null,
            openingBalance: 0,
            closingBalance: 0,
            currentBalance: 0,
            transactions: []
          },
          loading: false
        });
      }
    } catch (error) {
      console.error('Error fetching active cash session from Supabase:', error);
      set({ loading: false });
    }
  },

  fetchHistory: async () => {
    const user = useAuthStore.getState().user;
    if (!user) return;

    set({ loading: true });
    try {
      const { data: movements, error } = await supabase
        .from('CashMovement')
        .select(`
          id,
          amount,
          type,
          paymentMethod,
          profit,
          description,
          createdAt,
          details,
          registerId
        `)
        .eq('tenantId', user.tenantId)
        .order('createdAt', { ascending: false });

      if (error) throw error;

      const mappedTransactions: CashTransaction[] = (movements || []).map((m: any) => {
        const { txType, method } = mapDbToFrontendType(m.type, m.description, m.paymentMethod);
        return {
          id: m.id,
          registerId: m.registerId ?? undefined,
          type: txType,
          amount: m.amount,
          method,
          profit: m.profit ?? undefined,
          description: m.description,
          timestamp: parseUtcDateString(m.createdAt),
          details: m.details ?? undefined,
        };
      });

      set({
        history: mappedTransactions,
        loading: false
      });
    } catch (error) {
      console.error('Error fetching cash history from Supabase:', error);
      set({ loading: false });
    }
  },

  fetchPastRegisters: async () => {
    const user = useAuthStore.getState().user;
    if (!user) return;

    set({ loading: true });
    try {
      const { data, error } = await supabase
        .from('CashRegister')
        .select('*, movements:CashMovement(*)')
        .eq('tenantId', user.tenantId)
        .eq('status', 'CLOSED')
        .order('openedAt', { ascending: false })
        .limit(10);

      if (error) throw error;
      set({ pastRegisters: data || [], loading: false });
    } catch (error) {
      console.error('Error fetching past registers from Supabase:', error);
      set({ loading: false });
    }
  },

  openBox: async (amount) => {
    const user = useAuthStore.getState().user;
    if (!user) return;

    set({ loading: true });
    try {
      const { data, error } = await supabase.rpc('open_cash_register', {
        p_opening_balance: amount,
        p_notes: 'Apertura de Caja',
      });

      if (error) throw error;

      const reg = data.register;
      const openMovement = data.movement;

      const openTx: CashTransaction = {
        id: openMovement.id,
        registerId: reg.id,
        type: 'SISTEMA',
        amount: amount,
        method: 'EFECTIVO',
        description: 'Apertura de Caja',
        timestamp: parseUtcDateString(openMovement.createdAt),
      };

      set({
        session: {
          id: reg.id,
          isOpen: true,
          openedAt: reg.openedAt,
          closedAt: null,
          openingBalance: amount,
          closingBalance: 0,
          currentBalance: amount,
          transactions: [openTx],
        },
        history: [openTx, ...get().history],
        loading: false,
      });
    } catch (error: any) {
      console.error('Error opening cash register in Supabase:', error);
      alert(`Error al abrir caja: ${error.message || 'Error inesperado'}`);
      set({ loading: false });
    }
  },

  closeBox: async (amount) => {
    const session = get().session;
    if (!session.isOpen || session.id === '1') return;

    set({ loading: true });
    try {
      const { data, error } = await supabase.rpc('close_cash_register', {
        p_register_id: session.id,
        p_closing_balance: amount,
        p_notes: 'Cierre de Caja',
      });

      if (error) throw error;

      const closeMovement = data.movement;

      const closeTx: CashTransaction = {
        id: closeMovement.id,
        registerId: session.id,
        type: 'SISTEMA',
        amount: amount,
        method: 'EFECTIVO',
        description: 'Cierre de Caja',
        timestamp: parseUtcDateString(closeMovement.createdAt),
      };

      set({
        session: {
          ...session,
          isOpen: false,
          closedAt: data.closedAt || new Date().toISOString(),
          closingBalance: amount,
        },
        history: [closeTx, ...get().history],
        loading: false,
      });
    } catch (error: any) {
      console.error('Error closing cash register in Supabase:', error);
      alert(`Error al cerrar caja: ${error.message || 'Error inesperado'}`);
      set({ loading: false });
    }
  },

  appendTransactionsLocally: (newTxs, registerId) => {
    if (!newTxs || newTxs.length === 0) return;
    set((state) => {
      const existingIds = new Set(state.session.transactions.map((t) => t.id));
      const uniqueNew = newTxs.filter((t) => !existingIds.has(t.id));
      if (uniqueNew.length === 0) return state;

      const updatedSessionTxs = [...uniqueNew, ...state.session.transactions];
      const newBalance = calculateCashBalance(state.session.openingBalance, updatedSessionTxs);

      const existingHistIds = new Set(state.history.map((t) => t.id));
      const uniqueHist = newTxs.filter((t) => !existingHistIds.has(t.id));

      return {
        session: {
          ...state.session,
          isOpen: true,
          id: registerId || state.session.id,
          currentBalance: newBalance,
          transactions: updatedSessionTxs,
        },
        history: [...uniqueHist, ...state.history],
      };
    });
  },

  addTransaction: async (tx) => {
    let session = get().session;
    const user = useAuthStore.getState().user;

    // Check if there is an active register in Supabase if store wasn't initialized or was opened by another user
    let activeRegisterId: string | null = (session.isOpen && session.id !== '1') ? session.id : null;
    if (!activeRegisterId && user?.tenantId) {
      try {
        const { data: openRegs } = await supabase
          .from('CashRegister')
          .select('id')
          .eq('status', 'OPEN')
          .eq('tenantId', user.tenantId)
          .order('openedAt', { ascending: false })
          .limit(1);
        if (openRegs && openRegs.length > 0) {
          activeRegisterId = openRegs[0].id;
        }
      } catch (err) {
        console.warn('Could not verify open register in Supabase:', err);
      }
    }

    // 1. Optimistic Update
    const tempId = 'temp-' + Math.random().toString(36).substr(2, 9);
    const tempTx: CashTransaction = {
      ...tx,
      id: tempId,
      registerId: activeRegisterId || undefined,
      timestamp: new Date().toISOString()
    };

    // Only EFECTIVO payments change the physical cash balance
    let newBalance = session.currentBalance;
    if (tx.method === 'EFECTIVO') {
      newBalance = tx.type === 'EGRESO'
        ? session.currentBalance - tx.amount
        : session.currentBalance + tx.amount;
    }

    set((state) => ({
      session: activeRegisterId ? {
        ...state.session,
        isOpen: true,
        id: state.session.id === '1' ? activeRegisterId! : state.session.id,
        currentBalance: newBalance,
        transactions: [tempTx, ...state.session.transactions]
      } : state.session,
      history: [tempTx, ...state.history]
    }));

    // 2. Persist to Supabase — store paymentMethod, profit and tenantId
    try {
      const movementPayload: any = {
        id: crypto.randomUUID(),
        tenantId: user?.tenantId,
        amount: tx.amount,
        type: mapFrontendTypeToDb(tx.type, tx.amount),
        paymentMethod: tx.method,
        profit: tx.profit ?? null,
        description: tx.description,
        details: tx.details ?? null
      };

      if (activeRegisterId) {
        movementPayload.registerId = activeRegisterId;
      }

      const { data: savedMovement, error: movError } = await supabase
        .from('CashMovement')
        .insert(movementPayload)
        .select()
        .single();

      if (movError) throw movError;

      // Swap temp ID with actual Supabase ID
      set((state) => ({
        session: {
          ...state.session,
          transactions: state.session.transactions.map((t) => t.id === tempId ? {
            ...t,
            id: savedMovement.id,
            registerId: savedMovement.registerId || activeRegisterId || undefined,
            timestamp: parseUtcDateString(savedMovement.createdAt)
          } : t)
        },
        history: state.history.map((t) => t.id === tempId ? {
          ...t,
          id: savedMovement.id,
          registerId: savedMovement.registerId || activeRegisterId || undefined,
          timestamp: parseUtcDateString(savedMovement.createdAt)
        } : t)
      }));
    } catch (error: any) {
      console.error('Error recording movement in Supabase:', error);
      alert(`Error al registrar movimiento: ${error.message || 'Error inesperado'}`);
      set({
        session,
        history: get().history.filter((t) => t.id !== tempId)
      });
    }
  }
}));

// Realtime subscription helper across all connected clients / tabs
export const subscribeToCashRealtime = (tenantId: string) => {
  if (!tenantId) return () => {};

  const channel = supabase
    .channel(`cash-realtime-${tenantId}`)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'CashMovement',
        filter: `tenantId=eq.${tenantId}`
      },
      () => {
        // Refresh active session and history silently when movements occur
        useCashStore.getState().fetchActiveSession();
        useCashStore.getState().fetchHistory();
      }
    )
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'CashRegister',
        filter: `tenantId=eq.${tenantId}`
      },
      () => {
        // Refresh active session and past registers when box is opened or closed
        useCashStore.getState().fetchActiveSession();
        useCashStore.getState().fetchPastRegisters();
      }
    )
    .subscribe();

  return () => {
    supabase.removeChannel(channel);
  };
};
