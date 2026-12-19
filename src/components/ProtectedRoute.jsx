import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/authContext';
import { ShieldAlert } from 'lucide-react';
import { canAccessProtectedRoute } from '../utils/authRouting.js';

export default function ProtectedRoute({ children, requiredRole }) {
  const { user, initializing } = useAuth();
  const location = useLocation();

  if (initializing) {
    return (
      <div className="flex min-h-[240px] items-center justify-center p-8" role="status">
        <div className="h-5 w-5 animate-spin rounded-full border-2 border-gym-border border-t-amber-500" />
      </div>
    );
  }

  if (requiredRole && user && user.status === 'active' && user.role !== requiredRole) {
    return (
      <div className="p-8 max-w-lg mx-auto text-center">
        <div className="bg-gym-card border border-rose-500/50 rounded-2xl p-8 shadow-xl text-center">
          <div className="w-14 h-14 rounded-2xl bg-rose-500/10 border border-rose-500/30 flex items-center justify-center text-rose-500 mx-auto mb-4">
            <ShieldAlert size={32} />
          </div>
          <h2 className="text-xl font-black text-gym-text mb-2">Restricted to Gym Owner</h2>
          <p className="text-xs text-gym-muted mb-6">
            This operational area requires Owner / Administrator privileges. Your current account ({user.name}) is signed in with the <strong>{user.role}</strong> role.
          </p>
          <a
            href="/"
            className="inline-flex px-4 py-2.5 rounded-xl bg-gym-surface hover:bg-gym-hover border border-gym-border text-xs font-bold text-gym-text"
          >
            Return to Dashboard
          </a>
        </div>
      </div>
    );
  }

  if (!canAccessProtectedRoute(user, requiredRole)) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  return children;
}
