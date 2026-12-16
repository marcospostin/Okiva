import { ArrowDownLeft, Camera, Check, CreditCard, Landmark, Lightbulb } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { categoryIds, categoryMeta, hasCategory } from '../data/categories'
import type { CategoryId, Transaction } from '../types'
import { Asset, CategoryRowIcon } from '../components/icons'
import { ActionRow, Chip, CountUp, cx, FeatureCard, LinkButton, ListPanel, ListRow, Page, PrimaryButton, ProgressBar, RoundButton, ScreenHeader, SectionHeader } from '../components/ui'
import { today } from '../data/mock'
import { brl, brlShort, longDate, privateMoney, relativeDay, toISO, uid } from '../lib/format'
import { decodeText, ImportFileError, parseCsv, parseOfx, readCsvTable, rememberedMapping, rememberMapping, sampleOfx, toFileItems, type CsvMapping, type CsvTable, type FileItem, type FileReading, type ParsedFile } from '../lib/importFile'
import { parsePdfText, pdfLines, PdfPasswordError } from '../lib/importPdf'
import { categoryGuesser, isOwnName, matchItems, mixedBrand, renamer, ruleKey, type CategoryGuess, type Match } from '../lib/importMatch'
import { accountEffect, INCOME_SOURCES, isIncomeSource, kindOf, round2 } from '../lib/ledger'
import { invoiceFileKind, readInvoice, withInstallments, type InvoiceFileKind, type InvoiceItem, type InvoiceResult } from '../services/ai'
import { DemoNotice } from '../components/DemoNotice'
import { invoicesApi, rulesApi, type TransactionInput } from '../services/finance'
import { errorMessage, USE_AI_MOCK, USE_MOCK } from '../services/http'
import { accountLabel, cardLabel, cardShort, todayISO, useStore } from '../state/store'
import { useMutation } from '../state/useMutation'
import { useUI } from '../state/ui'

/** Arquivo lido e já comparado com o Okiva. A decisão de grupo é tomada uma vez, na leitura. */
interface Found extends Omit<InvoiceResult, 'items'> {
  items: FileItem[]
  matches: Match[]
  guesses: CategoryGuess[]
  payments: FileReading['payments']
  unread: number
  warning?: string
  bankBalance?: FileReading['bankBalance']
  purchases?: number
}
type Phase =
  | { name: 'pick' }
  | { name: 'reading'; file: File; progress: number }
  | { name: 'columns'; file: File; table: CsvTable }
  /** PDF com senha: a senha só abre o arquivo aqui, não é guardada nem enviada */
  | { name: 'password'; file: File; wrong: boolean }
  | { name: 'found'; result: Found }

type Group = 'need' | 'new' | 'have'
/** Quantos aparecem antes do "Ver mais" em cada grupo */
const FIRST = 8

const MAX_MB = 20
/** OFX primeiro: é o formato que traz os dados exatos do banco. */
const FILE_ACCEPT = '.ofx,.qfx,.csv,.pdf,application/x-ofx,text/csv,application/pdf'
/** PDF com texto é lido no aparelho, mas não traz o código de cada lançamento como o OFX */
const PDF_WARNING = 'Lido do PDF: confira datas e valores antes de confirmar.'
const KIND_LABEL: Record<InvoiceFileKind, string> = { ofx: 'OFX', csv: 'CSV', pdf: 'PDF', photo: 'Foto' }
const kindOfItem = (it: InvoiceItem) => it.kind ?? 'expense'
/** Opção da lista de categorias que transforma o lançamento em transferência entre contas */
const TRANSFER = '__transfer'

export default function Invoice() {
  const { state, dispatch } = useStore()
  const { navigate } = useUI()
  const { run, pending } = useMutation()
  const [phase, setPhase] = useState<Phase>({ name: 'pick' })
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [expanded, setExpanded] = useState<Set<Group>>(new Set())
  /** Compras de antes do valor informado da fatura: já estavam nele? null = ainda não respondeu */
  const [counted, setCounted] = useState<boolean | null>(null)
  /** Category corrections made by the person before confirming (null = deixar sem categoria) */
  const [cats, setCats] = useState<Record<number, CategoryId | null>>({})
  /** "Sempre classificar assim": itens cuja categoria escolhida vira regra para esse nome */
  const [always, setAlways] = useState<Set<number>>(new Set())
  /** Nome escolhido pela pessoa na importação (o do banco fica em "No banco") */
  const [names, setNames] = useState<Record<number, string>>({})
  /** "Sempre usar esse nome": itens cujo nome escolhido vira regra */
  const [alwaysName, setAlwaysName] = useState<Set<number>>(new Set())
  /** Destino escolhido antes de enviar: "card:<id>" (fatura) ou "account:<id>" (extrato) */
  const [dest, setDest] = useState(() => (state.cards[0] ? `card:${state.cards[0].id}` : state.accounts[0] ? `account:${state.accounts[0].id}` : ''))
  const destType = dest.startsWith('account:') ? 'account' : 'card'
  const cardId = dest.startsWith('card:') ? dest.slice(5) : ''
  const accountId = dest.startsWith('account:') ? dest.slice(8) : ''
  /** Pagamento de fatura lido no extrato: de qual cartão (índice do item → id do cartão) */
  const [payCards, setPayCards] = useState<Record<number, string>>({})
  /** "É o mesmo": item do arquivo → lançamento da pessoa que ele confirma */
  const [links, setLinks] = useState<Record<number, string>>({})
  /** Parecido com mais de uma opção: qual a pessoa está olhando */
  const [picks, setPicks] = useState<Record<number, string>>({})
  /** "Entre minhas contas": item do extrato → a outra conta ('' = ainda não escolheu) */
  const [transfers, setTransfers] = useState<Record<number, string>>({})
  const otherAccounts = state.accounts.filter((a) => a.id !== accountId)
  /** Caixinha da própria conta, quando só há uma: a sugestão óbvia */
  const subOf = () => {
    const subs = state.accounts.filter((a) => a.parentId === accountId)
    return subs.length === 1 ? subs[0].id : ''
  }
  const hidden = state.hideBalance
  const card = state.cards.find((c) => c.id === cardId) ?? null
  const account = state.accounts.find((a) => a.id === accountId) ?? null
  /**
   * Último dia em que a pessoa informou o valor. Cartão: cadastro, conferência ou importação antiga (que trocava o total).
   * Conta: cadastro (o saldo inicial) ou conferência com o banco.
   */
  const cardBase = (c: { id: string; startedOn?: string | null; reconciledOn?: string | null }) =>
    [c.startedOn ?? '', c.reconciledOn ?? '', ...state.invoices.filter((i) => i.cardId === c.id && i.previousInvoice !== null).map((i) => i.importedAt)].sort().pop()!
  const base = card
    ? cardBase(card)
    : account
      ? [account.startedOn ?? '', account.reconciledOn ?? ''].sort().pop()!
      : ''
  const isBefore = (it: Pick<FileItem, 'date'>) => !!base && it.date <= base
  const fileInput = useRef<HTMLInputElement>(null)
  const photoInput = useRef<HTMLInputElement>(null)
  const abort = useRef<AbortController | null>(null)

  useEffect(() => () => abort.current?.abort(), [])

  async function start(file: File | undefined) {
    if (!file) return
    const type = invoiceFileKind(file)
    if (!type || (USE_AI_MOCK && type === 'photo')) return setError(USE_AI_MOCK ? 'Envie um arquivo OFX, CSV ou PDF do seu banco.' : 'Envie um arquivo OFX, CSV ou PDF, ou uma foto (JPG, PNG, HEIC).')
    if (file.size > MAX_MB * 1024 * 1024) return setError(`O arquivo passa de ${MAX_MB} MB.`)
    setError(null)
    abort.current?.abort()
    const ctrl = new AbortController()
    abort.current = ctrl
    setPhase({ name: 'reading', file, progress: 0 })
    try {
      if (type === 'ofx' || type === 'csv') {
        // OFX e CSV são lidos aqui mesmo: o arquivo não sai do aparelho
        const text = decodeText(await file.arrayBuffer())
        if (ctrl.signal.aborted) return
        if (type === 'ofx') return finish(file, parseOfx(text, todayISO()))
        const table = readCsvTable(text)
        const map = rememberedMapping(table) ?? table.guess
        if (map) return finish(file, parseCsv(table, map, todayISO()))
        return setPhase({ name: 'columns', file, table })
      }
      if (type === 'pdf') return await readPdf(file, ctrl.signal)
      const raw = await readInvoice(file, (progress) => setPhase({ name: 'reading', file, progress }), ctrl.signal, destType)
      const items = withInstallments(raw.items).map(
        (it, i): FileItem => ({ ...it, fileDate: it.date, externalId: `ia:${it.date}:${Math.round(it.amount * 100)}:${it.name.slice(0, 60)}:${raw.items.slice(0, i).filter((x) => x.date === it.date && x.amount === it.amount && x.name === it.name).length + 1}` }),
      )
      show({ ...raw, items, payments: [], unread: 0 })
    } catch (e) {
      if ((e as Error).name !== 'AbortError') fail(e)
    }
  }

  /** PDF com texto: lido aqui mesmo, como o OFX. A senha, se houver, só abre o arquivo. */
  async function readPdf(file: File, signal: AbortSignal, password?: string) {
    try {
      const lines = await pdfLines(await file.arrayBuffer(), password)
      if (signal.aborted) return
      const parsed = parsePdfText(lines, todayISO())
      if (parsed.lines.length === 0) throw new ImportFileError('Não encontramos lançamentos nesse PDF. O formato desse banco ainda não é lido; use o arquivo OFX ou CSV.')
      finish(file, parsed, PDF_WARNING)
    } catch (e) {
      if (signal.aborted) return
      if (e instanceof PdfPasswordError) {
        setError(null)
        return setPhase({ name: 'password', file, wrong: e.wrong })
      }
      throw e
    }
  }

  async function unlockPdf(password: string) {
    if (phase.name !== 'password') return
    const file = phase.file
    abort.current?.abort()
    const ctrl = new AbortController()
    abort.current = ctrl
    setPhase({ name: 'reading', file, progress: 0 })
    try {
      await readPdf(file, ctrl.signal, password)
    } catch (e) {
      if ((e as Error).name !== 'AbortError') fail(e)
    }
  }

  function fail(e: unknown) {
    setError(e instanceof ImportFileError ? e.message : errorMessage(e, 'Não conseguimos ler esse arquivo. Tente exportar de novo no banco.'))
    setPhase({ name: 'pick' })
  }

  function finish(file: File, parsed: ParsedFile, note?: string) {
    const reading = toFileItems(parsed, destType, todayISO())
    const warning = [reading.warning, note].filter(Boolean).join(' ') || undefined
    show({ fileName: file.name.slice(0, 200), kind: invoiceFileKind(file) ?? 'ofx', dueInDays: 0, statement: destType === 'account', ...reading, warning })
  }

  /** Compara com o que já está no Okiva e abre a revisão */
  function show(r0: Omit<Found, 'matches' | 'guesses'>) {
    // Pix com o nome da própria pessoa também é dinheiro entre as contas dela
    const r = r0.statement ? { ...r0, items: r0.items.map((it) => (isOwnName(it.name, state.user?.name) ? { ...it, ownTransfer: true } : it)) } : r0
    const matches = matchItems(r.items, state.transactions, { cardId: cardId || undefined, accountId: accountId || undefined })
    const guess = categoryGuesser(state)
    setSelected(new Set(r.items.flatMap((it, i) => (matches[i].status === 'new' && !it.ownTransfer && !it.unsureCredit && !it.unsurePayment ? [i] : []))))
    // Com valor inicial ou conferência, o normal é já estar lá; com zero, só a pessoa sabe
    setCounted(
      card ? (card.openingInvoice > 0 || base > (card.startedOn ?? '') ? true : null) : account && (account.startingBalance !== 0 || base > (account.startedOn ?? '')) ? true : null,
    )
    setCats({})
    setAlways(new Set())
    setNames({})
    setAlwaysName(new Set())
    setPayCards({})
    setLinks({})
    setPicks({})
    setTransfers(r.statement ? Object.fromEntries(r.items.flatMap((it, i) => (it.ownTransfer && matches[i].status === 'new' ? [[i, subOf()]] : []))) : {})
    setExpanded(new Set())
    setPhase({ name: 'found', result: { ...r, matches, guesses: r.items.map((it) => guess(it.name, it.bankName)) } })
  }

  function useColumns(map: CsvMapping) {
    if (phase.name !== 'columns') return
    try {
      const parsed = parseCsv(phase.table, map, todayISO())
      if (parsed.lines.length === 0) return setError('Com essas colunas não deu para ler data e valor. Confira as escolhas.')
      setError(null)
      finish(phase.file, parsed)
      rememberMapping(phase.table, map)
    } catch (e) {
      fail(e)
    }
  }

  const pickAgain = () => (phase.name === 'found' && phase.result.kind === 'photo' ? photoInput : fileInput).current?.click()

  /** Cartão do pagamento de fatura: o escolhido, senão o cartão cujo banco aparece no nome, senão o primeiro */
  const payCardOf = (i: number, it: InvoiceItem) =>
    payCards[i] ?? state.cards.find((c) => c.bank && it.name.toLowerCase().includes(c.bank.toLowerCase()))?.id ?? state.cards[0]?.id ?? ''

  async function confirm() {
    if (phase.name !== 'found') return
    const result = phase.result
    if (result.statement && accountId) return confirmStatement(result)
    if (card === null && linkedIdx.length > 0 && selected.size === 0) return
    const items = result.items
      .map((it, i) => ({ ...it, category: categoryOf(i), externalId: idOf(i), shownName: nameOf(i), shownBank: bankNameOf(i) }))
      .filter((_, i) => selected.has(i))
    const toSort = items.filter((it) => it.category === null && kindOfItem(it) === 'expense').length
    // Com cartão, compra parcelada vira "em andamento": a parcela desta fatura (já no total lido)
    // e as próximas, uma por mês. Sem cartão, entra como lançamento comum.
    const parceladas = card ? items.filter((it) => it.installment) : []
    const comuns = items.filter((it) => !parceladas.includes(it))
    let rules = 0
    const ok = await run(
      'confirm',
      // Uma operação só no banco: lançamentos, parcelas em andamento e a fatura entram juntos
      async () => {
        const r = await invoicesApi.import(
          {
            cardId: card?.id ?? null,
            total: result.total,
            fileName: result.fileName,
            items: comuns.map((it) => ({
              // Estorno diminui a fatura e não é gasto nem receita
              kind: kindOfItem(it) === 'refund' ? ('adjustment' as const) : ('expense' as const),
              name: it.shownName,
              category: kindOfItem(it) === 'refund' ? null : it.category,
              amount: kindOfItem(it) === 'refund' ? -it.amount : it.amount,
              alreadyInInvoice: (!!card && isBefore(it) && counted === true) || undefined,
              bankName: it.shownBank,
              date: it.date,
              method: card ? { type: 'card', cardId: card.id } : { type: 'pix' },
              source: 'fatura',
              externalId: it.externalId,
            })),
            links: linkList(),
            ongoing: parceladas.map((it) => ({
              name: it.shownName,
              category: it.category,
              amount: it.amount,
              current: it.installment!.number,
              total: it.installment!.total,
              date: it.date,
              currentInInvoice: isBefore(it) && counted === true,
            })),
          },
          card,
          todayISO(),
          state.cards,
        )
        rules = await saveRules()
        return r
      },
      (r) => dispatch({ type: 'importInvoice', txs: r.transactions, card: r.card, invoice: r.invoice, cards: r.cards, linked: r.linked }),
      () => {
        const n = comuns.length + parceladas.length
        const extra = parceladas.reduce((s, it) => s + (it.installment!.total - it.installment!.number), 0)
        return `${n ? `${n} ${n === 1 ? 'lançamento adicionado' : 'lançamentos adicionados'}` : ''}${linkedLabel(!n)}${extra ? ` · ${extra} parcelas futuras` : ''}${toSort ? ` · ${toSort} para classificar` : ''}${rulesLabel(rules)}`
      },
      'Não deu para salvar os lançamentos. Tente de novo.',
    )
    if (ok) navigate('home')
  }

  /** Extrato de conta: entradas viram receitas, saídas viram gastos da conta e o pagamento abate a fatura do cartão */
  async function confirmStatement(result: Found) {
    const chosen = result.items.map((it, i) => ({ it, i })).filter(({ i }) => selected.has(i))
    const built: TransactionInput[] = chosen.map(({ it, i }) => {
      const k = kindOfItem(it)
      if (i in transfers) {
        // Entre as contas da pessoa: sai desta (gasto no extrato) ou entra nesta (entrada no extrato)
        const out = k !== 'income'
        return { kind: 'transfer', name: nameOf(i), category: null, amount: it.amount, date: it.date, method: { type: 'pix' }, accountId: out ? accountId : transfers[i], transferAccountId: out ? transfers[i] : accountId, source: 'fatura', externalId: idOf(i) }
      }
      const payCard = k === 'invoice_payment' ? payCardOf(i, it) : ''
      // Sem cartão cadastrado, o pagamento de fatura entra como gasto comum ("outros")
      if (k === 'invoice_payment' && payCard)
        return { kind: 'invoice_payment', name: nameOf(i), category: 'outros', amount: it.amount, date: it.date, method: { type: 'card', cardId: payCard }, accountId, source: 'fatura', externalId: idOf(i) }
      if (k === 'income')
        return { kind: 'income', name: nameOf(i), category: categoryOf(i) ?? 'receita_outros', amount: it.amount, date: it.date, method: { type: 'pix' }, accountId, source: 'fatura', externalId: idOf(i) }
      return { kind: 'expense', name: nameOf(i), category: k === 'invoice_payment' ? 'outros' : categoryOf(i), amount: it.amount, date: it.date, method: { type: 'pix' }, accountId, source: 'fatura', externalId: idOf(i) }
    })
    // De antes do cadastro ou da conferência e a pessoa disse que já estavam no saldo: não somam de novo
    const items = built.map((t, n) => {
      // Pagamento de fatura de antes do cadastro (ou conferência) do cartão pago: o valor informado da fatura já o descontou
      const paid = t.kind === 'invoice_payment' && t.method.type === 'card' ? state.cards.find((c) => t.method.type === 'card' && c.id === t.method.cardId) : undefined
      const paidBase = paid ? cardBase(paid) : ''
      return {
        ...t,
        bankName: bankNameOf(chosen[n].i),
        ...(counted === true && isBefore(chosen[n].it) ? { alreadyInBalance: true } : {}),
        ...(paidBase && t.date <= paidBase ? { alreadyInInvoice: true } : {}),
      }
    })
    const toSort = items.filter((t) => t.kind === 'expense' && t.category === null).length
    const outflow = Math.round(items.filter((t) => t.kind !== 'income' && !(t.kind === 'transfer' && t.transferAccountId === accountId)).reduce((s, t) => s + t.amount, 0) * 100) / 100
    let rules = 0
    const ok = await run(
      'confirm',
      async () => {
        const r = await invoicesApi.import({ cardId: null, accountId, total: outflow, fileName: result.fileName, items, links: linkList() }, null, todayISO(), state.cards)
        rules = await saveRules()
        return r
      },
      (r) => dispatch({ type: 'importInvoice', txs: r.transactions, card: r.card, invoice: r.invoice, cards: r.cards, linked: r.linked }),
      () => `${items.length ? `${items.length} ${items.length === 1 ? 'lançamento adicionado' : 'lançamentos adicionados'}` : ''}${linkedLabel(!items.length)}${toSort ? ` · ${toSort} para classificar` : ''}${rulesLabel(rules)}`,
      'Não deu para salvar os lançamentos. Tente de novo.',
    )
    if (ok) navigate('home')
  }

  const found = phase.name === 'found' ? phase.result : null

  /** Saldo da conta no Okiva num dia (como o saldo de hoje, mas só até aquele dia) */
  const balanceOn = (day: string) => (account ? account.startingBalance + state.transactions.reduce((s, x) => s + accountEffect(x, account.id, state.accounts[0]?.id, day), 0) : 0)

  /**
   * Extrato com saldo do banco: compara com o saldo do Okiva no mesmo dia, já contando o que vai entrar.
   * Só mostra; ajuste, se precisar, é a pessoa que faz em "Conferir saldo".
   */
  function balanceCheck() {
    const bank = found?.bankBalance
    if (!found || !account || !bank) return null
    const today = todayISO()
    const day = bank.date > today ? today : bank.date
    // Arquivo que termina antes do cadastro: o saldo inicial já conta coisas de depois, não dá para comparar
    if (day < (account.startedOn ?? '')) return null
    const first = state.accounts[0]?.id
    const counts = (it: FileItem) => it.date <= day && !(counted === true && isBefore(it))
    const added = found.items.reduce((s, it, i) => s + (selected.has(i) && counts(it) ? signed(it) : 0), 0)
    // Ligar com o valor do banco muda o saldo pela diferença
    const fix = linkedIdx.reduce((s, i) => {
      const tx = candidateOf(i)
      const v = bankAmountOf(i)
      return tx && v !== undefined ? s + accountEffect({ ...tx, amount: v }, account.id, first, day) - accountEffect(tx, account.id, first, day) : s
    }, 0)
    const okiva = round2(balanceOn(day) + added + fix)
    const left = found.items.flatMap((it, i) => (!selected.has(i) && !(i in links) && found.matches[i].status !== 'imported' && counts(it) ? [signed(it)] : []))
    const start = found.items.reduce((m, it) => (it.fileDate < m ? it.fileDate : m), day)
    const linkedIds = new Set(Object.values(links))
    // Lançados à mão nesse período e que o arquivo não trouxe (nem foram ligados)
    const onlyHere = state.transactions.filter((x) => !x.externalId && !linkedIds.has(x.id) && x.date >= start && x.date <= day && kindOf(x) !== 'adjustment' && accountEffect(x, account.id, first, day) !== 0).length
    return { day, bank: bank.amount, okiva, diff: round2(bank.amount - okiva), left: left.length, leftSum: round2(left.reduce((s, v) => s + v, 0)), onlyHere }
  }

  /** Fatura: o total que o banco informa e a soma do arquivo. Só informação. */
  function cardTotalCheck() {
    if (!found?.bankBalance) return null
    const bank = Math.abs(found.bankBalance.amount)
    // Uns bancos informam só as compras, outros já descontam os estornos: vale a soma mais perto
    const sum = found.purchases !== undefined && Math.abs(found.purchases - bank) < Math.abs(found.total - bank) ? found.purchases : found.total
    return { bank, sum, diff: round2(bank - sum), onlyPurchases: sum !== found.total }
  }

  /** Exemplo da demonstração: o saldo do banco é o do Okiva ontem, para "bater" quando os lançamentos já estavam lá */
  function sampleFile() {
    const y = today()
    y.setDate(y.getDate() - 1)
    return sampleOfx(destType, today(), destType === 'account' && account ? round2(balanceOn(toISO(y))) : undefined)
  }

  /** Opção do parecido que a pessoa está vendo (a ligada, a escolhida ou a mais perto) */
  const candidateOf = (i: number) => {
    const m = found?.matches[i]
    const id = links[i] ?? picks[i]
    return m?.options?.find((t) => t.id === id) ?? m?.tx
  }
  /** Valor do banco diferente do lançado: ao ligar, fica o do banco */
  const bankAmountOf = (i: number) => {
    const it = found!.items[i]
    const tx = candidateOf(i)
    return tx && Math.round(Math.abs(tx.amount) * 100) !== Math.round(it.amount * 100) ? it.amount : undefined
  }
  const linkedIdx = Object.keys(links).map(Number)
  const linkList = () =>
    linkedIdx.flatMap((i) => {
      const tx = candidateOf(i)
      return tx ? [{ tx, externalId: found!.items[i].externalId, amount: bankAmountOf(i) }] : []
    })
  const linkedLabel = (first: boolean) => (linkedIdx.length ? `${first ? '' : ' · '}${linkedIdx.length} ${linkedIdx.length === 1 ? 'lançamento seu ligado' : 'lançamentos seus ligados'} ao banco` : '')
  /** Categoria escolhida na lista; "Entre minhas contas" vira transferência */
  function pickCategory(i: number, value: string | null) {
    if (value === TRANSFER) return setTransfers((t) => ({ ...t, [i]: t[i] ?? (found?.items[i].ownTransfer ? subOf() : '') }))
    setTransfers((t) => Object.fromEntries(Object.entries(t).filter(([k]) => Number(k) !== i)))
    setCats((c) => ({ ...c, [i]: value as CategoryId | null }))
  }
  function link(i: number, on: boolean) {
    const tx = candidateOf(i)
    if (!tx) return
    setLinks((prev) => {
      // Cada lançamento seu liga a um só do banco
      const next = Object.fromEntries(Object.entries(prev).filter(([k, v]) => v !== tx.id && Number(k) !== i))
      return on ? { ...next, [i]: tx.id } : next
    })
    const next = new Set(selected)
    if (on) next.delete(i)
    else next.add(i)
    setSelected(next)
  }
  /** Marcado mesmo já estando no Okiva: a pessoa quer de novo, então entra com outro código */
  const idOf = (i: number) => (found?.matches[i].status === 'imported' ? `${found.items[i].externalId}:${uid()}` : found?.items[i].externalId)
  /** Categoria que veio da leitura, da regra ou do histórico. Loja variada fica sem. */
  const autoCategory = (i: number): CategoryId | null => {
    const it = found?.items[i]
    if (!it) return null
    if (kindOfItem(it) === 'invoice_payment' || kindOfItem(it) === 'refund') return 'outros'
    if (kindOfItem(it) === 'income') return it.category && isIncomeSource(it.category) ? it.category : 'receita_outros'
    const guess = found.guesses[i]
    if (guess.category || guess.certainty === 'mixed') return guess.category
    return it.category && hasCategory(state, it.category) ? it.category : null
  }
  /** Loja que vende de tudo (Amazon, Mercado Livre…): nunca vira regra */
  const variedStore = (it: FileItem) => !!(mixedBrand(it.name) ?? (it.bankName ? mixedBrand(it.bankName) : undefined))
  /** Pode virar regra: gasto com categoria escolhida pela pessoa, que não é de loja variada */
  const canAlways = (i: number) => {
    const c = cats[i]
    return !!found && !!c && kindOfItem(found.items[i]) === 'expense' && !(i in transfers) && !(i in links) && !variedStore(found.items[i])
  }
  /** Regras marcadas: nome sem números → categoria. Itens iguais do arquivo já seguem a regra. */
  const alwaysCats = new Map<string, CategoryId>()
  for (const i of always) if (selected.has(i) && canAlways(i)) alwaysCats.set(ruleKey(found!.items[i].name), cats[i]!)
  const fromAlways = (i: number): CategoryId | undefined => {
    const it = found?.items[i]
    if (!it || i in cats || kindOfItem(it) !== 'expense' || variedStore(it)) return undefined
    return alwaysCats.get(ruleKey(it.name))
  }
  const categoryOf = (i: number): CategoryId | null => (i in cats ? cats[i] : (fromAlways(i) ?? autoCategory(i)))
  /** Regra que já existe com essa categoria: não precisa oferecer de novo */
  const ruleExists = (i: number) => {
    const key = ruleKey(found?.items[i].name ?? '')
    return state.categoryRules.some((r) => r.pattern === key && r.category === cats[i])
  }
  /** Nome que entra: o digitado agora, o de "sempre usar esse nome" marcado neste arquivo, o de uma regra, ou o do banco */
  const renameRule = useMemo(() => renamer(state.categoryRules), [state.categoryRules])
  const typedName = (i: number) => names[i]?.trim().replace(/\s+/g, ' ') || undefined
  const alwaysNames = new Map<string, string>()
  for (const i of alwaysName) {
    const n = typedName(i)
    if (selected.has(i) && n && n !== found?.items[i].name) alwaysNames.set(ruleKey(found!.items[i].name), n)
  }
  const autoName = (i: number) => {
    const it = found?.items[i]
    return it ? (alwaysNames.get(ruleKey(it.name)) ?? renameRule(it.name, it.bankName)) : undefined
  }
  const nameOf = (i: number) => typedName(i) ?? autoName(i) ?? found?.items[i].name ?? ''
  /** Nome do banco guardado: o original quando o nome foi trocado (para bater com a fatura ou o extrato) */
  const bankNameOf = (i: number) => {
    const it = found?.items[i]
    if (!it) return undefined
    return it.bankName ?? (nameOf(i) !== it.name ? it.name : undefined)
  }
  /** Regra que já existe com esse nome: não precisa oferecer de novo */
  const nameRuleExists = (i: number) => {
    const key = ruleKey(found?.items[i].name ?? '')
    return state.categoryRules.some((r) => r.pattern === key && r.renameTo === typedName(i))
  }
  /** Salva as regras marcadas depois da importação (categoria e nome do mesmo nome numa regra só). Se uma falhar, os lançamentos já entraram. */
  async function saveRules() {
    let saved = 0
    for (const pattern of new Set([...alwaysCats.keys(), ...alwaysNames.keys()])) {
      const existing = state.categoryRules.find((r) => r.pattern === pattern)
      const category = alwaysCats.get(pattern) ?? existing?.category ?? null
      const renameTo = alwaysNames.get(pattern) ?? existing?.renameTo ?? null
      try {
        const rule = await rulesApi.save({ pattern, category, renameTo }, existing?.id)
        dispatch({ type: 'saveRule', rule })
        saved++
      } catch {
        // A regra pode ser criada depois, numa próxima importação
      }
    }
    return saved
  }
  /** Quantos outros itens do arquivo com o mesmo nome (sem números) seguem a escolha deste */
  const sameKey = (i: number, follows: (j: number) => boolean) => {
    const key = ruleKey(found?.items[i].name ?? '')
    return found ? found.items.filter((x, j) => j !== i && ruleKey(x.name) === key && follows(j)).length : 0
  }
  const alsoHere = (n: number) => (n ? ` · ${n === 1 ? 'outro igual neste arquivo também' : `outros ${n} iguais neste arquivo também`}` : '')
  const rulesLabel = (n: number) => (n ? ` · ${n} ${n === 1 ? 'regra salva' : 'regras salvas'}` : '')
  // Grupos decididos uma vez, quando a leitura chega: classificar um item não o faz pular de lugar
  const groups = useMemo(() => {
    const g: Record<Group, number[]> = { need: [], new: [], have: [] }
    found?.items.forEach((it, i) => {
      const status = found.matches[i].status
      g[status === 'imported' ? 'have' : status === 'similar' || it.ownTransfer || it.unsureCredit || it.unsurePayment || autoCategory(i) === null ? 'need' : 'new'].push(i)
    })
    return g
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [found])
  const pendingItems = found ? found.items.filter((_, i) => selected.has(i) && categoryOf(i) === null && !(i in transfers)).length : 0
  /** Transferências marcadas sem a outra conta escolhida: não dá para confirmar */
  const transfersMissing = [...selected].filter((i) => transfers[i] === '').length
  const progress = phase.name === 'reading' ? phase.progress : found ? 100 : 0
  const withFile = phase.name === 'reading' || phase.name === 'columns' || phase.name === 'password' ? phase.file : null
  const fileName = withFile ? withFile.name : found?.fileName
  const kind = KIND_LABEL[(withFile ? invoiceFileKind(withFile) : found?.kind) ?? 'pdf']
  const selectedItems = found ? found.items.filter((_, i) => selected.has(i)) : []
  const signed = (it: InvoiceItem) => (kindOfItem(it) === 'income' || kindOfItem(it) === 'refund' ? it.amount : -it.amount)
  const statement = !!found?.statement
  // Fatura: soma das compras. Extrato: entradas − saídas (pode ser negativo)
  const selectedNet = selectedItems.reduce((s, it) => s + signed(it), 0)
  // "0 - x" evita o -0, que apareceria como "-R$ 0,00".
  const selectedTotal = statement ? selectedNet : 0 - selectedNet
  const beforeBase = card || account ? selectedItems.filter(isBefore) : []
  // Ligar com o valor do banco num gasto do cartão muda a fatura pela diferença
  const linkDelta = card ? linkedIdx.reduce((s, i) => { const tx = candidateOf(i); const v = bankAmountOf(i); return tx && v !== undefined && !tx.alreadyInInvoice ? s + v - Math.abs(tx.amount) : s }, 0) : 0
  const delta = linkDelta - selectedItems.filter((it) => !(counted === true && isBefore(it))).reduce((s, it) => s + signed(it), 0)
  const check = found?.statement ? balanceCheck() : null
  const cardTotal = card && found?.bankBalance ? cardTotalCheck() : null
  const incomes = found ? found.items.filter((it) => kindOfItem(it) === 'income').length : 0
  const net = found ? found.items.reduce((s, it) => s + signed(it), 0) : 0
  const reads = destType === 'account' ? 'extrato' : 'fatura'
  const subs = found ? found.items.filter((i) => i.subscription).length : 0
  const foundInstallments = found ? found.items.filter((it, i) => it.installment && selected.has(i)) : []
  return (
    <div className="min-h-[calc(100dvh-var(--tabbar-space,0px))] bg-esk-bg-2">
      <input ref={fileInput} type="file" accept={FILE_ACCEPT} className="hidden" onChange={(e) => { start(e.target.files?.[0]); e.target.value = '' }} />
      <input ref={photoInput} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => { start(e.target.files?.[0]); e.target.value = '' }} />
      <Page>
        <ScreenHeader
          title="Importar"
          action={
            <RoundButton label="Escolher arquivo" onClick={() => fileInput.current?.click()}>
              <Asset name="c2640.svg" size={19} />
            </RoundButton>
          }
        />

        <div className="grid grid-cols-1 gap-x-12 wide:grid-cols-2 md:pt-4 lg:gap-x-16">
          <div className="flex flex-col">
            <DemoNotice className="mt-6">
              OFX, CSV e PDF com texto já são lidos de verdade, no seu aparelho. Foto e PDF escaneado vão precisar da IA e ainda não funcionam.
            </DemoNotice>
            <div className="pt-6">
              {phase.name === 'pick' ? (
                <FeatureCard>
                  <div className="flex items-center justify-between font-sat text-[15px] font-medium">
                    <span>{USE_AI_MOCK ? 'OFX, CSV ou PDF' : 'OFX, CSV, PDF ou foto'}</span>
                    <span>Okiva Plus</span>
                  </div>
                  <div>
                    <p className="font-sat text-[15px] font-medium">Tudo vira lançamento</p>
                    <p className="pt-[6px] font-sat text-[34px] leading-[36px] font-medium tracking-[-1.36px]">Envie sua fatura ou extrato</p>
                    <p className="pt-3 font-sat text-[14px] font-medium opacity-70">O Okiva lê, compara com o que você já tem e você confirma.</p>
                  </div>
                </FeatureCard>
              ) : (
                <FeatureCard>
                  <div className="flex items-center justify-between font-sat text-[15px] font-medium">
                    <span>{kind}</span>
                    <span aria-live="polite">{progress}%</span>
                  </div>
                  <div>
                    <p className="truncate font-sat text-[15px] font-medium">{fileName}</p>
                    <p key={found ? 'done' : 'reading'} className="animate-rise pt-[6px] font-sat text-[34px] leading-[34px] font-medium tracking-[-1.36px]">
                      {phase.name === 'columns' ? 'Quase lá' : phase.name === 'password' ? 'PDF com senha' : found ? (statement ? 'Extrato lido' : 'Fatura lida') : (
                        <>
                          Lendo {reads === 'extrato' ? 'seu extrato' : 'sua fatura'}
                          <span className="animate-caret">…</span>
                        </>
                      )}
                    </p>
                    <ProgressBar value={progress} tone="ink" className="mt-[14px]" />
                  </div>
                </FeatureCard>
              )}
              {phase.name === 'reading' && (
                <div className="pt-3">
                  <LinkButton
                    onClick={() => {
                      abort.current?.abort()
                      setPhase({ name: 'pick' })
                    }}
                  >
                    Cancelar leitura
                  </LinkButton>
                </div>
              )}
            </div>

            {phase.name === 'pick' ? (
              <div className="flex flex-col gap-3 pt-5" role="group" aria-labelledby="dest-label">
                <p id="dest-label" className="font-sat text-[15px] font-medium text-white">
                  De onde é esse arquivo?
                </p>
                {state.cards.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="w-full font-sat text-[12px] text-esk-subtle">Fatura do cartão</span>
                    {state.cards.map((c) => (
                      <Chip key={c.id} active={dest === `card:${c.id}`} onClick={() => setDest(`card:${c.id}`)}>
                        {cardShort(c)}
                      </Chip>
                    ))}
                  </div>
                )}
                {state.accounts.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="w-full font-sat text-[12px] text-esk-subtle">Extrato da conta</span>
                    {state.accounts.map((a) => (
                      <Chip key={a.id} active={dest === `account:${a.id}`} onClick={() => setDest(`account:${a.id}`)}>
                        {accountLabel(state, a.id)}
                      </Chip>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <p className="flex flex-wrap items-center gap-x-2 pt-4 font-sat text-[14px] text-esk-muted">
                {destType === 'account' ? <Landmark size={16} strokeWidth={1.7} aria-hidden /> : <CreditCard size={16} strokeWidth={1.7} aria-hidden />}
                <span>
                  {destType === 'account' ? 'Extrato da conta' : 'Fatura do cartão'}{' '}
                  <span className="text-white">
                    {destType === 'account'
                      ? accountLabel(state, accountId)
                      : (() => {
                          const c = state.cards.find((x) => x.id === cardId)
                          return c ? cardLabel(c) : 'sem cartão'
                        })()}
                  </span>
                </span>
                {(phase.name === 'found' || phase.name === 'columns' || phase.name === 'password') && (
                  <LinkButton onClick={() => setPhase({ name: 'pick' })}>Trocar</LinkButton>
                )}
              </p>
            )}

            <div className="flex flex-col gap-[10px] pt-4">
              <ActionRow
                icon={<Asset name="f4010.svg" size={24} />}
                label={phase.name === 'pick' ? 'Enviar arquivo' : `Enviar outro ${kind === 'Foto' ? 'arquivo' : kind}`}
                onClick={phase.name === 'pick' ? () => fileInput.current?.click() : pickAgain}
              />
              {phase.name === 'pick' && !USE_AI_MOCK && (
                <ActionRow icon={<Camera size={24} strokeWidth={1.8} className="text-esk-ink" />} label={destType === 'account' ? 'Tirar foto do extrato' : 'Tirar foto da fatura'} onClick={() => photoInput.current?.click()} />
              )}
              {phase.name === 'pick' && (USE_MOCK || state.user?.demo) && (
                <LinkButton onClick={() => start(sampleFile())}>Usar um arquivo de exemplo</LinkButton>
              )}
            </div>
            {phase.name === 'columns' && <ColumnPicker table={phase.table} onUse={useColumns} />}
            {phase.name === 'password' && <PdfPassword key={String(phase.wrong)} wrong={phase.wrong} onUse={unlockPdf} />}
            {phase.name === 'pick' && (
              <div className="mt-4 flex items-start gap-3 rounded-[20px] bg-esk-surface px-4 py-[14px] ring-1 ring-esk-track">
                <Lightbulb size={20} strokeWidth={1.8} className="mt-[1px] shrink-0 text-esk-lime" aria-hidden />
                <p className="font-sat text-[14px] leading-[1.45] text-esk-muted">
                  <span className="font-medium text-white">Prefira o arquivo OFX.</span> Ele vem com os dados exatos do banco (data, valor e descrição), então o Okiva reconhece melhor o que é repetido. Procure por “Exportar OFX” no app ou no site do seu banco. O arquivo é lido no seu aparelho; só o que você confirmar é salvo.
                </p>
              </div>
            )}
            {error && <p role="alert" className="pt-4 font-sat text-[14px] text-esk-lilac">{error}</p>}
          </div>

          <div className="flex flex-col gap-[18px] pt-[42px] md:pt-6">
            <SectionHeader title="Encontramos" />
            <ListPanel>
              <ListRow
                icon={<Asset name="04670.svg" size={20} />}
                title={reads === 'extrato' ? 'Lançamentos' : 'Compras'}
                subtitle={found ? (groups.have.length ? `${groups.have.length} já no Okiva` : 'Todos novos') : 'O que veio no arquivo'}
                value={found ? <CountUp value={found.items.length} format={(n) => String(Math.round(n))} /> : <Skeleton active={phase.name === 'reading'} />}
              />
              {reads === 'extrato' ? (
                <>
                  <ListRow
                    icon={<ArrowDownLeft size={20} strokeWidth={1.7} className="text-esk-lime" aria-hidden />}
                    title="Entradas"
                    subtitle="Salário, Pix recebido, rendimentos"
                    value={found ? <CountUp value={incomes} format={(n) => String(Math.round(n))} /> : <Skeleton active={phase.name === 'reading'} />}
                  />
                  <ListRow
                    icon={<Asset name="97e22.svg" size={20} />}
                    title="Entradas − saídas"
                    subtitle={found ? 'No período do extrato' : phase.name === 'reading' ? 'Lendo…' : 'Aguardando leitura'}
                    value={
                      found ? (
                        <CountUp value={net} format={(n) => privateMoney(`${n < 0 ? '− ' : '+ '}${brlShort(Math.abs(Math.round(n)))}`, hidden)} />
                      ) : (
                        <Skeleton active={phase.name === 'reading'} />
                      )
                    }
                  />
                </>
              ) : (
                <>
                  <ListRow
                    icon={<Asset name="7f1c0.svg" size={20} />}
                    title="Assinaturas"
                    subtitle="Cobranças recorrentes"
                    value={found ? <CountUp value={subs} format={(n) => String(Math.round(n))} /> : <Skeleton active={phase.name === 'reading'} />}
                  />
                  <ListRow
                    icon={<Asset name="97e22.svg" size={20} />}
                    title="Total do arquivo"
                    subtitle={found ? (found.dueInDays > 0 ? `Vence em ${found.dueInDays} ${found.dueInDays === 1 ? 'dia' : 'dias'}` : 'Compras menos estornos') : phase.name === 'reading' ? 'Lendo…' : 'Aguardando leitura'}
                    value={found ? <CountUp value={found.total} format={(n) => privateMoney(brlShort(Math.round(n)), hidden)} /> : <Skeleton active={phase.name === 'reading'} />}
                  />
                </>
              )}
            </ListPanel>

            {found && (
              <div className="flex animate-rise flex-col gap-4 pt-4">
                <div className="flex items-baseline justify-between">
                  <h2 className="font-sat text-[17px] font-medium text-white">Confirme os lançamentos</h2>
                </div>

                {found.warning && <Note tone="lilac">{found.warning}</Note>}
                {found.unread > 0 && (
                  <Note tone="lilac">
                    {found.unread === 1 ? '1 linha do arquivo não pôde ser lida' : `${found.unread} linhas do arquivo não puderam ser lidas`}. Confira no banco se falta algo.
                  </Note>
                )}
                {found.payments.length > 0 && (
                  <Note>
                    {found.payments.length === 1 ? '1 pagamento' : `${found.payments.length} pagamentos`} da fatura ({privateMoney(brl(found.payments.reduce((t, c) => t + c.amount, 0)), hidden)}) {found.payments.length === 1 ? 'fica' : 'ficam'} de fora. Pagamentos entram pelo extrato da conta ou em “Pagar fatura”, para não abater duas vezes.
                  </Note>
                )}

                {statement && found.items.some((it) => kindOfItem(it) === 'invoice_payment') && (
                  <p className="rounded-[18px] bg-esk-elevated px-4 py-3 font-sat text-[13px] leading-[1.45] text-esk-muted ring-1 ring-esk-track">
                    {state.cards.length > 0
                      ? 'O pagamento de fatura abate a fatura do cartão escolhido e não conta como gasto de novo.'
                      : 'Sem cartão cadastrado: o pagamento de fatura entra como gasto em "Outros".'}
                  </p>
                )}

                {foundInstallments.length > 0 && (
                  <p className="rounded-[18px] bg-esk-elevated px-4 py-3 font-sat text-[13px] leading-[1.45] text-esk-muted ring-1 ring-esk-track">
                    Encontramos {foundInstallments.length === 1 ? '1 compra parcelada' : `${foundInstallments.length} compras parceladas`}:{' '}
                    <span className="text-white">
                      {foundInstallments.map((it) => `${it.name} (${it.installment!.number} de ${it.installment!.total})`).join(', ')}
                    </span>
                    .{' '}
                    {cardId
                      ? 'As próximas parcelas serão lançadas automaticamente, mês a mês.'
                      : 'Escolha o cartão da fatura para o Okiva lançar as próximas parcelas.'}
                  </p>
                )}

                {(
                  [
                    ['need', 'Precisam de você', 'Escolha a categoria ou confira antes de marcar.'],
                    ['new', 'Novos', 'Vão entrar no Okiva.'],
                    ['have', 'Já estão no Okiva', 'Ficam de fora para não duplicar.'],
                  ] as const
                ).map(([g, title, text]) => {
                  const all = groups[g]
                  if (all.length === 0) return null
                  const allOn = all.every((i) => selected.has(i))
                  return (
                    <section key={g} className="flex flex-col gap-2" aria-label={title}>
                      <div className="flex items-baseline justify-between gap-3">
                        <h3 className="font-sat text-[15px] font-medium text-white">
                          {title} <span className="text-esk-subtle">{all.length}</span>
                        </h3>
                        {g === 'new' && (
                          <LinkButton
                            onClick={() => {
                              const next = new Set(selected)
                              all.forEach((i) => (allOn ? next.delete(i) : next.add(i)))
                              setSelected(next)
                            }}
                          >
                            {allOn ? 'Desmarcar todos' : 'Marcar todos'}
                          </LinkButton>
                        )}
                      </div>
                      <p className="font-sat text-[13px] text-esk-subtle">{text}</p>
                      <ul className="flex flex-col rounded-[26px] bg-esk-surface p-2">{(expanded.has(g) ? all : all.slice(0, FIRST)).map((idx) => {
                    const it = found.items[idx]
                    const on = selected.has(idx)
                    const category = categoryOf(idx)
                    const k = kindOfItem(it)
                    const match = found.matches[idx]
                    const why =
                      match.status === 'imported'
                        ? on ? 'Já está no Okiva: marcado, vai entrar de novo.' : null
                        : match.status === 'similar'
                          ? null
                          : idx in transfers
                            ? transfers[idx] === ''
                              ? 'Escolha a outra conta. Não conta como gasto nem receita: o dinheiro só muda de conta.'
                              : 'Não conta como gasto nem receita: o dinheiro só muda de conta.'
                          : it.ownTransfer
                            ? 'Parece dinheiro entre suas contas, que não é gasto nem receita. Se for, escolha “Entre minhas contas”.'
                            : it.unsureCredit
                              ? 'Crédito na fatura: marque só se for estorno. Pagamento entra pelo extrato ou em “Pagar fatura”.'
                            : it.unsurePayment
                              ? 'Parece pagamento da fatura, que não é compra: marque só se for uma compra. Pagamento entra pelo extrato ou em “Pagar fatura”.'
                            : k === 'expense' && found.guesses[idx].certainty === 'mixed' && category === null
                              ? 'Vende de tudo ou já teve mais de uma categoria: você escolhe.'
                              : null
                    return (
                      <li key={idx} className="flex flex-col rounded-[18px] px-2 py-[10px] transition hover:bg-white/[0.03]">
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={on}
                          onClick={() => {
                            const next = new Set(selected)
                            if (on) next.delete(idx)
                            else next.add(idx)
                            setSelected(next)
                            if (!on && idx in links) setLinks((l) => Object.fromEntries(Object.entries(l).filter(([k]) => Number(k) !== idx)))
                          }}
                          className="flex w-full items-center gap-3 text-left"
                        >
                          <span className={cx('grid size-[22px] shrink-0 place-items-center rounded-[7px] transition duration-200', on ? 'animate-check-pop bg-esk-lime text-esk-ink' : 'ring-1 ring-esk-subtle')}>
                            {on && <Check size={14} strokeWidth={2.4} className="animate-check-draw" />}
                          </span>
                          <span className="grid size-[36px] shrink-0 place-items-center rounded-full bg-esk-row">
                            {k === 'income' || k === 'refund' ? (
                              <ArrowDownLeft size={18} strokeWidth={1.7} className="text-esk-lime" aria-hidden />
                            ) : k === 'invoice_payment' ? (
                              <CreditCard size={17} strokeWidth={1.6} className="text-esk-text-2" aria-hidden />
                            ) : (
                              <CategoryRowIcon category={category} name={it.name} size={17} />
                            )}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-sat text-[15px] font-medium text-white">{on ? nameOf(idx) : it.name}</span>
                          <span className={cx('font-sat text-[15px] font-medium whitespace-nowrap', k === 'income' || k === 'refund' ? 'text-esk-lime' : 'text-white')}>
                            {k === 'income' || k === 'refund' ? '+' : '−'} {privateMoney(brl(it.amount), hidden)}
                          </span>
                        </button>
                        <div className="flex flex-wrap items-center gap-x-2 pt-1 pl-[70px]">
                          {match.status === 'imported' && !on ? (
                            <span className="py-1 font-sat text-[12px] text-esk-subtle">Já está no Okiva</span>
                          ) : idx in links ? (
                            <span className="py-1 font-sat text-[12px] text-esk-lime-soft">Fica o seu lançamento</span>
                          ) : k === 'invoice_payment' ? (
                            state.cards.length > 0 ? (
                              <select
                                aria-label={`Cartão pago em ${it.name}`}
                                value={payCardOf(idx, it)}
                                onChange={(e) => setPayCards((c) => ({ ...c, [idx]: e.target.value }))}
                                className="cursor-pointer rounded-[10px] bg-transparent py-1 font-sat text-[12px] text-esk-subtle outline-none hover:text-white focus:text-white"
                              >
                                {state.cards.map((c) => (
                                  <option key={c.id} value={c.id} className="bg-esk-elevated text-white">
                                    Pagamento da fatura · {cardShort(c)}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <span className="py-1 font-sat text-[12px] text-esk-subtle">Pagamento de fatura</span>
                            )
                          ) : k === 'refund' ? (
                            <span className="py-1 font-sat text-[12px] text-esk-subtle">Estorno · diminui a fatura</span>
                          ) : k === 'income' ? (
                            <select
                              aria-label={`Tipo de entrada de ${it.name}`}
                              value={idx in transfers ? TRANSFER : (category ?? 'receita_outros')}
                              onChange={(e) => pickCategory(idx, e.target.value || null)}
                              className="cursor-pointer rounded-[10px] bg-transparent py-1 font-sat text-[12px] text-esk-subtle outline-none hover:text-white focus:text-white"
                            >
                              {INCOME_SOURCES.map((src) => (
                                <option key={src.id} value={src.id} className="bg-esk-elevated text-white">
                                  {src.label}
                                </option>
                              ))}
                              {statement && otherAccounts.length > 0 && <option value={TRANSFER} className="bg-esk-elevated text-white">↔ Entre minhas contas</option>}
                            </select>
                          ) : (
                          <select
                            aria-label={`Categoria de ${it.name}`}
                            value={idx in transfers ? TRANSFER : (category ?? '')}
                            onChange={(e) => pickCategory(idx, e.target.value || null)}
                            className={cx(
                              'cursor-pointer rounded-[10px] bg-transparent py-1 font-sat text-[12px] outline-none hover:text-white focus:text-white',
                              category === null && !(idx in transfers) ? 'text-esk-lilac' : 'text-esk-subtle',
                            )}
                          >
                            <option value="" className="bg-esk-elevated text-white">
                              {category === null ? 'Escolher categoria…' : 'Sem categoria'}
                            </option>
                            {categoryIds(state).map((c) => (
                              <option key={c} value={c} className="bg-esk-elevated text-white">
                                {categoryMeta(state, c).label}
                              </option>
                            ))}
                            {statement && otherAccounts.length > 0 && <option value={TRANSFER} className="bg-esk-elevated text-white">↔ Entre minhas contas</option>}
                          </select>
                          )}
                          {idx in transfers && !(idx in links) && match.status !== 'imported' && (
                            <select
                              aria-label={`Outra conta de ${it.name}`}
                              value={transfers[idx]}
                              onChange={(e) => setTransfers((t) => ({ ...t, [idx]: e.target.value }))}
                              className={cx('cursor-pointer rounded-[10px] bg-transparent py-1 font-sat text-[12px] outline-none hover:text-white focus:text-white', transfers[idx] ? 'text-esk-subtle' : 'text-esk-lilac')}
                            >
                              <option value="" className="bg-esk-elevated text-white">
                                {k === 'income' ? 'Veio de qual conta?' : 'Foi para qual conta?'}
                              </option>
                              {otherAccounts.map((a) => (
                                <option key={a.id} value={a.id} className="bg-esk-elevated text-white">
                                  {k === 'income' ? 'De' : 'Para'} {accountLabel(state, a.id)}
                                </option>
                              ))}
                            </select>
                          )}
                          {idx in cats && <span className="font-sat text-[12px] text-esk-lime-soft">ajustado</span>}
                          {on && !(idx in names) && autoName(idx) && <span className="font-sat text-[12px] text-esk-lime-soft">· renomeado</span>}
                          {fromAlways(idx) && <span className="font-sat text-[12px] text-esk-lime-soft">· sempre assim</span>}
                          {!(idx in cats) && !fromAlways(idx) && on && k === 'expense' && category !== null && found.guesses[idx].certainty === 'suggestion' && <span className="font-sat text-[12px] text-esk-lilac">· sugestão</span>}
                          <span className="font-sat text-[12px] text-esk-subtle">· {relativeDay(it.date, today())}</span>
                          {it.subscription && <span className="font-sat text-[12px] text-esk-subtle">· recorrente</span>}
                          {it.installment && (
                            <span className="font-sat text-[12px] text-esk-lilac">
                              · parcela {it.installment.number} de {it.installment.total}
                              {cardId && it.installment.number < it.installment.total ? ` · +${it.installment.total - it.installment.number} próximas` : ''}
                            </span>
                          )}
                          {on && k !== 'invoice_payment' && !(idx in transfers) && !(idx in links) && !(idx in names) && (
                            <button type="button" onClick={() => setNames((n) => ({ ...n, [idx]: nameOf(idx) }))} className="py-1 font-sat text-[12px] text-esk-subtle underline-offset-2 hover:text-white hover:underline">
                              · Renomear
                            </button>
                          )}
                        </div>
                        {(on ? bankNameOf(idx) : it.bankName) && <p className="truncate pl-[70px] font-sat text-[12px] leading-[1.4] text-esk-subtle">No banco: {on ? bankNameOf(idx) : it.bankName}</p>}
                        {on && idx in names && (
                          <div className="flex flex-col pt-2 pl-[70px]">
                            <div className="flex items-center gap-2">
                              <input
                                aria-label={`Novo nome de ${it.name}`}
                                className="min-w-0 flex-1 rounded-[12px] bg-esk-elevated px-3 py-2 font-sat text-[14px] text-white outline-none ring-1 ring-esk-track focus:ring-esk-lime"
                                value={names[idx]}
                                maxLength={120}
                                placeholder={it.name}
                                onChange={(e) => setNames((n) => ({ ...n, [idx]: e.target.value }))}
                              />
                              <button
                                type="button"
                                onClick={() => {
                                  setNames((n) => Object.fromEntries(Object.entries(n).filter(([k2]) => Number(k2) !== idx)))
                                  setAlwaysName((prev) => {
                                    const next = new Set(prev)
                                    next.delete(idx)
                                    return next
                                  })
                                }}
                                className="shrink-0 font-sat text-[12px] text-esk-subtle hover:text-white"
                              >
                                Desfazer
                              </button>
                            </div>
                            {typedName(idx) && typedName(idx) !== it.name && !nameRuleExists(idx) && (
                              <AlwaysToggle
                                text="Sempre usar esse nome"
                                on={alwaysName.has(idx)}
                                note={`Nas próximas importações, “${it.name}” já entra como “${typedName(idx)}”. O nome do banco continua guardado${alsoHere(sameKey(idx, (j) => !(j in names) && alwaysNames.get(ruleKey(found.items[j].name)) !== undefined))}.`}
                                onChange={(v) =>
                                  setAlwaysName((prev) => {
                                    const next = new Set(prev)
                                    if (v) next.add(idx)
                                    else next.delete(idx)
                                    return next
                                  })
                                }
                              />
                            )}
                          </div>
                        )}
                        {why && <p className="pl-[70px] font-sat text-[12px] leading-[1.4] text-esk-lilac">{why}</p>}
                        {on && canAlways(idx) && !ruleExists(idx) && (
                          <AlwaysToggle
                            text="Sempre classificar assim"
                            on={always.has(idx)}
                            note={`Nas próximas importações, esse nome já entra em ${categoryMeta(state, cats[idx]!).label}${alsoHere(sameKey(idx, (j) => fromAlways(j) !== undefined))}.`}
                            onChange={(v) =>
                              setAlways((prev) => {
                                const next = new Set(prev)
                                if (v) next.add(idx)
                                else next.delete(idx)
                                return next
                              })
                            }
                          />
                        )}
                        {match.status === 'similar' && <SameOrNot
                          options={match.options ?? [match.tx!]}
                          current={candidateOf(idx)!}
                          linked={idx in links}
                          added={on}
                          bankAmount={bankAmountOf(idx)}
                          hidden={hidden}
                          onPick={(id) => {
                            setPicks((p) => ({ ...p, [idx]: id }))
                            if (idx in links) setLinks((l) => ({ ...Object.fromEntries(Object.entries(l).filter(([, v]) => v !== id)), [idx]: id }))
                          }}
                          onSame={() => link(idx, true)}
                          onDifferent={() => link(idx, false)}
                        />}
                        {k === 'expense' && category === null && found.guesses[idx].options.length > 0 && (
                          <div className="flex flex-wrap gap-2 pt-2 pl-[70px]">
                            {found.guesses[idx].options.map((c) => (
                              <Chip key={c} active={false} onClick={() => setCats((prev) => ({ ...prev, [idx]: c }))}>
                                {categoryMeta(state, c).label}
                              </Chip>
                            ))}
                          </div>
                        )}
                      </li>
                    )
                      })}</ul>
                      {all.length > FIRST && (
                        <LinkButton
                          onClick={() => {
                            const next = new Set(expanded)
                            if (!next.delete(g)) next.add(g)
                            setExpanded(next)
                          }}
                        >
                          {expanded.has(g) ? 'Mostrar menos' : `Ver mais (${all.length - FIRST})`}
                        </LinkButton>
                      )}
                    </section>
                  )
                })}

                {transfersMissing > 0 && (
                  <Note tone="lilac">
                    Escolha a outra conta {transfersMissing === 1 ? 'da transferência marcada' : `das ${transfersMissing} transferências marcadas`} para confirmar.
                  </Note>
                )}
                {pendingItems > 0 && (
                  <Note tone="lilac">
                    {pendingItems === 1 ? '1 gasto marcado está' : `${pendingItems} gastos marcados estão`} sem categoria. Você pode importar assim e classificar depois na Home.
                  </Note>
                )}

                {beforeBase.length > 0 && (
                  <div className="flex flex-col gap-2" role="group" aria-labelledby="before-base">
                    <p id="before-base" className="font-sat text-[15px] leading-[1.4] font-medium text-white">
                      {beforeBase.length === 1 ? '1 lançamento é' : `${beforeBase.length} lançamentos são`} de até {longDate(base)}
                      {card
                        ? `. Já ${beforeBase.length === 1 ? 'estava' : 'estavam'} no valor da fatura que você informou?`
                        : `, quando você ${base === account?.reconciledOn ? 'conferiu o saldo' : 'cadastrou a conta'}. Já ${beforeBase.length === 1 ? 'estava' : 'estavam'} no saldo?`}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Chip active={counted === true} onClick={() => setCounted(true)}>
                        {card ? 'Sim, já estavam' : 'Já estavam no saldo'}
                      </Chip>
                      <Chip active={counted === false} onClick={() => setCounted(false)}>
                        {card ? 'Não, somar' : 'Ainda não'}
                      </Chip>
                    </div>
                    <p className="font-sat text-[13px] leading-[1.45] text-esk-subtle">
                      {counted === null
                        ? 'Escolha uma opção para confirmar.'
                        : counted
                          ? card
                            ? 'Entram no histórico e nos relatórios, sem somar de novo na fatura.'
                            : 'Entram no histórico e nos relatórios, sem mexer no saldo de novo.'
                          : card
                            ? 'Somam na fatura como as outras compras.'
                            : 'Mexem no saldo como os outros lançamentos.'}
                    </p>
                  </div>
                )}
                {check && (
                  <Note tone={check.diff === 0 ? undefined : 'lilac'}>
                    {check.diff === 0 ? (
                      <>
                        <span className="text-white">Saldo com o banco: bateu.</span> Em {longDate(check.day)}, a conta fica com {privateMoney(brl(check.okiva), hidden)} no Okiva, igual ao banco.
                      </>
                    ) : (
                      <>
                        <span className="text-white">Saldo com o banco: diferença de {privateMoney(brl(Math.abs(check.diff)), hidden)}.</span> Em {longDate(check.day)}, o banco informa {privateMoney(brl(check.bank), hidden)} e o Okiva fica com {privateMoney(brl(check.okiva), hidden)} depois de importar.
                        {check.left > 0 && ` ${check.left === 1 ? '1 lançamento do arquivo está desmarcado' : `${check.left} lançamentos do arquivo estão desmarcados`} (${check.leftSum < 0 ? '−' : '+'} ${privateMoney(brl(Math.abs(check.leftSum)), hidden)}).`}
                        {check.onlyHere > 0 && ` ${check.onlyHere === 1 ? '1 lançamento seu desse período não está' : `${check.onlyHere} lançamentos seus desse período não estão`} no arquivo.`}
                        {counted === true && beforeBase.length > 0 && ` ${beforeBase.length === 1 ? 'O marcado' : `Os ${beforeBase.length} marcados`} como “já estavam no saldo” não ${beforeBase.length === 1 ? 'mexe' : 'mexem'} no saldo.`}
                        {' '}O Okiva não cria ajuste sozinho: se precisar, use “Conferir saldo” na conta.
                      </>
                    )}
                  </Note>
                )}
                {linkedIdx.length > 0 && (
                  <Note>
                    {linkedIdx.length === 1 ? '1 lançamento seu será ligado' : `${linkedIdx.length} lançamentos seus serão ligados`} ao do banco: {linkedIdx.length === 1 ? 'fica' : 'ficam'} com o seu nome e categoria e não {linkedIdx.length === 1 ? 'entra' : 'entram'} de novo.
                  </Note>
                )}
                {card && (selected.size > 0 || linkDelta !== 0) && (
                  <Note>
                    Fatura do cartão no Okiva: {privateMoney(brl(card.invoice), hidden)} → <span className="text-white">{privateMoney(brl(card.invoice + delta), hidden)}</span>. Compras somam e estornos diminuem. O total das compras deste arquivo, menos estornos, é {privateMoney(brl(found.total), hidden)}.
                  </Note>
                )}
                {cardTotal && (
                  <Note>
                    O banco informa o total de {privateMoney(brl(cardTotal.bank), hidden)} e {cardTotal.onlyPurchases ? 'a soma só das compras, sem descontar estornos,' : 'a soma do arquivo'} dá {privateMoney(brl(cardTotal.sum), hidden)}.
                    {cardTotal.diff === 0
                      ? ' Bateu.'
                      : ` Diferença de ${privateMoney(brl(Math.abs(cardTotal.diff)), hidden)}: pode ser arredondamento do banco ou um lançamento que não veio no arquivo. É só informação, nada muda por causa disso.`}
                  </Note>
                )}
                {found.items.length > 0 && groups.have.length === found.items.length && <Note>Tudo deste arquivo já está no Okiva. Não há nada novo para importar.</Note>}
                <PrimaryButton disabled={(selected.size === 0 && linkedIdx.length === 0) || (beforeBase.length > 0 && counted === null) || transfersMissing > 0} onClick={confirm} loading={pending === 'confirm'} loadingText="Salvando lançamentos…">
                  {selected.size === 0 ? (
                    `Ligar ${linkedIdx.length} ${linkedIdx.length === 1 ? 'lançamento' : 'lançamentos'}`
                  ) : (
                    <>
                      Confirmar {selected.size} {selected.size === 1 ? 'lançamento' : 'lançamentos'} ·{' '}
                      {statement || selectedTotal < 0 ? `${selectedTotal < 0 ? '− ' : '+ '}${privateMoney(brl(Math.abs(selectedTotal)), hidden)}` : privateMoney(brl(selectedTotal), hidden)}
                    </>
                  )}
                </PrimaryButton>
              </div>
            )}
          </div>
        </div>
      </Page>
    </div>
  )
}

/** Parecido com algo que a pessoa já lançou: ela diz se é o mesmo (liga) ou se são diferentes (entra). */
function SameOrNot(p: {
  options: Transaction[]
  current: Transaction
  linked: boolean
  added: boolean
  bankAmount?: number
  hidden: boolean
  onPick: (id: string) => void
  onSame: () => void
  onDifferent: () => void
}) {
  const t = p.current
  const describe = (x: Transaction) => `${x.name} · ${longDate(x.date)} · ${privateMoney(brl(Math.abs(x.amount)), p.hidden)}${x.recurrenceId ? ' · recorrente' : ''}`
  return (
    <div className="flex flex-col gap-2 pt-2 pl-[70px]">
      {p.options.length > 1 ? (
        <label className="flex flex-col gap-1 font-sat text-[12px] text-esk-lilac">
          Parece com um destes que você já lançou:
          <select
            value={t.id}
            onChange={(e) => p.onPick(e.target.value)}
            className="cursor-pointer rounded-[10px] bg-esk-row px-2 py-1 font-sat text-[12px] text-white outline-none"
          >
            {p.options.map((x) => (
              <option key={x.id} value={x.id} className="bg-esk-elevated text-white">
                {describe(x)}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <p className="font-sat text-[12px] leading-[1.4] text-esk-lilac">Parece com o que você já lançou: {describe(t)}</p>
      )}
      <div className="flex flex-wrap gap-2">
        <Chip active={p.linked} onClick={p.onSame}>
          É o mesmo
        </Chip>
        <Chip active={p.added} onClick={p.onDifferent}>
          São diferentes
        </Chip>
      </div>
      <p className="font-sat text-[12px] leading-[1.4] text-esk-subtle">
        {p.linked
          ? p.bankAmount !== undefined
            ? `Fica o seu lançamento, com o valor do banco: ${privateMoney(brl(Math.abs(t.amount)), p.hidden)} → ${privateMoney(brl(p.bankAmount), p.hidden)}. Desfazer a importação volta o seu valor.`
            : 'Fica o seu lançamento, com nome e categoria, marcado como conferido com o banco.'
          : p.added
            ? 'Este entra como novo, além do seu.'
            : p.bankAmount !== undefined
              ? `O valor é diferente (${privateMoney(brl(p.bankAmount), p.hidden)} no banco). Se for o mesmo, o seu passa para o valor do banco.`
              : 'Escolha uma opção. Sem escolha, fica de fora.'}
      </p>
    </div>
  )
}

function Skeleton({ active }: { active: boolean }) {
  return <span className={cx('inline-block h-[14px] w-[44px] rounded-[7px]', active ? 'skeleton-shimmer animate-shimmer' : 'bg-esk-track')} aria-label={active ? 'Carregando' : 'Aguardando'} />
}

function Note({ children, tone }: { children: ReactNode; tone?: 'lilac' }) {
  return (
    <p className={cx('rounded-[18px] px-4 py-3 font-sat text-[13px] leading-[1.45] ring-1', tone === 'lilac' ? 'bg-esk-lilac/10 text-esk-lilac ring-esk-lilac/30' : 'bg-esk-elevated text-esk-muted ring-esk-track')}>
      {children}
    </p>
  )
}

/** CSV que o app não reconheceu: a pessoa diz qual coluna é o quê, e o app lembra nesse formato. */
function ColumnPicker({ table, onUse }: { table: CsvTable; onUse: (m: CsvMapping) => void }) {
  const [map, setMap] = useState<Pick<CsvMapping, 'date' | 'name' | 'amount'>>({ date: -1, name: -1, amount: -1 })
  const fields = [
    ['date', 'Data'],
    ['name', 'Descrição'],
    ['amount', 'Valor'],
  ] as const
  const ready = map.date >= 0 && map.name >= 0 && map.amount >= 0 && new Set(Object.values(map)).size === 3
  return (
    <div className="mt-4 flex flex-col gap-4 rounded-[26px] bg-esk-surface p-5">
      <p className="font-sat text-[15px] leading-[1.4] text-white">Não reconhecemos as colunas deste CSV. Diga qual é qual; o Okiva lembra na próxima vez.</p>
      {fields.map(([key, label]) => (
        <label key={key} className="flex flex-col gap-1 font-sat text-[13px] text-esk-subtle">
          {label}
          <select
            value={map[key]}
            onChange={(e) => setMap((m) => ({ ...m, [key]: Number(e.target.value) }))}
            className="cursor-pointer rounded-[14px] bg-esk-elevated px-4 py-3 font-sat text-[15px] text-white outline-none ring-1 ring-esk-track focus:ring-esk-lime"
          >
            <option value={-1}>Escolher coluna…</option>
            {table.header.map((h, i) => (
              <option key={i} value={i}>
                {h || `Coluna ${i + 1}`}
                {table.rows[0]?.[i] ? ` · ex.: ${table.rows[0][i].slice(0, 28)}` : ''}
              </option>
            ))}
          </select>
        </label>
      ))}
      <PrimaryButton disabled={!ready} onClick={() => onUse({ ...map })}>
        Ler arquivo
      </PrimaryButton>
    </div>
  )
}

/** "Sempre classificar assim" / "Sempre usar esse nome": vale para as próximas importações desse nome. */
function AlwaysToggle({ text, on, note, onChange }: { text: string; on: boolean; note: string; onChange: (on: boolean) => void }) {
  return (
    <div className="flex flex-col gap-1 pt-2 pl-[70px]">
      <button
        type="button"
        role="switch"
        aria-checked={on}
        onClick={() => onChange(!on)}
        className={cx(
          'flex w-fit items-center gap-[6px] rounded-full px-3 py-[5px] font-sat text-[12px] transition',
          on ? 'bg-esk-lime text-esk-ink' : 'text-esk-text-2 ring-1 ring-esk-track hover:text-white',
        )}
      >
        <span className={cx('grid size-[14px] place-items-center rounded-[4px]', on ? 'bg-esk-ink/15' : 'ring-1 ring-esk-subtle')}>{on && <Check size={11} strokeWidth={2.6} />}</span>
        {text}
      </button>
      {on && <p className="font-sat text-[12px] leading-[1.4] text-esk-subtle">{note}</p>}
    </div>
  )
}

/** Senha do PDF: usada só para abrir o arquivo no aparelho. Não é guardada nem enviada. */
function PdfPassword({ wrong, onUse }: { wrong: boolean; onUse: (password: string) => void }) {
  const [value, setValue] = useState('')
  return (
    <form
      className="mt-4 flex flex-col gap-4 rounded-[26px] bg-esk-surface p-5"
      onSubmit={(e) => {
        e.preventDefault()
        if (value) onUse(value)
      }}
    >
      <p className="font-sat text-[15px] leading-[1.4] text-white">
        Esse PDF tem senha. Muitos bancos usam parte do CPF; confira no e-mail ou no app do banco. A senha só abre o arquivo aqui no seu aparelho: o Okiva não guarda nem envia.
      </p>
      <label className="flex flex-col gap-1 font-sat text-[13px] text-esk-subtle">
        Senha do PDF
        <input
          type="password"
          name="pdf-password"
          // Não é senha do Okiva: evita que o navegador ofereça salvar ou sugerir no login
          autoComplete="one-time-code"
          data-1p-ignore
          data-lpignore="true"
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          aria-invalid={wrong || undefined}
          aria-describedby={wrong ? 'pdf-pass-error' : undefined}
          className="rounded-[14px] bg-esk-elevated px-4 py-3 font-sat text-[15px] text-white outline-none ring-1 ring-esk-track focus:ring-esk-lime"
        />
      </label>
      {wrong && (
        <p id="pdf-pass-error" role="alert" className="font-sat text-[14px] text-esk-lilac">
          Senha incorreta. Confira e tente de novo.
        </p>
      )}
      <PrimaryButton type="submit" disabled={!value}>
        Abrir PDF
      </PrimaryButton>
    </form>
  )
}
