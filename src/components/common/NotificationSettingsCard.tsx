import React, { useState, useEffect } from 'react';
import { useAuth } from '../../context/AuthContext';
import {
  NotificationPrefs,
  BrowserPermissionState,
  getNotificationPrefs,
  saveNotificationPrefs,
  subscribeNotificationPrefs,
  getBrowserNotificationPermission,
  requestBrowserNotificationPermission,
  subscribeBrowserToWebPush,
  playMessageNotificationChime,
  triggerDeviceVibration,
  dispatchSystemNotification
} from '../../lib/notifications';
import {
  Bell,
  Volume2,
  Smartphone,
  MonitorSmartphone,
  Check,
  AlertCircle,
  Send,
  Calculator
} from 'lucide-react';

interface NotificationSettingsCardProps {
  compact?: boolean;
  onTestToast?: () => void;
}

export const NotificationSettingsCard: React.FC<NotificationSettingsCardProps> = ({
  compact = false,
  onTestToast
}) => {
  const { user } = useAuth();
  const [prefs, setPrefs] = useState<NotificationPrefs>(() => getNotificationPrefs());
  const [permission, setPermission] = useState<BrowserPermissionState>(() =>
    getBrowserNotificationPermission()
  );
  const [requesting, setRequesting] = useState(false);
  const [testNotice, setTestNotice] = useState<string | null>(null);

  useEffect(() => {
    const unsub = subscribeNotificationPrefs(setPrefs);
    const syncPermission = () => setPermission(getBrowserNotificationPermission());
    window.addEventListener('focus', syncPermission);
    document.addEventListener('visibilitychange', syncPermission);
    return () => {
      unsub();
      window.removeEventListener('focus', syncPermission);
      document.removeEventListener('visibilitychange', syncPermission);
    };
  }, []);

  const handleEnableDeviceAlerts = async () => {
    setRequesting(true);
    const result = await requestBrowserNotificationPermission(user?.uid);
    setPermission(result);
    setRequesting(false);

    if (result === 'granted') {
      saveNotificationPrefs({ browserAlertsEnabled: true });
      if (user?.uid) {
        subscribeBrowserToWebPush(user.uid).catch(() => {});
      }
      playMessageNotificationChime();
      triggerDeviceVibration();
      await dispatchSystemNotification({
        title: 'Calculator',
        body: 'Calculation ready · 1',
        tag: 'errorex-enabled-test'
      });
      onTestToast?.();
      setTestNotice('Calculator stealth notifications & 10x vibration enabled for this device!');
      setTimeout(() => setTestNotice(null), 3500);
    }
  };

  const handleSendTest = async () => {
    playMessageNotificationChime();
    triggerDeviceVibration();
    onTestToast?.();
    if (permission === 'granted') {
      await dispatchSystemNotification({
        title: 'ERROREX · Sample Message',
        body: 'Sample notification alert test on your device.',
        tag: 'errorex-test-alert'
      });
      setTestNotice(
        prefs.stealthCalculatorMode
          ? 'Stealth Calculator logo notification + 10x vibration sent!'
          : 'Test notification + 10x vibration sent!'
      );
    } else {
      setTestNotice('In-app alert & 10x vibration tested! Tap Enable Alerts for status bar pop-ups.');
    }
    setTimeout(() => setTestNotice(null), 3500);
  };

  const togglePref = (key: keyof NotificationPrefs) => {
    saveNotificationPrefs({ [key]: !prefs[key] });
  };

  return (
    <div
      className={`${compact ? 'p-3' : 'p-3 sm:p-4'} rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] space-y-2.5 sm:space-y-3 shadow-sm`}
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div className="flex items-start gap-2.5 min-w-0">
          <div className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-[var(--accent-surface)] border border-[var(--accent-border)] flex items-center justify-center text-[var(--accent-primary)] shrink-0 mt-0.5">
            <Calculator className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-xs font-bold text-[var(--text-main)]">
                Stealth Notifications (Mobile, Tablet &amp; Laptop)
              </h3>
              {permission === 'granted' ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/15 text-emerald-500 dark:text-emerald-400 border border-emerald-500/30">
                  <Check className="w-2.5 h-2.5" />
                  <span>Active</span>
                </span>
              ) : permission === 'denied' ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-rose-500/15 text-rose-500 dark:text-rose-400 border border-rose-500/30">
                  <AlertCircle className="w-2.5 h-2.5" />
                  <span>Blocked</span>
                </span>
              ) : null}
            </div>
            <p className="text-[10.5px] sm:text-[11px] text-[var(--text-muted)] mt-0.5 leading-relaxed">
              {permission === 'granted'
                ? prefs.stealthCalculatorMode
                  ? 'Status bar shows only Calculator logo (no message text) with 10x vibration, even when closed or reconnecting.'
                  : 'Complete alerts with sender name and preview appear even in background or closed tabs.'
                : permission === 'denied'
                ? 'Browser blocked notifications. Tap the lock/settings icon in your browser address bar and allow Notifications.'
                : permission === 'unsupported'
                ? 'In-app toast banners, badge counters, and chime alerts are active. Add to Home Screen on iOS for OS alerts.'
                : 'Enable Alerts so incoming messages vibrate 10x and show a disguised Calculator icon on your mobile status bar.'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
          {permission === 'default' && (
            <button
              type="button"
              onClick={handleEnableDeviceAlerts}
              disabled={requesting}
              className="min-h-[34px] sm:min-h-[40px] py-1.5 sm:py-2 px-3 sm:px-3.5 rounded-xl gold-button-accent text-[11px] sm:text-xs font-bold text-black flex items-center gap-1.5 shadow-sm cursor-pointer disabled:opacity-60 whitespace-nowrap"
            >
              <Bell className="w-3.5 h-3.5" />
              <span>{requesting ? 'Enabling...' : 'Enable Alerts'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleSendTest}
            className="min-h-[34px] sm:min-h-[40px] py-1.5 sm:py-2 px-2.5 sm:px-3 rounded-xl gold-button border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-[11px] sm:text-xs font-semibold text-[var(--accent-primary)] flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <Send className="w-3.5 h-3.5" />
            <span>Test</span>
          </button>
        </div>
      </div>

      {testNotice && (
        <div className="p-2.5 rounded-xl bg-emerald-950/40 border border-emerald-500/40 text-emerald-300 text-[11px] flex items-center gap-2">
          <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          <span>{testNotice}</span>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 sm:gap-2 pt-1 border-t border-neutral-200 dark:border-white/5">
        <button
          type="button"
          onClick={() => togglePref('stealthCalculatorMode')}
          className="min-h-[36px] sm:min-h-[42px] px-2.5 sm:px-3 py-1.5 sm:py-2 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)]/70 flex items-center justify-between gap-2 text-left cursor-pointer sm:col-span-2"
        >
          <span className="flex items-center gap-2 text-[11px] sm:text-xs font-medium text-[var(--text-main)] min-w-0">
            <Calculator className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
            <span className="truncate">Calculator Logo Only (Hide Msg on Status Bar)</span>
          </span>
          <span
            className={`w-9 h-5 rounded-full transition-colors relative shrink-0 ${
              prefs.stealthCalculatorMode ? 'bg-[var(--accent-primary)]' : 'bg-neutral-400 dark:bg-neutral-700'
            }`}
          >
            <span
              className={`w-3.5 h-3.5 rounded-full bg-white absolute top-[3px] transition-transform ${
                prefs.stealthCalculatorMode ? 'right-[3px]' : 'left-[3px]'
              }`}
            />
          </span>
        </button>

        <button
          type="button"
          onClick={() => togglePref('soundEnabled')}
          className="min-h-[36px] sm:min-h-[42px] px-2.5 sm:px-3 py-1.5 sm:py-2 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)]/70 flex items-center justify-between gap-2 text-left cursor-pointer"
        >
          <span className="flex items-center gap-2 text-[11px] sm:text-xs font-medium text-[var(--text-main)]">
            <Volume2 className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
            <span>Notification Sound</span>
          </span>
          <span
            className={`w-9 h-5 rounded-full transition-colors relative shrink-0 ${
              prefs.soundEnabled ? 'bg-[var(--accent-primary)]' : 'bg-neutral-400 dark:bg-neutral-700'
            }`}
          >
            <span
              className={`w-3.5 h-3.5 rounded-full bg-white absolute top-[3px] transition-transform ${
                prefs.soundEnabled ? 'right-[3px]' : 'left-[3px]'
              }`}
            />
          </span>
        </button>

        <button
          type="button"
          onClick={() => togglePref('vibrateEnabled')}
          className="min-h-[36px] sm:min-h-[42px] px-2.5 sm:px-3 py-1.5 sm:py-2 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)]/70 flex items-center justify-between gap-2 text-left cursor-pointer"
        >
          <span className="flex items-center gap-2 text-[11px] sm:text-xs font-medium text-[var(--text-main)]">
            <Smartphone className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
            <span>10x Vibration (Mobile/Tablet)</span>
          </span>
          <span
            className={`w-9 h-5 rounded-full transition-colors relative shrink-0 ${
              prefs.vibrateEnabled ? 'bg-[var(--accent-primary)]' : 'bg-neutral-400 dark:bg-neutral-700'
            }`}
          >
            <span
              className={`w-3.5 h-3.5 rounded-full bg-white absolute top-[3px] transition-transform ${
                prefs.vibrateEnabled ? 'right-[3px]' : 'left-[3px]'
              }`}
            />
          </span>
        </button>

        <button
          type="button"
          onClick={() => togglePref('browserAlertsEnabled')}
          className="min-h-[36px] sm:min-h-[42px] px-2.5 sm:px-3 py-1.5 sm:py-2 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)]/70 flex items-center justify-between gap-2 text-left cursor-pointer"
        >
          <span className="flex items-center gap-2 text-[11px] sm:text-xs font-medium text-[var(--text-main)]">
            <Bell className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
            <span>OS / Push Pop-ups</span>
          </span>
          <span
            className={`w-9 h-5 rounded-full transition-colors relative shrink-0 ${
              prefs.browserAlertsEnabled ? 'bg-[var(--accent-primary)]' : 'bg-neutral-400 dark:bg-neutral-700'
            }`}
          >
            <span
              className={`w-3.5 h-3.5 rounded-full bg-white absolute top-[3px] transition-transform ${
                prefs.browserAlertsEnabled ? 'right-[3px]' : 'left-[3px]'
              }`}
            />
          </span>
        </button>

        <button
          type="button"
          onClick={() => togglePref('showMessagePreview')}
          className="min-h-[36px] sm:min-h-[42px] px-2.5 sm:px-3 py-1.5 sm:py-2 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)]/70 flex items-center justify-between gap-2 text-left cursor-pointer"
        >
          <span className="flex items-center gap-2 text-[11px] sm:text-xs font-medium text-[var(--text-main)]">
            <MonitorSmartphone className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
            <span>In-App Toast Preview</span>
          </span>
          <span
            className={`w-9 h-5 rounded-full transition-colors relative shrink-0 ${
              prefs.showMessagePreview ? 'bg-[var(--accent-primary)]' : 'bg-neutral-400 dark:bg-neutral-700'
            }`}
          >
            <span
              className={`w-3.5 h-3.5 rounded-full bg-white absolute top-[3px] transition-transform ${
                prefs.showMessagePreview ? 'right-[3px]' : 'left-[3px]'
              }`}
            />
          </span>
        </button>
      </div>
    </div>
  );
};
