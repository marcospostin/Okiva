import { FileText } from 'lucide-react'
import { Asset } from '../components/icons'
import { EmptyState, LinkButton, ListPanel, ListRow, Page, PrimaryButton, ProgressBar, RoundButton, ScreenHeader, SectionHeader } from '../components/ui'
import { brl, brlShort, longDate, parseISO, pct, privateMoney, relativeDay } from '../lib/format'
import { cardCycle, invoiceCredit, invoiceDue } from '../lib/ledger'
import { cardsApi } from '../services/finance'
import { accountLabel, cardShort, daysUntilDue, todayISO, useStore } from '../state/store'
import { useUI } from '../state/ui'
import type { Card } from '../types'

const CARD_BG: Record<Card['color'], string> = {
  gradient: 'var(--esk-gradient-wallet)',
  lilac: 'linear-gradient(#bbaaf8, #bbaaf8)',
  offwhite: 'linear-gradient(#f1f1ee, #f1f1ee)',
}
/** Colors follow stack position (front first), so neighbours never share a color. */
const STACK_COLORS: Card['color'][] = ['gradient', 'lilac', 'offwhite']
const CARD_H = 214
const dueLabel = (d: number) => (d < 0 ? `Venceu há ${-d} ${d === -1 ? 'dia' : 'dias'}` : d === 0 ? 'Vence hoje' : `Vence em ${d} ${d === 1 ? 'dia' : 'dias'}`)
const OFFSET = 46

export default function Cards() {
  const { state, dispatch } = useStore()
  const { openSheet } = useUI()
  const hidden = state.hideBalance
  const ordered = state.cardOrder.map((id) => state.cards.find((c) => c.id === id)).filter(Boolean) as Card[]
  const front = ordered[ordered.length - 1]
  // Limite usado = fatura + parcelas futuras do cartão (igual ao banco: a compra parcelada ocupa o limite todo)
  const future = front
    ? state.transactions
        .filter((t) => t.method.type === 'card' && t.method.cardId === front.id && (t.kind ?? 'expense') === 'expense' && t.date > todayISO())
        .reduce((sum, t) => sum + t.amount, 0)
    : 0
  // Crédito (pagou a mais) libera limite até ser usado: R$ 5.000 + R$ 200 de crédito = R$ 5.200
  const credit = front ? invoiceCredit(front) : 0
  const committed = front ? invoiceDue(front) + future : 0
  const limit = front ? front.limit + credit : 0
  const used = front ? pct(committed, limit) : 0
  const cycleOf = (c: Card) => cardCycle(c, state.transactions, todayISO())
  const until = (c: Card) => daysUntilDue(c, state.transactions)
  const frontCycle = front ? cycleOf(front) : null
  const upcoming = [...state.cards].sort((a, b) => until(a) - until(b))

  const addCard = (
    <RoundButton label="Novo cartão" onClick={() => openSheet({ type: 'card' })}>
      <Asset name="5e25d.svg" size={19} />
    </RoundButton>
  )

  return (
    <div className="min-h-[calc(100dvh-var(--tabbar-space,0px))] bg-esk-bg-2">
      <Page>
        <ScreenHeader title="Meus cartões" action={addCard} />

        {ordered.length === 0 ? (
          <div className="pt-6">
            <EmptyState
              title="Nenhum cartão ainda"
              text="Cadastre apelido, final e limite. A fatura você digita à mão."
              action={
                <PrimaryButton className="mt-2 max-w-[240px]" onClick={() => openSheet({ type: 'card' })}>
                  Novo cartão
                </PrimaryButton>
              }
            />
          </div>
        ) : (
          <div className="grid gap-x-12 wide:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] md:pt-4 lg:gap-x-16 wide:3xl:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
            <div className="md:max-w-[520px]">
              {/* Wallet stack: tapping brings the next card to the front */}
              <div className="pt-6">
                <button
                  type="button"
                  onClick={() => {
                    if (ordered.length < 2) return
                    const front = state.cardOrder[state.cardOrder.length - 1]
                    dispatch({ type: 'cycleCards' })
                    // Order is a preference: saved in the background, never blocks the tap
                    cardsApi.reorder([front, ...state.cardOrder.slice(0, -1)]).catch(() => undefined)
                  }}
                  aria-label={`Cartão da frente: ${cardShort(front)}. Toque para trocar.`}
                  className="relative block w-full text-left transition-transform duration-200 active:scale-[0.985]"
                  style={{ height: CARD_H + (ordered.length - 1) * OFFSET }}
                >
                  {ordered.map((c, i) => {
                    const isFront = i === ordered.length - 1
                    const cycle = isFront ? frontCycle : null
                    const closed = !!cycle && cycle.closed > 0
                    return (
                      <div
                        key={c.id}
                        className="absolute inset-x-0 flex flex-col rounded-[32px] px-[22px] py-5 text-esk-ink shadow-[0_-8px_24px_rgba(0,0,0,0.25)] transition-[top,transform] duration-500 ease-[cubic-bezier(0.2,0.8,0.2,1)]"
                        style={{ top: i * OFFSET, height: CARD_H, backgroundImage: CARD_BG[STACK_COLORS[(ordered.length - 1 - i) % STACK_COLORS.length]], zIndex: i }}
                      >
                        <div className="flex items-start justify-between font-sat text-[15px] font-medium">
                          <span>{cardShort(c)}</span>
                          <span>•• {c.last4}</span>
                        </div>
                        {isFront && (
                          <div className="mt-auto animate-fade-in">
                            <p className="flex items-baseline justify-between gap-3 font-sat text-[15px] font-medium">
                              <span>{!cycle ? 'Fatura atual' : closed ? 'Fatura fechada' : 'Fatura aberta'}</span>
                              <span className="text-[13px] opacity-70">{cycle && !closed ? `Fecha em ${relativeDay(cycle.closesOn, parseISO(todayISO()))}` : dueLabel(until(c))}</span>
                            </p>
                            <p className="pt-[6px] font-sat text-[46px] leading-[46px] font-medium tracking-[-2.07px] whitespace-nowrap">
                              {privateMoney(brlShort(closed ? cycle!.closed : invoiceDue(c)), hidden)}
                            </p>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </button>
              </div>

              <div className="pt-[22px]">
                {frontCycle && frontCycle.closed > 0 && (
                  <dl className="mb-5 flex flex-col gap-2 rounded-[18px] bg-esk-surface px-4 py-3 font-sat text-[14px]">
                    <div className="flex justify-between gap-3">
                      <dt className="text-esk-muted">Fatura aberta · fecha {relativeDay(frontCycle.closesOn, parseISO(todayISO()))}</dt>
                      <dd className="font-medium whitespace-nowrap text-white">{privateMoney(brl(frontCycle.open), hidden)}</dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-esk-muted">Total do cartão</dt>
                      <dd className="font-medium whitespace-nowrap text-white">{privateMoney(brl(front.invoice), hidden)}</dd>
                    </div>
                  </dl>
                )}
                <div className="flex items-start justify-between font-sat text-[15px]">
                  <span className="text-esk-muted">Limite usado</span>
                  <span className="font-medium text-white">{used}%</span>
                </div>
                <ProgressBar value={used} className="mt-[10px]" />
                {credit > 0 && (
                  <p className="mt-3 rounded-[18px] bg-esk-positive/10 px-4 py-3 font-sat text-[13px] leading-[1.4] text-esk-text-2">
                    <span className="font-medium text-esk-positive">Crédito de {privateMoney(brl(credit), hidden)}</span> · se não for usado, vira desconto na
                    próxima fatura
                  </p>
                )}
                <p className="pt-3 font-sat text-[13px] text-esk-subtle">
                  {privateMoney(brlShort(committed), hidden)} de {privateMoney(brlShort(limit), hidden)}
                  {credit > 0 && ` (${privateMoney(brlShort(front.limit), hidden)} + ${privateMoney(brlShort(credit), hidden)} de crédito)`}
                  {future > 0 && ` · inclui ${privateMoney(brlShort(Math.round(future)), hidden)} de parcelas futuras`}
                  {ordered.length > 1 && ' · toque na pilha para trocar'}
                </p>
                <div className="flex flex-col gap-3 pt-4">
                  <PrimaryButton onClick={() => openSheet({ type: 'payInvoice', cardId: front.id })} disabled={invoiceDue(front) <= 0}>
                    {invoiceDue(front) > 0 ? `Pagar fatura ${cardShort(front)}` : 'Fatura paga'}
                  </PrimaryButton>
                  <p className="font-sat text-[12px] text-esk-subtle">Os gastos no cartão saem do saldo quando você paga a fatura.</p>
                  <div className="flex flex-wrap gap-x-5 gap-y-2">
                    <LinkButton onClick={() => openSheet({ type: 'card', id: front.id })}>Editar {cardShort(front)}</LinkButton>
                    <LinkButton onClick={() => openSheet({ type: 'reconcile', cardId: front.id })}>Conferir fatura</LinkButton>
                    <LinkButton onClick={() => openSheet({ type: 'ongoing', cardId: front.id })}>Compra parcelada de antes do Okiva</LinkButton>
                  </div>
                </div>
              </div>
            </div>

            <div className="flex flex-col gap-[18px] pt-[18px] md:pt-6">
              <SectionHeader title="Próximas faturas" />
              <ListPanel>
                {upcoming.map((c, i) => {
                  const cycle = cycleOf(c)
                  return (
                    <ListRow
                      key={c.id}
                      index={i}
                      onClick={() => openSheet({ type: 'card', id: c.id })}
                      icon={<Asset name="04670.svg" size={20} />}
                      title={cardShort(c)}
                      subtitle={`${cycle ? (cycle.closed > 0 ? 'Fechada · ' : 'Aberta · ') : ''}${dueLabel(until(c))}`}
                      value={invoiceCredit(c) > 0 ? `Crédito ${privateMoney(brlShort(invoiceCredit(c)), hidden)}` : privateMoney(brlShort(cycle && cycle.closed > 0 ? cycle.closed : c.invoice), hidden)}
                    />
                  )
                })}
              </ListPanel>
              <p className="px-1 font-sat text-[13px] text-esk-subtle">
                A fatura é o que já havia antes do Okiva mais os gastos do cartão, menos os pagamentos.
              </p>
            </div>
          </div>
        )}

        {/* History of imported files: open one to see its expenses or undo the import */}
        {state.invoices.length > 0 && (
          <section aria-label="Arquivos importados" className="flex flex-col gap-3 pt-10 wide:max-w-[calc(50%-24px)] md:pt-12">
            <h3 className="font-sat text-[17px] font-medium text-esk-muted">Arquivos importados</h3>
            <ListPanel>
              {state.invoices.map((inv, i) => {
                const card = inv.cardId ? state.cards.find((c) => c.id === inv.cardId) : undefined
                const txs = state.transactions.filter((t) => t.invoiceId === inv.id)
                const count = txs.length
                // Extrato: entradas − saídas; fatura: o total lido
                const net = inv.accountId ? txs.reduce((s, t) => s + (t.kind === 'income' ? t.amount : -t.amount), 0) : inv.total
                return (
                  <ListRow
                    key={inv.id}
                    index={i}
                    onClick={() => openSheet({ type: 'invoiceImport', id: inv.id })}
                    icon={<FileText size={19} strokeWidth={1.6} className="text-esk-text-2" aria-hidden />}
                    title={inv.fileName}
                    subtitle={`${card ? cardShort(card) : inv.accountId ? accountLabel(state, inv.accountId) : 'Sem cartão'} · ${longDate(inv.importedAt)} · ${count} ${count === 1 ? 'lançamento' : 'lançamentos'}`}
                    value={inv.accountId ? `${net < 0 ? '− ' : '+ '}${privateMoney(brlShort(Math.abs(net)), hidden)}` : privateMoney(brlShort(inv.total), hidden)}
                  />
                )
              })}
            </ListPanel>
          </section>
        )}
      </Page>
    </div>
  )
}
