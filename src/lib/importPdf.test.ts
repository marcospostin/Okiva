import { describe, expect, it } from 'vitest'
import { toFileItems } from './importFile'
import { parsePdfText, piecesToLines } from './importPdf'

const T = '2026-12-09'

describe('PDF: texto da página em linhas', () => {
  it('junta pedaços da mesma altura e separa colunas', () => {
    const lines = piecesToLines([
      { str: 'R$ 31,50', x: 400, y: 700, w: 40, h: 10 },
      { str: '12 NOV', x: 20, y: 700, w: 30, h: 10 },
      { str: 'Uber', x: 80, y: 700.5, w: 20, h: 10 },
      { str: 'Trip', x: 102, y: 700, w: 18, h: 10 },
      { str: 'Fatura', x: 20, y: 750, w: 30, h: 10 },
    ])
    expect(lines).toEqual(['Fatura', '12 NOV  Uber Trip  R$ 31,50'])
  })
})

describe('PDF: linhas em lançamentos', () => {
  const fatura = [
    'Fatura do cartão',
    'Data de vencimento: 15/12/2026',
    'Total da fatura R$ 2.150,30',
    'Data  Descrição  Valor',
    '12 NOV  Uber Trip  R$ 31,50',
    '28 NOV  Netflix.com  55,90',
    '30 NOV  Amazon Prime US$ 3,99  R$ 19,90',
    '02 DEZ  Geladeira Parcela 4/10  210,00',
    '03 DEZ  Mercado Bom Preço  1.833,00',
    '05 DEZ  Pagamento recebido  -R$ 900,00',
    '06 DEZ  Estorno Loja X  − 45,00',
    'Pagamento mínimo  R$ 322,00',
    '07 DEZ  Linha estranha  sem valor',
  ]

  it('lê fatura: data sem ano pelo vencimento, valor, moeda de fora, total', () => {
    const p = parsePdfText(fatura, T)
    expect(p.source).toBe('card')
    expect(p.lines.map((l) => [l.date, l.name, l.amount])).toEqual([
      ['2026-11-12', 'Uber Trip', 31.5],
      ['2026-11-28', 'Netflix.com', 55.9],
      ['2026-11-30', 'Amazon Prime', 19.9],
      ['2026-12-02', 'Geladeira Parcela 4/10', 210],
      ['2026-12-03', 'Mercado Bom Preço', 1833],
      ['2026-12-05', 'Pagamento recebido', -900],
      ['2026-12-06', 'Estorno Loja X', -45],
    ])
    expect(p.bankBalance).toEqual({ amount: -2150.3, date: '2026-12-15' })
    expect(p.unread).toBe(1)
  })

  it('vira lançamentos com parcela, pagamento de fora e estorno', () => {
    const r = toFileItems(parsePdfText(fatura, T), 'card', T)
    expect(r.payments).toHaveLength(1)
    expect(r.items.find((i) => i.kind === 'refund')?.amount).toBe(45)
    expect(r.items.find((i) => i.installment)?.installment).toEqual({ number: 4, total: 10 })
    expect(r.items.filter((i) => i.kind === 'expense')).toHaveLength(5)
  })

  it('fatura de janeiro com compras de dezembro fica no ano anterior', () => {
    const p = parsePdfText(['Fatura', 'Vencimento 10 JAN 2027', '20 DEZ  Loja  10,00', '05/01  Outra  5,00'], T)
    expect(p.lines.map((l) => l.date)).toEqual(['2026-12-20', '2027-01-05'])
  })

  it('extrato com coluna de saldo usa o valor, não o saldo', () => {
    const p = parsePdfText(['Extrato da conta', 'Data  Histórico  Valor  Saldo', '01/12/2026  Saldo anterior  1.000,00', '02/12/2026  Pix enviado Maria  -50,00  950,00', '03/12/2026  Salário ACME  3.000,00  3.950,00'], T)
    expect(p.source).toBe('account')
    expect(p.lines.map((l) => [l.name, l.amount])).toEqual([
      ['Pix enviado Maria', -50],
      ['Salário ACME', 3000],
    ])
  })

  it('extrato com a data só no começo do dia', () => {
    const p = parsePdfText(['Extrato', 'Saldo do dia 100,00', '04 DEZ 2026  Total de saídas  - 80,00', 'Compra no débito  Padaria  - 30,00', 'Transferência enviada  João  - 50,00', 'Página 1 de 2'], T)
    expect(p.lines.map((l) => [l.date, l.name, l.amount])).toEqual([
      ['2026-12-04', 'Compra no débito Padaria', -30],
      ['2026-12-04', 'Transferência enviada João', -50],
    ])
  })

  it('valor sem ponto de milhar e D/C no fim', () => {
    const p = parsePdfText(['Extrato', '01/12/2026  Aluguel  1500,00 D', '02/12/2026  Reembolso  20,00 C'], T)
    expect(p.lines.map((l) => l.amount)).toEqual([-1500, 20])
  })

  it('extrato dividido em entradas e saídas, com valores sem sinal', () => {
    const p = parsePdfText(
      [
        'Extrato',
        '01 DE DEZEMBRO DE 2026 a 31 DE DEZEMBRO DE 2026  VALORES EM R$',
        'Saldo inicial  500,00',
        '03 DEZ 2026  Total de entradas  + 1.200,00',
        'Transferência recebida pelo Pix  Empresa Teste - 12.345.678/0001-  1.200,00',
        '90 - Banco Teste (0001) Agência: 1 Conta: 1234-5',
        'Total de saídas  - 70,00',
        'Compra no débito  Padaria Exemplo  20,00',
        'Transferência enviada pelo Pix  Loja Teste - 12.345.678/0001-90 -  50,00',
        '01 DE DEZEMBRO DE 2026 a 31 DE DEZEMBRO DE 2026  VALORES EM R$',
        'Compra no débito  Farmácia Exemplo  15,00',
        '05 DEZ 2026  Total de saídas  - 9,90',
        'Compra no débito  Café Teste  9,90',
      ],
      T,
    )
    expect(p.source).toBe('account')
    expect(p.unread).toBe(0)
    expect(p.lines.map((l) => [l.date, l.amount])).toEqual([
      ['2026-12-03', 1200],
      ['2026-12-03', -20],
      ['2026-12-03', -50],
      ['2026-12-03', -15],
      ['2026-12-05', -9.9],
    ])
  })

  it('fatura: IOF com data entra, final do cartão sai do nome, "Pagamento em" é pagamento', () => {
    const p = parsePdfText(
      [
        'FATURA 15 DEZ 2026',
        'Data de vencimento: 15 DEZ 2026',
        'IOF de compras internacionais  R$ 4,29',
        'Total a pagar  R$ 134,19',
        '22 NOV  •••• 1234  Loja Exterior  R$ 99,90',
        'USD 18.00 = BRL 99.90',
        '22 NOV  IOF de "Loja Exterior"  R$ 4,29',
        '25 NOV  •••• 1234  Curso Teste - Parcela 2/5  R$ 30,00',
        '20 NOV  Pagamento em 20 NOV  −R$ 500,00',
      ],
      T,
    )
    expect(p.lines.map((l) => l.name)).toEqual(['Loja Exterior', 'IOF de "Loja Exterior"', 'Curso Teste - Parcela 2/5', 'Pagamento em 20 NOV'])
    const r = toFileItems(p, 'card', T)
    expect(r.payments).toHaveLength(1)
    expect(r.items.map((i) => i.amount)).toEqual([99.9, 4.29, 30])
    expect(r.items[2].installment).toEqual({ number: 2, total: 5 })
    expect(r.total).toBe(134.19)
  })

  it('extrato com colunas Débito, Crédito e Saldo: usa o valor, não o saldo', () => {
    const p = parsePdfText(['Extrato de conta corrente', 'Data  Histórico  Débito  Crédito  Saldo', '02/12/2026  Mercado X  -50,00  950,00', '03/12/2026  Salário ACME  3.000,00  3.950,00'], T)
    expect(p.lines.map((l) => [l.name, l.amount])).toEqual([
      ['Mercado X', -50],
      ['Salário ACME', 3000],
    ])
  })

  it('extrato com colunas Débito e Crédito sem sinal: recusa em vez de adivinhar', () => {
    expect(() => parsePdfText(['Extrato', 'Data  Histórico  Débito  Crédito  Saldos', '02/12/2026  Mercado X  50,00  950,00', '03/12/2026  Salário ACME  3.000,00  3.950,00'], T)).toThrow(/entrada e o que é saída/)
  })

  it('lojas com nome de resumo (TotalPass, Limite Fitness) entram; resumo do banco não', () => {
    const p = parsePdfText(['Fatura do cartão', 'Data de vencimento: 15/12/2026', '05/11  TOTALPASS  99,90', '06/11  Limite Fitness  80,00', '07/11  Total Express  12,00', '08/11  Total da fatura  191,90', 'Limite disponível  R$ 2.000,00'], T)
    expect(p.lines.map((l) => l.name)).toEqual(['TOTALPASS', 'Limite Fitness', 'Total Express'])
  })

  it('fatura com uma compra e um estorno do mesmo valor não troca os dois', () => {
    const p = parsePdfText(['Fatura do cartão', 'Data de vencimento: 15/12/2026', '05/11  LOJA ABC  100,00', '08/11  ESTORNO LOJA ABC  -100,00'], T)
    const r = toFileItems(p, 'card', T)
    expect(r.items.map((i) => [i.name, i.kind])).toEqual([
      ['LOJA ABC', 'expense'],
      ['ESTORNO LOJA ABC', 'refund'],
    ])
  })

  it('pagamento sem sinal na fatura fica para a pessoa conferir', () => {
    const p = parsePdfText(['Fatura do cartão', 'Data de vencimento: 15/12/2026', '01/11  PAGAMENTO EFETUADO  900,00', '03/11  LOJA  100,00', '04/11  LOJA 2  50,00'], T)
    const r = toFileItems(p, 'card', T)
    expect(r.items.filter((i) => i.unsurePayment).map((i) => i.name)).toEqual(['PAGAMENTO EFETUADO'])
  })
})
