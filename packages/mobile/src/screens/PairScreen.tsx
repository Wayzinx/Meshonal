import React, { useEffect, useRef, useState } from 'react'
import {
  ActivityIndicator,
  BackHandler,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import * as Clipboard from 'expo-clipboard'
import Constants from 'expo-constants'
import * as Device from 'expo-device'
import { SafeAreaView } from 'react-native-safe-area-context'
import { ArrowLeft, ClipboardPaste, Link2, QrCode, ShieldCheck } from 'lucide-react-native'
import { exchangeMobilePairing, MobileHubClient } from '../core/client'
import { isLoopbackHubUrl, normalizeHubUrl, parsePairInput, type ParsedPairPayload } from '../core/pairing'
import type { StoredConnection } from '../core/storage'
import { BeeMark } from '../components/BeeMark'
import { QrScannerModal } from '../components/QrScannerModal'
import { RADIUS, SPACE } from '../theme/tokens'
import { useTheme } from '../theme/ThemeContext'

interface Props {
  /** 来自 meshonal://pair 外部链接：只预填，用户核对 Hub 地址后手动连接 */
  initialPair?: ParsedPairPayload
  notice?: string
  /** 已连接时打开配对链接：当前 Hub，配对成功后才替换 */
  replacing?: string
  onConnected: (connection: StoredConnection) => Promise<void>
  onCancel?: () => void
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function defaultDeviceName(): string {
  const name = Device.deviceName || Device.modelName
  if (name && name.trim()) return name.trim().slice(0, 60)
  return Platform.OS === 'ios' ? 'iPhone' : 'Android 手机'
}

export function PairScreen({ initialPair, notice, replacing, onConnected, onCancel }: Props) {
  const { palette } = useTheme()
  const [scannerOpen, setScannerOpen] = useState(false)
  const [hubUrl, setHubUrl] = useState(initialPair?.hubUrl ?? '')
  const [code, setCode] = useState(initialPair?.code ?? '')
  const [deviceName, setDeviceName] = useState(defaultDeviceName)
  const [busy, setBusy] = useState(false)
  const pairing = useRef(false)
  const [error, setError] = useState<string>()

  const submit = async (targetHub: string, targetCode: string) => {
    if (pairing.current) return
    setError(undefined)
    let normalizedHub: string
    try {
      normalizedHub = normalizeHubUrl(targetHub)
    } catch (err) {
      setError((err as Error).message)
      return
    }
    const cleanCode = targetCode.trim()
    if (!cleanCode) {
      setError('请输入电脑端生成的一次性配对码')
      return
    }
    pairing.current = true
    setBusy(true)
    try {
      const platform = Platform.OS === 'ios' ? 'ios' : 'android'
      const res = await exchangeMobilePairing({
        hubUrl: normalizedHub,
        code: cleanCode,
        deviceName: deviceName.trim() || defaultDeviceName(),
        platform,
        appVersion: Constants.expoConfig?.version ?? '0.1.0',
      })
      try {
        await onConnected({
          hubUrl: normalizedHub,
          token: res.token,
          sessionId: res.session.id,
          userId: res.user.id,
          userName: res.user.name,
          deviceName: res.session.deviceName,
        })
      } catch {
        void new MobileHubClient({ hubUrl: normalizedHub, token: res.token }).logout().catch(() => undefined)
        throw new Error('无法把连接凭证保存到手机，请重新扫码配对')
      }
    } catch (err) {
      setError((err as Error).message)
    } finally {
      pairing.current = false
      setBusy(false)
    }
  }

  useEffect(() => {
    if (!onCancel) return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!pairing.current) onCancel()
      return true
    })
    return () => subscription.remove()
  }, [onCancel])

  // 任何网页或 App 都能发起 meshonal:// 链接，不能自动连到链接里的 Hub
  useEffect(() => {
    if (!initialPair) return
    setHubUrl(initialPair.hubUrl)
    setCode(initialPair.code)
    setError(undefined)
  }, [initialPair?.hubUrl, initialPair?.code])

  const handleScanned = (payload: ParsedPairPayload) => {
    setScannerOpen(false)
    setHubUrl(payload.hubUrl)
    setCode(payload.code)
    void submit(payload.hubUrl, payload.code)
  }

  const pasteFromClipboard = async () => {
    const raw = await Clipboard.getStringAsync()
    const parsed = parsePairInput(raw)
    if (parsed) {
      setHubUrl(parsed.hubUrl)
      setCode(parsed.code)
      setError(undefined)
      return
    }
    if (raw.trim().startsWith('mp_')) {
      setCode(raw.trim())
      setError(undefined)
      return
    }
    setError('剪贴板里没有识别到 meshonal://pair 链接或 mp_ 配对码')
  }

  const loopbackWarn = hubUrl.trim().length > 0 && isLoopbackHubUrl(hubUrl.includes('://') ? hubUrl : `http://${hubUrl}`)

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: palette.paper }]}>
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          {onCancel && (
            <Pressable onPress={onCancel} disabled={busy} style={styles.cancelBtn} accessibilityLabel="返回，保留当前连接">
              <ArrowLeft size={18} color={palette.ink2} />
              <Text style={{ fontSize: 14, color: palette.ink2 }}>保留当前连接</Text>
            </Pressable>
          )}
          <View style={styles.hero}>
            <View style={[styles.logoTile, { backgroundColor: palette.surface, borderColor: palette.border }]}>
              <BeeMark size={40} />
            </View>
            <Text style={[styles.title, { color: palette.ink }]}>连接 Meshonal Hub</Text>
            <Text style={[styles.subtitle, { color: palette.ink2 }]}>
              扫描电脑控制台「配对手机 App」或终端 `meshonal mobile pair` 的一次性二维码，即可直连你的个人管家与电脑 Agent。
            </Text>
          </View>

          {notice && (
            <View style={[styles.banner, { backgroundColor: palette.waitingSoft, borderColor: palette.border }]}>
              <Text style={{ color: palette.waiting, fontSize: 13 }}>{notice}</Text>
            </View>
          )}

          {initialPair && (
            <View style={[styles.banner, { backgroundColor: palette.waitingSoft, borderColor: palette.border }]}>
              <Text style={{ color: palette.waiting, fontSize: 13, lineHeight: 19 }}>
                收到一个配对链接，指向 {hostOf(initialPair.hubUrl)}。确认这是你自己的 Hub 再点「连接 Hub」。
                {replacing ? `连接成功后会替换当前的 ${hostOf(replacing)}。` : ''}
              </Text>
            </View>
          )}

          {/* 主操作：墨色主按钮（Ink Not Paint） */}
          <Pressable
            disabled={busy}
            onPress={() => setScannerOpen(true)}
            style={[styles.primaryBtn, { backgroundColor: palette.ink, opacity: busy ? 0.6 : 1 }]}
          >
            <QrCode size={18} color={palette.inkInverse} />
            <Text style={[styles.primaryBtnText, { color: palette.inkInverse }]}>扫描配对二维码</Text>
          </Pressable>

          <View style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}>
            <View style={styles.cardHead}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <Link2 size={15} color={palette.ink2} />
                <Text style={[styles.cardTitle, { color: palette.ink }]}>或手动输入 / 粘贴配对链接</Text>
              </View>
              <Pressable onPress={() => void pasteFromClipboard()} style={[styles.pasteBtn, { backgroundColor: palette.paperSunken }]}>
                <ClipboardPaste size={13} color={palette.ink2} />
                <Text style={{ fontSize: 12, color: palette.ink2, fontWeight: '500' }}>粘贴</Text>
              </Pressable>
            </View>

            <View style={styles.field}>
              <Text style={[styles.label, { color: palette.ink2 }]}>Hub 地址（HTTPS / Tailscale / 局域网）</Text>
              <TextInput
                value={hubUrl}
                onChangeText={(text) => {
                  const parsed = parsePairInput(text)
                  if (parsed) {
                    setHubUrl(parsed.hubUrl)
                    setCode(parsed.code)
                    setError(undefined)
                  } else {
                    setHubUrl(text)
                  }
                }}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                placeholder="https://hub.example.com 或 http://192.168.1.10:4870"
                placeholderTextColor={palette.ink3}
                style={[styles.input, { borderColor: palette.borderStrong, color: palette.ink, backgroundColor: palette.paper }]}
              />
              {loopbackWarn && (
                <Text style={[styles.warnText, { color: palette.waiting }]}>
                  127.0.0.1 只指向手机本身。真机连接请填写电脑的局域网 IP、Tailscale 地址或公网 HTTPS 地址。
                </Text>
              )}
            </View>

            <View style={styles.field}>
              <Text style={[styles.label, { color: palette.ink2 }]}>一次性配对码</Text>
              <TextInput
                value={code}
                onChangeText={setCode}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="mp_..."
                placeholderTextColor={palette.ink3}
                style={[styles.input, styles.mono, { borderColor: palette.borderStrong, color: palette.ink, backgroundColor: palette.paper }]}
              />
            </View>

            <View style={styles.field}>
              <Text style={[styles.label, { color: palette.ink2 }]}>这台手机的名称</Text>
              <TextInput
                value={deviceName}
                onChangeText={setDeviceName}
                placeholder="例如：我的 iPhone"
                placeholderTextColor={palette.ink3}
                style={[styles.input, { borderColor: palette.borderStrong, color: palette.ink, backgroundColor: palette.paper }]}
              />
            </View>

            {error && (
              <View style={[styles.errorBox, { backgroundColor: palette.failedSoft }]}>
                <Text style={{ color: palette.failed, fontSize: 13 }}>{error}</Text>
              </View>
            )}

            <Pressable
              disabled={busy}
              onPress={() => void submit(hubUrl, code)}
              style={[styles.secondaryBtn, { borderColor: palette.ink, opacity: busy ? 0.6 : 1 }]}
            >
              {busy ? (
                <ActivityIndicator size="small" color={palette.ink} />
              ) : (
                <Text style={{ color: palette.ink, fontSize: 15, fontWeight: '600' }}>连接 Hub</Text>
              )}
            </Pressable>
          </View>

          <View style={styles.trustNote}>
            <ShieldCheck size={14} color={palette.ink3} />
            <Text style={[styles.trustText, { color: palette.ink3 }]}>
              手机直连你的自托管 Hub，不经第三方中转。凭证仅存于系统钥匙串（Keychain / Keystore），随时可在电脑端吊销。
            </Text>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>

      <QrScannerModal visible={scannerOpen} onClose={() => setScannerOpen(false)} onScanned={handleScanned} />
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  cancelBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', paddingVertical: 4 },
  flex: { flex: 1 },
  scroll: { padding: SPACE[5], gap: SPACE[4], paddingBottom: SPACE[6] },
  hero: { alignItems: 'center', gap: SPACE[2], marginTop: SPACE[3], marginBottom: SPACE[1] },
  logoTile: {
    width: 64,
    height: 64,
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: SPACE[1],
  },
  title: { fontSize: 22, fontWeight: '700', letterSpacing: -0.3 },
  subtitle: { fontSize: 13, lineHeight: 20, textAlign: 'center', maxWidth: 320 },
  banner: { padding: SPACE[3], borderRadius: RADIUS.sm, borderWidth: 1 },
  primaryBtn: {
    height: 48,
    borderRadius: RADIUS.md,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  primaryBtnText: { fontSize: 15, fontWeight: '600' },
  card: { borderRadius: RADIUS.md, borderWidth: 1, padding: SPACE[4], gap: SPACE[3] },
  cardHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  cardTitle: { fontSize: 14, fontWeight: '600' },
  pasteBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 10, paddingVertical: 5, borderRadius: RADIUS.pill },
  field: { gap: 6 },
  label: { fontSize: 12, fontWeight: '500' },
  input: { height: 42, borderRadius: RADIUS.sm, borderWidth: 1, paddingHorizontal: 12, fontSize: 14 },
  mono: { fontFamily: 'Courier', fontSize: 13 },
  warnText: { fontSize: 12, lineHeight: 17 },
  errorBox: { padding: 10, borderRadius: RADIUS.sm },
  secondaryBtn: {
    height: 44,
    borderRadius: RADIUS.sm,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 2,
  },
  trustNote: { flexDirection: 'row', alignItems: 'flex-start', gap: 6, paddingHorizontal: SPACE[2] },
  trustText: { flex: 1, fontSize: 12, lineHeight: 17 },
})
