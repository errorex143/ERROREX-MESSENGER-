import React, { useState, useEffect } from 'react';
import {
  standaloneAuth,
  auth,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword
} from '../../lib/standaloneApi';
import { CrownLogo } from '../common/CrownLogo';
import { Mail, ArrowRight, ShieldCheck, KeyRound, AlertCircle, CheckCircle2, User, Check, Crown, ArrowLeft } from 'lucide-react';

interface AuthModalProps {
  isOpen: boolean;
  onClose: () => void;
}

interface SetupStatus {
  hasAdmin: boolean;
  allowRegistration: boolean;
  maintenanceMode: boolean;
  dbConnected: boolean;
}

export const AuthModal: React.FC<AuthModalProps> = ({ isOpen, onClose }) => {
  const [isRegister, setIsRegister] = useState(false);
  const [isRecoveryMode, setIsRecoveryMode] = useState(false);
  const [recoveryMethod, setRecoveryMethod] = useState<'pin' | 'token'>('pin');
  const [setupStatus, setSetupStatus] = useState<SetupStatus | null>(null);

  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [recoveryPin, setRecoveryPin] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [rememberEmail, setRememberEmail] = useState(true);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;

    try {
      const saved = localStorage.getItem('errorex_saved_credentials');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed.email) setEmail(parsed.email);
        if (parsed.rememberMe !== undefined) setRememberEmail(Boolean(parsed.rememberMe));
      }
    } catch {
      // quiet
    }

    fetch('/api/setup/status', { credentials: 'include' })
      .then(r => (r.ok ? r.json() : null))
      .then((data: SetupStatus | null) => {
        if (data) {
          setSetupStatus(data);
          if (data.dbConnected && !data.hasAdmin) {
            setIsRegister(true);
          }
        }
      })
      .catch(() => {});
  }, [isOpen]);

  if (!isOpen) return null;

  const isFirstTimeBootstrap = Boolean(setupStatus?.dbConnected && setupStatus?.hasAdmin === false);

  const handleRecoverySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfoMessage(null);
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail.includes('@')) {
      setError('Enter your account email.');
      return;
    }
    if (recoveryMethod === 'pin' && !/^\d{8}$/.test(recoveryPin.trim())) {
      setError('Enter your exact 8-digit Calculator PIN.');
      return;
    }
    if (recoveryMethod === 'token' && !resetToken.trim()) {
      setError('Enter the Reset Token provided by your Admin.');
      return;
    }
    if (password.length < 6 || password !== confirmPassword) {
      setError('New passwords must match and be at least 6 characters.');
      return;
    }

    setLoading(true);
    try {
      await standaloneAuth.completePasswordReset({
        email: cleanEmail,
        pin: recoveryMethod === 'pin' ? recoveryPin.trim() : undefined,
        resetToken: recoveryMethod === 'token' ? resetToken.trim() : undefined,
        newPassword: password
      });
      setIsRecoveryMode(false);
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Unable to verify recovery credentials.');
    } finally {
      setLoading(false);
    }
  };

  const handleEmailAuth = async (e: React.FormEvent) => {
    if (isRecoveryMode) {
      await handleRecoverySubmit(e);
      return;
    }
    e.preventDefault();
    setError(null);
    setInfoMessage(null);

    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail.includes('@') || !cleanEmail.includes('.')) {
      setError('Please enter a valid email address.');
      return;
    }

    if (isRegister || isFirstTimeBootstrap) {
      if (password.length < 6) {
        setError('Password must be at least 6 characters.');
        return;
      }
      if (!confirmPassword) {
        setError('Please re-enter your password in Confirm Password.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Both passwords do not match. Please enter the same password twice.');
        return;
      }

      setLoading(true);
      try {
        const cred = isFirstTimeBootstrap
          ? await standaloneAuth.bootstrapAdminAccount(cleanEmail, password, displayName.trim())
          : await createUserWithEmailAndPassword(auth, cleanEmail, password, displayName.trim());

        if (rememberEmail) {
          localStorage.setItem(
            'errorex_saved_credentials',
            JSON.stringify({ email: cleanEmail, rememberMe: true })
          );
        } else {
          localStorage.removeItem('errorex_saved_credentials');
        }

        if (cred.user) {
          localStorage.removeItem(`errorex_unlocked_${cred.user.uid}`);
        }
        onClose();
      } catch (err: any) {
        setError(err?.message || 'Registration failed.');
      } finally {
        setLoading(false);
      }
      return;
    }

    setLoading(true);
    try {
      await signInWithEmailAndPassword(auth, cleanEmail, password);
      if (rememberEmail) {
        localStorage.setItem(
          'errorex_saved_credentials',
          JSON.stringify({ email: cleanEmail, rememberMe: true })
        );
      } else {
        localStorage.removeItem('errorex_saved_credentials');
      }
      onClose();
    } catch (err: any) {
      if (err?.status === 409 && err?.data?.code === 'PASSWORD_MIGRATION_REQUIRED') {
        setIsRecoveryMode(true);
        setRecoveryMethod(err?.data?.hasPin ? 'pin' : 'token');
        setPassword('');
        setConfirmPassword('');
        setInfoMessage(
          'Migrated account detected! Verify your identity with your 8-digit Calculator PIN (or an Admin Reset Token) to set a new password.'
        );
      } else {
        setError(err?.message || 'Invalid email or password.');
      }
    } finally {
      setLoading(false);
    }
  };

  const passwordsMatch = Boolean(password && confirmPassword && password === confirmPassword);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-5 bg-black/80 backdrop-blur-md overflow-y-auto"
      onClick={onClose}
    >
      <div
        className="relative w-full sm:max-w-md p-5 sm:p-8 pb-[max(1.25rem,env(safe-area-inset-bottom))] rounded-t-3xl sm:rounded-3xl bg-[#0E0E12] border-t sm:border border-[var(--accent-border)] gold-glow shadow-2xl max-h-[94dvh] overflow-y-auto"
        onClick={e => e.stopPropagation()}
      >
        <div className="sm:hidden w-10 h-1 rounded-full bg-neutral-500/40 mx-auto mb-3" />

        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="absolute right-4 top-4 w-9 h-9 rounded-full bg-white/5 hover:bg-white/10 text-neutral-400 hover:text-white flex items-center justify-center transition-colors cursor-pointer"
        >
          ✕
        </button>

        {/* Header with Crown */}
        <div className="flex flex-col items-center text-center mb-5">
          <CrownLogo size="lg" showWordmark={true} />
          <p className="mt-2 text-xs uppercase tracking-[0.2em] text-[#A3A3A3]">
            {isRecoveryMode
              ? 'Account Recovery • Set New Password'
              : isFirstTimeBootstrap
              ? 'Initial Setup • Claim Server Admin'
              : isRegister
              ? 'Step 1 of 2 • Create Sovereign ID'
              : 'Authenticate Account'}
          </p>
        </div>

        {isFirstTimeBootstrap && !isRecoveryMode && (
          <div className="mb-4 p-3 rounded-xl bg-[var(--accent-surface)] border border-[var(--accent-primary)]/40 text-xs text-neutral-200 flex items-start gap-2">
            <Crown className="w-4 h-4 text-[var(--accent-primary)] shrink-0 mt-0.5" />
            <span>
              No administrator exists on this server yet. Create the first account below to become the server Admin.
            </span>
          </div>
        )}

        {setupStatus?.maintenanceMode && (
          <div className="mb-4 p-3 rounded-xl bg-amber-950/40 border border-amber-500/40 text-amber-300 text-xs">
            Server maintenance mode is enabled. Only administrator logins are permitted right now.
          </div>
        )}

        {!isFirstTimeBootstrap && !isRecoveryMode && (
          <div className="flex rounded-xl bg-black/50 p-1 mb-5 border border-white/5">
            <button
              type="button"
              onClick={() => {
                setIsRegister(false);
                setError(null);
                setInfoMessage(null);
              }}
              className={`flex-1 min-h-[40px] py-2 text-xs font-semibold rounded-lg transition-all cursor-pointer ${
                !isRegister
                  ? 'bg-gradient-to-r from-[var(--accent-primary)] to-[var(--accent-secondary)] text-black shadow-md'
                  : 'text-neutral-400 hover:text-white'
              }`}
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => {
                setIsRegister(true);
                setError(null);
                setInfoMessage(null);
              }}
              className={`flex-1 min-h-[40px] py-2 text-xs font-semibold rounded-lg transition-all cursor-pointer ${
                isRegister
                  ? 'bg-gradient-to-r from-[var(--accent-primary)] to-[var(--accent-secondary)] text-black shadow-md'
                  : 'text-neutral-400 hover:text-white'
              }`}
            >
              Create Account
            </button>
          </div>
        )}

        {isRecoveryMode && (
          <div className="mb-4 space-y-2.5">
            <button
              type="button"
              onClick={() => {
                setIsRecoveryMode(false);
                setError(null);
                setInfoMessage(null);
              }}
              className="text-xs text-neutral-400 hover:text-white inline-flex items-center gap-1 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back to Sign In</span>
            </button>
            <div className="flex rounded-xl bg-black/50 p-1 border border-white/5">
              <button
                type="button"
                onClick={() => setRecoveryMethod('pin')}
                className={`flex-1 py-2 text-xs font-semibold rounded-lg cursor-pointer ${
                  recoveryMethod === 'pin'
                    ? 'bg-[var(--accent-primary)] text-black'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                Use 8-Digit PIN
              </button>
              <button
                type="button"
                onClick={() => setRecoveryMethod('token')}
                className={`flex-1 py-2 text-xs font-semibold rounded-lg cursor-pointer ${
                  recoveryMethod === 'token'
                    ? 'bg-[var(--accent-primary)] text-black'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                Use Admin Token
              </button>
            </div>
          </div>
        )}

        {isRegister && setupStatus && setupStatus.allowRegistration === false && !isFirstTimeBootstrap && (
          <div className="mb-4 p-3 rounded-xl bg-amber-950/40 border border-amber-500/40 text-amber-300 text-xs">
            Public account registration is currently disabled by your server administrator.
          </div>
        )}

        {error && (
          <div className="mb-4 flex items-start gap-2.5 p-3 text-xs rounded-xl bg-rose-950/40 border border-rose-500/40 text-rose-300">
            <AlertCircle className="w-4 h-4 shrink-0 text-rose-400 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {infoMessage && (
          <div className="mb-4 flex items-start gap-2.5 p-3 text-xs rounded-xl bg-emerald-950/40 border border-emerald-500/40 text-emerald-300">
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400 mt-0.5" />
            <span>{infoMessage}</span>
          </div>
        )}

        {/* Form */}
        <form onSubmit={handleEmailAuth} className="space-y-3.5">
          {!isRecoveryMode && (isRegister || isFirstTimeBootstrap) && (
            <div>
              <label className="block text-xs font-medium text-neutral-300 mb-1.5">
                Full Name / Display Name
              </label>
              <div className="relative">
                <User className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-neutral-500 pointer-events-none" />
                <input
                  type="text"
                  maxLength={25}
                  value={displayName}
                  onChange={e => setDisplayName(e.target.value)}
                  placeholder="Your Name (visible in Find Members)"
                  className="w-full pl-10 pr-4 py-2.5 text-base sm:text-sm rounded-xl bg-neutral-900/80 border border-neutral-700/60 focus:border-[var(--accent-primary)] focus:outline-none text-white placeholder-neutral-500 transition-colors"
                />
              </div>
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-neutral-300 mb-1.5">
              Email Address
            </label>
            <div className="relative">
              <Mail className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-neutral-500 pointer-events-none" />
              <input
                type="email"
                required
                value={email}
                onChange={e => setEmail(e.target.value)}
                placeholder="you@domain.com"
                className="w-full pl-10 pr-4 py-2.5 text-base sm:text-sm rounded-xl bg-neutral-900/80 border border-neutral-700/60 focus:border-[var(--accent-primary)] focus:outline-none text-white placeholder-neutral-500 transition-colors"
              />
            </div>
          </div>

          {isRecoveryMode && recoveryMethod === 'pin' && (
            <div>
              <label className="block text-xs font-medium text-neutral-300 mb-1.5">
                Existing 8-Digit Calculator PIN
              </label>
              <div className="relative">
                <ShieldCheck className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-neutral-500 pointer-events-none" />
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={8}
                  required
                  value={recoveryPin}
                  onChange={e => setRecoveryPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                  placeholder="8-digit PIN"
                  className="w-full pl-10 pr-4 py-2.5 text-base sm:text-sm font-mono rounded-xl bg-neutral-900/80 border border-neutral-700/60 focus:border-[var(--accent-primary)] focus:outline-none text-white placeholder-neutral-500 transition-colors"
                />
              </div>
            </div>
          )}

          {isRecoveryMode && recoveryMethod === 'token' && (
            <div>
              <label className="block text-xs font-medium text-neutral-300 mb-1.5">
                Admin One-Time Reset Token
              </label>
              <div className="relative">
                <KeyRound className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-neutral-500 pointer-events-none" />
                <input
                  type="text"
                  required
                  value={resetToken}
                  onChange={e => setResetToken(e.target.value)}
                  placeholder="Paste reset token from Admin"
                  className="w-full pl-10 pr-4 py-2.5 text-base sm:text-sm font-mono rounded-xl bg-neutral-900/80 border border-neutral-700/60 focus:border-[var(--accent-primary)] focus:outline-none text-white placeholder-neutral-500 transition-colors"
                />
              </div>
            </div>
          )}

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-xs font-medium text-neutral-300">
                {isRecoveryMode ? 'New Account Password' : 'Account Password'}
              </label>
              {!isRegister && !isFirstTimeBootstrap && !isRecoveryMode && (
                <button
                  type="button"
                  onClick={() => {
                    setIsRecoveryMode(true);
                    setError(null);
                    setInfoMessage(
                      'Recover or migrate your password using your 8-digit Calculator PIN or an Admin Reset Token.'
                    );
                  }}
                  className="text-xs text-[var(--accent-primary)] hover:underline cursor-pointer"
                >
                  Forgot / Recover?
                </button>
              )}
            </div>
            <div className="relative">
              <KeyRound className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-neutral-500 pointer-events-none" />
              <input
                type="password"
                required
                value={password}
                onChange={e => setPassword(e.target.value)}
                placeholder="Minimum 6 characters"
                className="w-full pl-10 pr-4 py-2.5 text-base sm:text-sm rounded-xl bg-neutral-900/80 border border-neutral-700/60 focus:border-[var(--accent-primary)] focus:outline-none text-white placeholder-neutral-500 transition-colors"
              />
            </div>
          </div>

          {(isRegister || isFirstTimeBootstrap || isRecoveryMode) && (
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="block text-xs font-medium text-neutral-300">
                  Confirm Password
                </label>
                {confirmPassword && (
                  <span
                    className={`text-[10px] font-mono flex items-center gap-1 ${
                      passwordsMatch ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {passwordsMatch ? <Check className="w-3 h-3" /> : null}
                    {passwordsMatch ? 'Matched' : 'Not matched'}
                  </span>
                )}
              </div>
              <div className="relative">
                <ShieldCheck className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-neutral-500 pointer-events-none" />
                <input
                  type="password"
                  required
                  value={confirmPassword}
                  onChange={e => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter same password"
                  className="w-full pl-10 pr-4 py-2.5 text-base sm:text-sm rounded-xl bg-neutral-900/80 border border-neutral-700/60 focus:border-[var(--accent-primary)] focus:outline-none text-white placeholder-neutral-500 transition-colors"
                />
              </div>
            </div>
          )}

          {!isRecoveryMode && (
            <div className="flex items-center justify-between text-xs pt-1">
              <label className="flex items-center gap-2 cursor-pointer select-none text-neutral-300 hover:text-white transition-colors">
                <input
                  type="checkbox"
                  checked={rememberEmail}
                  onChange={e => setRememberEmail(e.target.checked)}
                  className="w-4 h-4 rounded border-neutral-700 bg-neutral-900 text-[var(--accent-primary)] focus:ring-[var(--accent-primary)] focus:ring-offset-0 cursor-pointer"
                />
                <span>Remember email on this device</span>
              </label>
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full min-h-[46px] py-3 rounded-xl gold-button-accent flex items-center justify-center gap-2 text-xs uppercase tracking-wider disabled:opacity-50 mt-2 cursor-pointer"
          >
            {loading ? (
              <span className="inline-block w-4 h-4 border-2 border-black border-t-transparent rounded-full animate-spin" />
            ) : (
              <>
                <span>
                  {isRecoveryMode
                    ? 'Reset Password & Sign In'
                    : isFirstTimeBootstrap
                    ? 'Create Admin & Set Calculator PIN'
                    : isRegister
                    ? 'Next: Set Calculator PIN'
                    : 'Sign In'}
                </span>
                <ArrowRight className="w-4 h-4" />
              </>
            )}
          </button>
        </form>

        <div className="mt-5 pt-3 border-t border-neutral-800 text-center">
          <p className="text-[11px] text-neutral-500">
            {isRegister || isFirstTimeBootstrap
              ? 'Step 1: Create Account → Step 2: Set your 8-digit Calculator Unlock PIN.'
              : 'Account password and secret 8-digit Calculator PIN are verified by Cloudflare Workers.'}
          </p>
        </div>
      </div>
    </div>
  );
};
