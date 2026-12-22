// Interpreta mensajes como "12500 supermercado" o "pasaje 45000 La Serena a Calama 12/01 vuelta 20/01".
export const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()

const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic']
const DATE = /\b(\d{1,2})\s*(?:[/-]\s*(\d{1,2})(?:\s*[/-]\s*(\d{4}|\d{2}))?|\s(?:de\s+)?(ene|feb|mar|abr|may|jun|jul|ago|sept?|oct|nov|dic)[a-z]*(?:\s+(?:de\s+|del\s+)?(\d{4}))?)(?![\d/-])/
const AMOUNT = /\$?\s*(?<![\d/.,-])(\d{1,3}(?:\.\d{3})+|\d+(?:,\d+)?)(?![\d/-])\s*(k|lucas?|mil|palos?)?(?![a-z\d])/g
const METHODS: [RegExp, string][] = [
  [/\b(?:con |en )?(?:tarjeta de )?debito\b/, 'debit_card'], [/\b(?:con |en )?(?:tarjeta de )?credito\b/, 'credit_card'],
  [/\b(?:con |en |por )?efectivo\b/, 'cash'], [/\b(?:con |por )?transferencia\b/, 'bank_transfer'],
]
const KEYWORDS: [RegExp, RegExp][] = [
  [/super/, /\b(super|supermercado|jumbo|lider|unimarc|tottus|santa isabel|acuenta|feria)\b/],
  [/combustible|bencina/, /\b(bencina|combustible|copec|shell|petrobras|aramco|petroleo|diesel)\b/],
  [/comer|comida|restaur/, /\b(almuerzo|cena|desayuno|restaurante?|sushi|pizza|cafe|completo|uber eats|rappi|pedidosya)\b/],
  [/suscripci/, /\b(netflix|spotify|disney|hbo|max|prime|youtube|icloud|chatgpt|claude)\b/],
  [/arriendo|dividendo/, /\b(arriendo|dividendo)\b/],
  [/seguro/, /\bseguro\b/],
  [/luz/, /\b(cge|enel|electricidad)\b/], [/agua/, /\b(aguas del valle|aguas andinas)\b/],
  [/extra/, /\bextra\b/],
]

const iso = (y: number, m: number, d: number) => {
  const x = new Date(Date.UTC(y, m - 1, d))
  return x.getUTCMonth() === m - 1 && x.getUTCDate() === d ? x.toISOString().slice(0, 10) : null
}
// Sin año, un gasto es de la fecha más reciente y un vuelo es de la próxima.
const readDate = (m: RegExpMatchArray, today: string, future: boolean) => {
  const d = Number(m[1]), month = m[2] ? Number(m[2]) : MONTHS.indexOf(m[4].slice(0, 3)) + 1
  const given = m[3] ?? m[5], y = Number(today.slice(0, 4))
  if (given) return iso(given.length === 2 ? 2000 + Number(given) : Number(given), month, d)
  const same = iso(y, month, d)
  if (future) return same && same >= today ? same : iso(y + 1, month, d)
  return same && same <= today ? same : iso(y - 1, month, d)
}

export interface Parsed {
  kind: 'expense' | 'income' | 'flight'; amount: number | null; rest: string; date: string; method: string | null; installments: number
  flight?: { origin: string; destination: string; date: string; back: string | null } | null
}

export function parseMessage(raw: string, today: string): Parsed {
  let text = raw.replace(/\s+/g, ' ').trim()
  let key = norm(text)
  // norm conserva el largo de los caracteres en español, así las posiciones coinciden en ambos textos.
  if (key.length !== text.length) text = key
  const cut = (index: number, length: number) => {
    text = `${text.slice(0, index)} ${text.slice(index + length)}`; key = `${key.slice(0, index)} ${key.slice(index + length)}`
  }
  const take = (re: RegExp) => { const m = key.match(re); if (m) cut(m.index!, m[0].length); return m }

  const kind = take(/^\/?(pasajes?|vuelos?)\b:?/) ? 'flight' : take(/^\/?ingresos?\b:?/) ? 'income' : 'expense'
  if (kind === 'expense') take(/^\/?gastos?\b:?/)

  let date = today, back: string | null = null, out: string | null = null
  if (kind === 'flight') {
    const b = take(new RegExp(`\\b(?:y )?(?:con )?(?:vuelta|regreso|vuelvo)(?: el)?\\s+${DATE.source}`))
    const a = take(new RegExp(`(?:\\b(?:ida|el|para el|para)(?: el)?\\s+)?${DATE.source}`))
    out = a && readDate(a, today, true)
    back = b && readDate(b, out ?? today, true)
    if (b && !back) out = null
  } else {
    const back1 = (n: number) => { const x = new Date(`${today}T00:00:00Z`); x.setUTCDate(x.getUTCDate() - n); return x.toISOString().slice(0, 10) }
    if (take(/\b(antier|anteayer|antes de ayer)\b/)) date = back1(2)
    else if (take(/\bayer\b/)) date = back1(1)
    else { take(/\bhoy\b/); const m = take(new RegExp(`(?:\\bel\\s+)?${DATE.source}`)); if (m) date = readDate(m, today, false) ?? '' }
  }

  const c = take(/\b(?:en |a )?(\d{1,2}) cuotas?\b(?: (?:sin|con) interes(?:es)?)?/)
  const installments = c ? Math.max(1, Number(c[1])) : 1

  let method: string | null = null
  for (const [re, value] of METHODS) if (take(re)) { method = value; break }

  const found = [...key.matchAll(AMOUNT)].map((m) => {
    const n = m[1].includes('.') ? Number(m[1].replace(/\./g, '')) : Number(m[1].replace(',', '.'))
    const unit = m[2] ?? ''
    return { m, value: Math.round(n * (/^palo/.test(unit) ? 1e6 : unit ? 1000 : 1)) }
  })
  // "2 cafés 5000": el monto es el primer número que alcanza a ser un precio.
  const pick = found.find((f) => f.value >= 100)
  if (pick) cut(pick.m.index!, pick.m[0].length)

  const rest = text.replace(/\s+/g, ' ').replace(/^[\s,.:;-]+|[\s,.:;-]+$/g, '').replace(/^(?:en|de|por)\s+/i, '').trim()
  const parsed: Parsed = { kind, amount: pick?.value ?? null, rest, date, method, installments }
  if (kind === 'flight') {
    const [, o, d] = rest.replace(/^(?:desde|de)\s+/i, '').match(/^(.+?)(?:\s+(?:a|hasta)\s+|\s*[-–>]+\s*)(.+)$/i) ?? []
    const cap = (s: string) => s.trim().replace(/(^|\s)(?!(?:de|del)\s)\S/g, (c) => c.toUpperCase())
    parsed.flight = o && d && out && (!back || back >= out) ? { origin: cap(o), destination: cap(d), date: out, back } : null
  }
  return parsed
}

export function matchCategory<T extends { name: string }>(rest: string, categories: T[]): T | null {
  const text = ` ${norm(rest).replace(/[^a-z0-9ñ]+/g, ' ').trim()} `
  const words = (c: T) => norm(c.name).split(/[^a-z0-9ñ]+/).filter((w) => w.length > 2 && !['celular', 'gasto', 'gastos', 'para', 'del', 'los', 'las'].includes(w))
  const score = (c: T) => {
    const full = norm(c.name).replace(/[^a-z0-9ñ]+/g, ' ').trim()
    if (text.includes(` ${full} `)) return 100 + full.length
    return words(c).filter((w) => text.includes(` ${w} `)).length
  }
  const ranked = categories.map((c) => ({ c, s: score(c) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s)
  if (ranked.length && ranked[0].s !== ranked[1]?.s) return ranked[0].c
  if (ranked.length) return null
  for (const [category, hint] of KEYWORDS) if (hint.test(text.trim())) { const c = categories.find((x) => category.test(norm(x.name))); if (c) return c }
  return null
}
