/**
 * Onde está o dinheiro da meta e quanto ele rende: escolher conta, criar subconta, taxa de rendimento,
 * sugestão da taxa real e ajuste das partes de cada meta.
 */
import { useRef, useState } from 'react'
import { Chip, Field, inputClass, LinkButton, MoneyInput, PrimaryButton, Sheet } from '../../components/ui'
import { brl, privateMoney } from '../../lib/format'
import { suggestRate, yieldRates } from '../../lib/goals'
import { round2 } from '../../lib/ledger'
import { accountsApi, goalsApi, transactionsApi, type GoalMoveInput } from '../../services/finance'
import { useRates } from '../../services/rates'
import { accountFree, accountGoals, accountRealRate, goalAccount } from '../../state/goals'
import { accountBalance, accountLabel, todayISO, topAccounts, useStore } from '../../state/store'
import { useMutation } from '../../state/useMutation'
import { useUI, type SheetState } from '../../state/ui'
import type { Account, YieldKind } from '../../types'
import { AccountChips, accountOptions, useLast } from '../money/common'
import { Notice } from './income'

/* ------------------------------------------------------------ rendimento */

const decimal = (n: number) => n.toLocaleString('pt-BR', { maximumFractionDigits: 2 })
export const rateText = (monthly: number) => `${decimal(monthly)}% ao mês`

export interface YieldValue {
  kind?: YieldKind
  value?: number
}

export const yieldOf = (a?: Account): YieldValue => ({ kind: a?.yieldKind, value: a?.yieldValue })

export function yieldText(a: Pick<Account, 'yieldKind' | 'yieldValue'> | undefined) {
  switch (a?.yieldKind) {
    case 'poupanca':
      return 'Poupança'
    case 'cdi':
      return `${decimal(a.yieldValue ?? 100)}% do CDI`
    case 'lci':
      return `LCI ou LCA · ${decimal(a.yieldValue ?? 90)}% do CDI`
    case 'anual':
      return `${decimal(a.yieldValue ?? 0)}% ao ano`
    case 'real':
      return `Taxa real · ${rateText(a.yieldValue ?? 0)}`
    case 'none':
      return 'Não rende ou não sei'
    default:
      return 'Não informado'
  }
}

/** Falta o número da taxa? (só os tipos que pedem número) */
export const yieldError = (y: YieldValue) =>
  (y.kind === 'cdi' || y.kind === 'lci' || y.kind === 'anual') && !(y.value !== undefined && y.value > 0 && y.value <= (y.kind === 'anual' ? 100 : 300))
    ? 'Confira a taxa.'
    : undefined

const KINDS: { id: YieldKind; label: string; value?: number }[] = [
  { id: 'none', label: 'Não rende ou não sei' },
  { id: 'poupanca', label: 'Poupança' },
  { id: 'cdi', label: 'Caixinha, cofrinho ou CDB', value: 100 },
  { id: 'lci', label: 'LCI ou LCA', value: 90 },
  { id: 'anual', label: 'Outra taxa' },
]

function PercentInput({ id, value, onChange }: { id: string; value?: number; onChange: (v?: number) => void }) {
  const [text, setText] = useState(value === undefined ? '' : String(value).replace('.', ','))
  return (
    <input
      id={id}
      className={inputClass}
      inputMode="decimal"
      autoComplete="off"
      value={text}
      onChange={(e) => {
        const t = e.target.value
          .replace('.', ',')
          .replace(/[^\d,]/g, '')
          .replace(/(,.*),/g, '$1')
          .slice(0, 7)
        setText(t)
        const n = Number(t.replace(',', '.'))
        onChange(t && Number.isFinite(n) ? n : undefined)
      }}
    />
  )
}

export function YieldFields({ value, onChange, showError }: { value: YieldValue; onChange: (y: YieldValue) => void; showError?: boolean }) {
  const market = useRates()
  const rates = yieldRates(value.kind, value.value, market)
  return (
    <div className="flex flex-col gap-3">
      <Field label="Esse dinheiro rende? (opcional)">
        <div className="flex flex-wrap gap-2">
          {KINDS.map((k) => (
            <Chip key={k.id} active={value.kind === k.id} onClick={() => onChange(value.kind === k.id ? {} : { kind: k.id, value: k.value })}>
              {k.label}
            </Chip>
          ))}
          {value.kind === 'real' && (
            <Chip active onClick={() => undefined}>
              Taxa real do seu dinheiro
            </Chip>
          )}
        </div>
      </Field>
      {(value.kind === 'cdi' || value.kind === 'lci') && (
        <Field label="Quanto por cento do CDI?" htmlFor="yield-value" error={showError ? yieldError(value) : undefined}>
          <PercentInput key={value.kind} id="yield-value" value={value.value} onChange={(v) => onChange({ ...value, value: v })} />
        </Field>
      )}
      {value.kind === 'anual' && (
        <Field label="Quanto por cento ao ano, já sem imposto?" htmlFor="yield-value" error={showError ? yieldError(value) : undefined}>
          <PercentInput key="anual" id="yield-value" value={value.value} onChange={(v) => onChange({ ...value, value: v })} />
        </Field>
      )}
      {value.kind && value.kind !== 'none' && !yieldError(value) && (
        <p className="font-sat text-[13px] leading-[1.45] text-esk-muted">
          Hoje dá cerca de {rateText(rates.high * 100)}
          {value.kind === 'cdi' ? ', já com desconto de imposto' : value.kind === 'lci' || value.kind === 'poupanca' ? ', sem imposto' : ''}.
          {value.kind === 'cdi' || value.kind === 'lci' ? ' O app do banco mostra a taxa na tela desse dinheiro.' : ''}
        </p>
      )}
      <p className="font-sat text-[12px] leading-[1.45] text-esk-subtle">Serve só para a previsão das metas. Nunca muda o saldo.</p>
    </div>
  )
}

/** Rendimento de uma conta (aberto pela meta, pela conta ou pela sugestão). */
export function YieldSheet({ close, accountId, back }: { close: () => void; accountId: string; back?: SheetState }) {
  const { state, dispatch } = useStore()
  const { openSheet } = useUI()
  const { run, pending } = useMutation()
  const account = useLast(state.accounts.find((a) => a.id === accountId))
  const [value, setValue] = useState<YieldValue>(yieldOf(account))
  const [tried, setTried] = useState(false)
  if (!account) return null
  const leave = () => (back ? openSheet(back) : close())
  async function save() {
    setTried(true)
    if (yieldError(value)) return
    const ok = await run(
      'save',
      () => accountsApi.update({ ...account!, yieldKind: value.kind, yieldValue: value.value }),
      (a) => dispatch({ type: 'saveAccount', account: a }),
      'Rendimento salvo',
    )
    if (ok) leave()
  }
  return (
    <Sheet title="Rendimento" onClose={leave}>
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault()
          save()
        }}
      >
        <p className="-mt-2 font-sat text-[13px] text-esk-muted">{accountLabel(state, account.id)} · vale para todas as metas que estão aqui.</p>
        <RateSuggestion accountId={account.id} onUse={leave} />
        <YieldFields value={value} onChange={setValue} showError={tried} />
        <PrimaryButton type="submit" loading={pending === 'save'}>
          Salvar
        </PrimaryButton>
      </form>
    </Sheet>
  )
}

/** "Seu dinheiro rendeu X%. Você marcou cerca de Y%." Só sugere. */
export function RateSuggestion({ accountId, onUse }: { accountId: string; onUse?: () => void }) {
  const { state, dispatch } = useStore()
  const { run, pending } = useMutation()
  const market = useRates()
  const account = state.accounts.find((a) => a.id === accountId)
  if (!account) return null
  const using = yieldRates(account.yieldKind, account.yieldValue, market)
  const real = suggestRate(account, accountRealRate(state, accountId), using)
  if (real === null) return null
  const save = async (patch: Partial<Account>, msg: string) => {
    if (await run('rate', () => accountsApi.update({ ...account, ...patch }), (a) => dispatch({ type: 'saveAccount', account: a }), msg)) onUse?.()
  }
  return (
    <div className="flex animate-rise flex-col gap-3 rounded-[22px] bg-esk-lime/10 p-4 ring-1 ring-esk-lime/30">
      <p className="font-sat text-[14px] leading-[1.45] text-white">
        Seu dinheiro em {accountLabel(state, accountId)} rendeu {rateText(real)}.{' '}
        {using.high > 0 ? `Você marcou cerca de ${rateText(using.high * 100)}.` : 'A previsão ainda não conta esse rendimento.'} Quer usar a taxa real na previsão?
      </p>
      <div className="grid grid-cols-2 gap-3">
        <PrimaryButton tone="dark" disabled={!!pending} onClick={() => save({ yieldKept: real }, 'Continua como está')}>
          Manter
        </PrimaryButton>
        <PrimaryButton disabled={!!pending} onClick={() => save({ yieldKind: 'real', yieldValue: real, yieldKept: undefined }, 'Previsão usando a taxa real')}>
          Usar
        </PrimaryButton>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------ lugar do dinheiro */

export interface Place {
  accountId: string
  /** Conta ou subconta que ainda não existe no Okiva */
  fresh: boolean
  name: string
  /** '' = conta nova (banco), senão subconta desta */
  parentId: string
  balance: number
}

export const emptyPlace = (): Place => ({ accountId: '', fresh: false, name: '', parentId: '', balance: 0 })

export function placeError(p: Place) {
  if (p.fresh) return p.name.trim() ? undefined : 'Dê um nome ao lugar.'
  return p.accountId ? undefined : 'Escolha onde está o dinheiro.'
}

/** Escolha de conta/subconta, ou cadastro rápido de um lugar novo. */
export function PlaceFields({ value, onChange, error, attempt, label = 'Onde está o dinheiro' }: { value: Place; onChange: (p: Place) => void; error?: string; attempt: number; label?: string }) {
  const { state } = useStore()
  const tops = topAccounts(state)
  return (
    <div className="flex flex-col gap-4">
      <Field label={label} error={value.fresh ? undefined : error} attempt={attempt}>
        <div className="flex flex-wrap gap-2">
          {accountOptions(state).map((a) => (
            <Chip key={a.id} active={!value.fresh && value.accountId === a.id} onClick={() => onChange({ ...value, fresh: false, accountId: a.id })}>
              {accountLabel(state, a.id)}
            </Chip>
          ))}
          <Chip active={value.fresh} dashed={!value.fresh} onClick={() => onChange({ ...value, fresh: true, parentId: value.parentId || (tops[0]?.id ?? '') })}>
            Outro lugar
          </Chip>
        </div>
      </Field>
      {value.fresh && (
        <div className="flex animate-rise flex-col gap-4 rounded-[22px] bg-esk-elevated/60 p-4 ring-1 ring-esk-track">
          <Field label="Nome do lugar" htmlFor="place-name" error={error} attempt={attempt}>
            <input id="place-name" className={inputClass} placeholder="Caixinha viagem, Poupança…" value={value.name} onChange={(e) => onChange({ ...value, name: e.target.value })} maxLength={30} />
          </Field>
          <Field label="Fica dentro de">
            <div className="flex flex-wrap gap-2">
              {tops.map((a) => (
                <Chip key={a.id} active={value.parentId === a.id} onClick={() => onChange({ ...value, parentId: a.id })}>
                  {accountLabel(state, a.id)}
                </Chip>
              ))}
              <Chip active={!value.parentId} onClick={() => onChange({ ...value, parentId: '' })}>
                Outro banco
              </Chip>
            </div>
          </Field>
          <Field label="Quanto já tem nele hoje" htmlFor="place-balance">
            <MoneyInput id="place-balance" value={value.balance} onChange={(balance) => onChange({ ...value, balance })} />
          </Field>
          <p className="font-sat text-[12px] leading-[1.45] text-esk-subtle">
            {value.balance > 0
              ? `Seu saldo total sobe ${privateMoney(brl(value.balance), state.hideBalance)}, porque esse dinheiro ainda não estava no Okiva. Se ele já está contado em uma conta sua, deixe zero aqui e depois use Guardar.`
              : 'Começa vazio. Depois, use Guardar para pôr dinheiro nele.'}
          </p>
        </div>
      )}
    </div>
  )
}

/** Cria o lugar novo (uma vez só, mesmo se o passo seguinte falhar e a pessoa tentar de novo). */
export function usePlace() {
  const { dispatch } = useStore()
  const created = useRef<Account | null>(null)
  return async (p: Place, y: YieldValue): Promise<string> => {
    if (!p.fresh) return p.accountId
    if (created.current) return created.current.id
    const a = await accountsApi.create({
      name: p.name.trim(),
      kind: p.parentId ? 'savings' : 'checking',
      startingBalance: p.balance,
      ...(p.parentId ? { parentId: p.parentId } : {}),
      yieldKind: y.kind,
      yieldValue: y.value,
    })
    created.current = a
    dispatch({ type: 'saveAccount', account: a })
    return a.id
  }
}

/** "Diga onde está este dinheiro" (meta antiga) ou trocar de lugar. */
export function LinkGoalSheet({ close, goalId }: { close: () => void; goalId: string }) {
  const { state, dispatch } = useStore()
  const { openSheet } = useUI()
  const { run, pending } = useMutation()
  const hidden = state.hideBalance
  const goal = useLast(state.goals.find((g) => g.id === goalId))
  // O lugar de antes de abrir: depois de salvar, a folha ainda está na tela por um instante
  const [current] = useState(() => (goal ? goalAccount(state, goal) : undefined))
  const [place, setPlace] = useState<Place>(() => ({ ...emptyPlace(), balance: goal && !current ? goal.saved : 0 }))
  const [amount, setAmount] = useState<number | null>(null)
  // Trocar de lugar: mover o dinheiro agora, ou ele já está lá
  const [moveNow, setMoveNow] = useState(true)
  const [yieldValue, setYield] = useState<YieldValue>({})
  const [tries, setTries] = useState(0)
  const resolve = usePlace()
  const moved = useRef(false)
  if (!goal) return null
  const back = () => (state.goals.some((g) => g.id === goalId) ? openSheet({ type: 'goalDetail', id: goalId }) : close())
  const money = (n: number) => privateMoney(brl(n), hidden)
  const chosen = !place.fresh ? state.accounts.find((a) => a.id === place.accountId) : undefined
  const ready = place.fresh || !!chosen
  const transferring = !!current && moveNow && goal.saved > 0
  const free = place.fresh ? place.balance : chosen ? Math.max(0, accountFree(state, chosen.id)) : 0
  const suggested = transferring ? goal.saved : round2(Math.min(goal.saved, free))
  const part = transferring ? goal.saved : (amount ?? suggested)
  const errors = {
    place: placeError(place) ?? (chosen && chosen.id === current?.id ? 'O dinheiro já está nessa conta.' : undefined),
    amount: !ready || transferring ? undefined : part > free ? `Não há esse valor livre. O livre é ${money(free)}.` : undefined,
    yieldValue: place.fresh ? yieldError(yieldValue) : undefined,
  }
  const diff = round2(part - goal.saved)

  async function save() {
    setTries((n) => n + 1)
    if (errors.place || errors.amount || errors.yieldValue || !goal) return
    const ok = await run(
      'save',
      async () => {
        const accountId = await resolve(place, yieldValue)
        if (transferring && !moved.current) {
          const tx = await transactionsApi.create({
            kind: 'transfer',
            name: `Meta ${goal.name}`.slice(0, 40),
            category: null,
            method: { type: 'pix' },
            accountId: current!.id,
            transferAccountId: accountId,
            date: todayISO(),
            amount: goal.saved,
            source: 'manual',
          })
          moved.current = true
          dispatch({ type: 'addTx', tx })
        }
        return goalsApi.link(goal, accountId, part)
      },
      (r) => dispatch({ type: 'linkGoal', ...r }),
      'Lugar do dinheiro salvo',
    )
    if (ok) back()
  }

  return (
    <Sheet title={current ? 'Trocar de lugar' : 'Onde está este dinheiro?'} onClose={back}>
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault()
          save()
        }}
      >
        <p className="-mt-2 font-sat text-[13px] leading-[1.45] text-esk-muted">
          {current
            ? `O dinheiro de ${goal.name} está em ${accountLabel(state, current.id)}.`
            : `${goal.name} tem ${money(goal.saved)}. Escolha a conta ou subconta em que esse dinheiro está. Se ele ainda não está no Okiva, toque em Outro lugar.`}
        </p>
        <PlaceFields
          value={place}
          onChange={(p) => {
            setPlace(p)
            setAmount(null)
          }}
          error={tries ? errors.place : undefined}
          attempt={tries}
        />
        {current && goal.saved > 0 && (
          <Field label="E o dinheiro?">
            <div className="flex flex-wrap gap-2">
              <Chip active={moveNow} onClick={() => setMoveNow(true)}>
                Mover agora
              </Chip>
              <Chip active={!moveNow} onClick={() => setMoveNow(false)}>
                Já está lá
              </Chip>
            </div>
            <p className="font-sat text-[12px] leading-[1.45] text-esk-subtle">
              {moveNow
                ? `Registra uma transferência de ${money(goal.saved)}. O total não muda.`
                : `Não registra transferência. Em ${accountLabel(state, current.id)} o valor volta a ficar livre.`}
            </p>
          </Field>
        )}
        {ready && !transferring && (
          <Field label="Quanto deste lugar é da meta?" htmlFor="place-part" error={errors.amount} attempt={tries}>
            <MoneyInput id="place-part" value={part} onChange={setAmount} />
            <p className="font-sat text-[12px] leading-[1.45] text-esk-subtle">
              Livre aqui: {money(free)}.{diff !== 0 && !errors.amount ? ` O guardado da meta passa de ${money(goal.saved)} para ${money(part)}.` : ''}
            </p>
          </Field>
        )}
        {place.fresh && <YieldFields value={yieldValue} onChange={setYield} showError={tries > 0} />}
        <PrimaryButton type="submit" loading={pending === 'save'}>
          Salvar
        </PrimaryButton>
      </form>
    </Sheet>
  )
}

/* ------------------------------------------------------------ partes de cada meta */

/** Aviso "Sua conta tem menos do que você reservou". Nada muda sozinho. */
export function OvercommitNotice({ accountId }: { accountId: string }) {
  const { state } = useStore()
  const { openSheet } = useUI()
  const free = accountFree(state, accountId)
  const goals = accountGoals(state, accountId).filter((g) => g.saved > 0)
  if (free >= 0 || !goals.length) return null
  const names = goals.map((g) => g.name)
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} e ${names[names.length - 1]}` : names[0]
  return (
    <Notice>
      <p>
        {accountLabel(state, accountId)} tem {privateMoney(brl(-free), state.hideBalance)} a menos do que você reservou para {list}.
      </p>
      <div className="pt-2">
        <LinkButton onClick={() => openSheet({ type: 'goalParts', accountId })}>Ajustar as metas</LinkButton>
      </div>
    </Notice>
  )
}

/** Quanto da conta é de cada meta. */
export function GoalPartsSheet({ close, accountId, back }: { close: () => void; accountId: string; back?: SheetState }) {
  const { state, dispatch } = useStore()
  const { openSheet } = useUI()
  const { run, pending } = useMutation()
  const hidden = state.hideBalance
  const account = useLast(state.accounts.find((a) => a.id === accountId))
  const [goals] = useState(() => accountGoals(state, accountId))
  const [parts, setParts] = useState<Record<string, number>>(() => Object.fromEntries(goals.map((g) => [g.id, g.saved])))
  if (!account) return null
  const leave = () => (back ? openSheet(back) : close())
  const balance = accountBalance(state, accountId)
  const total = round2(goals.reduce((s, g) => s + parts[g.id], 0))
  const left = round2(balance - total)
  const moves: GoalMoveInput[] = goals.map((g) => ({ goalId: g.id, kind: 'adjust' as const, amount: round2(parts[g.id] - g.saved) })).filter((m) => m.amount !== 0)
  // Diminuir sempre pode (mesmo que ainda falte); aumentar só com valor livre
  const blocked = left < 0 && moves.some((m) => m.amount > 0)
  return (
    <Sheet title="Parte de cada meta" onClose={leave}>
      <form
        className="flex flex-col gap-5"
        onSubmit={async (e) => {
          e.preventDefault()
          if (!moves.length || blocked) return
          // Primeiro o que diminui, para abrir espaço ao que aumenta
          const ordered = [...moves].sort((a, b) => a.amount - b.amount)
          if (await run('save', () => goalsApi.saveMoves(null, ordered, todayISO()), (r) => dispatch({ type: 'goalMoves', ...r }), 'Metas ajustadas')) leave()
        }}
      >
        <p className="-mt-2 font-sat text-[13px] leading-[1.45] text-esk-muted">
          {accountLabel(state, accountId)} tem {privateMoney(brl(balance), hidden)}. Diga quanto é de cada meta. Nenhum dinheiro muda de conta e o ritmo das metas não muda.
        </p>
        {goals.map((g) => (
          <Field key={g.id} label={g.name} htmlFor={`part-${g.id}`}>
            <MoneyInput id={`part-${g.id}`} value={parts[g.id]} onChange={(v) => setParts((p) => ({ ...p, [g.id]: v }))} />
          </Field>
        ))}
        {left >= 0 ? <p className="font-sat text-[14px] text-esk-muted">Livre: {privateMoney(brl(left), hidden)}</p> : <Notice>As metas passam do saldo em {privateMoney(brl(-left), hidden)}.</Notice>}
        <PrimaryButton type="submit" disabled={!moves.length || blocked} loading={pending === 'save'}>
          Salvar
        </PrimaryButton>
      </form>
    </Sheet>
  )
}

/** Contas para escolher, menos uma. */
export function AccountPick({ value, onChange, exclude }: { value: string; onChange: (id: string) => void; exclude?: string }) {
  const { state } = useStore()
  return <AccountChips value={value} onChange={onChange} accounts={state.accounts.filter((a) => a.id !== exclude)} />
}
