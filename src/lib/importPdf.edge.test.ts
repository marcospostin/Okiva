/**
 * Casos de borda da leitura de PDF com texto (dados inventados). Os casos básicos estão em importPdf.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { parsePdfText, piecesToLines } from './importPdf'

const T = '2026-12-09'
const fatura = (...rows: string[]) => ['Fatura do cartão', 'Data de vencimento: 15/12/2026', ...rows]
const names = (lines: string[], today = T) => parsePdfText(lines, today).lines.map((l) => l.name)

describe('PDF: pedaços em linhas', () => {
  it('ignora pedaços vazios, junta pedaços grudados e põe espaço simples em vão pequeno', () => {
    expect(
      piecesToLines([
        { str: '  ', x: 0, y: 500, w: 5, h: 10 },
        { str: 'Pada', x: 10, y: 500, w: 20, h: 10 },
        { str: 'ria', x: 30, y: 500, w: 15, h: 10 },
        { str: 'Centro', x: 47, y: 500, w: 30, h: 10 },
      ]),
    ).toEqual(['Padaria Centro'])
  })
  it('linhas de cima para baixo, mesmo fora de ordem', () => {
    const p = (str: string, y: number) => ({ str, x: 10, y, w: 20, h: 10 })
    expect(piecesToLines([p('c', 100), p('a', 300), p('b', 200)])).toEqual(['a', 'b', 'c'])
  })
})

describe('PDF: datas', () => {
  it('extrato sem vencimento: data sem ano usa hoje e volta um ano na virada', () => {
    const p = parsePdfText(['Extrato', 'Saldo  100,00', '28/12  Padaria  -10,00', '03/01  Mercado  -20,00'], '2027-01-05')
    expect(p.lines.map((l) => l.date)).toEqual(['2026-12-28', '2027-01-03'])
  })
  it('vencimento em janeiro escrito com barras', () => {
    const p = parsePdfText(['Fatura do cartão', 'Vencimento: 10/01/2027', '28/12  Loja  10,00'], T)
    expect(p.lines[0].date).toBe('2026-12-28')
    expect(p.source).toBe('card')
  })
  it('ano com dois dígitos e mês por extenso com "de"', () => {
    const p = parsePdfText(['Extrato', 'Saldo  1,00', '05/11/26  Loja A  -1,00', '12 de nov. de 2026  Loja B  -2,00'], T)
    expect(p.lines.map((l) => l.date)).toEqual(['2026-11-05', '2026-11-12'])
  })
  it('cabeçalho de período com "até" ou barras não vira lançamento', () => {
    const p = parsePdfText(['Extrato', 'Saldo  1,00', '01/11/2026 a 30/11/2026  Saldo 1.000,00', '01/11 até 30/11  10,00', '02/11/2026  Café  -5,00'], T)
    expect(p.lines.map((l) => l.name)).toEqual(['Café'])
  })
})

describe('PDF: sinal do valor', () => {
  it('seções "Créditos" e "Débitos" dão o sinal dos valores sem sinal', () => {
    const p = parsePdfText(['Extrato', 'Saldo  1,00', 'Créditos', '01/12/2026  Pix recebido  100,00', 'Débitos', '02/12/2026  Mercado  30,00'], T)
    expect(p.lines.map((l) => l.amount)).toEqual([100, -30])
  })
  it('traço solto antes da coluna do valor não é sinal de menos', () => {
    const p = parsePdfText(fatura('05/11  Padaria - Centro -  30,00', '06/11  Loja  20,00'), T)
    expect(p.lines.map((l) => [l.name, l.amount])).toEqual([['Padaria - Centro', 30], ['Loja', 20]])
  })
  it('traço grudado no valor é sinal de menos', () => {
    expect(parsePdfText(fatura('05/11  Estorno Loja  -30,00'), T).lines[0].amount).toBe(-30)
  })
  it('colunas Débito e Crédito com valores com sinal: lê normalmente', () => {
    const p = parsePdfText(['Extrato', 'Data  Histórico  Débito  Crédito', '02/12/2026  Mercado  -50,00', '03/12/2026  Salário  +3.000,00'], T)
    expect(p.lines.map((l) => l.amount)).toEqual([-50, 3000])
  })
})

describe('PDF: o que entra e o que fica de fora', () => {
  it('valor em euro é ignorado e o valor em reais é usado', () => {
    const p = parsePdfText(fatura('10/11  Hotel Paris  EUR 50,00  R$ 300,00', '11/11  Loja Londres  £ 10,00  R$ 70,00'), T)
    expect(p.lines.map((l) => [l.name, l.amount])).toEqual([['Hotel Paris', 300], ['Loja Londres', 70]])
  })
  it('"final 1234" sai do nome', () => {
    expect(names(fatura('10/11  final 1234  Livraria Teste  45,00'))).toEqual(['Livraria Teste'])
  })
  it('fatura: linha sem data não herda a data de cima; extrato herda', () => {
    expect(names(fatura('05/11  LOJA  10,00', 'OUTRA LOJA  20,00'))).toEqual(['LOJA'])
    expect(names(['Extrato', 'Saldo  1,00', '05/11/2026  Padaria  -10,00', 'Farmácia  -20,00'])).toEqual(['Padaria', 'Farmácia'])
  })
  it('extrato: linha sem data com nome curto demais não vira lançamento', () => {
    expect(names(['Extrato', 'Saldo  1,00', '05/11/2026  Padaria  -10,00', 'AB  -20,00'])).toEqual(['Padaria'])
  })
  it('IOF, juros e encargos sem data são resumo; com data entram', () => {
    expect(names(fatura('Juros  12,00', 'Encargos  3,00', 'IOF  1,00', '10/11  Juros do rotativo  12,00'))).toEqual(['Juros do rotativo'])
  })
  it('linha com data e texto sem valor conta como não lida; "Página 1 de 2" não', () => {
    const p = parsePdfText(fatura('05/11  Loja sem valor', 'Página 1 de 2', '06/11  Loja  10,00'), T)
    expect(p.unread).toBe(1)
    expect(p.lines).toHaveLength(1)
  })
  it('valor zero não vira lançamento', () => {
    expect(names(fatura('05/11  Brinde  0,00', '06/11  Loja  10,00'))).toEqual(['Loja'])
  })
  it('lê "Valor total da fatura" como o total do banco', () => {
    expect(parsePdfText(['Fatura do cartão', 'Vencimento: 15/12/2026', 'Valor total da fatura: R$ 1.000,00', '05/11  Loja  1.000,00'], T).bankBalance).toEqual({ amount: -1000, date: '2026-12-15' })
  })
  it('PDF que não diz se é fatura ou extrato fica sem origem', () => {
    expect(parsePdfText(['Comprovante', '05/11/2026  Loja  10,00'], T).source).toBeNull()
  })
  it('extrato que fala de "fatura do cartão" (pagamento) continua extrato só se não tiver vencimento', () => {
    const p = parsePdfText(['Extrato', 'Saldo  1,00', '05/11/2026  Pagamento fatura do cartão  -500,00'], T)
    expect(p.source).toBeNull()
    expect(p.lines[0].amount).toBe(-500)
  })
})
