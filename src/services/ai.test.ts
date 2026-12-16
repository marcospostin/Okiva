/** Parcela escrita no nome da compra (dados inventados). */
import { describe, expect, it } from 'vitest'
import { detectInstallment } from './ai'

describe('parcela no nome da compra', () => {
  it('formatos dos bancos: PARC 04/10, Parcela 2/5, 3 DE 10, 03/10 no fim', () => {
    expect(detectInstallment('GELADEIRA PARC 04/10')).toEqual({ name: 'Geladeira', installment: { number: 4, total: 10 } })
    expect(detectInstallment('Curso Teste - Parcela 2/5')).toEqual({ name: 'Curso Teste', installment: { number: 2, total: 5 } })
    expect(detectInstallment('LOJA X 3 DE 10')).toEqual({ name: 'Loja x', installment: { number: 3, total: 10 } })
    expect(detectInstallment('Loja Y 03/10')).toEqual({ name: 'Loja Y', installment: { number: 3, total: 10 } })
    expect(detectInstallment('TV PARC.02/03')?.installment).toEqual({ number: 2, total: 3 })
    expect(detectInstallment('TV PARCELA 2 DE 5')?.installment).toEqual({ number: 2, total: 5 })
  })
  it('limites: de 2 a 48 parcelas, e parcela nunca passa do total', () => {
    expect(detectInstallment('A PARC 01/48')?.installment).toEqual({ number: 1, total: 48 })
    expect(detectInstallment('A PARC 48/48')?.installment).toEqual({ number: 48, total: 48 })
    expect(detectInstallment('A PARC 01/49')).toBeNull()
    expect(detectInstallment('A PARC 1/1')).toBeNull()
    expect(detectInstallment('A PARC 00/10')).toBeNull()
    expect(detectInstallment('A PARC 11/10')).toBeNull()
  })
  it('sem parcela: nome comum, número curto no fim e data que não pode ser parcela', () => {
    expect(detectInstallment('NETFLIX.COM')).toBeNull()
    expect(detectInstallment('LOJA 3/10')).toBeNull()
    expect(detectInstallment('COMPRA 15/12')).toBeNull()
  })
  it('nome só com a parcela mantém o texto original', () => {
    expect(detectInstallment('PARC 02/03')).toEqual({ name: 'PARC 02/03', installment: { number: 2, total: 3 } })
  })
})
