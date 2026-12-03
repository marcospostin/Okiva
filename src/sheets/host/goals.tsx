/**
 * Metas: criar/editar meta, guardar dinheiro e corrigir um item do histórico.
 */
import { useState } from 'react'
import { Chip, Field, inputClass, LinkButton, MoneyInput, PrimaryButton, Sheet, Switch } from '../../components/ui'
import { brl, brlShort, isValidDate, MIN_DATE, pct, privateMoney } from '../../lib/format'
import { isSoleTransfer, moveKind } from '../../lib/goals'
import { accountFree, goalAccount } from '../../state/goals'
import { accountLabel, currentMonth, todayISO, useStore } from '../../state/store'
import { goalsApi, transactionsApi } from '../../services/finance'
import { useMutation } from '../../state/useMutation'
import { useUI } from '../../state/ui'
import { accountOptions, ConfirmDelete, useLast } from '../money/common'
import type { Goal, Transaction } from '../../types'
import { emptyPlace, placeError, PlaceFields, usePlace, yieldError, YieldFields, type Place, type YieldValue } from './goalPlace'

const GOAL_ICONS: Goal['icon'][] = ['plane', 'shield', 'book', 'car', 'target', 'home']

export function GoalSheet({ close, id }: { close: () => void; id?: string }) {
  const { state, dispatch } = useStore()
  const { openSheet } = useUI()
  const { run, pending } = useMutation()
  const hidden = state.hideBalance
  const goal = useLast(id ? state.goals.find((g) => g.id === id) : undefined)
  const [isMain] = useState(!!goal && state.featuredGoalId === goal.id)
  const [makeMain, setMakeMain] = useState(isMain || (!goal && state.goals.length === 0))
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [name, setName] = useState(goal?.name ?? '')
  const [target, setTarget] = useState(goal?.target ?? 0)
  const [saved, setSaved] = useState(goal?.saved ?? 0)
  const [deadline, setDeadline] = useState(goal?.deadline ?? '')
  const [place, setPlace] = useState<Place>(emptyPlace)
  const [yieldValue, setYield] = useState<YieldValue>({})
  const [tries, setTries] = useState(0)
  const resolve = usePlace()
  const free = place.fresh ? place.balance : place.accountId ? Math.max(0, accountFree(state, place.accountId)) : 0
  const placeReady = place.fresh || !!place.accountId
  // Meta antiga, sem lugar: o guardado ainda pode ser corrigido aqui
  const loose = !!goal && !goal.accountId
  const errors = {
    name: !name.trim() ? 'Dê um nome à meta.' : undefined,
    target: target <= 0 ? 'Informe o valor alvo.' : undefined,
    deadline: deadline && deadline < currentMonth() && deadline !== goal?.deadline ? 'Escolha um mês a partir de agora.' : undefined,
    place: goal ? undefined : placeError(place),
    saved: !goal && placeReady && saved > free ? `Não há esse valor livre. O livre é ${privateMoney(brl(free), hidden)}.` : undefined,
    yieldValue: !goal && place.fresh ? yieldError(yieldValue) : undefined,
  }
  const show = (e?: string) => (tries ? e : undefined)
  const back = () => (goal && state.goals.some((g) => g.id === goal.id) ? openSheet({ type: 'goalDetail', id: goal.id }) : close())

  async function save() {
    setTries((n) => n + 1)
    if (Object.values(errors).some(Boolean)) return
    const fields = {
      name: name.trim(),
      target,
      saved: goal && !loose ? goal.saved : saved,
      deadline: deadline || undefined,
      icon: goal?.icon ?? GOAL_ICONS[state.goals.length % GOAL_ICONS.length],
    }
    const message = makeMain && !isMain ? `${fields.name} agora é sua meta principal` : goal ? 'Meta atualizada' : 'Meta criada'
    const ok = goal
      ? await run('save', () => goalsApi.update({ ...goal, ...fields, featured: makeMain }), (g) => dispatch({ type: 'saveGoal', goal: g, featured: makeMain }), message)
      : await run(
          'save',
          async () => goalsApi.create({ ...fields, accountId: await resolve(place, yieldValue), featured: makeMain }, currentMonth()),
          (g) => dispatch({ type: 'saveGoal', goal: g, featured: makeMain }),
          message,
        )
    if (ok) back()
  }

  return (
    <Sheet title={goal ? `Editar ${goal.name}` : 'Nova meta'} onClose={back}>
      <form className="flex flex-col gap-5" onSubmit={(e) => { e.preventDefault(); save() }}>
        <Field label="Nome" htmlFor="gname" error={show(errors.name)} attempt={tries}>
          <input id="gname" className={inputClass} placeholder="Viagem, reserva, curso…" value={name} onChange={(e) => setName(e.target.value)} maxLength={30} />
        </Field>
        <Field label="Valor alvo" htmlFor="gtarget" error={show(errors.target)} attempt={tries}>
          <MoneyInput id="gtarget" value={target} onChange={setTarget} />
        </Field>
        <Field label="Data (opcional)" htmlFor="gdate" error={show(errors.deadline)} attempt={tries}>
          <input id="gdate" type="month" className={inputClass} value={deadline} min={currentMonth()} onChange={(e) => setDeadline(e.target.value)} />
        </Field>
        {loose && (
          <Field label="Já guardado" htmlFor="gsaved">
            <MoneyInput id="gsaved" value={saved} onChange={setSaved} />
          </Field>
        )}
        {!goal && (
          <>
            <PlaceFields
              value={place}
              onChange={setPlace}
              error={show(errors.place)}
              attempt={tries}
              label="Em que conta fica o dinheiro desta meta?"
            />
            {placeReady && free > 0 && (
              <Field label="Quanto dele já é desta meta?" htmlFor="gsaved" error={saved > free ? errors.saved : undefined} attempt={tries}>
                <MoneyInput id="gsaved" value={saved} onChange={setSaved} />
                <p className="font-sat text-[12px] leading-[1.45] text-esk-subtle">Livre aqui: {privateMoney(brl(free), hidden)}. Pode deixar zero e guardar depois.</p>
              </Field>
            )}
            {placeReady && free <= 0 && saved > 0 && <p className="font-sat text-[13px] text-esk-lilac">{errors.saved}</p>}
            {place.fresh && <YieldFields value={yieldValue} onChange={setYield} showError={tries > 0} />}
          </>
        )}
        {!isMain && (!goal ? state.goals.length > 0 : true) && (
          <div className="flex items-center justify-between gap-4 rounded-[22px] bg-esk-elevated p-4">
            <span className="flex flex-col">
              <span className="font-sat text-[15px] font-medium text-white">{goal ? 'Tornar meta principal' : 'Criar como meta principal'}</span>
              <span className="font-sat text-[12px] text-esk-subtle">A meta principal atual passa para as secundárias.</span>
            </span>
            <Switch label="Meta principal" checked={makeMain} onChange={setMakeMain} />
          </div>
        )}
        <PrimaryButton type="submit" loading={pending === 'save'}>
          {goal ? 'Salvar meta' : 'Criar meta'}
        </PrimaryButton>
        {goal && (
          <ConfirmDelete
            open={confirmDelete}
            onOpen={() => setConfirmDelete(true)}
            onCancel={() => setConfirmDelete(false)}
            label="Excluir meta"
            question={`Excluir ${goal.name} e o histórico dela?${goal.accountId ? ` O dinheiro continua em ${accountLabel(state, goal.accountId)}, livre.` : ''}${isMain ? ' A próxima meta vira a principal.' : ''}`}
            loading={pending === 'delete'}
            onConfirm={async () => {
              if (await run('delete', () => goalsApi.remove(goal.id), () => dispatch({ type: 'deleteGoal', id: goal.id }), 'Meta excluída', 'Não deu para excluir. Tente de novo.')) close()
            }}
          />
        )}
      </form>
    </Sheet>
  )
}

/* ------------------------------------------------------------ Guardar */

export function SaveSheet({ close, goalId }: { close: () => void; goalId: string }) {
  const { state, dispatch } = useStore()
  const { openSheet } = useUI()
  const { run, pending } = useMutation()
  const hidden = state.hideBalance
  const goal = useLast(state.goals.find((g) => g.id === goalId))
  const account = goal ? goalAccount(state, goal) : undefined
  const [amount, setAmount] = useState(0)
  const [from, setFrom] = useState(() => {
    if (!account) return ''
    // Primeiro a conta de fora que tem dinheiro livre; senão a própria conta da meta (só reservar)
    const others = accountOptions(state).filter((a) => a.id !== account.id)
    return (others.find((a) => accountFree(state, a.id) > 0) ?? account).id
  })
  const [tries, setTries] = useState(0)
  if (!goal) return null
  const back = () => (state.goals.some((g) => g.id === goalId) ? openSheet({ type: 'goalDetail', id: goalId }) : close())
  const money = (n: number) => privateMoney(brl(n), hidden)

  if (!account) {
    return (
      <Sheet title={goal.name} onClose={back}>
        <div className="flex flex-col gap-5">
          <p className="font-sat text-[15px] leading-[1.45] text-white">
            Para guardar, diga primeiro em que conta ou subconta está o dinheiro desta meta. O que você já tem nela continua igual.
          </p>
          <PrimaryButton onClick={() => openSheet({ type: 'linkGoal', goalId: goal.id })}>Dizer onde está</PrimaryButton>
        </div>
      </Sheet>
    )
  }

  const same = from === account.id
  const free = Math.max(0, accountFree(state, from))
  const over = amount > free
  const after = goal.saved + amount
  const reaches = goal.saved < goal.target && after >= goal.target
  const error = over ? `Não há esse valor livre. Livre em ${accountLabel(state, from)}: ${money(free)}.` : tries && amount <= 0 ? 'Informe o valor.' : undefined

  async function save() {
    setTries((n) => n + 1)
    if (amount <= 0 || over || !goal || !account) return
    const tx: Omit<Transaction, 'id'> | null = same
      ? null
      : {
          kind: 'transfer',
          name: `Guardar para ${goal.name}`.slice(0, 40),
          category: null,
          method: { type: 'pix' },
          accountId: from,
          transferAccountId: account.id,
          date: todayISO(),
          amount,
          source: 'manual',
        }
    const ok = await run(
      'save',
      () => goalsApi.saveMoves(tx, [{ goalId: goal.id, kind: 'deposit', amount }], todayISO()),
      (r) => dispatch({ type: 'goalMoves', ...r }),
      reaches ? `Meta ${goal.name} atingida! 🎉` : `${privateMoney(brlShort(amount), hidden)} guardados em ${goal.name}`,
    )
    if (ok) back()
  }

  return (
    <Sheet title={`Guardar em ${goal.name}`} onClose={back}>
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault()
          save()
        }}
      >
        <Field label="Quanto?" htmlFor="save" error={error} attempt={tries}>
          <MoneyInput id="save" value={amount} onChange={setAmount} large autoFocus />
        </Field>
        <div className="flex flex-wrap gap-2">
          {[100, 250, 500, 1000].map((v) => (
            <Chip key={v} active={amount === v} onClick={() => setAmount(v)}>
              {privateMoney(brlShort(v), hidden)}
            </Chip>
          ))}
        </div>
        <Field label="De qual conta?">
          <div className="flex flex-wrap gap-2">
            {accountOptions(state).map((a) => (
              <Chip key={a.id} active={from === a.id} onClick={() => setFrom(a.id)}>
                {a.id === account.id ? `Já está em ${accountLabel(state, a.id)}` : accountLabel(state, a.id)}
              </Chip>
            ))}
          </div>
          <p className="font-sat text-[12px] leading-[1.45] text-esk-subtle">
            Livre: {money(free)}. {same ? 'Só separa para a meta, sem transferência.' : `Registra uma transferência para ${accountLabel(state, account.id)}. O total não muda.`}
          </p>
        </Field>
        <div className="rounded-[22px] bg-esk-elevated p-5">
          <div className="flex justify-between font-sat text-[14px]">
            <span className="text-esk-muted">{amount > 0 ? 'Depois de guardar' : 'Guardado até agora'}</span>
            <span key={pct(after, goal.target)} className="animate-check-pop font-medium text-white">
              {pct(after, goal.target)}%
            </span>
          </div>
          <p className="pt-1 font-sat text-[22px] font-medium tracking-[-0.6px] text-white">
            {privateMoney(brlShort(after), hidden)} <span className="text-[14px] text-esk-muted">de {privateMoney(brlShort(goal.target), hidden)}</span>
          </p>
          {reaches && !over && <p className="animate-rise pt-2 font-sat text-[13px] font-medium text-esk-lime">Com esse valor você atinge a meta!</p>}
        </div>
        <PrimaryButton type="submit" disabled={over} loading={pending === 'save'}>
          Guardar
        </PrimaryButton>
      </form>
    </Sheet>
  )
}

/* ------------------------------------------------- um item do histórico */

const DEPOSIT_TEXT = {
  deposit: { title: 'Guardado em', label: 'Valor guardado', remove: 'Excluir depósito' },
  withdraw: { title: 'Retirada de', label: 'Valor retirado', remove: 'Excluir retirada' },
  yield: { title: 'Rendimento de', label: 'Parte desta meta', remove: 'Excluir rendimento desta meta' },
  adjust: { title: 'Acerto de', label: 'Valor do acerto', remove: 'Excluir acerto' },
} as const

export function DepositSheet({ close, id }: { close: () => void; id: string }) {
  const { state, dispatch } = useStore()
  const { openSheet } = useUI()
  const { run, pending } = useMutation()
  const hidden = state.hideBalance
  const [dep] = useState(() => state.deposits.find((d) => d.id === id))
  const goal = dep ? state.goals.find((g) => g.id === dep.goalId) : undefined
  const [tx] = useState(() => state.transactions.find((t) => t.id === dep?.transactionId))
  const [amount, setAmount] = useState(Math.abs(dep?.amount ?? 0))
  const [date, setDate] = useState(dep?.date ?? todayISO())
  const [tries, setTries] = useState(0)
  const [confirm, setConfirm] = useState(false)
  // A transferência é só deste movimento e passa pela conta da meta: os dois andam juntos
  const [owned] = useState(() => !!dep && isSoleTransfer(state.deposits, dep, tx) && !!goal && (tx?.accountId === goal.accountId || tx?.transferAccountId === goal.accountId))
  if (!dep) return null
  const kind = moveKind(dep)
  const text = DEPOSIT_TEXT[kind]
  const sign = dep.amount < 0 ? -1 : 1
  const editable = !tx || owned
  const back = () => (goal ? openSheet({ type: 'goalDetail', id: goal.id }) : close())
  const amountError = tries && amount <= 0 ? 'Digite o valor.' : undefined
  const dateError = tries && !date ? 'Escolha a data.' : tries && !isValidDate(date) ? 'Confira a data.' : tries && date > todayISO() ? 'A data não pode ser no futuro.' : undefined
  const valueText = privateMoney(brl(Math.abs(dep.amount)), hidden)

  async function save() {
    setTries((n) => n + 1)
    if (amount <= 0 || !isValidDate(date) || date > todayISO() || !dep) return
    const ok = await run('save', () => goalsApi.updateDeposit({ ...dep, amount: sign * amount, date }), (d) => dispatch({ type: 'updateDeposit', deposit: d }), 'Atualizado')
    if (ok) back()
  }

  async function remove() {
    if (!dep) return
    const ok = owned
      ? await run('delete', () => transactionsApi.remove(tx!.id), () => dispatch({ type: 'deleteTx', id: tx!.id }), 'Excluído, com a transferência', 'Não deu para excluir. Tente de novo.')
      : await run('delete', () => goalsApi.removeDeposit(dep), () => dispatch({ type: 'deleteDeposit', id: dep.id }), 'Excluído', 'Não deu para excluir. Tente de novo.')
    if (ok) back()
  }

  return (
    <Sheet title={`${text.title} ${goal?.name ?? 'meta'}`} onClose={back}>
      <form className="flex flex-col gap-5" onSubmit={(e) => { e.preventDefault(); save() }}>
        {editable ? (
          <>
            <Field label={text.label} htmlFor="depamount" error={amountError} attempt={tries}>
              <MoneyInput id="depamount" value={amount} onChange={setAmount} large autoFocus />
            </Field>
            <Field label="Data" htmlFor="depdate" error={dateError} attempt={tries}>
              <input id="depdate" type="date" className={inputClass} value={date} min={MIN_DATE} max={todayISO()} onChange={(e) => setDate(e.target.value)} />
            </Field>
            {owned && (
              <p className="font-sat text-[13px] leading-[1.45] text-esk-muted">
                A transferência entre {accountLabel(state, tx!.accountId)} e {accountLabel(state, tx!.transferAccountId)} muda junto.
              </p>
            )}
            <PrimaryButton type="submit" loading={pending === 'save'}>
              Salvar
            </PrimaryButton>
          </>
        ) : (
          <>
            <p className="font-sat text-[28px] font-medium tracking-[-1px] text-white">{`${sign < 0 ? '−' : '+'} ${valueText}`}</p>
            <p className="font-sat text-[14px] leading-[1.45] text-esk-muted">
              Faz parte do lançamento “{tx!.name}”. Para mudar o valor, exclua esta parte e lance de novo.{' '}
              <LinkButton onClick={() => openSheet({ type: 'tx', id: tx!.id })}>Ver lançamento</LinkButton>
            </p>
          </>
        )}
        <ConfirmDelete
          open={confirm}
          onOpen={() => setConfirm(true)}
          onCancel={() => setConfirm(false)}
          label={text.remove}
          question={
            owned
              ? `Excluir? ${valueText} ${sign > 0 ? 'sai da meta e volta para' : 'volta para a meta, saindo de'} ${accountLabel(state, sign > 0 ? tx!.accountId : tx!.transferAccountId)}.`
              : `Excluir? ${valueText} ${sign > 0 ? 'sai da meta' : 'volta para a meta'}${goal?.accountId ? `. O dinheiro continua em ${accountLabel(state, goal.accountId)}` : ''}.`
          }
          loading={pending === 'delete'}
          onConfirm={remove}
        />
      </form>
    </Sheet>
  )
}
