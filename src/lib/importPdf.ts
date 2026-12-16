/**
 * Leitura de fatura e extrato em PDF com texto, no próprio aparelho, sem IA e sem enviar o arquivo.
 * PDF que é só imagem (escaneado, foto) não tem texto: fica para a leitura com IA.
 *
 * pdfLines abre o PDF e devolve o texto em linhas (na ordem da página).
 * parsePdfText transforma essas linhas no mesmo formato do OFX e do CSV (ParsedFile).
 */
import { isValidDate } from './format'
import { addMonths } from './ledger'
import { ImportFileError, parseAmount, SUMMARY_LINE, type ParsedFile, type RawLine } from './importFile'

/** PDF com senha: a pessoa digita e a senha só abre o arquivo aqui (não é guardada nem enviada). */
export class PdfPasswordError extends Error {
  constructor(readonly wrong: boolean) {
    super(wrong ? 'Senha incorreta. Confira e tente de novo.' : 'Esse PDF tem senha.')
  }
}

const MAX_PAGES = 40

interface Piece {
  str: string
  x: number
  y: number
  w: number
  h: number
}

/** Junta os pedaços de texto da página em linhas. Espaço grande entre pedaços vira "  " (outra coluna). */
export function piecesToLines(pieces: Piece[]): string[] {
  const rows: { y: number; items: Piece[] }[] = []
  for (const p of pieces) {
    if (!p.str.trim()) continue
    const row = rows.find((r) => Math.abs(r.y - p.y) <= Math.max(2, p.h * 0.4))
    if (row) row.items.push(p)
    else rows.push({ y: p.y, items: [p] })
  }
  rows.sort((a, b) => b.y - a.y)
  return rows
    .map((r) => {
      const items = r.items.sort((a, b) => a.x - b.x)
      let line = ''
      let end = -Infinity
      for (const it of items) {
        const gap = it.x - end
        if (line) line += gap > Math.max(it.h, 4) * 1.2 ? '  ' : gap > 0.8 ? ' ' : ''
        line += it.str
        end = it.x + it.w
      }
      return line.replace(/[ \t]+$/, '')
    })
    .filter(Boolean)
}

/** Abre o PDF e devolve as linhas de texto de todas as páginas. */
export async function pdfLines(data: ArrayBuffer, password?: string): Promise<string[]> {
  // Só carrega o leitor quando alguém escolhe um PDF
  const pdfjs = await import('pdfjs-dist')
  const worker = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default
  pdfjs.GlobalWorkerOptions.workerSrc = worker
  const task = pdfjs.getDocument({ data: new Uint8Array(data), password, disableFontFace: true, useWorkerFetch: false, stopAtErrors: false })
  let doc: Awaited<typeof task.promise>
  try {
    doc = await task.promise
  } catch (e) {
    const err = e as { name?: string; code?: number }
    if (err.name === 'PasswordException') throw new PdfPasswordError(err.code === pdfjs.PasswordResponses.INCORRECT_PASSWORD)
    throw new ImportFileError('Não conseguimos abrir esse PDF. Baixe de novo no banco ou use o arquivo OFX.')
  }
  try {
    if (doc.numPages > MAX_PAGES) throw new ImportFileError(`Esse PDF tem mais de ${MAX_PAGES} páginas. Baixe um período menor.`)
    const lines: string[] = []
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n)
      const content = await page.getTextContent()
      const pieces: Piece[] = []
      for (const it of content.items) {
        if (!('str' in it)) continue
        pieces.push({ str: it.str, x: it.transform[4], y: it.transform[5], w: it.width, h: Math.abs(it.transform[3]) || it.height || 10 })
      }
      lines.push(...piecesToLines(pieces))
      page.cleanup()
    }
    if (lines.join('').replace(/\s/g, '').length < 30) {
      throw new ImportFileError('Esse PDF é uma imagem (escaneado ou foto), sem texto para ler. Use o arquivo OFX do seu banco ou aguarde a leitura com IA.')
    }
    return lines
  } finally {
    void task.destroy()
  }
}

/* --------------------------------------------------------- linhas → ParsedFile */

const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez']
const pad = (n: number) => String(n).padStart(2, '0')
const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

/** Data no começo da linha: "12/11", "12/11/2026", "12/11/26", "12 NOV", "12 de nov. de 2026" */
const DATE_START = /^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{4}|\d{2}))?(?![\d,])|^(\d{1,2})\s*(?:de\s+)?(jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)[a-zç]*\.?(?:\s*(?:de\s+)?(\d{4}))?(?![a-z])/i
/** Valor em reais: "1.234,56", "R$ 45,90", "-R$ 900,00", "+ 10,00", "50,00 D" */
const MONEY = /(?:[-−+]\s?)?(?:R\$\s?)?[-−]?(?<![\d.,])(?:\d{1,3}(?:\.\d{3})+|\d+),\d{2}(?![\d,])(?:\s?[DC](?![a-z])|-)?/gi
/** Valor em outra moeda (compra internacional): não é o valor em reais */
const FOREIGN = /(?:US\$|U\$|USD|EUR|€|£)\s?[\d.,]+/gi
/** Resumo do banco ou cabeçalho de coluna: não é lançamento */
const NOT_ENTRY = { test: (s: string) => SUMMARY_LINE.test(s) || /^(lan[cç]amentos|data|descri[cç][aã]o|hist[oó]rico)\b/i.test(s) }
/** Linhas de resumo sem data ("IOF de compras internacionais", "Juros"). Com data na linha, é cobrança de verdade. */
const SUMMARY = /^(encargos|juros|iof|cet\b|taxa de juros)/i
/** Cabeçalho de período ("01 DE NOVEMBRO DE 2026 a 30 DE NOVEMBRO DE 2026"): não é data de lançamento */
const PERIOD_REST = /^\s*(?:a|at[eé]|-|–)\s*\d{1,2}(?:[/.-]\d{1,2}|\s*(?:de\s+)?(?:jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez))/i
/** Começo de seção no extrato sem sinal nos valores (Nubank: "Total de entradas", "Total de saídas") */
const SECTION_IN = /^(?:total de )?(?:entradas|cr[eé]ditos|recebimentos)\b/i
const SECTION_OUT = /^(?:total de )?(?:sa[ií]das|d[eé]bitos)\b/i
/** Final do cartão antes do nome ("•••• 1234 LOJA") */
const CARD_DIGITS = /^\s*(?:[•*.xX]{2,}\s?\d{4}|final\s+\d{4})\s+/

function isoDate(day: number, month: number, year: number | null, ref: string): string | null {
  if (year !== null) {
    const iso = `${year < 100 ? 2000 + year : year}-${pad(month)}-${pad(day)}`
    return isValidDate(iso) ? iso : null
  }
  // Sem ano: o mais recente que não passa de um mês depois da referência (vencimento ou hoje)
  const y = Number(ref.slice(0, 4))
  let iso = `${y}-${pad(month)}-${pad(day)}`
  if (iso > addMonths(ref, 1)) iso = `${y - 1}-${pad(month)}-${pad(day)}`
  return isValidDate(iso) ? iso : null
}

function readDate(m: RegExpMatchArray, ref: string): string | null {
  if (m[1]) return isoDate(Number(m[1]), Number(m[2]), m[3] ? Number(m[3]) : null, ref)
  return isoDate(Number(m[4]), MONTHS.indexOf(fold(m[5]).slice(0, 3)) + 1, m[6] ? Number(m[6]) : null, ref)
}

/** Vencimento da fatura: serve de referência para o ano das compras sem ano */
function dueDate(text: string, today: string): string | null {
  const m = fold(text).match(/vencimento[^\d]{0,25}(\d{1,2})[/.](\d{1,2})[/.](\d{4}|\d{2})|vencimento[^\d]{0,25}(\d{1,2})\s*(?:de\s+)?(jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)[a-z]*\.?\s*(?:de\s+)?(\d{4})/)
  if (!m) return null
  return m[1] ? isoDate(Number(m[1]), Number(m[2]), Number(m[3]), today) : isoDate(Number(m[4]), MONTHS.indexOf(m[5]) + 1, Number(m[6]), today)
}

/** Total da fatura informado no PDF, se houver */
function invoiceTotal(lines: string[]): number | null {
  for (const l of lines) {
    const m = fold(l).match(/(?:total (?:da|desta) fatura|valor total(?: da fatura)?|total a pagar|valor da fatura)[^\d]{0,40}?(r\$\s?[-−]?[\d.]+,\d{2})/)
    if (m) {
      const v = parseAmount(m[1])
      if (v !== null && v !== 0) return Math.abs(v)
    }
  }
  return null
}

/**
 * Linhas do PDF → lançamentos. Uma linha vale quando começa com data e termina com valor em reais.
 * Extrato com coluna de saldo ("Valor  Saldo"): vale o primeiro dos dois valores do fim da linha.
 */
export function parsePdfText(lines: string[], today: string): ParsedFile {
  const text = lines.join('\n')
  const folded = fold(text)
  const isCard = /fatura/.test(folded) && /vencimento/.test(folded) && !/\bextrato\b/.test(folded)
  const isAccount = /\bextrato\b/.test(folded) && /\bsaldo\b/.test(folded) && !/fatura do cart/.test(folded)
  const due = isCard ? dueDate(text, today) : null
  const ref = due ?? today
  // Extrato com coluna de saldo ao lado do valor
  const header = (l: string) => !DATE_START.test(l.trim())
  const saldoColumn = lines.some((l) => header(l) && /\bsaldos?\b/.test(fold(l)) && /\bvalor\b|\bdebito|\bcredito/.test(fold(l)))
  /** Colunas separadas de débito e crédito: o valor vem sem sinal e só a coluna diz se entrou ou saiu */
  const splitColumns = !isCard && lines.some((l) => header(l) && /\bdebitos?\b/.test(fold(l)) && /\bcreditos?\b/.test(fold(l)))
  let signed = 0
  const out: RawLine[] = []
  let unread = 0
  /** Uns bancos escrevem a data uma vez e listam os lançamentos do dia embaixo */
  let carried: string | null = null
  /** Sinal da seção atual do extrato (+1 entradas, -1 saídas), para valores escritos sem sinal */
  let section = 0

  for (const raw of lines) {
    // Espaço duplo fica: separa colunas, e um "-" solto antes dele não é sinal do valor
    const line = raw.replace(/\s{2,}/g, '  ').replace(/[ \t]/g, ' ').trim()
    const m = line.match(DATE_START)
    let date: string | null = null
    let rest = line
    if (m) {
      rest = line.slice(m[0].length)
      if (PERIOD_REST.test(rest)) continue
      date = readDate(m, ref)
      if (date) carried = date
    }
    rest = rest.replace(FOREIGN, ' ')
    const head = rest.replace(/\s+/g, ' ').trim()
    if (!isCard && SECTION_IN.test(head)) section = 1
    else if (!isCard && SECTION_OUT.test(head)) section = -1
    const money = [...rest.matchAll(MONEY)]
    if (money.length === 0) {
      // Linha com data e texto, mas sem valor que deu para entender: conta como não lida
      const words = rest.trim()
      if (m && !NOT_ENTRY.test(words) && !SECTION_IN.test(head) && !SECTION_OUT.test(head) && (words.match(/\p{L}/gu) ?? []).length >= 3) unread++
      continue
    }
    const pick = saldoColumn && money.length >= 2 ? money[money.length - 2] : money[money.length - 1]
    const name = rest
      .slice(0, pick.index)
      .replace(/R\$\s*$/i, '')
      .replace(/\s+/g, ' ')
      .replace(CARD_DIGITS, '')
      .replace(/^[\s\-–|•·]+|[\s\-–|•·]+$/g, '')
    if (NOT_ENTRY.test(name) || (!m && SUMMARY.test(name))) continue
    if (!m) {
      // Sem data na linha: só vale embaixo de uma data e com um nome de verdade
      if (isCard || !carried || (name.match(/\p{L}/gu) ?? []).length < 3) continue
      date = carried
    }
    let amount = parseAmount(pick[0])
    if (section || /[-−+(]|[DC]$/i.test(pick[0].trim())) signed++
    // Valor sem sinal num extrato dividido em entradas e saídas: o sinal vem da seção
    if (amount !== null && section && !/[-−+]|[DC]$/i.test(pick[0].trim())) amount = Math.abs(amount) * section
    if (!date || amount === null || !name) {
      unread++
      continue
    }
    if (amount === 0) continue
    out.push({ date, name: name.slice(0, 200), amount })
  }

  // Sem sinal nem seção, num extrato de colunas débito/crédito: não dá para saber o que entrou e o que saiu
  if (splitColumns && out.length > 0 && signed === 0) {
    throw new ImportFileError('Nesse PDF não dá para saber o que é entrada e o que é saída. Use o arquivo OFX ou CSV do banco.')
  }
  const total = isCard ? invoiceTotal(lines) : null
  return {
    source: isCard ? 'card' : isAccount ? 'account' : null,
    lines: out,
    unread,
    // Na fatura, o total vai com o sinal das compras do OFX (negativo); a tela compara o valor absoluto
    ...(total !== null ? { bankBalance: { amount: -total, date: due ?? today } } : {}),
  }
}
