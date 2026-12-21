import * as assert from 'node:assert/strict'
import { createXlsxWorkbook, loadXlsxWorkbook } from './xlsx-workbook'

// The Windows broker ships embedded Python without third-party workbook libraries.
export const pythonXlsxScript = `from zipfile import ZipFile
sheet = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
rels = "http://schemas.openxmlformats.org/package/2006/relationships"
doc = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
def relationship(kind, target):
    return f'<Relationships xmlns="{rels}"><Relationship Id="rId1" Type="{doc}/{kind}" Target="{target}"/></Relationships>'
with ZipFile("outputs/report.xlsx", "w") as report:
    report.writestr("[Content_Types].xml", """<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
      <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
    </Types>""")
    report.writestr("_rels/.rels", relationship("officeDocument", "xl/workbook.xml"))
    report.writestr("xl/_rels/workbook.xml.rels", relationship("worksheet", "worksheets/sheet1.xml"))
    report.writestr("xl/workbook.xml", f"""<workbook xmlns="{sheet}" xmlns:r="{doc}">
      <sheets><sheet name="Report" sheetId="1" r:id="rId1"/></sheets>
    </workbook>""")
    report.writestr("xl/worksheets/sheet1.xml", f"""<worksheet xmlns="{sheet}">
      <sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>python</t></is></c><c r="B1"><v>{sum(range(7))}</v></c></row></sheetData>
    </worksheet>""")`

export async function mockPythonXlsx(): Promise<Buffer> {
  const workbook = createXlsxWorkbook()
  workbook.addWorksheet('Report').addRow(['python', 21])
  return Buffer.from(await workbook.xlsx.writeBuffer())
}

export async function assertPythonXlsx(bytes: Buffer): Promise<void> {
  const { workbook } = await loadXlsxWorkbook(bytes)
  const sheet = workbook.getWorksheet('Report')
  assert.equal(sheet?.getCell('A1').value, 'python')
  assert.equal(sheet?.getCell('B1').value, 21)
}
