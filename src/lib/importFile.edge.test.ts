/**
 * Casos de borda da leitura de OFX e CSV (dados inventados), para que erros já corrigidos não voltem.
 * Os casos básicos estão em importFile.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { cleanName, dateOrder, MAX_LINES, parseAmount, parseCsv, parseDate, parseOfx, readCsvTable, SUMMARY_LINE, toFileItems, type ParsedFile, type RawLine } from './importFile'

const T = '2026-12-03'
const ofx = (tag: string, rows: string) => `OFXHEADER:100\n<OFX><${tag}><BANKTRANLIST>${rows}</BANKTRANLIST></${tag}></OFX>`
const row = (d: string, v: string, id: string, memo: string, extra = '') => `<STMTTRN>\n<TRNTYPE>OTHER\n<DTPOSTED>${d}000000[-3:BRT]\n<TRNAMT>${v}\n<FITID>${id}\n<MEMO>${memo}\n${extra}`
const table = (text: string) => readCsvTable(text)
const parsed = (text: string) => {
  const t = table(text)
  return parseCsv(t, t.guess!, T)
}
const file = (lines: RawLine[], source: ParsedFile['source'] = null): ParsedFile => ({ source, lines, unread: 0 })
const line = (name: string, amount: number, date = '2026-11-20', extra: Partial<RawLine> = {}): RawLine => ({ date, name, amount, ...extra })

describe('valores: formatos que os bancos usam', () => {
  it('sinal de menos tipográfico, mais explícito e espaço não separável', () => {
    expect(parseAmount('−50,00')).toBe(-50)
    expect(parseAmount('–1.234,56')).toBe(-1234.56)
    expect(parseAmount('+50,00')).toBe(50)
    expect(parseAmount('R$ 1.234,56')).toBe(1234.56)
    expect(parseAmount('-R$ 1.234,56')).toBe(-1234.56)
  })
  it('parênteses e D grudado no valor são saída', () => {
    expect(parseAmount('(1.234,56)')).toBe(-1234.56)
    expect(parseAmount('10,00D')).toBe(-10)
    expect(parseAmount('10,00c')).toBe(10)
  })
  it('milhar com vírgula no padrão americano e casas decimais quebradas', () => {
    expect(parseAmount('1,234,567.89')).toBe(1234567.89)
    expect(parseAmount('1.234,5')).toBe(1234.5)
    expect(parseAmount('12.345')).toBe(12345)
    expect(parseAmount('0,1')).toBe(0.1)
    expect(parseAmount('10,005')).toBe(10.01)
  })
  it('texto que não é valor fica sem valor', () => {
    for (const s of ['12a', 'R$', '-', '1,2,3a', '..']) expect(parseAmount(s), s).toBeNull()
  })
})

describe('datas: ordem do dia e do mês e virada do ano', () => {
  it('descobre a ordem pela primeira data que não deixa dúvida', () => {
    expect(dateOrder(['01/02/2026', '25/02/2026'])).toBe('dmy')
    expect(dateOrder(['01/02/2026', '02/25/2026'])).toBe('mdy')
    expect(dateOrder([])).toBe('dmy')
    expect(dateOrder(['2026-12-01'])).toBe('dmy')
  })
  it('lê ano com dois dígitos, ponto como separador e mês primeiro', () => {
    expect(parseDate('03.12.26', 'dmy', T)).toBe('2026-12-03')
    expect(parseDate('12/03/2026', 'mdy', T)).toBe('2026-12-03')
    expect(parseDate('2026/12/3', 'dmy', T)).toBe('2026-12-03')
    expect(parseDate(' 03/12/2026 ', 'dmy', T)).toBe('2026-12-03')
  })
  it('sem ano em janeiro: dezembro é do ano passado, fevereiro próximo é deste ano', () => {
    expect(parseDate('15/12', 'dmy', '2026-01-10')).toBe('2025-12-15')
    expect(parseDate('05/02', 'dmy', '2026-01-10')).toBe('2026-02-05')
  })
  it('recusa dia ou mês que não existem', () => {
    expect(parseDate('32/01/2026', 'dmy', T)).toBeNull()
    expect(parseDate('10/13/2026', 'dmy', T)).toBeNull()
    expect(parseDate('29/02/2026', 'dmy', T)).toBeNull()
    expect(parseDate('29/02/2028', 'dmy', T)).toBe('2028-02-29')
    expect(parseDate('ontem', 'dmy', T)).toBeNull()
  })
})

describe('OFX: casos de borda', () => {
  it('junta NAME e MEMO sem repetir o nome', () => {
    const f = parseOfx(ofx('BANKMSGSRSV1', row('20261201', '-10', 'a', 'UBER TRIP SAO PAULO', '<NAME>UBER\n') + row('20261201', '-20', 'b', 'Fulana', '<NAME>PIX ENVIADO\n') + row('20261201', '-30', 'c', '')), T)
    expect(f.lines.map((l) => l.name)).toEqual(['UBER TRIP SAO PAULO', 'PIX ENVIADO Fulana', 'Sem descrição'])
  })
  it('valor zero some, data ruim conta como não lida e o tipo vira dica', () => {
    const f = parseOfx(ofx('BANKMSGSRSV1', row('20261201', '0.00', 'z', 'TARIFA ZERADA') + row('xx', '-5', 'y', 'DATA RUIM') + row('20261202', '-5', 'w', 'CAFE')), T)
    expect(f.lines).toHaveLength(1)
    expect(f.unread).toBe(1)
    expect(f.lines[0].hint).toBe('OTHER')
  })
  it('aceita quebra de linha do Windows e troca &amp; por &', () => {
    const f = parseOfx(ofx('BANKMSGSRSV1', row('20261201', '-10', 'a', 'M&amp;M LOJA')).replace(/\n/g, '\r\n'), T)
    expect(f.lines[0]).toMatchObject({ name: 'M&M LOJA', amount: -10, bankId: 'a' })
  })
  it('sem a parte de conta ou cartão, não diz de onde é', () => {
    expect(parseOfx('<OFX><STMTTRN><DTPOSTED>20261201<TRNAMT>-1<MEMO>X</STMTTRN></OFX>', T).source).toBeNull()
  })
})

describe('CSV: colunas e linhas de resumo', () => {
  it('resumo do banco não é loja; lojas com "Total", "Limite" e "Saldo" no nome continuam', () => {
    for (const s of ['Saldo anterior', 'SALDO', 'Saldos', 'Subtotal', 'Total', 'Total:', 'Total da fatura', 'TOTAL DE COMPRAS', 'Total R$ 100,00', 'Total 1.234,00', 'Total no mês', 'Valor total', 'Pagamento mínimo', 'Limite disponível', 'Limite de crédito', 'Parcelamento da fatura']) expect(SUMMARY_LINE.test(s), s).toBe(true)
    for (const s of ['TotalPass', 'Total Express', 'Total Pass', 'Total Nordeste', 'Limite Fitness', 'Saldão Móveis', 'Totalmente Loja']) expect(SUMMARY_LINE.test(s), s).toBe(false)
  })
  it('separador por tabulação e aspas com aspas dentro', () => {
    const t = table('Data\tDescrição\tValor\n01/12/2026\t"Loja ""Boa"""\t-10,00')
    expect(t.rows[0]).toEqual(['01/12/2026', 'Loja "Boa"', '-10,00'])
    expect(parseCsv(t, t.guess!, T).lines[0]).toMatchObject({ name: 'Loja "Boa"', amount: -10 })
  })
  it('arquivo só com o cabeçalho é recusado', () => {
    expect(() => table('Data;Descrição;Valor')).toThrow('Não encontramos lançamentos')
  })
  it('coluna D/C dá o sinal ao valor sem sinal', () => {
    const p = parsed('Data;Descrição;Valor;D/C\n01/12/2026;Mercado;100,00;D\n02/12/2026;Pix recebido;50,00;C\n03/12/2026;Tarifa;7,00;Débito')
    expect(p.lines.map((l) => l.amount)).toEqual([-100, 50, -7])
  })
  it('débito e crédito separados: débito com sinal ou com zero no lugar do vazio', () => {
    const p = parsed('Data;Histórico;Débito;Crédito\n01/12/2026;Luz;-100,00;\n02/12/2026;Pix;0,00;30,00\n03/12/2026;Vazio;;')
    expect(p.lines.map((l) => [l.name, l.amount])).toEqual([['Luz', -100], ['Pix', 30]])
    expect(p.unread).toBe(1)
  })
  it('coluna de parcela: "02 de 10" vale; "Única", "1/1" e "11/10" não', () => {
    const p = parsed('Data;Descrição;Parcela;Valor\n01/11/2026;A;02 de 10;10,00\n01/11/2026;B;Única;10,00\n01/11/2026;C;1/1;10,00\n01/11/2026;D;11/10;10,00')
    expect(p.lines.map((l) => l.installment)).toEqual([{ number: 2, total: 10 }, undefined, undefined, undefined])
  })
  it('linhas de saldo e rodapé não contam como erro; data com valor ruim conta', () => {
    const p = parsed('Data;Descrição;Valor\n01/12/2026;Café;-8,00\nSaldo;;100,00\n01/12/2026;Saldo do dia;100,00\nGerado em casa;;\n02/12/2026;Loja;abc')
    expect(p.lines).toHaveLength(1)
    expect(p.unread).toBe(1)
  })
  it('sem descrição usa o histórico; datas no formato americano', () => {
    const p = parsed('date,description,type,amount\n11/25/2026,,Coffee,-3.50\n11/26/2026,Shop,,-10.00')
    expect(p.lines.map((l) => [l.date, l.name])).toEqual([['2026-11-25', 'Coffee'], ['2026-11-26', 'Shop']])
  })
})

describe('nomes: prefixos e códigos de quem cobrou', () => {
  it('tira "Pix enviado -", "Compra no débito via NFC -" e códigos PICPAY*, DL*', () => {
    const n = (s: string) => cleanName(s).name
    expect(n('Pix enviado - Fulano Teste')).toBe('Fulano Teste')
    expect(n('Compra no débito via NFC - PADARIA')).toBe('PADARIA')
    expect(n('PICPAY*LOJA TESTE')).toBe('LOJA TESTE')
    expect(n('DL*GOOGLE YouTube')).toBe('GOOGLE YouTube')
  })
})

describe('fatura: sinal das compras', () => {
  it('maioria positiva: compras positivas e o crédito vira estorno', () => {
    const r = toFileItems(file([line('A', 10), line('B', 20), line('ESTORNO A', -10)]), 'card', T)
    expect(r.items.map((i) => [i.name, i.kind])).toEqual([['A', 'expense'], ['B', 'expense'], ['ESTORNO A', 'refund']])
    expect(r.total).toBe(20)
    expect(r.purchases).toBe(30)
  })
  it('empate sem estorno: arquivo de cartão (OFX) usa compra negativa, CSV usa positiva', () => {
    const lines = [line('LOJA A', 10), line('LOJA B', -10)]
    expect(toFileItems(file(lines, 'card'), 'card', T).items.map((i) => i.kind)).toEqual(['refund', 'expense'])
    expect(toFileItems(file(lines), 'card', T).items.map((i) => i.kind)).toEqual(['expense', 'refund'])
  })
  it('empate decidido pelo estorno, mesmo em OFX', () => {
    const r = toFileItems(file([line('LOJA', -100), line('ESTORNO LOJA', 100)], 'card'), 'card', T)
    expect(r.items.map((i) => [i.name, i.kind])).toEqual([['LOJA', 'expense'], ['ESTORNO LOJA', 'refund']])
  })
  it('pagamentos não votam no sinal e vão para a lista de pagamentos', () => {
    const r = toFileItems(file([line('LOJA', -50), line('PAGAMENTO RECEBIDO', 900), line('PAGTO DEBITO AUTOMATICO', 100)]), 'card', T)
    expect(r.items.map((i) => i.name)).toEqual(['LOJA'])
    expect(r.payments.map((p) => [p.name, p.amount])).toEqual([['PAGAMENTO RECEBIDO', 900], ['PAGTO DEBITO AUTOMATICO', 100]])
  })
  it('crédito sem nome de estorno fica para conferir; com nome de estorno, não', () => {
    const r = toFileItems(file([line('LOJA', 50), line('LOJA 2', 30), line('AJUSTE LOJA', -10), line('ESTORNO LOJA', -5)]), 'card', T)
    expect(r.items.filter((i) => i.kind === 'refund').map((i) => [i.name, i.unsureCredit])).toEqual([['AJUSTE LOJA', true], ['ESTORNO LOJA', undefined]])
  })
  it('pagamento com sinal de compra vira lançamento a conferir, não pagamento', () => {
    const r = toFileItems(file([line('PAGAMENTO EFETUADO', 900), line('LOJA', 100), line('LOJA 2', 50)]), 'card', T)
    expect(r.payments).toEqual([])
    expect(r.items[0]).toMatchObject({ name: 'PAGAMENTO EFETUADO', kind: 'expense', unsurePayment: true })
  })
  it('arquivo só com pagamentos é recusado', () => {
    // OFX de cartão (compra negativa) e CSV no estilo compra positiva / pagamento negativo
    expect(() => toFileItems(file([line('PAGAMENTO RECEBIDO', 900)], 'card'), 'card', T)).toThrow('só tem pagamentos')
    expect(() => toFileItems(file([line('Pagamento recebido', -900)]), 'card', T)).toThrow('só tem pagamentos')
  })
  it('extrato enviado como fatura avisa a pessoa', () => {
    expect(toFileItems(file([line('LOJA', -10)], 'account'), 'card', T).warning).toMatch(/extrato de conta/)
    expect(toFileItems(file([line('LOJA', -10)], 'card'), 'card', T).warning).toBeUndefined()
  })
})

describe('fatura: parcelas', () => {
  const lines = (name: string, date: string) => [line(name, -210, date), line('CAFE', -10, '2026-11-20')]
  it('parcela 1 fica na data da compra', () => {
    expect(toFileItems(file(lines('GELADEIRA PARC 01/10', '2026-08-15')), 'card', T).items[0].date).toBe('2026-08-15')
  })
  it('parcela que cairia depois do fim da fatura fica no último dia do arquivo', () => {
    expect(toFileItems(file(lines('GELADEIRA PARC 05/10', '2026-08-15')), 'card', T).items[0].date).toBe('2026-11-20')
  })
  it('parcela que não bate com o período fica na data do arquivo', () => {
    expect(toFileItems(file(lines('GELADEIRA PARC 10/10', '2026-08-15')), 'card', T).items[0].date).toBe('2026-08-15')
  })
  it('compra recente com parcela não muda de data; a data do arquivo é guardada', () => {
    const it0 = toFileItems(file(lines('TV PARC 03/10', '2026-11-10')), 'card', T).items[0]
    expect(it0).toMatchObject({ date: '2026-11-10', fileDate: '2026-11-10', installment: { number: 3, total: 10 } })
  })
  it('parcela da coluna do CSV vale mais que a do nome', () => {
    const it0 = toFileItems(file([line('SOFA PARC 01/02', -300, '2026-11-20', { installment: { number: 2, total: 6 } })]), 'card', T).items[0]
    expect(it0.installment).toEqual({ number: 2, total: 6 })
    expect(it0.name).toBe('SOFA PARC 01/02')
  })
})

describe('repetidos: chave de cada lançamento', () => {
  it('com código do banco, sem código, e dois iguais no mesmo dia', () => {
    const r = toFileItems(file([line('Café', -8, '2026-12-01', { bankId: 'F1' }), line('Café', -8, '2026-12-01'), line('Café', -8, '2026-12-01')]), 'account', T)
    expect(r.items.map((i) => i.externalId)).toEqual(['id:F1:2026-12-01:-800:1', '2026-12-01:-800:cafe:1', '2026-12-01:-800:cafe:2'])
  })
  it('data no futuro vira hoje, mas a do arquivo fica', () => {
    expect(toFileItems(file([line('LOJA', -10, '2026-12-25')]), 'account', T).items[0]).toMatchObject({ date: T, fileDate: '2026-12-25' })
  })
  it('nome muito comprido é cortado', () => {
    expect(toFileItems(file([line('A'.repeat(300), -10)]), 'account', T).items[0].name).toHaveLength(120)
  })
  it(`até ${MAX_LINES} lançamentos passa; um a mais é recusado`, () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => line(`LOJA ${i}`, -1))
    expect(toFileItems(file(many(MAX_LINES)), 'account', T).items).toHaveLength(MAX_LINES)
    expect(() => toFileItems(file(many(MAX_LINES + 1)), 'account', T)).toThrow(`mais de ${MAX_LINES}`)
  })
})

describe('extrato: tipo e categoria', () => {
  const items = (lines: RawLine[]) => toFileItems(file(lines, 'account'), 'account', T).items
  it('entradas: rendimento, salário e outras', () => {
    const r = items([line('RENDIMENTO POUPANCA', 1.5), line('PAGTO SALARIO EMPRESA X', 3000), line('PIX RECEBIDO FULANO', 50)])
    expect(r.map((i) => [i.kind, i.category])).toEqual([['income', 'receita_rendimentos'], ['income', 'receita_salario'], ['income', 'receita_outros']])
  })
  it('a dica do banco (histórico) ajuda a reconhecer o rendimento', () => {
    expect(items([line('Conta X', 2, '2026-11-20', { hint: 'Rendimento' })])[0].category).toBe('receita_rendimentos')
  })
  it('pagamento de fatura: "PAGTO FATURA" e débito automático', () => {
    const r = items([line('PAGTO FATURA CARTAO', -500), line('DEB AUT FATURA CARTAO', -100), line('PAGAMENTO BOLETO LUZ', -80)])
    expect(r.map((i) => i.kind)).toEqual(['invoice_payment', 'invoice_payment', 'expense'])
    expect(r.map((i) => i.category)).toEqual([null, null, null])
  })
  it('dinheiro entre contas próprias; rendimento de CDB não é transferência', () => {
    const r = items([line('RESGATE CDB', 1000), line('APLICACAO CAIXINHA', -200), line('RENDIMENTO CDB', 3), line('PAGAMENTO FATURA CAIXINHA', -50)])
    expect(r.map((i) => i.ownTransfer)).toEqual([true, true, undefined, undefined])
  })
  it('assinatura só em saída', () => {
    const r = items([line('NETFLIX.COM', -55.9), line('NETFLIX REEMBOLSO', 55.9)])
    expect(r.map((i) => i.subscription)).toEqual([true, false])
  })
  it('extrato não tem soma de compras da fatura', () => {
    expect(toFileItems(file([line('LOJA', -10)], 'account'), 'account', T).purchases).toBeUndefined()
  })
})
