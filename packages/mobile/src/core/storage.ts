import * as SecureStore from 'expo-secure-store'

/**
 * 手机端凭证与偏好持久化（docs/design/47）：
 * - iOS 使用 Keychain，Android 使用 Keystore（via expo-secure-store），不把 Bearer Token 放明文 AsyncStorage；
 */
export interface StoredConnection {
  hubUrl: string
  token: string
  sessionId: string
  userId: string
  userName?: string
  deviceName: string
}

export type ThemePreference = 'system' | 'light' | 'dark'

const CONNECTION_KEY = 'meshonal.mobile.connection.v1'
const THEME_KEY = 'meshonal.mobile.theme.v1'

async function setItem(key: string, value: string): Promise<void> {
  await SecureStore.setItemAsync(key, value, { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY })
}

let connectionWrites = Promise.resolve()
function writeConnection(write: () => Promise<void>): Promise<void> {
  const next = connectionWrites.then(write)
  connectionWrites = next.catch(() => undefined)
  return next
}

export async function loadStoredConnection(): Promise<StoredConnection | null> {
  try {
    const raw = await SecureStore.getItemAsync(CONNECTION_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredConnection>
    if (!parsed.hubUrl || !parsed.token || !parsed.sessionId || !parsed.userId) return null
    return parsed as StoredConnection
  } catch {
    return null
  }
}

export function saveStoredConnection(conn: StoredConnection): Promise<void> {
  return writeConnection(() => setItem(CONNECTION_KEY, JSON.stringify(conn)))
}

export function clearStoredConnection(token: string): Promise<void> {
  return writeConnection(async () => {
    const raw = await SecureStore.getItemAsync(CONNECTION_KEY)
    if (raw && (JSON.parse(raw) as Partial<StoredConnection>).token === token) {
      await SecureStore.deleteItemAsync(CONNECTION_KEY)
    }
  })
}

export async function loadThemePreference(): Promise<ThemePreference> {
  const value = await SecureStore.getItemAsync(THEME_KEY).catch(() => null)
  return value === 'light' || value === 'dark' ? value : 'system'
}

export async function saveThemePreference(pref: ThemePreference): Promise<void> {
  await setItem(THEME_KEY, pref)
}
