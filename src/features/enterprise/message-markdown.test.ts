import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MessageContent } from '../../components/enterprise/MessageContent'
import { FeedbackProvider } from '../../components/feedback/FeedbackProvider'
import { messageSummary } from './message-markdown'

let previousReact: unknown
beforeEach(() => { previousReact = Reflect.get(globalThis, 'React'); Reflect.set(globalThis, 'React', React) })
afterEach(() => { if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React'); else Reflect.set(globalThis, 'React', previousReact) })

function render(content: string): string {
  return renderToStaticMarkup(React.createElement(MessageContent, { content }))
}

test('chat links preview registered workspace documents without exposing filesystem URLs', () => {
  const file = { id: 'chat-file-0', name: '淘宝 书包.md', path: 'C:\\Work\\成果\\淘宝 书包.md', note: '' }
  const documents = { taskId: 'chat', root: 'C:\\Work', files: [file,
    { ...file, id: 'chat-file-1', path: 'C:\\WorkExtra\\outside.md' }] }
  const content = [
    '[打开淘宝书包](C:/Work/成果/淘宝%20书包.md)', '[相对路径](./成果/淘宝%20书包.md)',
    '[编码路径](file:///C:/Work/%E6%88%90%E6%9E%9C/淘宝%20书包.md)',
    '[越界](C:/WorkExtra/outside.md)', '[跳转](../成果/淘宝%20书包.md)',
    '[未登记](成果/未登记.md)', '[远程](file://server/share/file.md)', '[网页](https://example.com)',
  ].join(' ')
  const html = renderToStaticMarkup(React.createElement(FeedbackProvider, { children:
    React.createElement(MessageContent, { content, documents }) }))
  assert.equal(html.match(/class="ent-document-link"/g)?.length, 3, html)
  assert.match(html, /打开淘宝书包/)
  assert.match(html, /<span>越界<\/span>.*<span>跳转<\/span>.*<span>未登记<\/span>.*<span>远程<\/span>/)
  assert.match(html, /href="https:\/\/example.com"/)
  assert.doesNotMatch(html, /C:|file:|chat-file-0/)
  assert.doesNotMatch(render(content), /ent-document-link/)
})

test('Chinese punctuation beside strong markers renders in the reported reply', () => {
  const content = [
    '已使用视频模型直接生成，工具返回**生成成功、已保存**。',
    '',
    '- **实际规格：**1080×1920竖屏、24帧、带音频、MP4',
    '- **实际时长：**4.064秒',
    '- **实际费用**：￥28.80，已结算',
    '',
    '**交付仍有一项限制：**工具未返回视频路径或下载链接。',
  ].join('\n')
  const html = render(content)
  for (const label of ['生成成功、已保存', '实际规格：', '实际时长：', '实际费用', '交付仍有一项限制：']) {
    assert.ok(html.includes(`<strong>${label}</strong>`), label)
  }
  assert.doesNotMatch(html, /\*\*/)
  assert.match(html, /<ul>/)
})

test('Chinese quotes and nested formatting coexist with GFM tables and strikethrough', () => {
  const html = render('新版采用**“出发，就现在”**的场景创意，**重点含*强调*：**正文\n\n| 项目 | 结果 |\n| --- | --- |\n| 时长 | ~~旧值~~ |')
  assert.match(html, /<strong>“出发，就现在”<\/strong>/)
  assert.match(html, /<strong>重点含<em>强调<\/em>：<\/strong>/)
  assert.match(html, /<table>/)
  assert.match(html, /<del>旧值<\/del>/)
})

test('literal stars in inline code, fenced code and escaped text stay literal', () => {
  const html = render('`**实际规格：**1080`\n\n```text\n**交付限制：**工具\n```\n\n\\*\\*保留星号\\*\\*')
  assert.match(html, /<code>\*\*实际规格：\*\*1080<\/code>/)
  assert.match(html, /<code class="language-text">\*\*交付限制：\*\*工具\n<\/code>/)
  assert.match(html, /<p>\*\*保留星号\*\*<\/p>/)
  assert.doesNotMatch(html, /<strong>/)
})

test('unfinished streamed markers stay readable and render when the closing marker arrives', () => {
  assert.match(render('**实际规格：'), /<p>\*\*实际规格：<\/p>/)
  assert.match(render('**实际规格：*'), /<p>\*<em>实际规格：<\/em><\/p>/)
  assert.match(render('**实际规格：**1080'), /<strong>实际规格：<\/strong>1080/)
  assert.match(render('**实际规格： **1080'), /\*\*实际规格： \*\*1080/)
})

test('HTML, remote images and unsafe links retain the existing display restrictions', () => {
  const html = render('<script>alert(1)</script>\n\n[危险](javascript:alert(1)) [查看记录](https://example.com/video) ![视频封面](https://example.com/cover.png)')
  assert.doesNotMatch(html, /<script|<img|javascript:/)
  assert.match(html, /<span>危险<\/span>/)
  assert.match(html, /href="https:\/\/example.com\/video" target="_blank" rel="noopener noreferrer"/)
  assert.match(html, /\[图片：视频封面\]/)
})

test('CAD Viewer links and their empty list entries disappear from conversation replies', () => {
  const url = 'http://127.0.0.1:3245/?file=c:/Work/%E9%BD%BF%E8%BD%AE.step'
  const content = `模型已生成。\n\n- [在 CAD Viewer 中预览 STEP](${url})\n- [查看网页](https://example.com/)\n\n[打开模型][cad]\n\n[cad]: ${url}`
  const html = renderToStaticMarkup(React.createElement(MessageContent, { content, hideCadViewerLinks: true }))
  assert.match(html, /<p>模型已生成。<\/p>/)
  assert.match(html, /<li><a href="https:\/\/example.com\/"/)
  assert.equal(html.match(/<li>/g)?.length, 1)
  assert.doesNotMatch(html, /CAD Viewer|打开模型|127\.0\.0\.1|<p><\/p>/)
  assert.match(render(content), /href="http:\/\/127\.0\.0\.1/)
})

test('hides only local result links already represented by a result card', () => {
  const path = '成果/task/compose-123.mp4'
  const content = `成片已保存。\n\n- [查看并下载成片](${path})\n- [打开网页](https://example.com/video)\n\n[查看同一成片][result]\n\n[result]: ${path}`
  const html = renderToStaticMarkup(React.createElement(MessageContent, { content, localResultPaths: [path] }))
  assert.match(html, /<p>成片已保存。<\/p>/)
  assert.match(html, /<li><a href="https:\/\/example\.com\/video"/)
  assert.equal(html.match(/<li>/g)?.length, 1)
  assert.doesNotMatch(html, /查看并下载成片|查看同一成片|compose-123\.mp4|<p><\/p>/)
})

test('keeps links without a matching card, including identical basenames from other directories', () => {
  const content = '[同名其他文件](成果/other/final.mp4)\n\n[裸文件名](final.mp4)\n\n[当前成片](成果/task/final.mp4)'
  const html = renderToStaticMarkup(React.createElement(MessageContent, { content, localResultPaths: ['成果/task/final.mp4'] }))
  assert.match(html, /同名其他文件/)
  assert.match(html, /裸文件名/)
  assert.doesNotMatch(html, /当前成片/)
  assert.match(render(content), /当前成片/)
  assert.match(renderToStaticMarkup(React.createElement(MessageContent, { content, localResultPaths: [] })), /当前成片/)
})

test('matches encoded Chinese filenames and Windows path separators', () => {
  const path = '成果/task/我的 成片.mp4'
  const content = `[编码路径](${encodeURI(path)})\n\n[相对路径](<./${path}>)\n\n[Windows 路径](C:/Output/final.mp4)`
  const html = renderToStaticMarkup(React.createElement(MessageContent, { content,
    localResultPaths: [path.replaceAll('/', '\\'), 'C:\\Output\\final.mp4'] }))
  assert.doesNotMatch(html, /编码路径|相对路径|Windows 路径/)
})

test('preserves inline explanations, code, quoted links, tables and checklist state', () => {
  const path = '成果/task/final.mp4'
  const content = `说明与[行内链接](${path})一同保留。\n\n\`[代码](${path})\`\n\n> [引用](${path})\n\n| 文件 |\n| --- |\n| [表格](${path}) |\n\n- [x] [已选项](${path})\n- 其他内容\n\n[单独链接](${path})`
  const html = renderToStaticMarkup(React.createElement(MessageContent, { content, localResultPaths: [path] }))
  for (const text of ['说明与', '行内链接', '一同保留', '代码', '引用', '表格', '已选项', '其他内容']) assert.ok(html.includes(text), text)
  assert.match(html, /type="checkbox"/)
  assert.doesNotMatch(html, /单独链接/)
})

test('keeps web links and unsafe protocol handling even with matching card paths', () => {
  const content = '[网页](https://example.com/final.mp4)\n\n[其他协议](file:///C:/final.mp4)\n\n[危险](javascript:alert(1))'
  const html = renderToStaticMarkup(React.createElement(MessageContent, { content,
    localResultPaths: ['https://example.com/final.mp4', 'file:///C:/final.mp4', 'javascript:alert(1)'] }))
  assert.match(html, /href="https:\/\/example\.com\/final\.mp4"/)
  assert.match(html, /<span>其他协议<\/span>/)
  assert.match(html, /<span>危险<\/span>/)
  assert.doesNotMatch(html, /href="(?:file:|javascript:)/)
})

test('summaries extract readable text with Chinese emphasis, links, code and block boundaries', () => {
  assert.equal(messageSummary('工具返回**生成成功、已保存**。\n\n- **实际规格：**1080×1920\n- [查看记录](https://example.com)\n\n`**原样代码**`'),
    '工具返回生成成功、已保存。 实际规格：1080×1920 查看记录 **原样代码**')
  assert.equal(messageSummary('| 项目 | 结果 |\n| --- | --- |\n| 时长 | 4秒 |'), '项目 结果 时长 4秒')
  assert.equal(messageSummary('第一行  \n第二行\n\n> 第三行'), '第一行 第二行 第三行')
  assert.equal(messageSummary('![封面](https://example.com/image.png)\n\n```text\n**代码**\n```'), '封面 **代码**')
})

test('summaries preserve escaped stars and hide raw HTML and link definitions', () => {
  assert.equal(messageSummary('\\*\\*文字\\*\\*'), '**文字**')
  assert.equal(messageSummary('正文 <b>强调</b>\n\n<script>alert(1)</script>\n\n[ref]: https://example.com'), '正文 强调')
  assert.equal(messageSummary(''), '')
})
