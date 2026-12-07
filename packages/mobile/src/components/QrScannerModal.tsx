import React, { useEffect, useRef, useState } from 'react'
import { Linking, Modal, Platform, Pressable, StyleSheet, Text, View } from 'react-native'
import { CameraView, useCameraPermissions } from 'expo-camera'
import * as Haptics from 'expo-haptics'
import { SafeAreaView } from 'react-native-safe-area-context'
import { X } from 'lucide-react-native'
import { parsePairInput, type ParsedPairPayload } from '../core/pairing'
import { RADIUS, SPACE } from '../theme/tokens'
import { useTheme } from '../theme/ThemeContext'

interface Props {
  visible: boolean
  onClose: () => void
  onScanned: (payload: ParsedPairPayload) => void
}

/** 全屏配对扫码器：识别桌面控制台或 CLI 生成的 meshonal://pair?... 二维码。 */
export function QrScannerModal({ visible, onClose, onScanned }: Props) {
  const { palette } = useTheme()
  const [permission, requestPermission] = useCameraPermissions()
  const [hint, setHint] = useState('将取景框对准电脑端 Meshonal 配对二维码')
  const locked = useRef(false)

  useEffect(() => {
    if (visible) {
      locked.current = false
      setHint('将取景框对准电脑端 Meshonal 配对二维码')
    }
  }, [visible])

  const handleBarcode = ({ data }: { data: string }) => {
    if (locked.current) return
    const parsed = parsePairInput(data)
    if (!parsed) {
      setHint('这不是 Meshonal 手机配对二维码，请扫描「配对手机 App」弹窗中的二维码')
      return
    }
    locked.current = true
    if (Platform.OS !== 'web') void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    onScanned(parsed)
  }

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="fullScreen" onRequestClose={onClose}>
      <View style={styles.root}>
        {permission?.granted ? (
          <CameraView
            style={StyleSheet.absoluteFill}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={handleBarcode}
          />
        ) : (
          <View style={[styles.permissionBox, { backgroundColor: palette.paper }]}>
            <Text style={[styles.permTitle, { color: palette.ink }]}>需要相机权限来扫码配对</Text>
            <Text style={[styles.permBody, { color: palette.ink2 }]}>
              相机仅用于扫描桌面端 Meshonal 一次性配对二维码，不会拍照或上传图像。
            </Text>
            {/* 永久拒绝后系统不会再弹窗，只能去设置里打开 */}
            <Pressable
              style={[styles.permBtn, { backgroundColor: palette.ink }]}
              onPress={() => void (permission && !permission.canAskAgain ? Linking.openSettings() : requestPermission())}
            >
              <Text style={[styles.permBtnText, { color: palette.inkInverse }]}>
                {permission && !permission.canAskAgain ? '去系统设置开启相机' : '授予相机权限'}
              </Text>
            </Pressable>
            <Pressable style={styles.cancelLink} onPress={onClose}>
              <Text style={{ color: palette.ink2, fontSize: 14 }}>改用手动输入</Text>
            </Pressable>
          </View>
        )}

        <SafeAreaView style={styles.overlay} pointerEvents="box-none">
          <View style={styles.topBar}>
            <Pressable style={styles.closeBtn} onPress={onClose} accessibilityLabel="关闭扫码">
              <X size={20} color="#FFFFFF" />
            </Pressable>
            <Text style={styles.topTitle}>扫码连接 Hub</Text>
            <View style={{ width: 38 }} />
          </View>

          {permission?.granted && (
            <View style={styles.center}>
              <View style={styles.frame}>
                <View style={[styles.corner, styles.tl, { borderColor: palette.accent }]} />
                <View style={[styles.corner, styles.tr, { borderColor: palette.accent }]} />
                <View style={[styles.corner, styles.bl, { borderColor: palette.accent }]} />
                <View style={[styles.corner, styles.br, { borderColor: palette.accent }]} />
              </View>
              <Text style={styles.hint}>{hint}</Text>
            </View>
          )}
        </SafeAreaView>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#0E0D0B' },
  overlay: { flex: 1, justifyContent: 'space-between', paddingHorizontal: SPACE[4], paddingBottom: SPACE[6] },
  topBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: SPACE[2] },
  closeBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: 'rgba(0,0,0,0.52)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  topTitle: { color: '#FFFFFF', fontSize: 16, fontWeight: '600' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: SPACE[5] },
  frame: {
    width: 248,
    height: 248,
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.22)',
    backgroundColor: 'rgba(0,0,0,0.08)',
  },
  corner: { position: 'absolute', width: 28, height: 28, borderWidth: 3 },
  tl: { top: -1, left: -1, borderRightWidth: 0, borderBottomWidth: 0, borderTopLeftRadius: RADIUS.lg },
  tr: { top: -1, right: -1, borderLeftWidth: 0, borderBottomWidth: 0, borderTopRightRadius: RADIUS.lg },
  bl: { bottom: -1, left: -1, borderRightWidth: 0, borderTopWidth: 0, borderBottomLeftRadius: RADIUS.lg },
  br: { bottom: -1, right: -1, borderLeftWidth: 0, borderTopWidth: 0, borderBottomRightRadius: RADIUS.lg },
  hint: {
    color: '#F6F4F0',
    fontSize: 13,
    textAlign: 'center',
    backgroundColor: 'rgba(0,0,0,0.58)',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: RADIUS.pill,
    overflow: 'hidden',
    maxWidth: 300,
  },
  permissionBox: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center', padding: SPACE[6], gap: SPACE[3] },
  permTitle: { fontSize: 18, fontWeight: '600', textAlign: 'center' },
  permBody: { fontSize: 14, textAlign: 'center', lineHeight: 21, maxWidth: 300 },
  permBtn: { marginTop: SPACE[2], paddingHorizontal: 20, height: 44, borderRadius: RADIUS.sm, alignItems: 'center', justifyContent: 'center' },
  permBtnText: { fontSize: 15, fontWeight: '600' },
  cancelLink: { paddingVertical: 10, paddingHorizontal: 16 },
})
