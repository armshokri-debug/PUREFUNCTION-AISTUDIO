import {Capacitor} from '@capacitor/core';
import {setKeyboardInset} from './keyboardViewport';

/**
 * Native shell integration for the Capacitor iOS/Android builds.
 *
 * Every entry point is a no-op on the web/PWA: plugins are only loaded when
 * Capacitor reports a native platform, so browser behavior is unchanged.
 * Nothing here talks to the backend — push registration only stores the
 * device token locally (Preferences) for a future, separately approved
 * server-side sender.
 */

export function isNativeApp(): boolean {
  return Capacitor.isNativePlatform();
}

export function nativePlatform(): string {
  return Capacitor.getPlatform();
}

/** Push is disabled for 1.0: no server sender exists yet. Re-enable only with APNs sender + entitlement. */
export const PUSH_ENABLED = false;
const PUSH_TOKEN_KEY = 'pf.pushToken';
const PUSH_PLATFORM_KEY = 'pf.pushPlatform';

let initialized = false;

function setDataset(key: string, value: string): void {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset[key] = value;
  }
}

function dispatch(name: string, detail: Record<string, unknown>): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(name, {detail}));
  }
}

/**
 * One-time native setup: status bar, keyboard, splash, Android back button,
 * app-state and network awareness, and push listeners (no permission prompt
 * on launch — see requestPushNotifications for the explicit flow).
 */
export async function initNativeShell(): Promise<void> {
  if (!isNativeApp() || initialized) return;
  initialized = true;
  setDataset('pfNative', nativePlatform());

  try {
    const [{StatusBar, Style}, {Keyboard, KeyboardResize}, {SplashScreen}, {App}, {Network}] =
      await Promise.all([
        import('@capacitor/status-bar'),
        import('@capacitor/keyboard'),
        import('@capacitor/splash-screen'),
        import('@capacitor/app'),
        import('@capacitor/network'),
      ]);

    await Promise.allSettled([
      StatusBar.setStyle({style: Style.Dark}),
      StatusBar.setBackgroundColor({color: '#FFFFFF'}),
      Keyboard.setResizeMode({mode: KeyboardResize.Native}),
      Keyboard.setAccessoryBarVisible({isVisible: true}),
    ]);

    await Keyboard.addListener('keyboardWillShow', (info) => {
      setKeyboardInset(info.keyboardHeight);
    });
    await Keyboard.addListener('keyboardWillHide', () => setKeyboardInset(0));

    await App.addListener('backButton', ({canGoBack}) => {
      if (canGoBack) {
        window.history.back();
      } else {
        void App.minimizeApp().catch(() => App.exitApp());
      }
    });

    await App.addListener('appStateChange', ({isActive}) => {
      setDataset('pfAppState', isActive ? 'active' : 'background');
      dispatch('pf:app-state', {isActive});
    });

    const applyNetwork = (connected: boolean, connectionType: string) => {
      setDataset('pfNetwork', connected ? 'online' : 'offline');
      dispatch('pf:network', {connected, connectionType});
    };
    const status = await Network.getStatus();
    applyNetwork(status.connected, status.connectionType);
    await Network.addListener('networkStatusChange', (next) => {
      applyNetwork(next.connected, next.connectionType);
    });

    await registerPushListeners();
  } catch {
    // Native shell is best-effort: the app must still run if a plugin fails.
  } finally {
    // Splash must never stick, even if a plugin above failed.
    try {
      const {SplashScreen} = await import('@capacitor/splash-screen');
      requestAnimationFrame(() => {
        void SplashScreen.hide({fadeOutDuration: 200}).catch(() => undefined);
      });
    } catch {
      // Nothing else can dismiss it; launchAutoHide timeout is the backstop.
    }
  }
}

async function registerPushListeners(): Promise<void> {
  if (!PUSH_ENABLED) return;
  const [{PushNotifications}, {Preferences}] = await Promise.all([
    import('@capacitor/push-notifications'),
    import('@capacitor/preferences'),
  ]);

  await PushNotifications.addListener('registration', (token) => {
    void Preferences.set({key: PUSH_TOKEN_KEY, value: token.value}).catch(() => undefined);
    void Preferences.set({key: PUSH_PLATFORM_KEY, value: nativePlatform()}).catch(
      () => undefined,
    );
    dispatch('pf:push-registered', {platform: nativePlatform()});
  });
  await PushNotifications.addListener('registrationError', () => {
    dispatch('pf:push-registration-error', {});
  });
  await PushNotifications.addListener('pushNotificationReceived', (notification) => {
    dispatch('pf:push-received', {id: notification.id ?? null});
  });
  await PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
    dispatch('pf:push-action', {id: action.notification.id ?? null});
  });

  // If the user already granted permission in a previous session, refresh the
  // token silently. Never prompt here — prompting is requestPushNotifications.
  const permission = await PushNotifications.checkPermissions().catch(() => null);
  if (permission?.receive === 'granted') {
    await PushNotifications.register().catch(() => undefined);
  }
}

/**
 * Explicit push-permission flow. Call from a user action (e.g. a settings
 * toggle), never on launch. Returns the resulting permission state, or
 * 'unavailable' on web.
 */
export async function requestPushNotifications(): Promise<string> {
  if (!PUSH_ENABLED || !isNativeApp()) return 'unavailable';
  const {PushNotifications} = await import('@capacitor/push-notifications');
  let permission = await PushNotifications.checkPermissions();
  if (permission.receive === 'prompt' || permission.receive === 'prompt-with-rationale') {
    permission = await PushNotifications.requestPermissions();
  }
  if (permission.receive === 'granted') {
    await registerPushListeners().catch(() => undefined);
    await PushNotifications.register();
  }
  return permission.receive;
}

/** Locally stored push token, if registration has completed. */
export async function storedPushToken(): Promise<string | null> {
  if (!isNativeApp()) return null;
  const {Preferences} = await import('@capacitor/preferences');
  const {value} = await Preferences.get({key: PUSH_TOKEN_KEY});
  return value;
}

/**
 * Native camera / photo-library capture for progress and assessment photos.
 * Returns a data URL the existing upload flow can consume, or null on web /
 * when the user cancels. Permission prompts are handled by the OS using the
 * usage descriptions in Info.plist / AndroidManifest.
 */
export async function capturePhoto(source: 'camera' | 'photos'): Promise<string | null> {
  if (!isNativeApp()) return null;
  const {Camera, CameraResultType, CameraSource} = await import('@capacitor/camera');
  try {
    const photo = await Camera.getPhoto({
      quality: 85,
      allowEditing: false,
      resultType: CameraResultType.DataUrl,
      source: source === 'camera' ? CameraSource.Camera : CameraSource.Photos,
      correctOrientation: true,
      width: 1600,
    });
    return photo.dataUrl ?? null;
  } catch {
    return null;
  }
}

/** Light haptic tap for key confirmations. No-op on web. */
export async function hapticTap(): Promise<void> {
  if (!isNativeApp()) return;
  const {Haptics, ImpactStyle} = await import('@capacitor/haptics');
  await Haptics.impact({style: ImpactStyle.Light}).catch(() => undefined);
}
