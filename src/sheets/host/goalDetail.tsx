/**
 * Detalhe da meta: guardado, previsão, onde está o dinheiro, rendimento, ritmo e histórico. Também a retirada.
 */
import { useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { Chip, cx, Field, LinkButton, MoneyInput, PrimaryButton, ProgressBar, Sheet } from '../../components/ui'
import { brl, brlShort, deadlineLabel, longDate, pct, privateMoney } from '../../lib/format'
import { forecastText, moveKind, monthsText, monthsToGoal } from '../../lib/goals'
import { round2 } from '../../lib/ledger'
import { goalsApi } from '../../services/finance'
import { useRates } from '../../services/rates'
import { goalAccount, goalForecast, goalHistory } from '../../state/goals'
import { accountBalance, accountLabel, todayISO, useStore } from '../../state/store'
import { useMutation } from '../../state/useMutation'
import { useUI } from '../../state/ui'
import type { GoalDeposit } from '../../types'
import { useLast } from '../money/common'
import { AccountPick, OvercommitNotice, RateSuggestion, rateText, yieldText } from './goalPlace'
import { Notice } from './income'

export const MOVE_LABEL = { deposit: 'Guardado', withdraw: 'Retirada', yield: 'Rendimento', adjust: 'Acerto' } as const

export const moveAmount = (d: GoalDeposit, hidden: boolean) => `${d.amount >= 0 ? '+' : '−'} ${privateMoney(brl(Math.abs(d.amount)), hidden)}`

function Row({ label, value, onClick }: { label: string; value: string; onClick?: () => void }) {
  const Tag = onClick ? 'button' : 'div'
  return (
    <Tag type={onClick ? 'button' : undefined} onClick={onClick} className={cx('flex w-full items-center justify-between gap-4 py-4 text-left font-sat text-[15px]', onClick && 'transition hover:opacity-80')}>
      <span className="shrink-0 text-esk-muted">{label}</span>
      <span className="flex min-w-0 items-center gap-1 text-right font-medium text-white">
        <span className="min-w-0">{value}</span>
        {onClick && <ChevronRight size={15} className="shrink-0 text-esk-subtle" aria-hidden />}
      </span>
    </Tag>
  )
}

export function GoalDetailSheet({ close, id }: { close: () => void; id: string }) {
  const { state } = useStore()
  const { openSheet } = useUI()
  const market = useRates()
  const hidden = state.hideBalance
  const [more, setMore] = useState(false)
  const [all, setAll] = useState(false)
  const goal = useLast(state.goals.find((g) => g.id === id))
  if (!goal) return null
  const account = goalAccount(state, goal)
  const f = goalForecast(state, goal, market)
  const history = goalHistory(state, goal.id)
  const shown = all ? history : history.slice(0, 5)
  const yields = f.rates.high > 0
  const self = { type: 'goalDetail', id: goal.id } as const
  const reached = f.fast === 0

  return (
    <Sheet title={goal.name} onClose={close}>
      <div className="flex flex-col gap-5">
        <div className="flex flex-col gap-3 rounded-[24px] bg-esk-elevated p-5">
          <div className="flex items-baseline justify-between gap-3 font-sat text-[13px] text-esk-muted">
            <span>{state.featuredGoalId === goal.id ? 'Meta principal' : 'Guardado'}</span>
            <span>{[`${pct(goal.saved, goal.target)}%`, deadlineLabel(goal.deadline)].filter(Boolean).join(' · ')}</span>
          </div>
          <p className="font-sat text-[32px] leading-none font-medium tracking-[-1.2px] text-white">
            {privateMoney(brl(goal.saved), hidden)} <span className="text-[14px] tracking-normal text-esk-muted">de {privateMoney(brlShort(goal.target), hidden)}</span>
          </p>
          <ProgressBar value={pct(goal.saved, goal.target)} />
          <p className="font-sat text-[15px] font-medium text-esk-lime">
            {forecastText(f) ?? (f.average > 0 ? 'Nesse ritmo a meta ainda fica longe' : 'Guarde a primeira vez para ver a previsão')}
          </p>
          {!reached && (f.average > 0 || f.fast !== null) && (
            <p className="font-sat text-[13px] leading-[1.45] text-esk-muted">
              {f.average > 0 ? `Guardando ${privateMoney(brl(f.average), hidden)} por mês${yields ? ', com rendimento' : ''}.` : 'Só com o rendimento, sem guardar mais.'}{' '}
              <LinkButton aria-expanded={more} onClick={() => setMore((v) => !v)}>
                {more ? 'Fechar' : 'Saiba mais'}
              </LinkButton>
            </p>
          )}
          {more && (
            <ul className="flex animate-rise list-disc flex-col gap-1 pl-4 font-sat text-[13px] leading-[1.45] text-esk-muted">
              <li>O ritmo é a média do que você guardou nos últimos 6 meses. Retiradas e rendimentos não entram.</li>
              {yields ? (
                <>
                  <li>
                    Rendimento usado: {yieldText(account)}, entre {rateText(f.rates.low * 100)} e {rateText(f.rates.high * 100)}. O menor considera os juros caindo, como o mercado espera.
                  </li>
                  {account?.yieldKind === 'cdi' && <li>Já desconta 15% de imposto sobre o que render.</li>}
                  <li>Sem rendimento: {f.flat === null ? 'não chega só com esse ritmo' : `cerca de ${monthsText(f.flat)}`}.</li>
                </>
              ) : (
                <li>Sem rendimento informado. Se esse dinheiro rende, informe em Rendimento.</li>
              )}
              <li>É uma estimativa: os juros e o que você guarda podem mudar.</li>
            </ul>
          )}
        </div>

        {account ? (
          <>
            <OvercommitNotice accountId={account.id} />
            <RateSuggestion accountId={account.id} />
            <div className="grid grid-cols-2 gap-3">
              <PrimaryButton onClick={() => openSheet({ type: 'save', goalId: goal.id })}>Guardar</PrimaryButton>
              <PrimaryButton tone="dark" disabled={goal.saved <= 0} onClick={() => openSheet({ type: 'withdraw', goalId: goal.id })}>
                Retirar
              </PrimaryButton>
            </div>
            <PrimaryButton tone="dark" onClick={() => openSheet({ type: 'reconcile', accountId: account.id, back: self })}>
              Atualizar valor
            </PrimaryButton>
          </>
        ) : (
          <div className="flex flex-col gap-3 rounded-[22px] bg-esk-warning/10 p-4">
            <p className="font-sat text-[14px] leading-[1.45] text-esk-warning">Falta dizer em que conta está este dinheiro. Nada muda até você escolher, mas para guardar mais é preciso dizer.</p>
            <PrimaryButton onClick={() => openSheet({ type: 'linkGoal', goalId: goal.id })}>Dizer onde está</PrimaryButton>
          </div>
        )}

        <div className="flex flex-col divide-y divide-esk-border rounded-[24px] bg-esk-elevated px-5">
          {account && (
            <>
              <Row label="Onde está" value={accountLabel(state, account.id)} onClick={() => openSheet({ type: 'linkGoal', goalId: goal.id })} />
              <Row
                label="Parte da meta"
                value={`${privateMoney(brl(goal.saved), hidden)} de ${privateMoney(brl(accountBalance(state, account.id)), hidden)}`}
                onClick={() => openSheet({ type: 'goalParts', accountId: account.id, back: self })}
              />
              <Row label="Rendimento" value={yieldText(account)} onClick={() => openSheet({ type: 'yield', accountId: account.id, back: self })} />
            </>
          )}
          <Row label="Ritmo mensal" value={f.average > 0 ? `${privateMoney(brl(f.average), hidden)} por mês` : 'Ainda sem ritmo'} />
          <Row label="Nome, valor e data" value="Editar" onClick={() => openSheet({ type: 'goal', id: goal.id })} />
        </div>

        <div className="flex flex-col items-start gap-2">
          <p className="font-sat text-[13px] font-medium text-esk-muted">Histórico{history.length ? ` (${history.length})` : ''}</p>
          {history.length === 0 ? (
            <p className="w-full rounded-[18px] bg-esk-elevated px-4 py-3 font-sat text-[13px] text-esk-subtle">Nada ainda. Use Guardar para registrar a primeira vez.</p>
          ) : (
            <div className="flex w-full flex-col rounded-[22px] bg-esk-elevated px-4">
              {shown.map((d, i) => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => openSheet({ type: 'deposit', id: d.id })}
                  className={cx('flex items-center justify-between gap-3 py-3 text-left transition hover:opacity-80', i > 0 && 'border-t border-esk-border')}
                >
                  <span className="flex flex-col font-sat">
                    <span className="text-[14px] text-white">{MOVE_LABEL[moveKind(d)]}</span>
                    <span className="text-[12px] text-esk-subtle">{longDate(d.date)}</span>
                  </span>
                  <span className={cx('flex items-center gap-1 font-sat text-[15px] font-medium', d.amount < 0 ? 'text-esk-text-2' : 'text-white')}>
                    {moveAmount(d, hidden)}
                    <ChevronRight size={15} className="text-esk-subtle" aria-hidden />
                  </span>
                </button>
              ))}
            </div>
          )}
          {history.length > 5 && <LinkButton onClick={() => setAll((v) => !v)}>{all ? 'Mostrar menos' : `Ver todos (${history.length})`}</LinkButton>}
          {!!goal.initialSaved && <p className="font-sat text-[12px] text-esk-subtle">Começou com {privateMoney(brl(goal.initialSaved), hidden)}. Esse valor não entra no ritmo.</p>}
        </div>
      </div>
    </Sheet>
  )
}

/* ------------------------------------------------------------ Retirar */

export function WithdrawSheet({ close, goalId }: { close: () => void; goalId: string }) {
  const { state, dispatch } = useStore()
  const { openSheet } = useUI()
  const { run, pending } = useMutation()
  const market = useRates()
  const hidden = state.hideBalance
  // A meta de quando abriu: depois de salvar, a folha ainda fica um instante na tela
  const [goal] = useState(() => state.goals.find((g) => g.id === goalId))
  const account = goal ? goalAccount(state, goal) : undefined
  const [amount, setAmount] = useState(0)
  /** '' = deixar livre na própria conta */
  const [to, setTo] = useState('')
  const [tries, setTries] = useState(0)
  if (!goal || !account) return null
  const back = () => (state.goals.some((g) => g.id === goalId) ? openSheet({ type: 'goalDetail', id: goalId }) : close())
  const money = (n: number) => privateMoney(brl(n), hidden)
  const label = accountLabel(state, account.id)
  const error = amount <= 0 ? 'Informe o valor.' : amount > goal.saved ? `A meta tem ${money(goal.saved)}.` : undefined
  const f = goalForecast(state, goal, market)
  const after = !error ? monthsToGoal(round2(goal.saved - amount), goal.target, f.average, f.rates.high) : null
  const delay = after !== null && f.fast !== null ? after - f.fast : 0
  const balance = accountBalance(state, account.id)

  async function save() {
    setTries((n) => n + 1)
    if (error || !goal || !account) return
    const tx = to
      ? {
          kind: 'transfer' as const,
          name: `Retirada de ${goal.name}`.slice(0, 40),
          category: null,
          method: { type: 'pix' as const },
          accountId: account.id,
          transferAccountId: to,
          date: todayISO(),
          amount,
          source: 'manual' as const,
        }
      : null
    const ok = await run(
      'save',
      () => goalsApi.saveMoves(tx, [{ goalId: goal.id, kind: 'withdraw', amount: -amount }], todayISO()),
      (r) => dispatch({ type: 'goalMoves', ...r }),
      to ? `${money(amount)} para ${accountLabel(state, to)}` : `${money(amount)} livres em ${label}`,
    )
    if (ok) back()
  }

  return (
    <Sheet title={`Retirar de ${goal.name}`} onClose={back}>
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault()
          save()
        }}
      >
        <Field label="Quanto?" htmlFor="withdraw" error={tries || amount > goal.saved ? error : undefined} attempt={tries}>
          <MoneyInput id="withdraw" value={amount} onChange={setAmount} large autoFocus />
          <p className="font-sat text-[12px] text-esk-subtle">A meta tem {money(goal.saved)}.</p>
        </Field>
        <Field label="Para qual conta?">
          <div className="flex flex-wrap gap-2">
            <Chip active={!to} onClick={() => setTo('')}>
              Deixar livre em {label}
            </Chip>
          </div>
          <AccountPick value={to} onChange={setTo} exclude={account.id} />
          <p className="font-sat text-[12px] leading-[1.45] text-esk-subtle">
            {to ? 'Registra uma transferência: o total não muda.' : 'O dinheiro continua na mesma conta, só deixa de ser desta meta.'} Se for gastar, lance o gasto normalmente depois.
          </p>
        </Field>
        {!error && delay > 0 && <Notice>Esta retirada adia sua meta em cerca de {monthsText(delay)}.</Notice>}
        {!error && after === null && <Notice>Sua meta fica com {money(round2(goal.saved - amount))} guardados.</Notice>}
        {to && !error && amount > balance && (
          <Notice>
            {label} tem {money(balance)} e fica negativa.
          </Notice>
        )}
        <PrimaryButton type="submit" loading={pending === 'save'}>
          Retirar
        </PrimaryButton>
      </form>
    </Sheet>
  )
}
