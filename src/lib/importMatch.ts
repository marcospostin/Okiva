/** Compara o arquivo com o que já está no Okiva e sugere categorias (sem IA). */
import { normalizeLabel } from '../data/categories'
import type { AppState, CategoryId, Transaction } from '../types'
import type { FileItem } from './importFile'
import { isExpense, isRefund, kindOf } from './ledger'

/* -------------------------------------------------------------- repetidos */

export type MatchStatus = 'new' | 'imported' | 'similar'
export interface Match {
  status: MatchStatus
  tx?: Transaction
}

const cents = (n: number) => Math.round(n * 100)
const dayDiff = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 864e5
const SIMILAR_DAYS = 3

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
  const pass = (status: MatchStatus, ok: (it: FileItem, t: Transaction) => boolean, near = false) =>
    items.forEach((it, i) => {
      if (out[i].status !== 'new') return
      const hits = pool.filter((t) => !used.has(t.id) && ok(it, t))
      if (near) hits.sort((a, b) => dayDiff(a.date, it.date) - dayDiff(b.date, it.date))
      if (!hits[0]) return
      used.add(hits[0].id)
      out[i] = { status, tx: hits[0] }
    })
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
  // Arquivo em outro formato, ou código que o banco mudou: mesmo dia, valor e sentido
  pass('imported', (it, t) => t.source === 'fatura' && !t.installment && !it.installment && sameDirection(it, t) && sameAmount(it, t) && t.date === it.date)
  // Outra leitura com a data um pouco diferente, mas o mesmo nome
  pass(
    'similar',
    (it, t) => !(t.installment && it.installment) && sameDirection(it, t) && sameAmount(it, t) && dayDiff(it.fileDate, t.date) <= SIMILAR_DAYS && (t.source === 'manual' || (dayDiff(it.date, t.date) > 0 && !t.externalId)),
    true,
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
  [/\buber ?eats|ifood|rappi|supermercado|\bhortifruti|padaria|restaurante|lanchonete|pizzaria|acougue|carrefour|assai|atacadao|pao de acucar/, 'alimentacao'],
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

export function categoryGuesser(state: GuessState): (name: string) => CategoryGuess {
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
  const rules = new Map(state.categoryRules.filter((r) => own.has(r.category)).map((r) => [r.pattern, r.category]))

  return (name) => {
    const key = normalizeLabel(name)
    const brand = mixedBrand(name)
    const ranked = [...(history.get(brand ?? key) ?? [])].sort((a, b) => b[1] - a[1]).map(([c]) => c)
    const rule = rules.get(key)
    const options = [...new Set([...(rule ? [rule] : []), ...ranked])].slice(0, 3)
    if (brand) return { category: null, certainty: 'mixed', options }
    // Mesmo com regra: se a pessoa usa categorias diferentes para esse nome, ele é variado
    if (ranked.length > 1) return { category: null, certainty: 'mixed', options }
    if (rule) return { category: rule, certainty: 'sure', options: [] }
    if (ranked.length === 1) return { category: ranked[0], certainty: 'suggestion', options: [] }
    const known = KNOWN.find(([p]) => p.test(key))?.[1]
    if (known && own.has(known)) return { category: known, certainty: 'suggestion', options: [] }
    return { category: null, certainty: 'none', options: [] }
  }
}

/** Nome da marca variada ("AMAZON MARKETPLACE SP" e "Amazon BR" → "amazon"), ou undefined. */
export function mixedBrand(name: string): string | undefined {
  const key = normalizeLabel(name)
  if (NOT_MIXED.test(key)) return undefined
  return key.match(MIXED)?.[0].replace(/[\s*]/g, '')
}
