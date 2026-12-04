import { create } from 'zustand';
import { supabase } from '../utils/supabaseClient';
import { useAuthStore } from './useAuthStore';
import { useCashStore } from './useCashStore';

export interface Customer {
  id: string;
  name: string;
  phone: string;
  document?: string;
  debt: number;
  limit: number;
  lastPurchase?: string;
  createdAt: string;
}

export interface CustomerActionResult {
  success: boolean;
  error?: string;
}

interface CustomerState {
  customers: Customer[];
  loading: boolean;
  fetchCustomers: () => Promise<void>;
  addCustomer: (customer: Omit<Customer, 'id' | 'createdAt' | 'debt'>) => Promise<CustomerActionResult>;
  updateCustomer: (id: string, customer: Partial<Customer>) => Promise<CustomerActionResult>;
  deleteCustomer: (id: string) => Promise<CustomerActionResult>;
  addDebt: (id: string, amount: number) => Promise<CustomerActionResult>;
  payDebt: (id: string, amount: number, method?: 'EFECTIVO' | 'TRANSFERENCIA' | 'DEBITO', description?: string) => Promise<CustomerActionResult>;
}

const mapCustomerRow = (c: any): Customer => {
  let lastPurchase: string | undefined;
  if (Array.isArray(c.sales) && c.sales.length > 0) {
    const sorted = [...c.sales]
      .filter((s: any) => s?.createdAt)
      .sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    lastPurchase = sorted[0]?.createdAt;
  }

  return {
    id: c.id,
    name: c.name || '',
    phone: c.phone || '',
    document: c.address || '',
    debt: Number(c.balance) || 0,
    limit: Number(c.creditLimit) || 0,
    lastPurchase,
    createdAt: c.createdAt,
  };
};

export const useCustomerStore = create<CustomerState>((set, get) => ({
  customers: [],
  loading: false,

  fetchCustomers: async () => {
    const tenantId = useAuthStore.getState().user?.tenantId;
    if (!tenantId) return;

    set({ loading: true });
    try {
      let { data, error } = await supabase
        .from('Customer')
        .select('*, sales:Sale(createdAt)')
        .eq('tenantId', tenantId)
        .order('createdAt', { ascending: false });

      // Fallback without relational join if schema cache / FK relation fails
      if (error) {
        console.warn('Customer relational query failed, falling back to plain select:', error.message);
        const fallback = await supabase
          .from('Customer')
          .select('*')
          .eq('tenantId', tenantId)
          .order('createdAt', { ascending: false });
        data = fallback.data;
        error = fallback.error;
      }

      if (error) throw error;

      const mapped = (data || []).map(mapCustomerRow);
      set({ customers: mapped, loading: false });
    } catch (error) {
      console.error('Error fetching customers from Supabase:', error);
      set({ loading: false });
    }
  },

  addCustomer: async (customerData) => {
    const tenantId = useAuthStore.getState().user?.tenantId;
    if (!tenantId) {
      return { success: false, error: 'No se encontró la sesión del comercio. Recarga la página e intenta nuevamente.' };
    }

    const newId = crypto.randomUUID();
    const now = new Date().toISOString();

    // 1. Optimistic Update
    const newCustomerTemp: Customer = {
      ...customerData,
      id: newId,
      name: customerData.name.trim(),
      phone: (customerData.phone || '').trim(),
      document: (customerData.document || '').trim(),
      limit: Number(customerData.limit) || 0,
      debt: 0,
      createdAt: now,
    };

    set((state) => ({
      customers: [newCustomerTemp, ...state.customers],
    }));

    // 2. Persist to Supabase (include id, createdAt, updatedAt required by Prisma-created schema)
    try {
      const basePayload = {
        id: newId,
        name: newCustomerTemp.name,
        phone: newCustomerTemp.phone,
        address: newCustomerTemp.document || '',
        creditLimit: newCustomerTemp.limit,
        balance: 0,
        tenantId,
        createdAt: now,
      };

      let { data: savedCustomer, error: insertError } = await supabase
        .from('Customer')
        .insert({ ...basePayload, updatedAt: now })
        .select()
        .single();

      // Fallback in case Customer table does not have an updatedAt column
      if (insertError && (insertError.code === 'PGRST204' || insertError.code === '42703' || /updatedAt/i.test(insertError.message || ''))) {
        const retry = await supabase
          .from('Customer')
          .insert(basePayload)
          .select()
          .single();
        savedCustomer = retry.data;
        insertError = retry.error;
      }

      if (insertError) throw insertError;

      set((state) => ({
        customers: state.customers.map((c) => c.id === newId ? {
          ...c,
          id: savedCustomer.id,
          createdAt: savedCustomer.createdAt || now,
        } : c),
      }));

      return { success: true };
    } catch (error: any) {
      console.error('Error adding customer to Supabase:', error);
      // Revert if failed
      set((state) => ({
        customers: state.customers.filter((c) => c.id !== newId),
      }));
      return { success: false, error: error?.message || 'No se pudo guardar el cliente en la base de datos.' };
    }
  },

  updateCustomer: async (id, customerData) => {
    const tenantId = useAuthStore.getState().user?.tenantId;
    if (!tenantId) {
      return { success: false, error: 'Sesión no válida.' };
    }

    // 1. Optimistic Update
    const originalCustomers = get().customers;
    set((state) => ({
      customers: state.customers.map((c) => c.id === id ? { ...c, ...customerData } : c),
    }));

    // 2. Persist to Supabase
    try {
      const payload: any = {
        name: customerData.name !== undefined ? customerData.name.trim() : undefined,
        phone: customerData.phone !== undefined ? customerData.phone.trim() : undefined,
        address: customerData.document !== undefined ? customerData.document.trim() : undefined,
        creditLimit: customerData.limit !== undefined ? Number(customerData.limit) : undefined,
        balance: customerData.debt !== undefined ? Number(customerData.debt) : undefined,
      };

      // Clean undefined keys
      Object.keys(payload).forEach(key => payload[key] === undefined && delete payload[key]);

      const { error: updateError } = await supabase
        .from('Customer')
        .update(payload)
        .eq('id', id)
        .eq('tenantId', tenantId);

      if (updateError) throw updateError;
      return { success: true };
    } catch (error: any) {
      console.error('Error updating customer in Supabase:', error);
      // Revert if failed
      set({ customers: originalCustomers });
      return { success: false, error: error?.message || 'No se pudo actualizar el cliente.' };
    }
  },

  deleteCustomer: async (id) => {
    const tenantId = useAuthStore.getState().user?.tenantId;
    if (!tenantId) {
      return { success: false, error: 'Sesión no válida.' };
    }

    // 1. Optimistic Update
    const originalCustomers = get().customers;
    set((state) => ({
      customers: state.customers.filter((c) => c.id !== id),
    }));

    // 2. Persist to Supabase
    try {
      const { error: deleteError } = await supabase
        .from('Customer')
        .delete()
        .eq('id', id)
        .eq('tenantId', tenantId);

      if (deleteError) throw deleteError;
      return { success: true };
    } catch (error: any) {
      console.error('Error deleting customer in Supabase:', error);
      // Revert if failed
      set({ customers: originalCustomers });
      return { success: false, error: error?.message || 'No se pudo eliminar el cliente (puede tener ventas asociadas).' };
    }
  },

  addDebt: async (id, amount) => {
    const tenantId = useAuthStore.getState().user?.tenantId;
    if (!tenantId) return { success: false, error: 'Sesión no válida.' };

    // 1. Optimistic Update
    const originalCustomers = get().customers;
    const target = originalCustomers.find(c => c.id === id);
    if (!target) return { success: false, error: 'Cliente no encontrado.' };

    const newDebt = target.debt + amount;

    set((state) => ({
      customers: state.customers.map((c) => c.id === id ? {
        ...c,
        debt: newDebt,
        lastPurchase: new Date().toISOString()
      } : c),
    }));

    // 2. Persist to Supabase
    try {
      const { error: updateError } = await supabase
        .from('Customer')
        .update({ balance: newDebt })
        .eq('id', id)
        .eq('tenantId', tenantId);

      if (updateError) throw updateError;
      return { success: true };
    } catch (error: any) {
      console.error('Error adding debt in Supabase:', error);
      // Revert if failed
      set({ customers: originalCustomers });
      return { success: false, error: error?.message || 'No se pudo registrar la deuda.' };
    }
  },

  payDebt: async (id, amount, method = 'EFECTIVO', description) => {
    const tenantId = useAuthStore.getState().user?.tenantId;
    if (!tenantId) return { success: false, error: 'Sesión no válida.' };

    try {
      const { data, error } = await supabase.rpc('pay_customer_debt', {
        p_customer_id: id,
        p_amount: amount,
        p_method: method,
        p_description: description || null,
      });

      if (error) throw error;

      const newDebt = Number(data?.newBalance ?? 0);

      set((state) => ({
        customers: state.customers.map((c) => c.id === id ? {
          ...c,
          debt: newDebt,
        } : c),
      }));

      if (data?.movement) {
        const mov = data.movement;
        useCashStore.getState().appendTransactionsLocally(
          [
            {
              id: mov.id,
              registerId: mov.registerId,
              type: 'PAGO_DEUDA',
              amount: Number(mov.amount),
              method: mov.method,
              description: mov.description,
              timestamp: mov.createdAt
                ? (mov.createdAt.includes('Z') || mov.createdAt.includes('+') ? mov.createdAt : mov.createdAt.replace(' ', 'T') + 'Z')
                : new Date().toISOString(),
            },
          ],
          mov.registerId
        );
      }

      return { success: true };
    } catch (error: any) {
      console.error('Error paying debt in Supabase:', error);
      return { success: false, error: error?.message || 'No se pudo registrar el pago de la deuda.' };
    }
  },
}));
