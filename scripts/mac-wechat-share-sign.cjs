// Builder skips Contents/PlugIns; osx-sign does not sign .appex bundles itself.
module.exports = async (options, { adhoc = false } = {}) => {
  const { signAsync } = await import('@electron/osx-sign')
  const { verifyMacWechatShareBundle, signMacWechatShareBundle, verifyMacWechatShareSignatures } = await import('./mac-wechat-share.mjs')
  const extension = await verifyMacWechatShareBundle(options.app, { optional: true })
  if (extension) {
    await signMacWechatShareBundle(extension, { identity: options.identity, keychain: options.keychain, adhoc })
  }
  // osx-sign 1.3.1 wraps a single predicate itself, but drops an array of predicates.
  await signAsync({
    ...options,
    ignore: file => (extension && (file === extension || file.startsWith(`${extension}/`))) || options.ignore?.(file) || false,
  })
  if (extension) await verifyMacWechatShareSignatures(extension, options.app, { adhoc })
}
