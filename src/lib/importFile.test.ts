import { describe, expect, it } from 'vitest'
import type { Transaction } from '../types'
import { cleanName, dateOrder, decodeText, parseAmount, parseCsv, parseDate, parseOfx, readCsvTable, sampleOfx, toFileItems } from './importFile'
import { categoryGuesser, isOwnName, matchItems, renamer, ruleKey } from './importMatch'
import { accountEffect, balanceEffect } from './ledger'

const T = '2026-12-03'
const ofx = (tag: string, rows: string) => `OFXHEADER:100\n<OFX><${tag}><BANKTRANLIST>${rows}</BANKTRANLIST></${tag}></OFX>`
const row = (d: string, v: string, id: string, memo: string) => `<STMTTRN>\n<TRNTYPE>OTHER\n<DTPOSTED>${d}000000[-3:BRT]\n<TRNAMT>${v}\n<FITID>${id}\n<MEMO>${memo}\n`
const csv = (text: string, target: 'card' | 'account') => {
  const t = readCsvTable(text)
  return toFileItems(parseCsv(t, t.guess!, T), target, T)
}
const asTx = (it: { name: string; amount: number; date: string; kind?: string; externalId?: string }, patch: Partial<Transaction> = {}): Transaction => ({
  id: Math.random().toString(), name: it.name, category: null, method: { type: 'pix' }, accountId: 'a', date: it.date, amount: it.amount, source: 'fatura',
  kind: (it.kind as Transaction['kind']) ?? 'expense', externalId: it.externalId, ...patch,
})

describe('números e datas', () => {
  it('lê valores brasileiros e americanos', () => {
    const cases: [string, number | null][] = [['R$ 1.234,56', 1234.56], ['-1234.56', -1234.56], ['1,234.56', 1234.56], ['(50,00)', -50], ['50,00-', -50], ['50,00 D', -50], ['50,00 C', 50], ['1.234', 1234], ['0.500', 0.5], ['12,5', 12.5], ['- R$ 10,00', -10], ['1.234.567', 1234567], ['abc', null], ['', null]]
    for (const [s, n] of cases) expect(parseAmount(s), s).toBe(n)
  })
  it('lê datas', () => {
    expect(parseDate('03/12/2026', 'dmy', T)).toBe('2026-12-03')
    expect(parseDate('20261203120000[-3:BRT]', 'dmy', T)).toBe('2026-12-03')
    expect(parseDate('2026-12-03 10:00', 'dmy', T)).toBe('2026-12-03')
    expect(parseDate('30/11', 'dmy', T)).toBe('2026-11-30')
    expect(parseDate('31/02/2026', 'dmy', T)).toBeNull()
    expect(dateOrder(['11/30/2026'])).toBe('mdy')
  })
  it('lê acentos em UTF-8 e Windows-1252', () => {
    expect(decodeText(new TextEncoder().encode('Cartão'))).toBe('Cartão')
    expect(decodeText(new Uint8Array([67, 97, 114, 116, 227, 111]))).toBe('Cartão')
  })
})

describe('nomes', () => {
  it('tira documento, banco e conta da outra pessoa', () => {
    const n = (s: string) => cleanName(s).name
    expect(n('Transferência enviada pelo Pix - Fulana da Silva - •••.123.456-•• - MERCADO PAGO IP LTDA. (0323) Agência: 1 Conta: 123-4')).toBe('Fulana da Silva')
    expect(n('Transferência Recebida - 12.345.678 FULANO - 12.345.678/0001-90 - MAX IP (0001) Agência: 1 Conta: 9-9')).toBe('FULANO')
    expect(n('Compra no débito - PADARIA - CENTRO')).toBe('PADARIA - CENTRO')
    expect(n('Pagamento de fatura')).toBe('Pagamento de fatura')
    expect(n('Transferência enviada pelo Pix - 123.456.789-09')).not.toContain('123')
    expect(n('')).toBe('Sem descrição')
  })
  it('o banco da outra pessoa não vira loja variada nem assinatura', () => {
    const f = parseOfx(ofx('BANKMSGSRSV1', row('20261201', '-10', 'x1', 'Transferência enviada pelo Pix - Loja Boa - 12.345.678/0001-90 - MAX IP (1) Agência: 1')), T)
    expect(toFileItems(f, 'account', T).items[0]).toMatchObject({ name: 'Loja Boa', subscription: false, kind: 'expense' })
  })
  it('tira o código de quem cobrou e o número solto do fim, nunca palavras', () => {
    const n = (s: string) => cleanName(s).name
    expect(n('IFD*IFOOD CLUB')).toBe('IFOOD CLUB')
    expect(n('PAG*JoseDaSilva')).toBe('JoseDaSilva')
    expect(n('MP *LOJINHA')).toBe('LOJINHA')
    expect(n('EBN *SPOTIFY')).toBe('SPOTIFY')
    expect(n('POSTO SHELL 004512')).toBe('POSTO SHELL')
    // Marca com asterisco que não é intermediária fica como está
    expect(n('UBER *TRIP')).toBe('UBER *TRIP')
    expect(n('AMAZONMKTPLC*PEDIDO')).toBe('AMAZONMKTPLC*PEDIDO')
    // Só número: não some
    expect(n('IFD*123456')).toBe('123456')
    expect(n('LOJA 2025')).toBe('LOJA')
    expect(n('AB 12345')).toBe('AB 12345')
  })
  it('guarda o nome do banco (sem documento) só quando limpou algo', () => {
    const items = (rows: string, tag = 'CREDITCARDMSGSRSV1', to: 'card' | 'account' = 'card') => toFileItems(parseOfx(ofx(tag, rows), T), to, T).items
    const card = items(row('20261201', '-30', 'c1', 'IFD*RESTAURANTE BOM') + row('20261201', '-10', 'c2', 'PADARIA') + row('20261201', '-210', 'c3', 'GELADEIRA PARC 04/10'))
    expect(card.map((i) => [i.name, i.bankName])).toEqual([['RESTAURANTE BOM', 'IFD*RESTAURANTE BOM'], ['PADARIA', undefined], ['Geladeira', 'GELADEIRA PARC 04/10']])
    const pix = items(row('20261201', '-10', 'p1', 'Transferência enviada pelo Pix - Fulana - •••.123.456-•• - BANCO X (1) Agência: 1 Conta: 2-3'), 'BANKMSGSRSV1', 'account')[0]
    expect(pix.bankName).toBe('Transferência enviada pelo Pix - Fulana')
    expect(cleanName('Transferência Recebida - 12.345.678 FULANO - 12.345.678/0001-90 - MAX IP (0001)').about).toBe('Transferência Recebida - FULANO')
  })
  it('loja conhecida pelo código do banco', () => {
    const guess = categoryGuesser({ transactions: [], categoryRules: [{ id: 'r', pattern: 'ifd*restaurante bom', category: 'lazer' }], customCategories: [{ id: 'alimentacao', label: 'Alimentação', color: '#000' }, { id: 'lazer', label: 'Lazer', color: '#000' }] as never })
    expect(guess('RESTAURANTE X', 'IFD*RESTAURANTE X')).toMatchObject({ category: 'alimentacao', certainty: 'suggestion' })
    // Regra antiga, feita com o nome do banco, continua valendo
    expect(guess('RESTAURANTE BOM', 'IFD*RESTAURANTE BOM')).toMatchObject({ category: 'lazer', certainty: 'sure' })
  })
})

describe('OFX', () => {
  it('lê SGML sem tags fechadas e XML', () => {
    const a = parseOfx(ofx('BANKMSGSRSV1', row('20261201', '-10.50', 'x1', 'Caf&amp;eacute')), T)
    expect(a.source).toBe('account')
    expect(a.lines[0]).toMatchObject({ date: '2026-12-01', amount: -10.5, bankId: 'x1' })
    const b = parseOfx('<OFX><CCSTMTRS><STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>20261130</DTPOSTED><TRNAMT>-5,00</TRNAMT><FITID>1</FITID><NAME>Loja</NAME></STMTTRN></CCSTMTRS></OFX>', T)
    expect(b).toMatchObject({ source: 'card', lines: [{ amount: -5, name: 'Loja' }] })
  })
  it('recusa arquivo de cartão em conta, vazio e que não é OFX', () => {
    const card = parseOfx(ofx('CREDITCARDMSGSRSV1', row('20261201', '-1', '1', 'a')), T)
    expect(() => toFileItems(card, 'account', T)).toThrow('de um cartão')
    expect(() => toFileItems({ ...card, lines: [] }, 'card', T)).toThrow('Não encontramos')
    expect(() => parseOfx('oi', T)).toThrow()
  })
  it('fatura: pagamento fica de fora, estorno entra e desconta do total, parcela reconhecida', async () => {
    const r = toFileItems(parseOfx(decodeText(await sampleOfx('card', new Date(2026, 11, 3)).arrayBuffer()), T), 'card', T)
    expect(r.payments.map((c) => c.name)).toEqual(['PAGAMENTO RECEBIDO'])
    expect(r.items.filter((i) => i.kind === 'refund')).toMatchObject([{ name: 'ESTORNO LOJA TESTE', amount: 45 }])
    expect(r.total).toBe(Math.round((r.items.reduce((s, i) => s + i.amount, 0) - 90) * 100) / 100)
    expect(r.items.find((i) => i.installment)?.installment).toEqual({ number: 4, total: 10 })
  })
  it('extrato: tipos de lançamento', async () => {
    const r = toFileItems(parseOfx(decodeText(await sampleOfx('account', new Date(2026, 11, 3)).arrayBuffer()), T), 'account', T)
    const of = (n: string) => r.items.find((i) => i.name.startsWith(n))!
    expect(of('SALARIO')).toMatchObject({ kind: 'income', category: 'receita_salario' })
    expect(of('RENDIMENTO').category).toBe('receita_rendimentos')
    expect(of('PAGAMENTO').kind).toBe('invoice_payment')
    expect(of('APLICACAO').ownTransfer).toBe(true)
  })
  it('parcela com a data da compra vai para o mês em que caiu', () => {
    const rows = row('20260815', '-210', '1', 'GELADEIRA PARC 04/10') + row('20261120', '-10', '2', 'CAFE')
    expect(toFileItems(parseOfx(ofx('CREDITCARDMSGSRSV1', rows), T), 'card', T).items[0].date).toBe('2026-11-15')
  })
})

describe('CSV', () => {
  it('fatura com compra positiva (estilo date,title,amount)', () => {
    const r = csv('date,title,amount\n2026-11-30,"Loja, A",50.00\n2026-11-29,Mercado,20.00\n2026-11-28,Pagamento recebido,-500.00', 'card')
    expect(r.items.map((i) => [i.name, i.amount])).toEqual([['Loja, A', 50], ['Mercado', 20]])
    expect(r.total).toBe(70)
  })
  it('extrato com preâmbulo, ponto e vírgula, saldo e histórico', () => {
    const r = csv('Extrato Conta Corrente\nConta ;123\nPeríodo ;01/11/2026 a 30/11/2026\n\nData Lançamento;Histórico;Descrição;Valor;Saldo\n30/11/2026;Pix enviado;Fulano;-1.020,00;10,00\n29/11/2026;Pagamento fatura;Banco;-99,90;1.030,00\n28/11/2026;Saldo do dia;;0,00;1.129,90', 'account')
    expect(r.items).toMatchObject([{ name: 'Fulano', amount: 1020, kind: 'expense' }, { kind: 'invoice_payment', amount: 99.9 }])
  })
  it('colunas de crédito e débito separadas, e coluna de parcela', () => {
    expect(csv('Data;Histórico;Crédito;Débito;Saldo\n01/12/2026;Salário;5.000,00;;5.000,00\n02/12/2026;Luz;;100,00;4.900,00', 'account').items).toMatchObject([{ kind: 'income', amount: 5000 }, { kind: 'expense', amount: 100 }])
    const c = csv('Data de Compra;Final do Cartão;Categoria;Descrição;Parcela;Valor (em US$);Cotação (em R$);Valor (em R$)\n10/11/2026;1234;Casa;Sofá;2/6;0;0;300,00\n11/11/2026;1234;Casa;Copo;Única;0;0;10,00', 'card')
    expect(c.items).toMatchObject([{ name: 'Sofá', amount: 300, installment: { number: 2, total: 6 } }, { amount: 10 }])
  })
  it('sem cabeçalho conhecido pede as colunas', () => {
    expect(readCsvTable('foo;bar;baz\n01/12/2026;Loja;-10,00').guess).toBeNull()
  })
})

describe('repetidos', () => {
  const rows = row('20261201', '-8', '1', 'CAFE') + row('20261201', '-8', '2', 'CAFE') + row('20261202', '-30', '3', 'UBER')
  const items = toFileItems(parseOfx(ofx('BANKMSGSRSV1', rows), T), 'account', T).items
  const statuses = (txs: Transaction[]) => matchItems(items, txs, { accountId: 'a' }).map((m) => m.status)
  it('mesmo arquivo de novo: tudo repetido, mesmo com nome e data editados', () => {
    expect(statuses(items.map((i) => asTx(i, { name: 'Outro', date: '2026-11-01' })))).toEqual(['imported', 'imported', 'imported'])
  })
  it('dois cafés iguais continuam dois', () => {
    expect(statuses([])).toEqual(['new', 'new', 'new'])
    expect(statuses([asTx(items[0])])).toEqual(['imported', 'new', 'new'])
    expect(statuses([asTx({ ...items[0], externalId: undefined })])).toEqual(['imported', 'new', 'new'])
  })
  it('lançado à mão perto da data só avisa; longe, outra conta ou sentido não', () => {
    const uber = { ...items[2], externalId: undefined }
    expect(statuses([asTx(uber, { source: 'manual', date: '2026-12-01' })])[2]).toBe('similar')
    expect(statuses([asTx(uber, { source: 'manual', date: '2026-11-20' })])[2]).toBe('new')
    expect(statuses([asTx(uber, { accountId: 'b' })])[2]).toBe('new')
    expect(statuses([asTx(uber, { kind: 'income' })])[2]).toBe('new')
  })
  it('É o mesmo: recorrente uns dias depois, várias opções, já ligado não volta', () => {
    const uber = { ...items[2], externalId: undefined }
    const rec = asTx(uber, { source: 'manual', date: '2026-11-26', recurrenceId: 'r' })
    expect(statuses([rec])[2]).toBe('similar')
    expect(statuses([asTx(uber, { source: 'manual', date: '2026-11-26' })])[2]).toBe('new')
    const two = matchItems(items, [asTx(uber, { source: 'manual', date: '2026-12-01' }), asTx(uber, { source: 'manual', date: '2026-12-03' })], { accountId: 'a' })[2]
    expect(two.options?.length).toBe(2)
    expect(two.tx?.date).toBe('2026-12-01')
    expect(statuses([asTx(uber, { source: 'manual', date: '2026-12-01', externalId: 'outro' })])[2]).toBe('new')
  })
  it('conta que muda de valor: só com o mesmo nome, e avisa que o valor é outro', () => {
    const luz = toFileItems(parseOfx(ofx('BANKMSGSRSV1', row('20261205', '-131.40', '9', 'ENEL ENERGIA SP')), T), 'account', T).items
    const mine = (name: string, amount: number) => asTx({ name, amount, date: '2026-12-02' }, { source: 'manual', recurrenceId: 'r' })
    expect(matchItems(luz, [mine('Enel', 118.9)], { accountId: 'a' })[0]).toMatchObject({ status: 'similar', amountDiffers: true })
    expect(matchItems(luz, [mine('Luz', 118.9)], { accountId: 'a' })[0].status).toBe('new')
    expect(matchItems(luz, [mine('Enel', 400)], { accountId: 'a' })[0].status).toBe('new')
    expect(matchItems(luz, [mine('Pagamento Pix', 118.9)], { accountId: 'a' })[0].status).toBe('new')
  })
  it('transferência que já está no Okiva (da outra conta) é reconhecida, no sentido certo', () => {
    const out = toFileItems(parseOfx(ofx('BANKMSGSRSV1', row('20261203', '-200', 'z', 'APLICACAO CAIXINHA')), T), 'account', T).items
    const tr = (patch: Partial<Transaction>) => asTx({ name: 'Caixinha', amount: 200, date: '2026-12-02', kind: 'transfer' }, { accountId: 'a', transferAccountId: 'b', externalId: 'outro', ...patch })
    expect(matchItems(out, [tr({})], { accountId: 'a' })[0].status).toBe('imported')
    expect(matchItems(out, [tr({ accountId: 'b', transferAccountId: 'a' })], { accountId: 'a' })[0].status).toBe('new')
    expect(matchItems(out, [tr({ date: '2026-11-20' })], { accountId: 'a' })[0].status).toBe('new')
  })
  it('Pix com o próprio nome', () => {
    expect(isOwnName('Fulano de Tal Souza', 'Fulano Souza')).toBe(true)
    expect(isOwnName('FULANO SOUZA', 'Fulano de Tal Souza')).toBe(true)
    expect(isOwnName('Fulano Pereira', 'Fulano Souza')).toBe(false)
    expect(isOwnName('Fulano Souza', 'Fulano')).toBe(false)
    expect(isOwnName('Fulanos Souzas', 'Fulano Souza')).toBe(false)
  })
  it('CSV e OFX do mesmo período não duplicam, nem FITID repetido some', () => {
    const c = csv('Data;Descrição;Valor\n01/12/2026;Café;-8,00\n01/12/2026;Café;-8,00', 'account').items
    expect(matchItems(c, items.map((i) => asTx(i)), { accountId: 'a' }).map((m) => m.status)).toEqual(['imported', 'imported'])
    const same = toFileItems(parseOfx(ofx('BANKMSGSRSV1', row('20261201', '-8', '0', 'A') + row('20261201', '-8', '0', 'B')), T), 'account', T).items
    expect(new Set(same.map((i) => i.externalId)).size).toBe(2)
  })
  it('parcela que o Okiva já lançou é reconhecida', () => {
    const it = toFileItems(parseOfx(ofx('CREDITCARDMSGSRSV1', row('20261130', '-210', '9', 'GELADEIRA PARC 05/10')), T), 'card', T).items
    const t = asTx({ name: 'Geladeira', amount: 210, date: '2026-11-25' }, { method: { type: 'card', cardId: 'c' }, accountId: undefined, installment: { group: 'g', number: 5, total: 10 } })
    expect(matchItems(it, [t], { cardId: 'c' })[0].status).toBe('imported')
    expect(matchItems(it, [{ ...t, installment: { group: 'g', number: 4, total: 10 } }], { cardId: 'c' })[0].status).toBe('new')
  })
})

describe('categorias', () => {
  const cats = ['outros', 'alimentacao', 'assinaturas', 'transporte'].map((id) => ({ id, label: id, color: '#fff' }))
  const guess = (transactions: Transaction[] = [], categoryRules: { id: string; pattern: string; category: string | null; renameTo?: string }[] = []) =>
    categoryGuesser({ transactions, categoryRules, customCategories: cats })
  const spent = (name: string, category: string) => asTx({ name, amount: 1, date: T }, { category })
  it('loja variada nunca vem preenchida, nem com regra; a regra vira atalho', () => {
    const g = guess([spent('Mercado Livre', 'alimentacao')], [{ id: '1', pattern: 'mercadolivre*x', category: 'outros' }])
    expect(g('MERCADOLIVRE*X')).toEqual({ category: null, certainty: 'mixed', options: ['outros', 'alimentacao'] })
    for (const n of ['AMAZON MARKETPLACE', 'PAG*JOAO', 'Shopee', 'MP *LOJA']) expect(g(n).certainty, n).toBe('mixed')
  })
  it('Amazon Prime é assinatura', () => expect(guess()('AMAZON PRIME')).toMatchObject({ category: 'assinaturas', certainty: 'suggestion' }))
  it('regra é certeza, histórico é sugestão, duas categorias vira variada', () => {
    expect(guess([], [{ id: '1', pattern: 'padaria z', category: 'outros' }])('Padaria Z')).toMatchObject({ category: 'outros', certainty: 'sure' })
    expect(guess([spent('Loja Z', 'outros')])('LOJA Z')).toMatchObject({ category: 'outros', certainty: 'suggestion' })
    expect(guess([spent('Loja Z', 'outros'), spent('Loja Z', 'alimentacao')])('LOJA Z').certainty).toBe('mixed')
    expect(guess()('XYZ 123').certainty).toBe('none')
  })
  it('chave da regra ignora códigos e números longos, mas guarda números curtos', () => {
    expect(ruleKey('UBER *TRIP 1234')).toBe('uber *trip')
    expect(ruleKey('UBER *TRIP 5678')).toBe('uber *trip')
    expect(ruleKey('Padaria São José #0012')).toBe('padaria sao jose')
    expect(ruleKey('GELADEIRA PARC 04/10')).toBe('geladeira parc')
    expect(ruleKey('99 APP')).toBe('99 app')
    expect(ruleKey('Loja - 123456')).toBe('loja')
    // Sobra pouco nome: vale o nome inteiro
    expect(ruleKey('XP 12345')).toBe('xp 12345')
  })
  it('regra sem números vale para o mesmo nome com outro código; regra antiga com número continua valendo', () => {
    const g = guess([], [{ id: '1', pattern: ruleKey('UBER *TRIP 1234'), category: 'transporte' }, { id: '2', pattern: 'cafe 2024', category: 'alimentacao' }])
    expect(g('UBER *TRIP 9876')).toMatchObject({ category: 'transporte', certainty: 'sure' })
    expect(g('Cafe 2024')).toMatchObject({ category: 'alimentacao', certainty: 'sure' })
    // Histórico com a categoria antiga não apaga a regra; loja variada continua sem
    const h = guess([spent('UBER TRIP', 'transporte'), spent('UBER TRIP', 'outros')], [{ id: '1', pattern: 'uber trip', category: 'outros' }, { id: '2', pattern: 'amazon br', category: 'outros' }])
    expect(h('UBER TRIP 4321')).toMatchObject({ category: 'outros', certainty: 'sure' })
    expect(h('AMAZON BR').certainty).toBe('mixed')
  })
  it('regra só de nome não classifica; renomear acha pelo nome sem números ou pelo nome do banco', () => {
    const rules = [
      { id: '1', pattern: 'uber trip', category: null, renameTo: 'Uber' },
      { id: '4', pattern: 'loja qualquer', category: null, renameTo: 'Loja' },
      { id: '2', pattern: 'amazon marketplace', category: null, renameTo: 'Amazon' },
      { id: '3', pattern: 'padaria x', category: 'alimentacao' },
    ]
    const rename = renamer(rules)
    expect(rename('UBER TRIP 5555')).toBe('Uber')
    expect(rename('Outro nome', 'AMAZON MARKETPLACE')).toBe('Amazon')
    expect(rename('PADARIA X')).toBeUndefined()
    expect(guess([], rules)('LOJA QUALQUER').certainty).toBe('none')
    // Loja variada pode ser renomeada, mas continua sem categoria automática
    expect(guess([], rules)('AMAZON MARKETPLACE').certainty).toBe('mixed')
  })
})

describe('saldo com o banco', () => {
  const ledger = (amt: string, d = '') => `<LEDGERBAL>\n<BALAMT>${amt}\n${d ? `<DTASOF>${d}000000[-3:BRT]\n` : ''}</LEDGERBAL>`
  it('extrato: lê o saldo e o dia; sem dia, vale o último lançamento; sem saldo, nada', () => {
    const rows = row('20261201', '-10,00', 'A', 'CAFE') + row('20261202', '50.00', 'B', 'PIX')
    const withDay = `OFXHEADER:100\n<OFX><STMTRS><BANKTRANLIST>${rows}</BANKTRANLIST>${ledger('1234.56', '20261202')}</STMTRS></OFX>`
    expect(parseOfx(withDay, T).bankBalance).toEqual({ amount: 1234.56, date: '2026-12-02' })
    const noDay = `OFXHEADER:100\n<OFX><STMTRS><BANKTRANLIST>${rows}</BANKTRANLIST>${ledger('-5.00')}</STMTRS></OFX>`
    expect(parseOfx(noDay, T).bankBalance).toEqual({ amount: -5, date: '2026-12-02' })
    expect(parseOfx(ofx('STMTRS', rows), T).bankBalance).toBeUndefined()
    // O saldo não vira lançamento
    expect(parseOfx(withDay, T).lines).toHaveLength(2)
  })
  it('fatura: soma das compras separada da soma com estornos', async () => {
    const f = await sampleOfx('card', new Date(2026, 11, 3)).text()
    const r = toFileItems(parseOfx(f, T), 'card', T)
    expect(Math.abs(r.bankBalance!.amount)).toBe(r.purchases)
    expect(r.total).toBe(Math.round((r.purchases! - 45) * 100) / 100)
  })
  it('exemplo do extrato leva o saldo que a tela mandar', async () => {
    const f = await sampleOfx('account', new Date(2026, 11, 3), 999.9).text()
    expect(toFileItems(parseOfx(f, T), 'account', T).bankBalance).toEqual({ amount: 999.9, date: '2026-12-02' })
    expect(parseOfx(await sampleOfx('account', new Date(2026, 11, 3)).text(), T).bankBalance).toBeUndefined()
  })
  it('lançamento que já estava no saldo fica fora do saldo', () => {
    const t = asTx({ name: 'CAFE', amount: 10, date: '2026-12-01' })
    expect(accountEffect(t, 'a', 'a', T)).toBe(-10)
    expect(accountEffect({ ...t, alreadyInBalance: true }, 'a', 'a', T)).toBe(0)
    expect(balanceEffect({ ...t, alreadyInBalance: true }, T)).toBe(0)
  })
})
