/** Metas nas contas: o que está reservado, o que está livre, previsão e divisão do rendimento. */
import { byDateDesc } from '../lib/format'
import { forecast, goalAverage, realRate, splitByWeight, yieldRates, yieldWeights, type Forecast, type MarketRates } from '../lib/goals'
import { accountEffect, kindOf, round2 } from '../lib/ledger'
import type { AppState, Goal } from '../types'
import { accountBalance, accountTransactions, todayISO } from './store'

/** Metas cujo dinheiro está nesta conta (só ela, sem as subcontas). */
export const accountGoals = (state: AppState, accountId: string) => state.goals.filter((g) => g.accountId === accountId)

export const accountReserved = (state: AppState, accountId: string) => round2(accountGoals(state, accountId).reduce((s, g) => s + g.saved, 0))

/** Saldo menos a parte das metas. Negativo = a conta tem menos do que foi reservado. */
export const accountFree = (state: AppState, accountId: string) => round2(accountBalance(state, accountId) - accountReserved(state, accountId))

export const goalAccount = (state: AppState, goal: Pick<Goal, 'accountId'>) => (goal.accountId ? state.accounts.find((a) => a.id === goal.accountId) : undefined)

export function goalForecast(state: AppState, goal: Goal, market: MarketRates): Forecast & { rates: { high: number; low: number } } {
  const account = goalAccount(state, goal)
  const rates = yieldRates(account?.yieldKind, account?.yieldValue, market)
  return { ...forecast(goal.saved, goal.target, goalAverage(goal, state.deposits, todayISO()), rates), rates }
}

/** Movimentos da conta até hoje, com o efeito no saldo dela. */
function effects(state: AppState, accountId: string) {
  const today = todayISO()
  const first = state.accounts[0]?.id
  return accountTransactions(state, accountId)
    .filter((t) => t.date <= today)
    .map((t) => ({
      date: t.date,
      delta: accountEffect(t, accountId, first, today),
      kind: (kindOf(t) === 'income' && t.category === 'receita_rendimentos' ? 'yield' : kindOf(t) === 'adjustment' ? 'adjust' : 'other') as 'yield' | 'adjust' | 'other',
    }))
}

/** Divide um rendimento entre as metas da conta e o dinheiro livre (chave 'free'). */
export function yieldShares(state: AppState, accountId: string, amount: number) {
  const goals = accountGoals(state, accountId)
  const list = effects(state, accountId)
  const lastYield = list.find((e) => e.kind === 'yield')?.date
  const checked = state.accounts.find((a) => a.id === accountId)?.reconciledOn
  const from = [lastYield, checked].filter(Boolean).sort().pop()
  const weights = yieldWeights(goals, state.deposits, accountBalance(state, accountId), list, from, todayISO())
  // Conta sem saldo no período: tudo fica livre
  if (weights.every((w) => w.weight <= 0)) return { ...Object.fromEntries(weights.map((w) => [w.id, 0])), free: amount } as Record<string, number>
  return splitByWeight(amount, weights)
}

/** Quanto a conta rendeu de verdade por mês (%), pelos rendimentos lançados. */
export const accountRealRate = (state: AppState, accountId: string) => realRate(accountBalance(state, accountId), effects(state, accountId))

export const goalHistory = (state: AppState, goalId: string) => state.deposits.filter((d) => d.goalId === goalId).sort(byDateDesc)
