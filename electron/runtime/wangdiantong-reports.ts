import { ConnectorInputError, type ConnectorWorkspaceOutput } from '../domain/connectors'
import { collectWangdiantong, inventory, order, parseWangdiantongTime, purchase, shipping, stockin, type WangdiantongInvoke } from './wangdiantong-query'
import { createXlsxWorkbook } from './xlsx-workbook'

export const reportTypes = ['inventory-alert', 'shipping-daily', 'purchase-progress', 'fulfillment-alert'] as const
type Row = Record<string, unknown>
type Report = { type: typeof reportTypes[number]; filter: Row; receiptWindow?: { start_time: string; end_time: string }; asOf?: string; overdueHours?: number; filename?: string; deliverableId?: string; maxPages: number }
const unshipped = new Set([6, 16, 19, 20, 21, 23, 24, 25, 27, 30, 35, 40, 55])
const number = (value: unknown): number | undefined => {
  const parsed = typeof value === 'number' || (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value)) ? Number(value) : NaN
  return Number.isFinite(parsed) ? parsed : undefined
}
const sum = (rows: Row[], key: string): number | null => {
  const values = rows.map(row => number(row[key]))
  if (values.some(value => value === undefined)) return null
  // ERP report values have four decimal places. Sum in fixed units when representable.
  const units = values.reduce<number>((total, value) => total + Math.round(value! * 10000), 0)
  return Number.isSafeInteger(units) ? units / 10000 : null
}
function select(row: Row, fields: string[]): Row { return Object.fromEntries(fields.map(field => [field, row[field]])) }
function byStatus(rows: Row[], field: string): Row {
  const counts = new Map<string, number>()
  for (const row of rows) {
    const value = row[field]
    const key = typeof value === 'number' || typeof value === 'string' ? String(value) : '未知'
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return Object.fromEntries(counts)
}

export async function buildWangdiantongReport(invoke: WangdiantongInvoke, report: Report, signal: AbortSignal, output?: ConnectorWorkspaceOutput) {
  const { filter, maxPages, type } = report
  const fulfillment = type === 'fulfillment-alert'
  const method = type === 'shipping-daily' ? shipping : type === 'purchase-progress' ? purchase : fulfillment ? order : inventory
  const asOf = report.asOf === undefined ? Date.now() : parseWangdiantongTime(report.asOf)
  if (fulfillment && (!Number.isFinite(asOf) || !Number.isFinite(parseWangdiantongTime(filter.start_time)) || !Number.isFinite(parseWangdiantongTime(filter.end_time)))) {
    throw new ConnectorInputError('履约预警需要有效的北京时间付款起止时间及可选的统计时点。')
  }
  if (type === 'shipping-daily' && (typeof filter.start_time !== 'string' || typeof filter.end_time !== 'string')) {
    throw new ConnectorInputError('发货日报需要指定北京时间的发货起止时间。')
  }
  if (report.filename && report.deliverableId) throw new ConnectorInputError('filename 和 deliverableId 只能填写一项。')
  if (report.filename && !output || report.deliverableId && !output?.publishPlanned) throw new ConnectorInputError('没有匹配的可写成果位置。可省略文件参数获取报表数据。')
  const params = type === 'inventory-alert' ? { ...filter, need_alarm_info: 1 } : type === 'shipping-daily' ? { ...filter, status_type: 0 }
    : fulfillment ? { ...filter, time_type: 2 } : filter
  const result = await collectWangdiantong(invoke, method, params, 100, maxPages)
  let complete = result.complete
  let summary: Row
  let rows: Row[]
  let receipts: Row[] = []
  let coverage: string
  if (type === 'inventory-alert') {
    let unknown = 0
    rows = result.rows.flatMap(row => {
      const available = number(row.available_send_stock), low = number(row.safe_stock), high = number(row.safe_stock_upper)
      const alert = available === undefined ? undefined : low !== undefined && available < low ? '低于下限' : high !== undefined && high > 0 && available > high ? '高于上限' : undefined
      if (available === undefined || (low === undefined && high === undefined)) unknown++
      return alert ? [{ ...select(row, ['warehouse_no', 'spec_no', 'goods_name', 'defect', 'stock_num', 'available_send_stock', 'safe_stock', 'safe_stock_upper', 'purchase_num', 'modified']), alert }] : []
    })
    summary = { scanned: result.rows.length, alerts: rows.length, missingThresholdOrAvailable: unknown, byAlert: byStatus(rows, 'alert') }
    coverage = '仅覆盖本次查询返回的仓库和 SKU；按修改时间筛选时是库存变更范围，不代表全仓。'
  } else if (type === 'shipping-daily') {
    rows = result.rows.map(row => select(row, ['order_no', 'src_order_no', 'shop_no', 'warehouse_no', 'status', 'consign_time', 'logistics_no', 'goods_count', 'goods_total_amount']))
    summary = { shipments: rows.length, goodsCount: sum(rows, 'goods_count'), goodsAmount: sum(rows, 'goods_total_amount'), byStatus: byStatus(rows, 'status') }
    coverage = '按发货时间统计销售出库单（拆单分别计数）；标准接口不返回淘系、拼多多及系统供销平台订单。'
  } else if (fulfillment) {
    const overdueHours = report.overdueHours ?? 48
    const cutoff = asOf - overdueHours * 3600000
    rows = result.rows.flatMap(row => {
      const state = number(row.trade_status), paidAt = parseWangdiantongTime(row.pay_time)
      if (state === undefined || !unshipped.has(state) || !Number.isFinite(paidAt) || paidAt > cutoff || row.consign_time) return []
      return [{ ...select(row, ['trade_no', 'shop_no', 'warehouse_no', 'trade_status', 'pay_time']), waitingHours: Math.floor((asOf - paidAt) / 3600000) }]
    })
    summary = { scanned: result.rows.length, overdue: rows.length, overdueHours, asOf: new Date(asOf).toISOString(), byStatus: byStatus(rows, 'trade_status') }
    coverage = '按指定付款时间窗口和查询返回的当前订单状态统计，仅含标准接口覆盖的订单；不代表全部未发订单，也不用于回推历史状态。'
  } else {
    rows = result.rows.map(row => ({ ...select(row, ['purchase_no', 'provider_no', 'status', 'stockin_status', 'goods_count', 'goods_arrive_count', 'goods_stockin_count', 'expect_arrive_time']),
      outstanding: number(row.goods_count) === undefined || number(row.goods_stockin_count) === undefined ? undefined : Math.max(0, Math.round((number(row.goods_count)! - number(row.goods_stockin_count)!) * 10000) / 10000) }))
    // Receipt and purchase modification times are independent; never imply that the receipt window covers all history.
    if (report.receiptWindow && rows.length) {
      const remaining = maxPages - result.pages
      if (remaining > 0) {
        const receipt = await collectWangdiantong(invoke, stockin, report.receiptWindow, 100, remaining)
        const purchases = new Set(rows.map(row => row.purchase_no).filter(value => typeof value === 'string' && value))
        receipts = receipt.rows.filter(row => typeof row.purchase_no === 'string' && purchases.has(row.purchase_no))
          .map(row => select(row, ['order_no', 'purchase_no', 'warehouse_no', 'status', 'goods_count']))
        complete &&= receipt.complete
      } else complete = false
    }
    summary = { purchases: rows.length, receiptDocuments: report.receiptWindow ? receipts.length : null, ordered: sum(rows, 'goods_count'), arrived: sum(rows, 'goods_arrive_count'), received: sum(rows, 'goods_stockin_count'), byReceiptStatus: byStatus(rows, 'stockin_status') }
    coverage = report.receiptWindow ? '仅关联指定修改时间窗口内的采购入库单；尚未入库量不等于已确认物流在途。' : '未指定入库单修改时间窗口，入库进度来自采购单，不包含入库单明细。'
  }
  const resultInfo = { status: complete ? 'ok' : 'partial', report: type, filter: params, receiptWindow: report.receiptWindow, summary, coverage }
  if ((!report.filename && !report.deliverableId) || !output || !complete) return { ...resultInfo, rows: rows.slice(0, 30), receipts: receipts.slice(0, 30), previewOnly: rows.length > 30 || receipts.length > 30 }
  signal.throwIfAborted()
  const workbook = createXlsxWorkbook()
  const cell = (value: unknown) => typeof value === 'number' || typeof value === 'string' ? value : JSON.stringify(value) ?? ''
  const addSheet = (name: string, entries: Row[]) => {
    const sheet = workbook.addWorksheet(name)
    const columns = [...new Set(entries.flatMap(Object.keys))]
    sheet.addRow(columns)
    for (const entry of entries) sheet.addRow(columns.map(key => cell(entry[key])))
    sheet.views = [{ state: 'frozen', ySplit: 1 }]
  }
  addSheet('摘要', Object.entries(summary).map(([metric, value]) => ({ metric, value })))
  addSheet('业务明细', rows)
  if (type === 'purchase-progress') addSheet('采购入库单', receipts)
  addSheet('覆盖范围', [{ coverage, filter: params, receiptWindow: report.receiptWindow }])
  const bytes = new Uint8Array(await workbook.xlsx.writeBuffer())
  const saved = report.deliverableId && output.publishPlanned
    ? await output.publishPlanned(report.deliverableId, bytes, signal)
    : await output.publish(`${report.filename}.xlsx`, bytes, signal)
  return { ...resultInfo, outputFile: saved.path, registered: saved.registered }
}
