import React from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import POS from './pages/POS';
import CustomerDisplay from './pages/CustomerDisplay';
import Inventory from './pages/Inventory';
import Cash from './pages/Cash';
import History from './pages/History';
import Reports from './pages/Reports';
import Settings from './pages/Settings';
import Customers from './pages/Customers';
import SuperAdmin from './pages/SuperAdmin';
import Layout from './components/layout/Layout';
import { useAuthStore } from './store/useAuthStore';
import { supabase } from './utils/supabaseClient';
import { useInventoryStore } from './store/useInventoryStore';
import { useCustomerStore } from './store/useCustomerStore';
import { useCashStore, subscribeToCashRealtime } from './store/useCashStore';
import SubscriptionPay from './components/subscription/SubscriptionPay';

const App: React.FC = () => {
  const { user, fetchUserSession } = useAuthStore();
  const [isRecoveringPassword, setIsRecoveringPassword] = React.useState(false);
  const fetchProducts = useInventoryStore((state) => state.fetchProducts);
  const fetchCustomers = useCustomerStore((state) => state.fetchCustomers);
  const fetchActiveSession = useCashStore((state) => state.fetchActiveSession);
  const fetchHistory = useCashStore((state) => state.fetchHistory);

  React.useEffect(() => {
    if (user) {
      fetchUserSession();
      fetchProducts();
      fetchCustomers();
      fetchActiveSession();
      fetchHistory();
    }
  }, [user?.id, fetchUserSession, fetchProducts, fetchCustomers, fetchActiveSession, fetchHistory]);

  // Realtime subscription for Cash and Sales across all connected devices/tabs
  React.useEffect(() => {
    if (user?.tenantId) {
      const unsubscribe = subscribeToCashRealtime(user.tenantId);
      return () => {
        unsubscribe();
      };
    }
  }, [user?.tenantId]);

  // Sincronizar el estado local con Supabase Auth (cierre de sesión desde otra
  // pestaña del mismo dispositivo, revoked token, etc.).
  React.useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT') {
        useAuthStore.getState().clearSession();
      }
      if (event === 'PASSWORD_RECOVERY') {
        setIsRecoveringPassword(true);
      }
    });
    return () => subscription.unsubscribe();
  }, []);

  // Periodic and focus-based session & subscription re-validation
  React.useEffect(() => {
    if (!user) return;

    const handleFocus = () => {
      fetchUserSession();
    };

    const interval = setInterval(() => {
      fetchUserSession();
    }, 5 * 60 * 1000);

    window.addEventListener('focus', handleFocus);
    return () => {
      window.removeEventListener('focus', handleFocus);
      clearInterval(interval);
    };
  }, [user?.id, fetchUserSession]);

  const isEmployee = user?.role === 'EMPLOYEE';
  const isSuperAdmin = user?.email === 'horaciowalterortiz@gmail.com';

  return (
    <Router>
      <Routes>

        <Route path="/login" element={!user ? <Login /> : <Navigate to="/dashboard" />} />
        
        <Route 
          path="/dashboard" 
          element={user ? <Layout><Dashboard /></Layout> : <Navigate to="/login" />} 
        />
        <Route 
          path="/billing" 
          element={user ? (!isEmployee ? <Layout><SubscriptionPay /></Layout> : <Navigate to="/dashboard" />) : <Navigate to="/login" />} 
        />
        <Route 
          path="/pos" 
          element={user ? <Layout><POS /></Layout> : <Navigate to="/login" />} 
        />
        <Route 
          path="/inventory" 
          element={user ? <Layout><Inventory /></Layout> : <Navigate to="/login" />} 
        />
        <Route 
          path="/cash" 
          element={user ? <Layout><Cash /></Layout> : <Navigate to="/login" />} 
        />
        <Route 
          path="/history" 
          element={user ? <Layout><History /></Layout> : <Navigate to="/login" />} 
        />
        <Route 
          path="/reports" 
          element={user ? (!isEmployee ? <Layout><Reports /></Layout> : <Navigate to="/dashboard" />) : <Navigate to="/login" />} 
        />
        <Route 
          path="/settings" 
          element={user ? (!isEmployee ? <Layout><Settings /></Layout> : <Navigate to="/dashboard" />) : <Navigate to="/login" />} 
        />
        <Route 
          path="/customers" 
          element={user ? (!isEmployee ? <Layout><Customers /></Layout> : <Navigate to="/dashboard" />) : <Navigate to="/login" />} 
        />
        <Route 
          path="/super-admin" 
          element={user && isSuperAdmin ? <Layout><SuperAdmin /></Layout> : <Navigate to="/dashboard" />} 
        />
        <Route 
          path="/display" 
          element={user ? <CustomerDisplay /> : <Navigate to="/login" />} 
        />

        {/* Redirects */}
        <Route path="/" element={<Navigate to={user ? "/dashboard" : "/login"} />} />
      </Routes>

      {isRecoveringPassword && (
        <PasswordRecoveryModal onClose={() => setIsRecoveringPassword(false)} />
      )}
    </Router>
  );
};

const PasswordRecoveryModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const [newPassword, setNewPassword] = React.useState('');
  const [confirmPassword, setConfirmPassword] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [message, setMessage] = React.useState('');

  const handleSave = async () => {
    if (newPassword.trim().length < 6) {
      setMessage('La contraseña debe tener al menos 6 caracteres.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setMessage('Las contraseñas no coinciden.');
      return;
    }
    setSaving(true);
    setMessage('');
    try {
      const { error } = await supabase.auth.updateUser({ password: newPassword.trim() });
      if (error) throw error;
      setMessage('¡Contraseña actualizada! Ya podés iniciar sesión con la nueva.');
      setTimeout(onClose, 1800);
    } catch (err: any) {
      setMessage(err.message || 'No se pudo actualizar la contraseña.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[999] flex items-center justify-center bg-black/80 backdrop-blur-sm p-6">
      <div className="w-full max-w-sm bg-zinc-900 border border-white/10 rounded-3xl p-8 space-y-5 text-white shadow-2xl">
        <div>
          <h2 className="text-xl font-black">Nueva contraseña</h2>
          <p className="text-xs text-zinc-400 mt-1">Elegí una contraseña nueva para tu cuenta KIOSNET.</p>
        </div>
        <input
          type="password"
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
          placeholder="Nueva contraseña"
          autoComplete="new-password"
          autoCapitalize="none"
          autoCorrect="off"
          className="w-full bg-zinc-950 border border-white/10 rounded-xl px-4 py-3 text-sm outline-none focus:border-emerald-500/50"
        />
        <input
          type="password"
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          placeholder="Repetir contraseña"
          autoComplete="new-password"
          autoCapitalize="none"
          autoCorrect="off"
          className="w-full bg-zinc-950 border border-white/10 rounded-xl px-4 py-3 text-sm outline-none focus:border-emerald-500/50"
        />
        {message && <p className="text-xs text-emerald-400 font-semibold">{message}</p>}
        <div className="flex gap-3">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 bg-white/5 text-zinc-300 py-3 rounded-xl text-sm font-bold cursor-pointer"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="flex-1 bg-emerald-500 text-zinc-950 py-3 rounded-xl text-sm font-black disabled:opacity-50 cursor-pointer"
          >
            {saving ? 'Guardando...' : 'Guardar'}
          </button>
        </div>
      </div>
    </div>
  );
};

export default App;
