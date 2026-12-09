/**
 * Implementação Supabase dos serviços de finance.ts (mesmas assinaturas).
 *
 * - Tabelas em snake_case → tipos do front em camelCase (mapeadores to* / from*).
 * - RLS garante que cada pessoa só vê os próprios dados; `user_id` é preenchido
 *   pelo banco (default auth.uid()).
 * - Regras de negócio (fatura do cartão, depósitos → meta, exclusões em cascata)
 *   rodam em triggers no banco; o store do front aplica as mesmas regras localmente.
 */
import type { PostgrestError } from '@supabase/supabase-js'
import type { Account, AppState, CapAlert, Card, CategoryId, CategoryRule, CustomCategory, Goal, GoalDeposit, InvoiceImport, NotificationPrefs, Recurrence, Stage, Transaction, User } from '../types'
import { initialState } from '../data/mock'
import { toISO } from '../lib/format'

const initialPrefs = initialState.notificationPrefs
import type { Database } from './database.types'
import type {
  AccountInput,
  AccountSnapshot,
  CardInput,
  CategoryInput,
  GoalInput,
  GoalMoveInput,
  ImportInvoiceInput,
  ImportInvoiceResult,
  InstallmentInput,
  OngoingInstallmentInput,
  RecurrenceInput,
  TransactionInput,
} from './finance'
import { ApiError, friendlyMessage, StaleError, NETWORK_ERROR, OFFLINE_MESSAGE } from './http'
import { sb } from './supabase'

type Tables = Database['public']['Tables']
type Row<T extends keyof Tables> = Tables[T]['Row']

/* ------------------------------------------------------------- erros */

/** Converte erros do Supabase/Postgres em mensagens prontas para o toast. */
export function toApiError(error: PostgrestError | { message: string; code?: string; status?: number } | null): ApiError {
  const code = error && 'code' in error ? error.code : undefined
  const msg = error?.message ?? ''
  // Só as mensagens escritas pelo Okiva (raise exception em português) vão para a tela
  const own = friendlyMessage(msg)
  if (/timed? ?out|timeout|aborted|AbortError/i.test(msg)) return new ApiError('O servidor demorou para responder. Tente de novo.', 408, code)
  if (NETWORK_ERROR.test(msg)) return new ApiError(OFFLINE_MESSAGE, 0, code)
  if (code === 'PGRST301' || code === 'PGRST303' || /JWT expired|invalid JWT/i.test(msg)) return new ApiError('Sua sessão expirou. Entre de novo.', 401, code)
  if (code === '23505') return new ApiError(own ?? 'Já existe um item com esse nome.', 409, code)
  if (code === '42501' || /row-level security|permission denied/i.test(msg)) {
    if (own === 'Não autenticado.') return new ApiError('Sua sessão expirou. Entre de novo.', 401, code)
    return new ApiError(own ?? 'Você não tem acesso a isso. Entre de novo.', 403, code)
  }
  if (code === 'P0002' || code === 'PGRST116') return new ApiError(own ?? 'Não encontramos esse item.', 404, code)
  if (code === '23503') return new ApiError(own ?? 'Esse item está ligado a outro e não pode ser alterado assim.', 422, code)
  if (code === '23514' || code === '22023' || code === '22P02' || code === 'P0001') return new ApiError(own ?? 'Confira os dados e tente de novo.', 422, code)
  return new ApiError('Não deu para salvar. Tente de novo.', 500, code)
}

async function run<R extends { data: unknown; error: PostgrestError | null }>(query: PromiseLike<R>): Promise<NonNullable<R['data']>> {
  const { data, error } = await query
  if (error) throw toApiError(error)
  return data as NonNullable<R['data']>
}

/** O Supabase devolve no máximo 1000 linhas por consulta (max_rows). */
const PAGE = 1000

/**
 * Busca todas as linhas, de 1000 em 1000, até vir uma página incompleta. Sem isso, quem passa de
 * 1000 lançamentos perdia os mais antigos da tela (e o saldo calculado no app ficava errado).
 * A consulta precisa de uma ordem estável (termine com .order('id')) para as páginas não se repetirem.
 */
async function all<R extends { data: unknown[] | null; error: PostgrestError | null }>(
  page: (from: number, to: number) => PromiseLike<R>,
): Promise<NonNullable<R['data']>> {
  const out: unknown[] = []
  for (let from = 0; ; from += PAGE) {
    const rows = await run(page(from, from + PAGE - 1))
    out.push(...rows)
    if (rows.length < PAGE) return out as NonNullable<R['data']>
  }
}

async function uid(): Promise<string> {
  const { data } = await sb().auth.getSession()
  const id = data.session?.user.id
  if (!id) throw new ApiError('Sua sessão expirou. Entre de novo.', 401)
  return id
}

const num = (v: number | string | null | undefined) => (v === null || v === undefined ? 0 : Number(v))

/* ------------------------------------------------------------ mapeadores */

const toMethod = (type: Row<'transactions'>['method_type'], cardId: string | null): Transaction['method'] =>
  type === 'card' && cardId ? { type: 'card', cardId } : type === 'pix' ? { type: 'pix' } : { type: 'cash' }

export const toTx = (r: Row<'transactions'>): Transaction => ({
  id: r.id,
  kind: r.kind,
  name: r.name,
  category: r.category,
  method: toMethod(r.method_type, r.card_id),
  accountId: r.account_id ?? undefined,
  transferAccountId: r.transfer_account_id ?? undefined,
  date: r.date,
  amount: num(r.amount),
  source: r.source,
  invoiceId: r.invoice_id ?? undefined,
  installment: r.installment_group ? { group: r.installment_group, number: r.installment_number ?? 1, total: r.installment_total ?? 1 } : undefined,
  recurrenceId: r.recurrence_id ?? undefined,
  posted: r.posted,
  alreadyInInvoice: r.already_in_invoice || undefined,
  // `|| undefined`: antes da migration a coluna ainda não vem
  alreadyInBalance: r.already_in_balance || undefined,
  bankName: r.bank_name ?? undefined,
  removedCard: r.removed_card ?? undefined,
  externalId: r.external_id ?? undefined,
  linkedInvoiceId: r.linked_invoice_id ?? undefined,
  linkedPrevAmount: r.linked_prev_amount === null ? undefined : num(r.linked_prev_amount),
})

// Parcelas e recorrência não vão no insert/update comum: parcelas passam por save_installments
// e a ligação com a recorrência é criada pelo banco (process_due).
const fromTx = (t: TransactionInput) => ({
  kind: t.kind ?? 'expense',
  name: t.name,
  category: t.category,
  method_type: t.method.type,
  card_id: t.method.type === 'card' ? t.method.cardId : null,
  account_id: t.method.type === 'card' && ['expense', 'adjustment'].includes(t.kind ?? 'expense') ? null : (t.accountId ?? null),
  transfer_account_id: (t.kind ?? 'expense') === 'transfer' ? (t.transferAccountId ?? null) : null,
  date: t.date,
  amount: t.amount,
  source: t.source,
  invoice_id: t.invoiceId ?? null,
})

const toAccount = (r: Row<'accounts'>): Account => ({
  id: r.id,
  name: r.name,
  kind: r.kind,
  startingBalance: num(r.starting_balance),
  startedOn: r.created_at ? toISO(new Date(r.created_at)) : undefined,
  nickname: r.nickname ?? undefined,
  parentId: r.parent_id ?? undefined,
  reconciledOn: r.reconciled_on ?? undefined,
  reconciledBalance: r.reconciled_balance === null ? undefined : num(r.reconciled_balance),
  // `== null`: antes da migration a coluna ainda não vem
  yieldKind: (r.yield_kind ?? undefined) as Account['yieldKind'],
  yieldValue: r.yield_value == null ? undefined : num(r.yield_value),
  yieldKept: r.yield_kept == null ? undefined : num(r.yield_kept),
})

const toRecurrence = (r: Row<'recurrences'>): Recurrence => ({
  id: r.id,
  kind: r.kind === 'income' ? 'income' : 'expense',
  name: r.name,
  category: r.category,
  method: toMethod(r.method_type, r.card_id),
  accountId: r.account_id ?? undefined,
  amount: num(r.amount),
  day: r.day,
  startDate: r.start_date,
  endDate: r.end_date ?? undefined,
  lastRun: r.last_run ?? undefined,
})

const fromRecurrence = (r: RecurrenceInput) => ({
  kind: r.kind,
  name: r.name,
  category: r.category,
  method_type: r.kind === 'income' ? ('pix' as const) : r.method.type,
  card_id: r.kind === 'expense' && r.method.type === 'card' ? r.method.cardId : null,
  account_id: r.kind === 'expense' && r.method.type === 'card' ? null : (r.accountId ?? null),
  amount: r.amount,
  day: r.day,
  start_date: r.startDate,
  end_date: r.endDate ?? null,
})

export const toCard = (r: Row<'cards'>): Card => ({
  id: r.id,
  nickname: r.nickname,
  bank: r.bank ?? undefined,
  last4: r.last4,
  color: r.color,
  invoice: num(r.invoice),
  openingInvoice: num(r.opening_invoice),
  startedOn: r.started_on,
  reconciledOn: r.reconciled_on ?? undefined,
  reconciledBalance: r.reconciled_balance === null ? undefined : num(r.reconciled_balance),
  limit: num(r.limit),
  dueDay: r.due_day,
  closingDay: r.closing_day ?? undefined,
})

export const toGoal = (r: Row<'goals'>): Goal => ({
  id: r.id,
  name: r.name,
  target: num(r.target),
  saved: num(r.saved),
  deadline: r.deadline ?? undefined,
  icon: r.icon,
  startedAt: r.started_at,
  initialSaved: num(r.initial_saved),
  accountId: r.account_id ?? undefined,
  deposited: num(r.deposited),
})

const toDeposit = (r: Row<'goal_deposits'>): GoalDeposit => ({
  id: r.id,
  goalId: r.goal_id,
  kind: (r.kind ?? 'deposit') as GoalDeposit['kind'],
  amount: num(r.amount),
  date: r.date,
  transactionId: r.transaction_id ?? undefined,
})

export const toInvoice = (r: Row<'invoice_imports'>): InvoiceImport => ({
  id: r.id,
  cardId: r.card_id,
  fileName: r.file_name,
  total: num(r.total),
  importedAt: r.imported_at,
  previousInvoice: r.previous_invoice === null ? null : num(r.previous_invoice),
  accountId: r.account_id ?? null,
})

const toCategory = (r: Row<'categories'>): CustomCategory => ({ id: r.key ?? r.id, rowId: r.id, label: r.label, color: r.color })

/* ------------------------------------------------------------- avatar */

const AVATARS = 'avatars'
const SIGNED_URL_TTL = 60 * 60 * 24 * 7

async function avatarUrl(path: string | null): Promise<string | undefined> {
  if (!path) return undefined
  if (/^(https?:|data:)/.test(path)) return path
  const { data } = await sb().storage.from(AVATARS).createSignedUrl(path, SIGNED_URL_TTL)
  return data?.signedUrl
}

async function uploadAvatar(dataUrl: string): Promise<string> {
  const id = await uid()
  const blob = await (await fetch(dataUrl)).blob()
  const ext = blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : 'jpg'
  const path = `${id}/avatar-${Date.now()}.${ext}`
  const { error } = await sb().storage.from(AVATARS).upload(path, blob, { contentType: blob.type || 'image/jpeg', upsert: true })
  if (error) throw new ApiError('Não deu para enviar a foto. Tente de novo.', 500)
  return path
}

/** Apaga as fotos antigas da pasta da pessoa (mantém `keep`). */
async function clearAvatars(keep?: string) {
  const id = await uid()
  const { data } = await sb().storage.from(AVATARS).list(id)
  const old = (data ?? []).map((f) => `${id}/${f.name}`).filter((p) => p !== keep)
  if (old.length) await sb().storage.from(AVATARS).remove(old)
}

/* ------------------------------------------------------------- conta */

/** Tudo que o app precisa ao abrir: perfil + dados da conta (RLS devolve só os da pessoa). */
export async function loadAccount(): Promise<AppState> {
  const db = sb()
  // Sempre filtra pela própria conta: um admin enxerga todas as linhas via RLS,
  // mas o app mostra só os dados de quem está logado.
  const me = await uid()
  // Conta padrão, parcelas que venceram e recorrências do dia (idempotente). Se falhar, o app abre mesmo assim.
  const due = await db.rpc('process_due')
  if (due.error) console.warn('process_due', due.error.message)
  const [profile, cards, txs, goals, deposits, caps, categories, invoices, accounts, recurrences, rules] = await Promise.all([
    run(db.from('profiles').select('*').eq('id', me).single()),
    all((a, b) => db.from('cards').select('*').eq('user_id', me).order('position', { ascending: true }).order('id').range(a, b)),
    all((a, b) =>
      db.from('transactions').select('*').eq('user_id', me).order('date', { ascending: false }).order('created_at', { ascending: false }).order('id').range(a, b),
    ),
    all((a, b) => db.from('goals').select('*').eq('user_id', me).order('created_at', { ascending: true }).order('id').range(a, b)),
    all((a, b) => db.from('goal_deposits').select('*').eq('user_id', me).order('date', { ascending: false }).order('id').range(a, b)),
    all((a, b) => db.from('budget_caps').select('*').eq('user_id', me).order('category').range(a, b)),
    all((a, b) =>
      db.from('categories').select('*').eq('user_id', me).order('position', { ascending: true }).order('created_at', { ascending: true }).order('id').range(a, b),
    ),
    all((a, b) =>
      db.from('invoice_imports').select('*').eq('user_id', me).order('imported_at', { ascending: false }).order('created_at', { ascending: false }).order('id').range(a, b),
    ),
    all((a, b) =>
      db.from('accounts').select('*').eq('user_id', me).order('position', { ascending: true }).order('created_at', { ascending: true }).order('id').range(a, b),
    ),
    all((a, b) => db.from('recurrences').select('*').eq('user_id', me).order('created_at', { ascending: true }).order('id').range(a, b)),
    all((a, b) => db.from('category_rules').select('*').eq('user_id', me).order('id').range(a, b)),
  ])
  // Papel vem do app_metadata do Auth (só o servidor altera)
  const { data: session } = await db.auth.getSession()
  const role = session.session?.user.app_metadata?.role === 'admin' ? 'admin' : undefined
  // Usuário anônimo = conta de demonstração temporária
  const demo = session.session?.user.is_anonymous === true || undefined
  const user: User = { name: profile.name, email: profile.email, avatar: await avatarUrl(profile.avatar_url), role, demo }
  return {
    user,
    stage: (profile.stage === 1 ? 1 : 2) as Stage,
    hideBalance: profile.hide_balance,
    startingBalance: num(profile.starting_balance),
    transactions: txs.map(toTx),
    accounts: accounts.map(toAccount),
    recurrences: recurrences.map(toRecurrence),
    notificationPrefs: { ...initialPrefs, ...((profile.notification_prefs ?? {}) as Partial<NotificationPrefs>) },
    categoryRules: rules.map(toRule),
    cards: cards.map(toCard),
    cardOrder: cards.map((c) => c.id),
    goals: goals.map(toGoal),
    featuredGoalId: profile.featured_goal_id ?? '',
    budget: {
      total: num(profile.budget_total),
      income: num(profile.monthly_income),
      incomeEnabled: profile.income_enabled === true,
      caps: Object.fromEntries(caps.map((c) => [c.category, num(c.value)])),
      alerts: Object.fromEntries(caps.map((c) => [c.category, { enabled: c.alert_enabled, percent: c.alert_percent }])),
    },
    customCategories: categories.map(toCategory),
    deposits: deposits.map(toDeposit),
    invoices: invoices.map(toInvoice),
  }
}

/** Preferências que o app muda sem serviço próprio (Okiva Plus, ocultar saldo). */
export async function savePrefs(prefs: { stage: Stage; hideBalance: boolean }) {
  const id = await uid()
  await run(sb().from('profiles').update({ stage: prefs.stage, hide_balance: prefs.hideBalance }).eq('id', id))
}

async function updateProfile(patch: Partial<Pick<User, 'name' | 'avatar'>>): Promise<Partial<User>> {
  const id = await uid()
  const update: Tables['profiles']['Update'] = {}
  const result: Partial<User> = {}
  if (patch.name !== undefined) update.name = result.name = patch.name
  if ('avatar' in patch) {
    if (patch.avatar) {
      const path = await uploadAvatar(patch.avatar)
      update.avatar_url = path
      result.avatar = await avatarUrl(path)
    } else {
      update.avatar_url = null
      result.avatar = undefined
    }
  }
  await run(sb().from('profiles').update(update).eq('id', id))
  // Só depois de o perfil apontar para a foto nova: se o update falhar, a antiga continua lá
  if ('avatar' in patch) await clearAvatars(patch.avatar ? update.avatar_url ?? undefined : undefined).catch(() => undefined)
  return result
}

export const sbAccountApi = {
  snapshot: async (): Promise<AccountSnapshot> => {
    const { user: _u, stage: _s, hideBalance: _h, ...snapshot } = await loadAccount()
    return snapshot
  },
  updateProfile,
  setBalance: async (value: number) => {
    await run(sb().rpc('set_balance', { p_balance: value }))
    return { balance: value }
  },
  clearData: async () => {
    await run(sb().rpc('clear_my_data'))
  },
  deleteAccount: async () => {
    // Fotos só saem quando a exclusão vai acontecer: o banco exige o código do e-mail recente.
    // Antes apagava as fotos primeiro e, se a exclusão fosse recusada, a conta ficava sem foto.
    // (Depois da exclusão não dá para apagá-las: a sessão deixa de valer.)
    const { data: session } = await sb().auth.getSession()
    if (!session.session?.user.is_anonymous) {
      const { data: verified, error } = await sb().rpc('recent_email_verification')
      if (error || verified !== true) throw new ApiError('Confirme com o código enviado ao seu e-mail antes de excluir a conta.', 403)
    }
    await clearAvatars().catch(() => undefined)
    await run(sb().rpc('delete_my_account'))
    await sb().auth.signOut({ scope: 'local' })
  },
}

/* ---------------------------------------------------------- transações */

export const sbTransactionsApi = {
  create: async (input: TransactionInput) => toTx(await run(sb().from('transactions').insert(fromTx(input)).select().single())),
  update: async (tx: Transaction) => toTx(await run(sb().from('transactions').update(fromTx(tx)).eq('id', tx.id).select().single())),
  remove: async (id: string) => {
    await run(sb().from('transactions').delete().eq('id', id))
  },
}

/* --------------------------------------------------------------- fatura */

interface ImportRpcResult {
  invoice: Row<'invoice_imports'>
  transactions: Row<'transactions'>[]
  card: Row<'cards'> | null
  cards?: Row<'cards'>[]
  linked?: Row<'transactions'>[]
  duplicate: boolean
}

export const sbInvoicesApi = {
  import: async (input: ImportInvoiceInput): Promise<ImportInvoiceResult> => {
    const items = input.items.map((t) => ({
      kind: t.kind ?? 'expense',
      name: t.name,
      category: t.category,
      amount: t.amount,
      date: t.date,
      method_type: t.method.type,
      card_id: t.method.type === 'card' ? t.method.cardId : null,
      external_id: t.externalId ?? null,
      // Transferência: uma das contas é a do extrato (o banco confere)
      ...(t.kind === 'transfer' ? { account_id: t.accountId ?? null, transfer_account_id: t.transferAccountId ?? null } : {}),
      in_invoice: t.alreadyInInvoice ?? false,
      in_balance: t.alreadyInBalance ?? false,
      ...(t.bankName ? { bank_name: t.bankName } : {}),
      // A tela já decidiu a categoria (loja variada fica sem, mesmo com regra)
      skip_rules: true,
    }))
    const r = (await run(
      sb().rpc('import_invoice', {
        p_card_id: input.cardId as string,
        ...(input.accountId ? { p_account_id: input.accountId } : {}),
        p_file_name: input.fileName,
        p_total: input.total,
        p_items: items,
        p_sum: true,
        ...(input.links?.length ? { p_links: input.links.map((l) => ({ tx_id: l.tx.id, external_id: l.externalId, ...(l.amount !== undefined ? { amount: l.amount } : {}) })) } : {}),
        ...(input.ongoing?.length
          ? { p_ongoing: input.ongoing.map((o) => ({ name: o.name, category: o.category, amount: o.amount, current: o.current, total: o.total, date: o.date, in_invoice: o.currentInInvoice ?? false, skip_rules: true })) }
          : {}),
      }),
    )) as unknown as ImportRpcResult
    // Idempotência: o mesmo lançamento do banco não entra duas vezes
    if (r.duplicate) throw new ApiError('Esses lançamentos já foram importados. Veja em Cartões → Arquivos importados.', 409)
    return { invoice: toInvoice(r.invoice), transactions: r.transactions.map(toTx), card: r.card ? toCard(r.card) : null, cards: (r.cards ?? []).map(toCard), linked: (r.linked ?? []).map(toTx) }
  },
  list: async () => {
    const me = await uid()
    return (await all((a, b) => sb().from('invoice_imports').select('*').eq('user_id', me).order('imported_at', { ascending: false }).order('id').range(a, b))).map(toInvoice)
  },
  remove: async (id: string) => {
    await run(sb().from('invoice_imports').delete().eq('id', id))
  },
}

/* -------------------------------------------------------------- cartões */

export const sbCardsApi = {
  create: async (input: CardInput) =>
    toCard(
      await run(
        sb()
          .from('cards')
          .insert({ bank: input.bank ?? null, nickname: input.nickname, last4: input.last4, limit: input.limit, opening_invoice: input.openingInvoice, due_day: input.dueDay, closing_day: input.closingDay ?? null, color: input.color ?? 'gradient' })
          .select()
          .single(),
      ),
    ),
  update: async (card: Card) =>
    toCard(
      await run(
        sb()
          .from('cards')
          // A fatura em si não vai: o banco a desloca pela diferença da fatura inicial
          .update({
            bank: card.bank ?? null,
            nickname: card.nickname,
            last4: card.last4,
            limit: card.limit,
            opening_invoice: card.openingInvoice,
            due_day: card.dueDay,
            closing_day: card.closingDay ?? null,
            color: card.color,
            reconciled_on: card.reconciledOn ?? null,
            reconciled_balance: card.reconciledBalance ?? null,
          })
          .eq('id', card.id)
          .select()
          .single(),
      ),
    ),
  remove: async (id: string) => {
    await run(sb().from('cards').delete().eq('id', id))
  },
  reorder: async (order: string[]) => {
    await run(sb().rpc('reorder_cards', { p_order: order }))
  },
}

/* ---------------------------------------------------------------- metas */

async function setFeatured(goalId: string) {
  const id = await uid()
  await run(sb().from('profiles').update({ featured_goal_id: goalId }).eq('id', id))
}

export const sbGoalsApi = {
  create: async ({ featured, ...input }: GoalInput, startedAt: string) => {
    const goal = toGoal(
      await run(
        sb()
          .from('goals')
          .insert({ name: input.name, target: input.target, saved: input.saved, deadline: input.deadline ?? null, icon: input.icon, started_at: startedAt, account_id: input.accountId ?? null })
          .select()
          .single(),
      ),
    )
    if (featured) await setFeatured(goal.id).catch(() => {
      throw new StaleError('Meta criada. Atualize a página para ver qual é a principal.')
    })
    return goal
  },
  update: async ({ featured, ...goal }: Goal & { featured?: boolean }) => {
    const saved = toGoal(
      await run(
        sb()
          .from('goals')
          .update({ name: goal.name, target: goal.target, saved: goal.saved, deadline: goal.deadline ?? null, icon: goal.icon })
          .eq('id', goal.id)
          .select()
          .single(),
      ),
    )
    if (featured) await setFeatured(saved.id).catch(() => {
      throw new StaleError('Meta salva. Atualize a página para ver qual é a principal.')
    })
    return saved
  },
  remove: async (id: string) => {
    await run(sb().from('goals').delete().eq('id', id))
  },
  saveMoves: async (tx: TransactionInput | null, moves: GoalMoveInput[], date: string) => {
    const r = (await run(
      sb().rpc('save_goal_moves', {
        p_tx: tx ? fromTx(tx) : null,
        p_moves: moves.map((m) => ({ goal_id: m.goalId, kind: m.kind, amount: m.amount })),
        p_date: date,
      }),
    )) as unknown as { tx: Row<'transactions'> | null; moves: Row<'goal_deposits'>[] }
    return { tx: r.tx ? toTx(r.tx) : null, moves: r.moves.map(toDeposit) }
  },
  link: async (goal: Goal, accountId: string, amount: number) => {
    const r = (await run(sb().rpc('link_goal', { p_goal: goal.id, p_account: accountId, p_amount: amount }))) as unknown as {
      goal: Row<'goals'>
      move: Row<'goal_deposits'> | null
    }
    return { goal: toGoal(r.goal), move: r.move ? toDeposit(r.move) : null }
  },
  deposits: async (goalId: string) => {
    const me = await uid()
    return (await all((a, b) => sb().from('goal_deposits').select('*').eq('user_id', me).eq('goal_id', goalId).order('date', { ascending: false }).order('id').range(a, b))).map(toDeposit)
  },
  updateDeposit: async (d: GoalDeposit) =>
    toDeposit(await run(sb().from('goal_deposits').update({ amount: d.amount, date: d.date }).eq('id', d.id).select().single())),
  removeDeposit: async (d: GoalDeposit) => {
    await run(sb().from('goal_deposits').delete().eq('id', d.id))
  },
}

/* ------------------------------------------------------------- orçamento */

export const sbBudgetApi = {
  setIncome: async (income: number, enabled: boolean) => {
    const id = await uid()
    await run(sb().from('profiles').update({ monthly_income: income, income_enabled: enabled }).eq('id', id))
    return { income, enabled }
  },
  setTotal: async (total: number) => {
    const id = await uid()
    await run(sb().from('profiles').update({ budget_total: total }).eq('id', id))
    return { total }
  },
  removeTotal: async () => {
    const id = await uid()
    await run(sb().from('profiles').update({ budget_total: 0 }).eq('id', id))
  },
  setCap: async (category: CategoryId, value: number) => {
    const id = await uid()
    const r = await run(sb().from('budget_caps').upsert({ user_id: id, category, value }, { onConflict: 'user_id,category' }).select().single())
    return { category: r.category, value: num(r.value) }
  },
  removeCap: async (category: CategoryId) => {
    // user_id explícito: a chave do teto é (user_id, category) e um admin alcança todas as linhas
    const id = await uid()
    await run(sb().from('budget_caps').delete().eq('user_id', id).eq('category', category))
  },
  setCapAlert: async (category: CategoryId, alert: CapAlert) => {
    const id = await uid()
    const r = await run(
      sb().from('budget_caps').update({ alert_enabled: alert.enabled, alert_percent: alert.percent }).eq('user_id', id).eq('category', category).select().single(),
    )
    return { category: r.category, alert: { enabled: r.alert_enabled, percent: r.alert_percent } }
  },
}

/* ------------------------------------------------- regras aprendidas */

/** Regra para salvar: nome do banco (sem números) → categoria e/ou nome escolhido */
export interface RuleInput {
  pattern: string
  category: CategoryId | null
  renameTo?: string | null
}
const toRule = (r: { id: string; pattern: string; category: string | null; rename_to: string | null }): CategoryRule => ({
  id: r.id,
  pattern: r.pattern,
  category: r.category,
  ...(r.rename_to ? { renameTo: r.rename_to } : {}),
})

export const sbRulesApi = {
  save: async (rule: RuleInput, existingId?: string): Promise<CategoryRule> => {
    const row = { pattern: rule.pattern, category: rule.category, rename_to: rule.renameTo ?? null }
    const q = existingId ? sb().from('category_rules').update(row).eq('id', existingId) : sb().from('category_rules').insert(row)
    return toRule(await run(q.select().single()))
  },
  remove: async (id: string) => {
    await run(sb().from('category_rules').delete().eq('id', id))
  },
}

/* --------------------------------------------------------------- contas */

const yieldFields = (a: AccountInput) => ({ yield_kind: a.yieldKind ?? null, yield_value: a.yieldValue ?? null, yield_kept: a.yieldKept ?? null })

export const sbAccountsApi = {
  create: async (input: AccountInput) =>
    toAccount(
      await run(
        sb()
          .from('accounts')
          .insert({ name: input.name, nickname: input.nickname ?? null, kind: input.kind, starting_balance: input.startingBalance, parent_id: input.parentId ?? null, ...yieldFields(input) })
          .select()
          .single(),
      ),
    ),
  update: async (a: Account) =>
    toAccount(
      await run(
        sb()
          .from('accounts')
          .update({
            name: a.name,
            nickname: a.nickname ?? null,
            kind: a.kind,
            starting_balance: a.startingBalance,
            reconciled_on: a.reconciledOn ?? null,
            reconciled_balance: a.reconciledBalance ?? null,
            ...yieldFields(a),
          })
          .eq('id', a.id)
          .select()
          .single(),
      ),
    ),
  remove: async (id: string) => {
    await run(sb().from('accounts').delete().eq('id', id))
  },
}

/* ---------------------------------------------------------- recorrências */

/** Depois de mexer em recorrências/parcelas o banco gera e ajusta lançamentos: recarrega tudo. */
const reload = () => sbAccountApi.snapshot()
/** Depois de gravar: se só a recarga falhar, a gravação valeu (StaleError fecha o formulário sem erro). */
const reloadAfterSave = () =>
  reload().catch(() => {
    throw new StaleError()
  })

export const sbRecurrencesApi = {
  create: async (input: RecurrenceInput, _current?: AppState) => {
    await run(sb().from('recurrences').insert(fromRecurrence(input)).select().single())
    return reloadAfterSave()
  },
  update: async (r: Recurrence, _current?: AppState) => {
    await run(sb().from('recurrences').update(fromRecurrence(r)).eq('id', r.id).select().single())
    return reloadAfterSave()
  },
  remove: async (id: string) => {
    await run(sb().from('recurrences').delete().eq('id', id))
  },
}

/* -------------------------------------------------------------- parcelas */

export const sbInstallmentsApi = {
  /** Gasto à vista vira parcelado: apaga e cria as parcelas numa transação só. */
  replaceTx: async (txId: string, input: InstallmentInput, _current?: AppState) => {
    await run(
      sb().rpc('replace_tx_with_installments', {
        p_tx: txId,
        p_name: input.name,
        p_category: (input.category ?? '') as string,
        p_card_id: input.cardId,
        p_total: input.total,
        p_count: input.count,
        p_first_date: input.firstDate,
      }),
    )
    return reloadAfterSave()
  },
  /** Compra parcelada vira à vista: apaga as parcelas e cria o lançamento numa transação só. */
  toSingle: async (group: string, tx: TransactionInput, _current?: AppState) => {
    const row = fromTx(tx)
    return toTx(
      (await run(
        sb().rpc('replace_installments_with_tx', {
          p_group: group,
          p_name: row.name,
          p_category: (row.category ?? '') as string,
          p_method_type: row.method_type,
          p_card_id: row.card_id as string,
          p_account_id: row.account_id as string,
          p_date: row.date,
          p_amount: row.amount,
          p_source: row.source,
          ...(row.invoice_id ? { p_invoice_id: row.invoice_id } : {}),
        }),
      )) as unknown as Row<'transactions'>,
    )
  },
  /** Tudo numa transação no banco: as parcelas mudam de data e valor e a fatura acompanha (trigger). */
  anticipate: async (group: string, count: number, discount: number, date: string, _current?: AppState) => {
    const rows = await run(sb().rpc('anticipate_installments', { p_group: group, p_count: count, p_discount: discount, p_date: date }))
    return (rows ?? []).map(toTx)
  },
  save: async (input: InstallmentInput, _current?: AppState) => {
    await run(
      sb().rpc('save_installments', {
        p_group: (input.group ?? null) as string,
        p_name: input.name,
        p_category: (input.category ?? '') as string,
        p_card_id: input.cardId,
        p_total: input.total,
        p_count: input.count,
        p_first_date: input.firstDate,
      }),
    )
    return reloadAfterSave()
  },
  saveOngoing: async (input: OngoingInstallmentInput, _current?: AppState) => {
    await run(
      sb().rpc('save_ongoing_installments', {
        p_name: input.name,
        p_category: (input.category ?? '') as string,
        p_card_id: input.cardId,
        p_amount: input.amount,
        p_current: input.current,
        p_total: input.total,
        ...(input.date ? { p_date: input.date } : {}),
        ...(input.invoiceId ? { p_invoice_id: input.invoiceId } : {}),
        ...(input.currentInInvoice !== undefined ? { p_current_in_invoice: input.currentInInvoice } : {}),
      }),
    )
    return reloadAfterSave()
  },
  updateGroup: async (group: string, patch: { name: string; category: CategoryId | null; amount: number }, _current?: AppState) => {
    await run(
      sb()
        .from('transactions')
        .update({ name: patch.name.trim(), category: patch.category, amount: patch.amount })
        .eq('user_id', await uid())
        .eq('installment_group', group),
    )
    return reloadAfterSave()
  },
  remove: async (group: string) => {
    await run(sb().from('transactions').delete().eq('user_id', await uid()).eq('installment_group', group))
  },
}

/* ------------------------------------------------------------ categorias */

export const sbCategoriesApi = {
  create: async (input: CategoryInput) => toCategory(await run(sb().from('categories').insert({ label: input.label, color: input.color }).select().single())),
  update: async (c: CustomCategory) =>
    toCategory(await run(sb().from('categories').update({ label: c.label, color: c.color }).eq('id', c.rowId ?? c.id).select().single())),
  remove: async (id: CategoryId, moveTo?: CategoryId | null) => {
    await run(sb().rpc('delete_category', moveTo ? { p_category: id, p_move_to: moveTo } : { p_category: id }))
  },
  recategorize: async (ids: string[], category: CategoryId | null) => {
    await run(sb().rpc('recategorize_transactions', { p_ids: ids, p_category: category }))
  },
}
