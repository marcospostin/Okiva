/**
 * Metas nas contas. Regra central: todo dinheiro está em uma conta; a meta é uma PARTE do dinheiro
 * de uma conta ou subconta. Aqui ficam as contas puras (ritmo, previsão, divisão de juros, taxa real).
 */
import type { Account, Goal, GoalDeposit, Transaction, YieldKind } from '../types'
import { round2 } from './ledger'

export const moveKind = (d: Pick<GoalDeposit, 'kind'>) => d.kind ?? 'deposit'

/** Aplica (sign 1) ou desfaz (sign −1) movimentos nas metas (mesma regra de sync_goal_deposit). */
export function applyMoves(goals: Goal[], moves: GoalDeposit[], sign: 1 | -1): Goal[] {
  if (!moves.length) return goals
  return goals.map((g) => {
    const mine = moves.filter((m) => m.goalId === g.id)
    if (!mine.length) return g
    const saved = mine.reduce((s, m) => s + sign * m.amount, g.saved)
    const deposited = mine.reduce((s, m) => s + (moveKind(m) === 'deposit' ? sign * m.amount : 0), g.deposited ?? 0)
    return { ...g, saved: Math.max(0, round2(saved)), deposited: Math.max(0, round2(deposited)) }
  })
}

/* ------------------------------------------------------------- ritmo */

const monthIndex = (iso: string) => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7))

/**
 * Ritmo: média de depósitos dos últimos 6 meses (retirada e rendimento não contam). O mês atual só entra
 * se já teve depósito, para o ritmo não cair no começo do mês.
 */
export function goalAverage(goal: Goal, deposits: GoalDeposit[], today: string): number {
  const mine = deposits.filter((d) => d.goalId === goal.id && moveKind(d) === 'deposit')
  if (!mine.length) return 0
  const now = monthIndex(today)
  const start = Math.min(monthIndex(goal.startedAt ?? today), ...mine.map((d) => monthIndex(d.date)))
  const end = start === now || mine.some((d) => monthIndex(d.date) === now) ? now : now - 1
  const months = Math.min(6, end - start + 1)
  const from = end - months + 1
  const total = mine.filter((d) => monthIndex(d.date) >= from && monthIndex(d.date) <= end).reduce((s, d) => s + d.amount, 0)
  return round2(total / months)
}

/* ------------------------------------------------------------- rendimento */

export interface MarketRates {
  /** Selic ao ano (%) hoje */
  selic: number
  /** Selic mais baixa projetada pelo mercado (%) */
  selicLow: number
  /** Poupança ao mês (%) hoje */
  poupanca: number
}

/** Desconto médio de imposto em CDB/caixinha (alíquota de quem deixa mais de 2 anos). */
const TAX = 0.15
const monthly = (yearPercent: number) => Math.pow(1 + yearPercent / 100, 1 / 12) - 1
/** CDI costuma ficar 0,10 ponto abaixo da Selic */
const cdiOf = (selic: number) => Math.max(0, selic - 0.1)

/** Taxa por mês já sem imposto, com os juros de hoje (`high`) e com a Selic mais baixa projetada (`low`). */
export function yieldRates(kind: YieldKind | undefined, value: number | undefined, m: MarketRates): { high: number; low: number } {
  const v = value ?? 0
  const at = (selic: number, high: boolean) => {
    switch (kind) {
      case 'poupanca':
        // Selic acima de 8,5%: 0,5% ao mês + TR; abaixo, 70% da Selic
        return high ? m.poupanca / 100 : selic > 8.5 ? 0.005 : monthly(selic * 0.7)
      case 'cdi':
        return monthly((cdiOf(selic) * v) / 100) * (1 - TAX)
      case 'lci':
        return monthly((cdiOf(selic) * v) / 100)
      case 'anual':
        return monthly(v)
      case 'real':
        return (v / 100) * (selic / m.selic)
      default:
        return 0
    }
  }
  const a = at(m.selic, true)
  const b = at(Math.min(m.selic, m.selicLow), false)
  return { high: Math.max(a, b), low: Math.min(a, b) }
}

/* ------------------------------------------------------------- previsão */

const MAX_MONTHS = 1200

/** Meses até a meta, com juros compostos. null = não chega nesse ritmo. */
export function monthsToGoal(saved: number, target: number, perMonth: number, rate: number): number | null {
  if (saved >= target) return 0
  if (perMonth <= 0 && (rate <= 0 || saved <= 0)) return null
  let total = saved
  for (let n = 1; n <= MAX_MONTHS; n++) {
    total = total * (1 + rate) + perMonth
    // Meio centavo de folga: soma de centavos não pode empurrar para o mês seguinte
    if (total >= target - 0.005) return n
  }
  return null
}

export interface Forecast {
  average: number
  /** Com os juros de hoje */
  fast: number | null
  /** Com juros mais baixos */
  slow: number | null
  /** Sem rendimento */
  flat: number | null
}

export function forecast(saved: number, target: number, average: number, rates: { high: number; low: number }): Forecast {
  return {
    average,
    fast: monthsToGoal(saved, target, average, rates.high),
    slow: monthsToGoal(saved, target, average, rates.low),
    flat: monthsToGoal(saved, target, average, 0),
  }
}

/** "5 meses" · "1 ano" · "4 anos e 3 meses" */
export function monthsText(n: number) {
  if (n < 12) return `${n} ${n === 1 ? 'mês' : 'meses'}`
  const y = Math.floor(n / 12)
  const m = n % 12
  const years = `${y} ${y === 1 ? 'ano' : 'anos'}`
  return m ? `${years} e ${m} ${m === 1 ? 'mês' : 'meses'}` : years
}

/** Um número só quando os juros não mudam o mês; faixa quando mudam. */
export function forecastText(f: Forecast): string | null {
  if (f.fast === 0) return 'Meta atingida. Parabéns!'
  if (f.fast === null) return null
  if (f.slow === null) return `Falta pelo menos ${monthsText(f.fast)}`
  if (f.fast === f.slow) return f.fast === 1 ? 'Falta cerca de 1 mês' : `Faltam cerca de ${monthsText(f.fast)}`
  if (f.slow < 12) return `Faltam de ${f.fast} a ${f.slow} meses`
  return `Faltam de ${monthsText(f.fast)} a ${monthsText(f.slow)}`
}

/** Versão curta, para a Home: meio da faixa, em meses até 1 ano e depois de meio em meio ano. */
export function forecastShort(f: Forecast): string | null {
  if (!f.fast) return null
  const months = f.slow === null ? f.fast : Math.round((f.fast + f.slow) / 2)
  const about = f.slow === null ? 'mais de' : 'cerca de'
  if (months < 12) return months === 1 ? `Falta ${about} 1 mês` : `Faltam ${about} ${months} meses`
  // "mais de" arredonda para baixo, senão prometeria mais do que se sabe
  const halves = f.slow === null ? Math.floor(months / 6) : Math.round(months / 6)
  const years = Math.floor(halves / 2)
  return `${years === 1 ? `Falta ${about} 1 ano` : `Faltam ${about} ${years} anos`}${halves % 2 ? ' e meio' : ''}`
}

/* ------------------------------------------------------------- dividir o rendimento */

/** Divide em centavos na proporção dos pesos; a sobra vai para quem tem o maior peso. */
export function splitByWeight(amount: number, parts: { id: string; weight: number }[]): Record<string, number> {
  const total = parts.reduce((s, p) => s + Math.max(0, p.weight), 0)
  const out: Record<string, number> = {}
  if (total <= 0 || amount <= 0) {
    for (const p of parts) out[p.id] = 0
    return out
  }
  const cents = Math.round(amount * 100)
  let used = 0
  for (const p of parts) {
    const c = Math.floor((cents * Math.max(0, p.weight)) / total + 1e-9)
    out[p.id] = c
    used += c
  }
  const biggest = parts.reduce((a, b) => (b.weight > a.weight ? b : a))
  out[biggest.id] += cents - used
  for (const p of parts) out[p.id] = out[p.id] / 100
  return out
}

const day = (iso: string) => Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) / 864e5

/** Valor médio no período: o que entrou no meio conta só pelos dias em que ficou. */
export function averageOver(nowValue: number, changes: { date: string; delta: number }[], from: string, to: string) {
  const len = day(to) - day(from)
  if (len <= 0) return nowValue
  return changes
    .filter((c) => c.date > from && c.date <= to)
    .reduce((v, c) => v - (c.delta * (day(c.date) - day(from))) / len, nowValue)
}

/** Peso de cada meta e do dinheiro livre da conta no período (saldos médios). 'free' = livre. */
export function yieldWeights(goals: Goal[], deposits: GoalDeposit[], balance: number, balanceChanges: { date: string; delta: number }[], from: string | undefined, to: string) {
  const start = from ?? to
  const parts = goals.map((g) => ({
    id: g.id,
    weight: Math.max(
      0,
      averageOver(
        g.saved,
        deposits.filter((d) => d.goalId === g.id).map((d) => ({ date: d.date, delta: d.amount })),
        start,
        to,
      ),
    ),
  }))
  const all = averageOver(balance, balanceChanges, start, to)
  const free = Math.max(0, all - parts.reduce((s, p) => s + p.weight, 0))
  return [...parts, { id: 'free', weight: free }]
}

/* ------------------------------------------------------------- taxa real */

/**
 * Taxa real ao mês (%), medida pelos rendimentos lançados na conta. Precisa de 3 rendimentos em pelo
 * menos 60 dias. Um período com "Ajuste" (não sei) no meio não conta.
 * `effects`: todos os movimentos da conta até hoje (data, variação do saldo e se é rendimento/ajuste).
 */
export function realRate(balance: number, effects: { date: string; delta: number; kind: 'yield' | 'adjust' | 'other' }[]): number | null {
  const dates = [...new Set(effects.filter((e) => e.kind === 'yield').map((e) => e.date))].sort()
  if (dates.length < 3 || day(dates[dates.length - 1]) - day(dates[0]) < 59) return null
  let gain = 0
  let moneyDays = 0
  for (let i = 1; i < dates.length; i++) {
    const [from, to] = [dates[i - 1], dates[i]]
    const inside = effects.filter((e) => e.date > from && e.date <= to)
    if (inside.some((e) => e.kind === 'adjust')) continue
    const earned = inside.filter((e) => e.kind === 'yield').reduce((s, e) => s + e.delta, 0)
    // Saldo no fim do período, sem o próprio rendimento
    const end = balance - effects.filter((e) => e.date > to).reduce((s, e) => s + e.delta, 0) - earned
    const avg = averageOver(end, inside.filter((e) => e.kind === 'other'), from, to)
    if (avg <= 0) continue
    gain += earned
    moneyDays += avg * (day(to) - day(from))
  }
  if (moneyDays <= 0 || gain <= 0) return null
  return Math.round((gain / moneyDays) * (365 / 12) * 10000) / 100
}

/** Sugere a taxa real quando ela difere da usada em mais de 5% (e a pessoa não disse "Manter" para uma parecida). */
export function suggestRate(account: Account, real: number | null, rates: { high: number }): number | null {
  if (real === null || real > 100) return null
  if (account.yieldKept !== undefined && Math.abs(real - account.yieldKept) <= account.yieldKept * 0.1) return null
  const using = rates.high * 100
  return Math.abs(real - using) <= using * 0.05 ? null : real
}

/** Transferência que só pode mudar de valor pela meta (ou tem mais de uma parte). */
export const movesOf = (deposits: GoalDeposit[], txId: string) => deposits.filter((d) => d.transactionId === txId)

export const isSoleTransfer = (deposits: GoalDeposit[], d: GoalDeposit, tx: Transaction | undefined) =>
  !!tx && tx.kind === 'transfer' && tx.amount === Math.abs(d.amount) && movesOf(deposits, tx.id).length === 1
