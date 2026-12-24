export function MacWechatShareSettings() {
  return <div className="ent-mac-wechat-share-guide">
    <div>
      <h4>首次启用</h4>
      <p>Mac 版使用随应用提供的 macOS 共享扩展，无需另行下载。</p>
      <p>打开<strong>「系统设置 → 通用 → 登录项与扩展」</strong>。在「扩展」中找到「共享」（如有「按类别」，先点它），再点「共享」旁的信息按钮，开启「元机AI」并点「完成」。</p>
      <p>也可以在访达（Finder）中右键点按一个文件，选择「共享 → 编辑扩展」（较旧系统可能显示为「更多」）。</p>
    </div>
    <div>
      <h4>转发微信聊天记录</h4>
      <ol>
        <li>在电脑版微信中，多选要转发的消息，选择<strong>「合并转发」</strong>。</li>
        <li>如果转发窗口有「其他应用」或「转发到其他应用」选项，点它打开 macOS 共享菜单，再选择<strong>「元机AI」</strong>。</li>
        <li>回到元机AI查看聊天记录预览。如果首页显示「收到微信聊天记录」，点「查看并加入草稿」打开预览。确认后点<strong>「加入草稿」</strong>，不会自动发送。</li>
      </ol>
    </div>
    <div>
      <h4>共享菜单里找不到「元机AI」？</h4>
      <p>先从「应用程序」打开已安装的元机AI，再检查共享扩展是否已开启。如果微信未打开 macOS 共享菜单，请确认使用的是「合并转发」，而不是逐条转发。</p>
    </div>
  </div>
}
