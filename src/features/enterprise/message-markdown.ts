import type { Nodes, Root } from 'mdast'
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { isStepFile } from '../../shared/result-files'

export const messageRemarkPlugins = [remarkGfm, remarkCjkFriendly]

function isCadViewerLink(url: string): boolean {
  if (!url.startsWith('http://127.0.0.1:3245/?file=')) return false
  const file = new URL(url).searchParams.get('file')
  return file !== null && isStepFile(file)
}

export function hideCadViewerLinks() {
  return (tree: Root) => {
    const references = new Set(tree.children.flatMap(node => node.type === 'definition' && isCadViewerLink(node.url) ? [node.identifier] : []))
    const prune = (node: Nodes): boolean => {
      if (node.type === 'link' && isCadViewerLink(node.url) || node.type === 'linkReference' && references.has(node.identifier)) return false
      if (!('children' in node)) return true
      const before = node.children.length
      for (let i = before - 1; i >= 0; i--) {
        if (!prune(node.children[i]!)) node.children.splice(i, 1)
      }
      return node.children.length === before || node.type === 'tableCell' || node.children.some(child => child.type !== 'text' || child.value.trim())
    }
    prune(tree)
  }
}

function localResultPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '')
}

export function hideLocalResultLinks(paths: readonly string[]) {
  const resultPaths = new Set(paths.filter(Boolean).map(localResultPath))
  const matches = (url: string): boolean => {
    let path: string
    try { path = localResultPath(decodeURIComponent(url)) } catch { return false }
    if (path.startsWith('//') || /^(?![a-z]:\/)[a-z][a-z0-9+.-]*:/i.test(path)) return false
    return resultPaths.has(path)
  }
  return (tree: Root) => {
    const references = new Map<string, string>()
    const collectDefinitions = (node: Nodes) => {
      if (node.type === 'definition' && !references.has(node.identifier)) references.set(node.identifier, node.url)
      if ('children' in node) node.children.forEach(collectDefinitions)
    }
    collectDefinitions(tree)

    const keep = (node: Nodes): boolean => {
      if (node.type === 'paragraph') {
        const children = node.children.filter(child => child.type !== 'text' || child.value.trim())
        const link = children.length === 1 ? children[0] : undefined
        if (link?.type === 'link') return !matches(link.url)
        if (link?.type === 'linkReference') return !matches(references.get(link.identifier) ?? '')
      }
      if (node.type === 'list' || node.type === 'listItem' && node.checked == null) {
        const before = node.children.length
        for (let i = before - 1; i >= 0; i--) {
          if (!keep(node.children[i]!)) node.children.splice(i, 1)
        }
        return before === 0 || node.children.length > 0
      }
      return true
    }
    tree.children = tree.children.filter(keep)
  }
}

const summaryParser = unified().use(remarkParse).use(messageRemarkPlugins)

function plainText(node: Nodes): string {
  if (node.type === 'html' || node.type === 'definition') return ''
  if (node.type === 'break') return ' '
  if ('value' in node) return node.value
  if ('alt' in node) return node.alt ?? ''
  if ('children' in node) {
    const separator = ['root', 'blockquote', 'list', 'listItem', 'table', 'tableRow', 'footnoteDefinition'].includes(node.type) ? ' ' : ''
    return node.children.map(plainText).join(separator)
  }
  return ''
}

export function messageSummary(content: string): string {
  return plainText(summaryParser.parse(content)).replace(/\s+/g, ' ').trim()
}
