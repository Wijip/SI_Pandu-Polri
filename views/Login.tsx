
import React, { useState, useEffect, useCallback } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import { Personnel, LogEntry, SiteSettings } from '../types';

interface LoginProps {
  onLogin: (user: Personnel) => void;
  addLog?: (aktivitas: LogEntry['aktivitas'], keterangan: string) => void;
  siteSettings: SiteSettings;
  currentUser?: Personnel | null;
}

interface AuthSuccessResponse {
  success: true;
  mfa_required?: boolean;
  identifier?: string;
  tempToken?: string;
  expiresAt?: number;
  otpTtlSeconds?: number;
  user?: Personnel;
  message?: string;
}

interface AuthFailureResponse {
  success: false;
  code?: string;
  message?: string;
  locked?: boolean;
  expired?: boolean;
  remainingAttempts?: number;
  lockoutRemainingSeconds?: number;
  lockedUntil?: number;
}

type AuthApiResponse = AuthSuccessResponse | AuthFailureResponse;

const OTP_PATTERN = /^\d{6}$/;
const DEFAULT_OTP_TTL_MS = 5 * 60 * 1000;

const formatCountdown = (totalSeconds: number): string => {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
};

const parseJsonSafe = async (res: Response): Promise<AuthApiResponse | null> => {
  try {
    const parsed: unknown = await res.json();
    if (parsed && typeof parsed === 'object' && 'success' in parsed) {
      return parsed as AuthApiResponse;
    }
    return null;
  } catch {
    return null;
  }
};

const Login: React.FC<LoginProps> = ({ onLogin, siteSettings, currentUser }) => {
  const navigate = useNavigate();
  const location = useLocation();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [infoMessage, setInfoMessage] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [redirectToDashboard, setRedirectToDashboard] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  // MFA States (Fase 9.4: tempToken signed JWT)
  const [showMfaForm, setShowMfaForm] = useState(false);
  const [mfaCode, setMfaCode] = useState('');
  const [userIdentifier, setUserIdentifier] = useState('');
  const [tempToken, setTempToken] = useState('');
  const [mfaMessage, setMfaMessage] = useState('');
  const [otpExpiresAt, setOtpExpiresAt] = useState<number | null>(null);
  const [remainingOtpSeconds, setRemainingOtpSeconds] = useState(0);
  const [isResending, setIsResending] = useState(false);
  const [remainingAttempts, setRemainingAttempts] = useState<number | null>(null);

  // Temporary Lockout States
  const [lockoutUntil, setLockoutUntil] = useState<number | null>(null);
  const [lockoutRemainingSeconds, setLockoutRemainingSeconds] = useState(0);
  const [lockoutMessage, setLockoutMessage] = useState('');

  const clearPreMfaState = useCallback(() => {
    setTempToken('');
    setUserIdentifier('');
    setMfaCode('');
    setMfaMessage('');
    setOtpExpiresAt(null);
    setRemainingOtpSeconds(0);
    setRemainingAttempts(null);
    setInfoMessage('');
  }, []);

  const handleTemporaryLockout = useCallback(
    (failure: AuthFailureResponse) => {
      const waitSeconds =
        typeof failure.lockoutRemainingSeconds === 'number' && failure.lockoutRemainingSeconds > 0
          ? failure.lockoutRemainingSeconds
          : 300;
      const targetUntil =
        typeof failure.lockedUntil === 'number' && failure.lockedUntil > Date.now()
          ? failure.lockedUntil
          : Date.now() + waitSeconds * 1000;

      clearPreMfaState();
      setError('');
      setShowMfaForm(false);
      setLockoutUntil(targetUntil);
      setLockoutRemainingSeconds(waitSeconds);
      setLockoutMessage(
        failure.message ||
          `Batas percobaan verifikasi OTP terlampaui. Akun diblokir sementara selama ${formatCountdown(waitSeconds)}.`
      );

      if (location.pathname !== '/login') {
        navigate('/login', { replace: true });
      }
    },
    [clearPreMfaState, location.pathname, navigate]
  );

  // Sinkronisasi hitung mundur masa berlaku OTP (5 menit)
  useEffect(() => {
    if (!showMfaForm || otpExpiresAt === null) {
      return;
    }

    const syncOtpCountdown = () => {
      const secondsLeft = Math.max(0, Math.ceil((otpExpiresAt - Date.now()) / 1000));
      setRemainingOtpSeconds(secondsLeft);
    };

    syncOtpCountdown();
    const timerId = window.setInterval(syncOtpCountdown, 1000);
    return () => window.clearInterval(timerId);
  }, [showMfaForm, otpExpiresAt]);

  // Sinkronisasi hitung mundur masa pemblokiran sementara
  useEffect(() => {
    if (lockoutUntil === null) {
      return;
    }

    const syncLockoutCountdown = () => {
      const secondsLeft = Math.max(0, Math.ceil((lockoutUntil - Date.now()) / 1000));
      setLockoutRemainingSeconds(secondsLeft);
      if (secondsLeft <= 0) {
        setLockoutUntil(null);
        setLockoutMessage('');
      }
    };

    syncLockoutCountdown();
    const timerId = window.setInterval(syncLockoutCountdown, 1000);
    return () => window.clearInterval(timerId);
  }, [lockoutUntil]);

  // Redirect if already logged in
  if (currentUser || redirectToDashboard) return <Navigate to="/" replace />;

  const isLockedOut = lockoutRemainingSeconds > 0;
  const isOtpExpired = showMfaForm && remainingOtpSeconds <= 0;

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isLockedOut) {
      return;
    }

    setIsLoading(true);
    setError('');
    setInfoMessage('');

    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email, password })
      });

      const data = await parseJsonSafe(res);
      if (!data) {
        setError('Respon server tidak valid. Silakan coba lagi.');
        return;
      }

      if (data.success && data.mfa_required) {
        const nextExpiresAt =
          typeof data.expiresAt === 'number' ? data.expiresAt : Date.now() + DEFAULT_OTP_TTL_MS;
        setUserIdentifier(data.identifier || '');
        setTempToken(data.tempToken || '');
        setMfaMessage(data.message || 'Silakan masukkan kode OTP yang dikirim ke email Anda.');
        setMfaCode('');
        setRemainingAttempts(null);
        setOtpExpiresAt(nextExpiresAt);
        setRemainingOtpSeconds(Math.max(1, Math.ceil((nextExpiresAt - Date.now()) / 1000)));
        setLockoutUntil(null);
        setLockoutRemainingSeconds(0);
        setLockoutMessage('');
        setShowMfaForm(true);
      } else if (data.success && data.user) {
        clearPreMfaState();
        onLogin(data.user);
        setRedirectToDashboard(true);
      } else if (!data.success && (data.locked || data.code === 'MFA_LOCKED_OUT' || data.code === 'MFA_RATE_LIMITED')) {
        handleTemporaryLockout(data);
      } else {
        setError((!data.success && data.message) || 'Akses ditolak. Email atau kata sandi tidak valid.');
      }
    } catch (_err: unknown) {
      setError('Terjadi kesalahan koneksi ke server.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleVerifyMfa = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError('');
    setInfoMessage('');

    // Validasi ketat 6 digit angka tanpa penyaringan diam-diam sebelum mengirim request ke API
    if (!OTP_PATTERN.test(mfaCode)) {
      setError('Input kode tidak valid. Harap masukkan 6 digit angka.');
      return;
    }

    setIsLoading(true);

    try {
      const res = await fetch('/api/login/verify-mfa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ identifier: userIdentifier, code: mfaCode, tempToken })
      });

      const data = await parseJsonSafe(res);
      if (!data) {
        setError('Respon server tidak valid. Silakan coba lagi.');
        return;
      }

      if (data.success && data.user) {
        clearPreMfaState();
        setLockoutUntil(null);
        setLockoutRemainingSeconds(0);
        setLockoutMessage('');
        onLogin(data.user);
        setRedirectToDashboard(true);
        return;
      }

      const failure: AuthFailureResponse = data.success
        ? { success: false, message: 'Kode OTP tidak sesuai.' }
        : data;

      if (res.status === 429 || failure.locked || failure.code === 'MFA_LOCKED_OUT') {
        handleTemporaryLockout(failure);
        return;
      }

      if (
        failure.code === 'MFA_SESSION_EXPIRED' ||
        failure.code === 'MFA_SESSION_REVOKED' ||
        failure.code === 'MFA_SESSION_INVALID' ||
        failure.code === 'MFA_SESSION_REQUIRED'
      ) {
        clearPreMfaState();
        setShowMfaForm(false);
        setError(failure.message || 'Sesi pra-MFA telah berakhir. Silakan login kembali.');
        if (location.pathname !== '/login') {
          navigate('/login', { replace: true });
        }
        return;
      }

      if (failure.code === 'OTP_EXPIRED' || failure.expired) {
        setOtpExpiresAt(Date.now());
        setRemainingOtpSeconds(0);
        setRemainingAttempts(null);
        setError(
          failure.message ||
            'Kode OTP sudah kedaluwarsa (berlaku 5 menit). Silakan klik Kirim Ulang Kode OTP.'
        );
        return;
      }

      if (typeof failure.remainingAttempts === 'number') {
        setRemainingAttempts(failure.remainingAttempts);
      }

      setError(failure.message || 'Kode OTP tidak sesuai.');
    } catch (_err: unknown) {
      setError('Terjadi kesalahan koneksi ke server.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleResendOtp = async () => {
    if (!isOtpExpired || isResending || isLoading || isLockedOut) {
      return;
    }

    setError('');
    setInfoMessage('');
    setIsResending(true);

    try {
      const res = await fetch('/api/login/resend-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ tempToken })
      });

      const data = await parseJsonSafe(res);
      if (!data) {
        setError('Respon server tidak valid saat mengirim ulang kode OTP.');
        return;
      }

      if (data.success) {
        const nextExpiresAt =
          typeof data.expiresAt === 'number' ? data.expiresAt : Date.now() + DEFAULT_OTP_TTL_MS;
        if (data.tempToken) {
          setTempToken(data.tempToken);
        }
        setOtpExpiresAt(nextExpiresAt);
        setRemainingOtpSeconds(Math.max(1, Math.ceil((nextExpiresAt - Date.now()) / 1000)));
        setRemainingAttempts(null);
        setMfaCode('');
        setError('');
        setMfaMessage(data.message || 'Kode OTP baru telah dikirim ke email dinas Anda.');
        setInfoMessage('Kode OTP baru telah dikirim. Timer 5 menit telah direset.');
        return;
      }

      if (res.status === 429 && (data.locked || data.code === 'MFA_LOCKED_OUT')) {
        handleTemporaryLockout(data);
        return;
      }

      if (
        data.code === 'MFA_SESSION_EXPIRED' ||
        data.code === 'MFA_SESSION_REVOKED' ||
        data.code === 'MFA_SESSION_INVALID' ||
        data.code === 'MFA_SESSION_REQUIRED'
      ) {
        clearPreMfaState();
        setShowMfaForm(false);
        setError(data.message || 'Sesi pra-MFA telah berakhir. Silakan login kembali.');
        if (location.pathname !== '/login') {
          navigate('/login', { replace: true });
        }
        return;
      }

      setError(data.message || 'Gagal mengirim ulang kode OTP.');
    } catch (_err: unknown) {
      setError('Terjadi kesalahan koneksi ke server.');
    } finally {
      setIsResending(false);
    }
  };

  const handleCancelMfa = () => {
    clearPreMfaState();
    setError('');
    setShowMfaForm(false);
  };

  return (
    <div className="fixed inset-0 z-[200] bg-white flex flex-col md:flex-row font-sans overflow-hidden">
      <style>{`
        @media (max-width: 768px) {
          .login-mobile-bg {
            background-color: #0f172a;
            background-image: linear-gradient(rgba(0, 0, 0, 0.6), rgba(0, 0, 0, 0.6)), url('/img/polda_building.webp');
            background-size: cover;
            background-position: center;
            background-repeat: no-repeat;
          }
          .glass-mobile {
            background: rgba(255, 255, 255, 0.1) !important;
            backdrop-filter: blur(12px) !important;
            -webkit-backdrop-filter: blur(12px) !important;
            border: 1px solid rgba(255, 255, 255, 0.2) !important;
            box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.5) !important;
          }
        }
      `}</style>
      
      {/* Bagian Kiri dengan Gambar Latar Belakang */}
      <div className="hidden md:flex md:w-[50%] lg:w-[55%] relative flex-col justify-between p-12 text-white overflow-hidden">
        <div 
          className="absolute inset-0 z-0 bg-cover bg-center transition-all duration-700 scale-105 hover:scale-100"
          style={{ backgroundImage: 'url("/img/polda_building.webp")' }}
        >
          {/* Overlay Biru Transparan */}
          <div className="absolute inset-0 bg-blue-900/60 mix-blend-multiply"></div>
          <div className="absolute inset-0 bg-gradient-to-tr from-blue-950/90 via-blue-900/40 to-transparent"></div>
        </div>

        <div className="relative z-10 flex flex-col items-start gap-8 mt-20">
          {/* Logo Tanpa Frame - Lebih Clean */}
          <div className="w-32 h-32 flex items-center justify-center">
            <img 
              src={siteSettings.logo || "/img/Pandu.png"} 
              alt="Logo Unit" 
              className="w-full h-full object-contain drop-shadow-[0_20px_50px_rgba(0,0,0,0.5)]" 
            />
          </div>
          
          <div className="space-y-4">
            <h1 className="text-4xl font-black tracking-tight leading-tight uppercase drop-shadow-lg max-w-lg">
              {siteSettings.loginTitle || 'Reset Password Email Polri'}
            </h1>
            <h2 className="text-2xl font-bold tracking-tight uppercase opacity-90 drop-shadow-md">
              {siteSettings.loginSubtitle || 'Bid Tik Polda Jatim'}
            </h2>
          </div>
          
          <div className="pl-6 border-l-4 border-sky-400/60 space-y-2 py-1">
            <p className="text-xl font-bold tracking-wider drop-shadow-md uppercase">{siteSettings.loginTagline1 || 'MENGABDI DENGAN INTEGRITAS'}</p>
            <p className="text-xl font-bold tracking-wider drop-shadow-md uppercase">{siteSettings.loginTagline2 || 'MELAYANI DENGAN TEKNOLOGI'}</p>
          </div>
        </div>

        <div className="relative z-10 flex items-center justify-between w-full opacity-70 text-[10px] font-black uppercase tracking-[0.3em]">
          <span>© 2026 {siteSettings.name} - Bid Tik</span>
          <span>V 1.0</span>
        </div>
      </div>

      {/* Bagian Kanan - Formulir Login */}
      <div className="flex-1 flex flex-col items-center justify-center p-6 md:p-16 lg:p-24 bg-white md:bg-white shadow-[-20px_0_50px_rgba(0,0,0,0.05)] login-mobile-bg relative overflow-y-auto">
        <div className="w-full max-w-md space-y-8 md:space-y-12 glass-mobile p-8 md:p-0 rounded-[2.5rem] md:rounded-none transition-all duration-500">
          
          {/* Mobile Logo Implementation */}
          <div className="md:hidden flex flex-col items-center justify-center mb-2">
            <img 
              src="/img/Pandu.png" 
              alt="Logo Pandu" 
              className="w-[120px] h-auto object-contain drop-shadow-[0_10px_20px_rgba(0,0,0,0.4)] mb-2" 
            />
          </div>

          <div className="text-center md:text-left">
            <h2 className="text-3xl md:text-4xl font-black text-white md:text-slate-900 mb-3 md:mb-4 tracking-tight">
              {showMfaForm ? 'Verifikasi Keamanan' : 'Login Panel'}
            </h2>
            <p className="text-slate-200 md:text-slate-500 text-sm font-semibold leading-relaxed">
              {showMfaForm 
                ? mfaMessage || 'Silakan masukkan kode OTP yang telah dikirim ke email dinas Anda.' 
                : 'Selamat datang kembali. Silakan masukkan kredensial akun Anda untuk mengakses sistem administrasi.'}
            </p>
          </div>

          {!showMfaForm ? (
            <form onSubmit={handleSubmit} className="space-y-6 md:space-y-8">
              <div className="space-y-5 md:space-y-6">
                <div className="space-y-2">
                  <label className="text-xs font-black text-slate-300 md:text-slate-400 uppercase tracking-widest ml-1">Email Personel</label>
                  <div className="relative group">
                    <input 
                      type="email" 
                      className="w-full px-6 py-4 rounded-2xl border border-white/20 md:border-slate-100 bg-white/10 md:bg-slate-50/50 focus:bg-white/20 md:focus:bg-white focus:border-blue-500 focus:ring-4 focus:ring-blue-500/5 font-bold text-white md:text-slate-700 placeholder:text-slate-400 md:placeholder:text-slate-300 transition-all pr-14"
                      placeholder="Masukkan Email Dinas"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      required
                    />
                    <span className="material-symbols-outlined absolute right-5 top-1/2 -translate-y-1/2 text-slate-200 md:text-slate-300 group-focus-within:text-blue-500 transition-colors">mail</span>
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="flex justify-between items-center px-1">
                    <label className="text-xs font-black text-slate-300 md:text-slate-400 uppercase tracking-widest">Kata Sandi</label>
                  </div>
                  <div className="relative group">
                    <input 
                      type={showPassword ? "text" : "password"} 
                      className="w-full px-6 py-4 rounded-2xl border border-white/20 md:border-slate-100 bg-white/10 md:bg-slate-50/50 focus:bg-white/20 md:focus:bg-white focus:border-blue-500 focus:ring-4 focus:ring-blue-500/5 font-bold text-white md:text-slate-700 placeholder:text-slate-400 md:placeholder:text-slate-300 transition-all pr-14"
                      placeholder="••••••••"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      required
                    />
                    <button 
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="material-symbols-outlined absolute right-5 top-1/2 -translate-y-1/2 text-slate-200 md:text-slate-300 hover:text-slate-600 transition-colors"
                    >
                      {showPassword ? 'visibility_off' : 'visibility'}
                    </button>
                  </div>
                </div>
              </div>

              {lockoutMessage && (
                <div
                  role="alert"
                  className="text-[11px] font-bold text-amber-300 md:text-amber-700 bg-amber-500/15 md:bg-amber-50 p-4 rounded-2xl border border-amber-500/30 md:border-amber-200 space-y-1"
                >
                  <div className="flex items-center gap-2">
                    <span className="material-symbols-outlined text-lg">lock_clock</span>
                    <span>Pemblokiran Sementara Aktif</span>
                  </div>
                  <p className="leading-relaxed">{lockoutMessage}</p>
                  {isLockedOut && (
                    <p className="font-black uppercase tracking-wider text-[10px]">
                      Sisa waktu tunggu: {formatCountdown(lockoutRemainingSeconds)}
                    </p>
                  )}
                </div>
              )}

              {error && (
                <div role="alert" className="text-[11px] font-bold text-rose-400 md:text-rose-600 bg-rose-500/10 md:bg-rose-50 p-4 rounded-2xl border border-rose-500/20 md:border-rose-100 flex items-center gap-3 animate-pulse">
                  <span className="material-symbols-outlined text-lg">warning</span>
                  {error}
                </div>
              )}

              <button 
                type="submit"
                disabled={isLoading || isLockedOut}
                className={`w-full py-5 rounded-2xl font-black text-sm uppercase tracking-widest text-white shadow-2xl flex items-center justify-center gap-4 transition-all active:scale-[0.97] ${
                  (isLoading || isLockedOut) ? 'bg-blue-400 cursor-not-allowed' : 'bg-blue-600 hover:bg-blue-700 shadow-blue-900/20 hover:shadow-blue-900/40 hover:-translate-y-0.5'
                }`}
              >
                {isLoading ? (
                  <div className="w-5 h-5 border-[3px] border-white/30 border-t-white rounded-full animate-spin"></div>
                ) : isLockedOut ? (
                  <>
                    Terkunci ({formatCountdown(lockoutRemainingSeconds)})
                    <span className="material-symbols-outlined text-xl">lock</span>
                  </>
                ) : (
                  <>
                    Proses Login
                    <span className="material-symbols-outlined text-xl">arrow_forward</span>
                  </>
                )}
              </button>
            </form>
          ) : (
            <form onSubmit={handleVerifyMfa} noValidate className="space-y-6 md:space-y-8">
              <div className="space-y-2">
                <div className="flex items-center justify-between px-1">
                  <label className="text-xs font-black text-slate-300 md:text-slate-400 uppercase tracking-widest">Kode OTP (6 Digit)</label>
                  <span
                    className={`text-[11px] font-black uppercase tracking-wider ${
                      isOtpExpired
                        ? 'text-rose-400 md:text-rose-600'
                        : 'text-sky-300 md:text-blue-600'
                    }`}
                  >
                    {isOtpExpired
                      ? 'Kode Kedaluwarsa'
                      : `Berlaku ${formatCountdown(remainingOtpSeconds)}`}
                  </span>
                </div>
                <div className="relative group">
                  <input 
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    className="w-full px-6 py-4 text-center tracking-[0.5em] text-2xl rounded-2xl border border-white/20 md:border-slate-100 bg-white/10 md:bg-slate-50/50 focus:bg-white/20 md:focus:bg-white focus:border-blue-500 focus:ring-4 focus:ring-blue-500/5 font-black text-white md:text-slate-700 placeholder:text-slate-400/50 md:placeholder:text-slate-300/50 transition-all"
                    placeholder="------"
                    value={mfaCode}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                      setMfaCode(e.target.value);
                      if (error) setError('');
                    }}
                    aria-label="Kode OTP (6 Digit)"
                  />
                </div>
                {remainingAttempts !== null && (
                  <p className="text-[11px] font-bold text-amber-300 md:text-amber-600 px-1">
                    Sisa kesempatan percobaan: {remainingAttempts} kali
                  </p>
                )}
              </div>

              {infoMessage && (
                <div role="status" className="text-[11px] font-bold text-emerald-300 md:text-emerald-700 bg-emerald-500/10 md:bg-emerald-50 p-4 rounded-2xl border border-emerald-500/20 md:border-emerald-200 flex items-center gap-3">
                  <span className="material-symbols-outlined text-lg">mark_email_read</span>
                  <span>{infoMessage}</span>
                </div>
              )}

              {error && (
                <div role="alert" className="text-[11px] font-bold text-rose-400 md:text-rose-600 bg-rose-500/10 md:bg-rose-50 p-4 rounded-2xl border border-rose-500/20 md:border-rose-100 flex items-center gap-3 animate-pulse">
                  <span className="material-symbols-outlined text-lg">warning</span>
                  <span>{error}</span>
                </div>
              )}

              <div className="flex flex-col gap-3">
                <button 
                  type="submit"
                  disabled={isLoading || isResending || isLockedOut}
                  className={`w-full py-5 rounded-2xl font-black text-sm uppercase tracking-widest text-white shadow-2xl flex items-center justify-center gap-4 transition-all active:scale-[0.97] ${
                    (isLoading || isResending || isLockedOut) ? 'bg-blue-400 cursor-not-allowed' : 'bg-emerald-600 hover:bg-emerald-700 shadow-emerald-900/20 hover:shadow-emerald-900/40 hover:-translate-y-0.5'
                  }`}
                >
                  {isLoading ? (
                    <div className="w-5 h-5 border-[3px] border-white/30 border-t-white rounded-full animate-spin"></div>
                  ) : (
                    <>
                      Verifikasi & Masuk
                      <span className="material-symbols-outlined text-xl">verified_user</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={handleResendOtp}
                  disabled={!isOtpExpired || isResending || isLoading || isLockedOut}
                  className={`w-full py-3.5 rounded-2xl font-black text-xs uppercase tracking-widest flex items-center justify-center gap-2 transition-all border ${
                    !isOtpExpired || isResending || isLoading || isLockedOut
                      ? 'border-white/10 md:border-slate-200 text-slate-400 bg-white/5 md:bg-slate-100 cursor-not-allowed'
                      : 'border-blue-500/30 md:border-blue-200 text-sky-300 md:text-blue-600 bg-blue-500/10 md:bg-blue-50 hover:bg-blue-500/20 md:hover:bg-blue-100'
                  }`}
                >
                  {isResending ? (
                    <>
                      <div className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin"></div>
                      <span>Mengirim Ulang...</span>
                    </>
                  ) : isOtpExpired ? (
                    <>
                      <span className="material-symbols-outlined text-base">refresh</span>
                      <span>Kirim Ulang Kode OTP</span>
                    </>
                  ) : (
                    <>
                      <span className="material-symbols-outlined text-base">schedule</span>
                      <span>Kirim Ulang Kode OTP ({formatCountdown(remainingOtpSeconds)})</span>
                    </>
                  )}
                </button>
                
                <button 
                  type="button"
                  onClick={handleCancelMfa}
                  className="text-xs font-bold text-slate-400 hover:text-slate-600 dark:text-slate-400 dark:hover:text-slate-300 uppercase tracking-wider py-2"
                >
                  Batal & Kembali
                </button>
              </div>
            </form>
          )}

          <div className="pt-2 md:pt-4">
             <div className="p-5 bg-white/5 md:bg-slate-50 rounded-[2rem] border border-white/10 md:border-slate-100">
               <div className="flex items-center gap-2 mb-3">
                 <span className="w-1.5 h-1.5 rounded-full bg-sky-500"></span>
                 <p className="text-[10px] font-black text-slate-300 md:text-slate-400 uppercase tracking-widest">Informasi Penting</p>
               </div>
               <p className="text-[11px] font-bold text-slate-300 md:text-slate-600 leading-relaxed">
                 Gunakan email dinas yang sudah diverifikasi oleh Bid Tik. Jika belum memiliki akses, silakan hubungi pusat bantuan kami.
               </p>
             </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default Login;
