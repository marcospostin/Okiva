import { describe, expect, it } from 'vitest'
import type { Budget } from '../types'
import { activeIncome, capExcess, capsLeft, planExcess, spendAlert, totalExcess } from './income'

const b = (p: Partial<Budget> = {}): Budget => ({ total: 5000, caps: { moradia: 2100, alimentacao: 1400, transporte: 500 }, income: 7000, incomeEnabled: true, ...p })

describe('renda mensal', () => {
  it('desligada ou vazia: nada limita nem avisa', () => {
    for (const off of [b({ incomeEnabled: false }), b({ income: 0 }), b({ income: undefined, incomeEnabled: undefined })]) {
      expect(activeIncome(off)).toBe(0)
      expect(totalExcess(off, 99999)).toBe(0)
      expect(capExcess(off, undefined, 99999)).toBe(0)
      expect(capsLeft(off)).toBeNull()
      expect(spendAlert(off, 99999)).toBeNull()
      expect(planExcess(off)).toEqual({ total: 0, caps: 0 })
    }
  })
  it('teto do mês vai até a renda', () => {
    expect(totalExcess(b(), 7000)).toBe(0)
    expect(totalExcess(b(), 7500)).toBe(500)
  })
  it('tetos por categoria somam até o teto do mês; sem ele, até a renda', () => {
    expect(capsLeft(b())).toBe(1000)
    expect(capExcess(b(), undefined, 1000)).toBe(0)
    expect(capExcess(b(), undefined, 1200)).toBe(200)
    expect(capExcess(b(), 'moradia', 3100)).toBe(0)
    expect(capExcess(b(), 'moradia', 3101)).toBe(1)
    expect(capsLeft(b({ total: 0 }))).toBe(3000)
  })
  it('renda menor que os tetos: avisa, deixa diminuir ou manter e recusa aumentar', () => {
    const low = b({ income: 3000 })
    expect(planExcess(low)).toEqual({ total: 2000, caps: 1000 })
    expect(totalExcess(low, 5000)).toBe(0)
    expect(totalExcess(low, 4000)).toBe(0)
    expect(totalExcess(low, 5001)).toBe(2001)
    expect(capExcess(low, 'moradia', 2000)).toBe(0)
    expect(capExcess(low, 'moradia', 2101)).toBeGreaterThan(0)
  })
  it('avisa ao passar do teto do mês e, depois, da renda', () => {
    expect(spendAlert(b(), 5000)).toBeNull()
    expect(spendAlert(b(), 5150)).toEqual({ level: 'total', over: 150 })
    expect(spendAlert(b(), 7200)).toEqual({ level: 'income', over: 200 })
    expect(spendAlert(b({ total: 0 }), 6000)).toBeNull()
  })
  it('centavos não criam excesso falso', () => {
    expect(capExcess(b({ total: 0.3, caps: { a: 0.1 } }), undefined, 0.2)).toBe(0)
    expect(spendAlert(b({ total: 0.3 }), 0.1 + 0.2)).toBeNull()
  })
})
