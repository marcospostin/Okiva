import { createContext, useContext, useEffect, useMemo, useReducer, useRef, type ReactNode } from 'react'
import { USE_SUPABASE } from '../services/http'
import { normalizeLabel, SUGGESTED_CATEGORIES } from '../data/categories'
import { savePrefs } from '../services/supabaseApi'
import { DEMO_USER, initialState, today } from '../data/mock'
import { restoreSession, sessionEmail, signOut } from '../services/auth'
import { monthKey, toISO, shiftMonth, byDateDesc, daysLeftIn, parseISO } from '../lib/format'
import { cardLabel } from '../lib/labels'
import { applyMoves, isSoleTransfer } from '../lib/goals'
import { accountEffect, adjustInvoice, balanceEffect, cardCycle, ensureAccounts, isExpense, kindOf, processDueLocal, round2 } from '../lib/ledger'
import { ruleKey } from '../lib/importMatch'
import type { Account, AppState, Budget, CapAlert, Card, CategoryId, CategoryRule, CustomCategory, Goal, GoalDeposit, InvoiceImport, NotificationPrefs, Recurrence, Stage, Transaction, User } from '../types'

/** Each account keeps its own data: okiva:data:<email> */
const dataKey = (email: string) => `okiva:data:${email}`
/** Single-user saves from earlier prototype versions */
const LEGACY_KEYS = ['okiva:v2', 'eskgo:v1']

type Action =
  | { type: 'hydrate'; state: AppState }
  | { type: 'logout' }
  | { type: 'setBalance'; value: number }
  | { type: 'removeCap'; category: CategoryId }
  | { type: 'deleteGoal'; id: string }
  | { type: 'clearData' }
  | { type: 'setAvatar'; avatar?: string }
  | { type: 'setStage'; stage: Stage }
  | { type: 'toggleHide' }
  /** Entities arrive with the id the server (or the mock) gave them */
  | { type: 'addTx'; tx: Transaction }
  | { type: 'updateTx'; tx: Transaction }
  | { type: 'deleteTx'; id: string }
  | { type: 'importInvoice'; txs: Transaction[]; card: Card | null; invoice: InvoiceImport; cards?: Card[]; linked?: Transaction[] }
  /** Removes an imported invoice and every expense that came from it */
  | { type: 'undoInvoice'; id: string }
  | { type: 'setName'; name: string }
  | { type: 'updateDeposit'; deposit: GoalDeposit }
  | { type: 'deleteDeposit'; id: string }
  /** Removes a category: its expenses go to `moveTo` (null/ausente = sem categoria), recurrences to `moveTo` or "outros" */
  | { type: 'deleteCategory'; id: string; moveTo?: CategoryId | null }
  /** Regra aprendida "sempre usar X para este nome" (cria ou troca a categoria) */
  | { type: 'saveRule'; rule: CategoryRule }
  | { type: 'deleteRule'; id: string }
  | { type: 'saveCard'; card: Card }
  | { type: 'deleteCard'; id: string }
  | { type: 'cycleCards' }
  | { type: 'saveGoal'; goal: Goal; featured?: boolean }
  /** Lançamento (ou nenhum) com a parte de cada meta nele */
  | { type: 'goalMoves'; tx: Transaction | null; moves: GoalDeposit[] }
  /** Onde está o dinheiro da meta: `goal` já vem com o guardado certo */
  | { type: 'linkGoal'; goal: Goal; move: GoalDeposit | null }
  | { type: 'feature'; goalId: string }
  | { type: 'setCap'; category: CategoryId; value: number }
  | { type: 'setBudgetTotal'; value: number }
  | { type: 'setIncome'; value: number; enabled: boolean }
  /** Adds (or updates) a category the person created */
  | { type: 'addCategory'; category: CustomCategory }
  /** Moves expenses into another category (a suggestion built from their names) */
  | { type: 'recategorize'; ids: string[]; category: CategoryId }
  | { type: 'reset' }
  /** Dados recarregados do servidor (ou recalculados no mock) depois de parcelas/recorrências */
  | { type: 'sync'; snapshot: Partial<AppState> }
  /** Virou o dia com o app aberto: gera recorrências e posta parcelas que venceram (modo local) */
  | { type: 'newDay' }
  | { type: 'saveAccount'; account: Account }
  /** Lançamentos, recorrências e saldo inicial da conta passam para a primeira conta que sobrar */
  | { type: 'deleteAccount'; id: string }
  | { type: 'saveRecurrence'; recurrence: Recurrence }
  /** Os lançamentos já gerados continuam; só deixam de estar ligados à regra */
  | { type: 'deleteRecurrence'; id: string }
  /** Apaga todas as parcelas de uma compra */
  | { type: 'deleteGroup'; group: string }
  | { type: 'setCapAlert'; category: CategoryId; alert: CapAlert }
  | { type: 'setNotifications'; prefs: NotificationPrefs }

/** Keeps a card's invoice in sync: posted card expenses add, invoice payments subtract. */
const invoiceOf = (cards: Card[], tx: Transaction, sign: 1 | -1) => adjustInvoice(cards, tx, sign, todayISO())

/** Lançamentos apagados levam junto os movimentos de meta ligados a eles (mesma regra do banco). */
function dropMovesOf(state: AppState, gone: (t: Transaction) => boolean): Pick<AppState, 'goals' | 'deposits'> {
  const linked = state.deposits.filter((d) => d.transactionId)
  if (!linked.length) return { goals: state.goals, deposits: state.deposits }
  const ids = new Set(state.transactions.filter(gone).map((t) => t.id))
  const moves = linked.filter((d) => ids.has(d.transactionId!))
  return { goals: applyMoves(state.goals, moves, -1), deposits: moves.length ? state.deposits.filter((d) => !moves.includes(d)) : state.deposits }
}

function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'hydrate':
      return action.state
    case 'logout':
      return LOGGED_OUT
    case 'setBalance': {
      // A diferença entra no saldo inicial da primeira conta (mesma regra de set_balance no banco)
      const withAccount = ensureAccounts(state)
      const diff = action.value - balanceOf(withAccount)
      const [first, ...rest] = withAccount.accounts
      return { ...withAccount, accounts: [{ ...first, startingBalance: round2(first.startingBalance + diff) }, ...rest] }
    }
    case 'removeCap': {
      const caps = { ...state.budget.caps }
      delete caps[action.category]
      const alerts = { ...state.budget.alerts }
      delete alerts[action.category]
      return { ...state, budget: { ...state.budget, caps, alerts } }
    }
    case 'deleteGoal': {
      const goals = state.goals.filter((g) => g.id !== action.id)
      const featuredGoalId = state.featuredGoalId === action.id ? (goals[0]?.id ?? '') : state.featuredGoalId
      return { ...state, goals, featuredGoalId, deposits: state.deposits.filter((d) => d.goalId !== action.id) }
    }
    case 'setName':
      return state.user ? { ...state, user: { ...state.user, name: action.name } } : state
    case 'setAvatar':
      return state.user ? { ...state, user: { ...state.user, avatar: action.avatar } } : state
    case 'clearData':
      return state.user ? { ...emptyState(state.user, 0), stage: state.stage, hideBalance: state.hideBalance } : state
    case 'setStage':
      return { ...state, stage: action.stage }
    case 'toggleHide':
      return { ...state, hideBalance: !state.hideBalance }
    case 'addTx': {
      const tx = action.tx
      return { ...state, transactions: [tx, ...state.transactions], cards: invoiceOf(state.cards, tx, 1) }
    }
    case 'updateTx': {
      const prev = state.transactions.find((t) => t.id === action.tx.id)
      if (!prev) return state
      const cards = invoiceOf(invoiceOf(state.cards, prev, -1), action.tx, 1)
      return { ...state, cards, transactions: state.transactions.map((t) => (t.id === prev.id ? action.tx : t)) }
    }
    case 'deleteTx': {
      const prev = state.transactions.find((t) => t.id === action.id)
      if (!prev) return state
      return {
        ...state,
        ...dropMovesOf(state, (t) => t.id === action.id),
        transactions: state.transactions.filter((t) => t.id !== action.id),
        cards: invoiceOf(state.cards, prev, -1),
      }
    }
    case 'deleteGroup': {
      const gone = state.transactions.filter((t) => t.installment?.group === action.group)
      return {
        ...state,
        transactions: state.transactions.filter((t) => t.installment?.group !== action.group),
        cards: gone.reduce((cards, t) => invoiceOf(cards, t, -1), state.cards),
      }
    }
    case 'sync':
      return { ...state, ...action.snapshot }
    case 'newDay':
      // Sempre um objeto novo: as telas recalculam "hoje", o mês atual e os vencimentos
      return { ...processDueLocal(state, todayISO()) }
    case 'saveAccount': {
      const a = action.account
      const exists = state.accounts.some((x) => x.id === a.id)
      return { ...state, accounts: exists ? state.accounts.map((x) => (x.id === a.id ? a : x)) : [...state.accounts, a] }
    }
    case 'deleteAccount': {
      const gone = state.accounts.find((a) => a.id === action.id)
      if (!gone) return state
      const rest = state.accounts.filter((a) => a.id !== action.id)
      // Subconta devolve tudo para a conta mãe; conta principal, para a primeira principal que sobrar
      const target = gone.parentId ? rest.find((a) => a.id === gone.parentId) : rest.find((a) => !a.parentId)
      if (!target) return { ...state, accounts: rest }
      const between = (t: Transaction) =>
        kindOf(t) === 'transfer' &&
        ((t.accountId === gone.id && t.transferAccountId === target.id) || (t.accountId === target.id && t.transferAccountId === gone.id))
      const move = <T extends { accountId?: string }>(x: T): T => (x.accountId === gone.id ? { ...x, accountId: target.id } : x)
      return {
        ...state,
        accounts: rest.map((a) => (a.id === target.id ? { ...a, startingBalance: round2(a.startingBalance + gone.startingBalance) } : a)),
        transactions: state.transactions
          .filter((t) => !between(t))
          .map((t) => move(t.transferAccountId === gone.id ? { ...t, transferAccountId: target.id } : t)),
        recurrences: state.recurrences.map(move),
        // As metas vão junto com o dinheiro; transferências entre as duas contas somem, mas o guardado fica
        goals: state.goals.map(move),
        deposits: state.deposits.map((d) => {
          const t = d.transactionId ? state.transactions.find((x) => x.id === d.transactionId) : undefined
          return t && between(t) ? { ...d, transactionId: undefined } : d
        }),
      }
    }
    case 'saveRecurrence': {
      const r = action.recurrence
      const exists = state.recurrences.some((x) => x.id === r.id)
      return { ...state, recurrences: exists ? state.recurrences.map((x) => (x.id === r.id ? r : x)) : [...state.recurrences, r] }
    }
    case 'deleteRecurrence':
      return {
        ...state,
        recurrences: state.recurrences.filter((r) => r.id !== action.id),
        transactions: state.transactions.map((t) => (t.recurrenceId === action.id ? { ...t, recurrenceId: undefined } : t)),
      }
    case 'saveRule': {
      const r = action.rule
      const rest = state.categoryRules.filter((x) => x.id !== r.id && x.pattern !== r.pattern)
      return { ...state, categoryRules: [...rest, r] }
    }
    case 'deleteRule':
      return { ...state, categoryRules: state.categoryRules.filter((r) => r.id !== action.id) }
    case 'setNotifications':
      return { ...state, notificationPrefs: action.prefs }
    case 'setCapAlert':
      return { ...state, budget: { ...state.budget, alerts: { ...state.budget.alerts, [action.category]: action.alert } } }
    case 'importInvoice': {
      const card = action.card
      return {
        ...state,
        transactions: [...action.txs, ...state.transactions.map((t) => action.linked?.find((x) => x.id === t.id) ?? t)],
        // A fatura já vem somada (compras novas menos estornos)
        cards: state.cards.map((c) => (card && c.id === card.id ? card : (action.cards?.find((x) => x.id === c.id) ?? c))),
        invoices: [action.invoice, ...state.invoices],
      }
    }
    case 'undoInvoice': {
      const inv = state.invoices.find((i) => i.id === action.id)
      if (!inv) return state
      // Importação que somou (ou extrato): tira da fatura o que ela pôs e devolve os pagamentos.
      // Importação antiga trocava a fatura pelo total: desfaz só essa diferença.
      const removed =
        inv.previousInvoice === null ? state.transactions.filter((t) => t.invoiceId === inv.id).reduce((cs, t) => invoiceOf(cs, t, -1), state.cards) : state.cards
      // Lançamentos da pessoa ligados a esta importação voltam como eram (valor dela, sem o código do banco)
      const unlink = (t: Transaction): Transaction => ({ ...t, amount: t.linkedPrevAmount ?? t.amount, externalId: undefined, linkedInvoiceId: undefined, linkedPrevAmount: undefined })
      const undone = state.transactions.filter((t) => t.linkedInvoiceId === inv.id).reduce((cs, t) => invoiceOf(invoiceOf(cs, t, -1), unlink(t), 1), removed)
      return {
        ...state,
        ...dropMovesOf(state, (t) => t.invoiceId === inv.id),
        transactions: state.transactions.filter((t) => t.invoiceId !== inv.id).map((t) => (t.linkedInvoiceId === inv.id ? unlink(t) : t)),
        cards: undone.map((c) =>
            c.id === inv.cardId && inv.previousInvoice !== null ? { ...c, invoice: round2(c.invoice - (inv.total - inv.previousInvoice)) } : c,
          ),
        invoices: state.invoices.filter((i) => i.id !== inv.id),
      }
    }
    case 'saveCard': {
      const card = action.card
      if (state.cards.some((c) => c.id === card.id)) {
        return { ...state, cards: state.cards.map((c) => (c.id === card.id ? card : c)) }
      }
      // New cards go to the front of the wallet (colors follow stack position on screen)
      return { ...state, cards: [...state.cards, card], cardOrder: [...state.cardOrder, card.id] }
    }
    case 'deleteCard': {
      const gone = state.cards.find((c) => c.id === action.id)
      const removedLabel = gone ? cardLabel(gone).slice(0, 60) : 'Cartão'
      return {
        ...state,
        cards: state.cards.filter((c) => c.id !== action.id),
        cardOrder: state.cardOrder.filter((id) => id !== action.id),
        transactions: state.transactions
          // Ajuste da fatura só valia para este cartão
          .filter((t) => !(kindOf(t) === 'adjustment' && t.method.type === 'card' && t.method.cardId === action.id))
          // Compras e pagamentos ficam no histórico com o nome do cartão (mesma regra do banco):
          // compra fora do saldo, pagamento continua tirando do saldo
          .map((t) =>
            t.method.type === 'card' && t.method.cardId === action.id
              ? { ...t, method: { type: 'cash' }, removedCard: removedLabel }
              : t,
          ),
        recurrences: state.recurrences.map((r) => (r.method.type === 'card' && r.method.cardId === action.id ? { ...r, method: { type: 'cash' } } : r)),
        // Imported invoices stay in the history, no longer tied to a card
        invoices: state.invoices.map((i) => (i.cardId === action.id ? { ...i, cardId: null, previousInvoice: null } : i)),
      }
    }
    case 'cycleCards': {
      if (state.cardOrder.length < 2) return state
      const front = state.cardOrder[state.cardOrder.length - 1]
      return { ...state, cardOrder: [front, ...state.cardOrder.slice(0, -1)] }
    }
    case 'saveGoal': {
      // Only one main goal exists: featuring a goal moves the previous one to the secondary list.
      const goal = action.goal
      const featuredGoalId = action.featured ? goal.id : state.featuredGoalId
      if (state.goals.some((g) => g.id === goal.id)) {
        return {
          ...state,
          goals: state.goals.map((g) => {
            if (g.id !== goal.id) return g
            // Editing "Já guardado" changes the starting amount, never the deposit history
            const deposited = g.deposited ?? 0
            return { ...g, ...goal, deposited, initialSaved: Math.max(0, round2((g.initialSaved ?? 0) + goal.saved - g.saved)) }
          }),
          featuredGoalId,
        }
      }
      // The amount typed on creation is what the person already had: average starts at zero
      return { ...state, goals: [...state.goals, goal], featuredGoalId }
    }
    case 'goalMoves':
      return {
        ...state,
        ...(action.tx ? { transactions: [action.tx, ...state.transactions], cards: invoiceOf(state.cards, action.tx, 1) } : {}),
        goals: applyMoves(state.goals, action.moves, 1),
        deposits: [...action.moves, ...state.deposits].sort(byDateDesc),
      }
    case 'linkGoal':
      return {
        ...state,
        goals: state.goals.map((g) => (g.id === action.goal.id ? action.goal : g)),
        deposits: action.move ? [action.move, ...state.deposits] : state.deposits,
      }
    case 'updateDeposit': {
      const prev = state.deposits.find((d) => d.id === action.deposit.id)
      if (!prev) return state
      const d = action.deposit
      return {
        ...state,
        goals: applyMoves(applyMoves(state.goals, [prev], -1), [d], 1),
        // A transferência que é só deste movimento acompanha (valor e data)
        transactions: state.transactions.map((t) =>
          t.id === prev.transactionId && isSoleTransfer(state.deposits, prev, t) ? { ...t, amount: Math.abs(d.amount), date: d.date } : t,
        ),
        deposits: state.deposits.map((x) => (x.id === d.id ? d : x)).sort(byDateDesc),
      }
    }
    case 'deleteDeposit': {
      const prev = state.deposits.find((d) => d.id === action.id)
      if (!prev) return state
      return { ...state, goals: applyMoves(state.goals, [prev], -1), deposits: state.deposits.filter((d) => d.id !== prev.id) }
    }
    case 'deleteCategory': {
      const caps = { ...state.budget.caps }
      delete caps[action.id]
      return {
        ...state,
        customCategories: state.customCategories.filter((c) => c.id !== action.id),
        transactions: state.transactions.map((t) => (t.category === action.id && isExpense(t) ? { ...t, category: action.moveTo ?? null } : t)),
        recurrences: state.recurrences.map((r) => (r.category === action.id && r.kind === 'expense' ? { ...r, category: action.moveTo ?? 'outros' } : r)),
        // Regra que também renomeia continua valendo para o nome
        categoryRules: state.categoryRules.flatMap((r) => (r.category !== action.id ? [r] : r.renameTo ? [{ ...r, category: null }] : [])),
        budget: { ...state.budget, caps },
      }
    }
    case 'feature':
      return { ...state, featuredGoalId: action.goalId }
    case 'setCap':
      return { ...state, budget: { ...state.budget, caps: { ...state.budget.caps, [action.category]: action.value } } }
    case 'setBudgetTotal':
      return { ...state, budget: { ...state.budget, total: action.value } }
    case 'setIncome':
      return { ...state, budget: { ...state.budget, income: action.value, incomeEnabled: action.enabled } }
    case 'addCategory': {
      const c = action.category
      const exists = state.customCategories.some((x) => x.id === c.id)
      return {
        ...state,
        customCategories: exists ? state.customCategories.map((x) => (x.id === c.id ? c : x)) : [...state.customCategories, c],
      }
    }
    case 'recategorize': {
      const ids = new Set(action.ids)
      return { ...state, transactions: state.transactions.map((t) => (ids.has(t.id) ? { ...t, category: action.category } : t)) }
    }
    case 'reset':
      return { ...initialState, user: state.user, stage: state.stage }
  }
}

const LOGGED_OUT: AppState = { ...initialState, user: null }

/** A brand-new account: nothing typed yet, so every screen shows its empty state. */
export function emptyState(user: User, balance: number, income = 0): AppState {
  return {
    ...initialState,
    user,
    startingBalance: 0,
    transactions: [],
    accounts: [{ id: `a_${Date.now().toString(36)}`, name: 'Principal', kind: 'checking', startingBalance: balance }],
    recurrences: [],
    cards: [],
    cardOrder: [],
    goals: [],
    featuredGoalId: '',
    budget: { total: 0, caps: {}, income, incomeEnabled: income > 0 },
    customCategories: SUGGESTED_CATEGORIES,
    categoriesSeeded: true,
    categoryRules: [],
    deposits: [],
    invoices: [],
  }
}

function parseState(raw: string): AppState {
  const saved = { ...initialState, ...JSON.parse(raw) } as AppState
  // Saves made before custom categories existed
  saved.customCategories = saved.customCategories ?? []
  // Saves made when the app's categories were fixed: they become the person's (editable) categories
  if (!saved.categoriesSeeded) {
    const missing = SUGGESTED_CATEGORIES.filter((s) => !saved.customCategories.some((c) => c.id === s.id || normalizeLabel(c.label) === normalizeLabel(s.label)))
    saved.customCategories = [...missing, ...saved.customCategories]
    saved.categoriesSeeded = true
  }
  saved.invoices = saved.invoices ?? []
  saved.recurrences = saved.recurrences ?? []
  saved.categoryRules = saved.categoryRules ?? []
  saved.notificationPrefs = { ...initialState.notificationPrefs, ...saved.notificationPrefs }
  // Saves made before the deposit history: example goals get their example deposits
  saved.deposits = saved.deposits ?? initialState.deposits.filter((d) => saved.goals.some((g) => g.id === d.goalId && g.deposited === initialState.goals.find((x) => x.id === g.id)?.deposited))
  // Saves made before deposit tracking: example goals get the new realistic data,
  // goals created by hand treat everything saved so far as the starting amount.
  saved.goals = saved.goals.map((g) => {
    if (g.deposited !== undefined) return g
    const example = initialState.goals.find((x) => x.id === g.id)
    return example ?? { ...g, startedAt: g.startedAt ?? currentMonth(), initialSaved: g.saved, deposited: 0 }
  })
  // Saves made before accounts: the "Principal" account keeps the shown balance; due items are generated
  return processDueLocal(ensureAccounts(saved), todayISO())
}

/** Data for a signed-in account: saved data, demo examples, or an empty start. */
export function accountState(user: User, opts: { balance?: number; income?: number } = {}): AppState {
  const raw = localStorage.getItem(dataKey(user.email))
  if (raw) return { ...parseState(raw), user }
  if (user.email === DEMO_USER.email) return processDueLocal({ ...initialState, user }, todayISO())
  return emptyState(user, opts.balance ?? 0, opts.income ?? 0)
}

function migrateLegacy() {
  for (const key of LEGACY_KEYS) {
    const raw = localStorage.getItem(key)
    if (!raw) continue
    localStorage.removeItem(key)
    try {
      const old = parseState(raw)
      if (old.user && !localStorage.getItem(dataKey(old.user.email))) {
        localStorage.setItem(dataKey(old.user.email), JSON.stringify(old))
        restoreSession(old.user)
      }
    } catch {
      /* ignore corrupted legacy data */
    }
  }
}

function load(): AppState {
  // Supabase: a conta vem do banco depois de restaurar a sessão (App.tsx)
  if (USE_SUPABASE) return LOGGED_OUT
  try {
    migrateLegacy()
    const email = sessionEmail()
    const raw = email ? localStorage.getItem(dataKey(email)) : null
    if (raw) return parseState(raw)
    if (email === DEMO_USER.email) return processDueLocal({ ...initialState, user: DEMO_USER }, todayISO())
    if (email) void signOut()
  } catch {
    /* ignore corrupted storage */
  }
  return LOGGED_OUT
}

/** Deletes the saved data of an account from this browser (account deletion). */
export function forgetAccountData(email: string) {
  localStorage.removeItem(dataKey(email))
}

interface StoreValue {
  state: AppState
  dispatch: React.Dispatch<Action>
}

const StoreContext = createContext<StoreValue | null>(null)

export function StoreProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, undefined, load)
  useEffect(() => {
    // Supabase guarda tudo no banco; o protótipo guarda neste navegador
    if (!USE_SUPABASE && state.user) localStorage.setItem(dataKey(state.user.email), JSON.stringify(state))
  }, [state])

  // Okiva Plus e "Ocultar saldo" mudam direto no store: no Supabase, salvos no perfil
  const prefs = useRef<string | null>(null)
  useEffect(() => {
    if (!USE_SUPABASE || !state.user) {
      prefs.current = null
      return
    }
    const key = `${state.stage}|${state.hideBalance}`
    if (prefs.current === null) {
      prefs.current = key
      return
    }
    if (prefs.current === key) return
    prefs.current = key
    savePrefs({ stage: state.stage, hideBalance: state.hideBalance }).catch(() => undefined)
  }, [state.stage, state.hideBalance, state.user])
  const value = useMemo(() => ({ state, dispatch }), [state])
  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>
}

export function useStore() {
  const ctx = useContext(StoreContext)
  if (!ctx) throw new Error('useStore must be used inside StoreProvider')
  return ctx
}

/* ---------------------------------------------------------------- selectors */

export const todayISO = () => toISO(today())
export const currentMonth = () => monthKey(todayISO())

export const previousMonth = (key: string) => shiftMonth(key, -1)

/** Saldo de hoje: soma das contas (gasto no cartão só sai ao pagar a fatura). */
export function balanceOf(state: AppState) {
  const today = todayISO()
  const starts = (state.accounts ?? []).reduce((s, a) => s + a.startingBalance, 0)
  return round2((state.startingBalance ?? 0) + starts + state.transactions.reduce((s, t) => s + balanceEffect(t, today), 0))
}

/** Saldo de uma conta (só ela, sem as subcontas). Lançamentos sem conta (dados antigos) contam na primeira. */
export function accountBalance(state: AppState, accountId: string) {
  const today = todayISO()
  const account = state.accounts.find((a) => a.id === accountId)
  if (!account) return 0
  const first = state.accounts[0]?.id
  return round2(account.startingBalance + accountTransactions(state, accountId).reduce((s, t) => s + accountEffect(t, accountId, first, today), 0))
}

/** Saldo da conta somando as subcontas (o número grande do cartão da conta). */
export function accountTotal(state: AppState, accountId: string) {
  return round2(accountBalance(state, accountId) + subaccounts(state, accountId).reduce((s, a) => s + accountBalance(state, a.id), 0))
}

/** Contas principais (sem as subcontas), na ordem salva. */
export const topAccounts = (state: AppState) => state.accounts.filter((a) => !a.parentId)

/** Subcontas (poupança, caixinhas…) de uma conta. */
export const subaccounts = (state: AppState, accountId: string) => state.accounts.filter((a) => a.parentId === accountId)

/** Lançamentos que movimentaram a conta (mais recentes primeiro). Gasto e ajuste no cartão não passam pela conta. */
export function accountTransactions(state: AppState, accountId: string) {
  const first = state.accounts[0]?.id
  return state.transactions
    .filter((t) => {
      const k = kindOf(t)
      if (k === 'transfer') return t.transferAccountId === accountId || (t.accountId ?? first) === accountId
      if ((k === 'expense' || k === 'adjustment') && t.method.type === 'card') return false
      // Compra de cartão removido não saiu de nenhuma conta
      if (k === 'expense' && t.removedCard) return false
      return (t.accountId ?? first) === accountId
    })
    .sort(byDateDesc)
}

export interface MonthSummary {
  key: string
  /** Só gastos (o que conta no teto) */
  total: number
  /** O que entra na comparação com o mês anterior: no mês em andamento, só até hoje (sem parcelas a vencer) */
  comparableTotal: number
  previousTotal: number
  /** Mês em andamento: o anterior foi somado só até este dia (comparação justa) */
  previousUntilDay?: number
  /** Só gastos com categoria */
  byCategory: { category: CategoryId; amount: number }[]
  /** Gastos do mês ainda sem categoria (contam no total, em nenhum teto) */
  uncategorized: number
  /** Tudo que aconteceu no mês: gastos, receitas e pagamentos de fatura */
  transactions: Transaction[]
  income: number
  /** Mês que ainda não chegou: tudo nele é previsto (parcelas) */
  future: boolean
}

export function monthSummary(state: AppState, key: string): MonthSummary {
  const txs = state.transactions
    .filter((t) => monthKey(t.date) === key)
    .sort(byDateDesc)
  const expenses = txs.filter(isExpense)
  const prevKey = previousMonth(key)
  // Mês em andamento: compara com o mesmo período do mês anterior (até o mesmo dia). Antes comparava
  // o mês pela metade com o mês anterior inteiro, e no começo do mês sempre aparecia "xx% menos".
  const partial = key === currentMonth()
  // No último dia não há corte: os dois meses inteiros
  const lastDay = partial && daysLeftIn(todayISO()) === 0
  const untilDay = lastDay ? 31 : Number(todayISO().slice(8, 10))
  const previousTotal = state.transactions
    .filter((t) => isExpense(t) && monthKey(t.date) === prevKey && (!partial || Number(t.date.slice(8, 10)) <= untilDay))
    .reduce((s, t) => s + t.amount, 0)
  const map = new Map<CategoryId, number>()
  for (const t of expenses) if (t.category !== null) map.set(t.category, (map.get(t.category) ?? 0) + t.amount)
  const byCategory = [...map.entries()]
    .map(([category, amount]) => ({ category, amount: round2(amount) }))
    .sort((a, b) => b.amount - a.amount)
  return {
    key,
    total: round2(expenses.reduce((s, t) => s + t.amount, 0)),
    comparableTotal: round2(expenses.filter((t) => !partial || Number(t.date.slice(8, 10)) <= untilDay).reduce((s, t) => s + t.amount, 0)),
    previousTotal: round2(previousTotal),
    previousUntilDay: partial && !lastDay ? untilDay : undefined,
    byCategory,
    uncategorized: round2(expenses.filter((t) => t.category === null).reduce((s, t) => s + t.amount, 0)),
    transactions: txs,
    income: round2(txs.filter((t) => kindOf(t) === 'income').reduce((s, t) => s + t.amount, 0)),
    future: key > currentMonth(),
  }
}

/** Meses com lançamento + o atual. Meses futuros aparecem só se já têm parcelas. Mais recente primeiro. */
export function availableMonths(state: AppState) {
  const set = new Set(state.transactions.map((t) => monthKey(t.date)))
  set.add(currentMonth())
  return [...set].sort().reverse()
}

/** Gastos sem categoria (pendentes), mais recentes primeiro. Parcelas da mesma compra contam uma vez. */
export function uncategorized(state: AppState) {
  const seen = new Set<string>()
  return state.transactions
    .filter((t) => isExpense(t) && t.category === null)
    .filter((t) => {
      const g = t.installment?.group
      if (!g) return true
      if (seen.has(g)) return false
      seen.add(g)
      return true
    })
    .sort(byDateDesc)
}

/** Categoria aprendida para um nome ("PAG*JOSE" -> Alimentação), se a pessoa ainda tem a categoria. */
export function ruleFor(state: AppState, name: string): CategoryId | undefined {
  const key = normalizeLabel(name)
  if (!key) return undefined
  const short = ruleKey(name)
  const rule = state.categoryRules.find((r) => r.category && r.pattern === short) ?? state.categoryRules.find((r) => r.category && r.pattern === key)
  return rule?.category && state.customCategories.some((c) => c.id === rule.category) ? rule.category : undefined
}

/** Aviso do teto de uma categoria (padrão: ligado em 80%). */
export function capAlert(state: AppState, category: CategoryId): CapAlert {
  return state.budget.alerts?.[category] ?? { enabled: true, percent: 80 }
}

/** Gasto da categoria no mês (só gastos). */
export function spentIn(state: AppState, category: CategoryId, key: string, exceptIds: string[] = []) {
  return round2(
    state.transactions
      .filter((t) => isExpense(t) && t.category === category && monthKey(t.date) === key && !exceptIds.includes(t.id))
      .reduce((s, t) => s + t.amount, 0),
  )
}

/** Gasto total do mês: com teto, sem teto e sem categoria. */
export function monthSpent(state: AppState, key: string, exceptIds: string[] = []) {
  return round2(state.transactions.filter((t) => isExpense(t) && monthKey(t.date) === key && !exceptIds.includes(t.id)).reduce((s, t) => s + t.amount, 0))
}

/**
 * Aviso de teto ao lançar `amount` na categoria no mês `key` (mês da compra / da 1ª parcela).
 * Devolve a porcentagem do teto depois do lançamento quando chega no limite de aviso escolhido.
 */
export function capWarning(state: AppState, category: CategoryId, key: string, amount: number, exceptIds: string[] = []) {
  const cap = state.budget.caps[category]
  if (!cap || amount <= 0) return null
  const alert = capAlert(state, category)
  if (!alert.enabled) return null
  const after = spentIn(state, category, key, exceptIds) + amount
  const percent = Math.round((after / cap) * 100)
  return percent >= alert.percent ? { percent, cap, after } : null
}

export function daysLeftInMonth() {
  const t = today()
  const last = new Date(t.getFullYear(), t.getMonth() + 1, 0).getDate()
  return last - t.getDate()
}

/** Vencimento no mês: dia 31 em mês de 30 dias (ou 29/30 em fevereiro) cai no último dia. */
const dueIn = (year: number, month: number, day: number) => new Date(year, month, Math.min(day, new Date(year, month + 1, 0).getDate()))

export function daysUntilDue(card: Card, transactions: Transaction[]) {
  const t = today()
  // Com dia de fechamento: o vencimento da fatura fechada (negativo = já venceu) ou, se ela está paga, o da aberta
  const cycle = cardCycle(card, transactions, todayISO())
  if (cycle) return Math.round((+parseISO(cycle.closed > 0 ? cycle.closedDue : cycle.openDue) - +t) / 864e5)
  let due = dueIn(t.getFullYear(), t.getMonth(), card.dueDay)
  if (due < t) due = dueIn(t.getFullYear(), t.getMonth() + 1, card.dueDay)
  return Math.round((+due - +t) / 864e5)
}

export type { Budget }
/** Nomes de conta e cartão moraram aqui antes; continuam disponíveis por este arquivo. */
export { accountName, accountLabel, cardName, cardNickname, cardShort, cardLabel, methodLabel } from '../lib/labels'
