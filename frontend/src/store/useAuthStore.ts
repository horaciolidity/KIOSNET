import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { supabase } from '../utils/supabaseClient';

export interface User {
  id: string;
  email: string;
  name: string;
  role: 'ADMIN' | 'EMPLOYEE';
  tenantId: string;
  plan: string;
  subActive: boolean;
  subExpiresAt?: string | Date | null;
  salesCount?: number;
  onboardingCompleted?: boolean;
}

interface AuthState {
  user: User | null;
  token: string | null;
  setAuth: (user: User, token: string) => void;
  logout: () => Promise<void>;
  clearSession: () => void;
  setSubscriptionActive: (active: boolean) => void;
  fetchUserSession: () => Promise<void>;
}

/**
 * Generación de sesión: se incrementa en cada logout.
 * Las lecturas de perfil que estaban en vuelo antes del logout se descartan,
 * para que no "reingresen" al usuario después de cerrar sesión.
 */
let authEpoch = 0;

const clearAuthState = () => {
  authEpoch += 1;
  return { user: null, token: null };
};

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      user: null,
      token: null,
      setAuth: (user, token) => set({ user, token }),
      clearSession: () => set(clearAuthState()),
      logout: async () => {
        // 1. Limpieza sincrónica e inmediata: la UI deja de considerar al usuario autenticado
        //    antes de esperar a la red, evitando el rebote a /dashboard tras el logout.
        set(clearAuthState());

        // 2. scope 'local' cierra SOLO este dispositivo/pestaña. El comportamiento por defecto
        //    de Supabase es 'global' y revoca las sesiones de TODOS los dispositivos, lo cual
        //    rompe el uso simultáneo (POS, pantalla cliente, celular del administrador, etc.).
        try {
          await supabase.auth.signOut({ scope: 'local' });
        } catch (e) {
          console.error('Error signing out from Supabase:', e);
        }
      },
      setSubscriptionActive: (active) => set((state) => {
        if (!state.user) return state;
        return {
          user: {
            ...state.user,
            subActive: active
          }
        };
      }),
      fetchUserSession: async () => {
        const epoch = authEpoch;
        const { data: { session } } = await supabase.auth.getSession();

        // Nunca resurrectear un usuario persistido si ya no hay una sesión real de Supabase.
        if (!session?.user) {
          if (epoch === authEpoch) set({ user: null, token: null });
          return;
        }

        // Si el logout ocurrió mientras estábamos leyendo el perfil, abortar.
        if (epoch !== authEpoch) return;

        try {
          // Fetch additional profile details
          const { data: dbUser, error: dbUserError } = await supabase
            .from('User')
            .select('id, email, name, role, tenantId, onboardingCompleted')
            .eq('id', session.user.id)
            .single();

          if (dbUserError || !dbUser) {
            console.error('Profile not found for session user:', dbUserError);
            // Don't nuke auth state if network transient error happens when user is logged in
            return;
          }

          // Fetch tenant explicitly to avoid array/object mapping issues
          const { data: tenant, error: tenantError } = await supabase
            .from('Tenant')
            .select('plan, subActive, subExpiresAt')
            .eq('id', dbUser.tenantId)
            .single();

          if (tenantError) {
            console.error('Tenant not found for session user:', tenantError);
          }

          const { count } = await supabase
            .from('Sale')
            .select('*', { count: 'exact', head: true })
            .eq('tenantId', dbUser.tenantId);

          const isExpired = tenant?.subExpiresAt ? new Date(tenant.subExpiresAt) <= new Date() : false;
          const isSubActive = Boolean(tenant?.subActive && !isExpired);

          // If marked active in DB but the expiration date has passed, auto-sync DB
          if (tenant?.subActive && isExpired) {
            try {
              await supabase
                .from('Tenant')
                .update({ subActive: false })
                .eq('id', dbUser.tenantId);
            } catch (syncErr) {
              console.error('Error auto-syncing expired subscription in DB:', syncErr);
            }
          }

          // Re-validar justo antes de escribir: puede haberse cerrado sesión en otra pestaña
          // del mismo dispositivo mientras se hacían las consultas.
          if (epoch !== authEpoch) return;
          const { data: freshSession } = await supabase.auth.getSession();
          if (!freshSession.session || freshSession.session.user.id !== session.user.id) return;

          // El "Modo Empleado" es sólo de la sesión activa: no debe ser sobrescrito
          // por la revalidación periódica si el perfil en DB sigue siendo ADMIN.
          const previous = get().user;
          const keepLocalEmployeeMode =
            previous?.id === session.user.id &&
            previous.role === 'EMPLOYEE' &&
            dbUser.role === 'ADMIN';

          set({
            user: {
              id: dbUser.id,
              email: dbUser.email,
              name: dbUser.name,
              role: keepLocalEmployeeMode ? 'EMPLOYEE' : (dbUser.role as 'ADMIN' | 'EMPLOYEE'),
              tenantId: dbUser.tenantId,
              plan: tenant?.plan || 'FREE',
              subActive: isSubActive,
              subExpiresAt: tenant?.subExpiresAt || null,
              salesCount: count || 0,
              onboardingCompleted: dbUser.onboardingCompleted || false
            },
            token: freshSession.session.access_token
          });
        } catch (e) {
          console.error('Error fetching user profile:', e);
        }
      }
    }),
    {
      name: 'auth-storage',
    }
  )
);
