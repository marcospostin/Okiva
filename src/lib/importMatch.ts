/** Compara o arquivo com o que já está no Okiva e sugere categorias (sem IA). */
import { normalizeLabel } from '../data/categories'
import type { AppState, CategoryId, CategoryRule, Transaction } from '../types'
import type { FileItem } from './importFile'
import { isExpense, isRefund, kindOf } from './ledger'

/* -------------------------------------------------------------- repetidos */

export type MatchStatus = 'new' | 'imported' | 'similar'
export interface Match {
  status: MatchStatus
  tx?: Transaction
  /** Parecidos: outros lançamentos que também podem ser o mesmo (o primeiro é `tx`) */
  options?: Transaction[]
  /** Parecido pelo nome, mas o valor é outro (conta que muda todo mês) */
  amountDiffers?: boolean
}

const cents = (n: number) => Math.round(n * 100)
const dayDiff = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 864e5
const SIMILAR_DAYS = 3
/** Recorrente pode cair uns dias antes ou depois no banco */
const RECURRING_DAYS = 7

/** Palavras que não dizem quem é ("compra", "pix"…) não contam na comparação de nomes. */
const FILLER = new Set(['pagamento', 'pagto', 'compra', 'debito', 'credito', 'pix', 'transferencia', 'enviada', 'enviado', 'recebida', 'recebido', 'pelo', 'pela', 'para', 'com', 'ltda', 'conta', 'fatura', 'boleto'])
const words = (s: string) =>
  normalizeLabel(s)
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !FILLER.has(w) && !/^\d+$/.test(w))
/** Pix com o nome da própria pessoa (primeiro e último nome): dinheiro entre as contas dela. */
export function isOwnName(name: string, userName: string | undefined): boolean {
  const me = normalizeLabel(userName ?? '').split(/[^a-z]+/).filter((w) => w.length >= 3)
  if (me.length < 2) return false
  const has = (w: string) => new RegExp(`(^|[^a-z])${w}($|[^a-z])`).test(normalizeLabel(name))
  return has(me[0]) && has(me[me.length - 1])
}

/** "ENEL ENERGIA SP" e "Enel" são o mesmo nome; "Luz" e "ENEL" não (aí só vale o valor). */
export function sameName(a: string, b: string): boolean {
  const wb = words(b)
  return words(a).some((x) => wb.some((y) => x === y || (x.length >= 4 && y.length >= 4 && (x.startsWith(y) || y.startsWith(x)))))
}

/**
 * imported = já veio de outro arquivo (mesmo código do banco, ou mesma data e valor);
 * similar = parece algo que a pessoa lançou à mão. Cada lançamento do Okiva casa uma vez só:
 * dois cafés iguais no mesmo dia continuam sendo dois.
 */
export function matchItems(items: FileItem[], transactions: Transaction[], dest: { cardId?: string; accountId?: string }): Match[] {
  const pool = transactions.filter((t) =>
    dest.cardId
      ? t.method.type === 'card' && t.method.cardId === dest.cardId && (isExpense(t) || isRefund(t))
      : dest.accountId
        ? t.accountId === dest.accountId || t.transferAccountId === dest.accountId
        : t.method.type !== 'card' && !t.accountId,
  )
  const used = new Set<string>()
  const out: Match[] = items.map(() => ({ status: 'new' }))
  const pass = (status: MatchStatus, ok: (it: FileItem, t: Transaction) => boolean, near = false, extra: Partial<Match> = {}) =>
    items.forEach((it, i) => {
      if (out[i].status !== 'new') return
      const hits = pool.filter((t) => !used.has(t.id) && ok(it, t))
      if (near) hits.sort((a, b) => dayDiff(a.date, it.fileDate) - dayDiff(b.date, it.fileDate))
      if (!hits[0]) return
      used.add(hits[0].id)
      out[i] = { status, tx: hits[0], ...(status === 'similar' ? { options: hits.slice(0, 3) } : {}), ...extra }
    })
  /** Pode ser ligado ao do banco ("É o mesmo"): ainda sem código e do mesmo destino */
  const linkable = (t: Transaction) =>
    !t.externalId &&
    t.posted !== false &&
    (dest.cardId ? kindOf(t) === 'expense' : !!dest.accountId && t.accountId === dest.accountId && ['expense', 'income', 'invoice_payment'].includes(kindOf(t)))
  /** Dinheiro que entra ou sai do destino (transferência conta nos dois sentidos) */
  const sameDirection = (it: FileItem, t: Transaction) => {
    const k = kindOf(t)
    if (k === 'adjustment' || it.kind === 'refund') return isRefund(t) && it.kind === 'refund'
    const income = k === 'income' || (k === 'transfer' && t.transferAccountId === dest.accountId)
    return income === (it.kind === 'income')
  }
  const sameAmount = (it: FileItem, t: Transaction) => cents(it.amount) === Math.abs(cents(t.amount))

  pass('imported', (it, t) => t.externalId === it.externalId)
  // Parcela: o Okiva já lançou as próximas sozinho (a data no banco pode ser a da compra)
  pass(
    'imported',
    (it, t) =>
      !!it.installment &&
      t.installment?.number === it.installment.number &&
      t.installment.total === it.installment.total &&
      Math.abs(cents(it.amount) - cents(t.amount)) <= 2 &&
      (normalizeLabel(it.name) === normalizeLabel(t.name) || dayDiff(it.date, t.date) <= 40),
    true,
  )
  // Transferência entre as contas da pessoa que já está no Okiva (do extrato da outra conta ou de
  // "Mover dinheiro"): cada banco tem a sua data e o seu código, então vale valor, sentido e data perto
  pass('imported', (it, t) => kindOf(t) === 'transfer' && sameDirection(it, t) && sameAmount(it, t) && dayDiff(it.fileDate, t.date) <= SIMILAR_DAYS, true)
  // Arquivo em outro formato, ou código que o banco mudou: mesmo dia, valor e sentido
  pass('imported', (it, t) => t.source === 'fatura' && !t.installment && !it.installment && sameDirection(it, t) && sameAmount(it, t) && t.date === it.date)
  // Lançado à mão (ou recorrente) com o mesmo valor, perto da data: a pessoa diz se é o mesmo
  pass(
    'similar',
    (it, t) =>
      linkable(t) &&
      !(t.installment && it.installment) &&
      sameDirection(it, t) &&
      sameAmount(it, t) &&
      dayDiff(it.fileDate, t.date) <= (t.recurrenceId ? RECURRING_DAYS : SIMILAR_DAYS) &&
      (t.source === 'manual' || dayDiff(it.date, t.date) > 0),
    true,
  )
  // Conta que muda de valor (luz, água): mesmo nome, valor perto. Nunca troca sozinho: a pessoa decide.
  pass(
    'similar',
    (it, t) => {
      const ratio = it.amount / Math.abs(t.amount)
      return (
        linkable(t) &&
        t.source === 'manual' &&
        !t.installment &&
        !it.installment &&
        sameDirection(it, t) &&
        !sameAmount(it, t) &&
        ratio >= 0.5 &&
        ratio <= 2 &&
        dayDiff(it.fileDate, t.date) <= (t.recurrenceId ? RECURRING_DAYS + 3 : SIMILAR_DAYS) &&
        sameName(it.name, t.name)
      )
    },
    true,
    { amountDiffers: true },
  )
  return out
}

/* ------------------------------------------------------------- categorias */

/** Vendem de tudo (ou só processam o pagamento): o nome não diz o que foi comprado. */
const MIXED = /mercado ?livre|mercadolivre|\bmeli\b|amazon|\bamzn|shopee|magalu|magazine ?luiza|ali ?express|americanas|casas ?bahia|submarino|\btemu\b|mercado ?pago|mercadopago|\bmp ?\*|pag ?seguro|pagseguro|pagbank|\bpag ?\*|pay ?pal|pic ?pay/
/** Serviços dessas marcas que são uma coisa só. */
const NOT_MIXED = /amazon ?(prime|music|kindle)|amzn ?prime|prime ?video|kindle unlimited|meli ?\+/

const KNOWN: [RegExp, CategoryId][] = [
  [NOT_MIXED, 'assinaturas'],
  [/netflix|spotify|disney ?(plus|\+)|\bhbo\b|deezer|youtube ?premium|globoplay|icloud|google ?one|apple\.com\/bill/, 'assinaturas'],
  [/\buber ?eats|ifood|^ifd ?\*|rappi|supermercado|\bhortifruti|padaria|restaurante|lanchonete|pizzaria|acougue|carrefour|assai|atacadao|pao de acucar/, 'alimentacao'],
  [/\buber\b|\b99 ?(app|pop|taxi)|\bcabify|posto|combustivel|ipiranga|estacionamento|sem parar|\bmetro\b|bilhete unico/, 'transporte'],
  [/farmacia|drogaria|drogasil|droga ?raia|pague ?menos|hospital|clinica|laboratorio/, 'saude'],
  [/\benel\b|\bcemig\b|\bcopel\b|\bcpfl\b|\bsabesp\b|\blight\b|condominio|aluguel/, 'moradia'],
  [/cinema|cinemark|ingresso|\bsteam\b|playstation/, 'lazer'],
]

/** sure = regra da pessoa · suggestion = histórico ou loja conhecida · mixed = loja variada, a pessoa decide · none */
export type Certainty = 'sure' | 'suggestion' | 'mixed' | 'none'
export interface CategoryGuess {
  category: CategoryId | null
  certainty: Certainty
  /** Atalhos: categorias mais usadas com esse nome */
  options: CategoryId[]
}

type GuessState = Pick<AppState, 'transactions' | 'categoryRules' | 'customCategories'>

export function categoryGuesser(state: GuessState): (name: string, bankName?: string) => CategoryGuess {
  const own = new Set(state.customCategories.map((c) => c.id))
  const history = new Map<string, Map<CategoryId, number>>()
  for (const t of state.transactions) {
    if (!isExpense(t) || !t.category || !own.has(t.category)) continue
    const key = mixedBrand(t.name) ?? normalizeLabel(t.name)
    const m = history.get(key) ?? new Map<CategoryId, number>()
    // Compra parcelada conta uma vez
    if (!t.installment || t.installment.number === 1 || !m.has(t.category)) m.set(t.category, (m.get(t.category) ?? 0) + 1)
    history.set(key, m)
  }
  const rules = new Map(state.categoryRules.flatMap((r) => (r.category && own.has(r.category) ? [[r.pattern, r.category] as const] : [])))
  // Chave sem números ("UBER TRIP 1234" = "UBER TRIP 5678"); regras antigas guardaram o nome inteiro
  const ruleOf = (s: string) => rules.get(ruleKey(s)) ?? rules.get(normalizeLabel(s))

  return (name, bankName) => {
    const key = normalizeLabel(name)
    // O nome do banco ("IFD*…") também vale: regras antigas e lojas conhecidas que o código denuncia
    const bank = bankName ? normalizeLabel(bankName) : ''
    const brand = mixedBrand(name) ?? (bankName ? mixedBrand(bankName) : undefined)
    const ranked = [...(history.get(brand ?? key) ?? [])].sort((a, b) => b[1] - a[1]).map(([c]) => c)
    const rule = ruleOf(name) ?? (bankName ? ruleOf(bankName) : undefined)
    const options = [...new Set([...(rule ? [rule] : []), ...ranked])].slice(0, 3)
    if (brand) return { category: null, certainty: 'mixed', options }
    // A regra é a pessoa dizendo "sempre assim": vale mais que o histórico (que pode ter a categoria antiga)
    if (rule) return { category: rule, certainty: 'sure', options: [] }
    // Sem regra: se a pessoa usa categorias diferentes para esse nome, ele é variado
    if (ranked.length > 1) return { category: null, certainty: 'mixed', options }
    if (ranked.length === 1) return { category: ranked[0], certainty: 'suggestion', options: [] }
    const known = KNOWN.find(([p]) => p.test(key) || (!!bank && p.test(bank)))?.[1]
    if (known && own.has(known)) return { category: known, certainty: 'suggestion', options: [] }
    return { category: null, certainty: 'none', options: [] }
  }
}

/**
 * Chave da regra "sempre classificar assim": o nome sem códigos e números longos, que mudam a cada
 * compra ("UBER *TRIP 1234", "PADARIA X 0012", "PARC 04/10"). Números curtos ficam ("99 APP").
 * Se sobrar pouco nome, vale o nome inteiro.
 */
export function ruleKey(name: string): string {
  const key = normalizeLabel(name)
  const cut = key
    .replace(/\S*\d{3,}\S*|\b\d{1,2}\/\d{1,2}\b/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
  return (cut.match(/[a-z]/g)?.length ?? 0) >= 3 ? cut : key
}

/** Nome escolhido pela pessoa para um nome do banco ("sempre renomear assim"), ou undefined. */
export function renamer(rules: CategoryRule[]): (name: string, bankName?: string) => string | undefined {
  const names = new Map(rules.flatMap((r) => (r.renameTo ? [[r.pattern, r.renameTo] as const] : [])))
  const of = (s: string) => names.get(ruleKey(s)) ?? names.get(normalizeLabel(s))
  return (name, bankName) => of(name) ?? (bankName ? of(bankName) : undefined)
}

/** Nome da marca variada ("AMAZON MARKETPLACE SP" e "Amazon BR" → "amazon"), ou undefined. */
export function mixedBrand(name: string): string | undefined {
  const key = normalizeLabel(name)
  if (NOT_MIXED.test(key)) return undefined
  return key.match(MIXED)?.[0].replace(/[\s*]/g, '')
}
