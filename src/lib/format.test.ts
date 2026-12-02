import { describe, expect, it } from 'vitest'
import { canCompareMonth, isValidDate } from './format'

describe('isValidDate', () => {
  it('aceita datas reais a partir de 2000', () => {
    expect(isValidDate('2026-11-26')).toBe(true)
    expect(isValidDate('2028-02-29')).toBe(true)
  })
  it('recusa datas absurdas, inexistentes ou mal formatadas', () => {
    expect(isValidDate('0202-01-01')).toBe(false)
    expect(isValidDate('20255-01-01')).toBe(false)
    expect(isValidDate('2026-02-31')).toBe(false)
    expect(isValidDate('2026-13-01')).toBe(false)
    expect(isValidDate('26/11/2026')).toBe(false)
    expect(isValidDate('')).toBe(false)
  })
})

describe('canCompareMonth', () => {
  it('só nos últimos 5 dias do mês, de qualquer tamanho', () => {
    expect(canCompareMonth('2026-12-02')).toBe(false)
    expect(canCompareMonth('2026-12-26')).toBe(false)
    expect(canCompareMonth('2026-12-27')).toBe(true)
    expect(canCompareMonth('2026-12-31')).toBe(true)
    expect(canCompareMonth('2026-11-25')).toBe(false)
    expect(canCompareMonth('2026-11-26')).toBe(true)
    expect(canCompareMonth('2027-02-23')).toBe(false)
    expect(canCompareMonth('2027-02-24')).toBe(true)
  })
})
