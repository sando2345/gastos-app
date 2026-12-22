// API de Gastos App como Edge Function de Supabase.
// Mantiene las mismas rutas y respuestas que la API de Express (gastos-app/apps/api).
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { sign, verify } from 'hono/jwt'
import postgres from 'postgres'
import bcrypt from 'bcryptjs'
import { telegram } from './telegram.ts'
import { installments } from './installments.ts'

const EXTRA_CATEGORY_ID = '00000000-0000-0000-0000-000000000099'
const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre']
const PAYMENT_METHODS = ['cash', 'credit_card', 'debit_card', 'bank_transfer', 'digital_wallet']
const SESSION_SECONDS = 60 * 60 * 24 * 30

// Supabase entrega estas variables a la función: no hay claves escritas en el código.
const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, {
  prepare: false, max: 3, idle_timeout: 20, transform: postgres.camel,
})

// Las claves propias se derivan de la clave de servicio del proyecto: no hay que configurarlas a mano.
const derive = async (use: string) => {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(use))
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, '0')).join('')
}
const jwtSecret = derive('gastos-app/sesiones/v1')

const cuotas = installments(sql)

class ApiError extends Error {
  constructor(public status: 400 | 401 | 404 | 409, message: string) { super(message) }
}

type Env = { Variables: { userId: string } }
const app = new Hono<Env>().basePath('/api')

app.use('*', cors({
  origin: (o) => (/^https:\/\/gastos-[a-z0-9-]+\.vercel\.app$/.test(o) || /^http:\/\/localhost:\d+$/.test(o) ? o : null),
  allowHeaders: ['Authorization', 'Content-Type'],
  allowMethods: ['GET', 'POST', 'PATCH', 'DELETE'],
  maxAge: 86400,
}))

app.onError((err, c) => {
  if (err instanceof ApiError) return c.json({ error: err.message }, err.status)
  console.error(c.req.method, c.req.path, err)
  return c.json({ error: 'Error interno del servidor' }, 500)
})
app.notFound((c) => c.json({ error: 'Ruta no encontrada' }, 404))

// ---------- Validación ----------
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const isId = (v: unknown): v is string => typeof v === 'string' && UUID.test(v)
const pathId = (c: any) => { const id = c.req.param('id'); if (!isId(id)) throw new ApiError(404, 'No encontrado'); return id }
const body = async (c: any): Promise<Record<string, any>> => {
  const b = await c.req.json().catch(() => null)
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new ApiError(400, 'Datos de entrada inválidos')
  return b
}
const money = (v: unknown) => {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0 || n >= 1e10) throw new ApiError(400, 'El monto no es válido')
  return n
}
const day = (v: unknown) => {
  const s = typeof v === 'string' ? v.slice(0, 10) : ''
  const d = new Date(`${s}T00:00:00Z`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw new ApiError(400, 'La fecha no es válida')
  return s
}
// Las fechas se envían a la base como texto: así la zona horaria nunca las corre un día.
const isoDay = (d: Date) => d.toISOString().slice(0, 10)
const text = (v: unknown, name: string, max = 300) => {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s || s.length > max) throw new ApiError(400, `${name} no es válido`)
  return s
}
const kind = (v: unknown) => { if (v !== 'income' && v !== 'expense') throw new ApiError(400, 'El tipo no es válido'); return v }
const method = (v: unknown) => { if (!PAYMENT_METHODS.includes(v as string)) throw new ApiError(400, 'El medio de pago no es válido'); return v as string }

// Datos del vuelo de un pasaje; sin fecha de vuelo, el movimiento no es un pasaje.
const NO_FLIGHT = { date: null, back: null, origin: null, destination: null }
const flight = (b: Record<string, any>, type: string) => {
  if (!b.flightDate) return NO_FLIGHT
  if (type !== 'expense') throw new ApiError(400, 'Un pasaje debe registrarse como gasto')
  const date = day(b.flightDate), back = b.flightReturnDate ? day(b.flightReturnDate) : null
  if (back && back < date) throw new ApiError(400, 'La vuelta no puede ser antes de la ida')
  return { date, back, origin: text(b.flightOrigin, 'El origen', 80), destination: text(b.flightDestination, 'El destino', 80) }
}

// Nadie puede usar categorías ni períodos de otra cuenta.
const ownCategory = async (userId: string, id: unknown) => {
  const [c] = isId(id) ? await sql`select id from categories where id = ${id} and (is_default or user_id = ${userId})` : []
  if (!c) throw new ApiError(404, 'Categoría no encontrada')
  return c.id as string
}
const ownPeriod = async (userId: string, id: unknown) => {
  const [p] = isId(id) ? await sql`select * from periods where id = ${id} and user_id = ${userId}` : []
  if (!p) throw new ApiError(404, 'Período no encontrado')
  return p
}
const unique = async <T>(run: Promise<T>, message: string) => {
  try { return await run } catch (e: any) { if (e?.code === '23505') throw new ApiError(409, message); throw e }
}
// Agrega la categoría completa a cada fila, como lo hacía la API anterior.
const withCategory = async (rows: any[]) => {
  const ids = [...new Set(rows.map((r) => r.categoryId))]
  const cats = ids.length ? await sql`select * from categories where id in ${sql(ids)}` : []
  const map = new Map(cats.map((c) => [c.id, c]))
  return rows.map((r) => ({ ...r, category: map.get(r.categoryId) }))
}

// ---------- Sesión ----------
const session = async (u: any) => ({
  user: { id: u.id, email: u.email, fullName: u.fullName, currency: u.currency },
  token: await sign({ sub: u.id, exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS }, await jwtSecret),
})

app.get('/health', async (c) => { await sql`select 1`; return c.json({ status: 'ok' }) })

app.post('/auth/register', async (c) => {
  const b = await body(c)
  if (!b.email || !b.password || !b.fullName) throw new ApiError(400, 'Email, contraseña y nombre son requeridos')
  const email = text(b.email, 'El email', 200)
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new ApiError(400, 'El email no es válido')
  if (typeof b.password !== 'string' || b.password.length < 6) throw new ApiError(400, 'La contraseña debe tener al menos 6 caracteres')
  const name = text(b.fullName, 'El nombre', 120)
  const [dup] = await sql`select 1 from users where lower(email) = lower(${email})`
  if (dup) throw new ApiError(409, 'Ya existe una cuenta con ese email')
  const hash = await bcrypt.hash(b.password, 10)
  const [u] = await unique(sql`insert into users (email, password_hash, full_name) values (${email}, ${hash}, ${name}) returning *`, 'Ya existe una cuenta con ese email')
  return c.json(await session(u), 201)
})

app.post('/auth/login', async (c) => {
  const b = await body(c)
  if (typeof b.email !== 'string' || typeof b.password !== 'string' || !b.email || !b.password) throw new ApiError(400, 'Email y contraseña son requeridos')
  const [u] = await sql`select * from users where lower(email) = lower(${b.email.trim()}) order by (email = ${b.email.trim()}) desc limit 1`
  if (!u || !(await bcrypt.compare(b.password, u.passwordHash))) throw new ApiError(401, 'Email o contraseña incorrectos')
  return c.json(await session(u))
})

const bot = telegram(app, sql, derive, cuotas.create)
bot.webhook()

// Desde aquí, todo exige sesión.
app.use('*', async (c, next) => {
  const h = c.req.header('Authorization') ?? ''
  if (!h.startsWith('Bearer ')) throw new ApiError(401, 'Token de autorización requerido')
  let sub: unknown
  try { sub = (await verify(h.slice(7), await jwtSecret, 'HS256')).sub } catch { throw new ApiError(401, 'Token inválido o expirado') }
  if (!isId(sub)) throw new ApiError(401, 'Token inválido o expirado')
  c.set('userId', sub)
  await next()
})

app.get('/auth/me', async (c) => {
  const [u] = await sql`select id, email, full_name, currency, created_at from users where id = ${c.get('userId')}`
  if (!u) throw new ApiError(404, 'Usuario no encontrado')
  return c.json({ data: u })
})

// ---------- Categorías ----------
app.get('/categories', async (c) =>
  c.json({ data: await sql`select * from categories where is_default or user_id = ${c.get('userId')} order by is_default desc, name` }))

app.post('/categories', async (c) => {
  const b = await body(c)
  const [row] = await sql`insert into categories (user_id, name, icon, color, type, is_default)
    values (${c.get('userId')}, ${text(b.name, 'El nombre', 80)}, ${b.icon || 'wallet'}, ${b.color || '#6366f1'}, ${kind(b.type)}, false) returning *`
  return c.json({ data: row, message: 'Categoría creada' }, 201)
})

app.patch('/categories/:id', async (c) => {
  const b = await body(c)
  const [row] = await sql`update categories set
      name = coalesce(${b.name ? text(b.name, 'El nombre', 80) : null}, name),
      icon = coalesce(${b.icon || null}, icon), color = coalesce(${b.color || null}, color)
    where id = ${pathId(c)} and user_id = ${c.get('userId')} and not is_default returning *`
  if (!row) throw new ApiError(404, 'Categoría no encontrada o no editable')
  return c.json({ data: row, message: 'Categoría actualizada' })
})

app.delete('/categories/:id', async (c) => {
  const id = pathId(c), userId = c.get('userId')
  const [cat] = await sql`select id from categories where id = ${id} and user_id = ${userId} and not is_default`
  if (!cat) throw new ApiError(404, 'Categoría no encontrada o no eliminable')
  const [used] = await sql`select exists(select 1 from transactions where category_id = ${id}) as tx, exists(select 1 from budgets where category_id = ${id}) as bud`
  if (used.tx) throw new ApiError(409, 'No puedes eliminar una categoría con movimientos')
  if (used.bud) throw new ApiError(409, 'Esta categoría tiene presupuestos. Elimínalos primero.')
  await sql`delete from categories where id = ${id}`
  return c.json({ message: 'Categoría eliminada' })
})

// ---------- Períodos ----------
const periodName = (end: string) => `${MESES[Number(end.slice(5, 7)) - 1]} ${end.slice(0, 4)}`

app.get('/periods', async (c) =>
  c.json({ data: await sql`select * from periods where user_id = ${c.get('userId')} order by start_date desc` }))

app.post('/periods', async (c) => {
  const b = await body(c)
  const start = day(b.startDate), end = day(b.endDate)
  if (end <= start) throw new ApiError(400, 'El cierre debe ser posterior al inicio')
  const [row] = await sql`insert into periods (user_id, name, start_date, end_date)
    values (${c.get('userId')}, ${b.name ? text(b.name, 'El nombre', 80) : periodName(end)}, ${start}, ${end}) returning *`
  await cuotas.attach(c.get('userId')) // las cuotas que se cobran en este período empiezan a contar
  return c.json({ data: row, message: 'Período creado' }, 201)
})

app.patch('/periods/:id', async (c) => {
  const b = await body(c)
  const old = await ownPeriod(c.get('userId'), pathId(c))
  const start = b.startDate ? day(b.startDate) : isoDay(old.startDate)
  const end = b.endDate ? day(b.endDate) : isoDay(old.endDate)
  if (end <= start) throw new ApiError(400, 'El cierre debe ser posterior al inicio')
  const [row] = await sql`update periods set name = ${b.name ? text(b.name, 'El nombre', 80) : old.name}, start_date = ${start}, end_date = ${end}, updated_at = now()
    where id = ${old.id} returning *`
  await cuotas.attach(c.get('userId'))
  return c.json({ data: row, message: 'Período actualizado' })
})

app.delete('/periods/:id', async (c) => {
  const p = await ownPeriod(c.get('userId'), pathId(c))
  await sql`delete from periods where id = ${p.id}`
  return c.json({ message: 'Período eliminado' })
})

// ---------- Presupuestos ----------
// Lo gastado se suma siempre desde los movimientos, así no queda desactualizado al editarlos.
const listBudgets = (userId: string, periodId: string) => sql`
  select b.*, coalesce((select sum(t.amount) from transactions t
    where t.user_id = b.user_id and t.period_id = b.period_id and t.category_id = b.category_id and t.type = 'expense'), 0) as spent
  from (select id, user_id, category_id, period_id, amount, month, year, created_at, updated_at from budgets) b
  where b.user_id = ${userId} and b.period_id = ${periodId} order by b.created_at desc, b.id`

app.get('/budgets', async (c) => {
  const userId = c.get('userId')
  if (!c.req.query('periodId')) return c.json({ data: [] })
  const p = await ownPeriod(userId, c.req.query('periodId'))
  let rows = await listBudgets(userId, p.id)
  if (rows.length === 0) {
    // Primer uso del período: se cargan los presupuestos base.
    await sql`insert into budgets (user_id, category_id, period_id, amount, month, year)
      select user_id, category_id, ${p.id}, amount, ${p.endDate.getUTCMonth() + 1}, ${p.endDate.getUTCFullYear()}
      from budget_templates where user_id = ${userId} on conflict do nothing`
    rows = await listBudgets(userId, p.id)
  }
  return c.json({ data: await withCategory(rows) })
})

app.post('/budgets', async (c) => {
  const b = await body(c), userId = c.get('userId')
  const amount = money(b.amount), categoryId = await ownCategory(userId, b.categoryId), p = await ownPeriod(userId, b.periodId)
  const rows = await unique(sql`insert into budgets (user_id, category_id, period_id, amount, month, year)
    values (${userId}, ${categoryId}, ${p.id}, ${amount}, ${p.endDate.getUTCMonth() + 1}, ${p.endDate.getUTCFullYear()}) returning *`,
    'Ya existe un presupuesto para esa categoría en este período')
  return c.json({ data: (await withCategory(rows))[0], message: 'Presupuesto creado' }, 201)
})

app.patch('/budgets/:id', async (c) => {
  const amount = money((await body(c)).amount)
  const [row] = await sql`update budgets set amount = ${amount}, updated_at = now() where id = ${pathId(c)} and user_id = ${c.get('userId')} returning id`
  if (!row) throw new ApiError(404, 'Presupuesto no encontrado')
  return c.json({ message: 'Presupuesto actualizado' })
})

app.delete('/budgets/:id', async (c) => {
  await sql`delete from budgets where id = ${pathId(c)} and user_id = ${c.get('userId')}`
  return c.json({ message: 'Presupuesto eliminado' })
})

app.get('/budget-templates', async (c) =>
  c.json({ data: await withCategory(await sql`select * from budget_templates where user_id = ${c.get('userId')} order by created_at, id`) }))

app.post('/budget-templates', async (c) => {
  const b = await body(c), userId = c.get('userId')
  const amount = money(b.amount), categoryId = await ownCategory(userId, b.categoryId)
  const rows = await unique(sql`insert into budget_templates (user_id, category_id, amount) values (${userId}, ${categoryId}, ${amount}) returning *`,
    'Ya existe un presupuesto base para esa categoría')
  return c.json({ data: (await withCategory(rows))[0], message: 'Presupuesto base creado' }, 201)
})

app.patch('/budget-templates/:id', async (c) => {
  const amount = money((await body(c)).amount)
  const rows = await sql`update budget_templates set amount = ${amount}, updated_at = now() where id = ${pathId(c)} and user_id = ${c.get('userId')} returning *`
  if (!rows[0]) throw new ApiError(404, 'Presupuesto base no encontrado')
  return c.json({ data: (await withCategory(rows))[0], message: 'Presupuesto base actualizado' })
})

app.delete('/budget-templates/:id', async (c) => {
  await sql`delete from budget_templates where id = ${pathId(c)} and user_id = ${c.get('userId')}`
  return c.json({ message: 'Presupuesto base eliminado' })
})

// ---------- Movimientos ----------
app.get('/transactions', async (c) => {
  const userId = c.get('userId'), { type, categoryId, periodId } = c.req.query()
  if ((categoryId && !isId(categoryId)) || (periodId && !isId(periodId))) return c.json({ data: [], total: 0, page: 1, limit: 0, totalPages: 0 })
  const page = Math.max(1, Math.trunc(Number(c.req.query('page'))) || 1)
  const limit = Math.min(1000, Math.max(1, Math.trunc(Number(c.req.query('limit'))) || 50))
  const where = sql`user_id = ${userId} ${type ? sql`and type = ${kind(type)}` : sql``}
    ${categoryId ? sql`and category_id = ${categoryId}` : sql``} ${periodId ? sql`and period_id = ${periodId}` : sql``}`
  const rows = await sql`select * from transactions where ${where} order by date desc, created_at desc, id limit ${limit} offset ${(page - 1) * limit}`
  const [{ total }] = await sql`select count(*)::int as total from transactions where ${where}`
  return c.json({ data: await withCategory(rows), total, page, limit, totalPages: Math.ceil(total / limit) })
})

app.get('/transactions/dashboard', async (c) => {
  const userId = c.get('userId'), id = c.req.query('periodId')
  const empty = { totalIncome: 0, totalExpenses: 0, totalNormalExpenses: 0, totalExtras: 0, totalBudget: 0, totalFixed: 0, totalVariable: 0, balance: 0, byCategory: [], monthlyTrend: [] }
  if (!id) return c.json({ data: empty })
  const p = await ownPeriod(userId, id)
  const [t] = await sql`select
      coalesce(sum(amount) filter (where type = 'income'), 0)::float8 as income,
      coalesce(sum(amount) filter (where type = 'expense'), 0)::float8 as expenses,
      coalesce(sum(amount) filter (where type = 'expense' and category_id = ${EXTRA_CATEGORY_ID}), 0)::float8 as extras,
      coalesce(sum(amount) filter (where type = 'expense' and is_fixed), 0)::float8 as fixed
    from transactions where user_id = ${userId} and period_id = ${p.id}`
  const [b] = await sql`select coalesce(sum(amount), 0)::float8 as total from budgets where user_id = ${userId} and period_id = ${p.id}`
  const byCategory = await sql`select t.category_id, k.name, k.color, sum(t.amount)::float8 as total
    from transactions t join categories k on k.id = t.category_id
    where t.user_id = ${userId} and t.period_id = ${p.id} and t.type = 'expense' group by 1, 2, 3 order by total desc`
  const monthlyTrend = await sql`select * from (
      select p.name as month, p.start_date,
        coalesce(sum(t.amount) filter (where t.type = 'income'), 0)::float8 as income,
        coalesce(sum(t.amount) filter (where t.type = 'expense'), 0)::float8 as expenses
      from periods p left join transactions t on t.period_id = p.id and t.user_id = p.user_id
      where p.user_id = ${userId} group by p.id order by p.start_date desc limit 6) x order by start_date`
  return c.json({ data: {
    totalIncome: t.income, totalExpenses: t.expenses, totalNormalExpenses: t.expenses - t.extras, totalExtras: t.extras,
    totalBudget: b.total, totalFixed: t.fixed, totalVariable: t.expenses - t.fixed, balance: t.income - t.expenses,
    byCategory, monthlyTrend: monthlyTrend.map(({ month, income, expenses }) => ({ month, income, expenses })),
  } })
})

// Todos los pasajes, por fecha de vuelo.
app.get('/transactions/flights', async (c) =>
  c.json({ data: await withCategory(await sql`select t.*, case when t.installment_group is null then t.amount
      else (select sum(z.amount) from transactions z where z.installment_group = t.installment_group) end as amount
    from transactions t where t.user_id = ${c.get('userId')} and t.flight_date is not null order by t.flight_date, t.created_at limit 1000`) }))

app.get('/transactions/installments', async (c) => {
  const { purchases, months } = await cuotas.pending(c.get('userId'))
  return c.json({ data: { purchases: await withCategory(purchases), months } })
})

// Cambios que valen para toda la compra; monto, fecha y número de cuotas no se editan.
app.patch('/transactions/installments/:id', async (c) => {
  const b = await body(c), userId = c.get('userId')
  const categoryId = await ownCategory(userId, b.categoryId), description = text(b.description, 'La descripción')
  const rows = await sql`update transactions set category_id = ${categoryId}, description = ${description}, updated_at = now()
    where installment_group = ${pathId(c)} and user_id = ${userId} returning id`
  if (!rows.length) throw new ApiError(404, 'Compra no encontrada')
  return c.json({ message: 'Compra actualizada' })
})

app.post('/transactions/copy-fixed', async (c) => {
  const b = await body(c), userId = c.get('userId')
  const from = await ownPeriod(userId, b.fromPeriodId), to = await ownPeriod(userId, b.toPeriodId)
  const rows = await sql`insert into transactions (user_id, category_id, period_id, type, amount, description, date, payment_method, notes, is_fixed)
    select user_id, category_id, ${to.id}, type, amount, description, ${isoDay(to.startDate)}::date, payment_method, notes, true
    from transactions where user_id = ${userId} and period_id = ${from.id} and is_fixed returning id`
  const n = rows.length
  return c.json({ data: { count: n }, message: n ? `${n} ${n === 1 ? 'gasto fijo copiado' : 'gastos fijos copiados'}` : 'No hay gastos fijos en el período de origen' })
})

app.post('/transactions', async (c) => {
  const b = await body(c), userId = c.get('userId')
  const row = {
    user_id: userId, category_id: await ownCategory(userId, b.categoryId), period_id: b.periodId ? (await ownPeriod(userId, b.periodId)).id : null,
    type: kind(b.type), amount: money(b.amount), description: text(b.description, 'La descripción'), date: day(b.date),
    payment_method: method(b.paymentMethod || 'cash'), notes: b.notes ? text(b.notes, 'La nota', 2000) : null, is_fixed: b.isFixed === true,
  }
  const f = flight(b, row.type)
  if (b.installments !== undefined && Number(b.installments) !== 1) {
    const n = Number(b.installments)
    if (!Number.isInteger(n) || n < 2 || n > 60) throw new ApiError(400, 'El número de cuotas no es válido')
    if (row.type !== 'expense') throw new ApiError(400, 'Solo los gastos pueden ir en cuotas')
    if (row.amount < n) throw new ApiError(400, 'El monto es muy bajo para esa cantidad de cuotas')
    const id = await cuotas.create(userId, { categoryId: row.category_id, amount: row.amount, description: row.description, date: row.date, method: row.payment_method, notes: row.notes }, n, f)
    if (!id) throw new ApiError(409, 'Crea un período antes de registrar compras en cuotas')
    const first = await sql`select * from transactions where id = ${id}`
    return c.json({ data: (await withCategory(first))[0], message: 'Compra en cuotas creada' }, 201)
  }
  const rows = await sql`insert into transactions (user_id, category_id, period_id, type, amount, description, date, payment_method, notes, is_fixed,
      flight_date, flight_return_date, flight_origin, flight_destination)
    values (${row.user_id}, ${row.category_id}, ${row.period_id}, ${row.type}, ${row.amount}, ${row.description}, ${row.date}, ${row.payment_method}, ${row.notes}, ${row.is_fixed},
      ${f.date}, ${f.back}, ${f.origin}, ${f.destination}) returning *`
  return c.json({ data: (await withCategory(rows))[0], message: 'Transacción creada' }, 201)
})

app.patch('/transactions/:id', async (c) => {
  const b = await body(c), userId = c.get('userId')
  const [old] = await sql`select * from transactions where id = ${pathId(c)} and user_id = ${userId}`
  if (!old) throw new ApiError(404, 'Transacción no encontrada')
  if (old.installmentGroup) throw new ApiError(409, 'Esta es una cuota. Edita la compra completa.')
  const categoryId = b.categoryId ? await ownCategory(userId, b.categoryId) : old.categoryId
  const periodId = b.periodId === undefined ? old.periodId : b.periodId ? (await ownPeriod(userId, b.periodId)).id : null
  const notes = b.notes === undefined ? old.notes : b.notes ? text(b.notes, 'La nota', 2000) : null
  const type = b.type ? kind(b.type) : old.type
  const f = b.flightDate !== undefined ? flight(b, type) : type === 'income' || !old.flightDate ? NO_FLIGHT : {
    date: isoDay(old.flightDate), back: old.flightReturnDate && isoDay(old.flightReturnDate), origin: old.flightOrigin, destination: old.flightDestination,
  }
  const rows = await sql`update transactions set category_id = ${categoryId}, period_id = ${periodId}, type = ${type},
      flight_date = ${f.date}, flight_return_date = ${f.back}, flight_origin = ${f.origin}, flight_destination = ${f.destination}, amount = ${b.amount === undefined ? old.amount : money(b.amount)},
      description = ${b.description ? text(b.description, 'La descripción') : old.description},
      date = ${b.date ? day(b.date) : isoDay(old.date)}, payment_method = ${b.paymentMethod ? method(b.paymentMethod) : old.paymentMethod},
      notes = ${notes}, is_fixed = ${b.isFixed === undefined ? old.isFixed : b.isFixed === true}, updated_at = now()
    where id = ${old.id} returning *`
  return c.json({ data: (await withCategory(rows))[0], message: 'Transacción actualizada' })
})

// Eliminar una cuota elimina la compra completa.
app.delete('/transactions/:id', async (c) => {
  const id = pathId(c), userId = c.get('userId')
  const rows = await sql`delete from transactions where user_id = ${userId}
    and (id = ${id} or installment_group = (select installment_group from transactions where id = ${id} and user_id = ${userId})) returning id`
  if (!rows.length) throw new ApiError(404, 'Transacción no encontrada')
  return c.json({ message: 'Transacción eliminada' })
})

bot.account()

Deno.serve(app.fetch)
