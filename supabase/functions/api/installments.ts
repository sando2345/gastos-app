// Compras en cuotas: cada cuota es un movimiento que cuenta en el período en que se cobra.
export const addMonths = (iso: string, n: number) => {
  const [y, m, d] = iso.split('-').map(Number)
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate()
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10)
}
// Reparte sin perder pesos: la primera cuota lleva la diferencia.
export const split = (total: number, n: number) => {
  const base = Math.floor(total / n)
  return Array.from({ length: n }, (_, i) => (i === 0 ? total - base * (n - 1) : base))
}

export function installments(sql: any) {
  // Une cada cuota sin período con el período cuyo cierre está más cerca (hasta 15 días de diferencia).
  const attach = (userId: string, db = sql) => db`
    update transactions t set period_id = x.pid from (
      select distinct on (c.installment_group, p.id) c.id, p.id as pid
      from transactions c join periods p on p.user_id = c.user_id and abs(p.end_date - c.installment_due) <= 15
      where c.user_id = ${userId} and c.period_id is null and c.installment_group is not null
        and not exists (select 1 from transactions z where z.installment_group = c.installment_group and z.period_id = p.id)
      order by c.installment_group, p.id, abs(p.end_date - c.installment_due)) x
    where t.id = x.id`

  // Cierre del período en que cae la compra; si ese período no existe, se estima desde uno que sí.
  const firstClosing = async (userId: string, date: string): Promise<string | null> => {
    const [p] = await sql`select end_date::text as "end", (${date}::date between start_date and end_date) as inside from periods where user_id = ${userId}
      order by (${date}::date between start_date and end_date) desc, abs(end_date - ${date}::date) limit 1`
    if (!p) return null
    if (p.inside) return p.end
    let n = 0
    while (addMonths(p.end, n) < date) n++
    while (addMonths(p.end, n - 1) >= date) n--
    return addMonths(p.end, n)
  }

  const create = async (userId: string, t: { categoryId: string; amount: number; description: string; date: string; method: string; notes: string | null },
    n: number, flight: { date: string | null; back: string | null; origin: string | null; destination: string | null }): Promise<string | null> => {
    const closing = await firstClosing(userId, t.date)
    if (!closing) return null
    const group = crypto.randomUUID()
    const rows = split(Math.round(t.amount), n).map((amount, i) => ({
      user_id: userId, category_id: t.categoryId, type: 'expense', amount, description: t.description, date: addMonths(t.date, i),
      payment_method: t.method, notes: t.notes, installment_group: group, installment_number: i + 1, installment_total: n, installment_due: addMonths(closing, i),
      // El vuelo va solo en la primera cuota, para que el pasaje aparezca una vez.
      flight_date: i ? null : flight.date, flight_return_date: i ? null : flight.back, flight_origin: i ? null : flight.origin, flight_destination: i ? null : flight.destination,
    }))
    return await sql.begin(async (tx: any) => {
      await tx`insert into transactions ${tx(rows, ...Object.keys(rows[0]))}`
      await attach(userId, tx)
      const [first] = await tx`select id from transactions where installment_group = ${group} and installment_number = 1`
      return first.id as string
    })
  }

  // Compras con cuotas por cobrar y cuánto suman en cada cierre futuro.
  const pending = async (userId: string) => {
    const purchases = await sql`with t as (select *, installment_due >= (now() at time zone 'America/Santiago')::date as open from transactions
        where user_id = ${userId} and installment_group is not null)
      select (array_agg(t.id order by installment_number))[1] as id, installment_group, max(installment_total) as installment_total, min(t.description) as description,
        t.category_id, min(t.date)::text as date, sum(amount)::float8 as amount, coalesce(sum(amount) filter (where open), 0)::float8 as pending,
        min(installment_number) filter (where open) as current, max(amount) filter (where installment_number = 2)::float8 as installment, max(installment_due)::text as last_due
      from t group by installment_group, t.category_id order by max(installment_due), min(t.date)`
    const months = await sql`select to_char(installment_due, 'YYYY-MM') as month, sum(amount)::float8 as total from transactions
      where user_id = ${userId} and installment_group is not null and installment_due >= (now() at time zone 'America/Santiago')::date group by 1 order by 1`
    return { purchases, months }
  }
  return { attach, create, pending }
}
