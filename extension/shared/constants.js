export const NATIVE_HOST_NAME = 'com.brisktab.bridge';
export const DEFAULT_WS_PORT = 19229;
export const SETTINGS_VERSION = 2;

export const PERMISSION_MODES = {
  AUTOPILOT: 'autopilot',
  BALANCED: 'balanced',
  STRICT: 'strict',
};

export const DEFAULT_SETTINGS = {
  settingsVersion: SETTINGS_VERSION,
  wsPort: DEFAULT_WS_PORT,
  token: '',
  preferNative: true,
  permissionMode: PERMISSION_MODES.AUTOPILOT,
  paused: false,
  showActionHighlights: true,
  showActiveBanner: true,
  autoGroupTabs: true,
  trustedDomains: ['localhost', '127.0.0.1', '*.localhost'],
  blockedDomains: ['chrome://*', 'chrome-extension://*', 'about:config'],
  // AI apps (by the name each reports) that have connected, and the ones the user turned off.
  knownApps: [],
  blockedApps: [],
};

export const VIEWPORT_PRESETS = {
  mobile: { width: 390, height: 844 },
  tablet: { width: 768, height: 1024 },
  desktop: { width: 1280, height: 800 },
  wide: { width: 1600, height: 960 },
};

export const TAB_GROUP_COLORS = ['blue', 'purple', 'cyan', 'pink', 'green', 'orange'];
