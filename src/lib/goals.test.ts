import { describe, expect, it } from 'vitest'
import type { Account, Goal, GoalDeposit } from '../types'
import { applyMoves, forecast, forecastText, goalAverage, monthsToGoal, realRate, splitByWeight, suggestRate, yieldRates, yieldWeights, forecastShort } from './goals'

const M = { selic: 13.75, selicLow: 10.25, poupanca: 0.6714 }
const goal = (p: Partial<Goal> = {}): Goal => ({ id: 'g', name: 'G', target: 70000, saved: 14000, icon: 'home', startedAt: '2026-01', deposited: 0, ...p })
const dep = (date: string, amount: number, p: Partial<GoalDeposit> = {}): GoalDeposit => ({ id: date + amount, goalId: 'g', date, amount, ...p })

describe('metas', () => {
  it('movimentos mudam o guardado; só depósito muda o total depositado; desfazer volta', () => {
    const moves = [dep('2026-06-01', 500), dep('2026-06-02', -200, { kind: 'withdraw' }), dep('2026-06-03', 10, { kind: 'yield' })]
    const after = applyMoves([goal()], moves, 1)
    expect(after[0]).toMatchObject({ saved: 14310, deposited: 500 })
    expect(applyMoves(after, moves, -1)[0]).toMatchObject({ saved: 14000, deposited: 0 })
  })
  it('ritmo: últimos 6 meses, sem retirada, sem punir o começo do mês', () => {
    const d = ['01', '02', '03', '04', '05', '06', '07', '08'].map((m) => dep(`2026-${m}-05`, m < '03' ? 5000 : 600))
    expect(goalAverage(goal(), d, '2026-08-20')).toBe(600)
    expect(goalAverage(goal(), d, '2026-09-01')).toBe(600)
    expect(goalAverage(goal(), [...d, dep('2026-08-10', -3000, { kind: 'withdraw' })], '2026-08-20')).toBe(600)
    expect(goalAverage(goal({ startedAt: '2026-08' }), [dep('2026-08-01', 300)], '2026-08-02')).toBe(300)
    expect(goalAverage(goal(), [], '2026-08-02')).toBe(0)
  })
  it('previsão: os exemplos combinados (75 meses sem juros; de 51 a 55 com 100% do CDI)', () => {
    const f = forecast(14000, 70000, 750, yieldRates('cdi', 100, M))
    expect(f).toMatchObject({ flat: 75, fast: 51, slow: 55 })
    expect(forecastText(f)).toBe('Faltam de 4 anos e 3 meses a 4 anos e 7 meses')
  })
  it('meta pequena mostra um número só', () => {
    expect(forecastText(forecast(2000, 4000, 400, yieldRates('cdi', 100, M)))).toBe('Faltam cerca de 5 meses')
    expect(forecastText(forecast(2000, 4000, 0, { high: 0, low: 0 }))).toBeNull()
    expect(monthsToGoal(0.7, 1, 0.1, 0)).toBe(3)
  })
  it('taxas: LCI sem imposto, poupança, outra taxa e sem rendimento', () => {
    expect(yieldRates('lci', 100, M).high).toBeGreaterThan(yieldRates('cdi', 100, M).high)
    expect(yieldRates('poupanca', undefined, M)).toEqual({ high: 0.006714, low: 0.005 })
    expect(yieldRates('anual', 12, M).high).toBe(yieldRates('anual', 12, M).low)
    expect(yieldRates(undefined, undefined, M)).toEqual({ high: 0, low: 0 })
  })
  it('juros divididos na proporção (Europa 60%, Carro 40%) e compostos no mês seguinte', () => {
    const one = splitByWeight(180, [{ id: 'e', weight: 12000 }, { id: 'c', weight: 8000 }])
    expect(one).toEqual({ e: 108, c: 72 })
    const two = splitByWeight(190.62, [{ id: 'e', weight: 12708 }, { id: 'c', weight: 8472 }])
    expect(two.e + two.c).toBeCloseTo(190.62, 2)
    expect(two.e).toBeCloseTo(114.37, 1)
    expect(splitByWeight(0.01, [{ id: 'a', weight: 1 }, { id: 'b', weight: 1 }])).toEqual({ a: 0.01, b: 0 })
  })
  it('depósito no meio do mês pesa só pelos dias; o livre recebe a parte dele', () => {
    const w = yieldWeights([goal({ saved: 2000 })], [dep('2026-06-16', 1000)], 3000, [{ date: '2026-06-16', delta: 1000 }], '2026-06-01', '2026-07-01')
    expect(w).toEqual([{ id: 'g', weight: 1500 }, { id: 'free', weight: 1000 }])
  })
  it('taxa real: 3 rendimentos em 2 meses; período com ajuste não conta', () => {
    const y = (date: string, delta: number) => ({ date, delta, kind: 'yield' as const })
    const base = [y('2026-04-01', 80), y('2026-05-01', 80), y('2026-06-01', 83)]
    const r = realRate(10243, base)!
    expect(r).toBeGreaterThan(0.75)
    expect(r).toBeLessThan(0.85)
    expect(realRate(10243, base.slice(0, 2))).toBeNull()
    expect(realRate(10243, [...base, { date: '2026-04-10', delta: 5, kind: 'adjust' }, { date: '2026-05-10', delta: 5, kind: 'adjust' }])).toBeNull()
    const acc: Account = { id: 'a', name: 'A', kind: 'savings', startingBalance: 0, yieldKind: 'cdi', yieldValue: 100 }
    expect(suggestRate(acc, r, yieldRates('cdi', 100, M))).toBe(r)
    expect(suggestRate({ ...acc, yieldKept: r }, r, yieldRates('cdi', 100, M))).toBeNull()
  })
})

it('encurta a previsão para a Home', () => {
  const short = (fast: number | null, slow: number | null) => forecastShort({ fast, slow } as Parameters<typeof forecastShort>[0])
  expect(short(56, 62)).toBe('Faltam cerca de 5 anos')
  expect(short(14, 14)).toBe('Falta cerca de 1 ano')
  expect(short(16, 19)).toBe('Falta cerca de 1 ano e meio')
  expect(short(11, 12)).toBe('Falta cerca de 1 ano')
  expect(short(5, 5)).toBe('Faltam cerca de 5 meses')
  expect(short(1, 1)).toBe('Falta cerca de 1 mês')
  expect(short(23, null)).toBe('Falta mais de 1 ano e meio')
  expect(short(0, 0)).toBeNull()
  expect(short(null, null)).toBeNull()
})
