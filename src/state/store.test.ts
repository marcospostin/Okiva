import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppState, Transaction } from '../types'
import { monthSummary } from './store'

const tx = (id: string, date: string, amount: number): Transaction => ({ id, name: id, category: 'outros', method: { type: 'pix' }, date, amount, source: 'manual' })
const state = (transactions: Transaction[]) => ({ transactions }) as unknown as AppState

describe('monthSummary: comparação com o mês anterior', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 2, 12))
  })
  afterEach(() => vi.useRealTimers())

  const txs = [
    tx('a', '2026-12-02', 244.4),
    tx('parcela 14', '2026-12-14', 420),
    tx('parcela 22', '2026-12-22', 310),
    tx('b', '2026-11-02', 120),
    tx('c', '2026-11-20', 5000),
  ]

  it('mês em andamento: compara até hoje, mas o total do mês inclui as parcelas a vencer', () => {
    const s = monthSummary(state(txs), '2026-12')
    expect(s.total).toBe(974.4)
    expect(s.comparableTotal).toBe(244.4)
    expect(s.previousTotal).toBe(120)
    expect(s.previousUntilDay).toBe(2)
  })
  it('último dia do mês: compara os dois meses inteiros', () => {
    vi.setSystemTime(new Date(2026, 10, 30, 12))
    const s = monthSummary(state([tx('x', '2026-10-31', 50), tx('y', '2026-11-30', 80)]), '2026-11')
    expect(s.previousTotal).toBe(50)
    expect(s.comparableTotal).toBe(80)
    expect(s.previousUntilDay).toBeUndefined()
  })
  it('mês encerrado: compara os dois meses inteiros', () => {
    const s = monthSummary(state(txs), '2026-11')
    expect(s.comparableTotal).toBe(5120)
    expect(s.previousUntilDay).toBeUndefined()
  })
})
