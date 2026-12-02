/**
 * Renda mensal: só referência (não entra no saldo). Com ela ligada, a renda limita o teto do mês e o
 * teto do mês limita a soma dos tetos por categoria. O app nunca muda o que a pessoa criou: só recusa
 * AUMENTAR acima do limite; diminuir ou manter sempre pode (mesma regra no banco).
 */
import type { Budget, CategoryId } from '../types'
import { round2 } from './ledger'

/** Renda em uso (0 = não definida ou desligada). */
export const activeIncome = (b: Budget) => (b.incomeEnabled ? (b.income ?? 0) : 0)

/** Soma dos tetos por categoria. `except` fica de fora (o teto sendo editado). */
export const capsSum = (b: Budget, except?: CategoryId) =>
  round2(Object.entries(b.caps).reduce((s, [c, v]) => (c === except ? s : s + (v ?? 0)), 0))

/** Quanto os tetos por categoria podem somar (null = sem limite). */
export function capsLimit(b: Budget): number | null {
  const income = activeIncome(b)
  if (!income) return null
  return b.total > 0 ? Math.min(b.total, income) : income
}

/** De onde vem o limite dos tetos por categoria (para o texto). */
export const capsLimitName = (b: Budget) => (b.total > 0 && b.total <= activeIncome(b) ? 'teto do mês' : 'renda mensal')

/** Quanto ainda dá para distribuir em tetos (negativo = passou; null = sem limite). */
export function capsLeft(b: Budget, except?: CategoryId): number | null {
  const limit = capsLimit(b)
  return limit === null ? null : round2(limit - capsSum(b, except))
}

/** Valor que passa do limite ao salvar o teto do mês (0 = pode salvar). */
export function totalExcess(b: Budget, value: number) {
  const income = activeIncome(b)
  if (!income || value <= b.total) return 0
  return Math.max(0, round2(value - income))
}

/** Valor que passa do limite ao salvar o teto de uma categoria (0 = pode salvar). */
export function capExcess(b: Budget, category: CategoryId | undefined, value: number) {
  const left = capsLeft(b, category)
  if (left === null || value <= (category ? (b.caps[category] ?? 0) : 0)) return 0
  return Math.max(0, round2(value - left))
}

/** O que já está acima do limite (renda ou teto do mês diminuiu depois): só avisa. */
export function planExcess(b: Budget) {
  const income = activeIncome(b)
  return {
    total: income ? Math.max(0, round2(b.total - income)) : 0,
    caps: Math.max(0, -(capsLeft(b) ?? 0)),
  }
}

/** Gasto do mês acima da renda ou do teto do mês. null = dentro, ou renda desligada. */
export function spendAlert(b: Budget, spent: number): { level: 'income' | 'total'; over: number } | null {
  const income = activeIncome(b)
  if (!income) return null
  const total = round2(spent)
  if (total > income) return { level: 'income', over: round2(total - income) }
  if (b.total > 0 && total > b.total) return { level: 'total', over: round2(total - b.total) }
  return null
}
