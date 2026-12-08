/**
 * Regras de dinheiro compartilhadas pelo store, pelos mocks e pelas telas.
 * As mesmas regras rodam no banco (supabase/migrations/20261123120000_okiva_contas_recorrencias_parcelas.sql):
 *
 *  - Saldo = soma dos saldos iniciais das contas + receitas − gastos fora do cartão − pagamentos de fatura
 *    (só lançamentos com data até hoje). Gasto no cartão não mexe no saldo: o dinheiro sai ao pagar a fatura.
 *  - Teto / gastos do mês = só `expense`, no mês da data (cada parcela no mês dela).
 *  - Fatura do cartão = gastos no cartão já "postados" − pagamentos de fatura. Negativa = crédito
 *    (pagou a mais): as próximas compras consomem, e o que sobrar vira desconto na próxima fatura.
 *  - Cartão removido: compras ficam como gasto (teto, relatórios) e fora do saldo; pagamentos de fatura
 *    continuam tirando do saldo e fora dos gastos do mês.
 */
import type { Account, AppState, Card, CategoryId, IncomeSource, Recurrence, Transaction, TxKind } from '../types'
import { toISO, uid, byDateDesc } from './format'

export const kindOf = (t: Pick<Transaction, 'kind'>): TxKind => t.kind ?? 'expense'
export const isExpense = (t: Pick<Transaction, 'kind'>) => kindOf(t) === 'expense'

/** Parcela futura ainda não entrou na fatura. */
export const isPosted = (t: Pick<Transaction, 'posted' | 'date'>, today: string) => t.posted ?? t.date <= today

/** Quanto o lançamento soma (ou tira) da fatura do cartão. */
export function cardEffect(t: Transaction, today: string): { cardId: string; delta: number } | null {
  if (t.method.type !== 'card' || !isPosted(t, today) || t.alreadyInInvoice) return null
  const k = kindOf(t)
  if (k === 'expense') return { cardId: t.method.cardId, delta: t.amount }
  if (k === 'invoice_payment') return { cardId: t.method.cardId, delta: -t.amount }
  if (k === 'adjustment') return { cardId: t.method.cardId, delta: t.amount }
  return null
}

/** Quanto o lançamento mexe no saldo (0 para gasto no cartão e para datas futuras). */
export function balanceEffect(t: Transaction, today: string) {
  // Já estava no saldo quando foi importado: fica no histórico sem somar de novo
  if (t.date > today || t.alreadyInBalance) return 0
  const k = kindOf(t)
  if (k === 'income') return t.amount
  if (k === 'invoice_payment') return -t.amount
  // Transferência só muda o dinheiro de lugar: o total não muda
  if (k === 'transfer') return 0
  // Ajuste: valor com sinal; no cartão mexe na fatura, não no saldo
  if (k === 'adjustment') return t.method.type === 'card' ? 0 : t.amount
  // Compra de cartão removido: o dinheiro sai (ou saiu) no pagamento da fatura, não na compra
  if (t.removedCard) return 0
  return t.method.type === 'card' ? 0 : -t.amount
}

/** Quanto o lançamento mexe no saldo de UMA conta (transferência tira de uma e põe na outra). */
export function accountEffect(t: Transaction, accountId: string, fallbackId: string | undefined, today: string) {
  if (t.date > today || t.alreadyInBalance) return 0
  if (kindOf(t) === 'transfer') {
    if (t.transferAccountId === accountId) return t.amount
    return (t.accountId ?? fallbackId) === accountId ? -t.amount : 0
  }
  return (t.accountId ?? fallbackId) === accountId ? balanceEffect(t, today) : 0
}

/** Não é gasto nem receita: fica fora de teto, relatórios e totais do mês. */
export const isMovement = (t: Pick<Transaction, 'kind'>) => kindOf(t) === 'transfer' || kindOf(t) === 'adjustment'

/** Aplica (sign 1) ou desfaz (sign −1) o efeito de um lançamento na fatura do cartão. */
export function adjustInvoice(cards: Card[], tx: Transaction, sign: 1 | -1, today: string) {
  const e = cardEffect(tx, today)
  if (!e) return cards
  // Sem cortar em zero: negativa = crédito (pagou a mais), e desfazer sempre volta ao valor certo
  return cards.map((c) => (c.id === e.cardId ? { ...c, invoice: round2(c.invoice + sign * e.delta) } : c))
}

export const round2 = (n: number) => Math.round(n * 100) / 100

/* ------------------------------------------------------------- receitas */

export const INCOME_SOURCES: { id: IncomeSource; label: string }[] = [
  { id: 'receita_salario', label: 'Salário' },
  { id: 'receita_extra', label: 'Renda extra' },
  { id: 'receita_rendimentos', label: 'Rendimentos' },
  { id: 'receita_reembolso', label: 'Reembolso' },
  { id: 'receita_outros', label: 'Outros' },
]
export const isIncomeSource = (c: CategoryId | null): c is IncomeSource => INCOME_SOURCES.some((s) => s.id === c)
export const incomeLabel = (c: CategoryId | null) => INCOME_SOURCES.find((s) => s.id === c)?.label ?? 'Receita'

/* ------------------------------------------------------------- parcelas */

/** Divide como a maquininha: centavos que sobram vão na 1ª parcela. R$ 100 em 3x = 33,34 + 33,33 + 33,33. */
export function splitInstallments(total: number, count: number): number[] {
  const cents = Math.round(total * 100)
  const base = Math.floor(cents / count)
  const rest = cents - base * count
  return Array.from({ length: count }, (_, i) => (base + (i === 0 ? rest : 0)) / 100)
}

/** Soma meses mantendo o dia; em mês mais curto cai no último dia (31/01 + 1 mês = 28/02). */
export function addMonths(iso: string, months: number) {
  const [y, m, d] = iso.split('-').map(Number)
  const last = new Date(y, m - 1 + months + 1, 0).getDate()
  return toISO(new Date(y, m - 1 + months, Math.min(d, last)))
}

export interface InstallmentInput {
  /** Compra existente (editar) ou nova */
  group?: string
  name: string
  /** null = sem categoria (classificar depois) */
  category: CategoryId | null
  cardId: string
  total: number
  count: number
  /** Data da compra = 1ª parcela */
  firstDate: string
}

export function buildInstallments(input: InstallmentInput, today: string): Transaction[] {
  const group = input.group ?? `g_${uid()}`
  return splitInstallments(input.total, input.count).map((amount, i) => {
    const date = addMonths(input.firstDate, i)
    return {
      id: uid(),
      kind: 'expense',
      name: input.name,
      category: input.category,
      method: { type: 'card', cardId: input.cardId },
      date,
      amount,
      source: 'manual',
      installment: { group, number: i + 1, total: input.count },
      posted: date <= today,
    }
  })
}

/** Compra parcelada que começou antes do Okiva ("parcela 4 de 10"): só da atual em diante. */
export interface OngoingInstallmentInput {
  name: string
  category: CategoryId | null
  cardId: string
  /** Valor de cada parcela (como aparece na fatura) */
  amount: number
  /** Parcela deste mês */
  current: number
  total: number
  /** Data da parcela atual (padrão: hoje) */
  date?: string
  /** Veio de uma fatura importada: a atual já está no total lido */
  invoiceId?: string
  /** Força se a parcela atual já está na fatura (importação = true). Padrão: pela data de cadastro do cartão */
  currentInInvoice?: boolean
}

/** A parcela atual já estava no valor da fatura informado ao cadastrar o cartão? (mês dela ≤ mês do cadastro) */
export const currentAlreadyInInvoice = (card: Pick<Card, 'startedOn'> | undefined, date: string) =>
  !!card?.startedOn && date.slice(0, 7) <= card.startedOn.slice(0, 7)

export function buildOngoingInstallments(input: OngoingInstallmentInput, card: Card | undefined, today: string): Transaction[] {
  const group = `g_${uid()}`
  const first = input.date ?? today
  const inInvoice = input.currentInInvoice ?? currentAlreadyInInvoice(card, first)
  const out: Transaction[] = []
  for (let n = input.current; n <= input.total; n++) {
    const date = addMonths(first, n - input.current)
    out.push({
      id: uid(),
      kind: 'expense',
      name: input.name,
      category: input.category,
      method: { type: 'card', cardId: input.cardId },
      date,
      amount: round2(input.amount),
      source: input.invoiceId ? 'fatura' : 'manual',
      invoiceId: input.invoiceId,
      installment: { group, number: n, total: input.total },
      posted: date <= today,
      alreadyInInvoice: n === input.current && inInvoice ? true : undefined,
    })
  }
  return out
}

/** Todas as parcelas da compra, em ordem. */
export function installmentGroup(state: Pick<AppState, 'transactions'>, group: string) {
  return state.transactions.filter((t) => t.installment?.group === group).sort((a, b) => a.installment!.number - b.installment!.number)
}

/** Parcelas no cartão que ainda não entraram na fatura, da última para a primeira (ordem em que o banco adianta). */
export function futureCardInstallments(group: Transaction[], today: string) {
  return group
    .filter((t) => t.method.type === 'card' && kindOf(t) === 'expense' && !isPosted(t, today) && t.date > today)
    .sort((a, b) => (b.installment?.number ?? 0) - (a.installment?.number ?? 0))
}

/**
 * Adiantar parcelas (igual à RPC anticipate_installments): as `count` últimas parcelas futuras
 * entram na fatura de hoje, com o desconto dividido entre elas em centavos (a sobra vai na última).
 */
export function anticipateInstallments(group: Transaction[], count: number, discount: number, today: string): Transaction[] {
  const picked = futureCardInstallments(group, today).slice(0, count)
  const total = picked.reduce((sum, t) => sum + t.amount, 0)
  const cents = Math.round(discount * 100)
  let left = cents
  return picked.map((t, i) => {
    const share = i === picked.length - 1 ? left : Math.floor((cents * t.amount) / total)
    if (i < picked.length - 1) left -= share
    return { ...t, date: today, posted: true, amount: round2(t.amount - share / 100) }
  })
}

/* ---------------------------------------------------------- recorrências */

const lastDayOf = (y: number, m: number) => new Date(y, m, 0).getDate()

/** Datas em que a regra cai entre o último processamento e hoje (mesma regra de process_due). */
export function dueDates(rec: Recurrence, today: string): string[] {
  const from = rec.lastRun && addDays(rec.lastRun, 1) > rec.startDate ? addDays(rec.lastRun, 1) : rec.startDate
  const to = rec.endDate && rec.endDate < today ? rec.endDate : today
  if (from > to) return []
  const out: string[] = []
  let [y, m] = from.split('-').map(Number)
  const [ty, tm] = to.split('-').map(Number)
  while (y < ty || (y === ty && m <= tm)) {
    const d = toISO(new Date(y, m - 1, Math.min(rec.day, lastDayOf(y, m))))
    if (d >= from && d <= to) out.push(d)
    m += 1
    if (m > 12) {
      m = 1
      y += 1
    }
  }
  return out
}

/** Próxima data em que a regra vai gerar um lançamento (para mostrar "próximo: 07 dez"). */
export function nextDate(rec: Recurrence, today: string): string | null {
  const from = rec.lastRun && rec.lastRun >= today ? addDays(rec.lastRun, 1) : addDays(today, 1) > rec.startDate ? addDays(today, 1) : rec.startDate
  let [y, m] = from.split('-').map(Number)
  for (let i = 0; i < 14; i++) {
    const d = toISO(new Date(y, m - 1, Math.min(rec.day, lastDayOf(y, m))))
    if (d >= from) return rec.endDate && d > rec.endDate ? null : d
    m += 1
    if (m > 12) {
      m = 1
      y += 1
    }
  }
  return null
}

export function addDays(iso: string, days: number) {
  const [y, m, d] = iso.split('-').map(Number)
  return toISO(new Date(y, m - 1, d + days))
}

/* ----------------------------------------------------------------- contas */

export const ACCOUNT_KINDS: { id: Account['kind']; label: string }[] = [
  { id: 'checking', label: 'Conta corrente' },
  { id: 'savings', label: 'Poupança' },
  { id: 'wallet', label: 'Dinheiro em espécie' },
]
export const accountKindLabel = (k: Account['kind']) => ACCOUNT_KINDS.find((x) => x.id === k)?.label ?? 'Conta'

/**
 * Garante a conta "Principal" (dados salvos antes das contas). O saldo mostrado não muda:
 * antes todo gasto saía do saldo, agora o gasto no cartão só sai ao pagar a fatura.
 */
export function ensureAccounts(state: AppState): AppState {
  if (state.accounts?.length) return state
  const cardSpent = (state.transactions ?? []).filter((t) => isExpense(t) && t.method.type === 'card').reduce((s, t) => s + t.amount, 0)
  const account: Account = { id: `a_${uid()}`, name: 'Principal', kind: 'checking', startingBalance: round2((state.startingBalance ?? 0) - cardSpent) }
  return {
    ...state,
    startingBalance: 0,
    accounts: [account],
    recurrences: state.recurrences ?? [],
    transactions: (state.transactions ?? []).map((t) => (t.accountId || (isExpense(t) && t.method.type === 'card') ? t : { ...t, accountId: account.id })),
  }
}

/** Versão local de process_due(): posta parcelas que venceram e gera as recorrências do dia. */
export function processDueLocal(input: AppState, today: string): AppState {
  let state = ensureAccounts(input)
  let cards = state.cards
  let changed = state !== input
  const transactions = state.transactions.map((t) => {
    if (t.posted === false && t.date <= today) {
      const posted = { ...t, posted: true }
      cards = adjustInvoice(cards, posted, 1, today)
      changed = true
      return posted
    }
    return t
  })
  const created: Transaction[] = []
  const recurrences = state.recurrences.map((r) => {
    const dates = dueDates(r, today)
    if (!dates.length) return r
    changed = true
    for (const date of dates) {
      if (transactions.some((t) => t.recurrenceId === r.id && t.date === date)) continue
      const tx: Transaction = {
        id: uid(),
        kind: r.kind,
        name: r.name,
        category: r.category,
        method: r.method,
        accountId: r.method.type === 'card' ? undefined : (r.accountId ?? state.accounts[0]?.id),
        date,
        amount: r.amount,
        source: 'manual',
        recurrenceId: r.id,
        posted: true,
      }
      cards = adjustInvoice(cards, tx, 1, today)
      created.push(tx)
    }
    return { ...r, lastRun: r.endDate && r.endDate < today ? r.endDate : today }
  })
  if (!changed) return state
  state = { ...state, cards, recurrences, transactions: [...created, ...transactions].sort(byDateDesc) }
  return state
}

/* ------------------------------------------------------------- fatura e crédito */

/** Quanto falta pagar da fatura (nunca negativo). */
export const invoiceDue = (c: Pick<Card, 'invoice'>) => Math.max(0, c.invoice)
/** Crédito do cartão: o que foi pago a mais e ainda não foi usado. */
export const invoiceCredit = (c: Pick<Card, 'invoice'>) => Math.max(0, -c.invoice)

/** Estorno importado da fatura: ajuste negativo no cartão (não é gasto nem receita). */
export const isRefund = (t: Pick<Transaction, 'kind' | 'method' | 'source'>) => kindOf(t) === 'adjustment' && t.method.type === 'card' && t.source === 'fatura'

/* ------------------------------------------------------- fatura fechada e aberta */

/** Dia do mês, limitado ao último ("31" em fevereiro = 28 ou 29). `delta` anda meses. */
function dayOf(iso: string, day: number, delta: number) {
  const [y, m] = iso.split('-').map(Number)
  const d = new Date(y, m - 1 + delta, 1)
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(Math.min(day, last)).padStart(2, '0')}`
}

/** Primeiro vencimento depois de uma data. */
const dueAfter = (iso: string, dueDay: number) => {
  const same = dayOf(iso, dueDay, 0)
  return same > iso ? same : dayOf(iso, dueDay, 1)
}

export interface CardCycle {
  /** A pagar da fatura que já fechou (pagamentos abatem daqui primeiro) */
  closed: number
  closedDue: string
  /** Acumulando para a próxima (negativo = crédito). closed + open = total do cartão */
  open: number
  closesOn: string
  openDue: string
}

/** Divide a fatura em fechada e aberta. Só muda a divisão: o total continua sendo card.invoice. */
export function cardCycle(card: Card, transactions: Transaction[], today: string): CardCycle | null {
  if (!card.closingDay) return null
  const thisMonth = dayOf(today, card.closingDay, 0)
  const lastClose = thisMonth <= today ? thisMonth : dayOf(today, card.closingDay, -1)
  const closesOn = thisMonth <= today ? dayOf(today, card.closingDay, 1) : thisMonth
  const closedDue = dueAfter(lastClose, card.dueDay)
  // Compra do dia do fechamento em diante é da próxima. Ajuste de conferência não tem compra: fica na fechada.
  let open = transactions.reduce((sum, t) => {
    if (t.date < lastClose || t.method.type !== 'card' || t.method.cardId !== card.id || t.alreadyInInvoice) return sum
    if (kindOf(t) !== 'expense' && !isRefund(t)) return sum
    return sum + (cardEffect(t, today)?.delta ?? 0)
  }, 0)
  // Valor inicial informado depois que a última fechada já venceu: é da aberta
  if (card.startedOn && card.startedOn > closedDue) open += card.openingInvoice
  const closed = Math.max(0, round2(card.invoice - open))
  return { closed, closedDue, open: round2(card.invoice - closed), closesOn, openDue: dueAfter(closesOn, card.dueDay) }
}
