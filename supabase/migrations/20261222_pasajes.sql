-- Datos del vuelo en los gastos que son pasajes. El gasto sigue contando en el período de la compra.
alter table public.transactions
  add column if not exists flight_date date,
  add column if not exists flight_return_date date,
  add column if not exists flight_origin text,
  add column if not exists flight_destination text;
create index if not exists idx_transactions_flight on public.transactions (user_id, flight_date) where flight_date is not null;
