const safeName = /^(?!(?:con|aux|prn|nul|com[1-9¹²³]|lpt[1-9¹²³]) *\.)[\p{L}\p{N}][\p{L}\p{N}_ .()-]{0,119}\.([a-z0-9]+)$/iu
const documents = new Set(['pdf', 'xlsx', 'csv', 'tsv', 'json', 'jsonl', 'txt', 'md', 'docx', 'pptx', 'png', 'jpg', 'jpeg', 'webp', 'zip'])

export function validOutputName(name: string, source: 'browser' | 'connector'): boolean {
  const extension = safeName.exec(name)?.[1].toLowerCase()
  return !!extension && !name.includes('..') && (documents.has(extension) ||
    (source === 'connector' && (extension === 'py' || extension === 'step')))
}
