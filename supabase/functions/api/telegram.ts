// Bot de Telegram: registra gastos, ingresos y pasajes desde un mensaje de texto.
import type { Hono } from 'hono'
import { matchCategory, norm, parseMessage } from './parse.ts'

const TOKEN = () => Deno.env.get('TELEGRAM_BOT_TOKEN')
const API = () => Deno.env.get('TELEGRAM_API') ?? 'https://api.telegram.org'
const APP_URL = 'https://gastos-web-alpha.vercel.app'
const openApp = (path = '/dashboard', label = 'Abrir la app') => [{ text: label, url: APP_URL + path }]
const COMMANDS = [
  { command: 'resumen', description: 'Ver el período actual' }, { command: 'app', description: 'Abrir la app' },
  { command: 'ayuda', description: 'Ver ejemplos' }, { command: 'desvincular', description: 'Desconectar este chat' },
]
const METHOD_NAMES: Record<string, string> = {
  credit_card: 'tarjeta de crédito', debit_card: 'tarjeta de débito', bank_transfer: 'transferencia', cash: 'efectivo', digital_wallet: 'billetera digital',
}
const HELP = `Escríbeme el monto y en qué gastaste:

12500 supermercado
15 lucas bencina
8.900 almuerzo débito
30000 jumbo ayer
300000 zapatillas en 3 cuotas

Ingresos: ingreso 1500000 sueldo
Pasajes: pasaje 45000 La Serena a Antofagasta 12/01 vuelta 20/01

/resumen muestra tu período actual
/app abre la app
/desvincular desconecta este chat`

const clp = (n: number) => {
  const s = Math.abs(Math.round(n)).toString().replace(/\B(?=(\d{3})+$)/g, '.')
  return `${n < 0 ? '-' : ''}$${s}`
}
const day = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('es-CL', { day: 'numeric', month: 'long', timeZone: 'UTC' })
const chileDay = (unix: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date(unix * 1000))
const isoDay = (d: Date) => d.toISOString().slice(0, 10)

async function call(method: string, payload: object = {}) {
  const res = await fetch(`${API()}/bot${TOKEN()}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
  const data = await res.json().catch(() => null)
  // Nunca se registra la URL, porque incluye la clave del bot.
  if (!data?.ok) { console.error('Telegram', method, data?.error_code, data?.description); return null }
  return data.result
}

export function telegram(app: Hono<any>, sql: any, derive: (use: string) => Promise<string>,
  createInstallments: (userId: string, t: any, n: number, flight: any) => Promise<string | null>) {
  const secret = () => derive('gastos-app/telegram/v1')

  const categoriesOf = (userId: string) => sql`select id, name, type from categories where is_default or user_id = ${userId} order by name`
  const periodAt = async (userId: string, date: string) =>
    (await sql`select id, name from periods where user_id = ${userId} and ${date}::date between start_date and end_date order by start_date desc limit 1`)[0]
  const balance = async (userId: string, periodId: string) => {
    const [t] = await sql`select coalesce(sum(amount) filter (where type = 'income'), 0)::float8 as income, coalesce(sum(amount) filter (where type = 'expense'), 0)::float8 as spent
      from transactions where user_id = ${userId} and period_id = ${periodId}`
    return t as { income: number; spent: number }
  }
  const keyboard = (cats: any[], data: (c: any) => string) => {
    const buttons = cats.map((c) => ({ text: c.name, callback_data: data(c) }))
    return { inline_keyboard: Array.from({ length: Math.ceil(buttons.length / 2) }, (_, i) => buttons.slice(i * 2, i * 2 + 2)) }
  }

  const confirmation = async (userId: string, id: string) => {
    const [t] = await sql`select t.*, c.name as category, p.name as period from transactions t join categories c on c.id = t.category_id
      left join periods p on p.id = t.period_id where t.id = ${id} and t.user_id = ${userId}`
    if (!t) return null
    const { income, spent } = await balance(userId, t.periodId)
    if (t.installmentGroup) {
      const parts = await sql`select amount::float8 as amount from transactions where installment_group = ${t.installmentGroup} order by installment_number`
      const total = parts.reduce((s: number, x: any) => s + x.amount, 0)
      const lines = [`${t.flightDate ? 'Pasaje guardado' : 'Compra guardada'}: ${clp(total)} en ${parts.length} cuotas de ${clp(parts[1].amount)}`,
        t.flightDate ? `${t.flightOrigin} a ${t.flightDestination}, ida el ${day(isoDay(t.flightDate))}${t.flightReturnDate ? ` y vuelta el ${day(isoDay(t.flightReturnDate))}` : ''}`
          : `${t.category}${norm(t.description) === norm(t.category) ? '' : ` (${t.description})`}`,
        `La primera cuota cuenta en ${t.period}; las demás, en los períodos siguientes.`, '',
        income > 0 ? `Te queda ${clp(income - spent)}` : `Llevas ${clp(spent)} en gastos. Registra tu sueldo para saber cuánto te queda.`]
      const row = [{ text: 'Deshacer', callback_data: `d:${id}` }]
      if (!t.flightDate) row.unshift({ text: 'Cambiar categoría', callback_data: `k:${id}` })
      return { text: lines.join('\n'), reply_markup: { inline_keyboard: [row, openApp()] } }
    }
    const lines = [`${t.type === 'income' ? 'Ingreso guardado' : t.flightDate ? 'Pasaje guardado' : 'Gasto guardado'}: ${clp(Number(t.amount))}`]
    if (t.flightDate) {
      lines.push(`${t.flightOrigin} a ${t.flightDestination}, ida el ${day(isoDay(t.flightDate))}${t.flightReturnDate ? ` y vuelta el ${day(isoDay(t.flightReturnDate))}` : ''}`)
    } else lines.push(`${t.category}${norm(t.description) === norm(t.category) ? '' : ` (${t.description})`}`)
    lines.push(`${day(isoDay(t.date))}, ${METHOD_NAMES[t.paymentMethod]}, período ${t.period}`)
    lines.push('', income > 0 ? `Te queda ${clp(income - spent)}` : `Llevas ${clp(spent)} en gastos. Registra tu sueldo para saber cuánto te queda.`)
    const actions = [{ text: 'Deshacer', callback_data: `d:${id}` }]
    if (!t.flightDate) actions.unshift({ text: 'Cambiar categoría', callback_data: `k:${id}` })
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: [actions, openApp()] } }
  }

  // Devuelve la respuesta para el mensaje; guarda solo si entendió monto, categoría y período.
  const register = async (userId: string, raw: string, today: string, chosen?: string) => {
    const p = parseMessage(raw, today)
    if (!p.amount) return { text: `No encontré el monto. Escríbelo completo, por ejemplo: 12500 supermercado\n\n/ayuda muestra más ejemplos.` }
    if (p.installments > 1 && (p.kind === 'income' || p.installments > 60 || p.amount < p.installments)) return { text: 'No entendí las cuotas. Escríbelo así: 300000 zapatillas en 3 cuotas' }
    if (!p.date) return { text: 'No entendí la fecha. Escríbela como 15/12.' }
    if (p.kind === 'flight' && !p.flight) return { text: 'Para un pasaje necesito la ruta y la fecha del vuelo. Por ejemplo:\npasaje 45000 La Serena a Antofagasta 12/01 vuelta 20/01' }

    const period = await periodAt(userId, p.date)
    if (!period) return { text: `No lo guardé: ningún período incluye el ${day(p.date)}. Créalo en la app, en Períodos, y vuelve a enviarme el mensaje.`, reply_markup: { inline_keyboard: [openApp('/periods', 'Abrir Períodos')] } }

    const all = await categoriesOf(userId)
    let category: any
    if (p.kind === 'flight') {
      category = all.find((c: any) => c.type === 'expense' && /pasaje|vuelo|avion/.test(norm(c.name)))
        ?? (await sql`insert into categories (user_id, name, color, type, is_default) values (${userId}, 'Pasajes de avión', '#0ea5e9', 'expense', false) returning id, name, type`)[0]
    } else {
      const options = p.kind === 'income' ? all.filter((c: any) => c.type === 'income') : all
      category = chosen ? options.find((c: any) => c.id.startsWith(chosen)) : matchCategory(p.rest, options)
      if (!category && p.kind === 'income' && options.length === 1) category = options[0]
      if (!category) {
        const list = p.kind === 'income' ? options : all.filter((c: any) => c.type === 'expense')
        if (!list.length) return { text: 'No tienes categorías para esto. Crea una en la app, en Categorías.' }
        return { text: `¿En qué categoría va ${clp(p.amount)}${p.rest ? ` (${p.rest})` : ''}?`, reply_markup: keyboard(list, (c) => `c:${c.id.slice(0, 8)}`) }
      }
    }
    const f = p.flight
    const description = (f ? `${f.origin} a ${f.destination}` : p.rest ? p.rest[0].toUpperCase() + p.rest.slice(1) : category.name).slice(0, 300)
    const method = p.method ?? (category.type === 'income' ? 'bank_transfer' : 'credit_card')
    if (p.installments > 1 && category.type === 'expense') {
      const id = await createInstallments(userId, { categoryId: category.id, amount: p.amount, description, date: p.date, method, notes: null }, p.installments,
        { date: f?.date ?? null, back: f?.back ?? null, origin: f?.origin ?? null, destination: f?.destination ?? null })
      return (await confirmation(userId, id!))!
    }
    const [t] = await sql`insert into transactions (user_id, category_id, period_id, type, amount, description, date, payment_method,
        flight_date, flight_return_date, flight_origin, flight_destination)
      values (${userId}, ${category.id}, ${period.id}, ${category.type}, ${p.amount}, ${description}, ${p.date}, ${method},
        ${f?.date ?? null}, ${f?.back ?? null}, ${f?.origin ?? null}, ${f?.destination ?? null}) returning id`
    return (await confirmation(userId, t.id))!
  }

  const summary = async (userId: string, today: string) => {
    const p = await periodAt(userId, today)
    if (!p) return { text: 'Ningún período incluye el día de hoy. Créalo en la app, en Períodos.', reply_markup: { inline_keyboard: [openApp('/periods', 'Abrir Períodos')] } }
    const { income, spent } = await balance(userId, p.id)
    const top = await sql`select c.name, sum(t.amount)::float8 as total from transactions t join categories c on c.id = t.category_id
      where t.user_id = ${userId} and t.period_id = ${p.id} and t.type = 'expense' group by c.id order by total desc limit 8`
    return { text: [`${p.name}`, `Ingresos: ${clp(income)}`, `Gastos: ${clp(spent)}`, `Te queda: ${clp(income - spent)}`,
      ...(top.length ? ['', ...top.map((x: any) => `${x.name}: ${clp(x.total)}`)] : [])].join('\n'), reply_markup: { inline_keyboard: [openApp()] } }
  }

  const onMessage = async (m: any) => {
    const chat = m.chat.id, text: string = (m.text ?? '').trim()
    const send = (r: { text: string; reply_markup?: object }) => call('sendMessage', { chat_id: chat, reply_parameters: { message_id: m.message_id, allow_sending_without_reply: true }, ...r })
    const start = text.match(/^\/start(?:@\w+)?\s+([a-f0-9]{32})$/)
    if (start) {
      const [c] = await sql`delete from telegram_codes where code = ${start[1]} and expires_at > now() returning user_id`
      if (!c) return send({ text: 'Este enlace venció o ya se usó. Genera otro en la app, en Más, Telegram.' })
      await sql`insert into telegram_links (chat_id, user_id) values (${chat}, ${c.userId}) on conflict (chat_id) do update set user_id = excluded.user_id, created_at = now()`
      return send({ text: `Listo, este chat quedó conectado a tu cuenta.\n\n${HELP}` })
    }
    const [link] = await sql`select user_id from telegram_links where chat_id = ${chat}`
    if (!link) return send({ text: 'Este chat no está conectado a una cuenta. En la app, entra a Más, Telegram y toca Conectar.' })
    if (!text) return send({ text: 'Por ahora solo entiendo mensajes de texto. Por ejemplo: 12500 supermercado' })
    const today = chileDay(m.date)
    const command = text.match(/^\/(\w+)/)?.[1]?.toLowerCase()
    if (command === 'start' || command === 'ayuda' || command === 'help' || command === 'app') {
      await call('setMyCommands', { commands: COMMANDS }) // mantiene al día el menú del bot
      return send({ text: command === 'app' ? 'Aquí está tu app:' : HELP, reply_markup: { inline_keyboard: [openApp()] } })
    }
    if (command === 'resumen') return send(await summary(link.userId, today))
    if (command === 'desvincular') {
      await sql`delete from telegram_links where chat_id = ${chat}`
      return send({ text: 'Desconecté este chat. Tus datos siguen en la app.' })
    }
    return send(await register(link.userId, text, today))
  }

  const onButton = async (q: any) => {
    const m = q.message, data: string = q.data ?? ''
    const done = (text?: string) => call('answerCallbackQuery', { callback_query_id: q.id, ...(text ? { text } : {}) })
    if (!m?.chat || m.chat.type !== 'private') return done()
    const [link] = await sql`select user_id from telegram_links where chat_id = ${m.chat.id}`
    if (!link) return done('Este chat no está conectado')
    const userId = link.userId
    const edit = (r: { text: string; reply_markup?: object }) => call('editMessageText', { chat_id: m.chat.id, message_id: m.message_id, ...r })
    const [, action, id, short] = data.match(/^([cdkm]):([0-9a-f-]{8,36})(?::([0-9a-f]{8}))?$/) ?? []
    if (action === 'c') {
      // El mensaje original viene en la respuesta: no hace falta guardar nada mientras se elige.
      const original = m.reply_to_message
      if (!original?.text) { await edit({ text: 'No encontré el mensaje original. Envíalo de nuevo.' }); return done() }
      // Bloquea un doble toque: la primera pulsación reserva esta pregunta.
      const [first] = await sql`insert into telegram_updates (update_id) values (${-m.message_id * 1000 - (Math.abs(m.chat.id) % 1000)}) on conflict do nothing returning update_id`
      if (first) await edit(await register(userId, original.text, chileDay(original.date), id))
    } else if (action === 'd' && id.length === 36) {
      const gone = await sql`delete from transactions where user_id = ${userId}
        and (id = ${id} or installment_group = (select installment_group from transactions where id = ${id} and user_id = ${userId})) returning amount, description`
      await edit({ text: gone.length ? `Eliminado: ${clp(gone.reduce((s: number, x: any) => s + Number(x.amount), 0))} (${gone[0].description})` : 'Ese movimiento ya no existe.' })
    } else if (action === 'k' && id.length === 36) {
      const [t] = await sql`select type from transactions where id = ${id} and user_id = ${userId}`
      if (!t) await edit({ text: 'Ese movimiento ya no existe.' })
      else await edit({ text: 'Elige la categoría correcta:', reply_markup: keyboard((await categoriesOf(userId)).filter((c: any) => c.type === t.type), (c) => `m:${id}:${c.id.slice(0, 8)}`) })
    } else if (action === 'm' && id.length === 36 && short) {
      const cat = (await categoriesOf(userId)).find((c: any) => c.id.startsWith(short))
      if (cat) await sql`update transactions set category_id = ${cat.id}, updated_at = now() where user_id = ${userId} and type = ${cat.type}
        and (id = ${id} or installment_group = (select installment_group from transactions where id = ${id} and user_id = ${userId}))`
      await edit((await confirmation(userId, id)) ?? { text: 'Ese movimiento ya no existe.' })
    }
    return done()
  }

  return {
    // Rutas públicas: Telegram se identifica con un secreto en la cabecera.
    webhook: () => app.post('/telegram/webhook', async (c) => {
      if (!TOKEN() || c.req.header('X-Telegram-Bot-Api-Secret-Token') !== await secret()) return c.json({ error: 'No autorizado' }, 401)
      const u = await c.req.json().catch(() => null)
      if (typeof u?.update_id !== 'number') return c.json({ ok: true })
      const [fresh] = await sql`insert into telegram_updates (update_id) values (${u.update_id}) on conflict do nothing returning update_id`
      if (!fresh) return c.json({ ok: true })
      try {
        if (u.message?.chat?.type === 'private') await onMessage(u.message)
        else if (u.callback_query) await onButton(u.callback_query)
      } catch (e) {
        console.error('Telegram', e)
        const chat = u.message?.chat?.id ?? u.callback_query?.message?.chat?.id
        if (chat) await call('sendMessage', { chat_id: chat, text: 'Hubo un problema. Revisa en la app si quedó guardado antes de enviarlo de nuevo.' }).catch(() => {})
      }
      return c.json({ ok: true })
    }),
    // Rutas de la app, con sesión iniciada.
    account: () => {
      app.get('/telegram', async (c) => {
        const [link] = await sql`select 1 from telegram_links where user_id = ${c.get('userId')} limit 1`
        return c.json({ data: { configured: !!TOKEN(), linked: !!link } })
      })
      app.post('/telegram/link', async (c) => {
        if (!TOKEN()) return c.json({ error: 'El bot todavía no está configurado' }, 409)
        const me = await call('getMe')
        // La dirección se arma con la del proyecto, no con datos de la solicitud.
        const url = `${Deno.env.get('SUPABASE_URL')}/functions/v1/api/telegram/webhook`
        const hook = me && await call('setWebhook', { url, secret_token: await secret(), allowed_updates: ['message', 'callback_query'] })
        if (!hook) return c.json({ error: 'Telegram no aceptó la clave del bot. Revisa que esté bien copiada.' }, 409)
        await call('setMyCommands', { commands: COMMANDS })
        const code = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')
        await sql`delete from telegram_codes where user_id = ${c.get('userId')} or expires_at < now()`
        await sql`delete from telegram_updates where created_at < now() - interval '7 days'`
        await sql`insert into telegram_codes (code, user_id, expires_at) values (${code}, ${c.get('userId')}, now() + interval '15 minutes')`
        return c.json({ data: { url: `https://t.me/${me.username}?start=${code}` } })
      })
      app.delete('/telegram', async (c) => {
        await sql`delete from telegram_links where user_id = ${c.get('userId')}`
        return c.json({ message: 'Telegram desconectado' })
      })
    },
  }
}
