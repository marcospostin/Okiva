/**
 * Leitura de extrato e fatura (OFX e CSV) no próprio aparelho, sem IA e sem enviar o arquivo.
 * Só lê e organiza; categoria e repetidos ficam em importMatch.ts.
 */
import { isValidDate, toISO } from './format'
import { addMonths } from './ledger'
import { normalizeLabel } from '../data/categories'
import { detectInstallment, type ImportTarget, type InvoiceItem } from '../services/ai'

/** Linha crua do arquivo: valor com sinal, como o banco escreveu. */
export interface RawLine {
  date: string
  name: string
  amount: number
  /** Código do lançamento no banco (FITID do OFX, "Identificador" do CSV) */
  bankId?: string
  /** Texto extra que ajuda a reconhecer o tipo (histórico, tipo do OFX) */
  hint?: string
  installment?: { number: number; total: number }
}

export interface ParsedFile {
  source: 'card' | 'account' | null
  lines: RawLine[]
  /** Linhas com data ou valor que não deu para entender */
  unread: number
  /** Saldo que o banco informa no arquivo (OFX: LEDGERBAL). Na fatura, é o total dela (com sinal do banco). */
  bankBalance?: BankBalance
}

export interface BankBalance {
  amount: number
  /** Dia do saldo (yyyy-mm-dd) */
  date: string
}

/** Erro com mensagem pronta para a pessoa. */
export class ImportFileError extends Error {}

export const MAX_LINES = 2000

/**
 * Linha de resumo do banco ("Saldo anterior", "Total da fatura", "Limite disponível"), não lançamento.
 * Palavra inteira e frases conhecidas: "TotalPass", "Total Express" e "Limite Fitness" são lojas.
 */
export const SUMMARY_LINE = /^(?:saldos?\b|subtotal\b|total(?=\s*$|\s*[:-]|\s+(?:d[aeo]s?|a pagar|geral|desta|deste|no|na|em|parcial|r\$)(?![\p{L}])|\s*r\$|\s*[-−+]?\s*\d)|valor total|valor da fatura|pagamento m[ií]nimo|limite (?:de cr[eé]dito|dispon|total|utiliz)|parcelamento da fatura)/iu
const MAX_NAME = 120
const round2 = (n: number) => Math.round(n * 100) / 100
const clean = (s: string) => s.replace(/\s+/g, ' ').trim()

/* ------------------------------------------------------------ texto e números */

/** Bancos brasileiros exportam em UTF-8 ou Windows-1252 (e nem sempre avisam certo). */
export function decodeText(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^﻿/, '')
  } catch {
    return new TextDecoder('windows-1252').decode(bytes)
  }
}

/** "R$ 1.234,56", "-1234.56", "1,234.56", "(50,00)", "50,00-", "50,00 D" → número com sinal. */
export function parseAmount(raw: string): number | null {
  let s = raw.replace(/R\$|\s| /gi, '').replace(/[−–]/g, '-')
  let sign = 1
  if (/^\(.*\)$/.test(s)) {
    sign = -1
    s = s.slice(1, -1)
  }
  const dc = s.match(/([DC])$/i)
  if (dc) {
    if (dc[1].toUpperCase() === 'D') sign = -1
    s = s.slice(0, -1)
  }
  if (s.endsWith('-')) {
    sign = -1
    s = s.slice(0, -1)
  }
  if (s.startsWith('-')) sign = -1
  if (/^[+-]/.test(s)) s = s.slice(1)
  if (!/^[\d.,]+$/.test(s) || !/\d/.test(s)) return null
  const comma = s.lastIndexOf(',')
  const dot = s.lastIndexOf('.')
  let dec = ''
  if (comma >= 0 && dot >= 0) dec = comma > dot ? ',' : '.'
  else {
    const sep = comma >= 0 ? ',' : dot >= 0 ? '.' : ''
    // Um separador só: é decimal, menos em "1.234" (três casas depois do ponto) e "1.234.567"
    if (sep && s.split(sep).length === 2 && !(sep === '.' && /^[1-9]\d{0,2}\.\d{3}$/.test(s))) dec = sep
  }
  const at = dec ? s.lastIndexOf(dec) : s.length
  const n = Number(`${s.slice(0, at).replace(/[.,]/g, '') || '0'}.${s.slice(at + 1).replace(/[.,]/g, '') || '0'}`)
  return Number.isFinite(n) ? round2(n) * sign : null
}

type DateOrder = 'dmy' | 'mdy'

export function dateOrder(values: string[]): DateOrder {
  for (const v of values) {
    const m = v.trim().match(/^(\d{1,2})[/.-](\d{1,2})[/.-]\d{2,4}/)
    if (m && Number(m[1]) > 12) return 'dmy'
    if (m && Number(m[2]) > 12) return 'mdy'
  }
  return 'dmy'
}

const pad = (n: number | string) => String(n).padStart(2, '0')

export function parseDate(raw: string, order: DateOrder, today: string): string | null {
  const s = raw.trim()
  let iso: string | null = null
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/)
  if (m) iso = `${m[1]}-${pad(m[2])}-${pad(m[3])}`
  else if ((m = s.match(/^(\d{4})(\d{2})(\d{2})/))) iso = `${m[1]}-${m[2]}-${m[3]}`
  else if ((m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})\b/))) {
    const [d, mo] = order === 'dmy' ? [m[1], m[2]] : [m[2], m[1]]
    iso = `${m[3].length === 2 ? `20${m[3]}` : m[3]}-${pad(mo)}-${pad(d)}`
  } else if ((m = s.match(/^(\d{1,2})\/(\d{1,2})$/))) {
    // Sem ano: o mais recente que não fica muito no futuro
    const y = Number(today.slice(0, 4))
    iso = `${y}-${pad(m[2])}-${pad(m[1])}`
    if (iso > addMonths(today, 1)) iso = `${y - 1}-${pad(m[2])}-${pad(m[1])}`
  }
  return iso && isValidDate(iso) ? iso : null
}

/* ------------------------------------------------------------------- OFX */

const entities = (s: string) =>
  s
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/gi, '&')

/** OFX 1.x (SGML, sem fechar as tags) e 2.x (XML). */
export function parseOfx(text: string, today: string): ParsedFile {
  if (!/<OFX>/i.test(text) && !/<STMTTRN>/i.test(text)) throw new ImportFileError('Esse arquivo não parece um OFX do banco. Exporte de novo e tente outra vez.')
  const lines: RawLine[] = []
  let unread = 0
  for (const chunk of text.split(/<STMTTRN>/i).slice(1)) {
    const block = chunk.split(/<\/STMTTRN>|<\/BANKTRANLIST>|<LEDGERBAL>/i)[0]
    const tag = (t: string) => {
      const m = block.match(new RegExp(`<${t}>([^<\\r\\n]*)`, 'i'))
      return m ? clean(entities(m[1])) : ''
    }
    const date = parseDate(tag('DTPOSTED'), 'dmy', today)
    const amount = parseAmount(tag('TRNAMT'))
    if (!date || amount === null) {
      unread++
      continue
    }
    if (amount === 0) continue
    const name = tag('NAME')
    const memo = tag('MEMO')
    const a = normalizeLabel(name)
    const b = normalizeLabel(memo)
    const full = !a || b.includes(a) ? memo : !b || a.includes(b) ? name : `${name} ${memo}`
    const bankId = tag('FITID')
    lines.push({ date, amount, name: clean(full) || 'Sem descrição', bankId: bankId || undefined, hint: tag('TRNTYPE') })
  }
  const source = /<(CCSTMTRS|CREDITCARDMSGSRSV1)>/i.test(text) ? 'card' : /<(STMTRS|BANKMSGSRSV1)>/i.test(text) ? 'account' : null
  return { source, lines, unread, bankBalance: ledgerBalance(text, lines, today) }
}

/** Saldo do fim do arquivo. Sem data no arquivo, vale o dia do último lançamento. */
function ledgerBalance(text: string, lines: RawLine[], today: string): BankBalance | undefined {
  const block = text.split(/<LEDGERBAL>/i)[1]?.split(/<\/LEDGERBAL>|<AVAILBAL>|<\/STMTRS>|<\/CCSTMTRS>/i)[0]
  if (!block) return undefined
  const tag = (t: string) => clean(block.match(new RegExp(`<${t}>([^<\\r\\n]*)`, 'i'))?.[1] ?? '')
  const amount = parseAmount(tag('BALAMT'))
  const date = parseDate(tag('DTASOF'), 'dmy', today) ?? lines.reduce((max, l) => (l.date > max ? l.date : max), '')
  return amount === null || !date ? undefined : { amount, date }
}

/* ------------------------------------------------------------------- CSV */

/** Colunas escolhidas (índices). Valor único ou entrada/saída separadas. */
export interface CsvMapping {
  date: number
  name: number
  amount: number
  /** Coluna só de entradas (crédito), quando `amount` é só de saídas */
  credit?: number
  hint?: number
  id?: number
  type?: number
  installment?: number
}

export interface CsvTable {
  header: string[]
  rows: string[][]
  /** Identifica o formato do banco, para lembrar as colunas */
  signature: string
  /** null = o app não conseguiu descobrir sozinho */
  guess: CsvMapping | null
}

function splitCsv(text: string, sep: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  const endRow = () => {
    row.push(clean(cell))
    cell = ''
    if (row.some((c) => c)) rows.push(row)
    row = []
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch !== '"') cell += ch
      else if (text[i + 1] === '"') {
        cell += '"'
        i++
      }
      else quoted = false
    } else if (ch === '"' && cell.trim() === '') {
      quoted = true
      cell = ''
    } else if (ch === sep) {
      row.push(clean(cell))
      cell = ''
    } else if (ch === '\n') endRow()
    else if (ch !== '\r') cell += ch
  }
  endRow()
  return rows
}

function guessMapping(header: string[]): CsvMapping | null {
  const h = header.map(normalizeLabel)
  const used = new Set<number>()
  const pick = (...patterns: RegExp[]) => {
    for (const p of patterns) {
      const i = h.findIndex((x, n) => !used.has(n) && p.test(x))
      if (i >= 0) {
        used.add(i)
        return i
      }
    }
    return -1
  }
  const date = pick(/^data$|^date$/, /^data (de |da )?(compra|lancamento|transacao|movimento)/, /^data|^date|\bdata\b|\bdt\b/)
  // Colunas em dólar, cotação e saldo não são o valor do lançamento
  h.forEach((x, n) => /us\$|usd|dolar|cotacao|\bsaldo\b|balance/.test(x) && used.add(n))
  const type = pick(/^tipo( de)? (lancamento|operacao|movimento)$|^d\/c$|^c\/d$|^natureza$/)
  const single = pick(/valor.*r\$/, /^valor$|^amount$|^montante$|^quantia$/, /valor|amount/)
  let amount = single
  let credit: number | undefined
  if (single < 0) {
    const debit = pick(/debito|saida|debit/)
    const cred = pick(/credito|entrada|credit/)
    if (debit < 0 || cred < 0) return null
    amount = debit
    credit = cred
  }
  const id = pick(/^identificador|^id$|^fitid$/)
  const installment = pick(/^parcela/)
  const name = pick(/^descricao|^description|^title$|^titulo$/, /estabelecimento|^lancamento$|favorecido|detalhe/, /historico|^memo$|^nome$|^name$/)
  const hint = pick(/historico|^tipo|^lancamento$|^type$/)
  if (date < 0 || amount < 0 || name < 0) return null
  const opt = (i: number) => (i >= 0 ? i : undefined)
  return { date, name, amount, credit, hint: opt(hint), id: opt(id), type: opt(type), installment: opt(installment) }
}

/** Separa as colunas. Pula o cabeçalho do banco (agência, período…) até achar a tabela. */
export function readCsvTable(text: string): CsvTable {
  const sample = text.split(/\r?\n/).slice(0, 40)
  const count = (sep: string) => sample.filter((l) => l.split(sep).length >= 3).length
  const sep = [';', '\t', ','].reduce((best, s) => (count(s) > count(best) ? s : best), ';')
  const rows = splitCsv(text, sep)
  let at = rows.slice(0, 30).findIndex((r) => r.length >= 3 && guessMapping(r) !== null)
  const guess = at >= 0 ? guessMapping(rows[at]) : null
  // Sem cabeçalho reconhecido: a primeira linha larga serve de título das colunas
  if (at < 0) at = rows.findIndex((r) => r.length >= 3)
  if (at < 0 || rows.length - at < 2) throw new ImportFileError('Não encontramos lançamentos nesse CSV. Confira se o arquivo do banco está completo.')
  return { header: rows[at], rows: rows.slice(at + 1), signature: rows[at].map(normalizeLabel).join('|'), guess }
}

export function parseCsv(table: CsvTable, map: CsvMapping, today: string): ParsedFile {
  const order = dateOrder(table.rows.map((r) => r[map.date] ?? ''))
  const lines: RawLine[] = []
  let unread = 0
  for (const r of table.rows) {
    const cell = (i?: number) => (i === undefined ? '' : (r[i] ?? ''))
    const name = clean(cell(map.name)) || clean(cell(map.hint))
    // Linhas de saldo e totais não são lançamentos
    if (SUMMARY_LINE.test(name) || /^(saldo|total)\b/i.test(cell(map.date))) continue
    const date = parseDate(cell(map.date), order, today)
    let amount = parseAmount(cell(map.amount))
    if (map.credit !== undefined) {
      const credit = parseAmount(cell(map.credit))
      amount = amount ? -Math.abs(amount) : credit === null ? null : Math.abs(credit)
    } else if (amount !== null && map.type !== undefined) {
      const t = normalizeLabel(cell(map.type))
      if (/^(d|deb|debito|saida)\b/.test(t)) amount = -Math.abs(amount)
      else if (/^(c|cred|credito|entrada)\b/.test(t)) amount = Math.abs(amount)
    }
    if (!date || amount === null) {
      // Rodapé do banco (sem data e sem valor) não conta como erro
      if (date || amount !== null) unread++
      continue
    }
    if (amount === 0) continue
    const p = cell(map.installment).match(/(\d{1,2})\s*(?:\/|de)\s*(\d{1,2})/i)
    const installment = p && Number(p[2]) >= 2 && Number(p[2]) <= 48 && Number(p[1]) >= 1 && Number(p[1]) <= Number(p[2]) ? { number: Number(p[1]), total: Number(p[2]) } : undefined
    lines.push({ date, amount, name: name || 'Sem descrição', bankId: cell(map.id) || undefined, hint: cell(map.hint) || undefined, installment })
  }
  return { source: null, lines, unread }
}

/* ----------------------------------------------- linhas → lançamentos do Okiva */

/** Lançamento lido do arquivo, pronto para a revisão. */
export interface FileItem extends InvoiceItem {
  /** Identifica o lançamento no arquivo, para não importar duas vezes */
  externalId: string
  /** Data exata do arquivo (a do lançamento pode ser ajustada em parcelas) */
  fileDate: string
  /** Parece dinheiro entre contas da própria pessoa: não é gasto nem receita */
  ownTransfer?: boolean
  /** Crédito na fatura que pode ser estorno ou pagamento: a pessoa confere */
  unsureCredit?: boolean
  /** Na fatura, com sinal de compra mas nome de pagamento ("PAGAMENTO EFETUADO 900,00"): a pessoa confere */
  unsurePayment?: boolean
  /** Nome como está no banco (sem documento e conta), quando o Okiva limpou alguma coisa */
  bankName?: string
}

export interface FileReading {
  items: FileItem[]
  /** Fatura: compras − estornos */
  total: number
  /** Fatura: pagamentos, que não viram lançamento aqui (entram pelo extrato ou por "Pagar fatura") */
  payments: { name: string; amount: number; date: string }[]
  unread: number
  /** Avisa quando o arquivo parece de outro lugar */
  warning?: string
  /** Saldo (conta) ou total da fatura (cartão) que o banco informa no arquivo */
  bankBalance?: BankBalance
  /** Fatura: soma só das compras (alguns bancos informam o total sem descontar estornos) */
  purchases?: number
}

const PAYMENT = /pag(amento|to|\.)?\b.*(fatura|cart[aã]o)|fatura.*(paga|cart[aã]o)|d[eé]b(ito)?\.? aut.*(fatura|cart[aã]o)/i
const CARD_PAYMENT = /pagamento (recebido|efetuado|on ?line|de fatura|da fatura|fatura|deb|d[eé]b|com saldo)|^pagamento$|^pagamento em \d|inclus[aã]o de pagamento|obrigad[oa] pelo pagamento|pgto|d[eé]b(ito)?\.? (aut|em conta)/i
const REFUND = /estorno|cancel|devolu|reembolso|cashback|desconto|ajuste a cr[eé]dito|cr[eé]dito de/i
const OWN = /aplica[cç][aã]o|\bresgate|caixinha|cofrinho|porquinho|mesma titularidade|entre contas|guardad[oa]|dinheiro reservado|\brdb\b|\bcdb\b/i
const YIELD = /rendimento|rend\b|juros (sobre|de) (saldo|capital)|remunera[cç][aã]o/i
const SALARY = /sal[aá]rio|folha|proventos|pagto? sal|13o? sal/i
const SUBSCRIPTION = /netflix|spotify|youtube ?premium|disney|hbo|^max$|prime ?video|amazon ?prime|deezer|icloud|google ?one|globoplay|apple\.com\/bill|openai|chatgpt/i

/** CPF ou CNPJ, inteiro ou mascarado pelo banco ("•••.123.456-••"). */
const DOC = /(?:[\d•*xX]{3}\.[\d•*xX]{3}\.[\d•*xX]{3}-[\d•*xX]{2}|[\d•*xX]{2}\.[\d•*xX]{3}\.[\d•*xX]{3}\/[\d•*xX]{4}-[\d•*xX]{2})/
const PREFIX = /^(?:compra no d[eé]bito(?: via [^-]*)?|transfer[eê]ncia (?:enviada|recebida)(?: (?:pelo|via|por) pix)?|pix (?:enviado|recebido))\s+-\s+/i
/** Código da empresa que cobrou pela loja ("IFD*", "PAG*", "MP*"…): não é o nome da loja. Só os conhecidos. */
const PROCESSOR = /^(?:ifd|pags?|pagseguro|mp|mercadopago|merc ?pago|paypal|ebn|ebanx|dl|dlocal|dlo|infpay|picpay|htm|hotmart|sumup|sq)\s*\*\s*(?=\S)/i
/** Código numérico solto no fim ("POSTO SHELL 004512"); parcela ("04/10") não entra aqui */
const TRAILING_CODE = /\s+[#*]?\d{4,}$/

/**
 * Pix e transferência trazem documento, banco e conta da outra pessoa: nada disso é guardado.
 * `about` é o nome do banco sem esses dados (tem o tipo, "Transferência…", que ajuda a reconhecer e
 * a pessoa vê como "No banco"); `name` é só quem ou onde, sem o código de quem cobrou.
 */
export function cleanName(raw: string): { name: string; about: string } {
  const doc = raw.match(DOC)
  // Pessoa jurídica individual: o banco põe o começo do CNPJ antes do nome (também fica de fora)
  const about = clean((doc ? raw.slice(0, doc.index) : raw).replace(/[\s(–-]+$/, '').replace(/(^|-\s+)\d{2}\.\d{3}\.\d{3}\s+(?=\S)/, '$1'))
  let name = clean(about.replace(PREFIX, '').replace(PROCESSOR, ''))
  const cut = name.replace(TRAILING_CODE, '')
  if ((cut.match(/[a-zà-ú]/gi) ?? []).length >= 3) name = cut
  return { name: name || 'Sem descrição', about }
}

/** Nome como o banco escreveu, só quando é diferente do que aparece (para conferir com a fatura ou o extrato) */
const bankNameOf = (about: string, shown: string) => (normalizeLabel(about) !== normalizeLabel(shown) ? about.slice(0, 200) : undefined)

/** Parcela cuja data no arquivo é a da compra: usa o mês em que a parcela caiu. */
function installmentDate(date: string, number: number, newest: string): string {
  const moved = addMonths(date, number - 1)
  return number > 1 && addMonths(date, 1) < newest && moved <= addMonths(newest, 1) ? (moved > newest ? newest : moved) : date
}

export function toFileItems(file: ParsedFile, target: ImportTarget, today: string): FileReading {
  if (file.source === 'card' && target === 'account') throw new ImportFileError('Esse arquivo é de um cartão. Escolha o cartão em “De onde é esse arquivo?” e envie de novo.')
  if (file.lines.length === 0) throw new ImportFileError('Não encontramos lançamentos nesse arquivo. Confira o período escolhido no banco.')
  if (file.lines.length > MAX_LINES) throw new ImportFileError(`O arquivo tem mais de ${MAX_LINES} lançamentos. Exporte um período menor.`)

  // Na fatura, uns bancos usam compra positiva e outros negativa: vale o sinal da maioria
  const voters = file.lines.filter((l) => !CARD_PAYMENT.test(l.name))
  const negative = voters.filter((l) => l.amount < 0).length
  // Empate: o estorno diz o sinal (estorno negativo → compra positiva); sem estorno, OFX usa compra negativa
  const refundSign = Math.sign(voters.find((l) => REFUND.test(l.name))?.amount ?? 0)
  const buySign = negative * 2 === voters.length ? (refundSign ? -refundSign : file.source ? -1 : 1) : negative * 2 > voters.length ? -1 : 1

  const newest = file.lines.reduce((max, l) => (l.date > max ? l.date : max), '')
  const end = newest > today ? today : newest
  const seen = new Map<string, number>()
  const items: FileItem[] = []
  const payments: FileReading['payments'] = []

  for (const l of file.lines) {
    const base = `${l.date}:${Math.round(l.amount * 100)}`
    const idKey = l.bankId ? `id:${l.bankId.slice(0, 80)}:${base}` : `${base}:${normalizeLabel(l.name).slice(0, 60)}`
    const n = (seen.get(idKey) ?? 0) + 1
    seen.set(idKey, n)
    const externalId = `${idKey}:${n}`
    const amount = Math.abs(l.amount)
    const cleaned = cleanName(l.name)
    const full = `${l.hint ?? ''} ${cleaned.about}`
    const name = cleaned.name.slice(0, MAX_NAME)
    const date = l.date > today ? today : l.date

    if (target === 'card') {
      if (Math.sign(l.amount) !== buySign) {
        if (CARD_PAYMENT.test(name) && !REFUND.test(name)) payments.push({ name, amount, date })
        else items.push({ name, category: null, amount, date, fileDate: l.date, subscription: false, externalId, kind: 'refund', unsureCredit: !REFUND.test(name) || undefined, bankName: bankNameOf(cleaned.about, name) })
        continue
      }
      const read = l.installment ? { name, installment: l.installment } : detectInstallment(name)
      const item: FileItem = { name: read?.name ?? name, category: null, amount, date, fileDate: l.date, subscription: SUBSCRIPTION.test(name), externalId, kind: 'expense', bankName: bankNameOf(cleaned.about, read?.name ?? name) }
      if (CARD_PAYMENT.test(name) && !REFUND.test(name)) item.unsurePayment = true
      if (read) {
        item.installment = read.installment
        item.date = installmentDate(date, read.installment.number, end)
      }
      items.push(item)
      continue
    }
    const out = l.amount < 0
    const kind = out ? (PAYMENT.test(full) ? 'invoice_payment' : 'expense') : 'income'
    const category = kind !== 'income' ? null : YIELD.test(full) ? 'receita_rendimentos' : SALARY.test(full) ? 'receita_salario' : 'receita_outros'
    items.push({
      name,
      category,
      amount,
      date,
      fileDate: l.date,
      subscription: kind === 'expense' && SUBSCRIPTION.test(name),
      externalId,
      kind,
      ownTransfer: (kind !== 'invoice_payment' && !YIELD.test(full) && OWN.test(full)) || undefined,
      bankName: bankNameOf(cleaned.about, name),
    })
  }
  if (items.length === 0) throw new ImportFileError('Esse arquivo só tem pagamentos da fatura, sem compras para lançar.')
  const spent = items.reduce((s, it) => s + (it.kind === 'income' ? 0 : it.kind === 'refund' ? -it.amount : it.amount), 0)
  return {
    items,
    payments,
    total: Math.max(0, round2(spent)),
    bankBalance: file.bankBalance,
    purchases: target === 'card' ? round2(items.reduce((s, it) => s + (it.kind === 'expense' ? it.amount : 0), 0)) : undefined,
    unread: file.unread,
    warning: file.source === 'account' && target === 'card' ? 'Esse arquivo parece um extrato de conta, mas você escolheu um cartão. Confira antes de confirmar.' : undefined,
  }
}

/* --------------------------------------------------- colunas lembradas por banco */

const KEY = 'okiva.csvColumns'
type Saved = Record<string, CsvMapping>
const load = (): Saved => {
  try {
    return (JSON.parse(localStorage.getItem(KEY) ?? '{}') as Saved) ?? {}
  } catch {
    return {}
  }
}
export function rememberedMapping(t: CsvTable): CsvMapping | null {
  const m = load()[t.signature]
  return m && [m.date, m.name, m.amount].every((i) => Number.isInteger(i) && i >= 0 && i < t.header.length) ? m : null
}
export function rememberMapping(t: CsvTable, m: CsvMapping) {
  try {
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries([...Object.entries(load()), [t.signature, m]].slice(-20))))
  } catch {
    /* sem armazenamento: só não lembra */
  }
}

/* ---------------------------------------------------------- arquivo de exemplo */

/** Arquivo fictício da demonstração: passa pela mesma leitura de um arquivo de verdade. */
export function sampleOfx(target: ImportTarget, now: Date, balance?: number): File {
  const day = (ago: number) => toISO(new Date(now.getFullYear(), now.getMonth(), now.getDate() - ago)).replace(/-/g, '')
  const data: [string, number, number][] =
    target === 'account'
      ? [['SALARIO ACME LTDA', 6500, 5], ['PIX RECEBIDO MARIA S', 120, 3], ['RENDIMENTO DA CONTA', 12.34, 1], ['SUPERMERCADO BOA COMPRA', -342.18, 2], ['ENEL ENERGIA', -128.07, 4], ['UBER TRIP', -23.9, 6], ['MERCADO LIVRE', -89.9, 6], ['CAFE CENTRAL', -8, 7], ['CAFE CENTRAL', -8, 7], ['PAGAMENTO DE FATURA CARTAO', -752.58, 9], ['APLICACAO CAIXINHA', -200, 8]]
      : [['NETFLIX.COM', -55.9, 12], ['SPOTIFY', -23.9, 11], ['UBER TRIP', -31.5, 3], ['IFD*IFOOD CLUB', -64.8, 2], ['AMAZON MARKETPLACE', -219.9, 8], ['MERCADOLIVRE', -1799, 6], ['AMAZON PRIME', -19.9, 10], ['DROGARIA SAO PAULO', -56.4, 7], ['SUPERMERCADO BOA COMPRA', -287.35, 4], ['GELADEIRA PARC 04/10', -210, 9], ['PAGAMENTO RECEBIDO', 900, 14], ['ESTORNO LOJA TESTE', 45, 5]]
  const body = data.map(([n, v, ago], i) => `<STMTTRN>\n<TRNTYPE>${v < 0 ? 'DEBIT' : 'CREDIT'}\n<DTPOSTED>${day(ago)}120000[-3:BRT]\n<TRNAMT>${v.toFixed(2)}\n<FITID>EX${target}${i}\n<MEMO>${n}\n</STMTTRN>`).join('\n')
  const tag = target === 'card' ? 'CREDITCARDMSGSRSV1' : 'BANKMSGSRSV1'
  // Fatura: o banco informa o total das compras (negativo). Conta: o saldo que a tela mandar.
  const total = target === 'card' ? -data.reduce((s, [, v]) => s + (v < 0 ? -v : 0), 0) : balance
  const ledger = total === undefined ? '' : `\n<LEDGERBAL>\n<BALAMT>${total.toFixed(2)}\n<DTASOF>${day(1)}\n</LEDGERBAL>`
  return new File([`OFXHEADER:100\nDATA:OFXSGML\n\n<OFX>\n<${tag}>\n<BANKTRANLIST>\n${body}\n</BANKTRANLIST>${ledger}\n</${tag}>\n</OFX>`], target === 'card' ? 'fatura-exemplo.ofx' : 'extrato-exemplo.ofx')
}
